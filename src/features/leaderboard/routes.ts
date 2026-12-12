import type { RouteHandler } from "../../shared/router.js";
import {
  getPlayoffLeaderboardData,
  getRegularLeaderboardData,
  getTransactionLeaderboardData,
} from "./service.js";
import {
  PLAYOFFS_LEADERBOARD_SNAPSHOT_KEY,
  REGULAR_LEADERBOARD_SNAPSHOT_KEY,
  TRANSACTIONS_LEADERBOARD_SNAPSHOT_KEY,
} from "../../infra/snapshots/store.js";
import {
  loadSnapshotOrFallback,
  withErrorHandlingCached,
} from "../../shared/route-utils.js";

export const getPlayoffsLeaderboard: RouteHandler = async (
  req,
  res,
) => {
  await withErrorHandlingCached(req, res, () =>
    loadSnapshotOrFallback(PLAYOFFS_LEADERBOARD_SNAPSHOT_KEY, () =>
      getPlayoffLeaderboardData(),
    ),
  );
};

export const getRegularLeaderboard: RouteHandler = async (
  req,
  res,
) => {
  await withErrorHandlingCached(req, res, () =>
    loadSnapshotOrFallback(REGULAR_LEADERBOARD_SNAPSHOT_KEY, () =>
      getRegularLeaderboardData(),
    ),
  );
};

export const getTransactionsLeaderboard: RouteHandler = async (
  req,
  res,
) => {
  await withErrorHandlingCached(req, res, () =>
    loadSnapshotOrFallback(TRANSACTIONS_LEADERBOARD_SNAPSHOT_KEY, () =>
      getTransactionLeaderboardData(),
    ),
  );
};
