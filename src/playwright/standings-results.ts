import type { Client } from "@libsql/client";

export type RegularResultTeam = {
  id: string;
  wins: number;
  losses: number;
  ties: number;
  points: number;
  divWins: number;
  divLosses: number;
  divTies: number;
  isRegularChampion?: boolean;
};

export const writeRegularResults = async (
  db: Client,
  seasons: { year: number; teams: RegularResultTeam[] }[],
): Promise<number> => {
  let upserted = 0;
  for (const season of seasons) {
    for (const team of season.teams) {
      await db.execute({
        sql: `INSERT OR REPLACE INTO regular_results
                (team_id, season, wins, losses, ties, points, div_wins, div_losses, div_ties, is_regular_champion)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        args: [
          team.id,
          season.year,
          team.wins,
          team.losses,
          team.ties,
          team.points,
          team.divWins,
          team.divLosses,
          team.divTies,
          team.isRegularChampion ? 1 : 0,
        ],
      });
      upserted++;
    }
  }
  return upserted;
};

export type PlayoffResultTeam = {
  id: string;
  roundReached?: number | null;
  isChampion?: boolean;
};

export const writePlayoffResults = async (
  db: Client,
  seasons: { year: number; teams: PlayoffResultTeam[] }[],
  selectRound: (round: PlayoffResultTeam["roundReached"]) => number | undefined,
): Promise<{ upserted: number; skipped: number }> => {
  let upserted = 0;
  let skipped = 0;
  for (const season of seasons) {
    for (const team of season.teams) {
      const round = selectRound(team.roundReached);
      if (round === undefined) {
        skipped++;
        continue;
      }
      await db.execute({
        sql: `INSERT OR REPLACE INTO playoff_results (team_id, season, round)
              VALUES (?, ?, ?)`,
        args: [team.id, season.year, team.isChampion ? 5 : round],
      });
      upserted++;
    }
  }
  return { upserted, skipped };
};
