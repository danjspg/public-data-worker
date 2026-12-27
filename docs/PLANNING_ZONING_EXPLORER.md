# National planning zoning explorer — worker publication architecture

Status: **merged to `main` and published to OpenList production on 26 December 2026.** Companion OpenList release: PR #713, exact production release `044f736ba0e62b89da2682c8c2d0ffa8f5a912f2`. Production migrations applied through the guarded process: `20261226134000_planning_zoning_explorer`, `20261226135500_planning_zoning_sequence_grants`, `20261226165500_planning_zoning_publish_repair` and `20261226181000_planning_zoning_overview_area_timeout` (verified receipts recorded in OpenList `supabase/migration-history-audit.json`).

## 1. Reuse and architecture

The explorer reuses the existing Site Intelligence national geographic ingestion
framework (`src/geo/config.mjs`, `src/geo/ingest.mjs`, `src/geo/sources.mjs`,
`src/geo/store.mjs`) and its two already-validated, enabled, CC BY 4.0 datasets:

- `gzt_current_zoning` — DHLGH / MyPlan.ie Generalised Zoning Types (86,686
  source polygons; 30 of 31 local-authority areas; Donegal absent).
- `rzlt_final_map` — DHLGH Residential Zoned Land Tax Final Map 2026 (296,293
  source polygons; all 31 local-authority areas, including 2,226 Donegal
  parcels).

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

- `planning_zoning_features` — 9-decimal simplified display GeoJSON (GZT
  simplified to 8 m, RZLT to 2 m in ITM before WGS84 transformation), zone
  classification, plan context, authority, source attribution and generation.
  Rounded geometry is roundtrip validated/repaired and must be valid with
  positive area; degenerate grid-snapped polygons fall back to plain or raw
  geometry.
- `planning_zoning_overview` — low-zoom generalised overview polygons grouped by
  authority and zone group (ST_Union + 150 m simplification), used for zoom
  levels 6–10. Rounded 6-decimal overview geometry is roundtrip validated and
  carries precomputed `area_m2`; publication batches are bounded to 10 rows per
  RPC to keep very large RZLT authority summaries within the guarded statement
  budget.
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

Coverage: GZT covers 30 of 31 authorities (Donegal absent); RZLT 2026 covers
all 31 authorities including 2,226 Donegal parcels. OpenList `/zoning`,
`/zoning/donegal` and `/data-sources` state this accurately, keep Donegal
planning pages, open its RZLT layer and never present a missing feature as proof
that land is outside scope. OpenList disclaimers distinguish generalised
non-statutory zoning from statutory development-plan zoning, zoning from
granted permission, and RZLT mapped identification from a definitive tax
liability determination. No unlicensed dataset (e.g. OPW flood mapping) is used.

## 4. Storage, query load, R2 / Durable Object and cost assessment

- **Supabase storage growth (measured after production publication):** 3,367
  summary rows (1,613 authority + 1,754 locality), 260 overview rows and 381,753
  display features total. Production `planning_zoning_*` tables occupy **445 MB**
  (`features` 430 MB, `overview` 13 MB, `summaries` 1.75 MB, `publication` 32 kB);
  total Supabase database size rose from 9,033.5 MB pre-publication to 9,480.8 MB
  (**+447.3 MB**), well above the original 150–300 MB estimate but still small
  against the existing ~12 GB plan headroom. No paid storage upgrade was added.
  Worker Neon remained unchanged at 650.2 MB (no persistent staging database).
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
  generation/metadata, summary keys/share percentages, rounded geometry
  validation/zero-area fallback, bounded overview batching (10 rows) and
  fail-closed preview/publish + ephemeral guard tests (**8/8 pass**).
- `npm.cmd test` — worker offline suite passed in CI on PRs #140/#144/#146/#147/#149/#150/#151/#154; `node scripts/check-syntax.mjs` — passed (172 files).
- The companion OpenList branch adds `tests/planning-zoning.test.ts` covering
  classification, all-31 coverage, SQL service-role/RLS/sequence/generation
  guards, overview area budget migration, API bounds/cache, canonical/indexable
  pages, sitemap/robots/Nav/footer/data-sources and mobile-first explorer
  controls.
- **Production publication evidence (26 December 2026):** preview run
  `51966576032` passed (GZT 86,686 features / 84,144,489 bytes / 229 overview /
  1,582 authority summary rows; RZLT 295,841 accepted features / 289,890,101
  bytes / 31 overview / 31 authority summary rows). Final production publication
  run `51988217173` succeeded: GZT generation
  `zoning-display-v1-gzt-1915fb31653d545ddb80` (86,686 features, 30 authorities,
  1,582 authority summary rows, 1,574 locality summary rows across 216
  localities; published 17:47:09Z; the later run reported `already_current`),
  RZLT generation `zoning-display-v1-rzlt-7217432630ffc79c4938` (295,841
  features across all 31 authorities including 2,226 Donegal rows, 31 overview,
  31 authority summary rows, 180 locality summary rows across 173 localities;
  published 18:51:23Z, `removed_old_rows: 0`). Failures fixed forward along the
  way: shell parameter expansion PR #144, authority-name resolution PR #146,
  geometry validation/discard fix PR #147, zero-area snapped polygon fallback
  PR #150, overview RPC batch budget PR #151 and precomputed overview
  area/roundtrip repair PR #154.
- Read-only post-publication baseline `51993237951` verified the two active
  generations, 0 empty geometries, 0 invalid in a bounded 3,691-row validity
  sample, all 31 RZLT authorities (Donegal 2,226), 30 GZT authorities, least
  privilege grants (service-role only; no anon/authenticated sequence usage) and
  `migrationCount=428` max version `20261226181000`.

## 7. Outstanding limitations

- First production publication is complete and verified; incremental refresh
  uses the same manual protected workflow and skips unchanged generations.
- GZT is a harmonised, non-statutory generalisation; statutory council
  development-plan maps remain authoritative and local zonal detail is a mapped
  summary, not a parcel determination.
- RZLT mapped area does not determine tax liability; annual maps can change.
- GZT (Donegal absent) covers 30 of 31 authorities; RZLT 2026 covers all 31
  authorities including Donegal. Council statutory maps remain authoritative.
- The release-candidate PMTiles archive path (branch `feat/zoning-pmtiles-archive-20261227`, instead of the original section 4 note that a future archive was not adopted) is documented in `docs/ZONING_ARCHIVE.md`. It reuses the shared `openlist-property-boundaries` bucket/binding under `zoning/`, keeps the database-backed map API and existing tables as a temporary automatic fallback, and does not drop `planning_zoning_*` tables; a separate retirement plan is documented there.
- Locality summaries use a bounded 2.5 km local area and only eligible
  localities with published summaries have indexable local pages; arbitrary
  coordinates/filter combinations are deliberately not indexable.
- Generalised classification from text/code may place ambiguous designations in
  "Other"; zoomed selection exposes the original zone description and plan
  name where available.
