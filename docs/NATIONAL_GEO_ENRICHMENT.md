# National geographic enrichment

Status: **2024+ Site Intelligence increment and historical backfill
implemented; permanent daily incremental pipeline ready (26 December 2026).**
See `docs/SITE_INTELLIGENCE_2024_INCREMENTAL.md` for P0 production coverage,
capacity/cost assessment, 2024–2025 backfill controls, the daily scheduled
pipeline and 2027+ continuity. Production 2026 coverage is complete
(36,677/36,677 eligible); the 25 December 2026 architecture/benchmark details
below remain the authoritative source-inventory and staging record.

The earlier ephemeral PostGIS architecture is implemented — Neon staging removed;
production publication and Site Intelligence activation now run under the
separate reviewed controls described in the new document. Heavy geographic
staging still runs only in a throwaway PostgreSQL/PostGIS service container on
public GitHub-hosted Actions runners (`national-geo-ephemeral-backfill.yml`;
preview default, protected production environment for publication).

Heavy geographic staging now runs only in a throwaway PostgreSQL/PostGIS
service container on public GitHub-hosted Actions runners
(`national-geo-ephemeral-backfill.yml`; preview default, protected production
environment for publication). The retired worker Neon `geo` schema is not
recreated and no heavy geometry is written to Neon; only tiny lightweight
checkpoints live in `worker_jobs`. P0/P1 layers including RZLT, GZT and SMR
notification zones are enabled for ephemeral ingestion; OPW flood mapping
remains excluded for licence reasons. See
`docs/SITE_INTELLIGENCE_2026-12-24.md` for the current architecture, source
inventory, staging/validation/benchmark evidence and activation plan, and
`docs/GEO_STORAGE_RECOVERY_2026-12-24.md` for the storage recovery that removed
the legacy Neon staging schema. The historical sections below record the
earlier Neon staging pilot and stop controls.

The experimental `geo` schema was removed from the worker Neon database during
P0 capacity recovery (database 1,044 MB -> 649 MB; ~395 MiB reclaimed; run
`51659250256`). Legacy Neon staging ingest/refresh/precompute workflows were
subsequently removed and replaced by throwaway ephemeral PostGIS workflows;
the maintenance workflow remains read-only/reclaim only. See
`docs/GEO_STORAGE_RECOVERY_2026-12-24.md` and
`docs/evidence/2026-12-24-geo-storage-recovery/` for the provenance manifest,
preflight, reclaim evidence and retention recommendations.

This document describes the public-data-worker national geographic staging
framework, the authoritative source inventory, how enrichment works, how
refreshes are scheduled, and the safe rollout path into OpenList. The heavy
geographic datasets were staged only in the isolated `geo` schema of the worker
database (now removed); the source inventory remains in `src/geo/config.mjs`
for reproducible ephemeral rebuilds. No production Supabase table, Cloudflare
Worker, or OpenList production deployment is modified by the ingestion
pipeline.

## 1. Design principles

- **One config-driven framework.** Every source is a record in
  `src/geo/config.mjs`; there are no per-dataset ingestion scripts.
- **Isolated staging.** All objects live in the worker database `geo` schema
  (`geo.datasets`, `geo.snapshots`, `geo.features`, `geo.quarantine`,
  `geo.runs`). PostGIS is installed in the worker database (not production).
- **Worker-only heavy processing.** Downloads, validation, transformation and
  enrichment run on free standard GitHub-hosted runners in the public
  `danjspg/public-data-worker` repository. Nothing heavy runs in Cloudflare
  Workers or the OpenList application.
- **Manual-first initial imports.** Bulk imports and backfills are
  `workflow_dispatch` only. Scheduled checks are a single shared weekly
  orchestrator gated by per-dataset cadence in the database.
- **Source geometry stays accurate.** `geo.features.geom` holds the transformed
  source geometry (EPSG:2157 ITM). The schema also has a separate
  `geom_simple` column for simplified display geometry, but under the verified
  1024 MB worker project limit it is intentionally left unpopulated so that no
  redundant copy consumes the limited staging budget; simplified display
  geometry can be derived when a map tile/R2 publication is approved. The two
  are distinct columns and are never conflated.
