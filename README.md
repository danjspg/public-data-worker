# Public Data Worker

A small worker service for polling public data sources, tracking cursors and fingerprints, and staging change events.

This repository intentionally contains no end-user data, production application code, or credentials in source. External writes generally use staged events rather than direct production-database access. The bounded planning-development-link jobs are the documented exception: they run only in this public repository's standard GitHub-hosted Actions with repository secrets mapped into isolated job environment variables and never written to logs or artifacts.

## Design

- Public-source polling and finite historical catch-up jobs run here.
- Worker state is stored in a small Postgres database.
- Validated deltas are staged in `change_events` for a downstream private consumer.
- Notification delivery and user-related processing stay outside this repository.

## Planning development links (national backfill and reconciliation)

National planning-reference backfill and reconciliation run here on free standard GitHub-hosted runners (`ubuntu-latest`), not in OpenList Actions or Cloudflare Worker compute.

- `.github/workflows/planning-development-links-backfill.yml` scans the complete production planning dataset with bounded keyset pages, stages only hidden validated candidates (`reviewed=false`, `ON CONFLICT DO NOTHING`), checkpoints in the existing worker database `worker_jobs` table, and can resume after interruption. `workflow_dispatch` defaults to the entire dataset; the daily schedule continues bounded hides-only staging up to 50,000 applications per run and stops doing work once the pass is marked complete.
- `.github/workflows/planning-development-links-reconcile.yml` is manual-dispatch only. It validates staged/auto-managed explicit links, records evidence, and (only with `mode=publish` plus the exact live `/cloudflare-release.json` commit SHA) publishes accepted explicit links and enqueues affected application pages. Manual reviewed links are never selected or rewritten; inferred links are never published.
- Existing worker infrastructure: durable cursors/counters live in `worker_jobs` (no new tables). Public logs contain aggregate counts only; scripts never log proposal text, addresses, references, IDs or credentials and upload no artifacts.
- Repository secrets required and already used by worker jobs: `WORKER_DATABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`. See `docs/PLANNING_DEVELOPMENT_LINKS.md`.

## National geographic enrichment (stopped; Neon staging removed)

The experimental `geo` schema in the worker Neon database was removed during
the 24 December 2026 P0 capacity recovery (database 1,044 MB -> 649 MB).
Geographic refresh/ingest/precompute workflows are disabled and guarded by
`NATIONAL_GEO_NEON_STAGING_ENABLED`; heavy geographic processing must move to
ephemeral PostGIS on standard public GitHub-hosted runners before reactivation.
The official-source registry and reproducible pipeline code remain in
`src/geo/`, with provenance/evidence and retention recommendations in
`docs/GEO_STORAGE_RECOVERY_2026-12-24.md`.

- Stopped workflows: `national-geo-refresh.yml`, `national-geo-ingest.yml`,
  `national-geo-precompute.yml` (disabled; explicit staging guard).
- Read-only/maintenance workflow: `national-geo-maintenance.yml`
  (`status`, `preflight`, `manifest`, `storage-report`; confirmation-gated
  `reclaim`).
- Framework: `src/geo/`, schema reference: `sql/geo/001_geo_schema.sql`, tests:
  `tests/national-geo-framework.test.mjs` and
  `tests/national-geo-recovery.test.mjs`.
- Full inventory, storage findings, provenance evidence, enrichment interface and
  safe rollout plan: `docs/NATIONAL_GEO_ENRICHMENT.md` and
  `docs/GEO_STORAGE_RECOVERY_2026-12-24.md`.

Repository secret required: `WORKER_DATABASE_URL` only. Geo workflows do not
receive production Supabase or Cloudflare credentials.

## Planning application site boundaries

National Planning Application Sites (NPAD) and official Cork City APAS polygon ingestion, reconciliation and audits live in `src/planning-site-boundaries-*.mjs` with documentation in `docs/PLANNING_SITE_BOUNDARIES.md`. Read-only preview and coverage audit require the least-privilege `SUPABASE_PREVIEW_READ_KEY` secret and never receive the service role key; representative staging uses only an isolated ephemeral Postgres service container on the runner (`STAGING_DATABASE_URL`), never the shared worker Neon database. Apply is manual dispatch from `main`, requires the OpenList boundary migration applied first, repository variable `PLANNING_BOUNDARY_APPLY_ENABLED=true` and the protected `planning-site-boundaries-production` environment, and is the only boundary job that receives `WORKER_DATABASE_URL` (small checkpoints only) and `SUPABASE_SERVICE_ROLE_KEY`. The shared deterministic module `src/planning-site-boundary.mjs` is byte-identical to OpenList's `lib/planning-site-boundary.mjs` (SHA-256 pinned in both test suites).

## Historical appeal catch-up

`.github/workflows/historical-appeals.yml` runs a bounded public-source scan three times daily. It resumes from a durable cursor in `worker_jobs`, stores source state in `source_state`, and emits only newly discovered appeal-reference deltas into `change_events`.

The workflow needs one repository secret: `WORKER_DATABASE_URL`.

## Hyperlocal Sold Prices profiles

`.github/workflows/hyperlocal-profiles-refresh.yml` builds compact precomputed
Sold Prices market profiles, reliable-centre neighbours and curated comparison
snapshots for OpenList's Nearby sold prices, Local Lens and comparison tools.
Weekly incremental runs follow the Wednesday PPR publication; a monthly full
rebuild reconciles amendments, nested estates and snapshots. A monthly read-only
validation workflow checks profile invariants and coverage. Heavy aggregation
runs on free standard GitHub-hosted runners; production Supabase receives only
compact service-role read models and no addresses, Eircodes or sale IDs. See
`docs/HYPERLOCAL_SOLD_PRICES.md`.

## Local setup

1. Install Node.js 22 or newer.
2. Run `npm install`.
3. Set `WORKER_DATABASE_URL` to a Postgres connection string.
4. Apply `sql/001_worker_schema.sql`.
5. Run `npm run health`.
6. Run `npm run catchup:appeals` for a bounded catch-up pass.

## Autonomous operations agents

`agents/` contains the version-controlled OpenList autonomous operations framework: six coordinated agents (Production Reliability, Incident Response, Data and Workflow Operations, Performance and Cost Optimisation, Quality and Security, Product and Growth Intelligence), a deterministic coordinator and an independent runtime watchdog. It runs on free public-repository GitHub Actions allowances, keeps confidential state in the private Worker Postgres `work_items` table, and publishes only redacted metrics. See `agents/README.md` for architecture, triggers, authority, credential requirements, cost controls, kill switch, runbooks and Morning Scorecard integration.

Unattended inference uses the non-interactive OpenCode CLI (`opencode run --standalone --archived --format json`) with the existing OpenCode subscription / DeepSeek model allowance, authenticated by `OPENCODE_API_KEY` (model-independent provider adapter also supports explicit direct DeepSeek or OpenAI-compatible/local endpoints). Allowance-aware gating defers discretionary agents at 70% usage, reserves P0/P1 incident response at 90%, skips all calls when rate-limited and never auto-incurs paid overflow. Without a credential agents run deterministic monitoring/reporting only and report inference status as unavailable, not zero. Existing production monitoring and data processing remain separate and are not disabled by the agent kill switch.

## Offline regression tests

Run `npm test` to execute every regression test in `test/` and `tests/`. The suite is fully offline: a preload removes inherited database/API credentials and blocks `fetch`, HTTP/HTTPS, TCP and TLS connections. It runs without installing runtime dependencies.

Run `npm run test:syntax` to syntax-check every `.mjs` file, or `npm run test:all` for both checks.
