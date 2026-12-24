# Site Intelligence remediation — review findings, fixes and validation (24 December 2026)

Status: **release remediation implemented and validated; production publication,
Site Intelligence activation and pending migration application remain stopped**
pending separate owner approval. Existing 6,241 production enrichment records
are preserved; worker Neon geo staging is not recreated.

## 1. Bounded production publication

**Finding:** publication lacked explicit pilot/national modes, enforceable
cohort/limit bounds, incomplete-dataset overwrite protection, environment
verification and dataset-version-aware checkpoints.

**Remediation implemented:**
- `normalizePublicationPlan` (`src/geo/publication-guard.mjs`) requires explicit
  `publication_mode` (`pilot` or `national`) on `--publish`:
  - `pilot` requires an explicit positive integer `pilot_limit` **<= 500**,
    fails closed when absent/invalid/exceeded, and supports selectable cohorts
    `recent` (registration_date/id keyset), `authority` (authority code) or
    `applications` (explicit UUID list; ids count <= limit, duplicate-safe,
    URL-safe chunked reads).
  - `national` is a separate full-national cohort mode (not pilot); publication
    workflow ingest always stages `all` enabled datasets.
  - Preview remains default and never gets service-role or worker database
    secrets.
- Publication workflow (`national-geo-ephemeral-backfill.yml`) exposes
  `publication_mode`, required `pilot_limit`, `cohort`, `authority_code`,
  `application_ids`, main-ref guard and protected environment
  `planning-geo-enrichment-production`.
- Actual environment protection settings verified via GitHub API on
  24 December 2026: required reviewer `danjspg`, custom branch policy `main`
  only, `can_admins_bypass` noted as a GitHub admin property. Evidence:
  `docs/evidence/2026-12-24-site-intelligence/environment-protection-verification.json`.
- Incomplete runs fail closed before publication: every configured enabled
  dataset must have an active snapshot with complete accounting
  (`accepted + rejected + duplicates == source_feature_count`); canonical
  boundary source read path must be available for publication.
- Richer existing enrichment is preserved per application (`publication-merge.mjs`):
  new unavailable/absent dataset results cannot replace existing available
  results from an earlier publication, and preserved results are counted in
  summaries.
- Publication checkpoints are dataset-manifest-aware: cursor includes
  `manifest_hash`, full dataset manifest, plan signature (mode/cohort/limit/
  ids), keyset cursor (including registration date for recent cohort);
  mismatched/complete checkpoints fail closed and require explicit restart.
- Row `dataset_versions` records compact `{manifest_hash, datasets: [[id,
  snapshot_id/source_fingerprint...]]}` provenance.
- Tests: `tests/site-intelligence-remediation.test.mjs` covers pilot/national
  guard failures, limit caps, cohort validation, incompleteness, merge
  preservation and checkpoint mismatch/restart. `tests/geo-publish-guard.test.mjs`
  covers workflow preview/publication protections.

## 2. Live same-site planning history

**Finding:** site history relied on fixture files for normal execution; live
canonical neighbourhood integration, pagination, dense-area/cross-authority
handling, reviewed-link lookup and incomplete-coverage reporting were missing.

**Remediation implemented:**
- `canonical-boundaries.mjs` now provides the live production path:
  - bounded target RPC `openlist_planning_site_boundaries_source_for_applications`
    (chunked <=500 ids per call) for authoritative `geom_source`;
  - `loadCanonicalNeighbourhoodBoundaries` calls the real
    `openlist_planning_site_boundaries_source_neighbourhood` RPC with bounded
    envelope chunks (default 100, max 500 envelopes), keyset pagination via
    `p_after_application_id` (default 2000 page cap, max 5 pages/chunk), no
    authority filter so cross-authority overlaps are included, and explicit
    incomplete-target tracking when pagination truncates, RPC is unavailable,
    times out, or a chunk fails;
  - `loadDevelopmentLinks` reads reviewed `planning_development_links` only
    (service-role batched queries, bounded pages) and fails closed so missing
    link access is never mislabelled as candidate-only.
- `precompute.mjs` `resolveSiteHistoryForChunk` uses the RPC path normally
  (fixture files only when an explicit validation env file is set), runs
  overlap computation in ephemeral PostGIS, never creates/modifies links, and
  passes incomplete-target sets through to `site-history.mjs`.