- **Atomic, resumable snapshots.** A new snapshot is built in staging pages,
  validated, then published in one transaction that updates the dataset's
  `current_snapshot_id`. A failed or interrupted refresh leaves the previous
  active snapshot untouched. Checkpoints live in the existing `worker_jobs`
  table under `geo:ingest:<dataset_id>`.
- **Failure isolation.** Each dataset runs independently in the orchestrator;
  a failed source never stops other datasets and never replaces a valid active
  snapshot.
- **No silent absence claims.** Coverage gaps and unavailable datasets are
  carried through to enrichment results. `no_match` is never presented as proof
  that no constraint or risk exists.

## 2. Dataset inventory and decisions

Licences were checked against data.gov.ie package metadata and official
publisher terms on 24 December 2026. `CC BY 4.0` sources are suitable for
reuse with attribution subject to normal legal review.

| Priority | Dataset | Publisher | Licence | Source / format | Geometry, CRS | Source features | Change signal | Refresh cadence | Decision |
|---|---|---|---|---|---:|---|---|---|---|---|
| P0 | Residential Zoned Land Tax - Final Map 2026 (`rzlt_final_map`) | Department of Housing, Local Government and Heritage | CC BY 4.0 | ArcGIS FeatureServer | Polygon, EPSG:2157 | 296,293 | `editingInfo` + count | Monthly check (publication-driven) | **Validated, deferred — storage blocked.** Source probe/normalisation passed, but the verified 1024 MB worker Neon project limit cannot hold this layer alongside existing worker data. Configuration retained (disabled) for after an approved storage expansion or snapshot archive. |
| P0 | Generalised Zoning Types - Current Plans (`gzt_current_zoning`) | DHLGH / MyPlan.ie | CC BY 4.0 | ArcGIS FeatureServer | Polygon, EPSG:2157 | 86,686 | `editingInfo` + count | Monthly check (publication-driven) | **Validated, deferred — storage blocked.** Harmonised non-statutory baseline; large polygon layer does not fit the verified 1024 MB worker Neon project limit alongside existing worker data. Configuration retained (disabled). |
| P0 | OPW Flood Maps / national flood extents | Office of Public Works | CC BY-NC-ND 4.0 | S3 shapefiles / WMS | Polygon, EPSG:2157 | n/a | n/a | n/a | **Rejected — licence blocked.** data.gov.ie flood extents are CC BY-NC-ND 4.0; floodinfo.ie FAQ states the maps cannot be used for commercial purposes. Requires an OPW licence agreement. |
| P0 | Records of Protected Structures | 31 planning authorities | Mixed | Per-authority CSV/GeoJSON/ArcGIS | Mixed | n/a | n/a | n/a | **Deferred — fragmented.** No official national collated open dataset validated. HeritageMaps.ie collation does not state an open reuse licence. |
| P0 | Architectural Conservation Areas | 31 planning authorities | Mixed | Per-authority GIS | Polygon | n/a | n/a | n/a | **Deferred — fragmented + licence clarity.** HeritageMaps.ie collation disclaimer is not a reuse licence. |
| P0 | Statutory development plan zoning | 31 planning authorities | Mixed | Per-authority GIS | Polygon | n/a | n/a | n/a | **Deferred.** Bespoke per-authority ingestion would be high maintenance; the national GZT layer is staged as a low-maintenance baseline. |
| P1 | Special Areas of Conservation (`npws_sac`) | NPWS, DHLGH | CC BY 4.0 | ArcGIS FeatureServer (NPWSDesignatedAreas layer 3) | Polygon, EPSG:2157 | 433 | `editingInfo` + count | Six-monthly check | **Ingested** |
| P1 | Special Protection Areas (`npws_spa`) | NPWS, DHLGH | CC BY 4.0 | ArcGIS FeatureServer (layer 0) | Polygon, EPSG:2157 | 202 | `editingInfo` + count | Six-monthly check | **Ingested** |
| P1 | Natural Heritage Areas (`npws_nha`) | NPWS, DHLGH | CC BY 4.0 | ArcGIS FeatureServer (layer 2) | Polygon, EPSG:2157 | 171 | `editingInfo` + count | Six-monthly check | **Ingested** |
| P1 | Proposed Natural Heritage Areas (`npws_pnha`) | NPWS, DHLGH | CC BY 4.0 | ArcGIS FeatureServer (layer 1) | Polygon, EPSG:2157 | 1,180 | `editingInfo` + count | Six-monthly check | **Ingested** |
| P1 | National Inventory of Architectural Heritage Buildings (`niah_buildings`) | DHLGH | CC BY 4.0 | ArcGIS FeatureServer | Point, EPSG:2157 | 48,327 | `editingInfo` + count | Annual check | **Ingested** |
| P1 | Sites and Monuments Record (`smr_sites`) | National Monuments Service, DHLGH | CC BY 4.0 | ArcGIS FeatureServer | Point, EPSG:2157 | 151,308 (140,429 with usable location) | `editingInfo` + count | Six-monthly check | **Ingested** (10,879 unlocated source records quarantined: placeholder null-island geometry / ITM 0,0) |
| P1 | SMR Notification Zones (`smr_zones`) | National Monuments Service, DHLGH | CC BY 4.0 | ArcGIS FeatureServer | Polygon, EPSG:2157 | 81,409 | `editingInfo` + count | Six-monthly check | **Validated, deferred — storage blocked.** Large polygon geometries cannot fit the verified 1024 MB worker Neon project limit alongside existing worker data. Configuration retained (disabled). |
| P1 | Radon Risk Map of Ireland (`epa_radon_risk`) | Environmental Protection Agency | CC BY 4.0 | ArcGIS FeatureServer (EPA hosted) | Polygon, EPSG:29902 → transformed to EPSG:2157 | 68,007 | `editingInfo` + count | Annual check | **Ingested** |
| P2 | Landslide Susceptibility Classification 1:50,000 (`gsi_landslide_susceptibility`) | Geological Survey Ireland | CC BY 4.0 | ArcGIS MapServer at `gsi.geodata.gov.ie` | Polygon, EPSG:2157 | unknown | n/a | n/a | **Blocked — source host unreachable from GitHub-hosted runners** (`fetch failed` locally and in two Actions probes). Revisit if the host/alternative official endpoint becomes reachable. |
| P2 | Derelict Sites Registers | 31 planning authorities | Mixed | Per-authority PDF/GIS | Mixed | n/a | n/a | n/a | **Deferred.** Fragmented, inconsistent formats; low value relative to maintenance. |
| P2 | Publicly owned development land / State property | Various State bodies | Mixed | Fragmented | Mixed | n/a | n/a | n/a | **Deferred.** No authoritative national open dataset validated. |

