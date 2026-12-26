# National planning zoning explorer — worker publication architecture

Status: **release-ready draft (26 December 2026), not merged, applied or published.** Companion OpenList branch: `feat/planning-zoning-explorer-20261226`. The production schema is parked in OpenList `supabase/proposed-migrations/20261226134000_planning_zoning_explorer.sql` until independently reviewed and applied through the approved migration process.

## 1. Reuse and architecture

The explorer reuses the existing Site Intelligence national geographic ingestion
framework (`src/geo/config.mjs`, `src/geo/ingest.mjs`, `src/geo/sources.mjs`,
`src/geo/store.mjs`) and its two already-validated, enabled, CC BY 4.0 datasets:

- `gzt_current_zoning` — DHLGH / MyPlan.ie Generalised Zoning Types (86,686
  source polygons; 30 of 31 local-authority areas).
- `rzlt_final_map` — DHLGH Residential Zoned Land Tax Final Map 2026 (296,293
  source polygons; 30 of 31 local-authority areas).

No new source registry, scraper, map provider, paid API, database or persistent
spatial store is introduced. No experimental Neon/worker `geo` schema is
recreated. Heavy source downloads and spatial processing occur only inside a
throwaway `postgis/postgis:16-3.4` service container on standard public
GitHub-hosted runners (`.github/workflows/planning-zoning-publish.yml`).

Publication reads the current staged snapshot from the throwaway PostGIS
(`geo.features`) and writes compact, simplified display geometry plus
precomputed summaries into the OpenList server-only tables through
service-role-only snapshot RPCs. Source/authoritative geometry remains in the
ephemeral container and is discarded when the job ends. OpenList production
receives only:

- `planning_zoning_features` — simplified display GeoJSON (GZT simplified to 8 m,
  RZLT to 2 m in ITM before WGS84 transformation and 5-decimal rounding), zone
  classification, plan context, authority, source attribution and generation.
- `planning_zoning_overview` — low-zoom generalised overview polygons grouped by
  authority and zone group (ST_Union + 150 m simplification), used for zoom
  levels 6–10.
- `planning_zoning_summaries` — precomputed authority and eligible-locality area
  breakdowns (feature count, mapped area, share, plan name, source version).
- `planning_zoning_publication` — one small metadata row per layer (generation,
  source version, attribution, licence, coverage notes, timestamps).

Snapshot safety: all rows for a layer carry a deterministic `generation` hash
from the source snapshot identity and publication version. OpenList map and
summary RPCs join the published generation only. A run writes new-generation
rows, then `openlist_planning_zoning_finalize` atomically flips the publication
row and deletes older-generation rows; failed runs call
`openlist_planning_zoning_discard` and never replace the active generation. An
unchanged generation skips publication.

## 2. Classification and local summaries

`src/geo/zoning-publish.mjs` contains the deterministic classification mirror
used by OpenList `lib/planning-zoning.ts`:

- GZT: `ZONE_ORIG` text first, then common code prefixes
  (`R` residential, `G`/`OS`/`O` open space/green, `M`/`TC`/`T` mixed use,
  `C` commercial, `I`/`E`/`B` industrial/employment, `A`/`RU` agricultural,
  `CT`/`CE`/`S` community).
- RZLT: always the residential group on its separate layer.
- Zone groups: residential, commercial, industrial/employment, mixed-use,
  agricultural/rural, open space/green infrastructure, community/education,
  infrastructure/utilities, other.

Authority summaries are computed from authoritative staged geometry grouped by
normalised council code, zone group and plan name. Locality summaries are
computed only for an eligible cohort read from OpenList
`openlist_planning_zoning_locality_targets`: the top localities (default 250,
max 500) with at least 12 mapped planning applications in the five-year map
cache, using the existing locality membership/slug labels and a 2,500 m buffer
around the representative locality centre. Clipped mapped area is computed with
PostGIS geography; `share_percent` is calculated within each area/layer. Local
pages are only created/indexed when openlist summary rows exist and contain at
least two zone groups with positive mapped area, preventing thin or arbitrary
coordinate pages.

## 3. Licensing, provenance and coverage

Both sources were verified on data.gov.ie as **CC BY 4.0** and are already
approved in `src/geo/config.mjs` with explicit attribution:

- Generalised Zoning Types — Department of Housing, Local Government and
  Heritage / MyPlan.ie (CC BY 4.0), `https://data.gov.ie/dataset/generalised-zoning-types`.
- Residential Zoned Land Tax Final Map 2026 — Department of Housing, Local
  Government and Heritage (CC BY 4.0),
  `https://data.gov.ie/dataset/residential-zoned-land-tax-final-map-for-20261`.

Coverage: both layers omit Donegal; publication uses 30 of 31 authorities. The
OpenList `/zoning` and council pages state this, keep Donegal planning pages,
and never present a missing feature as proof that land is outside scope.
OpenList disclaimers distinguish generalised non-statutory zoning from statutory
development-plan zoning, zoning from granted permission, and RZLT mapped
identification from a definitive tax liability determination. No unlicensed
dataset (e.g. OPW flood mapping) is used.

## 4. Storage, query load, R2 / Durable Object and cost assessment

- **Supabase storage growth:** only simplified display geometry is retained.
  Using the measured staging payloads (GZT source 147.5 MB and RZLT source
  200.2 MB incl. PostGIS overhead), 8 m/2 m simplification plus 5-decimal
  quantisation and removal of source/duplicate columns is expected to add
  roughly **150–300 MB** plus small indexes, overview (a few hundred merged
  polygons, ~1–5 MB) and summaries (well under 2 MB for 250 localities). Final
  size must be verified after the first approved publication. This is a small
  fraction of the existing 12 GB Supabase plan projected headroom; no paid
  storage upgrade is introduced. If headroom tightens, RZLT unmatched/unused
  geometry could be archived without changing the API.
