import { S3Client, GetObjectCommand } from "@aws-sdk/client-s3";
import { publishSnapshots } from "../../scripts/publish-snapshots.js";
import { resolveSnapshotGenerationConfig } from "../../scripts/snapshot-generation.js";
import { buildStatsSnapshots } from "../../scripts/stats-snapshots.js";
import { CURRENT_SEASON } from "../config/index.js";
import { loadSnapshot, readLocalSnapshot } from "../infra/snapshots/store.js";
import { createIntegrationDb } from "./integration-db.js";

const config = resolveSnapshotGenerationConfig([
  "--scope=stats",
  "--team-id=1",
]);

test("warm and cold snapshots match full scoring across reports, corrections and playoff eligibility", async () => {
  const db = await createIntegrationDb();
  try {
    const base = {
      teamId: "1",
      games: 4,
      name: "Regular",
      season: CURRENT_SEASON,
      reportType: "regular" as const,
    };
    const teams = [
      base,
      { ...base, season: CURRENT_SEASON - 1 },
      {
        ...base,
        reportType: "playoffs" as const,
        name: "Playoff",
        season: CURRENT_SEASON - 1,
      },
    ];
    await db.insertPlayers(
      teams.map((row) => ({ ...row, playerId: "p", goals: 1, position: "D" })),
    );
    await db.insertGoalies(
      [...teams, { ...base, reportType: "playoffs" as const }].map((row) => ({
        ...row,
        goalieId: "g",
        wins: 2,
        gaa: 2.5,
        savePercent: 0.91,
      })),
    );
    const build = (rebuild = false) =>
      buildStatsSnapshots(config, readLocalSnapshot, rebuild);
    const reference = async () => JSON.stringify((await build(true)).entries);
    expect(JSON.stringify((await build()).entries)).toBe(await reference());
    const publish = () => publishSnapshots(config, [], "today", null, false);
    await publish();
    await db.db.execute(
      `UPDATE players SET goals = 7 WHERE season = ${CURRENT_SEASON}`,
    );
    await db.setLastModified("unrelated");
    const execute = jest.spyOn(db.db, "execute");
    const warm = await build();
    expect(warm.archive).toBeNull();
    expect(
      execute.mock.calls
        .slice(1)
        .map(
          ([statement]) => (statement as unknown as { args: unknown[] }).args,
        ),
    ).toEqual(Array(2).fill(["1", CURRENT_SEASON, "regular", "playoffs"]));
    expect(JSON.stringify(warm.entries)).toBe(await reference());
    await db.db.execute("UPDATE players SET goals = 9");
    await db.db.execute(
      "INSERT INTO import_metadata VALUES ('stats_history', 'corrected')",
    );
    const corrected = await build();
    expect(corrected.archive).toBeTruthy();
    expect(JSON.stringify(corrected.entries)).toBe(await reference());
    const broken = await buildStatsSnapshots(
      config,
      async () => "truncated",
      false,
    );
    expect(JSON.stringify(broken.entries)).toBe(await reference());
  } finally {
    await db.cleanup();
  }
});

test("six concurrent uploads drain before publication, preserving remote entries and prior versions on failure", async () => {
  const env = process.env;
  process.env = {
    ...env,
    USE_R2_SNAPSHOTS: "true",
    R2_ENDPOINT: "https://fake.invalid",
    R2_ACCESS_KEY_ID: "fake",
    R2_SECRET_ACCESS_KEY: "fake",
    R2_SNAPSHOT_BUCKET_NAME: "test",
    R2_SNAPSHOT_PREFIX: "snapshots",
    R2_SNAPSHOT_RETRY_BASE_DELAY_MS: "1",
  };
  const db = await createIntegrationDb();
  const pointer = "snapshots/manifest.json";
  const old = { key: "career/players", bytes: 42 };
  const files = new Map([
    [pointer, JSON.stringify({ schemaVersion: 1, snapshots: [old] })],
  ]);
  let active = 0,
    peak = 0,
    retry = true,
    fail = "",
    publications = 0;
  const send = jest
    .spyOn(S3Client.prototype, "send")
    .mockImplementation(async (command: unknown) => {
      const { Key, Body, IfMatch } = (
        command as { input: Record<string, string> }
      ).input;
      if (command instanceof GetObjectCommand) {
        if (!files.has(Key))
          throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
        return {
          Body: { transformToString: async () => files.get(Key) },
          ETag: "previous",
        };
      }
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active--;
      if (retry) {
        retry = false;
        throw new Error("network error");
      }
      if (fail && Key.includes(fail)) throw new Error("denied");
      if (Key === pointer) {
        expect(active).toBe(0);
        expect(IfMatch).toBe("previous");
        publications++;
      }
      files.set(Key, Body);
      return {};
    });
  const publish = () => publishSnapshots(config, [], "today", null, false);
  try {
    await publish();
    expect(peak).toBe(6);
    const first = files.get(pointer)!;
    expect(JSON.parse(first).snapshots).toContainEqual(old);
    const key = "players/combined/regular/team-1";
    expect(await loadSnapshot(key)).toEqual([]);
    await db.insertPlayers([
      {
        teamId: "1",
        season: CURRENT_SEASON,
        reportType: "regular",
        playerId: "new",
        name: "New",
        games: 4,
      },
    ]);
    for (fail of ["goalies/", "manifest.json"]) {
      await expect(publish()).rejects.toThrow("denied");
      expect(active).toBe(0);
      expect(files.get(pointer)).toBe(first);
      expect(await readLocalSnapshot("manifest")).toBe(first);
    }
    expect(publications).toBe(1);
    const previous = JSON.parse(first).snapshots.find(
      (s: { key: string }) => s.key === key,
    );
    expect(
      JSON.parse(
        files.get(`snapshots/versions/${previous.version}/${key}.json`)!,
      ),
    ).toEqual([]);
    files.delete(pointer);
    fail = "manifest.json";
    await expect(publish()).rejects.toThrow("denied");
    expect(files.has(pointer)).toBe(false);
  } finally {
    send.mockRestore();
    await db.cleanup();
    process.env = env;
  }
});