Notes:

- `npws_*` layers share the national NPWS `NPWSDesignatedAreas` service;
  coverage text notes offshore SAC/SPA designations are managed separately.
- `niah_buildings` is an inventory, not the statutory Record of Protected
  Structures; the enrichment caveat says so explicitly.
- `gzt_current_zoning` is a harmonised generalised classification that
  complements statutory development plan zoning maps; the enrichment caveat
  says so explicitly.
- `epa_radon_risk` source geometry is in Irish Grid (EPSG:29902) and is
  transformed in PostGIS to ITM (EPSG:2157). The radon licence was confirmed on
  data.gov.ie (CC BY 4.0); the layer is hosted by EPA on ArcGIS Online.

## 3. Ingestion framework

Code layout:

| Path | Purpose |
|---|---|
| `src/geo/config.mjs` | Authoritative dataset registry and cadence/caveat metadata |
| `src/geo/arcgis.mjs` | ArcGIS REST client: metadata, count, paginated query, retry/backoff, Retry-After, OID field resolution |
| `src/geo/sources.mjs` | Source adapters (`arcgis`, `geojson`); shapefile/GeoPackage can be converted to GeoJSON in a workflow step |
| `src/geo/geometry.mjs` | ArcGIS→GeoJSON geometry conversion (multi-ring/hole nesting), key/hash/canonicalisation, attribute allowlists, coarse validity checks |
| `src/geo/store.mjs` | Postgres access, migrations, page ingestion, validation, atomic publish, retention, redaction |
| `src/geo/ingest.mjs` | Preview and apply pipelines with resumable checkpoints |
| `src/geo/refresh.mjs` | Cadence-gated metadata checks, fingerprint comparison, refresh orchestration, source probes |
| `src/geo/enrich.mjs` | Point and site-boundary enrichment interface over active snapshots |
| `src/geo/status.mjs` | Freshness/storage/coverage/quarantine reporting |
| `src/geo/operator.mjs` | CLI entry point used by workflows |
| `sql/geo/001_geo_schema.sql` | Isolated schema, tables, indexes and `geo.ingest_page()` function |