- **Production query load:** map requests use one bounded RPC per visible layer
  (`openlist_planning_zoning_map`, GiST envelope index, ≤600–1000 rows,
  zoom-dependent tolerance, max viewport span guard). Low zoom reads the small
  overview table, not individual parcels. Pages read only precomputed summary
  rows (≤200 rows / small locality list). No per-visitor spatial queries run in
  OpenList.
- **Caching:** `/api/zoning/map` returns `Cache-Control: public, s-maxage=3600,
  stale-while-revalidate=86400`; summaries/pages use ISR (`revalidate=21600`);
  locality search uses `s-maxage=300`. The existing Cloudflare response-store
  cache can store snapped viewport JSON responses under existing cache
  infrastructure. There is no new cache service or Worker binding.
- **R2 request volumes:** zoning uses no new R2 object store or upload; the only
  potential R2 effect is through the existing Response Store caching of zoning
  API JSON responses. Boundary data and heavy geometry are not rendered into
  R2. Projected R2 Class A/Get/DO operations are negligible relative to the
  existing production baseline (a few viewport cache entries per new
  snapped viewport; frequent recrawls hit cache; low-zoom overview payloads are
  small). Recommended monitoring: observe existing Cloudflare cost monitor
  after first release; cache admission rules already bound high-cardinality
  keys if traffic is low-reuse. No dedicated R2 lifecycle or new bucket is
  needed.
- **Cloudflare Worker execution & Durable Objects:** API map requests perform
  one JSON parse/response; no geometry calculation in the Worker; DO usage is
  only existing Response Store metadata for cached API responses. No new
  Durable Object class or namespace is added. If zoning traffic grows, the
  existing cache lifecycle and `s-maxage` can be tuned; prebuilt PMTiles in
  existing R2 remains a documented future option, not adopted now because it
  would need a public serving route/new binding and heavier build tooling.
- **Cost:** heavy processing uses free standard public GitHub-hosted Action
  minutes in the public worker repo; no paid runner, Neon storage, new paid
  service, API or subscription. OpenList private Actions usage is not increased
  by this workstream: no new scheduled or PR workflow is added in the private
  repo; validation runs through the existing change-aware CI lanes once
  reviewed. Incremental refreshes are publication-driven (monthly source
  fingerprint check already exists via `national-geo-refresh-check.yml`; only
  dispatch the heavy publication job when GZT/RZLT publication changes, or
  monthly), and unchanged generations skip all production writes.

## 5. Incremental refresh and operation

Existing lightweight source fingerprint checks (`src/geo/source-check.mjs`,
`national-geo-refresh-check.yml`) detect GZT/RZLT publication changes without
downloading geometry. The heavy publication workflow is manual-dispatch only by
default:

1. Dispatch **Preview** (`publish=false`) to stage the current snapshot in
   throwaway PostGIS and print aggregate counts/payload sizes. No production
   write credentials are supplied; preview writes nothing.
2. After review, on `main` with repository variable
   `PLANNING_ZONING_PUBLISH_ENABLED=true`, dispatch with `publish=true`; the
   job requires the protected GitHub Environment
   `planning-zoning-publication-production` (required reviewers) and receives
   the existing `NEXT_PUBLIC_SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` secrets
   only in the publish step.
3. Apply the OpenList proposed migration first (and record its verified receipt)
   before the first publish. A publication with rejected rows or incomplete
   layer discards the staged generation and leaves the previous active
   generation untouched.
4. A future reviewed monthly schedule may be enabled after operations confirm
   cost/runtime; do not add a push trigger or unrelated production backfill.

Do not fetch or stage full national geometries except in the throwaway PostGIS
job; do not write large geometry to worker Neon/R2; do not modify Site
Intelligence activation-year controls or trigger unrelated production backfills.

## 6. Validation and current evidence

- `node --import ./test/offline-setup.mjs --test tests/zoning-publish.test.mjs`
  — classification mirror, GZT/RZLT feature normalisation, deterministic
  generation/metadata, summary keys/share percentages and fail-closed preview/
  publish + ephemeral guard tests (5/5 pass).
- `npm.cmd test` — full worker offline suite **292/292 passed** including the
  five new zoning tests.
- `node scripts/check-syntax.mjs` — passed (168 files).
- The companion OpenList branch adds `tests/planning-zoning.test.ts` covering
  classification, 30/31 coverage, SQL service-role/RLS/generation guards, API
  bounds/cache, canonical/indexable pages, sitemap/robots/Nav/footer/data-sources
  and mobile-first explorer controls.
- Live PostGIS/worker run and screenshot capture remain required before
  publication/release; the workflow preview mode is the intended validation
  path (aggregate-only logs).

## 7. Outstanding limitations

- First publication is not yet run/applied; coverage and actual PostGIS
  storage/runtime must be recorded in the release PR after an approved preview
  and pilot publication.
- GZT is a harmonised, non-statutory generalisation; statutory council
  development-plan maps remain authoritative and local zonal detail is a mapped
  summary, not a parcel determination.
- RZLT mapped area does not determine tax liability; annual maps can change.
- Donegal absent from both national layers; council statutory maps required.
- Locality summaries use a bounded 2.5 km local area and only eligible
  localities with published summaries have indexable local pages; arbitrary
  coordinates/filter combinations are deliberately not indexable.
- Generalised classification from text/code may place ambiguous designations in
  "Other"; zoomed selection exposes the original zone description and plan
  name where available.
