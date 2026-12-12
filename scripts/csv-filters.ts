import { TEAMS } from "../src/config/index.js";

export type CsvReportType = "regular" | "playoffs";

export const parseSeasonArg = (args: string[]): number | null => {
  const seasonArg = args.find((arg) => arg.startsWith("--season="));
  if (!seasonArg) return null;
  const raw = seasonArg.split("=")[1];
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid --season value: ${raw}`);
  }
  return value;
};

export const parseReportTypeArg = (args: string[]): CsvReportType | null => {
  const reportTypeArg = args.find((arg) => arg.startsWith("--report-type="));
  if (!reportTypeArg) return null;
  const value = reportTypeArg.split("=")[1];
  if (value !== "regular" && value !== "playoffs") {
    throw new Error(`Invalid --report-type value: ${value}`);
  }
  return value;
};

export const parseTeamIdArgs = (args: string[]): string[] | null => {
  const rawTeamIds = args
    .filter((arg) => arg.startsWith("--team-id="))
    .flatMap((arg) => arg.slice("--team-id=".length).split(","))
    .map((value) => value.trim())
    .filter(Boolean);

  if (rawTeamIds.length === 0) return null;

  const teamIds = TEAMS.map((team) => team.id);
  const invalidTeamId = rawTeamIds.find((teamId) => !teamIds.includes(teamId));
  if (invalidTeamId) {
    throw new Error(
      `Invalid --team-id value: ${invalidTeamId}. Valid values: ${teamIds.join(", ")}.`,
    );
  }

  const selectedTeamIds = new Set(rawTeamIds);
  return teamIds.filter((teamId) => selectedTeamIds.has(teamId));
};
