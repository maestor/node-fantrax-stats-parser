import { createHash } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import { CURRENT_SEASON, TEAMS } from "../src/config/index.js";
import { getDbClient } from "../src/db/client.js";
import { getPlayerInputs, getGoalieInputs } from "../src/db/queries.js";
import {
  combinePlayers,
  combineGoalies,
  mergePlayersSameSeason,
  mergeGoaliesSameSeason,
  getPlayersStatsCombined,
  getGoaliesStatsCombined,
} from "../src/features/stats/service.js";
import { getCombinedSnapshotKey } from "../src/infra/snapshots/store.js";
import { availableSeasons } from "../src/shared/seasons.js";
import type { Report, CsvReport } from "../src/shared/types/core.js";
import type { SnapshotGenerationConfig } from "./snapshot-generation.js";

const readInputs = async (teamId: string, seasons: number[]) => ({
  players: await getPlayerInputs(teamId, seasons, "both"),
  goalies: await getGoalieInputs(teamId, seasons, "both"),
});
type Inputs = Awaited<ReturnType<typeof readInputs>>;
type History = Record<string, Inputs>;
type Payload = { key: string; data: unknown };

const digest = (body: string) =>
  createHash("sha256").update(body).digest("hex");

const decodeHistory = (raw: string | null): History => {
  if (!raw) return {};
  try {
    const { checksum, compressed } = JSON.parse(raw);
    if (digest(compressed) === checksum) {
      return JSON.parse(
        gunzipSync(Buffer.from(compressed, "base64")).toString(),
      );
    }
  } catch {
    // A corrupt archive is disposable. Reconstruct it from the DB.
  }
  return {};
};

function select<T extends { season: number }>(
  rows: { report: CsvReport; data: T }[],
  report: Report,
  seasons: Set<number>,
): T[] {
  // History precedes current within each report. Scoring mutates its inputs.
  return (report === "both" ? ["regular", "playoffs"] : [report]).flatMap(
    (kind) =>
      rows
        .filter((row) => row.report === kind && seasons.has(row.data.season))
        .map((row) => ({ ...row.data })),
  );
}

export async function buildStatsSnapshots(
  config: SnapshotGenerationConfig,
  read: (key: string) => Promise<string | null>,
  rebuild: boolean,
) {
  const { rows } = await getDbClient().execute(
    "SELECT value FROM import_metadata WHERE key = 'stats_history'",
  );
  const revision = digest(
    JSON.stringify([CURRENT_SEASON, TEAMS, rows[0]?.value]),
  );
  const key = `history/v1/${revision}`;
  const history = rebuild ? {} : decodeHistory(await read(key));
  const entries: Payload[] = [];
  let changed = false;
  for (const team of TEAMS) {
    const id = team.id;
    if (config.statsTeamIds && !config.statsTeamIds.includes(id)) continue;
    const regular = new Set(await availableSeasons(id, "regular"));
    if (!history[id]) {
      const seasons = new Set([
        ...regular,
        ...(await availableSeasons(id, "playoffs")),
      ]);
      seasons.delete(CURRENT_SEASON);
      history[id] = seasons.size
        ? await readInputs(id, [...seasons])
        : { players: [], goalies: [] };
      changed = true;
    }
    const current = await readInputs(id, [CURRENT_SEASON]);
    const players = history[id].players.concat(current.players);
    const goalies = history[id].goalies.concat(current.goalies);
    // Standalone playoff availability follows skaters with games, including for goalies.
    const playoffs = new Set(
      players
        .filter((row) => row.report === "playoffs")
        .map((row) => row.data.season),
    );
    for (const report of config.statsReportTypes) {
      const seasons = report === "playoffs" ? playoffs : regular;
      const p = select(players, report, seasons);
      const g = select(goalies, report, seasons);
      entries.push(
        {
          key: getCombinedSnapshotKey("players", report, id),
          data: rebuild
            ? await getPlayersStatsCombined(report, id)
            : combinePlayers(report === "both" ? mergePlayersSameSeason(p) : p),
        },
        {
          key: getCombinedSnapshotKey("goalies", report, id),
          data: rebuild
            ? await getGoaliesStatsCombined(report, id)
            : combineGoalies(report === "both" ? mergeGoaliesSameSeason(g) : g),
        },
      );
    }
  }
  const compressed = changed
    ? gzipSync(JSON.stringify(history)).toString("base64")
    : null;
  const archive = compressed && {
    key,
    data: { compressed, checksum: digest(compressed) },
  };
  return { entries, archive };
}
