import fs from "fs";
import path from "path";

import { createHash, randomUUID } from "node:crypto";
import {
  PutObjectCommand,
  GetObjectCommand,
  type PutObjectCommandInput,
} from "@aws-sdk/client-s3";
import { buildStatsSnapshots } from "./stats-snapshots.js";
import type { SnapshotGenerationConfig } from "./snapshot-generation.js";
import {
  type SnapshotDescriptor,
  SNAPSHOT_MANIFEST_KEY,
  isMissingObjectError,
  readLocalSnapshot,
  readR2Snapshot,
  createSnapshotR2Client,
  getSnapshotBucketName,
  getSnapshotFilePath,
  getSnapshotObjectKey,
  isR2SnapshotConfigAvailable,
} from "../src/infra/snapshots/store.js";
import {
  retryR2Operation,
  type R2RetryContext,
} from "../src/infra/r2/retry.js";

export type SnapshotEntry = { key: string; data: unknown };

type UploadProgress = {
  completed: number;
  total: number;
};

export const shouldUploadToR2 = (): boolean =>
  process.env.USE_R2_SNAPSHOTS === "true";

const getErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const logR2Retry = ({
  delayMs,
  error,
  maxAttempts,
  nextAttempt,
  operation,
}: R2RetryContext): void => {
  console.warn(
    `⚠️  ${operation} failed: ${getErrorMessage(error)}. ` +
      `Retrying in ${delayMs}ms (${nextAttempt}/${maxAttempts})...`,
  );
};

const logR2UploadSuccess = (
  snapshotKey: string,
  uploadProgress: UploadProgress,
): void => {
  uploadProgress.completed += 1;
  console.info(
    `✅ Uploaded to R2 (${uploadProgress.completed}/${uploadProgress.total}): ` +
      `${getSnapshotObjectKey(snapshotKey)}`,
  );
};

const writeSnapshotFile = (snapshotKey: string, body: string): void => {
  const filePath = getSnapshotFilePath(snapshotKey);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${randomUUID()}`;
  fs.writeFileSync(temporary, body);
  fs.renameSync(temporary, filePath);
};

const uploadSnapshotFile = async (
  snapshotKey: string,
  body: string,
  generatedAt: string,
  condition: Pick<PutObjectCommandInput, "IfMatch" | "IfNoneMatch"> = {},
): Promise<void> => {
  const bucketName = getSnapshotBucketName();
  if (!bucketName) {
    throw new Error("Missing snapshot bucket configuration");
  }

  const objectKey = getSnapshotObjectKey(snapshotKey);

  try {
    await retryR2Operation(
      `R2 upload ${objectKey}`,
      () =>
        createSnapshotR2Client().send(
          new PutObjectCommand({
            Bucket: bucketName,
            Key: objectKey,
            Body: body,
            ...condition,
            ContentType: "application/json",
            Metadata: {
              "generated-at": generatedAt,
            },
          }),
        ),
      logR2Retry,
    );
  } catch (error) {
    throw new Error(
      `Failed to upload R2 snapshot ${bucketName}/${objectKey}: ${getErrorMessage(error)}`,
    );
  }
};

async function readManifest(remote: boolean) {
  if (!remote)
    return {
      raw: await readLocalSnapshot(SNAPSHOT_MANIFEST_KEY),
      condition: {},
    };
  try {
    const response = await createSnapshotR2Client().send(
      new GetObjectCommand({
        Bucket: getSnapshotBucketName(),
        Key: getSnapshotObjectKey(SNAPSHOT_MANIFEST_KEY),
      }),
    );
    if (!response.ETag || !response.Body)
      throw new Error("Incomplete R2 manifest response");
    return {
      raw: await response.Body.transformToString(),
      condition: { IfMatch: response.ETag },
    };
  } catch (error) {
    if (!isMissingObjectError(error)) throw error;
    return { raw: null, condition: { IfNoneMatch: "*" } };
  }
}

export async function publishSnapshots(
  config: SnapshotGenerationConfig,
  entries: SnapshotEntry[],
  generatedAt: string,
  lastModified: string | null,
  rebuild: boolean,
) {
  const remote = shouldUploadToR2();
  if (remote && !isR2SnapshotConfigAvailable())
    throw new Error("Missing R2 snapshot configuration");
  const { raw, condition } = await retryR2Operation(
    "read manifest",
    () => readManifest(remote),
    logR2Retry,
  );
  const merged = new Map<string, SnapshotDescriptor>();
  if (raw !== null && !config.isFullGeneration) {
    const existing = JSON.parse(raw);
    if (![1, 2].includes(existing.schemaVersion ?? 1))
      throw new Error("Unsupported snapshot manifest");
    for (const entry of existing.snapshots) merged.set(entry.key, entry);
  }
  const writes: { key: string; body: string }[] = [];
  if (config.scopes.includes("stats")) {
    const stats = await buildStatsSnapshots(
      config,
      (key) =>
        retryR2Operation(
          "read history",
          () => (remote ? readR2Snapshot(key) : readLocalSnapshot(key)),
          logR2Retry,
        ),
      rebuild,
    );
    entries.push(...stats.entries);
    if (stats.archive)
      writes.push({
        key: stats.archive.key,
        body: JSON.stringify(stats.archive.data),
      });
  }
  for (const { key, data } of entries) {
    const body = JSON.stringify(data);
    const version = key.includes("/combined/")
      ? createHash("sha256").update(body).digest("hex")
      : undefined;
    merged.set(key, { key, version, bytes: Buffer.byteLength(body) });
    writes.push({ key: version ? `versions/${version}/${key}` : key, body });
  }

  const progress = { completed: 0, total: writes.length + 1 };
  // Drain outstanding writes before reporting failure. Never enqueue the pointer here.
  const queue = writes.values();
  let failed = false;
  async function worker() {
    try {
      while (!failed) {
        const next = queue.next();
        if (next.done) return;
        const { key, body } = next.value;
        writeSnapshotFile(key, body);
        if (remote) {
          await uploadSnapshotFile(key, body, generatedAt);
          logR2UploadSuccess(key, progress);
        }
      }
    } catch (error) {
      failed = true;
      throw error;
    }
  }
  const results = await Promise.allSettled(Array.from({ length: 6 }, worker));
  for (const result of results)
    if (result.status === "rejected") throw result.reason;

  const manifest = JSON.stringify(
    {
      schemaVersion: 2,
      generatedAt,
      lastModified,
      snapshots: [...merged.values()].sort((a, b) =>
        a.key.localeCompare(b.key),
      ),
    },
    null,
    2,
  );
  if (remote) {
    await uploadSnapshotFile(
      SNAPSHOT_MANIFEST_KEY,
      manifest,
      generatedAt,
      condition,
    );
    logR2UploadSuccess(SNAPSHOT_MANIFEST_KEY, progress);
  }
  writeSnapshotFile(SNAPSHOT_MANIFEST_KEY, manifest);
  console.info(`✅ Snapshot generation complete (${entries.length} payloads)`);
}
