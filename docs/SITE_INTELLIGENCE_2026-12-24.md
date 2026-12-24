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
| P1 | Special Areas of Conservation (`npws_sac`) | NPWS / DHLGH | CC BY 4.0 | `services-eu1.arcgis.com/Jhij7i46ouO8Cc0N/.../NPWSDesignatedAreas/FeatureServer/3` | EPSG:2157 polygon | 433 | Six-monthly | **Ingested** (433 accepted; 0 rejected with configurable ephemeral vertex guard; remediation run 51678028513) |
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

Benchmark evidence produced by `src/geo/benchmark.mjs` on 24 December 2026
(run `51671191165`, public ephemeral runner, no production writes; full JSON
in `docs/evidence/2026-12-24-site-intelligence/benchmark-51671191165.json`).

- **Lightweight fingerprint checks:** all 10 enabled datasets completed in
  **1.798 s total** (per dataset 17–647 ms; RZLT 313 ms, GZT 321 ms, SMR sites
  647 ms, radon 313 ms). Unchanged weekly checks require only these metadata/
  count requests and zero geometry downloads.
- **Official sample download throughput and compression** (40-feature sample
  per source, projected to source counts):

| Dataset | Source count | Sample feat/s | Raw B/feature | Gzip ratio | Brotli ratio | Projected raw MB | Projected gzip MB | Projected brotli MB |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| RZLT Final Map | 296,293 | 320.0 | 1,467 | 0.2487 | 0.2370 | 434.8 | 108.1 | 103.0 |
| GZT current zoning | 86,686 | 241.0 | 7,084 | 0.3186 | 0.3202 | 614.1 | 195.7 | 196.7 |
| NPWS SAC | 433 | 20.3 | 157,842 | 0.3213 | 0.3316 | 68.3 | 22.0 | 22.7 |
| NPWS SPA | 202 | 20.9 | 165,916 | 0.3495 | 0.3570 | 33.5 | 11.7 | 12.0 |
| NPWS NHA | 171 | 55.8 | 30,159 | 0.3659 | 0.3607 | 5.2 | 1.9 | 1.9 |
| NPWS pNHA | 1,180 | 28.1 | 83,324 | 0.3609 | 0.3587 | 98.3 | 35.5 | 35.3 |
| NIAH buildings | 48,327 | 160.6 | 1,045 | 0.1610 | 0.1582 | 50.5 | 8.1 | 8.0 |
| SMR sites | 151,308 | 138.9 | 1,395 | 0.2373 | 0.2322 | 211.1 | 50.1 | 49.0 |
| SMR notification zones | 81,409 | 118.7 | 5,578 | 0.2763 | 0.2660 | 454.1 | 125.5 | 120.8 |
| EPA radon risk | 68,007 | 130.7 | 1,842 | 0.2603 | 0.2576 | 125.3 | 32.6 | 32.3 |
| **Total** | **734,016** | — | — | — | — | **~2,095.2** | **~591.2** | **~581.5** |

Full staged-snapshot export benchmark (run `51669873589`, minimal NDJSON +
gzip): NIAH 48,327 features → 19.68 MB raw / 3.98 MB gzip in 601 ms
(80,411 feat/s, ratio 0.202); SMR sites 140,429 features → 54.29 MB raw /
11.14 MB gzip in 1,575 ms (89,161 feat/s, ratio 0.205). NHA export: 171
features, 4.13 MB raw / 1.38 MB gzip.

**On-demand official downloads:** validation run `51670333666` queried all 10
sources around 7 case sites. Mean/p95 query latency per layer ranged from
137/243 ms (radon) to 1,377/2,697 ms (radon) and 586/2,387 ms (SAC); mean
response size ranged from ~98 B (empty SPA/NHA queries) to 2.35 MB (radon) and
651 KB (SAC). The 7-case on-demand validation plus overlap queries completed in
1 m 26 s total (including container setup). Per-site on-demand is suitable for
validation/spot checks but not for 518k applications (hundreds of thousands of
layer requests), confirming national ephemeral snapshots/precompute as the
right production path.

**R2 evaluation:** projected compressed national snapshot storage is ~0.59 GB
gzip (R2 standard storage ~$0.015/GB-month ≈ $0.01/month, zero egress; existing
R2 bucket), and measured export/decompress throughput is ~80–90k features/s.
That would make reloading unchanged layers for incremental precompute
measurably faster than re-fetching/validating the ~2.1 GB raw official source
(~48 min sequential measured full staging across split runs). However weekly
unchanged checks already cost only 1.8 s and need no download, and adding R2
snapshot persistence requires a new scoped worker credential/lifecycle
management and archive retention checks. **Recommendation:** do not add R2
persistent snapshot storage at this stage; revisit after activation if
incremental full refresh volume or source instability makes the measured
runtime advantage operationally important. No new paid service or credential
was introduced.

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
  canonical boundary overlaps in ephemeral PostGIS, reporting intersection
  area, current-site overlap %, ratio of smaller site and IoU, and labels pairs
  as `spatial_overlap_only_candidate` or `existing_relationship_spatial_support`
  using existing reviewed links read-only. It never creates relationships.

