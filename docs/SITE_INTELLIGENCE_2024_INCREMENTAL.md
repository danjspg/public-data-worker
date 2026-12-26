# Site Intelligence 2024+ incremental enrichment and historical backfill

Status: **implemented, validated and completed (26 December 2026).**
Final production coverage is **114,245 / 114,245 eligible 2024+
applications** (2024 37,868; 2025 39,568; 2026 36,809) with **0 outstanding
eligible** and **0 provenance mismatches**; 401,444 pre-2024 applications and
their 5,565 existing rows remain preserved and excluded. The daily incremental
pipeline is enabled at `47 8 * * *` UTC and continues into 2027+ without annual
code changes. All heavy processing remains on standard free GitHub-hosted
runners in throwaway PostGIS service containers; worker Neon holds only
lightweight `worker_jobs` checkpoints; production Supabase receives only
compact validated enrichment JSON.

## P0 read-only production assessment

Read-only production status (`danjspg/openlist` run `51926965360`, manual
`site-intelligence-production-status.yml`, `BEGIN READ ONLY` with bounded
statement timeout; aggregate artifact stored at
`docs/evidence/2026-12-26-site-intelligence-2024/coverage-status-51926965360.json`):

| Registration year | Applications | With coordinates | Matched boundary | Eligible | Excluded no geometry | Existing enriched | Outstanding eligible |
|---|---:|---:|---:|---:|---:|---:|---:|
| 2024 | 38,080 | 3,290 | 37,863 | 37,868 | 212 | 120 | 37,748 |
| 2025 | 39,847 | 3,533 | 39,447 | 39,568 | 279 | 131 | 39,437 |
| 2026 | 38,881 | 4,516 | 34,860 | 36,677 | 2,204 | 36,677 | 0 |
| **Total** | **116,808** | **11,339** | **112,170** | **114,113** | **2,695** | **36,928** | **77,185** |

- 42,493 total enrichment rows are preserved; 5,565 pre-2024 legacy rows are
  untouched and never targeted. 207 existing point-only rows (102 in 2024, 105
  in 2025) now have canonical boundaries available and are re-enriched with
  boundary geometry while preserving richer data.
- Database: 8,800,971,923 bytes (8,393 MB display), WAL 1,073,742,197 bytes
  (1,024 MB), PostgreSQL 17.6, 16/60 connections, 0 lock waiters, 0 active
  query wait. Enrichment table 321,609,728 bytes (heap 70,991,872, indexes
  2,318,336, TOAST/other 248,299,520; 7,569 bytes/row measured across 42,493
  rows).
- Projected additional storage: 77,185 × 7,569 = 584,177,320 bytes (~557 MiB);
  with 25% allowance for overlays/write churn/temp/index/TOAST:
  **730,221,650 bytes (~696 MiB / 730 MB)**. Existing 12 GB Supabase plan disk
  (~9.4 GiB used including WAL/system) remains under the 85% pause threshold
  (~10.08 GiB projected ≈ 84%); no paid upgrade required. The owner's
  previously approved 16 GB expansion remains an emergency fallback, not used.
- Processing estimate: measured ephemeral benchmark 1.8 rows/s (0.554 s/row)
  plus ~40.9 min full dataset staging per fresh runner. 2025 ≈ 6.1 h compute
  single-runner (~6.8 h with staging); 2024 ≈ 5.8 h (~6.5 h). With bounded
  disjoint shards each shard adds ~41 min staging, projected ~1.1–2.2 h wall
  per shard at controlled concurrency. Incremental on-demand measured ~5.1 s
  per new/amended application end-to-end.
- Cost: public-repository standard `ubuntu-latest` runners are free; no paid
  runners/artifacts/storage/AI/API; Neon checkpoint rows negligible in existing
  `worker_jobs`; Supabase fits existing plan. **Confirmed additional monthly
  cost: €0.**

## Final completed rollout (26 December 2026)

Final read-only production status run `danjspg/openlist` **`51992036041`**
(evidence archived in OpenList `docs/evidence/site-intelligence-2024/coverage-status-51992036041.json`):