Key behaviours:

- **Change detection:** for hosted ArcGIS layers the fingerprint combines
  `editingInfo.dataLastEditDate`, `schemaLastEditDate`, the layer name and the
  feature count. A cadence check first fetches only metadata/count. A full
  download starts only if the fingerprint changed, the dataset was never
  ingested, or a manual `force` is requested. On a weekly run, only datasets
  whose `next_check_at` is due are checked at all.
- **Pagination:** pages are ordered by the layer's real object-id field
  (resolved from layer metadata, e.g. `OBJECTID_1` for NIAH), request
  `resultOffset`/`resultRecordCount`, disable Z/M, and keep page sizes bounded
  (5 for the very largest SAC geometries, 10–20 for other NPWS layers, 200 for
  SMR zones, 250 for GZT, up to 1,000 for points and RZLT) to stay within
  Neon/PostGIS memory.
- **Coordinate normalisation:** source CRS is recorded per dataset. Geometry
  is parsed as GeoJSON, SRID-set to the source CRS and transformed with
  PostGIS `ST_Transform(..., 2157)`. This normalises radon's EPSG:29902 data to
  ITM and leaves already-ITM layers unchanged.
- **Validation/repair:** PostGIS checks `ST_IsValid`; invalid but repairable
  geometries are repaired with `ST_MakeValid` / `ST_CollectionExtract` and
  counted as repaired. Empty, missing or unusable geometries are quarantined.
  GEOS exceptions or memory errors on extreme polygons are isolated by a
  per-record fallback so a single bad feature cannot fail a page or refresh;
  the feature is quarantined with `geometry_processing_exception`. As a
  compute guard, polygons above 50,000 vertices are quarantined as
  `geometry_exceeds_worker_validation_limit` before invoking GEOS.
- **Duplicate detection:** feature keys come from configured source keys
  (falling back to OID/hash). Primary key conflicts within a snapshot are
  skipped and counted as duplicates; per-feature content hashes (geometry +
  selected attributes) provide change detection between snapshots.
- **Snapshots and atomic publication:** each ingest creates a staging snapshot;
  only after all pages and accounting checks pass is it marked validated and
  activated in a transaction with an advisory lock. The previous active
  snapshot is marked superseded; only the active snapshot's feature rows are
  retained under the current 1024 MB project budget (snapshot metadata, hashes
  and run history are kept for audit). A failed or interrupted refresh never
  replaces the active snapshot.
- **Quarantine:** bad records are recorded in `geo.quarantine` with a bounded
  reason/details payload (no raw geometry), and reported in status.
- **Bounded retries:** 408/425/429/5xx and ArcGIS 429/498/503/504 are retried
  exponentially up to four attempts, honouring `Retry-After` (capped 30 s);
  transport timeouts are 90 s. Non-retryable errors fail fast.
- **No large data in Git or Actions artifacts:** data stays in the worker
  database. Workflows upload no artifacts; logs contain aggregate counts only.

### Why ArcGIS REST for the initial sources

All selected official sources expose stable ArcGIS REST endpoints. The
framework also implements a direct GeoJSON adapter and documents shapefile/
GeoPackage handling: convert an authoritative download to GeoJSON with
`ogr2ogr` in a manual workflow step and point a new config entry at it. No
source in the initial scope needed a bespoke parser.

## 4. Enrichment interface

`src/geo/enrich.mjs` exports `enrichPoint(client, { latitude, longitude, datasets?, nearbyRadiusM? })`
and `enrichGeometry(client, { geometry, srid?, datasets?, nearbyRadiusM? })`.
Both read only the *active* snapshot of each dataset and return:

- `relation`: `intersects` (confirmed mapped intersection), `nearby` (nearest
  mapped feature within the requested radius, with distance), `no_match` (no
  mapped feature found in the ingested coverage/radius), or `unavailable`
  (not staged/disabled/no active snapshot).
- `matches` (bounded to 25 for polygons / 5 for nearby points) with source
  key, name, category, selected attributes, distance and, for boundary
  queries, per-feature intersection area and overlap percentage.
- `overlap_percent` across the site boundary for polygon datasets.
- `snapshot`: snapshot id, source version, completed timestamp, feature count
  and freshness days.
