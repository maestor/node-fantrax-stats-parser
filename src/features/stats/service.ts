import {
  sortItemsByStatField,
  applyPlayerScores,
  applyPlayerScoresByPosition,
  applyGoalieScores,
} from "./scoring.js";
import {
  mapCombinedPlayerDataFromPlayersWithSeason,
  mapCombinedGoalieDataFromGoaliesWithSeason,
} from "./mapping.js";
import { DEFAULT_TEAM_ID } from "../../config/index.js";
import { getPlayersFromDb, getGoaliesFromDb } from "../../db/queries.js";
import { availableSeasons } from "../../shared/seasons.js";
import type {
  Goalie,
  GoalieWithSeason,
  Player,
  PlayerWithSeason,
} from "./types.js";
import type { CsvReport, Report } from "../../shared/types/index.js";

const getRequestedSeasons = async (
  teamId: string,
  report: Report,
  season?: number,
): Promise<number[]> => {
  if (season !== undefined) return [season];
  const seasons = await availableSeasons(teamId, report);
  if (!seasons.length) return [];
  return [Math.max(...seasons)];
};

const getCombinedSeasons = async (
  teamId: string,
  report: Report,
  startFrom?: number,
): Promise<number[]> => {
  const seasons = await availableSeasons(teamId, report);
  return startFrom === undefined
    ? seasons
    : seasons.filter((season) => season >= startFrom);
};

const loadRows = async <Row>(
  query: (teamId: string, season: number, report: CsvReport) => Promise<Row[]>,
  teamId: string,
  report: Report,
  seasons: readonly number[],
): Promise<Row[]> => {
  const reports: CsvReport[] =
    report === "both" ? ["regular", "playoffs"] : [report];
  const rows = await Promise.all(
    reports.flatMap((csvReport) =>
      seasons.map((season) => query(teamId, season, csvReport)),
    ),
  );
  return rows.flat();
};

const mergePlayersSameSeason = (
  players: PlayerWithSeason[],
): PlayerWithSeason[] => {
  const merged = new Map<string, PlayerWithSeason>();

  for (const player of players) {
    const key = `${player.id}-${player.season}`;
    const existing = merged.get(key);

    if (!existing) {
      merged.set(key, {
        ...player,
        score: 0,
        scoreAdjustedByGames: 0,
        scores: undefined,
      });
      continue;
    }

    existing.games += player.games;
    existing.goals += player.goals;
    existing.assists += player.assists;
    existing.points += player.points;
    existing.plusMinus += player.plusMinus;
    existing.penalties += player.penalties;
    existing.shots += player.shots;
    existing.ppp += player.ppp;
    existing.shp += player.shp;
    existing.hits += player.hits;
    existing.blocks += player.blocks;
  }

  return [...merged.values()];
};

const mergeGoaliesSameSeason = (
  goalies: GoalieWithSeason[],
): GoalieWithSeason[] => {
  const merged = new Map<string, GoalieWithSeason>();

  for (const goalie of goalies) {
    const key = `${goalie.id}-${goalie.season}`;
    const existing = merged.get(key);

    if (!existing) {
      merged.set(key, {
        ...goalie,
        score: 0,
        scoreAdjustedByGames: 0,
        scores: undefined,
        gaa: undefined,
        savePercent: undefined,
      });
      continue;
    }

    existing.games += goalie.games;
    existing.wins += goalie.wins;
    existing.saves += goalie.saves;
    existing.shutouts += goalie.shutouts;
    existing.goals += goalie.goals;
    existing.assists += goalie.assists;
    existing.points += goalie.points;
    existing.penalties += goalie.penalties;
    existing.ppp += goalie.ppp;
    existing.shp += goalie.shp;
  }

  return [...merged.values()];
};

const loadPlayers = async (
  teamId: string,
  report: Report,
  seasons: readonly number[],
): Promise<PlayerWithSeason[]> => {
  const players = await loadRows(getPlayersFromDb, teamId, report, seasons);
  return report === "both" ? mergePlayersSameSeason(players) : players;
};

const loadGoalies = async (
  teamId: string,
  report: Report,
  seasons: readonly number[],
): Promise<GoalieWithSeason[]> => {
  const goalies = await loadRows(getGoaliesFromDb, teamId, report, seasons);
  return report === "both" ? mergeGoaliesSameSeason(goalies) : goalies;
};

const scoreAndSortPlayers = (players: Player[]) => {
  const scored = applyPlayerScores(players);
  applyPlayerScoresByPosition(scored);
  return sortItemsByStatField(scored, "players");
};

const scoreAndSortGoalies = (goalies: Goalie[]) =>
  sortItemsByStatField(applyGoalieScores(goalies), "goalies");

export const getPlayersStatsSeason = async (
  report: Report,
  season?: number,
  teamId: string = DEFAULT_TEAM_ID,
) => {
  const seasons = await getRequestedSeasons(teamId, report, season);
  return scoreAndSortPlayers(await loadPlayers(teamId, report, seasons));
};

export const getGoaliesStatsSeason = async (
  report: Report,
  season?: number,
  teamId: string = DEFAULT_TEAM_ID,
) => {
  const seasons = await getRequestedSeasons(teamId, report, season);
  return scoreAndSortGoalies(await loadGoalies(teamId, report, seasons));
};

export const getPlayersStatsCombined = async (
  report: Report,
  teamId: string = DEFAULT_TEAM_ID,
  startFrom?: number,
) => {
  const seasons = await getCombinedSeasons(teamId, report, startFrom);
  const players = await loadPlayers(teamId, report, seasons);
  return scoreAndSortPlayers(
    mapCombinedPlayerDataFromPlayersWithSeason(players),
  );
};

export const getGoaliesStatsCombined = async (
  report: Report,
  teamId: string = DEFAULT_TEAM_ID,
  startFrom?: number,
) => {
  const seasons = await getCombinedSeasons(teamId, report, startFrom);
  const goalies = await loadGoalies(teamId, report, seasons);
  return scoreAndSortGoalies(
    mapCombinedGoalieDataFromGoaliesWithSeason(goalies),
  );
};