| Registration year | Applications | Matched canonical boundary | Eligible | Excluded no geometry | Enriched | Boundary method | Point method | Outstanding eligible |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 2024 | 38,080 | 37,863 | 37,868 | 212 | 37,868 | 37,863 | 5 | 0 |
| 2025 | 39,847 | 39,541 | 39,568 | 279 | 39,568 | 39,541 | 27 | 0 |
| 2026 | 38,881 | 35,532 | 36,809 | 2,072 | 36,809 | 35,532 | 1,277 | 0 |
| **2024–2026** | **116,808** | **112,936** | **114,245** | **2,563** | **114,245** | **112,936** | **1,309** | **0** |

- 2025 protected pilot run **`51932659824`**: 500 fetched, 495 valid/published
  (476 boundary / 19 point), 5 invalid coordinates skipped, 1 richer row
  preserved, average payload 11,169 B, verification OK.
- 2025: 16 disjoint year-scoped shards all succeeded; shard 3 retried from
  `51940067328` (`arcgis_http_304`) to successful `51946378564`. 2024: all 16
  disjoint shards succeeded. Full shard run mapping is recorded in OpenList
  `docs/evidence/site-intelligence-2024/backfill-shards-2025-2024.json`.
- 2026 gap recovery: bounded incremental run `51974994552` followed by run
  **`51984050186`** on worker main `034ae54` (after PR #153 restricted gap
  sweeps to true missing rows/boundary upgrades), which filled the remaining 82
  missing rows (all boundary, average 10,991 B, max 15,434 B) in 56.4 minutes
  without recomputing existing rows.
- Final provenance integrity: 0 `boundary_without_active_boundary`, 0
  `boundary_without_boundary_screening_items`, 0 `stored_payload_method_mismatch`
  across 2024–2026; 0 point rows with boundary available; 5,565 pre-2024 rows
  preserved untouched.
- Final storage: production database 9,928,297,619 bytes (9,468 MB, ~9.25 GiB);
  enrichment table 878,469,120 bytes (838 MB) for 119,810 rows (7,332 bytes/row
  all-in); WAL 1,073,742,197 bytes. No paid capacity upgrade or 16 GB expansion
  was activated; headroom remains ~2.5 GB on the existing 12 GB plan.
- Final daily-health run `51992654536` showed the Site Intelligence section clean
  (latest incremental success, 0 provenance mismatches, checkpoints completed);
  overall report warnings were pre-existing unrelated Agile/ePlan/popular-page
  source-block items.
- OpenList activation PR #726 merged as `b86457bc` and shipped in exact
  production main `bdc4c5dc` (deployment `727bd995-4561-4e9d-b329-a4982f304d38`
  at 100%); release record:
  `danjspg/openlist docs/releases/2026-12-26-site-intelligence-2024-coverage.md`.

## P1 permanent incremental pipeline

`.github/workflows/national-geo-incremental.yml`:

- **Schedule:** daily `47 8 * * *` UTC after morning planning ingestion and
  before the daily OpenList health monitor.
- **Scope:** `registration_date >= 2024-01-01` with no upper bound; naturally
  covers 2027, 2028 and later. New registrations, late arrivals, boundary-only
  applications and amendments are processed. Pre-2024 rows are excluded in the
  SQL query.
- **Bounded cost and concurrency:** preview default manually; scheduled
  publication capped at 250 applications/day (hard JS/workflow max 500),
  concurrency group `national-geo-incremental-publish`, main-only, repository
  variable `NATIONAL_GEO_INCREMENTAL_PUBLISH_ENABLED=true` gate, narrow
  unattended environment `planning-geo-incremental-production` (branch policy
  main only). Existing manual historical publication keeps the protected
  required-reviewer environment `planning-geo-enrichment-production`.
- **Idempotency / no redundant work:** skip-unchanged logic compares existing
  method/manifest/application update time; boundary-only re-enrichment happens
  only when a point row now has a canonical boundary or data is missing/updated;
  source metadata only is fetched when unchanged; on-demand official envelopes
  avoid full national downloads for incremental work.
