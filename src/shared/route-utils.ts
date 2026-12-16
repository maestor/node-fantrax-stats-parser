import type { IncomingMessage, ServerResponse } from "http";
import { send } from "../http/response.js";
import {
  RESPONSE_TTL_SECONDS,
  buildCacheKey,
  isIfNoneMatchHit,
  makeEtagForJson,
  setCachedOkHeaders,
  setNoStoreHeaders,
} from "../cache.js";
import { loadSnapshot } from "../infra/snapshots/store.js";
import { HTTP_STATUS } from "./http.js";

export type DataSource = "snapshot" | "db";

export type HandlerResult<T = unknown> = {
  data: T;
  dataSource: DataSource;
};

const DATA_SOURCE_HEADER = "x-stats-data-source";

const responseCache = new Map<
  string,
  { expiresAt: number; etag: string; data: unknown; dataSource: DataSource }
>();

const getStatusCode = (err: unknown): number => {
  if (typeof err === "object" && err !== null && "statusCode" in err) {
    const code = Number((err as Record<string, unknown>).statusCode);
    return code || HTTP_STATUS.INTERNAL_SERVER_ERROR;
  }
  return HTTP_STATUS.INTERNAL_SERVER_ERROR;
};

const getErrorBody = (err: unknown): unknown => {
  if (typeof err === "object" && err !== null && "body" in err) {
    return (err as Record<string, unknown>).body;
  }
  return err;
};

/** @internal Test-only export for clearing in-memory route caches. */
export const resetRouteCachesForTests = (): void => {
  responseCache.clear();
};

type QueryParamRequest = { url?: unknown; headers?: Record<string, unknown> };

export const getQueryParam = (
  req: QueryParamRequest,
  key: string,
): string | undefined => {
  if (typeof req.url !== "string") return undefined;

  const host =
    typeof req.headers?.host === "string" ? req.headers.host : "localhost";
  const url = new URL(req.url, `http://${host}`);
  const value = url.searchParams.get(key);
  return value === null ? undefined : value;
};

const sendRouteResult = (
  req: IncomingMessage | undefined,
  res: ServerResponse,
  { data, dataSource, etag }: HandlerResult & { etag?: string },
): void => {
  if (etag !== undefined) setCachedOkHeaders(res, etag);
  res.setHeader(DATA_SOURCE_HEADER, dataSource);
  if (etag !== undefined && isIfNoneMatchHit(req, etag)) {
    res.statusCode = 304;
    res.end();
    return;
  }
  send(res, HTTP_STATUS.OK, data);
};

export const withErrorHandlingCached = async (
  req: IncomingMessage | undefined,
  res: ServerResponse,
  handler: () => Promise<HandlerResult>,
) => {
  const cacheKey = req ? buildCacheKey(req) : undefined;
  const cached = cacheKey ? responseCache.get(cacheKey) : undefined;
  if (cached && cached.expiresAt > Date.now())
    return sendRouteResult(req, res, cached);

  try {
    const { data, dataSource } = await handler();
    let etag: string | undefined;
    if (cacheKey) {
      etag = makeEtagForJson(data);
      const now = Date.now();
      for (const [key, entry] of responseCache) {
        if (entry.expiresAt <= now) responseCache.delete(key);
      }
      responseCache.set(cacheKey, {
        data,
        dataSource,
        etag,
        expiresAt: now + RESPONSE_TTL_SECONDS * 1000,
      });
    }
    sendRouteResult(req, res, { data, dataSource, etag });
  } catch (error) {
    setNoStoreHeaders(res);
    send(res, getStatusCode(error), getErrorBody(error));
  }
};

export const sendNoStore = (
  res: ServerResponse,
  status: number,
  body: unknown,
): void => {
  setNoStoreHeaders(res);
  send(res, status, body);
};

export const loadSnapshotOrFallback = async <T>(
  snapshotKey: string | undefined,
  fallback: () => Promise<T>,
): Promise<HandlerResult<T>> => {
  if (snapshotKey) {
    try {
      const snapshot = await loadSnapshot<T>(snapshotKey);
      if (snapshot !== null) {
        return { data: snapshot, dataSource: "snapshot" };
      }
    } catch {
      // Fall back to live data when snapshot storage is unavailable or malformed.
    }
  }

  return { data: await fallback(), dataSource: "db" };
};
