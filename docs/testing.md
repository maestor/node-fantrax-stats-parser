# Testing

Use `intelligence-testing` for real usage stories and the highest-signal failing test. [AGENTS](../AGENTS.md) owns review acceptance and final verification.

## Commands and gates

| Command | Purpose |
| --- | --- |
| `npm test` | Jest suite |
| `npm run test:watch` | Watch mode |
| `npm run test:coverage` | Runtime coverage gate |
| `npm run test:integration` | DB-backed tests in-band with temporary SQLite files |
| `npm run test:imports` | Browser-free regular/playoff import behavior tests |
| `npm run test:playwright:login` | Browser-free manual-login session and secret export checks |
| `npm run test:automation` | Daily orchestration/checkpoints, strict scrape recovery, seasonal DB imports, pipeline failures, and CSV backup transfers |
| `npm run verify` | Lint, types, Knip, build, coverage after acceptance |

The [CI workflow](../.github/workflows/ci.yml) runs only for pull requests targeting `main`.

[jest.config.cjs](../jest.config.cjs) owns the 100% statement/branch/function/line gates and exact exclusions. Do not lower thresholds or add coverage exclusions without discussion. Coverage includes runtime/domain modules; operational `src/playwright/**`, test infrastructure, entrypoint wrappers, and the thin DB client are excluded according to that config.

Jest uses SWC to transpile TypeScript to CommonJS with source maps. `NODE_OPTIONS=--experimental-vm-modules` lets Jest load ESM dependencies such as rou3. Run `npm run typecheck` to check types in source, scripts, and tests. Tests live under `src/__tests__/`.

## Choose the layer

- For routes → services → queries, prefer real temporary SQLite integration tests over mocked delegation assertions. `integration-db.ts` isolates DB/environment state and uses the same `src/db/schema.ts` as migrations.
- Validate real route responses against OpenAPI through `openapi-schema.ts`; use lightweight route checks for non-DB cases.
- Once integration tests protect happy paths, remove duplicate query fan-out/default-forwarding/service wiring tests. Omitted-season/default-window selection, season labels, and row normalization belong in route integration when observable there.
- Keep focused units for scoring, CSV mapping, auth parsing, cache normalization, snapshots, and meaningful aggregation/merge/sort/error cases.
- Mock external boundaries narrowly (`db/queries` or `db/client` as appropriate), not entire cross-layer behavior. Use temp DBs for higher-level persistence behavior.
- Cover changed behavior, realistic edge cases, promise failures, and new routes. Reuse existing integration helpers rather than duplicating fixtures. Do not invent mock-heavy tests solely to satisfy coverage.
- Do not import operational `src/playwright/**` entrypoints into Jest. Extract pure parsing/normalization into a non-CLI module when it needs runtime unit coverage.

## Roster import recovery

`npm run test:imports` runs the real regular and playoff CLIs with fixture HTTP responses and a stubbed post-import process boundary. It uses temporary auth/mapping/output files and makes no live Fantrax requests or DB/R2 imports. No browser installation or launch is needed; `test:playwright:regular` remains a compatibility alias.

The scenarios protect historical/current date parameters, team-specific playoff windows, bounded concurrency, cookie scoping, retries, invalid/truncated exports, authentication rejection, completed-CSV preservation, and downstream season/report filtering. These operational checks stay outside Jest and the runtime coverage gate.

## Login session export

The login checks run the real login CLI with fixture browser/API boundaries and temporary files. They cover initial export, renewal without archive DOM elements, failed or incomplete league-list responses, cancellation, secret-size rejection, private file permissions, and full session recovery from gzip + Base64 without launching a browser or accessing live Fantrax.

## Automation fixtures

`test:automation` runs the coordinator with subprocess fixtures and real temporary SQLite metadata, plus result importers against the production schema in temporary SQLite databases. It verifies current-season routing, Helsinki date transitions, offseason transactions, finalization/retry/correction behavior, historical-data preservation, strict scrape failure, explicit environment precedence, and secret restoration. Fixtures stand in for external downloads, browsers, and snapshot subprocesses.

The suite also runs the CSV backup commands with a fixture S3 client and temporary files to verify filters, object keys and metadata, manifests, pagination, dry runs, overwrites, and transfer errors. CI runs these checks alongside the import and login checks.

## Coverage gaps and exports

If realistic coverage is difficult, explain the gap and propose integration or boundary-mocking options before changing exclusions. A covered helper can still be unused at runtime: `npm run unused` checks production exports separately. [Development](development.md#code-conventions) owns the `@internal` convention.
