import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { buildInsertStatements } from "../db/insert.js";
import { CURRENT_SEASON } from "../config/index.js";
import { getCareerHighlightsData } from "../features/career/service.js";
import { createIntegrationDb } from "./integration-db.js";

const runFile = promisify(execFile);
const highlightType = "regular-grinder-without-playoffs";

test("keeps large roster inserts within the binding budget without sending one statement per row", () => {
  const rows = Array.from({ length: 120 }, (_, n) =>
    Array.from({ length: 17 }, (_, i) => n * 17 + i),
  );
  const statements = buildInsertStatements("INSERT INTO players", rows);
  expect(statements.length).toBeLessThan(rows.length);
  const values = statements.flatMap((statement) => {
    expect(statement.args.length).toBeLessThanOrEqual(999);
    return statement.args;
  });
  expect(values).toEqual(rows.flat());
});

test("replaces a normalized roster atomically across multiple insert chunks", async () => {
  const context = await createIntegrationDb();
  const cwd = path.dirname(context.snapshotDir);
  try {
    await fs.mkdir(path.join(cwd, "csv/1"), { recursive: true });
    await fs.writeFile(
      path.join(cwd, "csv/1/regular-2024-2025.csv"),
      [
        '"Skaters"',
        '"ID","Pos","Player","Team","Eligible","Status","Opponent","GP","G","A","Pt","+/-","PIM","SOG","PPP","SHP","Hit","Blk"',
        ...Array.from(
          { length: 70 },
          (_, i) =>
            `"*p${i}*","F","Player ${i}","EDM","F","Act","","${i}","1","1","2","1","0","6","0","0","3","1"`,
        ),
        '"Goalies"',
        '"ID","Pos","Player","Team","Eligible","Status","Opponent","GP","W-G","GAA","SV","SV%","SHO","PIM","G","A","Pt","PPP","SHP"',
        '"*g1*","G","Goalie One","DAL","G","Act","","21","11","2.44","570",".911","2","0","0","1","1","0","0"',
        '"*g2*","G","Goalie Two","DAL","G","Act","","0","0","","0","","0","0","0","0","0","0","0"',
      ].join("\n"),
    );
    await fs.writeFile(
      path.join(cwd, "package.json"),
      JSON.stringify({ scripts: { "snapshot:generate": "echo snapshots" } }),
    );
    const importRoster = () =>
      runFile(
        process.execPath,
        [
          "--import",
          path.resolve("node_modules/tsx/dist/loader.mjs"),
          path.resolve("scripts/import-stats-to-db.ts"),
          "--team-id=1",
        ],
        {
          cwd,
          env: { ...process.env, USE_REMOTE_DB: "true", TURSO_AUTH_TOKEN: "" },
        },
      );
    const { db } = context;
    await context.insertPlayers([
      {
        teamId: "1",
        reportType: "regular",
        season: 2024,
        playerId: "previous",
        name: "Previous Player",
        games: 5,
      },
    ]);
    await db.execute(`CREATE TRIGGER reject_goalie BEFORE INSERT ON goalies
      BEGIN SELECT RAISE(ABORT, 'goalie insert failed'); END`);
    await expect(importRoster()).rejects.toThrow("goalie insert failed");
    expect((await db.execute("SELECT player_id FROM players")).rows).toEqual([
      { player_id: "previous" },
    ]);
    expect(
      (await db.execute("SELECT fantrax_id FROM fantrax_entities")).rows,
    ).toEqual([{ fantrax_id: "previous" }]);

    await db.execute("DROP TRIGGER reject_goalie");
    await importRoster();
    expect(
      (await db.execute("SELECT games FROM players ORDER BY id")).rows.map(
        (r) => r.games,
      ),
    ).toEqual(Array.from({ length: 70 }, (_, i) => i));
    expect(
      (
        await db.execute(
          "SELECT wins, gaa, save_percent FROM goalies ORDER BY id",
        )
      ).rows,
    ).toEqual([
      { wins: 11, gaa: 2.44, save_percent: 0.911 },
      { wins: 0, gaa: null, save_percent: null },
    ]);
    expect(
      (
        await db.execute(
          "SELECT fantrax_id FROM fantrax_entities WHERE last_seen_season = 2024",
        )
      ).rows,
    ).toHaveLength(73);
  } finally {
    await context.cleanup();
  }
});

