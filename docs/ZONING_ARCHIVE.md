# National land-use zoning PMTiles archive pipeline

Status: **production archive published and live (27 December 2026).** Generation `zn-20261022-dd1622e15759` (129,613,460 bytes, SHA-256 `b7e6c55036a2e0cb13c6d6f2c43b438606c63b0c34c469e3945467dab3e0415b`) was built and published by `zoning-archive.yml` run `52159754737` (382,979 source = accepted = exported; zero excluded/duplicates; GZT 86,686 + RZLT 296,293; 260 overview features) to shared bucket `openlist-property-boundaries` under `zoning/`. The existing Supabase-backed zoning API and `planning_zoning_*` tables remain available as temporary automatic fallback and must be retained until at least 10 January 2027. Production verification completed 28 December 2026: WebKit/Chromium production browser checks passed (93.1% raw / 84.4% compressed overview reduction, 51.4%/49.4% faster measured render, zero `/api/zoning/map` requests, filters/layers zero extra tile reads, fallback/selection/attribution/Property Boundaries/mobile verified), Morning Scorecard issue #162 shows `zoning_archive` GREEN with actual R2 consumption and no unexpected fallback, and `zoning-archive.yml mode=check` run `52195563159` skipped build/publish for unchanged source. Evidence: OpenList `docs/releases/2026-12-27-zoning-pmtiles-archive.md` and `docs/evidence/zoning-archive-2026-12-27/`. Scheduled read-only source check + offline archive build + main-gated atomic publish remain the operating pipeline.

## Source and licence

Both sources are official public ArcGIS items, verified as public and licensed **CC BY 4.0** before every build:

- **Generalised Zoning Types (GZT)** ΓÇö `gzt_current_zoning`, item `5c2608ebedd84013aaeff8bf669e8596`, layer 0 (`MasterGZTFeatureClass`), DHLGH / MyPlan.ie. At the 27 December 2026 check: 86,686 features across 30 local-authority areas (Donegal absent).
- **Residential Zoned Land Tax (RZLT) Final Map 2026** ΓÇö `rzlt_final_map`, item `c2cf4ff0b9ce459dbd91c7b110688441`, layer 0 (`Residential Zoned Land Tax - Final Map for 2026 - Publication date: 2026-01-31`), DHLGH. At the same check: 296,293 source features across all 31 local-authority areas (295,841 accepted after the existing ingest geometry quarantine).

Attribution shown on the map: `Generalised Zoning Types (DHLGH / MyPlan.ie) and Residential Zoned Land Tax Final Map (DHLGH), CC BY 4.0.` The archive carries the same non-statutory/not-tax-determination/not-planning-permission disclaimer already shown by the zoning explorer.

## Architecture

Reuses existing OpenList infrastructure and the existing Property Boundaries archive concept:

- The archive is stored in the **existing dedicated R2 bucket** `openlist-property-boundaries` through the existing Worker binding `PROPERTY_BOUNDARIES`. No new R2 bucket, Worker binding, Durable Object namespace or paid service is added. Data is namespaced under `zoning/`; Property Boundaries remains under `property-boundaries/`.
- One immutable PMTiles archive per source fingerprint/generation under `zoning/generations/<generation>/zoning-ireland.pmtiles`; the atomically replaced pointer is `zoning/manifest.json`.
- One PMTiles archive contains both `gzt` and `rzlt` vector layers. Per-feature tippecanoe rules keep **overview** features at zoom 0ΓÇô10 and **detail** features at zoom 11ΓÇô16; clients request exact map-zoom tiles (`levelDiff: 0`) so overview/detail boundaries align with state transitions.
- Compact MVT property schema (`l,k,z,g,o,p,pl,pf,pt,a,an,pc,sa,ls,ov`) decodes back to the existing `ZoningFeatureProperties` shape; no classification meaning is lost.
- Generation retention keeps the current and immediately previous generation only, deleting only keys under `zoning/generations/`.

Entry points:

- `src/zoning-archive/config.mjs` ΓÇö archive/runtime contract.
- `src/zoning-archive/source.mjs` ΓÇö official metadata/licence/field/count/fingerprint verification (shared `ArcGisClient`).
- `src/zoning-archive/refresh.mjs` ΓÇö read-only source/manifest comparison and currency report.
- `src/zoning-archive/build.mjs` ΓÇö throwaway PostGIS ΓåÆ simplified NDJSON ΓåÆ pinned tippecanoe 2.79.0 ΓåÆ PMTiles + validation + reconciliation + manifest.
- `src/zoning-archive/prepare-publish.mjs` ΓÇö manifest retention and bounded cleanup keys (shared helper `src/pmtiles-archive/`).
- `.github/workflows/zoning-archive.yml` ΓÇö weekly Monday 05:23 UTC read-only check; offline build only when changed; protected main-only publish (`vars.ZONING_ARCHIVE_PUBLISH_ENABLED=true`, environment `zoning-archive-production`).

## Reconciliation and exclusions

The build uses the established throwaway PostGIS ingest (`src/geo/operator.mjs`) and the existing normalisation/classification/overview logic (`src/geo/zoning-publish.mjs`). It fails closed unless:

- active snapshot `source_feature_count = accepted_count + rejected_count + duplicate_count`;
- database exported feature count = accepted count = exported NDJSON count;
- overview geometry feature_count sum = accepted count;
- live official source fingerprint/count still matches the ingested snapshot;
- PMTiles archive header is spec v3, MVT, zoom 0ΓÇô16 and sampled features are found in overview and detail tiles.

