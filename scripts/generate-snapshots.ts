#!/usr/bin/env tsx

import dotenv from "dotenv";
dotenv.config();

if (process.env.USE_REMOTE_DB !== "true") {
  process.env.TURSO_DATABASE_URL = "file:local.db";
  delete process.env.TURSO_AUTH_TOKEN;
}

import {
  publishSnapshots,
  shouldUploadToR2,
  type SnapshotEntry,
} from "./publish-snapshots.js";
import {
  getR2SnapshotMaxAttempts,
  getR2SnapshotRetryBaseDelayMs,
} from "../src/infra/r2/retry.js";
import {
  resolveSnapshotGenerationConfig,
  type SnapshotGenerationConfig,
} from "./snapshot-generation.js";
import {
  getCareerGoaliesData,
  getCareerHighlightsData,
  getCareerPlayersData,
} from "../src/features/career/service.js";
import {
  getPlayoffLeaderboardData,
  getRegularLeaderboardData,
  getTransactionLeaderboardData,
} from "../src/features/leaderboard/service.js";
import {
  CAREER_GOALIES_SNAPSHOT_KEY,
  CAREER_PLAYERS_SNAPSHOT_KEY,
  PLAYOFFS_LEADERBOARD_SNAPSHOT_KEY,
  REGULAR_LEADERBOARD_SNAPSHOT_KEY,
  TRANSACTIONS_LEADERBOARD_SNAPSHOT_KEY,
  getSnapshotBucketName,
  getCareerHighlightsSnapshotKey,
  getSnapshotPrefix,
} from "../src/infra/snapshots/store.js";
import { getLastModifiedFromDb } from "../src/db/queries.js";
const buildSnapshotEntries = async (
  config: SnapshotGenerationConfig,
): Promise<SnapshotEntry[]> => {
  const entries: SnapshotEntry[] = [];

  if (config.scopes.includes("career")) {
    entries.push({
      key: CAREER_PLAYERS_SNAPSHOT_KEY,
      data: await getCareerPlayersData(),
    });
    entries.push({
      key: CAREER_GOALIES_SNAPSHOT_KEY,
      data: await getCareerGoaliesData(),
    });
  }

  if (config.scopes.includes("career-highlights")) {
    for (const type of config.careerHighlightTypes) {
      entries.push({
        key: getCareerHighlightsSnapshotKey(type),
        data: await getCareerHighlightsData(type),
      });
    }
  }

  if (config.scopes.includes("leaderboard-regular")) {
    entries.push({
      key: REGULAR_LEADERBOARD_SNAPSHOT_KEY,
      data: await getRegularLeaderboardData(),
    });
  }

  if (config.scopes.includes("leaderboard-playoffs")) {
    entries.push({
      key: PLAYOFFS_LEADERBOARD_SNAPSHOT_KEY,
      data: await getPlayoffLeaderboardData(),
    });
  }

  if (config.scopes.includes("transactions")) {
    entries.push({
      key: TRANSACTIONS_LEADERBOARD_SNAPSHOT_KEY,
      data: await getTransactionLeaderboardData(),
    });
  }

  return entries;
};

const main = async () => {
  const config = resolveSnapshotGenerationConfig(process.argv.slice(2));
  const generatedAt = new Date().toISOString();
  const lastModified = await getLastModifiedFromDb();

  console.info("📸 Generating API snapshots...");
  console.info(`   Target DB: ${process.env.TURSO_DATABASE_URL}`);
  console.info(`   Upload to R2: ${shouldUploadToR2()}`);
  console.info(`   Scopes: ${config.scopes.join(", ")}`);
  if (config.scopes.includes("career-highlights")) {
    console.info(
      `   Highlight types: ${config.careerHighlightTypes.join(", ")}`,
    );
  }
  if (config.scopes.includes("stats")) {
    console.info(`   Stats reports: ${config.statsReportTypes.join(", ")}`);
    if (config.statsTeamIds !== null) {
      console.info(`   Stats teams: ${config.statsTeamIds.join(", ")}`);
    }
  }
  if (shouldUploadToR2()) {
    console.info(
      `   R2 target: ${getSnapshotBucketName()}/${getSnapshotPrefix()}/`,
    );
    console.info(
      "   R2 retry policy: " +
        `${getR2SnapshotMaxAttempts()} attempts, ` +
        `${getR2SnapshotRetryBaseDelayMs()}ms base backoff`,
    );
  }

  const entries = await buildSnapshotEntries(config);
  await publishSnapshots(
    config,
    entries,
    generatedAt,
    lastModified,
    process.argv.includes("--rebuild-stats"),
  );
};

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