- Incomplete/truncated coverage returns `unavailable` when no overlaps are
  safely known, or `intersects` with partial coverage caveats when overlaps
  exist; it never becomes `no_match`. Point-only/missing-boundary results remain
  explicitly unavailable.
- Pending SQL migration was reviewed and hardened: bounds (<=1000 app ids,
  1..500 envelopes, page limit 1..2000), explicit 8s `statement_timeout`,
  service-role-only execute grants/revokes, deterministic keyset pagination,
  preferred-source union, authoritative `geom_source` only. Validated on
  disposable PostGIS by
  `.github/workflows/planning-geo-boundary-source-sql.yml` (passing run
  `51678416962`) and static regression tests.
- Protected read-only validation workflow
  `national-geo-canonical-validation.yml` (environment
  `planning-geo-enrichment-production`, main-only, no writes) and
  `validate-canonical-production.mjs` exercise the actual RPCs for Myrtleville
  25/4466 and report `blocked_rpc_unavailable` until the pending migration is
  applied/authorised. No fixture is used in that workflow.
- Tests: canonical loader pagination/dedupe/incomplete/missing-RPC, reviewed
  link fail-closed, partial site-history distinction and SQL migration static
  guards.

## 3. Dataset coverage and quarantine investigation

**Finding:** enabled datasets without active snapshots could disappear;
quarantined/incomplete coverage was not explicitly exposed; documented source
counts/benchmark totals drifted.

**Remediation implemented:**
- `normalizeEnrichmentDatasetRows` (`enrichment-coverage.mjs`) includes all
  enabled datasets plus disabled P0/P1 notices. Enabled datasets with missing,
  inactive or unusable snapshots appear explicitly as `unavailable` with the
  reason; active results expose `coverage_status`, `rejected_count` as
  `quarantined_count`, caveats and snapshot accounting.
- Precompute results carry `coverage_status` and `quarantined_count`; UI parser,
  summary metadata and component render incomplete coverage/quarantine counts
  and missing-snapshot reasons (`tests/planning-geo-enrichment.test.ts`).
- Quarantine repair investigation: the 50k-vertex guard is now a configurable
  ephemeral GUC (`geo.max_vertices`, default 50,000 for Neon; ephemeral workflow
  sets 500,000). This retains full authoritative unsimplified geometry rather
  than simplifying, and per-record rollback isolation remains. The end-to-end
  benchmark staging run (below) measures the resulting accepted/quarantined
  counts for NPWS, GZT, SMR zones and radon; any remaining quarantines are
  reported rather than hidden.
- Count reconciliation: source inventory totals **734,016** features
  (296,293 + 86,686 + 433 + 202 + 171 + 1,180 + 48,327 + 151,308 + 81,409 +
  68,007). The previous benchmark-total typo (`652,816`) was corrected to
  `734,016`; projected raw/gzip/brotli totals recomputed to **2,095.2 MB /
  591.2 MB / 581.5 MB**. Earlier staging acceptance table mixed guard
  generations (e.g., SAC 425 vs 415); the remediated evidence records one
  consistent run generation. Full reconciliation: see benchmark/staging
  evidence JSON (pending completion of benchmark run `51678028513`).

## 4. Refresh reliability

**Finding:** observed fingerprints overwrote published state; failed/partial
refreshes could look unchanged; publication checkpoints were not version-aware;
new/amended applications lacked independent refresh.

**Remediation implemented:**
- `source-state.mjs` tracks `observed` and `published` fingerprints separately.
  `source-check.mjs` records observed only; unchanged requires published to
  equal current fingerprint; changed/pending publication remain outstanding
  until confirmed. `mark-published-source.mjs` runs after successful
  publication verification and updates only published state from active local
  snapshots; failures/cancellations leave published stale/outstanding.
- Publication checkpoint metadata/signature/restart rules (section 1).
- New incremental refresh workflow `national-geo-incremental.yml` +
  `incremental.mjs` for newly added or amended applications (cursor on
  `updated_at,id` with worker_jobs checkpoint) even when external datasets are
  unchanged:
  - queries official sources with bounded on-demand envelopes around each
    target's canonical boundary (or recorded point), into throwaway PostGIS;
  - blocks dense-area result-limit truncation and source query/metadata
    failures closed; publishes only after all datasets succeed for the batch;
  - explicit bounded publication limit required (max 500), prot protected
    environment/main-only; preview default; never modifies planning links.
