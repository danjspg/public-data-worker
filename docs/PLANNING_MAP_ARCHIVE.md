# Planning map PMTiles archive (public-data-worker)

Offline display-geometry archive for the OpenList planning map, reusing the
shared `openlist-property-boundaries` R2 bucket under its own
`planning-boundaries/` prefix and the shared PMTiles publish/archive helpers.
Authoritative geometry remains in production Supabase/PostGIS
(`planning_site_boundaries`); this pipeline never writes to production and
never replaces Site Intelligence, alerts, detail APIs or legacy map serving.

## Files

| File | Purpose |
|---|---|
| `src/planning-archive/config.mjs` | Archive contract, shared bucket/prefix, zoom, property keys, Cork City APAS licensing gate and legacy-only routing bounds. |
| `src/planning-archive/schema.mjs` | Compact MVT feature properties (`i,h,m,n,a,s`) and deterministic row fingerprinting. |
| `src/planning-archive/source.mjs` | Read-only Supabase RPC client (`openlist_planning_boundary_archive_export`, `openlist_planning_boundary_archive_state`), paginated export, source/manifest refresh check. |
| `src/planning-archive/build.mjs` | Offline NDJSON export + pinned tippecanoe 2.79.0 build + PMTiles header/tile validation + reconciliation + manifest. |
| `src/planning-archive/prepare-publish.mjs` | Manifest retention (current + previous base/overlay) and bounded cleanup keys inside `planning-boundaries/generations/`. |
| `src/planning-archive/refresh.mjs` | Read-only check: publishes a new base when no manifest exists or after a boundary sync; otherwise triggers a small overlay build only when allowed-authority boundaries changed since the base cutoff. |
| `.github/workflows/planning-map-archive.yml` | 15-minute overlay check; workflow_run integration with `[PUBLIC] Planning site boundary ingestion`; manual `check`/`build-base`/`build-overlay` dispatch; protected main-only publish. |

## Source, precedence and freshness

- The archive is built only from production `planning_site_boundaries` /
  `planning_applications` via read-only RPCs. The export uses the same
  deterministic source precedence as the legacy map RPCs (lower
  `source_priority` wins; overlapping multipart rows are unioned; authoritative
  area is retained) and emits display geometry only.
- **Base archive:** rebuilt when no manifest exists, on manual `build-base`, and
  after a successful planning boundary ingestion workflow run. Features are
  exported oldest registration date first with `--preserve-input-order` so the
  newest application boundary paints on top of older overlaps.
- **Overlay archive:** small recent/corrected delta since the base
  `sourceCutoffAt`. Its 15-minute check calls the lightweight state RPC (partial
  indexes on `updated_at`/`matched_at`); no expensive geometry query runs when
  nothing changed. The overlay is an immutable PMTiles archive and is published
  atomically with the manifest pointer last; the base generation stays
  unchanged while overlays refresh.
- **Live metadata:** status, decision, appeal, withdrawal, invalid/refused,
  geometry hash, area, boundary count, source and filter semantics are resolved
  by the OpenList batched metadata endpoint/RPC on each viewport/filter action.
  Withdrawals and status changes require no archive rebuild. Deactivated or
  removed boundaries disappear when the live metadata no longer returns them;
  corrected/replaced geometry changes the metadata geometry hash and the overlay
  carries the new feature while the client suppresses stale hash mismatches.
- The build fails closed if exported applications do not reconcile with the
  authoritative active-application state, if the archive header/tiles fail
  validation, or if the licence gate changes unexpectedly.

## Cork City APAS licensing gate

The governance review (`docs/legal-and-data-governance-review-2026-12-26.md`)
records that direct Cork City Council `PlanningPolygonAPAS_view` geometry has
blank ArcGIS description/copyright and no established open licence; the NPAD
CC BY 4.0 licence does not automatically extend to it. Until written
dataset-specific permission evidence exists:

- `planningArchivePolicy()` archives licensed `npad_planning_application_sites`
  only and excludes `CORKCITY` from the archive.
