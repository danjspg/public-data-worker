# Property Boundaries archive pipeline
- src/property-boundaries/upload-r2.mjs + uploader-worker.mjs - ephemeral authenticated R2-binding multipart uploader for the national archive (Wrangler single-object REST put is limited to 300 MiB). The temporary Worker and random token are deleted after the verified object is committed.

Status: **release-candidate implementation; manual/scheduled source checks + offline builds, no cadastral geometry in Supabase or worker Neon.**

## Source

Tailte Éireann Surveying Open Data Portal — High Value Dataset Cadastral Parcels:

- Freehold: item `4ed4c7d8775a4c80a3d4d5c73c9a1185`, layer 12, 3,086,691 features at the 27 December 2026 check.
- Leasehold: item `9811f102cba04a01b0873d7e3bc98e70`, layer 13, 131,073 features at the same check.
- Official source publication/modification date at review: **1 July 2026**.
- Licence: **CC BY 4.0** (verified from item metadata, layer metadata, data.gov.ie resource licence and Tailte Éireann’s Open Data policy).

Products are **indicative registered property boundaries** from Tailte Éireann. For reference only; not definitive legal boundaries. No owner, folio, address or title data is present. Parcel measurement fields are intentionally omitted from the public tile properties; public tiles expose only `sp_id`, `county` and `tenure`.

## Pipeline

Entry points:

- `src/property-boundaries/refresh.mjs` — read-only source/licence/count/Myrtleville check and published-manifest fingerprint comparison.
- `src/property-boundaries/build.mjs` — offline build on a throwaway GitHub-hosted runner.
- `src/property-boundaries/prepare-publish.mjs` — manifest retention (current + previous generation only) and bounded cleanup list.

Workflow: `.github/workflows/property-boundaries.yml`.

1. **Check** (weekly Monday 05:17 UTC and manual): fetch both ArcGIS item records, layer metadata and feature counts; fail closed if public access, CC BY 4.0 licence, expected fields or polygon geometry are missing/change; compare a SHA-256 source fingerprint to the published manifest. A change triggers a build.
2. **Offline build** (no production credentials): download official GeoPackage snapshots, count rows from GeoPackage metadata with the scope filter, count empty/invalid geometries, convert with `ogr2ogr -makevalid -t_srs EPSG:4326` selecting only `SP_ID` and `COUNTY_NAM`, normalise to `sp_id/county/tenure`, pack a PMTiles archive with pinned tippecanoe 2.79.0, and refuse publication unless source-minus-exclusions equals exported features.
3. **Reconciliation evidence**: each artifact contains `manifest.json` and `<generation>.reconciliation.json` with per-dataset source, processed, excluded, repaired and quarantined counts plus the Myrtleville 25/4466 check.
4. **Publish** (manual `mode=publish` only, main branch, `vars.PROPERTY_BOUNDARIES_PUBLISH_ENABLED=true`, protected environment `property-boundaries-production`): verify archive size/SHA-256 against the artifact manifest, upload the immutable archive to the dedicated R2 bucket `openlist-property-boundaries` through the ephemeral multipart uploader Worker (supports archives above the 300 MiB REST/Direct-upload limit without new long-lived credentials), upload `property-boundaries/manifest.json` last (atomic pointer), then delete only generations older than the retained previous generation. Manual `mode=publish` accepts optional numeric `artifact_run_id` to recover publication of an already-built validated artifact without rebuilding; the protected environment still gates execution. The first R2 upload requires the owner to create the bucket and add the `PROPERTY_BOUNDARIES` R2 binding to the production Worker.
5. **Availability**: the OpenList Worker reads only the active manifest and active generation archive; partial uploads are never referenced, and a failed build never replaces the current manifest.

No cadastral geometry is written to Supabase, worker Neon/Postgres or any staging table. Runner PostGIS/Neon is not used; the local ephemeral GeoPackage/PMTiles files exist only for the duration of the throwaway job and expire as workflow artifacts after 14 days.

## Myrtleville 25/4466 check

Every source check and build records:

- point-in-polygon containing SP_IDs at OpenList application point `51.7856549, -8.2949283`;
- all freehold/leasehold SP_IDs intersecting the official 25/4466 planning boundary polygon (`myrtleville-25-4466-planning-boundary.geojson`);
- comparison with the baseline recorded from the 2026-07-01 source publication (containing `6129859`; intersecting freehold IDs `2201608, 2201690, 2286817, 5937519, 6129840, 6129844, 6129859`; no leasehold).

When Tailte Éireann publishes a newer generation (including the expected January 2027 publication), the next check detects the changed fingerprint and the build/reconciliation artifact records whether the containing/intersecting SP_ID set changed, making a newly registered subdivision visible without manual query work. The January 2027 publication was not yet available at the time of the December 2026 implementation; the 2026-07-01 baseline matched the earlier feasibility evidence (containing parcel `6129859`, seven intersecting polygons).

## Refresh health and currency

- Every check emits a GitHub step summary with source fingerprint, source modification date/age, published generation/build date/age, refresh-needed reason, stale-source flag (over 400 days) and Myrtleville baseline status.
- The OpenList `/api/property-boundaries/manifest` response includes `builtAt`, `sourceModifiedAt`, `sourcePublishedAt`, generation and archive integrity metadata; the map and Data Sources page surface the snapshot date.
- Existing Cloudflare R2/Worker cost watch continues to report account-level operations and storage. The dedicated bucket is within the R2 free tier at expected usage.

## Tests

`node --test tests/property-boundaries.test.mjs` covers licence/fingerprint/count validation, Myrtleville baseline detection, manifest retention, workflow write guards and publish constraints. The full worker test suite remains offline and credential-free.