- Measured preview run `51678028476` (pre-compaction baseline): 25 targets in
  **154.5 s**, mean payload 10,555 bytes. Final preview run `51681312099`:
  **25 unique** new/amended applications across 3 batches in **126.5 s**
  (~5.1 s/app), mean compact payload **9,285 bytes** (max 10,280), total
  232,133 bytes; canonical RPC unavailable so method is explicitly point-only,
  15 datasets results per application. Evidence:
  `docs/evidence/2026-12-24-site-intelligence/incremental-preview-51681312099.json`.
  Fixes found during validation: preview cursor advances between batches
  (no repeated pages), split index-friendly keyset queries avoid a PostgREST
  OR statement timeout, and on-demand ArcGIS queries use full outFields to
  handle service-specific OID fields (OBJECTID vs OBJECTID_1) while published
  attributes remain compacted.
- Tests: observed vs published state, pending publication, checkpoint manifest
  mismatch/restart, incremental limit/checkpoint guards, cursor advance/page
  combination, and incremental preview workflow smoke evidence.

## 5. Production efficiency and measured storage

**Finding:** only ingestion was benchmarked; end-to-end precompute throughput,
national runtime, Supabase storage/index overhead, read/write volume and
overlay storage impact needed measured evidence.

**Remediation:** added `benchmark-precompute.mjs` and
`national-geo-precompute-benchmark.yml` using throwaway PostGIS staged with all
enabled datasets and measured boundary-method screening on sampled real
production coordinates with synthetic 30 m site-boundary buffers, plus actual
PostgreSQL relation/index/JSONB storage measurements with and without compact
overlay geometry.

**Result:** _pending completion of workflow run 51678028513; full JSON will be
saved at `docs/evidence/2026-12-24-site-intelligence/precompute-benchmark.json`._

## 6. Validation and assurance performed

- Worker offline suite: **272/272 pass** (syntax 161 files).
- OpenList offline suite: **1,626 pass / 2 skipped / 0 fail** (with new SQL and
  real-computed-payload UI tests); typecheck and eslint clean; production-shaped
  build with zero Supabase reads; browser checks pass Chromium desktop/mobile
  (1440/390) and WebKit (320) with updated screenshots.
- Disposable SQL validation of pending RPCs: pass (`51678416962`): permissions,
  bounds, pagination, cross-authority overlap, preferred source union.
- Real official-source validation evidence retained from `51670333666`
  (Myrtleville + 3 urban + 3 rural; all 70 queries successful) and boundary-path
  run `51671855727` (6/6 checks).
- Environment protection verified via API (evidence JSON above).
- No production publication, no Site Intelligence activation/hold removal, no
  production migration application, no Neon geometry, no paid infrastructure.

## 7. Remaining blockers and controlled activation sequence (owner approval)

**Remaining blockers (honest):**
1. Pending canonical boundary source read RPC has **not been applied** to
   production (explicit stop condition); protected actual-production
   Myrtleville canonical boundary validation remains blocked until separate
   approval/application.
2. Production canonical boundary coverage/backfill must be confirmed before
   publication uses boundary method; publication fails closed when the RPC is
   unavailable.
3. End-to-end benchmark and optimised incremental preview results must be
   reviewed (remediation run pending in this workstream).

**Controlled activation sequence:**
1. Review/merge remediation PRs; confirm release hold remains in OpenList.
2. Owner approves applying pending migration
   `20261224230000_planning_site_boundary_source_geo_read` through established
   controlled process; record exact production receipt/fingerprint and audit.
3. Run protected read-only `national-geo-canonical-validation.yml` on exact
   main SHA; require status `validated` for Myrtleville 25/4466.
4. Run bounded ephemeral publication pilot on main (`publication_mode=pilot`,
   explicit `pilot_limit <=500`, chosen cohort e.g. `applications` or
   `authority`) behind protected environment; verify counts, preserve richer
   rows, payload/storage audit, and source published markers.
5. Run separate OpenList preview validation and reviewed hold-removal PR;
   deploy via Cloudflare-native exact-SHA release; enable flag progressively
   with monitoring/rollback.
6. Enable incremental refresh schedule for new/amended applications and weekly
   lightweight source fingerprint checks only after pilot review.
