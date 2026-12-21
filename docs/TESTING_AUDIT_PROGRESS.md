# Testing and reliability audit progress

Branch: `audit/offline-test-reliability`
Draft PR: https://github.com/danjspg/public-data-worker/pull/70
Checkout: separate clone of `danjspg/public-data-worker` (no OpenList changes, no production DB access, no live ingestion, no deployment).

## Baseline (before changes)

- Test files discovered: 18 (1 in `test/`, 17 in `tests/`).
- No unified `npm test` script existed.
- Initial run without installed packages: 90 passing tests, 1 failing test file.
  - `tests/planning-category-sweep.test.mjs` failed only because the offline unit test imported `pg` at module load time even though it only uses a fake client.
- After `npm install` (local only): 95 passing tests, 0 failing.
- Existing PR workflows reviewed:
  - `appeal-enrichment-validation.yml`, `bcms-recent-tests.yml`, `verify-discovery-retention.yml`, `verify-active-eplan-worker.yml`, and the pilot/syntax workflows run tests or read-only checks only.
  - Council PR workflows run dry-run/read-only checks on `pull_request`; production Neon writes are guarded by `github.event_name != 'pull_request'` and `github.ref == 'refs/heads/main'`.
  - No existing scheduled production workflows were modified.

## Step 1: unified offline test entrypoint and isolation

- Added `test/offline-setup.mjs` preload: removes inherited database/API credential variables and blocks `fetch`, HTTP/HTTPS, TCP and TLS network access during tests.
- Added `npm test`, `npm run test:syntax`, and `npm run test:all`.
- Made `src/planning-category-sweep.mjs` load `pg` only in its CLI entrypoint so every offline regression test runs without installed runtime dependencies.
- Added `scripts/check-syntax.mjs` and `.github/workflows/offline-quality-gate.yml` (no secrets, no install, no network calls).
- Added `tests/offline-isolation.test.mjs`.

Verification: `npm test` — 97 passing, 0 failing (95 existing + 2 isolation tests), including with `node_modules` temporarily removed. `npm run test:syntax` — 87 files OK.

## Step 2: reliability fixes and regression coverage

Genuine defects repaired:
- `src/procurement-ogp.mjs`: incremental date filtering used `Math.max()` on date strings, which coerces to `NaN`, so incremental runs selected and staged nothing. Replaced with deterministic ISO-string ordering; added regression coverage.
- `src/procurement-ogp.mjs`: failure handling overwrote the durable backfill cursor with `{ failed_at }`; now preserves the prior cursor.
- `src/historical-appeals.mjs`: failure handling overwrote the durable offset cursor with `{}`; now preserves the loaded cursor. Transient failure/not-found lookups also clobbered verified planning references and caused duplicate `historical_appeal_reference` events on recovery; verified references are now preserved and events emit only for newly discovered/changed references. CLI entrypoint is now guarded and exported helpers are testable offline.
- `src/worker-platform.mjs`: retry/dead-letter and stale-lease recovery now clear `leased_at`, and stale recovery repairs the error-message separator.
- `src/current-appeals.mjs`: job status updates no longer erase a previously persisted cursor when no new cursor is supplied, and preserve last completion timestamps.
- `src/eplan-source.mjs`: bounded retry helper now preserves the final retryable HTTP status (e.g. `http_503`) instead of losing it as `fetch_error`, while still bounding detail lookups to two attempts and immediately returning 403/429/404. Exported retry helper for offline tests.
- `src/eplan-lifecycle.mjs` and `src/worker-maintenance.mjs`: split pure/worker logic from CLI connection setup so PR #69 behavior can be tested offline without inheriting credentials or opening a database connection.

Regression coverage added:
- PR #69 behavior: 12-failure source circuit, immediate 403/429 circuit opening, blocked responses deferred not completed, lease restoration on every deferral path, time-budget stop, busy scheduler rollback, maintenance backlog fields.
- Retry limits: dead-letter boundary/delays, stale lease recovery, ePlan detail max 2 attempts, no-retry statuses.
- Cursor persistence: durable campaign cursor helpers, historical appeals cursor updates, OGP failure cursor preservation, bounded backfill advancement.
- Duplicate events: historical appeal reference recovery/replacement, OGP unchanged fingerprint skipping, BCMS recent cursor/field progression and malformed ordering/date handling.
- Strengthened existing BCMS recent-window assertions (bounds, invalid dates, empty/null pages, ordering, exhaustion) and planning-category-sweep transaction/lock assertions without weakening original tests.

