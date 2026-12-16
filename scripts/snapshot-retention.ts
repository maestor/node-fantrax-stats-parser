import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import {
  createSnapshotR2Client,
  getSnapshotPrefix,
  isMissingObjectError,
  SNAPSHOT_MANIFEST_KEY,
} from "../src/infra/snapshots/store.js";
import { retryR2Operation } from "../src/infra/r2/retry.js";

const week = 7 * 24 * 60 * 60 * 1000;
const statsKey =
  /^(players|goalies)\/combined\/(regular|playoffs|both)\/team-\d+$/;
const digest = /^[a-f0-9]{64}$/;

function activeVersions(raw: string, root: string) {
  const manifest = JSON.parse(raw);
  if (
    manifest?.schemaVersion !== 2 ||
    !Array.isArray(manifest.snapshots) ||
    !Number.isFinite(Date.parse(manifest.generatedAt))
  ) {
    throw new Error("Expected a complete v2 snapshot manifest");
  }
  const seen = new Set<string>();
  const active = new Map<string, string>();
  for (const entry of manifest.snapshots) {
    const { key, version, bytes } = entry;
    if (
      typeof key !== "string" ||
      !key ||
      seen.has(key) ||
      !Number.isSafeInteger(bytes) ||
      bytes < 0
    ) {
      throw new Error("Invalid or duplicate snapshot descriptor");
    }
    seen.add(key);
    // Legacy entries have no version. Leave their entire logical key alone.
    if (version === undefined) continue;
    if (
      !statsKey.test(key) ||
      typeof version !== "string" ||
      !digest.test(version)
    ) {
      throw new Error("Unexpected versioned snapshot descriptor");
    }
    active.set(key, `${root}${version}/${key}.json`);
  }
  if (!active.size) throw new Error("No versioned stats in manifest");
  return active;
}

export async function pruneStatsVersions(
  client: S3Client,
  bucket: string,
  prefix: string,
  apply: boolean,
  now = Date.now(),
) {
  const root = `${prefix}/versions/`;
  const ledger = `${prefix}/retention/stats.json`;
  const read = (Key: string) =>
    retryR2Operation(`Read ${Key}`, async () => {
      const result = await client.send(
        new GetObjectCommand({ Bucket: bucket, Key }),
      );
      if (!result.Body) throw new Error(`Missing R2 body for ${Key}`);
      return result.Body.transformToString();
    });
  const readManifest = () => read(`${prefix}/${SNAPSHOT_MANIFEST_KEY}.json`);
  const raw = await readManifest();
  const active = activeVersions(raw, root);
  const missing = new Set(active.values());
  let previous: Record<string, number> = {};
  let lastScan = 0;
  try {
    const state = JSON.parse(await read(ledger));
    previous = state.candidates;
    lastScan = state.scannedAt;
    if (
      !Number.isSafeInteger(lastScan) ||
      lastScan <= 0 ||
      lastScan > now ||
      !previous ||
      typeof previous !== "object" ||
      Array.isArray(previous) ||
      Object.values(previous).some(
        (time) => !Number.isSafeInteger(time) || time <= 0 || time > lastScan,
      )
    ) {
      throw new Error("Invalid stats retention state");
    }
  } catch (error) {
    if (!isMissingObjectError(error)) throw error;
  }

  // Never infer retirement from upload age alone. A years-old version may
  // have been replaced minutes ago. Reuploads restart the grace period.
  const next: Record<string, number> = {};
  const expired: string[] = [];
  let token: string | undefined;
  do {
    const page = await retryR2Operation("List stats versions", () =>
      client.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          Prefix: root,
          ContinuationToken: token,
        }),
      ),
    );
    for (const { Key, LastModified } of page.Contents ?? []) {
      if (!Key?.startsWith(root) || !Key.endsWith(".json")) continue;
      const relative = Key.slice(root.length, -5);
      const slash = relative.indexOf("/");
      const logical = relative.slice(slash + 1);
      if (
        slash < 0 ||
        !digest.test(relative.slice(0, slash)) ||
        !active.has(logical)
      )
        continue;
      if (active.get(logical) === Key) {
        missing.delete(Key);
        continue;
      }
      if (!LastModified || !Number.isFinite(LastModified.getTime())) continue;
      const since =
        LastModified.getTime() >= lastScan ? now : (previous[Key] ?? now);
      if (now - since >= week) expired.push(Key);
      else next[Key] = since;
    }
    if (
      page.IsTruncated &&
      (!page.NextContinuationToken || page.NextContinuationToken === token)
    ) {
      throw new Error("Incomplete R2 listing");
    }
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  if (missing.size)
    throw new Error(
      `Missing ${missing.size} active stats objects. Cleanup aborted.`,
    );
  console.info(
    `${apply ? "Apply" : "Preview"}: ${active.size} active, ${Object.keys(next).length} in grace period, ${expired.length} eligible for deletion`,
  );
  if (!apply) return;

  // Hosted writers share the workflow lock. Also reject out-of-band publication.
  const checkManifest = async () => {
    if ((await readManifest()) !== raw)
      throw new Error("Manifest changed during cleanup");
  };
  for (let i = 0; i < expired.length; i += 1000) {
    const Objects = expired.slice(i, i + 1000).map((Key) => ({ Key }));
    await checkManifest();
    const result = await client.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects, Quiet: true },
      }),
    );
    if (result.Errors?.length)
      throw new Error(`R2 deletion failed: ${result.Errors[0].Code}`);
  }
  await checkManifest();
  await client.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: ledger,
      Body: JSON.stringify({ scannedAt: now, candidates: next }),
      ContentType: "application/json",
    }),
  );
  console.info(`Removed ${expired.length} expired stats versions`);
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 1 || args[0] !== "--apply"))
    throw new Error("Expected no arguments or --apply");
  const bucket = process.env.R2_SNAPSHOT_BUCKET_NAME?.trim();
  if (!bucket) throw new Error("R2_SNAPSHOT_BUCKET_NAME is required");
  await pruneStatsVersions(
    createSnapshotR2Client(),
    bucket,
    getSnapshotPrefix(),
    args.includes("--apply"),
  );
}