- `coverage`, `coverage_notes`, `scope_note`, licence, attribution and
  caveats (screening-only; partial coverage; dataset-specific warnings).

Important semantics:

- Missing source coverage is reported as coverage metadata, never as absence
  of risk or restriction. A no-match on a partial dataset (RZLT, GZT) is
  labelled as "no mapped feature in the ingested coverage".
- Screening results are explicitly not a formal planning, flood-risk,
  environmental, legal or property determination.
- The interface supports points and site-boundary polygons; sold properties
  and planning applications can use point enrichment (or boundary when a
  site boundary exists). Localities can use aggregate queries derived from
  the same functions.

### Precompute, don't query per visitor

For production OpenList, the recommended model is:

1. Worker job (scheduled, independent of daily ingestion) reads a bounded batch
   of target objects (planning applications with coordinates, stored site
   boundaries when available, or sold-property coordinates) from the
   authoritative source **read-only**.
2. It calls the enrichment interface against the active geo snapshots and
   writes compact JSON results to an isolated worker table
   (`geo.enrichment_results`, or equivalent).
3. A gated publisher upserts only the compact result JSON into a small
   server-only production table keyed by target id. Heavy geometries never
   leave the worker database.

This avoids expensive spatial work per website visitor and avoids duplicating
large datasets in production Supabase.

## 5. Publication architecture into OpenList

Options evaluated:

| Option | Assessment |
|---|---|
| Per-visitor spatial query in the Next.js app | Rejected: expensive, requires heavy data in production, risks page latency/availability. |
| Replicate full geographic layers to production Supabase | Rejected: would duplicate gigabytes, complicate RLS/grants and add storage cost. |
| R2 vector tiles + client-side spatial library | Useful later for map overlays; unnecessary for the initial compact per-site screening card. Would require new R2 credentials/bindings and map rendering work. |
| **Server-only compact precomputed enrichment table + flag-gated server component** | **Selected.** Small JSON per target, worker does all spatial work, no new infrastructure, trivially gated/rolled back. |

Application-side preparation (branch
`danjspg/openlist:feat/site-intelligence-geo-enrichment`, not merged):

- `lib/planning-geo-enrichment-presentation.ts` — pure parsing and
  presentation model; distinguishes intersections, nearby features, no-match
  and unavailable datasets; includes caveats.
- `lib/planning-geo-enrichment.ts` — server-only read helper guarded by
  `SITE_INTELLIGENCE_ENABLED=true` (default off). Missing table/data fails
  closed to `null`; it never blocks or breaks the page.
- `components/planning/PlanningSiteIntelligence.tsx` — discreet Site
  Intelligence card matching OpenList's stone/emerald design language, with
  "Screening only" badge, matched features, proximity, collapsed
  checked-without-match list, source notes, disclaimer and link to
  `/data-sources`.
- `supabase/proposed-migrations/20261224000000_planning_application_geo_enrichment.sql`
  — proposed table in a separate directory so the production migration-history
  guard is untouched. RLS enabled, no anon/authenticated grants, service role
  only.
- Integration in the planning detail page is behind the disabled-by-default
  flag; no production activation.

**Not yet done (requires approval):** applying the proposed migration,
building the bounded worker precompute/publish workflow, populating the table,
enabling the flag, and deploying OpenList. No production database writes or
deployments were performed.

## 6. Refresh scheduling

There is one scheduled workflow, not one per dataset:

- `.github/workflows/national-geo-refresh.yml` runs weekly (Monday 05:17 UTC)
  and is also manually dispatchable (force/status options). It calls
  `src/geo/refresh.mjs`, which:
  1. skips datasets whose `next_check_at` is in the future (unless forced);
  2. fetches only layer metadata + count;
  3. if the fingerprint is unchanged, records a check and advances
     `next_check_at` without downloading anything;
  4. if changed, runs a full resumable ingest into a new snapshot and
     atomically activates it only if valid.
- Cadences: RZLT and GZT monthly (publication-driven annual/periodic updates);
  SMR/SMR zones and NPWS layers six-monthly; NIAH and EPA radon annual.
- `.github/workflows/national-geo-ingest.yml` is manual-only for initial
  imports/backfills/previews and supports resume/restart/limit/bootstrap.
