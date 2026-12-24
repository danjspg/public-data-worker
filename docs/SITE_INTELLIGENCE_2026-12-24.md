# OpenList national Site Intelligence — architecture, datasets, staging and validation (24 December 2026)

Status: **ephemeral PostGIS implementation ready for review; production
publication and Site Intelligence activation remain stopped** pending separate
approval. No production Supabase rows were written by this workstream and no
worker Neon `geo` staging schema was recreated.

## 1. Architecture and safeguards

- **Heavy processing only on public GitHub Actions runners with ephemeral
  PostGIS.** `.github/workflows/national-geo-ephemeral-backfill.yml` starts a
  throwaway `postgis/postgis:16-3.4` service container, applies the staging
  schema to that container only, downloads the official national datasets
  directly into it and computes compact enrichment. No geography is written to
  worker Neon.
- **Neon is protected operational infrastructure.** The worker Neon database is
  never used as a geometry store. The approved publication path writes only a
  tiny resumable backfill checkpoint in `worker_jobs` (and the lightweight
  source fingerprint check writes one small checkpoint row per dataset). The
  retired `geo` staging schema is not recreated. Code-level guards
  (`src/geo/ephemeral-guard.mjs`) reject every staging write unless
  `GEO_EPHEMERAL_WORKSPACE=1` is set by the throwaway runner job; the SQL
  admission ceiling defaults to the verified 1024 MB Neon limit and is raised
  only inside the disposable container via a database-local GUC
  (`geo.storage_limit_mb`).