describe("stats import command highlight refresh", () => {
  test.each([
    { report: "regular", current: true, dryRun: false },
    { report: "playoffs", current: true, dryRun: false },
    { report: "regular", current: false, dryRun: false },
    { report: "playoffs", current: false, dryRun: false },
    { report: "regular", current: true, dryRun: true },
  ] as const)(
    "$report import (current: $current, dry run: $dryRun)",
    async ({ report, current, dryRun }) => {
      const context = await createIntegrationDb();
      const cwd = path.dirname(context.snapshotDir);
      const season = current ? CURRENT_SEASON : CURRENT_SEASON - 1;
      const snapshotFile = path.join(
        context.snapshotDir,
        `career/highlights/${highlightType}.json`,
      );
      try {
        await context.insertPlayers([
          {
            teamId: "7",
            season,
            reportType: "regular",
            playerId: "00abc",
            name: "Regular Grinder",
            position: "F",
            games: report === "playoffs" ? 60 : 59,
          },
        ]);
        const before = await getCareerHighlightsData(highlightType);
        await fs.mkdir(path.dirname(snapshotFile), { recursive: true });
        await fs.writeFile(snapshotFile, JSON.stringify(before));
        const csvDir = path.join(cwd, "csv/7");
        await fs.mkdir(csvDir, { recursive: true });
        await fs.writeFile(
          path.join(csvDir, `${report}-${season}-${season + 1}.csv`),
          [
            '"","Skaters"',
            '"ID","Pos","Player","Team","Eligible","Status","Age","Opponent","GP","G","A","Pt","+/-","PIM","SOG","PPP","SHP","Hit","Blk"',
            `"*00abc*","F","Regular Grinder","EDM","F","Act","27","","${report === "regular" ? 60 : 1}","1","1","2","1","0","6","0","0","3","1"`,
            '"","Goalies"',
            '"ID","Pos","Player","Team","Eligible","Status","Age","Opponent","GP","W-G","GAA","SV","SV%","SHO","PIM","G","A","Pt","PPP","SHP"',
            "",
          ].join("\n"),
        );
        await fs.symlink(
          path.resolve("node_modules"),
          path.join(cwd, "node_modules"),
        );
        await fs.symlink(path.resolve("scripts"), path.join(cwd, "scripts"));
        await fs.writeFile(
          path.join(cwd, "package.json"),
          JSON.stringify({
            scripts: {
              "snapshot:generate":
                "node --import tsx scripts/generate-snapshots.ts",
            },
          }),
        );
        const result = await runFile(
          process.execPath,
          [
            "--import",
            path.resolve("node_modules/tsx/dist/loader.mjs"),
            path.resolve("scripts/import-stats-to-db.ts"),
            "--current-only",
            `--season=${season}`,
            `--report-type=${report}`,
            "--team-id=7, 2",
            "--team-id=7",
            ...(dryRun ? ["--dry-run"] : []),
          ],
          {
            cwd,
            env: {
              ...process.env,
              USE_REMOTE_DB: "true",
              TURSO_AUTH_TOKEN: "",
              USE_R2_SNAPSHOTS: "false",
            },
            timeout: 20_000,
          },
        );
        expect(result.stdout).toContain("Teams: 2, 7");
        expect(result.stdout).toContain("Files processed: 1");
        if (!dryRun) {
          expect(result.stdout + result.stderr).toContain(
            "(1 players, 0 goalies, 1 Fantrax entities)",
          );
        }
        const revision = await context.db.execute(
          "SELECT value FROM import_metadata WHERE key = 'stats_history'",
        );
        expect(revision.rows).toHaveLength(current || dryRun ? 0 : 1);
        const after = JSON.parse(await fs.readFile(snapshotFile, "utf8"));
        if (!current || dryRun) {
          expect(after).toEqual(before);
        } else if (report === "regular") {
          expect(before).toEqual([]);
          expect(after).toEqual([
            expect.objectContaining({ id: "00abc", regularGames: 60 }),
          ]);
        } else {
          expect(before).toHaveLength(1);
          expect(after).toEqual([]);
        }
        await expect(
          fs.access(
            path.join(
              context.snapshotDir,
              "career/highlights/most-claims.json",
            ),
          ),
        ).rejects.toThrow();
      } finally {
        await context.cleanup();
      }
    },
    30_000,
  );
});