- The temporary development helper workflows (`national-geo-operator.yml` and
  `geo-diagnostic.yml`) were removed when the final workflows merged to
  `main`. Only `national-geo-ingest.yml` and `national-geo-refresh.yml`
  remain.

Independence: geo workflows use concurrency group `national-geo`, separate
from planning application ingestion, ACP reconciliation, PPR imports and alert
delivery. They read no production database and write only the `geo` schema.

## 7. Cost and storage

Verified facts:

- Public-repository GitHub Actions standard runners are free; all processing
  uses `ubuntu-latest` and standard public repo capacity. No larger runners,
  matrix fan-out or artifacts are used. Workflow logs are small and aggregate;
  no Actions artifacts are uploaded (so artifact storage is not consumed).
- The existing worker Postgres database is PostgreSQL 17.12 (Neon-compatible)
  with PostGIS 3.5.7 available. PostGIS was installed in the worker database;
  database size before geo objects was 641–649 MB; `geo` tables started at
  ~56 kB.
- **Verified hard constraint:** during the first full ingest sequence the
  project returned `could not extend file because project size limit (1024 MB)
  has been exceeded` at a 941 MB database size (existing worker tables plus
  full-geometry NPWS/NIAH/SMR staging and partial radon staging). The worker
  Neon project therefore has a **1024 MB project size limit** (~375 MB usable
  headroom above the 649 MB baseline). This was verified empirically, not
  assumed.
- To operate within that limit the `geo` schema was reset (geo tables only;
  no existing worker table touched) and re-ingested with: no simplified
  display copies stored, trimmed attribute allowlists (dropping long repeated
  descriptions/URLs), and 128-bit per-feature hashes. This fits the small/
  medium layers (NPWS designated areas, NIAH, located SMR points, EPA radon)
  while leaving headroom for refreshes.
- **Storage-blocked heavy layers:** RZLT Final Map (296,293 parcels), GZT
  current zoning (86,686 polygons) and SMR notification zones (81,409 large
  polygons) were validated (source probe, counts, sample normalisation) but
  cannot be staged in full in the 1024 MB project alongside existing worker
  data. Their configurations are retained but disabled. Activating them
  requires either an approved worker storage expansion or an approved external
  snapshot archive (e.g. R2/GitHub release asset) plus a streaming enrich
  precompute path; no paid upgrade or new service was introduced.
- Recurring cost: standard GitHub-hosted runners on a public repository are
  free; no artifacts are uploaded. Neon cost does not increase at the current
  measured size because staging remains inside the existing project's 1024 MB
  limit; there is no incremental paid service. Any expansion for the
  storage-blocked layers requires separate approval and a Neon plan/price
  check before activation.

## 8. Staging results (verified runs)

All runs below are public GitHub Actions runs in `danjspg/public-data-worker`
(standard `ubuntu-latest` runners, secret `WORKER_DATABASE_URL` only, no
artifacts). Workflow logs contain aggregate counts only.

