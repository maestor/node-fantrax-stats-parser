# API Snapshots

Read-mostly endpoints can be served from generated JSON snapshots. This reduces Turso traffic and can improve response times for historical payloads.

Draft endpoints are currently not snapshotted. `/draft/original`, `/draft/entry`, and `/draft/expansion` stay DB-backed because the payloads are small and effectively static.

## Snapshot-Backed Routes

Current snapshot families are:

- `/career/players`
- `/career/goalies`
- `/career/highlights/{type}` for every supported highlight type, including `most-trades`, `most-claims`, and `most-drops`
- `/leaderboard/regular`
- `/leaderboard/playoffs`
- `/leaderboard/transactions`
- `/players/combined/{reportType}?teamId=<id>` when `startFrom` is omitted or matches the team's default start season
- `/goalies/combined/{reportType}?teamId=<id>` when `startFrom` is omitted or matches the team's default start season

## Generation Behavior

- `db:import:stats` refreshes `import_metadata.last_modified` and then runs `npm run snapshot:generate -- --scope=stats`
- `db:import:stats -- --report-type=regular` regenerates `regular` and `both` combined player/goalie snapshots
- `db:import:stats -- --report-type=playoffs` regenerates `playoffs` and `both` combined player/goalie snapshots only for teams whose playoff CSVs were imported
- `db:import:stats` also refreshes `regular-grinder-without-playoffs` when at least one current-season regular or playoff CSV was successfully imported; historical-only imports and dry runs leave that highlight unchanged
- `db:import:playoff-results` refreshes only `/leaderboard/playoffs`
- `db:import:regular-results` refreshes only `/leaderboard/regular`
- `db:import:transactions` refreshes `import_metadata.last_modified` and then refreshes `/leaderboard/transactions` plus `most-trades`, `most-claims`, `most-drops`, and `reunion-king`; dry runs skip snapshot generation
- snapshots are written locally to `generated/snapshots/`
- when `USE_R2_SNAPSHOTS=true`, generated snapshot JSON is uploaded to the configured R2 bucket and `manifest.json` is uploaded last
- snapshot uploads add `Content-Type: application/json` and `generated-at` metadata
- transient R2/TLS failures retry automatically with exponential backoff

Career lists and other career highlights remain manual-only after stats imports. Existing snapshots continue serving until you regenerate them. After deploying history-only career profiles or recovering additional Fantrax identities, regenerate `--scope=career` so player/goalie lists include the zero-counter identity rows.

## Environment Variables

Base R2 credentials are described in [deployment.md](deployment.md). Snapshot-specific settings are:

```bash
USE_R2_SNAPSHOTS=false
R2_SNAPSHOT_BUCKET_NAME=ffhl-stats-snapshots
R2_SNAPSHOT_PREFIX=snapshots
R2_SNAPSHOT_MAX_ATTEMPTS=4
R2_SNAPSHOT_RETRY_BASE_DELAY_MS=250
SNAPSHOT_DIR=generated/snapshots
SNAPSHOT_CACHE_TTL_MS=60000
```

`R2_SNAPSHOT_BUCKET_NAME` defaults to `R2_BUCKET_NAME` when omitted.

## Manual Generation

```bash
npm run snapshot:generate
npm run snapshot:generate -- --scope=stats --report-type=regular
npm run snapshot:generate -- --scope=stats --report-type=playoffs --team-id=1 --team-id=12
npm run snapshot:generate -- --scope=career --scope=career-highlights
npm run snapshot:generate -- --scope=career-highlights --highlight-type=most-trades,most-claims,most-drops,reunion-king
npm run snapshot:generate -- --scope=transactions
```

`--highlight-type` accepts comma-separated values or repeated flags and requires the `career-highlights` scope (or full generation). Omit it to generate every highlight. Partial generation preserves other snapshots and their manifest entries. Highlight snapshots always aggregate the full league history, including when combined-stats generation is restricted by report type or team.

## Runtime Behavior

At runtime the API:

- tries local snapshots first
- falls back to R2 snapshots when enabled
- falls back to live DB queries if no snapshot is available

Successful responses expose `x-stats-data-source: snapshot` or `x-stats-data-source: db`.

## Stats publication and recovery

Combined player and goalie entries in the v2 manifest select immutable objects under `versions/<sha256>/<logical key>.json`. A missing version uses the legacy path. Other families keep their existing paths. R2 publication reads the remote manifest directly, merges untouched entries on partial runs and uploads with up to six workers. The last write replaces the pointer conditionally against the original ETag (create-only on first publication). Failed payload writes or a conflicting publisher leave the previous stats publication readable. Check the live manifest before retrying an ambiguous timeout. Rerun a conflicting job from the latest DB state. Local files use atomic rename. Serialize local generators.

With R2 credentials configured, the runtime reads the publication pointer from R2. Otherwise it reads the local manifest. The default pointer TTL is 60 seconds. Allow another 15 seconds each for instance and edge caching, up to 90 seconds after successful publication on subsequent GETs. Season and custom-window DB results can take up to 30 seconds after a DB change. An unpublished DB correction does not supersede a published snapshot.

The generator caches unscored historical inputs as checksummed gzip data in JSON under `history/v1/`. The season, team configuration and a stats-only metadata revision determine the key. Each historical CSV replacement changes that revision atomically. Missing teams rebuild on demand. Current rows are shared across reports. Keep separate prefixes and local directories per database. Bump the archive version when input mapping changes. After direct historical SQL edits, run `npm run snapshot:generate -- --scope=stats --rebuild-stats` to replace the archive and use the original DB-backed scoring path for reference. Use the same command at rollover to refresh all teams and reports.

Deploy the API reader before enabling the new generator, then deploy the UI. Purge old long-lived edge entries at cutover. Save the previous manifest and retain its objects and legacy files through rollback. Restore that manifest to roll back stats with the new reader. Before reverting to a legacy reader, refresh legacy files with the old generator against the authoritative DB. Only prune unreferenced versions after caches expire and rollback is no longer needed.

## Weekly R2 retention

[Clean up stats snapshots](../.github/workflows/snapshot-retention.yml) runs Sundays at 14:23 Helsinki time. It shares the [daily import](daily-import.md#github-setup) production environment and concurrency group. The existing snapshot credentials need list, read, write and delete access to the snapshot bucket. No Turso or Fantrax access is needed. Avoid manual publication or rollback outside that queue during cleanup.

The first scheduled run records unreferenced objects in `<prefix>/retention/stats.json` without deleting anything. Later runs remove candidates observed unreferenced for at least seven days. Weekly scheduling and delays can extend retention. Reuploads restart observation. Only hashed combined player and goalie objects with a corresponding versioned key in the live manifest qualify. Active versions, legacy paths, history archives, CSV backups and other families stay untouched. Do not set an age-only lifecycle policy on `versions/`. An active version can be months old.

For a read-only preview, open **Actions → Clean up stats snapshots → Run workflow**, select **main** and leave **apply** unchecked. The log shows active, retained and eligible counts. Checking **apply** runs the scheduled behavior. With snapshot credentials exported, `npm run snapshot:prune` previews the same scope locally. Use the hosted workflow for production changes.

An unreadable or invalid manifest, missing active object, invalid retention record or failed listing stops cleanup before deletion. Each batch rechecks the manifest. After a partial deletion error, resolve the reported problem and rerun. Already removed objects drop out of the next listing. Before restoring a saved manifest, check that its referenced objects still exist. After a manual rollback, reset the retention record by removing only `<prefix>/retention/stats.json` before the next cleanup so observation starts over.
