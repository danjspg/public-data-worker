# Site Intelligence 2024+ incremental enrichment and historical backfill

Status: **implemented and validated (26 December 2026).** 2026 production
coverage is complete (36,677/36,677 eligible); 2024 and 2025 are authorised for
bounded historical backfill; the daily incremental pipeline continues into
2027+ without annual code changes. Pre-2024 applications remain explicitly
excluded. All heavy processing remains on standard free GitHub-hosted runners
in throwaway PostGIS service containers; worker Neon holds only lightweight
`worker_jobs` checkpoints; production Supabase receives only compact validated
enrichment JSON.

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

1. Verify separate 2026 production release health (completed 26 Dec 2026:
   exact marker `2293c26604326278008294286decf5f6af8040dd`, release run
   `51926555966`, key pages 200).
2. Representative 2025 protected pilot (bounded ≤500); validate counts,
   boundary/point split, payload/storage and no richer-row downgrade.
3. Complete 2025 in controlled resumable shards, then 2024; exclude pre-2024.
4. Reconcile outstanding 2026 (none outstanding) and point-row boundaries.
5. Enable daily scheduled incremental publication and verify first runs.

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
- Tests: worker suite 283 pass; OpenList monitoring/guard tests updated;
  workflows remain read-only preview by default and logs contain aggregate
  counts only.
