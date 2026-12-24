# Planning development links — public worker operations

National explicit planning-reference backfill and reconciliation run in this
public repository on free standard GitHub-hosted runners (`ubuntu-latest`).
They use the existing worker Postgres database for durable checkpoints and the
existing production Supabase project through server-side repository secrets.

No OpenList private Actions workflow and no Cloudflare Worker compute is used
for bulk processing. No paid AI/LLM API is used.

## Secrets

Configured as repository Actions secrets (already used by existing worker
jobs), mapped only to the job step environment:

- `WORKER_DATABASE_URL` — durable worker database (`worker_jobs` cursor state)
- `NEXT_PUBLIC_SUPABASE_URL` — production Supabase URL
- `SUPABASE_SERVICE_ROLE_KEY` — production service-role key

Workflows only run on `schedule`/`workflow_dispatch` (never `pull_request`), so
untrusted pull-request code cannot access secrets. Scripts do not print secrets,
proposal text, addresses, applicants, reference lists, application IDs or
sample rows. Errors are redacted before logging or storing in `last_error`.
No artifacts are uploaded.

## Backfill workflow

`.github/workflows/planning-development-links-backfill.yml`

- `workflow_dispatch` defaults: `mode=preview`, `limit=0` (entire dataset),
  `batch_size=500`, `restart=false`. Full apply:
  `mode=apply`, `limit=0` (or bounded preview with `limit=1000`).
- Daily schedule performs bounded hidden-candidate staging (`apply`,
  `limit=50000`) and resumes an unfinished pass from `worker_jobs`. Once
  complete it exits without scanning until an operator dispatches
  `restart=true`.
- Keyset pages by `planning_applications.id` (`id > afterId ORDER BY id LIMIT
  batch_size`), authority-scoped candidate lookups using bounded `.in(reference)`
  chunks, and hidden upserts with `ignoreDuplicates: true` (`ON CONFLICT DO
  NOTHING`). Existing/reviewed/manual links are never modified.
- State is persisted after every successful batch in `worker_jobs`
  (`job_key='planning_development_links_backfill_v1'`) as private cursor/totals
  only. Re-running an interrupted batch is idempotent.

Run from a trusted machine with `gh`:

```bash
gh workflow run planning-development-links-backfill.yml --repo danjspg/public-data-worker \
  -f mode=preview -f limit=1000
gh workflow run planning-development-links-backfill.yml --repo danjspg/public-data-worker \
  -f mode=apply -f limit=0
```

## Reconciliation / publication workflow

`.github/workflows/planning-development-links-reconcile.yml` (manual only)

- `mode=preview` — read-only validation and aggregate counts by authority,
  relationship type and outcome.
- `mode=apply` — records validation evidence/outcomes on hidden/auto-managed
  links only. Does not publish or enqueue pages.
- `mode=publish` — requires `presentation_release_sha` equal to the exact live
  main commit in `https://www.openlist.ie/cloudflare-release.json`; verifies the
  marker before any write, publishes only accepted explicit relationships,
  withdraws invalid auto-managed links, and enqueues only pages whose public
  relationship state changed in `planning_revalidation_queue`.
- Manual reviewed links (`reviewed=true` without engine management evidence) are
  never selected or rewritten; strong/possible inferred links are never
  published by this job.
- State lives in `worker_jobs`
  (`planning_development_links_reconcile_v1:<mode>`) with composite keyset
  pagination. Completed mode checkpoints are skipped on rerun unless
  `restart=true`.

```bash
gh workflow run planning-development-links-reconcile.yml --repo danjspg/public-data-worker \
  -f mode=preview -f limit=0
gh workflow run planning-development-links-reconcile.yml --repo danjspg/public-data-worker \
  -f mode=apply -f limit=0
gh workflow run planning-development-links-reconcile.yml --repo danjspg/public-data-worker \
  -f mode=publish -f presentation_release_sha=<40-char-live-sha> -f limit=0
```

Both workflows share concurrency group `planning-development-links` so backfill
and reconciliation never overlap. Logs are aggregate-only (counts, authority
codes and relationship categories).

## Reference engine parity

The deterministic engine (`src/planning-reference-engine.mjs`) must remain byte-for-byte identical (normalised LF line endings) to OpenList's `lib/planning-reference-engine.mjs`, version `explicit_reference_engine_v2`. Both repositories' offline test suites pin SHA-256 `f0ccb4e979665c982005f3e241191ecbfc4e918af563631fc0cfdab72de25841`; either CI fails if one copy changes without updating both.

## Local tests

```bash
npm run test:all
```

Offline tests cover the deterministic reference engine, full-dataset batching,
resumable checkpoints, idempotent re-runs, debug-safe logs, release-marker
gating, manual-link preservation, withdrawal of invalid auto-managed links,
and workflow security/runners.