- The manifest declares `legacyOnlyAuthorities: ["CORKCITY"]` and a conservative
  `legacyOnlyBounds`; the OpenList client uses the existing authorised legacy
  map endpoint for Cork City views so coverage is not reduced.
- Direct APAS inclusion requires both `PLANNING_ARCHIVE_APAS_PERMITTED=true` and
  a non-empty `PLANNING_ARCHIVE_APAS_PERMISSION_EVIDENCE` reference in the
  protected build environment/secret configuration, followed by a new reviewed
  base build. Never claim CC BY for APAS.

## Publish security and retention

Publish requires `main`, `vars.PLANNING_MAP_ARCHIVE_PUBLISH_ENABLED=true`, and
the main-only protected `planning-map-archive-production` environment (main
branch policy; no required reviewer so scheduled/ingestion publications run
automatically after the build, validation and reconciliation gates pass). The job uses `CLOUDFLARE_API_TOKEN` only in the
publish job, downloads the build artifact, verifies archive sizes/SHA-256
against the manifest, uploads the immutable archive file(s) under
`planning-boundaries/generations/`, writes `planning-boundaries/manifest.json`
last, then deletes only older keys listed in the bounded cleanup artifact. The
shared bucket's `property-boundaries/` and `zoning/` prefixes and the Response
Store cache bucket are never touched.

## Required secrets/variables

- `NEXT_PUBLIC_SUPABASE_URL` — production project URL.
- `SUPABASE_PLANNING_ARCHIVE_READ_KEY` (preferred) or existing
  `SUPABASE_SERVICE_ROLE_KEY` — used only by read-only archive state/export
  RPCs during build/check. Provision the preferred read-only credential before
  activating the schedule; the build/check jobs never call write RPCs.
- `CLOUDFLARE_API_TOKEN` — publish-only R2 upload/delete.
- Variable `PLANNING_MAP_ARCHIVE_PUBLISH_ENABLED` — must be `true` before any
  publish runs.
- Environment `planning-map-archive-production` — main branch policy, no
  required reviewer, enabling automatic scheduled/ingestion publication after
  workflow gates.

## Monitoring and Morning Scorecard

OpenList's private read-only telemetry bridge runs
`scripts/check-planning-map-archive-health.mjs` and stores the sanitized
snapshot as Worker Postgres `agent_health` `latest:planning_map_archive`; the
Worker scorecard evaluates it as metric `planning_map_archive`. Criteria:
green only with valid reconciled manifest + APAS gate, Myrtleville base tile,
metadata enabled/parity ok/latency <=1500ms, refresh workflow successful within
60 minutes with zero unresolved consecutive publication/refresh failures, fallback and client
parity failures = 0 with client telemetry available, shared-bucket storage
within the 10 GiB allowance and incremental serving model present. The metric
also reports generation age, boundary coverage/reconciliation, legacy fallback
rate and measurable Supabase load reduction (hybrid-loaded views and legacy
boundary geometry requests avoided in the last 24h from aggregate client
telemetry). Recent resolved failures remain visible for 24h; amber covers disabled feature flag, pending/stale refresh, unresolved
refresh failures, latency 1500–4000ms, fallback usage >0, missing telemetry or
cost model; red covers invalid generation, sustained core failure, latency
>4000ms or metadata/client parity failure. Client analytics emits
`planning_map_archive_loaded`, `planning_map_archive_fallback` and
`planning_map_archive_parity_failure` through the existing edge analytics path.

## Commands

```bash
node src/planning-archive/refresh.mjs --manifest-url=https://www.openlist.ie/api/planning/map/boundaries/archive/manifest
node src/planning-archive/build.mjs --kind=base --output-dir=planning-archive-output
node src/planning-archive/build.mjs --kind=overlay --previous-manifest=previous-manifest.json --output-dir=planning-archive-output
node src/planning-archive/prepare-publish.mjs --manifest=planning-archive-output/manifest.json --previous=previous-manifest.json --cleanup-out=cleanup-keys.json
```
