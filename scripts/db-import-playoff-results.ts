#!/usr/bin/env tsx

// Imports playoff round results from the local fantrax-playoffs.json mapping
// into the playoff_results database table — without requiring a full re-sync.
//
// Accepts schema versions 2 and 3 and skips teams without round data.
// Use: npm run db:import:playoff-results
// Set USE_REMOTE_DB=true in .env to target remote Turso instead of local.db

import dotenv from "dotenv";
dotenv.config();

if (process.env.USE_REMOTE_DB !== "true") {
  process.env.TURSO_DATABASE_URL = "file:local.db";
  delete process.env.TURSO_AUTH_TOKEN;
}

console.info(`Import to DB: ${process.env.TURSO_DATABASE_URL}`);

import { readFileSync } from "fs";
import path from "path";
import { spawnSync } from "child_process";
import { getDbClient } from "../src/db/client.js";
import {
  type PlayoffResultTeam,
  writePlayoffResults,
} from "../src/playwright/standings-results.js";
import { selectImportSeasons } from "./import-season.js";

const PLAYOFFS_PATH = path.resolve(
  "src",
  "playwright",
  ".fantrax",
  "fantrax-playoffs.json",
);

type Season = {
  year: number;
  teams: PlayoffResultTeam[];
};

type PlayoffsFile = {
  schemaVersion: number;
  seasons: Season[];
};

const main = async () => {
  let raw: string;
  try {
    raw = readFileSync(PLAYOFFS_PATH, "utf8");
  } catch {
    console.error(
      `❌  Could not read ${PLAYOFFS_PATH}.\n` +
        `   Run npm run playwright:sync:playoffs first to generate it.`,
    );
    process.exit(1);
  }

  const file = JSON.parse(raw) as PlayoffsFile;

  if (
    (file.schemaVersion !== 2 && file.schemaVersion !== 3) ||
    !Array.isArray(file.seasons)
  ) {
    console.error(
      `❌  Unsupported schema version (${file.schemaVersion ?? "unknown"}).\n` +
        `   Expected schemaVersion 2 or 3. Re-run npm run playwright:sync:playoffs.`,
    );
    process.exit(1);
  }

  const seasons = selectImportSeasons(file.seasons, process.argv.slice(2));
  const db = getDbClient();
  const { upserted, skipped } = await writePlayoffResults(
    db,
    seasons,
    (round) => round ?? undefined,
  );

  await db.execute({
    sql: "INSERT OR REPLACE INTO import_metadata (key, value) VALUES (?, ?)",
    args: ["last_modified", new Date().toISOString()],
  });

  console.log(`✅  Imported playoff results from ${PLAYOFFS_PATH}`);
  console.log(`   Upserted: ${upserted}  Skipped (no round data): ${skipped}`);

  console.log("📸  Regenerating playoff leaderboard snapshot...");
  const snapshotRun = spawnSync(
    "npm",
    ["run", "snapshot:generate", "--", "--scope=leaderboard-playoffs"],
    {
      stdio: "inherit",
      env: process.env,
    },
  );
  if (snapshotRun.status !== 0) {
    throw new Error("Snapshot generation failed after playoff results import");
  }
};

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
