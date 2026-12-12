#!/usr/bin/env tsx

import dotenv from "dotenv";
dotenv.config();

import fs from "fs";
import path from "path";
import {
  type CsvReportType,
  parseReportTypeArg,
  parseSeasonArg,
} from "./csv-filters.js";
import { connectCsvBackup, putCsv } from "./r2-csv.js";

interface UploadStats {
  checked: number;
  uploaded: number;
  removed: number;
  skippedByFilter: number;
  invalidName: number;
  errors: number;
}

type ParsedRawFile = {
  teamId: string;
  reportType: CsvReportType;
  seasonStartYear: number;
};

const RAW_PREFIX = "rawFiles";

const parseRawFileName = (fileName: string): ParsedRawFile | null => {
  const match = fileName.match(
    /^(.+)-([0-9]+)-(regular|playoffs)-([0-9]{4})-([0-9]{4})\.csv$/,
  );
  if (!match) return null;

  const [, , teamId, reportType, startYear, endYear] = match;
  const seasonStartYear = Number(startYear);
  const expectedEndYear = seasonStartYear + 1;
  if (Number(endYear) !== expectedEndYear) return null;

  return {
    teamId,
    reportType: reportType as CsvReportType,
    seasonStartYear,
  };
};

const main = async () => {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const keepTempFiles = args.includes("--keep-temp");
  const seasonFilter = parseSeasonArg(args);
  const reportTypeFilter = parseReportTypeArg(args);

  const tempDir = path.resolve(process.cwd(), "csv", "temp");
  const { client, bucketName } = connectCsvBackup();

  console.info("🚀 Starting raw CSV upload to R2...");
  console.info(`   Source: ${tempDir}`);
  console.info(`   Prefix: ${RAW_PREFIX}/`);
  console.info(`   Season filter: ${seasonFilter ?? "all"}`);
  console.info(`   Report type filter: ${reportTypeFilter ?? "all"}`);
  console.info("   Upload mode: force overwrite");
  console.info(`   Cleanup temp: ${keepTempFiles ? "false (--keep-temp)" : "true"}`);
  console.info(`   Dry run: ${dryRun}`);
  console.info("");

  if (!fs.existsSync(tempDir)) {
    console.info(`No temp directory found: ${tempDir}`);
    return;
  }

  const files = fs.readdirSync(tempDir).filter((name) => name.endsWith(".csv"));
  if (!files.length) {
    console.info(`No CSV files found in ${tempDir}`);
    return;
  }

  const stats: UploadStats = {
    checked: 0,
    uploaded: 0,
    removed: 0,
    skippedByFilter: 0,
    invalidName: 0,
    errors: 0,
  };

  for (const fileName of files) {
    stats.checked++;
    const localPath = path.join(tempDir, fileName);
    const parsed = parseRawFileName(fileName);

    if (!parsed) {
      stats.invalidName++;
      console.error(`  ⚠️  Invalid raw CSV filename, skipping: ${fileName}`);
      continue;
    }

    if (seasonFilter !== null && parsed.seasonStartYear !== seasonFilter) {
      stats.skippedByFilter++;
      continue;
    }
    if (reportTypeFilter !== null && parsed.reportType !== reportTypeFilter) {
      stats.skippedByFilter++;
      continue;
    }

    const r2Key = `${RAW_PREFIX}/${parsed.teamId}/${fileName}`;
    try {
      if (dryRun) {
        console.info(`  🔍 Would upload: ${localPath} -> ${r2Key}`);
        stats.uploaded++;
        continue;
      }

      const content = fs.readFileSync(localPath);
      await putCsv(client, bucketName, r2Key, content, {
        "source-path": "csv/temp",
        "raw-file": "true",
      });
      console.info(`  ✅ Uploaded: ${r2Key}`);
      stats.uploaded++;

      if (!keepTempFiles) {
        fs.unlinkSync(localPath);
        stats.removed++;
      }
    } catch (error) {
      stats.errors++;
      console.error(
        `  ❌ Error uploading ${fileName}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  console.info("");
  console.info("📊 Summary:");
  console.info(`   Files checked: ${stats.checked}`);
  console.info(`   Uploaded: ${stats.uploaded}`);
  console.info(`   Removed from csv/temp: ${stats.removed}`);
  console.info(`   Skipped by filter: ${stats.skippedByFilter}`);
  console.info(`   Invalid filenames: ${stats.invalidName}`);
  console.info(`   Errors: ${stats.errors}`);
  console.info("");
  console.info("✨ Done!");
};

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
