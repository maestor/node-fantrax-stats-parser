import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { CURRENT_SEASON, TEAMS } from "../../src/config/index.js";

const historic = `${CURRENT_SEASON - 1}-${CURRENT_SEASON}`;
const current = `${CURRENT_SEASON}-${CURRENT_SEASON + 1}`;
const csv = Buffer.from([0xef, 0xbb, 0xbf, 0x22, 0xc3, 0xb6, 0x22, 13, 10]);
const existingManifest = { "3": { regular: [2000], playoffs: [] } };

type Fixture = {
  headHits?: string[];
  pages?: string[][];
  failedKey?: string;
  emptyKey?: string;
};

type Request =
  | { kind: "HEAD" | "GET"; key: string }
  | { kind: "LIST"; prefix: string; token?: string }
  | {
      kind: "PUT";
      key: string;
      body: string | number[];
      contentType: string;
      metadata?: Record<string, string>;
    };

if (process.argv[2] === "--fixture") {
  const [, , , script, ...args] = process.argv;
  const fixture: Fixture = JSON.parse(process.env.R2_TEST_FIXTURE ?? "{}");
  const record = (request: Request) =>
    appendFileSync("requests.jsonl", JSON.stringify(request) + "\n");

  S3Client.prototype.send = (async (
    command:
      | GetObjectCommand
      | HeadObjectCommand
      | ListObjectsV2Command
      | PutObjectCommand,
  ) => {
    assert.equal(command.input.Bucket, "fixture-bucket");
    if (command instanceof ListObjectsV2Command) {
      const { Prefix = "", ContinuationToken } = command.input;
      record({ kind: "LIST", prefix: Prefix, token: ContinuationToken });
      const page = Number(ContinuationToken ?? 0);
      assert.ok(fixture.pages?.[page], `Unexpected listing page ${page}`);
      return {
        Contents: fixture.pages[page].map((Key) => ({ Key, Size: csv.length })),
        IsTruncated: page + 1 < fixture.pages.length,
        NextContinuationToken: String(page + 1),
      };
    }

    const { Key } = command.input;
    assert.ok(Key);
    if (command instanceof HeadObjectCommand) {
      record({ kind: "HEAD", key: Key });
      if (!fixture.headHits?.includes(Key)) throw new Error("Object not found");
      return {};
    }
    if (command instanceof PutObjectCommand) {
      const { Body, ContentType, Metadata } = command.input;
      assert.ok(Buffer.isBuffer(Body) || typeof Body === "string");
      assert.ok(ContentType);
      record({
        kind: "PUT",
        key: Key,
        body: typeof Body === "string" ? Body : [...Body],
        contentType: ContentType,
        metadata: Metadata,
      });
      if (Key === fixture.failedKey) throw new Error("fixture upload failure");
      return {};
    }
    assert.ok(command instanceof GetObjectCommand);
    record({ kind: "GET", key: Key });
    if (Key === "manifest.json") {
      return {
        Body: {
          transformToString: async () => JSON.stringify(existingManifest),
        },
      };
    }
    if (Key === fixture.emptyKey) return {};
    return {
      Body: Readable.from(
        (async function* () {
          yield csv.subarray(0, 4);
          if (Key === fixture.failedKey)
            throw new Error("fixture stream failure");
          yield csv.subarray(4);
        })(),
      ),
    };
  }) as typeof S3Client.prototype.send;

  process.argv = [process.argv[0], script, ...args];
  await import(`../${script}.js`);
} else {
  const setup = (t: TestContext) => {
    const cwd = mkdtempSync(path.join(tmpdir(), "csv-r2-"));
    t.after(() => rmSync(cwd, { force: true, recursive: true }));

    return {
      write(relative: string, value: string | Buffer = csv) {
        const file = path.join(cwd, relative);
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, value);
      },
      read: (relative: string) => readFileSync(path.join(cwd, relative)),
      exists: (relative: string) => existsSync(path.join(cwd, relative)),
      run(
        script: string,
        args: string[] = [],
        fixture: Fixture = {},
        status = 0,
      ) {
        const log = path.join(cwd, "requests.jsonl");
        writeFileSync(log, "");
        const result = spawnSync(
          process.execPath,
          [
            "--import",
            import.meta.resolve("tsx"),
            fileURLToPath(import.meta.url),
            "--fixture",
            script,
            ...args,
          ],
          {
            cwd,
            encoding: "utf8",
            timeout: 10_000,
            env: {
              ...process.env,
              R2_TEST_FIXTURE: JSON.stringify(fixture),
              R2_ENDPOINT: "http://127.0.0.1:1",
              R2_ACCESS_KEY_ID: "fixture",
              R2_SECRET_ACCESS_KEY: "fixture",
              R2_BUCKET_NAME: "fixture-bucket",
              R2_SNAPSHOT_PREFIX: "snapshots-fixture",
            },
          },
        );
        if (result.error) throw result.error;
        assert.equal(result.status, status, result.stdout + result.stderr);
        const requests: Request[] = readFileSync(log, "utf8")
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        return { requests, output: result.stdout + result.stderr };
      },
    };
  };

  const assertCsvPut = (request: Request, key: string, metadata = {}) => {
    assert.equal(request.kind, "PUT");
    assert.ok(request.metadata);
    const { "upload-date": date, ...otherMetadata } = request.metadata;
    assert.equal(new Date(date).toISOString(), date);
    assert.deepEqual(
      { ...request, metadata: otherMetadata },
      {
        kind: "PUT",
        key,
        body: [...csv],
        contentType: "text/csv",
        metadata: {
          "md5-hash": createHash("md5").update(csv).digest("hex"),
          ...metadata,
        },
      },
    );
  };

  test("stats backup honors explicit season and report plus repeated team filters", (t) => {
    const disk = setup(t);
    const first = `1/regular-${historic}.csv`;
    const second = `2/regular-${historic}.csv`;
    for (const key of [
      first,
      second,
      `3/regular-${historic}.csv`,
      `1/playoffs-${historic}.csv`,
      `1/regular-${current}.csv`,
    ]) {
      disk.write(`csv/${key}`);
    }
    disk.write("csv/last-modified.txt", "fixture timestamp\n");
    const flags = [
      "--current-only",
      `--season=${CURRENT_SEASON - 1}`,
      "--report-type=regular",
      "--team-id=2, 1",
      "--team-id=2",
    ];
    const { requests, output } = disk.run("upload-to-r2", flags, {
      headHits: [first],
    });
    assert.match(output, /Teams: 1, 2/);
    const [head1, head2, put, manifestGet, manifestPut, timestampPut] =
      requests;
    assert.deepEqual(
      [head1, head2, manifestGet],
      [
        { kind: "HEAD", key: first },
        { kind: "HEAD", key: second },
        { kind: "GET", key: "manifest.json" },
      ],
    );
    assertCsvPut(put, second);
    assert.deepEqual(manifestPut, {
      kind: "PUT",
      key: "manifest.json",
      contentType: "application/json",
      body: JSON.stringify(
        {
          ...existingManifest,
          "1": { regular: [CURRENT_SEASON - 1], playoffs: [] },
          "2": { regular: [CURRENT_SEASON - 1], playoffs: [] },
        },
        null,
        2,
      ),
    });
    assert.deepEqual(timestampPut, {
      kind: "PUT",
      key: "last-modified.txt",
      body: "fixture timestamp\n",
      contentType: "text/plain",
    });
    assert.equal(requests.length, 6);
    assert.deepEqual(
      disk.run("upload-to-r2", [...flags, "--dry-run"]).requests,
      [{ kind: "GET", key: "manifest.json" }],
    );
    assertCsvPut(
      disk.run("upload-to-r2", [...flags, "--force"], { headHits: [first] })
        .requests[0],
      first,
    );
  });

  test("CSV upload filters reject invalid input before touching R2", (t) => {
    const disk = setup(t);
    for (const script of ["upload-to-r2", "upload-raw-to-r2"]) {
      const result = disk.run(script, ["--report-type=both"], {}, 1);
      assert.match(result.output, /Invalid --report-type value: both/);
      assert.deepEqual(result.requests, []);
    }
    const result = disk.run("upload-to-r2", ["--team-id=2,invalid"], {}, 1);
    assert.ok(
      result.output.includes(
        `Invalid --team-id value: invalid. Valid values: ${TEAMS.map(({ id }) => id).join(", ")}.`,
      ),
    );
    assert.deepEqual(result.requests, []);
  });

  test("transaction backup skips existing historical CSVs and overwrites current or forced CSVs", (t) => {
    const disk = setup(t);
    const old = `transactions/claims-${historic}.csv`;
    const now = `transactions/trades-${current}.csv`;
    disk.write(`csv/${old}`);
    disk.write(`csv/${now}`);
    const fixture = { headHits: [old, now] };
    const { requests, output } = disk.run(
      "upload-transactions-to-r2",
      [],
      fixture,
    );
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[0], { kind: "HEAD", key: old });
    assertCsvPut(requests[1], now);
    assert.match(output, /Skipped existing: 1/);
    assert.deepEqual(
      disk.run("upload-transactions-to-r2", ["--dry-run"]).requests,
      [],
    );
    const forced = disk.run(
      "upload-transactions-to-r2",
      ["--force", `--season=${CURRENT_SEASON - 1}`],
      fixture,
    );
    assert.equal(forced.requests.length, 1);
    assertCsvPut(forced.requests[0], old);
    assert.match(
      disk.run(
        "upload-transactions-to-r2",
        ["--current-only", `--season=${CURRENT_SEASON}`],
        {},
        1,
      ).output,
      /Use either --current-only or --season/,
    );
  });

  test("raw backup forces upload with raw metadata and cleans up only matching files", (t) => {
    const disk = setup(t);
    const file = `colorado-1-regular-${current}.csv`;
    const filtered = `colorado-1-playoffs-${current}.csv`;
    const local = `csv/temp/${file}`;
    const key = `rawFiles/1/${file}`;
    disk.write(local);
    disk.write(`csv/temp/${filtered}`);
    const flags = ["--report-type=regular", `--season=${CURRENT_SEASON}`];
    const fixture = { headHits: [key] };
    assert.deepEqual(
      disk.run("upload-raw-to-r2", [...flags, "--dry-run"], fixture).requests,
      [],
    );
    assert.deepEqual(disk.read(local), csv);
    const failed = disk.run("upload-raw-to-r2", flags, { failedKey: key });
    assert.match(failed.output, /fixture upload failure/);
    assert.deepEqual(disk.read(local), csv);
    for (const keep of [true, false]) {
      const { requests } = disk.run(
        "upload-raw-to-r2",
        [...flags, ...(keep ? ["--keep-temp"] : [])],
        fixture,
      );
      assert.equal(requests.length, 1);
      assertCsvPut(requests[0], key, {
        "source-path": "csv/temp",
        "raw-file": "true",
      });
      assert.equal(disk.exists(local), keep);
      assert.deepEqual(disk.read(`csv/temp/${filtered}`), csv);
    }
  });

  for (const { script, prefix, localDir, files, ignored } of [
    {
      script: "download-from-r2",
      prefix: "",
      localDir: "csv/1",
      files: [
        `1/regular-${historic}.csv`,
        `1/playoffs-${historic}.csv`,
        `1/regular-${current}.csv`,
        `1/playoffs-${current}.csv`,
      ],
      ignored: [
        "manifest.json",
        "last-modified.txt",
        "snapshots-fixture/stats.json",
      ],
    },
    {
      script: "download-transactions-from-r2",
      prefix: "transactions/",
      localDir: "csv/transactions",
      files: [
        `transactions/claims-${current}.csv`,
        `transactions/archive/trades-${current}.csv`,
        `transactions/claims-${historic}.csv`,
        `transactions/trades-${historic}.csv`,
      ],
      ignored: ["transactions/", "transactions/invalid.csv"],
    },
    {
      script: "download-raw-from-r2",
      prefix: "rawFiles/",
      localDir: "csv/temp",
      files: [
        `rawFiles/1/colorado-1-regular-${historic}.csv`,
        `rawFiles/1/colorado-1-playoffs-${historic}.csv`,
        `rawFiles/1/colorado-1-regular-${current}.csv`,
        `rawFiles/1/colorado-1-playoffs-${current}.csv`,
      ],
      ignored: ["rawFiles/"],
    },
  ]) {
    test(`${script} honors listing scope, dry run and force, and keeps bytes on stream failure`, (t) => {
      const disk = setup(t);
      const local = (key: string) => `${localDir}/${path.basename(key)}`;
      const [existing, success, failedKey, emptyKey] = files;
      const pages = prefix
        ? [
            [...ignored, existing],
            [success, failedKey, emptyKey],
          ]
        : [[...ignored, ...files], ["1/second-page.csv"]];
      const fixture = { pages, failedKey, emptyKey };
      const list: Request[] = [{ kind: "LIST", prefix }];
      if (prefix) list.push({ kind: "LIST", prefix, token: "1" });
      disk.write(local(existing), "local bytes");
      assert.deepEqual(
        disk.run(script, ["--dry-run", "--force"], fixture).requests,
        list,
      );
      assert.equal(disk.read(local(existing)).toString(), "local bytes");
      assert.ok(!disk.exists(local(success)));
      const normal = disk.run(script, [], fixture);
      assert.deepEqual(normal.requests, [
        ...list,
        ...files.slice(1).map((key) => ({ kind: "GET", key })),
      ]);
      assert.match(normal.output, /fixture stream failure/);
      assert.match(normal.output, /Empty response body/);
      assert.equal(disk.read(local(existing)).toString(), "local bytes");
      assert.deepEqual(disk.read(local(success)), csv);
      for (const key of [failedKey, emptyKey]) {
        assert.ok(!disk.exists(local(key)));
        disk.write(local(key), "original");
      }
      const forced = disk.run(script, ["--force"], fixture);
      assert.deepEqual(forced.requests, [
        ...list,
        ...files.map((key) => ({ kind: "GET", key })),
      ]);
      assert.deepEqual(disk.read(local(existing)), csv);
      assert.deepEqual(disk.read(local(success)), csv);
      for (const key of [failedKey, emptyKey]) {
        assert.equal(disk.read(local(key)).toString(), "original");
      }
    });
  }
}
