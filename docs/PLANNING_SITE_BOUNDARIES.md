# Planning application site boundaries — public-data-worker operations

This repository ingests official planning application site polygon layers into OpenList's `planning_site_boundaries` tables on GitHub-hosted Actions runners. It reuses the existing worker Postgres (`worker_jobs`) for durable checkpoints and the existing production Supabase project through repository secrets used by other worker jobs. No paid service or new database is introduced.

Two sources are supported through one source-aware pipeline:

| Source key | Layer | Coverage | Freshness signal |
|---|---|---|---|
| `npad_planning_application_sites` (priority 2) | National Planning Application Database — Planning Application Sites (`IrishPlanningApplications/FeatureServer/1`, DHLGH, CC BY 4.0) | All 31 planning authorities; 515,569 polygons observed on 24 Dec 2026 | Grouped `count`, `min/max ETL_DATE`, `min/max ReceivedDate` per authority |
| `corkcity_apas_arcgis` (priority 1) | Cork City Council official `PlanningPolygonAPAS_view` layer (`FeatureServer/0`) | CORKCITY only; 29,911 polygons observed on 24 Dec 2026 (1999–2026; latest 26/45258) | Feature count plus latest `recievedDate` and `EditDate` |

Cork City is the only overlapping authority: its official APAS layer is fresher (Dec 2026) than the national layer's Cork City rows (stop 4 Nov 2025). Deterministic source precedence is lower `source_priority` integer wins; the detail RPC, map RPC and overlap candidate RPC all select only the preferred source for an application, while unattributed/unmatched rows remain stored per source. The shared module assigns priority 1 to `corkcity_apas_arcgis`, 2 to `npad_planning_application_sites` and 99 to any future source.

## Secrets and credentials

Mapped only to job steps (never printed or committed):

- `WORKER_DATABASE_URL` — worker checkpoint database (`worker_jobs`); passed **only** to the protected `apply` job for small per-authority checkpoint rows. Never passed to preview, staging or audit. Do not run geometry staging/backfill against this shared Neon database during the infrastructure recovery gate.
- `NEXT_PUBLIC_SUPABASE_URL` — production Supabase URL.
- `SUPABASE_PREVIEW_READ_KEY` — **required** least-privilege read-only credential for preview, staging and coverage audit (Supabase publishable/anon key or scoped read key). Preview/staging/audit no longer fall back to the service-role key; if this secret is absent those jobs fail closed.
- `SUPABASE_SERVICE_ROLE_KEY` — server-side key; passed **only** to the protected `apply` job. Never exposed to preview, staging or coverage audit.

The `apply` job additionally requires all of:

1. `workflow_dispatch` event (the workflow has no push, pull-request or schedule trigger);
2. `inputs.mode == 'apply'`;
3. `github.ref == 'refs/heads/main'`;
4. repository variable `vars.PLANNING_BOUNDARY_APPLY_ENABLED == 'true'` (not set before approval);
5. GitHub Environment `planning-site-boundaries-production` with required reviewers configured by the repository owner (not yet configured; job cannot run until it is).

The workflow also re-checks `GITHUB_REF` inside the apply step. The preview job receives neither `WORKER_DATABASE_URL` nor `SUPABASE_SERVICE_ROLE_KEY`; it runs with `SUPABASE_PREVIEW_READ_KEY` only, does not read service-role-only stored boundary state (it reports all source rows as new on preview), and never calls write RPCs.

## Files

