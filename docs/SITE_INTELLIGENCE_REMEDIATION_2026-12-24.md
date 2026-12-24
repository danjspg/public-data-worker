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
**Measured staging result (`national-geo-precompute-benchmark.yml` run
`51678028513`, public runner, throwaway PostGIS 16-3.4,
`geo.max_vertices=500000`, preview/read-only):**
`docs/evidence/2026-12-24-site-intelligence/staging-remediation-51678028513.json`.
All enabled datasets staged from official sources with no simplification:

| Dataset | Source | Accepted | Rejected | Repaired | Duplicates | Logical storage | Runtime |
|---|---:|---:|---:|---:|---:|---:|---:|
| rzlt_final_map | 296,293 | 295,841 | 0 | 89 | 452 | 200.2 MB | 5.5 m |
| gzt_current_zoning | 86,686 | 86,686 | 0 | 305 | 0 | 147.5 MB | 6.0 m |
| npws_sac | 433 | **433** | **0** | 3 | 0 | 61.9 MB | 4.4 m |
| npws_spa | 202 | **202** | **0** | 1 | 0 | 19.2 MB | 1.2 m |
| npws_nha | 171 | 171 | 0 | 1 | 0 | 2.4 MB | 0.1 m |
| npws_pnha | 1,180 | **1,180** | **0** | 0 | 0 | 28.1 MB | 1.6 m |
| niah_buildings | 48,327 | 48,327 | 0 | 0 | 0 | 18.5 MB | 0.3 m |
| smr_sites | 151,308 | 140,429 | 10,879 | 0 | 0 | 47.5 MB | 0.9 m |
| smr_zones | 81,409 | 81,156 | 1 | 456 | 252 | 129.0 MB | 5.3 m |
| epa_radon_risk | 68,007 | **68,007** | **0** | 401 | 0 | 110.4 MB | 15.7 m |
| **Total** | **734,016** | **722,432** | **10,880** | **1,256** | **704** | **764.9 MB** | **40.9 m sequential** |

Reconciliation: `722,432 accepted + 10,880 rejected + 704 duplicates =
734,016` source features. The configurable ephemeral vertex guard
(`geo.max_vertices=500000`) repaired the earlier 50k-guard quarantines without
simplifying authoritative geometry: NPWS SAC 415→433 accepted (18→0 rejected),
SPA 199→202 (3→0), pNHA 1,177→1,180 (3→0), GZT 86,684→86,686 (2→0), radon
67,997→68,007 (10→0). Remaining quarantines are the genuine SMR unlocated
placeholder records (10,879, ITM 0,0/null island) and one SMR zone projected
coordinate out of range; these are surfaced as coverage gaps/quarantine counts,
not hidden. Source inventory totals **734,016** features (296,293 + 86,686 +
433 + 202 + 171 + 1,180 + 48,327 + 151,308 + 81,409 + 68,007). The previous
benchmark-total typo (`652,816`) was corrected to `734,016`; projected
raw/gzip/brotli download totals are **2,095.2 MB / 591.2 MB / 581.5 MB**.
Earlier split-run staging evidence (`staging-results-2026-12-24.json`) is
retained as the 50k-guard baseline and superseded for acceptance counts by the
consistent run above.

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

**Measured end-to-end result:** workflow run `51678028513` completed
successfully on a public GitHub-hosted `ubuntu-latest` runner with throwaway
PostGIS and no production/Neon geometry writes. Full JSON:
`docs/evidence/2026-12-24-site-intelligence/precompute-benchmark-51678028513.json`
(sample 250 real production application coordinates, synthetic 30 m site
boundaries, all 10 enabled datasets staged, batches of 50).

- **Precompute throughput:** 250 boundary-method rows computed in **138.6 s**
  (**1.8 rows/s**, **0.554 s/row** local PostGIS compute; total benchmark step
  including storage measurements 143.7 s). Note this measures local PostGIS
  compute with datasets already staged; bounded on-demand incremental refresh
  additionally performs per-application official-source queries and measured
  **5.1 s/application** end to end (25 unique apps in 126.5 s, run `51681312099`).
- **National runtime projection:** for 518,252 target rows, single-runner
  compute is **4,788 minutes ≈ 79.8 runner-hours**; e.g. 10 disjoint bounded
  parallel ephemeral runner jobs ≈ **8.0 h compute wall time each** (plus
  ~41 min dataset staging per job). Staging all 10 datasets sequentially took
  **40.9 min** in this run. No paid runner was used.
