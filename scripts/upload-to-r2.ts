#!/usr/bin/env tsx

// Load environment variables from .env file
import dotenv from "dotenv";
dotenv.config();

import fs from "fs";
import path from "path";
import {
  type S3Client,
  PutObjectCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { CURRENT_SEASON, TEAMS } from "../src/config/index.js";
import {
  type CsvReportType,
  parseReportTypeArg,
  parseSeasonArg,
  parseTeamIdArgs,
} from "./csv-filters.js";
import { connectCsvBackup, uploadCsvIfNeeded } from "./r2-csv.js";

interface UploadStats {
  uploaded: number;
  skipped: number;
  errors: number;
  filesChecked: number;
}

interface ManifestEntry {
  regular: number[];
  playoffs: number[];
}
const fetchExistingManifest = async (
  client: S3Client,
  bucket: string
): Promise<Record<string, ManifestEntry> | null> => {
  try {
    const response = await client.send(
      new GetObjectCommand({ Bucket: bucket, Key: "manifest.json" })
    );
    const body = await response.Body?.transformToString();
    return body ? JSON.parse(body) : null;
  } catch {
    return null;
  }
};

const mergeManifests = (
  existing: Record<string, ManifestEntry> | null,
  local: Record<string, ManifestEntry>
): Record<string, ManifestEntry> => {
  if (!existing) return local;

  const merged = { ...existing };
  for (const [teamId, localEntry] of Object.entries(local)) {
    if (!merged[teamId]) {
      merged[teamId] = localEntry;
      continue;
    }

    const regularSet = new Set([...merged[teamId].regular, ...localEntry.regular]);
    const playoffsSet = new Set([...merged[teamId].playoffs, ...localEntry.playoffs]);

    merged[teamId] = {
      regular: Array.from(regularSet).sort((a, b) => a - b),
      playoffs: Array.from(playoffsSet).sort((a, b) => a - b),
    };
  }

  return merged;
};

const buildManifest = (
  csvDir: string,
  onlySeasonStartYear?: number,
  onlyReportType?: CsvReportType | null,
  onlyTeamIds?: readonly string[] | null,
): Record<string, ManifestEntry> => {
  const manifest: Record<string, ManifestEntry> = {};
  const allowedTeamIds = onlyTeamIds ? new Set(onlyTeamIds) : null;

  for (const team of TEAMS) {
    if (allowedTeamIds && !allowedTeamIds.has(team.id)) {
      continue;
    }

    const teamDir = path.join(csvDir, team.id);
    if (!fs.existsSync(teamDir)) continue;

    const files = fs.readdirSync(teamDir);
    const regular: number[] = [];
    const playoffs: number[] = [];

    for (const file of files) {
      const match = file.match(/^(regular|playoffs)-(\d{4})-(\d{4})\.csv$/);
      if (!match) continue;

      const [, reportType, startYear] = match;
      const season = parseInt(startYear, 10);
      if (
        Number.isFinite(onlySeasonStartYear) &&
        season !== onlySeasonStartYear
      ) {
        continue;
      }
      if (onlyReportType !== null && onlyReportType !== undefined && reportType !== onlyReportType) {
        continue;
      }

      if (reportType === "regular") {
        regular.push(season);
      } else if (reportType === "playoffs") {
        playoffs.push(season);
      }
    }

    manifest[team.id] = {
      regular: regular.sort((a, b) => a - b),
      playoffs: playoffs.sort((a, b) => a - b),
    };
  }

  return manifest;
};

const main = async () => {
  const args = process.argv.slice(2);
  const onlyCurrentSeason = args.includes("--current-only");
  const seasonFilter = parseSeasonArg(args);
  const reportTypeFilter = parseReportTypeArg(args);
  const teamIdsFilter = parseTeamIdArgs(args);
  const forceAll = args.includes("--force");
  const dryRun = args.includes("--dry-run");

  const csvDir = path.resolve(process.cwd(), "csv");
  const { client, bucketName } = connectCsvBackup();

  console.log("🚀 Starting R2 upload...");
  console.log(
    `   Mode: ${
      seasonFilter !== null
        ? `Season ${seasonFilter}-${seasonFilter + 1}`
        : onlyCurrentSeason
          ? "Current season only"
          : "All seasons"
    }`
  );
  console.log(`   Report type: ${reportTypeFilter ?? "all"}`);
  console.log(`   Teams: ${teamIdsFilter?.join(", ") ?? "all"}`);
  console.log(`   Force upload: ${forceAll}`);
  console.log(`   Dry run: ${dryRun}`);
  console.log("");

  const stats: UploadStats = {
    uploaded: 0,
    skipped: 0,
    errors: 0,
    filesChecked: 0,
  };

  // Upload CSV files
  const allowedTeamIds = teamIdsFilter ? new Set(teamIdsFilter) : null;

  for (const team of TEAMS) {
    if (allowedTeamIds && !allowedTeamIds.has(team.id)) {
      continue;
    }

    const teamDir = path.join(csvDir, team.id);
    if (!fs.existsSync(teamDir)) {
      console.log(`⚠️  Team ${team.id} (${team.name}): No CSV directory, skipping`);
      continue;
    }

    console.log(`📂 Team ${team.id} (${team.name}):`);
    const files = fs.readdirSync(teamDir);

    for (const file of files) {
      if (!file.endsWith(".csv")) continue;

      stats.filesChecked++;
      const match = file.match(/^(regular|playoffs)-(\d{4})-(\d{4})\.csv$/);
      if (!match) {
        console.log(`  ⚠️  Invalid filename: ${file}`);
        continue;
      }

      const [, reportType, startYear] = match;
      const season = parseInt(startYear, 10);

      if (seasonFilter !== null && season !== seasonFilter) {
        continue;
      }
      if (reportTypeFilter !== null && reportType !== reportTypeFilter) {
        continue;
      }

      // Skip historical data if only-current-season mode
      if (seasonFilter === null && onlyCurrentSeason && season < CURRENT_SEASON) {
        continue;
      }

      const localPath = path.join(teamDir, file);
      const r2Key = `${team.id}/${file}`;

      try {
        if (dryRun) {
          console.log(`  🔍 Would upload: ${r2Key}`);
          stats.uploaded++;
        } else {
          const uploaded = await uploadCsvIfNeeded(
            client,
            bucketName,
            localPath,
            r2Key,
            forceAll || season === CURRENT_SEASON
          );
          if (uploaded) {
            console.log(`  ✅ Uploaded: ${r2Key}`);
            stats.uploaded++;
          } else {
            console.log(`  ⏭️  Skipped (exists): ${r2Key}`);
            stats.skipped++;
          }
        }
      } catch (error) {
        console.error(`  ❌ Error uploading ${r2Key}:`, error);
        stats.errors++;
      }
    }
  }

  // Upload manifest
  console.log("");
  console.log("📋 Generating manifest...");

  let manifest: Record<string, ManifestEntry>;
  if (
    onlyCurrentSeason ||
    seasonFilter !== null ||
    reportTypeFilter !== null ||
    teamIdsFilter !== null
  ) {
    // In current-only mode, merge local seasons into existing R2 manifest
    // to preserve historical season entries not present on local disk
    console.log("  📥 Fetching existing manifest from R2 for merge...");
    const existingManifest = await fetchExistingManifest(client, bucketName);
    const localManifest =
      seasonFilter !== null
        ? buildManifest(csvDir, seasonFilter, reportTypeFilter, teamIdsFilter)
        : buildManifest(csvDir, undefined, reportTypeFilter, teamIdsFilter);
    manifest = mergeManifests(existingManifest, localManifest);
    if (existingManifest) {
      console.log("  🔀 Merged local seasons into existing manifest");
    } else {
      console.log("  ⚠️  No existing manifest found, using local manifest");
    }
  } else {
    manifest = buildManifest(csvDir, undefined, reportTypeFilter, teamIdsFilter);
  }

  const manifestJson = JSON.stringify(manifest, null, 2);

  if (dryRun) {
    console.log("  🔍 Would upload: manifest.json");
  } else {
    await client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: "manifest.json",
        Body: manifestJson,
        ContentType: "application/json",
      })
    );
    console.log("  ✅ Uploaded: manifest.json");
  }

  // Upload last-modified timestamp
  const timestampFile = path.join(csvDir, "last-modified.txt");
  if (fs.existsSync(timestampFile)) {
    const timestamp = fs.readFileSync(timestampFile, "utf-8");
    if (dryRun) {
      console.log("  🔍 Would upload: last-modified.txt");
    } else {
      await client.send(
        new PutObjectCommand({
          Bucket: bucketName,
          Key: "last-modified.txt",
          Body: timestamp,
          ContentType: "text/plain",
        })
      );
      console.log("  ✅ Uploaded: last-modified.txt");
    }
  }

  console.log("");
  console.log("📊 Summary:");
  console.log(`   Files checked: ${stats.filesChecked}`);
  console.log(`   Uploaded: ${stats.uploaded}`);
  console.log(`   Skipped: ${stats.skipped}`);
  console.log(`   Errors: ${stats.errors}`);
  console.log("");
  console.log("✨ Done!");
};

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