| File | Purpose |
|---|---|
| `src/planning-site-boundary.mjs` | Shared deterministic module (byte-identical copy of OpenList `lib/planning-site-boundary.mjs`, pinned by SHA-256 test): authority mapping, reference keys/matching, GeoJSON validation, simplification, area/hash/signatures, source priorities/attributions |
| `src/planning-site-boundaries-source.mjs` | ArcGIS REST readers for NPAD and Cork City APAS: source configs, snapshot completeness checks, freshness, paged attribute sweeps, chunked/concurrent geometry by OBJECTID, bounded retries and automatic chunk splitting on size errors |
| `src/planning-site-boundaries-lib.mjs` | Pure build/quarantine/dedupe/diff/scheduling/geometry-verification helpers and apply payload builders; snapshot completeness assessment |
| `src/planning-site-boundaries-sync.mjs` | Resumable incremental sync CLI (preview default): strict snapshot validation, hard batch budget, checkpointing only on complete authorities, rolling geometry verification |
| `src/planning-site-boundaries-staging.mjs` | Representative staging ingestion into isolated worker Postgres `public.boundary_staging_*` tables with read-only production app references; aggregate metrics and national projections only |
| `src/planning-site-boundaries-audit.mjs` | Read-only national coverage audit (aggregate output only) |
| `src/planning-site-boundaries-overlap-audit.mjs` | Read-only Phase 6 spatial-overlap evidence audit (aggregate only) |

## Sync workflow

`.github/workflows/planning-site-boundaries.yml` (manual dispatch only)

- **Preview is the default and performs no Supabase writes and no checkpoint writes.** It fetches the selected source and reports planned inserts/updates/quarantines.
- **Apply requires manual dispatch from `main`** (`mode=apply`) plus the variable and protected environment above. The pending OpenList boundary migration must be applied first; otherwise apply aborts with a clear message.
- Inputs: `mode` (preview/apply), `source` (`npad`/`corkcity`), `limit` (max changed rows this run, 0 = unlimited), `max_batches` (hard cap on apply/write batches including finalization; 0 = unlimited), `full` (ignore freshness shortcut; sweep every selected authority), `refetch_geometry` (repair all geometry), `authority` (comma list; forces a full sweep for them), `geometry_chunk_size` (OBJECTIDs per geometry request, 1–500, default 200), `geometry_concurrency` (1–8, default 4).
- Manual dispatch only: no push, pull-request or schedule trigger. Enable an approved weekly schedule only after rollout gates in the OpenList rollout plan are met.

### How the incremental refresh works