- **Payload:** average **10,536 bytes** (p50 9,962; p95 14,415; max 17,670);
  total 2,634,027 bytes for 250 rows. 894 overlay geometries across 250 rows;
  overlay payload delta **+1,175 bytes/row (+12.55%)**; average without
  overlays 9,361 bytes. The benchmark ran from the pre-compaction commit;
  current incremental compact payload measured 9,285 bytes average (point-only
  preview), so measured benchmark storage is a conservative upper bound.
- **PostgreSQL storage/index measurements (250 rows):** full table total
  **1,499,136 bytes** (~6.0 KB/row) = main heap 24,576 + index 32,768 + TOAST/
  other 1,441,792; without overlay total **1,269,760 bytes** (~5.1 KB/row).
  Compact overlay geometry increases measured storage by **+18.06%** (+229,376
  bytes for 250 rows), with TOAST compression; storage amplification vs raw
  payload is **0.57x**.
- **National projected Supabase footprint (518,252 rows):** raw payload
  **5.46 GB** (before compression); measured table+index+TOAST storage
  **3.11 GB** total = main table 0.051 GB + indexes 0.068 GB + TOAST/other
  2.989 GB; without overlays **2.63 GB**; overlay storage cost **+0.476 GB
  (+18.06%)**; full-national publication write volume **~3.11 GB**; conservative
  full-refresh read estimate **~10.92 GB** (payload + existing rows for merge;
  actual merge reads scale with existing row coverage); storage amplification
  **0.57x** vs raw payload. The existing production table contains 6,241 rows;
  these projections are bounded national-backfill estimates, not a paid-plan
  purchase. Ongoing incremental refresh for 25 new/amended applications writes
  ~0.23 MB payload (table+index/TOAST roughly ~0.28 MB) and reads ~0.23 MB from
  official queries, negligible compared with a full backfill; weekly unchanged
  source fingerprint checks complete in ~1.8 s with zero geometry downloads.
  **Cost conclusion:** the projected 3.11 GB national enrichment footprint is
  ~0.7 GB after removing overlays and fits within a typical 8 GB Supabase
  project database only if ~4.9 GB is free; owner must confirm current plan
  headroom before activation. No paid infrastructure or Neon upgrade is
  introduced; if the existing plan quota is exceeded, storage overage would be
  sized from the measured 3.11 GB rather than a guess. R2 snapshot persistence
  remains deferred (~0.59 GB gzip, ~$0.01/month storage estimate, new
  credentials required).
- **Applicability:** synthetic 30 m buffers exercise the boundary SQL path;
  actual canonical boundary sizes and real intersection/overlay mix vary.
  Production publication must still run as a bounded pilot and monitor actual
  row sizes/quota before any national publication.

## 6. Validation and assurance performed

- Worker offline suite: **274/274 pass** (syntax 161 files); worker PR
  **#107** merged to main (`e2ae4d2`) after `offline-tests` passed.
- OpenList offline suite: **1,626 pass / 2 skipped / 0 fail** (with new SQL and
  real-computed-payload UI tests); typecheck and eslint clean; production-shaped
  build with zero Supabase reads; browser checks pass Chromium desktop/mobile
  (1440/390) and WebKit (320) with updated screenshots; PR #673 checks passing
  except external blocked Vercel account.
- Disposable SQL validation of pending RPCs: pass (`51678416962`,
  `51679020562`/`51679545239`): permissions, bounds, pagination,
  cross-authority overlap, preferred source union.
- Real official-source validation evidence retained from `51670333666`
  (Myrtleville + 3 urban + 3 rural; all 70 queries successful) and boundary-path
  run `51671855727` (6/6 checks).
- Incremental preview run `51681312099` succeeded with **25 unique**
  applications processed across 3 batches (no checkpoint writes in preview).
- End-to-end precompute/storage benchmark run `51678028513` succeeded with all
  10 datasets staged and 250 boundary rows measured; staging run with
  `geo.max_vertices=500000` accepted 722,432 / rejected 10,880 / duplicates 704
  of 734,016 source features.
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
3. Benchmark and incremental preview evidence is now recorded
   (`precompute-benchmark-51678028513.json`,
   `incremental-preview-51681312099.json`); owner still must confirm current
   Supabase plan database headroom (~3.11 GB projected full-national storage,
   ~2.63 GB without overlays) before publication, and benchmark payload is a
   conservative pre-compaction measurement.

**Controlled activation sequence:**
1. Review/merge remediation PRs (worker PR #107 merged; follow-up evidence PR
   carries benchmark/staging docs) and confirm release hold remains in OpenList
   PR #673.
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
