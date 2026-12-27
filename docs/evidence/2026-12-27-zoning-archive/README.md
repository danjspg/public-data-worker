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

## Corrected production build evidence

The corrected archive is built by the permanent `.github/workflows/zoning-archive.yml` workflow from `main` with `ZONING_ARCHIVE_INCLUDE_ALL_SOURCE_ROWS=1`, using the throwaway PostGIS service container and pinned tippecanoe 2.79.0. Its manifest, archive checksum, reconciliation counts and production validation results are recorded in the production activation report and the companion OpenList evidence directory. No production R2/DB changes occur during the build job; publication is gated by the protected `zoning-archive-production` environment.