1. **Freshness:** for NPAD, grouped statistics give `count` and `max(ETL_DATE)` per authority; for Cork City APAS, one count plus latest received/edited timestamps. Authorities whose composite freshness key (`count|maxEtl|maxReceived|maxUpdated`) and checkpoint match are skipped. A full sweep is forced every 14 days, on `--full`, and for named authorities. Each source has its own checkpoint key (`planning_site_boundaries_sync_v1` for NPAD, `planning_site_boundaries_sync_v1:corkcity_apas_arcgis` for Cork City).
2. **Strict snapshot completeness:** for each due authority the complete attribute set (no geometry) is fetched and validated before any diff/deactivation: non-zero expected count; matching count before and after the sweep; exact page count/offsets and expected rows per page; no truncated transfers; every row has a valid unique positive `OBJECTID`; unique OBJECTID count equals the expected count; and every row belongs to the selected authority/source name. Any failure marks the authority `incomplete` with issue codes, records **no** deactivation, and leaves the checkpoint unadvanced. A snapshot with zero rows is treated as incomplete, never as "delete everything".
3. **Attribute diff and change detection:** a per-row signature covers references, received date, source area, `Shape__Area`, `Shape__Length`, SiteId, status/type/decision and source — excluding the authority-wide `ETL_DATE` stamp. New, attribute-changed and reactivated OBJECTIDs need geometry.
4. **Rotating geometry verification:** attribute signatures cannot see geometry-only edits. On every full sweep, a deterministic rotating sample (default modulo 10, selected by FNV-1a hash of `source:authority:objectId` plus generation) forces geometry refetch for ~10% of rows. The generation increments on each completed full sweep, so every row is re-verified over ten full sweeps (~20 weeks at a 14-day cadence) without changing normal incremental cost.
5. **Geometry retrieval:** only new, attribute-changed, reactivated or verification OBJECTIDs are requested, in `OBJECTID IN (...)` chunks (default 200 features/request, four requests in flight, capped at 500/8). If ArcGIS returns a size/length error the chunk is recursively split in half. Requests are retried with bounded backoff; query URLs longer than 1,500 characters (notably the NPAD grouped freshness URL, ~2,202 chars) are sent as `application/x-www-form-urlencoded` POSTs because HTTP front doors returned IIS HTML 404s for the long GET URL on GitHub-hosted runners. A small authoritative-majority payload is typical for new applications.
6. **Deterministic build & validate:** GeoJSON normalisation, ring closure/duplicate removal, finite/range/Ireland-envelope check, orientation, self-intersection, hole containment/intersection, area sanity ceiling, display simplification with fallback, SHA-256 geometry hash, compact quarantine record on failure. Matching uses exact canonical authority + reference, then canonical-only key if unique; ambiguity is stored as `ambiguous` with no attachment. Cork City APAS references are source-normalised (`26/45254` → `2645254`) to match NPAD/OpenList reference storage before matching. Duplicate geometry within a batch keeps the lowest OBJECTID and quarantines the copy.
7. **Batched apply:** `openlist_planning_site_boundaries_apply` accepts up to 250 rows and 250 quarantine records per call. The database re-validates geometry and provenance, recomputes geodesic area, re-checks any proposed application link (authority + reference), skips unchanged rows, and returns `inserted/updated/unchanged/rejected/quarantined/deactivated/rejectedRows`. Worker-quarantined records are durably inserted into `planning_site_boundary_quarantine` and any previously published row for that `(source, source_object_id)` is soft-retired (`is_active=false`, `deactivated_at`, `deactivated_reason`) while retaining its historical geometry for audit. Database-rejected rows are also durably quarantined, retired and returned in `rejectedRows`; any rejection makes the authority incomplete so its checkpoint does not advance.
8. **Deactivation, reactivation and re-match:** only after a complete snapshot, all geometry present, zero database rejections, and successful finalization within the hard batch budget, active rows absent from the source sweep are soft-deactivated (`set_active(false)`, reason `source_removed`). Rows reappearing in the source are reactivated through the normal apply path, clearing `deactivated_at`. `openlist_planning_site_boundaries_rematch` links stored `unmatched` rows when an OpenList application later appears (unique candidate only). `openlist_planning_site_boundary_authority_refresh` writes per-source/per-authority counts and freshness; status is keyed by `(source, authority_code)` so sources never overwrite each other.
9. **Hard batch limit and status:** `--max-batches N` caps every apply/finalization write batch in the run, including three reserved finalization batches per authority (deactivation chunks, rematch, status refresh). Truncation marks the authority incomplete and stops further processing. The checkpoint status is `completed` only when the whole selected run finished without incomplete authorities, limit stops or budget stops; otherwise it remains `in_progress` with `partial`/`incompleteReason` and issue codes.
10. **Checkpointing and recovery:** state lives in `worker_jobs.job_key` as `{ version: 2, source, status, startedAt, updatedAt, completedAt, partial, authorities: { CODE: { sourceName, source, etlDate, freshnessKey, featureCount, lastFullSweepAt, lastIncrementalAt, geometryVerificationGeneration, lastGeometryVerificationAt, incomplete, incompleteReason, incompleteIssues, incompleteAt } }, lastCounters }`. Nothing sensitive is stored. Each run recomputes the diff from stored signatures, so interrupted runs resume with remaining changed OBJECTIDs. `--limit`, `--max-batches`, `--full`, `--refetch-geometry`, `--geometry-chunk-size`, `--geometry-concurrency`, `--source` and `--restart` are supported. Only aggregate counts are logged; references, application IDs, addresses and credentials are never printed.

### Commands

```bash
# Read-only preview of one small authority (NPAD)
node src/planning-site-boundaries-sync.mjs --preview --source npad --authority=CARLOW --limit=250

# Read-only preview of Cork City official APAS source
node src/planning-site-boundaries-sync.mjs --preview --source corkcity --limit=250

# Read-only preview with larger geometry chunks / bounded concurrency
node src/planning-site-boundaries-sync.mjs --preview --source npad --authority=CORKCOCO --geometry-chunk-size=200 --geometry-concurrency=4 --limit=500

# Apply pilot (only after migration applied, from main / trusted operator; requires protected environment + variable)
node src/planning-site-boundaries-sync.mjs --apply --source npad --authority=LONGFORD,LEITRIM --limit=0

# National bounded apply run (resumes from checkpoint, hard batch cap)
node src/planning-site-boundaries-sync.mjs --apply --source npad --limit=25000 --max-batches=260
```