### Real-world accuracy validation (run 51670333666)

Official on-demand validation (`src/geo/validate-ondemand.mjs`) queried the
official national sources for **Myrtleville 25/4466 (NPAD OBJECTID 82204)** and
six representative applications (3 urban: Dublin City 5190/26, South Dublin
SD26A/1008W, Cork City 2544274; 3 rural: Cork County 26/2880, Kerry 2661243,
Galway County 26312). All 70 layer queries succeeded (`ok=7` per dataset). Full
JSON: `docs/evidence/2026-12-24-site-intelligence/on-demand-validation-51670333666.json`.

**Myrtleville 25/4466 (boundary vs recorded-coordinate point screening):**

| Dataset | Site-boundary result | Point-only result | Notes |
|---|---|---|---|
| GZT current zoning | intersects **3** features; 96.00% R3 + 3.80% R3 + 0.20% G3 = **100% overlap**; Cork County Development Plan 2022 (R3 existing residential/mixed; G3 green infrastructure sliver) | intersects **1** feature (R3) | Boundary detects the small G3 sliver and all zone parts; point screening misses it |
| RZLT Final Map | no match in 2026 final map within loaded source | no match | Partial coverage (30/31 authorities); not presented as absence of future liability |
| NIAH buildings | nearby **4**; nearest Ballinluska House (coastguard station) **185.7 m** | nearby **3**; nearest **216.1 m** | Boundary distance measured from site edge; inventory not statutory RPS |
| SMR sites | nearby **2** (Ballinluska earthwork/midden); nearest **193.4 m** | nearby **2**; nearest **225.3 m** | SMR inclusion does not itself confer protection |
| SMR notification zones | nearby **1**; **133.5 m** | nearby **1**; **165.3 m** | Generalised zone geometry caveat |
| EPA radon risk | intersects 100%; high risk (`4_H`) | intersects 100%; high risk (`4_H`) | Prediction only; testing required |
| NPWS SAC/SPA/NHA/pNHA | no match within 300 m | no match within 300 m | National layers checked |
| Same-site previous applications | Official NPAD envelope query: 168 ms, 39 applications returned; 25 geometries checked; **0 exact overlaps** with 25/4466 | — | No verified/null relationship created; adjacent applications not conflated |

Representative sample findings confirmed boundary vs point distinctions in
urban and rural cases: Dublin City RZLT/GZT intersections + SMR proximity;
South Dublin GZT/radon; Cork City RZLT 97.76% overlap across 5 parcels + GZT +
NIAH/SMR proximity; Cork County rural SMR/NIAH/radon; Kerry GZT 97.31% M2,
RZLT nearby 7.4 m, pNHA nearby 282.7 m; Galway County SAC nearby 283.6 m, SMR
nearby 105.7 m, high radon risk. Urban sites showed more multi-part RZLT parcel
intersections and tighter NIAH/SMR proximity; rural sites showed larger GZT
overlaps and nearby designations.

**End-to-end boundary/site-history path validation (run 51671855727):** the
actual precompute `computeBatch` canonical-boundary SQL path and
`computeSiteHistoryForTargets` were executed in throwaway PostGIS with two
small official layers and the official Myrtleville polygon plus synthetic
overlap fixtures. All checks passed: boundary method used, point-only path
labelled with note, site history produced 2 overlapping matches separated into
1 existing-reviewed-relationship support and 1 spatial-overlap-only candidate,
point path reported history as unavailable (not no-match), and no unlabelled
absence claims occurred. Evidence:
`docs/evidence/2026-12-24-site-intelligence/boundary-path-validation-51671855727.json`.

## 5. Real staging results, validation and benchmark evidence

All results below are the reconciled remediation staging run `51678028513`
(`national-geo-precompute-benchmark.yml`, preview/read-only, public
GitHub-hosted runner with throwaway PostGIS, `geo.max_vertices=500000`, no
production Supabase or worker Neon geometry writes). Structured evidence:
`docs/evidence/2026-12-24-site-intelligence/staging-remediation-51678028513.json`.
The earlier split runs are retained as the 50k-guard baseline in
`staging-results-2026-12-24.json`.

