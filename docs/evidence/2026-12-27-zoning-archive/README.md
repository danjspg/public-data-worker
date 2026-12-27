# National land-use zoning PMTiles archive - validation evidence (27 December 2026)

## Defect found and fixed during pre-release validation

The initial isolated preview build (`52142330966`) reported `382,979` source features but only `382,527` accepted/exported (`452` duplicate feature-key exclusions in RZLT). Pre-release investigation of the official RZLT source established that the 452 exclusions were **not** duplicate geometries:

- 84 duplicate `PARCEL_ID` groups cover 536 source rows across 11 local authorities (58 groups of 2, 14 of 3, plus larger Carlow groups up to 72 rows).
- Geometry comparison for all 536 rows found **536 distinct geometries** (distinct coordinate sets, bounding boxes and `SITE_AREA` values), including separate Carlow parcels sharing a common published `PARCEL_ID` label.
- The previous archive build inherited the default production ingest key policy (`keyFields: ["PARCEL_ID"]`) and the unique `(snapshot_id, feature_key)` constraint silently dropped 452 legitimate polygons.

**Fix:** the archive workflow now sets `ZONING_ARCHIVE_INCLUDE_ALL_SOURCE_ROWS=1`; `src/geo/ingest.mjs` uses `src/geo/source-keys.mjs` to key RZLT archive rows by `PARCEL_ID:OBJECTID` in the throwaway archive workspace only. `PARCEL_ID` remains the displayed parcel identifier. The default production/Site Intelligence ingest and the existing legacy `planning_zoning_*` tables are unchanged. The corrected archive must reconcile `382,979 source = 382,979 accepted/exported` (0 duplicate exclusions; 86,686 GZT + 296,293 RZLT) and `260` overview features whose feature-count sum equals `382,979`.

## Source freshness review

- **GZT**: official `GZT Current Plan` item `5c2608ebedd84013aaeff8bf669e8596`; item metadata modified `2026-12-09T12:25:53Z`; layer schema last edit `2026-12-01T15:44:42.730Z`; **data last edit `2026-10-22T14:27:29.010Z`** (86,686 features). ArcGIS owner search confirms only `GZT Current Plan` and `GZT Expired Plan` are maintained; there is no newer official national current-plan layer. The `20261022` portion of the generation identifier therefore reflects the latest available authoritative GZT data edit, not a stale locally cached file.
- **RZLT**: official `Residential Zoned Land Tax - Final Map for 2026` item `c2cf4ff0b9ce459dbd91c7b110688441`, publication date `2026-01-31`, **data last edit `2026-02-06T16:40:22.633Z`** (296,293 source features). The `Annual Draft Map for 2027` exists (publication date `2026-02-01`, 300,156 features) but is a draft map, not the statutory final map; the 2027 final map is not yet published as of 27 December 2026. The 2026 Final Map is therefore the latest available authoritative final map and remains published as the active layer.

## Corrected production build and publication evidence

The corrected archive was built and published to production by `.github/workflows/zoning-archive.yml` run **52159754737** from `main` (build and protected publish both succeeded, 27 December 2026 19:46 UTC) with `ZONING_ARCHIVE_INCLUDE_ALL_SOURCE_ROWS=1`, using the throwaway PostGIS service container and pinned tippecanoe 2.79.0. No production database/schema rows were modified.

- Generation: `zn-20261022-dd1622e15759`; source fingerprint `dd1622e15759917a09e43606dfbeef27abfdfc3b23260f55aae1df422fcc07fe`; source modified `2026-10-22T14:27:29.010Z` (GZT) / `2026-02-06T16:40:22.633Z` (RZLT); built `2026-12-27T19:45:35.972Z`.
- Archive: `zoning-ireland.pmtiles`, **129,613,460 bytes**, SHA-256 `b7e6c55036a2e0cb13c6d6f2c43b438606c63b0c34c469e3945467dab3e0415b`; PMTiles v3 MVT, clustered, zoom 0-16, layers `gzt`/`rzlt`.
- Reconciliation: **382,979 source = 382,979 accepted = 382,979 exported**; excluded/rejected/duplicate **0**; repaired **394** (GZT 305, RZLT 89); GZT **86,686** features / 30 authorities / 229 overview features; RZLT **296,293** features / 31 authorities / 31 overview features; overview total **260**; all quarantine reason maps empty.
- Archive validation (`reconciliation.json` `validation`): sample detail features found at z16 (`gzt:1`, `rzlt:BD-R-01:77423`) and overview features at z7; metadata layers `gzt`/`rzlt`; fail-closed reconciliation passed.
- Published objects: `zoning/generations/zn-20261022-dd1622e15759/zoning-ireland.pmtiles` and `zoning/manifest.json` in shared bucket `openlist-property-boundaries`; only current generation retained (previous none). No production schema/DB tables touched.
- Independent direct production-R2 verification (OpenList run `52162373239`, result `production-r2-verification.json`): manifest/checksum/coverage invariants passed; shared edge handler PMTiles range reads across overview z7 and Cork/Dublin/Galway/Leitrim probes used **15 range reads / 624,395 bytes read** for **999,496 bytes** of tile payload; empty tile 204, stale generation 404, out-of-range zoom 204, POST 405.
- OpenList production activation/verification is coordinated in `danjspg/openlist` docs `docs/handoff/2026-12-27-zoning-archive-checkpoint.md` and `docs/evidence/zoning-archive-2026-12-27/`; the archive edge handler gzip tile compression fix (OpenList PR #776) is included in OpenList main `82f5b3f6` and its production release was in flight at the 20:15 UTC checkpoint.