| Dataset | Source features | Accepted | Quarantined | Repaired | Logical storage (MB) | Runtime | Workflow run |
|---|---:|---:|---:|---:|---:|---:|---|
| NPWS SAC (lean re-ingest) | 433 | 425 | 8 | 3 | 30.9 | 5m 03s | [51620974071](https://github.com/danjspg/public-data-worker/actions/runs/51620974071) |
| NPWS SPA (lean re-ingest) | 202 | 202 | 0 | 1 | 18.3 | 2m 03s | [51620974071](https://github.com/danjspg/public-data-worker/actions/runs/51620974071) |
| NPWS NHA (lean re-ingest) | 171 | 171 | 0 | 1 | 2.3 | 23s | [51620974071](https://github.com/danjspg/public-data-worker/actions/runs/51620974071) |
| NPWS pNHA | 1,180 | 1,180 | 0 | 0 | 34.7 | 2m 47s | [51613523768](https://github.com/danjspg/public-data-worker/actions/runs/51613523768) |
| NIAH Buildings | 48,327 | 48,327 | 0 | 0 | 29.4 | 57s | [51614514806](https://github.com/danjspg/public-data-worker/actions/runs/51614514806) |
| SMR Sites | 151,308 | 140,429 | 10,879 | 0 | 76.7 | 2m 43s | [51614514806](https://github.com/danjspg/public-data-worker/actions/runs/51614514806) |
| EPA Radon Risk (lean re-ingest) | 68,007 | 68,004 | 3 | 398 | 98.6 | 15m 51s | [51618185932](https://github.com/danjspg/public-data-worker/actions/runs/51618185932) |
| **Total** | **269,628** | **258,738** | **10,890** | **403** | | | |

Notes:

- The SAC/NIAH/SMR/pNHA counts combine the first full ingest sequence and
  the lean re-ingest. Storage pressure from keeping full `geom_simple` copies,
  long attributes and full hashes caused the worker project to reach its
  1024 MB limit during the first radon attempt (`51615223585`). The `geo`
  schema was then reset (only `geo.*` rows; no existing worker table touched)
  and re-ingested with the lean configuration (no simplified copies, trimmed
  attribute allowlists, 128-bit hashes): radon completed at 98.6 MB logical
  storage (`51618185932`); the combined run `51620974071` published lean SAC,
  SPA and NHA snapshots, then stalled inside the pNHA layer on an extreme
  polygon geometry in GEOS. The run was cancelled; the worker compute then
  entered a memory-exhausted state (`could not fork new process for
  connection: Cannot allocate memory`), preventing further DB sessions at the
  time of writing.
- Mitigation applied in code: `geo.ingest_page()` now quarantines polygons over
  50,000 vertices before GEOS (`geometry_exceeds_worker_validation_limit`).
  Recovery command `reset-geo` and `cleanup` exist; after compute recovery,
  run `migrate` (to install the guarded function) and resume
  `national-geo-ingest.yml` for `npws_pnha,niah_buildings,smr_sites`. No
  production activation depends on this; the worker compute incident is
  isolated from all production pipelines.
- The SAC quarantine (9) and SMR quarantine (10,879 unlocated placeholder
  records) are intentionally excluded from spatial enrichment; they are
  reported in `geo.quarantine` with reasons.
- The full `geo` schema storage after the first sequence was 288 MB total for
  190,733 staged features at 941 MB database size (existing worker baseline
  ≈649 MB).

## 9. Validation, tests and operational checks

- Offline regression tests: `tests/national-geo-framework.test.mjs` covers the
  config registry, geometry conversion (multi-ring holes/island nesting),
  feature keys/hashes/attribute allowlists, date normalisation, rejection
  reasons, fingerprint change detection, ArcGIS retry/backoff/non-retryable
  behaviour, OID resolution, GeoJSON adapter, and preview summaries.
- `npm run test:all` passes (see final test run output recorded in the PR /
  summary).
- Real staging runs validated: source probes for all enabled sources,
  pagination, PostGIS install, geometry validation/repair/quarantine, atomic
  snapshot publication, resume after interruption, and enrichment against
  staged snapshots.
- OpenList branch tests: `tests/planning-geo-enrichment.test.ts` covers parsing,
  summary semantics, component rendering and HTML escaping; TypeScript
  typecheck passes.

## 10. Production rollout plan (requires explicit approval)

1. Review and merge the public-data-worker PR; let the scheduled refresh run
   (or dispatch `national-geo-refresh.yml` with `force=true`) to confirm
   fingerprints and refresh no-ops.
2. Verify worker DB storage headroom on the Neon plan and set up basic
   monitoring for `geo.runs` failures and `geo.quarantine` counts (read-only
   status workflow or external check).
3. Build a bounded, manual-first worker precompute job that:
   - reads planning applications with coordinates via the server-only
     production read path in bounded keyset batches (no other production
     access);
   - computes point enrichment against active snapshots;
   - stores compact results in the worker DB and records dataset versions.
4. When approved, apply
   `supabase/proposed-migrations/20261224000000_planning_application_geo_enrichment.sql`
   through the documented migration-history receipt process, then add the
   compact publisher (server-only upserts, behind the worker's existing
   publication checks).
5. Publish a small pilot cohort (e.g., recent applications with high-quality
   coordinates), spot-check against official maps (NPWS, archaeology, RZLT,
   zoning, radon), and verify site-intelligence rendering with
   `SITE_INTELLIGENCE_ENABLED=true` in a preview environment.
6. Enable progressively (feature flag) and monitor errors/p95 latency. Rollback
   is disabling the flag and, if needed, deleting only
   `planning_application_geo_enrichment` rows/table; geo staging remains
   independent.
7. Only then update `/data-sources` attribution and consider R2/tile overlays
   or site-boundary enrichment once the boundary workstream is merged.

## Canonical planning site geometry and worker DB isolation (24 December 2026)

- **Single source of truth:** production Supabase `public.planning_site_boundaries` (`geom_source` authoritative, `geom_display` simplified, `openlist_planning_site_boundaries_for_application`/`_map` RPCs) owns all NPAD and official Cork City APAS site boundaries. This `geo` staging schema must **never** re-ingest or duplicate planning application site boundary layers. `src/planning-site-geometry-contract.mjs` rejects planning-boundary dataset ids/URLs at registry upsert and ingest/preview; geo enrichment consumes canonical geometry from OpenList.
- **Protected worker Neon:** treat the worker database as production checkpoint/queue infrastructure, not bulk geometry storage or an experimental PostGIS sandbox. Expensive spatial processing and large staging belong in ephemeral PostGIS on public GitHub Actions runners or production Supabase PostGIS RPCs.
- **Enforceable storage admission:** `src/worker-storage-admission.mjs` + the `geo.ingest_page` SQL guard enforce a 1024 MB project limit with a 128 MB operational reserve before writes; measured worker DB is 836 MB (geo features 187 MB, ~188 MB free before the reserve). Large/deferred layers remain disabled; do not add heavy geometry storage to Neon. Existing `geo` data is staging-only and not customer-facing.
- **Production boundary rollout coordination:** boundary staging runs only in an ephemeral runner Postgres container and boundary ingestion stores geometry in production Supabase; worker Neon only holds small per-authority boundary sync checkpoints in `worker_jobs`.

## 11. Known risks and limitations

- **Coverage gaps:** RZLT and GZT omit Donegal; both are clearly marked
  partial. Statutory RPS, ACA and zoning layers are not staged (licence/
  fragmentation); absence of these in Site Intelligence must be read as "not
  checked", not "no constraint".
- **Flood data unavailable:** OPW flood mapping is blocked by non-commercial
  licence terms; do not infer flood safety from its absence in Site
  Intelligence.
- **Geometry quality:** 9 extreme SAC polygons were quarantined after GEOS /
  memory errors during validation; they are not represented in the SAC snapshot
  (424 of 433 accepted). Some other polygons were repaired with `ST_MakeValid`.
  Consult official NPWS maps for statutory decisions. Future work can attempt
  specialised repair/simplification for those extreme marine/complex sites.
- **Source availability:** GSI landslide host is unreachable from GitHub
  Actions and was deferred. Source endpoint changes are detected as failed
  checks without touching active snapshots.
- **Annual RZLT endpoint:** the config points at the Final Map 2026 service.
  When Revenue/DHLGH publish a replacement service, update the config URL/label
  (monthly refresh will then rebuild the snapshot). Status reports show the
  layer publication date so staleness is visible.
- **Storage growth:** PostGIS geometry and indexes are large for RZLT/SMR
  zones/GZT; monitor the worker DB plan and do not retain extra snapshots for
  those layers.
- **Worker compute incident (24 Dec 2026, unresolved at handoff):** an extreme
  pNHA polygon caused a long-running GEOS validation query; after cancelling
  the run the Neon worker compute remained unable to accept connections
  (`could not fork new process for connection: Cannot allocate memory`) for
  more than 45 minutes. This is the worker database (shared with existing
  public-worker jobs), so other worker jobs may also be paused until the
  compute restarts; production Supabase and the OpenList site are separate
  and were not written to by this work. Recovery steps: wait for Neon to
  restart the compute or restart it in the Neon console, then run
  `national-geo-ingest.yml` with `bootstrap=true` and
  `dataset=npws_pnha,niah_buildings,smr_sites` to install the 50k-vertex guard
  and resume/rebuild the remaining layers. The lean SAC/SPA/NHA/radon
  snapshots should remain intact once compute returns. Post-incident
  learning: never call GEOS on unbounded polygons in worker SQL; keep the
  vertex guard and consider an explicit `statement_timeout`.
- **Temporary operator workflow:** removed from `main` with the final merge;
  historical run logs remain for audit.
- **Enrichment is screening only:** not a formal determination; legal review of
  wording and licences before production activation is recommended.