- **Local PostGIS SSL failure fixed.** `src/geo/store.mjs` treats loopback
  Postgres URLs / `sslmode=disable` as non-SSL (PR #99) so the throwaway
  container works.
- **Preview is the default; publication needs explicit protected approval.**
  The ephemeral workflow defaults `publish=false`, has a separate read-only
  `preview` job (no service-role key, no worker database secret, no `--publish`
  flag) and a `publish` job restricted to `refs/heads/main` plus the protected
  GitHub Environment `planning-geo-enrichment-production` (required reviewer).
  Legacy Neon staging workflows (`national-geo-ingest.yml`,
  `national-geo-refresh.yml`, `national-geo-precompute.yml`) were removed;
  `national-geo-maintenance.yml` is read-only/reclaim only. The lightweight
  source fingerprint check workflow
  (`national-geo-refresh-check.yml`) never accesses the `geo` schema.
- **Existing production enrichment records preserved.** The existing 6,241
  point-based rows in `public.planning_application_geo_enrichment` are not
  deleted or rewritten. No production enrichment publication is performed in
  this stage.
- **Site Intelligence remains disabled in production.** The OpenList branch
  keeps `SITE_INTELLIGENCE_RELEASE_HOLD = true`, so production/preview pages do
  not read or render the card. Only an explicit local browser fixture bypasses
  the hold for visual review of the held card.
- **No duplicate national boundary store.** Planning site boundary geometry
  remains owned by OpenList production `public.planning_site_boundaries`
  (`geom_source` authoritative). Worker staging rejects planning-boundary
  datasets (`src/planning-site-geometry-contract.mjs`) and consumes canonical
  boundaries only transiently for an enrichment run.

## 2. Prioritised source inventory, licensing and coverage

Licences verified against data.gov.ie package metadata and official publisher
terms on 24 December 2026. `CC BY 4.0` sources are suitable for reuse with
attribution subject to normal legal review. No commercially restricted OPW
flood mapping is ingested.

| Priority | Dataset | Publisher | Licence | Official source | CRS / format | Source count | Refresh | Decision |
|---|---|---|---|---|---|---:|---|---|
| P0 | Residential Zoned Land Tax — Final Map 2026 (`rzlt_final_map`) | DHLGH | CC BY 4.0 | `services.arcgis.com/NzlPQPKn5QF9v2US/.../Residential_Zoned_Land_Tax_Final_Map2026_view/FeatureServer/0` | EPSG:2157 polygon | 296,293 | Monthly publication check | **Ingested in ephemeral PostGIS** (coverage partial: 30 of 31 authorities; Donegal absent) |
| P0 | Generalised Zoning Types — Current Plans (`gzt_current_zoning`) | DHLGH / MyPlan.ie | CC BY 4.0 | `.../GZT_Current_Plan/FeatureServer/0` | EPSG:2157 polygon | 86,686 | Monthly publication check | **Ingested in ephemeral PostGIS** (harmonised non-statutory baseline; partial coverage) |
| P0 | Previous planning applications intersecting the same site (`previous_planning_applications`) | OpenList canonical boundaries + existing verified relationship engine | OpenList / CC BY 4.0 source geometry | Production `planning_site_boundaries` (canonical; read path pending activation) | authoritative `geom_source` | n/a | Derived per application | **Implemented** with explicit spatial-overlap candidate vs existing-reviewed-relationship separation; never writes `planning_development_links` |
| P0 | OPW Flood Maps | Office of Public Works | CC BY-NC-ND 4.0 | floodinfo.ie / data.gov.ie | n/a | n/a | n/a | **Rejected — licence does not permit commercial reuse**; no ingestion |
| P0 | Records of Protected Structures | 31 planning authorities | Mixed | Per-authority registers | mixed | n/a | n/a | **Deferred — fragmented / licence clarity** |
| P0 | Architectural Conservation Areas | 31 planning authorities | Mixed | Per-authority designations | mixed | n/a | n/a | **Deferred — fragmented / licence clarity** |
| P1 | Special Areas of Conservation (`npws_sac`) | NPWS / DHLGH | CC BY 4.0 | `services-eu1.arcgis.com/Jhij7i46ouO8Cc0N/.../NPWSDesignatedAreas/FeatureServer/3` | EPSG:2157 polygon | 433 | Six-monthly | **Ingested** (425 accepted; 8 quarantined/limited; offshore/marine managed separately) |
| P1 | Special Protection Areas (`npws_spa`) | NPWS / DHLGH | CC BY 4.0 | `.../NPWSDesignatedAreas/FeatureServer/0` | EPSG:2157 polygon | 202 | Six-monthly | **Ingested** |
| P1 | Natural Heritage Areas (`npws_nha`) | NPWS / DHLGH | CC BY 4.0 | `.../NPWSDesignatedAreas/FeatureServer/2` | EPSG:2157 polygon | 171 | Six-monthly | **Ingested** |
| P1 | Proposed Natural Heritage Areas (`npws_pnha`) | NPWS / DHLGH | CC BY 4.0 | `.../NPWSDesignatedAreas/FeatureServer/1` | EPSG:2157 polygon | 1,180 | Six-monthly | **Ingested** |
| P1 | National Inventory of Architectural Heritage Buildings (`niah_buildings`) | DHLGH | CC BY 4.0 | `services-eu1.arcgis.com/HyjXgkV6KGMSF3jt/.../NIAHBuildingsOpenData/FeatureServer/0` | EPSG:2157 point | 48,327 | Annual | **Ingested** (inventory, not statutory RPS) |
| P1 | Sites and Monuments Record (`smr_sites`) | National Monuments Service / DHLGH | CC BY 4.0 | `.../SMROpenData/FeatureServer/0` | EPSG:2157 point | 151,308 (140,429 with usable location) | Six-monthly | **Ingested**; 10,879 unlocated placeholder records quarantined |
| P1 | SMR Notification Zones (`smr_zones`) | National Monuments Service / DHLGH | CC BY 4.0 | `.../SMRZoneOpenData/FeatureServer/0` | EPSG:2157 polygon | 81,409 | Six-monthly | **Ingested in ephemeral PostGIS** (no longer Neon-storage-blocked) |
| P1 | EPA Radon Risk Map (`epa_radon_risk`) | EPA | CC BY 4.0 | `services-eu1.arcgis.com/dr0tIZCDTYbgdc0u/.../Radon_Risk_Map_of_Ireland2/FeatureServer/0` | EPSG:29902 transformed to EPSG:2157 polygon | 68,007 | Annual | **Ingested** (risk-area prediction only; testing required) |
| P2 | Landslide Susceptibility Classification (`gsi_landslide_susceptibility`) | Geological Survey Ireland | CC BY 4.0 | `gsi.geodata.gov.ie` MapServer | EPSG:2157 polygon | unknown | annual | **Blocked — official host unreachable from GitHub-hosted runners**; revisit if stable official endpoint appears |
| P2 | Derelict Sites Registers | 31 planning authorities | Mixed | per-authority | mixed | n/a | n/a | **Deferred — fragmented, low value/maintenance trade-off** |
| P2 | Publicly owned development land | Various State bodies | Mixed | fragmented | mixed | n/a | n/a | **Deferred — no authoritative national dataset** |

No per-dataset bespoke ingestion scripts exist: every source is a record in
`src/geo/config.mjs`, driven by ArcGIS/GeoJSON adapters with metadata/count/
edit-date fingerprinting. Weekly/monthly source checks are lightweight; full
downloads occur only when a fingerprint changes or a manual force is used.

## 3. Efficiency: official-source downloads vs compressed snapshots

Benchmark evidence is produced by `src/geo/benchmark.mjs` in the ephemeral
workflow (no production writes; aggregate JSON only): per-source metadata check
time, sampled official page throughput, sample compression ratios (raw NDJSON,
gzip, brotli) and full staged-snapshot export throughput/size for representative
layers. Results from the real workflow run are recorded in section 5 below.

Decision framework:

- **Lightweight fingerprint checks** (metadata + count only) are always the
  first step; unchanged datasets require no geometry download.
- **On-demand official downloads** are used for ephemeral runs and for
  validation/spot checks; measured per-feature throughput determines projected
  national runtimes.
- **Persistent compressed snapshots in existing R2** are only justified if
  measured snapshot load/export is materially faster/lower-cost than official
  downloads for the same refresh. The benchmark records compressed sizes and
  export rates so that decision is evidence-based; no new paid storage or R2
  credential was introduced in this stage.
- No numerous council-specific pipelines: nationally consistent,
  infrequently-changing datasets only, with council-specific sources deferred.

## 4. Enrichment accuracy and historical site intelligence

- **Canonical boundaries:** `src/geo/canonical-boundaries.mjs` accepts canonical
  authoritative boundary geometry only from an approved read path or an explicit
  local validation fixture. Missing authority/coverage degrades to explicitly
  labelled `point` screening (no overlap %), never to a false no-risk result.
- **Distinctions preserved in payload and UI:**
  - confirmed site intersection (`relation: intersects`, boundary method);
  - overlap percentage and intersection area (`overlap_percent`,
    `intersection_area_m2`, match-level and dataset-level);
  - nearby features and distance (`relation: nearby`, `distance_m`);
  - point-only screening (`method: point`, UI label + note);
  - unavailable/incomplete coverage (`relation: unavailable`, partial coverage
    notes, "no mapped feature in ingested coverage" wording).
- **Authoritative unsimplified geometry:** analysis uses source/staging
  geometry (`geom`) and canonical `geom_source`; simplification is only applied
  to compact map overlay display geometry (clipped locally and capped). Never
  interpret missing data as absence of risk.
- **Previous applications:** `src/geo/site-history.mjs` computes pairwise
  canonical boundary overlaps in ephemeral PostGIS, reports intersection area,
  current-site overlap %, ratio of smaller site and IoU, and labels pairs as
  `spatial_overlap_only_candidate` or `existing_relationship_spatial_support`
  using existing reviewed links read-only. It never creates relationships.

## 5. Real staging results, validation and benchmark evidence

_(Generated from workflow run 51665287262 — filled below after completion.)_

## 6. Runtime and cost estimates

_(Filled after the full staging run; standard GitHub-hosted public-repo
runners and throwaway service containers are free; no paid infrastructure
upgrade; production Supabase storage unchanged except compact existing table.)_

## 7. Controlled production activation plan

1. Merge reviewed worker + OpenList PRs after independent review; keep preview
   default and protected publication environment.
2. Apply the reviewed service-role-only canonical boundary source read RPC (and
   bounded authority site-history read) through the normal migration-history
   receipt process; verify boundary backfill coverage.
3. Run a bounded preview/pilot (`publish=false`) and validate Myrtleville
   25/4466 plus urban/rural sample on the live preview environment.
4. Owner approval → run ephemeral publication with `publish=true` on `main`
   through `planning-geo-enrichment-production`; preserve existing rows; verify
   aggregate counts and payload sizes.
5. Separate validated OpenList PR removes the release hold and enables the
   flag; deploy through the exact-SHA Cloudflare-native release procedure and
   enable progressively with monitoring/rollback.
6. Schedule the single lightweight source fingerprint check; run ephemeral
   PostGIS only when changed. Keep OPW flood mapping out until separate licence
   agreement; keep Site Intelligence screening-only wording and coverage
   caveats.