- **Resumability and recovery:** durable `worker_jobs` checkpoints
  (`geo:precompute:incremental`, `...:reconcile-provenance`,
  `...:reconcile-point-rows`, `...:reconcile-gaps`)
  advance only after verified bounded publication; failures keep the last
  successful cursor and next scheduled run resumes automatically. Failed runs
  create/update `[Automated] National geo incremental enrichment failed` in the
  worker repository and success auto-closes it. Point-row reconciliation and
  recent coverage-gap sweep automatically recover gaps/failed batches.
- **Boundary provenance reconciliation:** the incremental publication run also
  reconciles rows whose stored boundary method lacks a verified active boundary
  and boundary-screening items, point rows that now have a canonical boundary,
  and boundary rows whose canonical boundary changed after enrichment. The
  site-history dataset no longer emits a boundary method when unavailable, and
  merge logic derives the screening basis from geometric result items rather
  than misclassifying point-only rows as boundary-based. Cork City slashed
  (`26/45088`) and legacy slashless (`2645088`) references both match APAS
  canonical keys through the shared worker/database matcher.
- **Data protections:** canonical `geom_source` geometry is used unsimplified
  for analysis (including multipart boundaries, access corridors and ancillary
  works); overlays only are simplified/clipped for display. Merge logic never
  downgrades boundary results to point-only/no_match/unavailable or overwrites
  richer published results. `planning_development_links` is never modified.
  OPW flood mapping remains excluded (licensing).

### Year publication guard and historical backfill

`src/geo/publication-guard.mjs` and `national-geo-ephemeral-backfill.yml`
authorise explicit years 2024+ (2024/2025 accepted; pre-2024 rejected;
`national` mode still rejected). Controlled sequence (protected environment,
explicit year, disjoint shards/resumable checkpoint):

All steps completed on 26 December 2026:

1. Verified separate 2026 production release health (exact marker
   `2293c26604326278008294286decf5f6af8040dd`, release run `51926555966`, key
   pages 200).
2. Completed representative 2025 protected pilot (run `51932659824`, 495
   published, verification OK).
3. Completed 2025 and 2024 in controlled disjoint year-scoped shards (16 each,
   including shard 3 retry `51946378564`); none processed pre-2024 records.
4. Reconciled outstanding 2026 gaps with bounded incremental run `51984050186`
   (82 missing rows filled; final outstanding 0) and verified provenance 0
   mismatches.
5. Enabled and verified daily scheduled incremental publication and health
   monitoring; first scheduled run after activation is 27 December 2026 08:47 UTC.

## P2 operational assurance

- OpenList daily `planning-pipeline-health` now embeds Site Intelligence
  per-registration-year coverage (2024+ auto-extends), uncovered backlog,
  workflow freshness/conclusion and checkpoint health using
  `lib/site-intelligence-health.mjs`.
- Read-only production status workflow reports per-year eligible coverage,
  boundary/point split, point-only rows with boundaries available, quarantine,
  storage and projection; evidence artifacts stay aggregate-only.
- Validation distinctions preserved: boundary intersections vs nearby features
  vs point-only vs incomplete/unavailable coverage; representative urban/rural
  and multipart cases covered by existing worker official-source validation
  (`51670333666`, `51671855727`, `51678028513`) and incremental preview runs
  `51926549359` (1 target, 9,300 B) and `51926711226` (2 eligible among 402
  reviewed 2025+ items, 9,293 B average; pre-2024 rows excluded and no
  writes).
- Tests: worker offline regression and syntax checks cover 2024+ incremental
  scope, skip-unchanged/boundary upgrades, gap-sweep-only-gaps (PR #153),
  richer-row merge protection, year guards and workflow controls. OpenList
  monitoring/guard tests passed (18/18 targeted Site Intelligence tests in the
  activation change); final production verification is recorded in OpenList
  `docs/evidence/site-intelligence-2024/live-verification-2026-12-26.json`.
  Workflows remain read-only preview by default and logs contain aggregate
  counts only.