GitHub dispatch:

```bash
gh workflow run planning-site-boundaries.yml --repo danjspg/public-data-worker --ref main \
  -f mode=preview -f source=npad -f authority=CARLOW -f limit=250
```

## Representative staging ingestion

`.github/workflows/planning-site-boundaries-staging.yml` (manual dispatch only; no production Supabase writes, no production boundary tables touched)

- Runs a read-only app-reference lookup against production Supabase using `SUPABASE_PREVIEW_READ_KEY` only (no service-role key) and writes validated geometry only to the isolated ephemeral `postgres:17-alpine` service container tables `public.boundary_staging_runs`, `public.boundary_staging_rows`, `public.boundary_staging_quarantine` (JSONB payloads, last 3 runs retained). The workflow never receives `WORKER_DATABASE_URL` and never touches the shared worker Neon database.
- Storage target is always the isolated `STAGING_DATABASE_URL` runner Postgres container (`storageTarget: "ephemeral_runner_postgres"`); no production Supabase tables are written and no production boundary tables are touched.
- Jobs run sequentially (`staging-npad` then `staging-corkcity`) to keep runner memory bounded. Trigger manually with `gh workflow run planning-site-boundaries-staging.yml --repo danjspg/public-data-worker --ref main -f target=all` (no push or schedule trigger).
- Defaults: NPAD authorities `LEITRIM,CARLOW,KILDARE`, all rows (`limit=0`); Cork City APAS `CORKCITY`; chunk size 200, concurrency 4.
- The uploaded aggregate JSON artifacts (`staging-npad-report.json`, `staging-corkcity-report.json`) report: rows processed/valid/quarantined/matched/unmatched/ambiguous/duplicate; geometry requests and average features per request; authoritative/display JSON byte distributions (mean/p50/p95/p99/max); area quantiles; snapshot/application-index/geometry/validation/storage-insert timings; rows/s and requests/s throughput; staging relation sizes; and linear national projections (source rows, duration, authoritative/display JSON GB) using the full national source totals (515,569 NPAD; 29,911 Cork City). Staging JSONB sizes exclude PostGIS/toast/GiST overhead; projections are order-of-magnitude planning inputs, not production measurements.
- Results from the 24 Dec 2026 staging run are recorded in OpenList `docs/planning-site-boundaries/remediation-report.md` and `architecture.md`.

## Coverage audit

`.github/workflows/planning-site-boundary-audit.yml` runs `src/planning-site-boundaries-audit.mjs` read-only (SELECT only) with `SUPABASE_PREVIEW_READ_KEY` only (no service role) and publishes aggregate JSON/Markdown (no references, IDs or addresses). Output: OpenList applications vs reliably matched applications by authority and registration year, source polygons matched/unmatched/ambiguous, multi-part counts, freshness/ETL dates.

## Overlap evidence audit (Phase 6)

`src/planning-site-boundaries-overlap-audit.mjs` calls `openlist_planning_site_overlap_candidates_compute` per authority (read-only) and writes aggregate counts/quantiles only. It classifies pairs as `existing_relationship_spatial_support` (existing `planning_development_links` row) or `spatial_overlap_only_candidate`, and never writes relationships. Uses preferred source per application. Requires the boundary migration; not yet run against production.

## Staging schema (ephemeral runner Postgres only)