Verification: `npm test` — 132 passing, 0 failing across 25 test files; `npm run test:syntax` — 93 files OK. Also verified with `node_modules` temporarily removed and with fake inherited `WORKER_DATABASE_URL`, `DATABASE_URL`, and `OPENAI_API_KEY` environment variables present: the isolated suite still passed 132/132 and the credentials were stripped.

Final before/after counts:
- Before: 18 test files; 95 existing tests passing after local dependency install; offline baseline without dependencies was 90 passing + 1 failing test file (91 total) because one unit test required `pg`.
- After: 25 test files; 132 passing, 0 failing; zero runtime dependencies required to run `npm test`; `npm run test:syntax` checks 93 `.mjs` files.

## Final production-readiness review (PR #70)

Findings and follow-up fixes:
- GitHub CI `offline-tests` failed on Node 22 because `node --test test tests` treated directory arguments as unsupported ESM directory imports. Added `scripts/run-tests.mjs` to discover both directories explicitly and invoke `node --test` with the preload and explicit file list; updated `npm test` / `npm run test:all`.
- `historical-appeals.mjs` staging was not atomic: a `change_events` insert failure after updating `source_state` could permanently suppress the alert. `stageResult` now wraps state + event writes in a transaction with a per-case advisory lock, rolls back on failure, and main propagates staging errors without advancing the batch cursor. Added rollback/retry and concurrency/idempotency regression tests.
- `procurement-ogp.mjs` incremental mode selected a fixed tail slice (`slice(-batch)`) after filtering, so when a 210-day window contained more pending records than the batch size, older pending records could be skipped forever. It now checks fingerprints for all recent candidates and stages a bounded batch of pending records, draining across runs without skipping. Added a multi-run drain regression test plus repeat-run idempotency/changed-record `applied_at` test.
- Added an ePlan lifecycle regression test proving a partial `source_sync_state` failure rolls back the completion transaction and restores the pending lease.

Verification: `npm test` — 136 passing, 0 failing; `npm run test:syntax` — 94 files OK.

## Historical appeals recovery follow-up (pre-merge)

- `RESET_WORKER_CURSOR=true` now genuinely restarts at offset `0` and clears the persisted retry queue instead of retaining the completed cursor offset.
- Transient failed historical lookups are persisted in the `worker_jobs.cursor` JSON as a bounded, deduplicated retry queue (`retry` entries with minimal row data and attempt counts). Future normal scheduled runs automatically retry them:
  - default maximum **3 lookup attempts total** (`CATCHUP_MAX_LOOKUP_ATTEMPTS`, bounded 1–10);
  - default **50 retry lookups per run** (`CATCHUP_RETRY_LIMIT`, bounded 1–500) so runs stay within schedule timeouts;
  - default retry queue limit **1000** (`CATCHUP_RETRY_QUEUE_LIMIT`); new scanning pauses while the queue is full and resumes as retries drain;
  - failed retries keep `source_state` at `lookup_status=failed` and are logged when attempts are exhausted.
- A run with the main scan finished but retries pending stays `last_status='ready'` (not `complete`) so scheduled runs continue retrying; it transitions to `complete` only when scan and retry queue are empty.
- Added `tests/historical-appeals-run.test.mjs` covering manual reset, transient retry success with exactly-once event emission, per-run retry limits and exhaustion, retry-queue scan pausing, and staging DB error cursor preservation.
- OGP backfill positional-cursor limitation documented as separate follow-up issue: https://github.com/danjspg/public-data-worker/issues/71 (no schedule or workflow changes).

Verification: `npm test` — 141 passing, 0 failing; `npm run test:syntax` — 95 files OK.

Remaining operational risks:
- Historical appeal lookups that exhaust the bounded automatic attempts are recorded as `lookup_status=failed`/logged; a manual `RESET_WORKER_CURSOR=true` rescan can retry them later (no silent success).
- OGP backfill ordering limitation is tracked separately in issue #71.
- ePlan/professional source outages intentionally leave gaps pending with bounded per-run retries/circuit breaking; backlog drains only when sources recover.
