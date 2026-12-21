# Testing and reliability audit progress

Branch: `audit/offline-test-reliability`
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