Created idempotently by the staging script in the isolated `postgres:17-alpine` service container on the GitHub-hosted runner. It never uses the shared worker Neon database. Measured 24 Dec 2026 runs (before worker Neon incident, using runner fallback): NPAD LEITRIM/CARLOW/KILDARE 23,154 rows → 22,985 valid / 169 quarantine, 22,983 matched, 117 geometry requests, 148 s total (133.5 s app index); Cork City APAS 29,911 rows → 29,841 valid / 70 quarantine, 10,967 matched, 150 geometry requests, 148 s total. Full aggregate reports are in the OpenList repository at `docs/planning-site-boundaries/evidence/staging-*-2026-12-24.json`.

Created idempotently by the staging script in the isolated runner database only:

- `public.boundary_staging_runs (id, started_at, finished_at, source, authorities, chunk_size, concurrency, stats jsonb)`
- `public.boundary_staging_rows (run_id, source, source_object_id, authority_code, application_number, reference_key, match_status, match_method, validation_status, area_m2, source_area_value, source_bytes, display_bytes, source_geometry jsonb, display_geometry jsonb)`
- `public.boundary_staging_quarantine (run_id, source, source_object_id, authority_code, application_number, reason_code, source_bytes, raw_geometry jsonb)`

## Storage admission and canonical geometry contract

Neon worker Postgres is protected operational infrastructure, not bulk geometry storage or experimental staging:

- **Hard storage admission control:** `src/worker-storage-admission.mjs` reads `pg_database_size(current_database())` and refuses writes above `WORKER_STORAGE_LIMIT_MB` (default `1024`) minus `WORKER_STORAGE_RESERVE_MB` (default `128`). It is enforced before boundary sync checkpoint writes and before every `geo.ingest_page` page (2× JSON-size estimate for indexes/TOAST); `sql/geo/001_geo_schema.sql` mirrors the 1024 MB − 128 MB ceiling inside the database function (applies on the next `geo` migration). Current measured worker DB size: **836 MB / 1024 MB** (geo features 187 MB), leaving ~188 MB free before the reserve; large experiments must not target Neon.
- **Expensive spatial processing:** runs on ephemeral PostGIS in public GitHub Actions runners or production Supabase PostGIS RPCs, not in worker Neon. Boundary staging uses only an isolated `postgres:17-alpine` service container on the runner (`STAGING_DATABASE_URL`, `storageTarget: ephemeral_runner_postgres`); boundary apply writes only small checkpoint rows in `worker_jobs` and stores boundary geometry in production Supabase.
- **Canonical planning site geometry:** production Supabase `public.planning_site_boundaries` (`geom_source`, `geom_display`, RPCs `openlist_planning_site_boundaries_for_application` / `openlist_planning_site_boundaries_map`) is the single canonical store for NPAD and official Cork City APAS application site boundaries. Geo enrichment consumes canonical geometry supplied from production OpenList; `src/planning-site-geometry-contract.mjs` blocks importing/staging planning-boundary datasets (`npad`, `planning_site_boundaries`, `PlanningPolygonAPAS`, `IrishPlanningApplications/FeatureServer/1`) into the worker `geo` schema, and the registry/ingest paths enforce the check. Do not create duplicate boundary ingestion, storage or processing in the worker database.

## Tests

```bash
npm test        # full offline suite (243 tests on current main; includes 30 boundary tests in tests/planning-site-boundaries*.test.mjs and storage-admission/contract tests)
npm run test:syntax
```

The remediation tests cover snapshot completeness failures (count drift, page/offset/size mismatch, truncation, duplicate/invalid OBJECTIDs, authority mismatch, empty snapshot), missing authority freshness marked incomplete, preview refusing service-role fallback, source adapters/Cork freshness, chunked geometry concurrency and split-on-size, rolling geometry verification, end-to-end mocked sync (incomplete snapshot leaves rows active and checkpoint unadvanced; database rejection is quarantined, retired and does not advance; worker quarantine retires published rows; missing geometry; hard `--max-batches`; successful completion; source-specific job keys), and staging helpers.

The shared module parity pin (LF-normalised SHA-256 `54add7cfddb420f4baca0ee08263c57864f43e7dc7982d344dbd91a683d1913d`) is asserted in both repositories; changing `src/planning-site-boundary.mjs` requires updating the OpenList copy and both pins.
