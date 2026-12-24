# Planning application site boundaries — public-data-worker operations

This repository ingests the national **Planning Application Sites** polygon layer (National Planning Application Database, published by the Department of Housing, Local Government and Heritage under CC BY 4.0) into OpenList's `planning_site_boundaries` tables on GitHub-hosted Actions runners. It uses the existing worker Postgres (`worker_jobs`) for durable checkpoints and the existing production Supabase project through the same server-side repository secrets used by other worker jobs.

## Secrets

Mapped only to job steps (never printed or committed):

- `WORKER_DATABASE_URL` — worker checkpoint database (`worker_jobs`)
- `NEXT_PUBLIC_SUPABASE_URL` — production Supabase URL
- `SUPABASE_SERVICE_ROLE_KEY` — server-side key (read for preview/audit, RPC writes only with `--apply`)

## Files

| File | Purpose |
|---|---|
| `src/planning-site-boundary.mjs` | Shared deterministic module (byte-identical copy of OpenList `lib/planning-site-boundary.mjs`, pinned by SHA-256 test): authority mapping, reference keys/matching, GeoJSON validation, simplification, area/hash/signatures |
| `src/planning-site-boundaries-source.mjs` | ArcGIS REST reader: grouped freshness, paged attribute sweeps, geometry by OBJECTID, bounded retries |
| `src/planning-site-boundaries-lib.mjs` | Pure build/quarantine/dedupe/diff/scheduling helpers and apply payload builders |
| `src/planning-site-boundaries-sync.mjs` | Resumable incremental sync CLI (preview default) |
| `src/planning-site-boundaries-audit.mjs` | Read-only national coverage audit (aggregate output only) |
| `src/planning-site-boundaries-overlap-audit.mjs` | Read-only Phase 6 spatial-overlap evidence audit (aggregate only) |

## Sync workflow

`.github/workflows/planning-site-boundaries.yml`

- **Preview is the default and performs no Supabase writes or checkpoint writes.** It fetches the ArcGIS data and reports planned inserts/updates/quarantines.
- **Apply requires manual dispatch from `main`** (`mode=apply`); the workflow refuses apply from any other ref. The pending OpenList boundary migration (`supabase/pending-migrations/20261224000000_planning_site_boundaries.sql` in the OpenList repository) must be applied first; otherwise apply aborts with a clear message.
- Inputs: `mode` (preview/apply), `limit` (max changed rows this run, 0 = unlimited), `full` (ignore ETL freshness shortcut; sweep every authority), `refetch_geometry` (repair all geometry), `authority` (comma list; forces a full sweep for those authorities).
- **Manual dispatch only:** the workflow has no push, pull-request or schedule trigger. Enable an approved weekly schedule only after the rollout gates in the OpenList rollout plan are met (schedule the same command with `mode=apply` from `main`).

### How the incremental refresh works

1. ArcGIS grouped statistics give one `count` and `max(ETL_DATE)` per authority. Authorities whose ETL date and count match the checkpoint are skipped. A full sweep is forced every 14 days, on `--full`, and for named authorities.
2. For due authorities, all attribute rows (no geometry) are swept with paged requests. A per-row signature (references, received date, source area, `Shape__Area`, `Shape__Length`, SiteId, status/type/decision — excluding the authority-wide `ETL_DATE` stamp) is compared with stored `source_signature`.
3. Geometry is fetched **only for new, attribute-changed or reactivated OBJECTIDs** in chunks (`OBJECTID IN (...)`), as GeoJSON EPSG:4326.
4. Each feature is validated, normalised, simplified for display, hashed and matched against an in-memory index of the authority's `planning_applications` (`id`, `local_authority_code`, `reference`). Only a unique match attaches an application; ambiguity is stored as `ambiguous` with no attachment.
5. Exact duplicate geometry for the same matched application within a batch keeps the lowest OBJECTID and quarantines the copies (`duplicate_geometry`).
6. Batches of up to 100 rows/quarantine records call `openlist_planning_site_boundaries_apply`. The database re-validates geometry, recomputes geodesic area, re-checks any proposed application link (authority + exact or canonical reference), and skips unchanged rows (`ON CONFLICT ... WHERE`).
7. Active stored rows absent from a completed authority attribute sweep are soft-deactivated (`openlist_planning_site_boundaries_set_active`); partial/limited runs never deactivate. `openlist_planning_site_boundaries_rematch` links stored unmatched rows when an OpenList application later appears (unique candidate only).
8. `openlist_planning_site_boundary_authority_refresh` updates per-authority coverage/freshness status.

### Checkpoints and recovery

State lives in `worker_jobs.job_key = 'planning_site_boundaries_sync_v1'` as `{ version, status, startedAt, updatedAt, authorities: { CODE: { sourceName, etlDate, featureCount, lastFullSweepAt, lastIncrementalAt, incomplete } }, partial, lastCounters }`. Nothing sensitive is stored.

Because every run recomputes the diff from stored signatures, an interrupted run resumes by processing only the remaining changed OBJECTIDs. Partial runs are flagged `incomplete` and are picked up on the next run. `--limit` bounds changed rows per run (mid-authority partial processing is safe); `--full` forces all authorities to sweep; `--restart` clears cursor progress.

### Commands

```bash
# Read-only preview of one small authority
node src/planning-site-boundaries-sync.mjs --preview --authority=CARLOW --limit=250

# Apply pilot (only after migration applied, from main / trusted operator; requires all three secrets)
node src/planning-site-boundaries-sync.mjs --apply --authority=LONGFORD,LEITRIM --limit=0

# National bounded apply run (resumes from checkpoint)
node src/planning-site-boundaries-sync.mjs --apply --limit=25000
```

GitHub dispatch:

```bash
gh workflow run planning-site-boundaries.yml --repo danjspg/public-data-worker --ref main \
  -f mode=preview -f authority=CARLOW -f limit=250
```

## Coverage audit

`.github/workflows/planning-site-boundary-audit.yml` runs `src/planning-site-boundaries-audit.mjs` read-only (SELECT only) and publishes aggregate JSON/Markdown (no references, IDs or addresses). Output: OpenList applications vs reliably matched applications by authority and registration year, source polygons matched/unmatched/ambiguous, multi-part counts, freshness/ETL dates.

## Overlap evidence audit (Phase 6)

`src/planning-site-boundaries-overlap-audit.mjs` calls `openlist_planning_site_overlap_candidates_compute` per authority (read-only) and writes aggregate counts/quantiles only. It classifies pairs as `existing_relationship_spatial_support` (existing `planning_development_links` row) or `spatial_overlap_only_candidate`, and never writes relationships. Requires the boundary migration; not yet run against production.

## Tests

```bash
npm test        # full offline suite (includes tests/planning-site-boundaries.test.mjs)
npm run test:syntax
```

The shared module parity pin (LF-normalised SHA-256 `e4f4c550c0ea959612d79275f1573e08396869c2983c87cd242bb30fe0467b12`) is asserted in both repositories; changing `src/planning-site-boundary.mjs` requires updating the OpenList copy and both pins.