The RZLT source reuses `PARCEL_ID` across distinct polygons (84 duplicate-key groups covering 536 source rows and 11 authorities, including Carlow where many separate parcels share a label). The default production/Site Intelligence ingest policy is unchanged, but the zoning archive workflow sets `ZONING_ARCHIVE_INCLUDE_ALL_SOURCE_ROWS=1`; the ephemeral archive ingest keys RZLT by `PARCEL_ID:OBJECTID` so **all 296,293 RZLT source geometries are preserved** rather than dropping 452 rows at the unique-key constraint. `PARCEL_ID` remains the displayed parcel identifier; only the internal keys are disambiguated. Per-layer quarantine/rejection reasons, if any, are written into `<generation>.reconciliation.json` and the workflow step summary. Actual counts for the current build are recorded in `docs/evidence/2026-12-27-zoning-archive/`.

## Offline and production isolation

- Build job uses only the throwaway `postgis/postgis:16-3.4` service container and public GitHub-hosted runners. It receives no Cloudflare, Supabase or worker database secrets and makes no production database reads/writes.
- Publish job checks out only `main`, requires `vars.ZONING_ARCHIVE_PUBLISH_ENABLED=true` and the protected `zoning-archive-production` environment, verifies the downloaded archive SHA-256/size against the manifest, uploads the immutable archive first, then replaces `zoning/manifest.json`, then deletes only older `zoning/generations/` keys. It never touches `property-boundaries/` or the Response Store cache bucket/lifecycle.
- OpenList `/api/zoning/manifest` and `/api/zoning/tiles/<generation>/<z>/<x>/<y>.mvt` are served by the shared PMTiles edge handler, sharing the `PROPERTY_BOUNDARIES` binding and Worker rate-limit counter bindings (key `zoning-archive:<ip>`). Existing `/api/zoning/map` remains unchanged as the temporary automatic client fallback.

## Monitoring and currency

- Weekly refresh check writes source/publication age, source fingerprint, refresh reason, stale-source warning and published generation to the GitHub step summary.
- Manifest exposes `builtAt`, `sourceModifiedAt`, `sourceVersion`, generation, archive SHA-256/size, coverage reconciliation and per-layer counts. The OpenList UI and Data Sources page surface the archive/attribution.
- OpenList's private read-only telemetry bridge runs `scripts/check-zoning-archive-health.mjs` daily (one manifest probe, one overview tile probe, one detail tile probe, one bounded legacy `/api/zoning/map` fallback probe, lightweight official metadata/count reads, refresh workflow run metadata, retention/storage estimate, incremental serving/cache model, and Cloudflare 24h R2 operations/storage plus zoning request-path analytics). The Worker Morning Scorecard evaluates `latest:zoning_archive` as metric `zoning_archive`: green only when manifest + both tile probes + legacy fallback probe pass, source fingerprint matches (no newer unpublished source), refresh workflow healthy, estimated retention within the shared 10 GiB R2 allowance, actual Cloudflare R2 Class A/B/storage within existing cost-watch warning thresholds, no unexpected `/api/zoning/map` fallback while the archive is healthy (bounded monitoring allowance), and serving-cost model present. One degraded probe, stale evidence, pending source/stale workflow, elevated/unavailable R2 telemetry, or unexpected fallback while the map is available is amber; invalid generation, both archive and legacy fallback unavailable, or sustained (at least 2 daily) archive/tile serving failure is red. Missing/stale evidence is never green. Reliability monitoring consumes the same snapshot and opens/updates one fingerprinted/deduplicated incident for red states (no duplicate owner alerts), logging amber as a warning finding and closing only after a verified green recovery snapshot.

## Dependency and retirement plan for `planning_zoning_*`

The Supabase zoned display tables (`planning_zoning_features` ~430 MB / 382,527 rows, `planning_zoning_overview` ~13 MB / 260 rows, `planning_zoning_summaries` ~1.75 MB / 3,367 rows, `planning_zoning_publication` ~32 KB) are **not dropped** by this change. Current dependencies:

- Site Intelligence and other spatial workloads remain unchanged; no new writes/reads are added to them.
- OpenList council/locality summary pages and tables continue reading `planning_zoning_summaries` and `planning_zoning_publication` via existing server helpers.
- `lib/planning-zoning-server.ts` and `/api/zoning/map` remain the temporary fallback and RPC contract for old clients, tests and search/locality ranking during rollout.
- The existing weekly/worker publication workflow (`planning-zoning-publish.yml`) may still be used for summary/fallback publication until retirement is approved; it does not conflict with the archive manifest because generations and paths are isolated.

Separate future retirement plan after archive activation is verified in production:

1. Observe archive-only client usage and fallback error/usage counters for a defined period (for example 30 days) with no sustained archive outage or fallback spike; verify council/locality summary pages can read summaries retained independently or move summary data to a smaller retained table.
2. Stop scheduled `planning-zoning-publish.yml` production publication and remove service-role writes/grants only after a reviewed migration is prepared; keep the API fallback code path temporarily but document its deprecation.
3. Drop viewport `planning_zoning_features` (largest table) first in a reviewed, backed-up migration only when fallback is no longer required; then drop `planning_zoning_overview` after confirming no consumer. Retain `planning_zoning_summaries`/`publication` if council/locality pages still use them, or migrate/retain those summaries separately.
4. Update Supabase migration history receipts per `AGENTS.md`/OpenList migration-history process, verify RLS/grants/sequences removal, and record recovered database storage. Do not drop tables as part of this release or without separate owner approval.