| Dataset | Source | Accepted | Rejected | Repaired | Duplicates | Logical storage | Runtime |
|---|---:|---:|---:|---:|---:|---:|---:|
| RZLT Final Map 2026 | 296,293 | 295,841 | 0 | 89 | 452 | 200.2 MB | 328.5 s (5.5 m) |
| GZT current zoning | 86,686 | 86,686 | 0 | 305 | 0 | 147.5 MB | 359.3 s (6.0 m) |
| NPWS SAC | 433 | 433 | 0 | 3 | 0 | 61.9 MB | 261.3 s |
| NPWS SPA | 202 | 202 | 0 | 1 | 0 | 19.2 MB | 69.8 s |
| NPWS NHA | 171 | 171 | 0 | 1 | 0 | 2.4 MB | 8.3 s |
| NPWS pNHA | 1,180 | 1,180 | 0 | 0 | 0 | 28.1 MB | 97.0 s |
| NIAH buildings | 48,327 | 48,327 | 0 | 0 | 0 | 18.5 MB | 15.3 s |
| SMR sites | 151,308 | 140,429 | 10,879 | 0 | 0 | 47.5 MB | 51.3 s |
| SMR notification zones | 81,409 | 81,156 | 1 | 456 | 252 | 129.0 MB | 319.0 s |
| EPA radon risk | 68,007 | 68,007 | 0 | 401 | 0 | 110.4 MB | 943.2 s (15.7 m) |

**Totals:** 734,016 source features processed; **722,432 accepted**; **10,880
quarantined/rejected**; **1,256 repaired**; **704 duplicates** (722,432 +
10,880 + 704 = 734,016). Sequential measured staging runtime **40.9 minutes**;
all runs preview-only and disposable.

- Configurable ephemeral vertex guard (`geo.max_vertices=500000`) accepted
  previously quarantined NPWS/GZT/radon polygons without simplifying
  authoritative geometry: SAC 415→433 accepted (18→0 rejected), SPA 199→202
  (3→0), pNHA 1,177→1,180 (3→0), GZT 86,684→86,686 (2→0), radon 67,997→68,007
  (10→0). Remaining rejections are the genuine SMR unlocated placeholder
  records (10,879) and one SMR zone projected coordinate out of range; both are
  surfaced as explicit coverage gaps/quarantine counts and never treated as
  absence of a designation.
- RZLT and SMR notification zone duplicates are recorded in duplicate
  accounting; spatial frame/status evidence and source versions remain in the
  run logs/evidence JSON.

## 6. Runtime and cost estimates

- **Staging throughput:** 40.9 min sequential for all 10 enabled datasets with
  the 500k ephemeral vertex guard (RZLT 5.5 m, GZT 6.0 m, SMR zones 5.3 m,
  NPWS four layers 7.3 m total, NIAH+SMR sites 1.1 m, radon 15.7 m); earlier
  split-runs with the 50k guard totalled ~45.5 min. No paid infrastructure
  upgrade.
- **Precompute benchmark (run 51678028513, 250 real coordinates, all datasets
  staged, synthetic 30 m site boundary):** 138.6 s compute = **1.8 rows/s**
  (0.554 s/row local PostGIS compute; on-demand incremental refresh measured
  5.1 s/app including official-source queries). National projection for
  518,252 rows: **~79.8 runner-hours** single-runner (~10 bounded parallel
  ephemeral jobs ≈ 8.0 h each plus ~41 min staging). Payload average 10,536 B
  (p95 14,415, max 17,670); overlay +1,175 B/row (+12.55% payload), storage
  **+18.06%** with overlays. Projected national table+index+TOAST storage
  **3.11 GB** (without overlays 2.63 GB; index 0.068 GB; heap 0.051 GB; TOAST
  2.989 GB); raw payload 5.46 GB; write volume 3.11 GB; conservative full
  refresh read estimate 10.92 GB. Full JSON:
  `docs/evidence/2026-12-24-site-intelligence/precompute-benchmark-51678028513.json`.
- **Ongoing refresh:** one shared config-driven fingerprint check costs ~1.8 s
  for all 10 sources when unchanged (zero geometry download); a full ephemeral
  refresh runs only when a source fingerprint changes or on manual force.
  Source cadences: RZLT/GZT monthly publication check; NPWS/SMR six-monthly;
  NIAH/radon annual.
- **Neon:** no bulk geometry; only tiny checkpoint rows in `worker_jobs`
  (source fingerprints and publication resumable cursor). No paid Neon upgrade.
- **Production Supabase:** no geographic layers copied; only compact per-site
  enrichment rows on approved publication. Existing 6,241 point-based rows are
  preserved. Measured full-national projection is 3.11 GB total storage
  (including overlays and TOAST compression; 2.63 GB without overlays) and
  3.11 GB publication write volume. Ongoing incremental refresh for 25
  new/amended applications was 232 KB payload total (~9.3 KB/app compact). The
  owner must confirm current plan database headroom before activation; no paid
  infrastructure upgrade introduced and this is not a paid-plan purchase.
- **R2:** existing infrastructure would add ~$0.01/month storage for compressed
  snapshots but requires new scoped credentials; deferred (see section 3).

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
