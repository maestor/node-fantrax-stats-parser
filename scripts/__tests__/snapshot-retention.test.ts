import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { load } from "js-yaml";
import {
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { pruneStatsVersions } from "../snapshot-retention.js";

const prefix = "custom/stats";
const logical = "players/combined/regular/team-1";
const hash = (n: number) => n.toString(16).padStart(64, "0");
const object = (n: number, key = logical) =>
  `${prefix}/versions/${hash(n)}/${key}.json`;
const day = 86400000;
const now = Date.parse("2026-12-16T10:00:00Z");
const manifest = {
  schemaVersion: 2,
  generatedAt: new Date(now).toISOString(),
  lastModified: null,
  snapshots: [
    { key: logical, bytes: 20, version: hash(1) },
    { key: "career/players", bytes: 8 },
    { key: "goalies/combined/both/team-2", bytes: 30 },
  ],
};

function fixture() {
  const state = {
    manifest: JSON.stringify(manifest),
    ledger: "",
    writes: 0,
    pages: [[object(1)], [object(2)]],
    deletes: [] as string[][],
    updated: new Map<string, number>(),
    failList: false,
    failDelete: false,
    changeBeforeDelete: false,
    reads: 0,
  };
  const client = new S3Client({ region: "auto" });
  client.send = (async (
    command:
      | GetObjectCommand
      | ListObjectsV2Command
      | PutObjectCommand
      | DeleteObjectsCommand,
  ) => {
    assert.equal(command.input.Bucket, "test");
    if (command instanceof GetObjectCommand) {
      if (command.input.Key === `${prefix}/manifest.json`) {
        state.reads++;
        const body =
          state.changeBeforeDelete && state.reads > 1
            ? state.manifest + " "
            : state.manifest;
        return { Body: { transformToString: async () => body } };
      }
      assert.equal(command.input.Key, `${prefix}/retention/stats.json`);
      if (!state.ledger)
        throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      return { Body: { transformToString: async () => state.ledger } };
    }
    if (command instanceof ListObjectsV2Command) {
      assert.equal(command.input.Prefix, `${prefix}/versions/`);
      const page = Number(command.input.ContinuationToken ?? 0);
      if (page && state.failList) throw new Error("list failed");
      const more = page + 1 < state.pages.length;
      return {
        Contents: state.pages[page].map((Key) => ({
          Key,
          LastModified: new Date(state.updated.get(Key) ?? now - 100 * day),
        })),
        IsTruncated: more,
        NextContinuationToken: more ? String(page + 1) : undefined,
      };
    }
    if (command instanceof PutObjectCommand) {
      assert.equal(command.input.Key, `${prefix}/retention/stats.json`);
      state.writes++;
      state.ledger = String(command.input.Body);
      return {};
    }
    assert.ok(command instanceof DeleteObjectsCommand);
    state.deletes.push(command.input.Delete!.Objects!.map((o) => o.Key!));
    return state.failDelete
      ? { Errors: [{ Key: object(2), Code: "AccessDenied" }] }
      : {};
  }) as typeof client.send;
  const run = (days: number, apply = true) =>
    pruneStatsVersions(client, "test", prefix, apply, now + days * day);
  return { state, run };
}

test("weekly scans retain active, recently retired, republished and unrelated keys across pages", async () => {
  const { state, run } = fixture();
  state.pages[1].push(
    object(3),
    object(4),
    object(5, "career/players"),
    object(6, "goalies/combined/both/team-2"),
    `other/versions/${hash(8)}/${logical}.json`,
    `${prefix}/versions/notes.json`,
  );
  await run(0, false);
  assert.equal(state.writes, 0);
  await run(0);
  assert.equal(state.deletes.length, 0);
  state.manifest = JSON.stringify({
    ...manifest,
    snapshots: [{ key: logical, bytes: 15, version: hash(3) }],
  });
  state.updated.set(object(4), now + 5 * day);
  await run(6);
  assert.equal(state.deletes.length, 0);
  await run(7, false);
  assert.equal(state.writes, 2);
  assert.equal(state.deletes.length, 0);
  await run(7);
  assert.deepEqual(state.deletes, [[object(2)]]);
  state.pages[1] = [object(3), object(4)];
  await run(14);
  assert.deepEqual(state.deletes[1].sort(), [object(1), object(4)].sort());
});

test("a reused object gets a full grace period from the next observation", async () => {
  const { state, run } = fixture();
  await run(0);
  state.updated.set(object(2), now + day);
  await run(9);
  assert.equal(state.deletes.length, 0);
  await run(16);
  assert.deepEqual(state.deletes, [[object(2)]]);
});

test("corrupt retention state and unreadable manifests fail closed", async () => {
  const { state, run } = fixture();
  await run(0);
  state.ledger = JSON.stringify({
    scannedAt: now,
    candidates: { [object(2)]: -1 },
  });
  await assert.rejects(run(8), /Invalid stats retention state/);
  state.manifest = "";
  await assert.rejects(run(8));
  assert.equal(state.writes, 1);
  assert.equal(state.deletes.length, 0);
});

test("incomplete or changing publication and failed listing cannot authorize deletion", async () => {
  const { state, run } = fixture();
  await run(0);
  for (const raw of [
    "",
    "{",
    JSON.stringify({ ...manifest, schemaVersion: 1 }),
    JSON.stringify({ ...manifest, snapshots: [] }),
    JSON.stringify({
      ...manifest,
      snapshots: [...manifest.snapshots, manifest.snapshots[0]],
    }),
    JSON.stringify({
      ...manifest,
      snapshots: [{ key: logical, bytes: 2, version: "bad" }],
    }),
  ]) {
    state.manifest = raw;
    await assert.rejects(run(8));
  }
  state.manifest = JSON.stringify(manifest);
  state.failList = true;
  await assert.rejects(run(8), /list failed/);
  state.failList = false;
  state.pages[0] = [];
  await assert.rejects(run(8));
  state.pages[0] = [object(1)];
  state.reads = 0;
  state.changeBeforeDelete = true;
  await assert.rejects(run(8));
  assert.equal(state.deletes.length, 0);
  assert.equal(state.writes, 1);
});

test("batch deletion respects the S3 limit and surfaces partial failures without advancing state", async () => {
  const { state, run } = fixture();
  state.pages[1] = Array.from({ length: 1001 }, (_, i) => object(i + 2));
  await run(0);
  state.failDelete = true;
  await assert.rejects(run(8), /AccessDenied/);
  assert.equal(state.writes, 1);
  state.failDelete = false;
  await run(9);
  assert.deepEqual(
    state.deletes.map((batch) => batch.length),
    [1000, 1000, 1],
  );
});

test("weekly production cleanup shares the import lock and manual runs default to preview", () => {
  const read = (name: string) =>
    load(
      readFileSync(
        new URL(`../../.github/workflows/${name}.yml`, import.meta.url),
        "utf8",
      ),
    ) as {
      concurrency: { group: string };
      on: {
        schedule: { cron: string }[];
        workflow_dispatch: { inputs: { apply: { default: boolean } } };
      };
      jobs: { cleanup: { environment: string } };
    };
  const cleanup = read("snapshot-retention");
  assert.deepEqual(cleanup.concurrency, read("daily-import").concurrency);
  assert.equal(cleanup.jobs.cleanup.environment, "production");
  assert.equal(cleanup.on.workflow_dispatch.inputs.apply.default, false);
  assert.equal(cleanup.on.schedule[0].cron, "23 14 * * 0");
});
