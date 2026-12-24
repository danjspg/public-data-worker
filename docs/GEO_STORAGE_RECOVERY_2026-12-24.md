# National geographic staging storage recovery (P0)

Date: 24 December 2026 (UTC)  
Repository: `danjspg/public-data-worker`  
Worker project: `public-records-worker` (Neon, verified 1024 MiB project limit)

## Outcome

- Geographic ingestion/enrichment against the worker Neon database is stopped:
  the active precompute run was cancelled, and the refresh, manual ingest and
  precompute/publish workflows are disabled (`disabled_manually`) with code-level
  `NATIONAL_GEO_NEON_STAGING_ENABLED` guards. The refresh schedule was removed.
- The experimental `geo` staging schema and its data were dropped from the
  worker database after dependency preflight showed no external dependents.
  Eight `geo:*` checkpoint rows were removed from `worker_jobs`.
- Physical storage reclaimed by dropping relation files (not by row deletion
  alone): **1,044 MB -> 649 MB**, freeing **414,572,544 bytes (~395.4 MiB)**.
- Protected operational state was unchanged: 25 non-geo relations / 23 tables,
  identical protected digest
  `5a639c60d4e9c8c570366e4ea1d87ab5c4ff0c3c7c55d9e0c22096afaa01f801` before and
  after cleanup. No operational queue, planning, PPR or appeals table was
  dropped, rewritten or truncated. No `VACUUM FULL` was run on shared tables.
- All seven staged official datasets were independently re-probed from their
  official public endpoints on 24 December 2026 and matched the pre-cleanup
  manifest exactly (source count, source version and source fingerprint).
- No paid upgrade, production Supabase change, or planning-site-boundaries
  release change was made.

## 1. Incident and stop controls

The 1024 MiB worker project limit was hit by experimental geographic staging
(`geo.features` and related objects ~395 MB) alongside the ~640 MB operational
`public` schema. At preflight the database was 1,044 MB
(`1,095,221,248` bytes): `public` 640 MB (23 tables), `geo` 395 MB (6 tables),
plus a 112 kB temporary table.

Stop actions:

1. Cancelled active enrichment run `51657270122` (cancelled at 20:02:13 UTC).
   A later manual backfill attempt `51658193401` failed at 20:06:01 UTC after the
   schema cleanup guard/state changed; no geographic write run remains active.
2. Disabled workflows:
   - `[PUBLIC] National geographic ingestion (manual)` (id `467114978`)
   - `[PUBLIC] National geo enrichment precompute and publish` (id `467256032`)
   - `[PUBLIC] National geographic refresh` (id `467114979`), including removing
     its weekly `schedule` trigger from the workflow file
3. Added `vars.NATIONAL_GEO_NEON_STAGING_ENABLED == 'true'` job guards to the
   refresh, ingest and precompute workflows. The variable is unset/false, so
   even a manually re-enabled workflow cannot write to Neon until the revised
   ephemeral architecture is approved.
4. Guarded legacy maintenance write commands (`cleanup`, `migrate`,
   `reset-geo`) against the unset staging variable. The isolated
   `reclaim` command requires the exact confirmation token
   `RECLAIM_GEO_STAGING_V1`.

The maintenance workflow remains available for read-only `status`, `preflight`,
`manifest`, `storage-report` and the confirmation-gated `reclaim` operation.

## 2. Provenance and reproducibility

The pre-cleanup manifest was captured from `geo.datasets`, `geo.snapshots`,
`geo.runs`, `geo.quarantine`, `geo.enrichment_results` and `worker_jobs` before
cleanup (`evidence/2026-12-24-geo-storage-recovery/manifest-before-cleanup.json`,
workflow run `51659019170`). It records dataset registry metadata, active
snapshot IDs, source versions, source fingerprints, content hashes, accepted /
rejected / repaired / duplicate counts, run history and quarantine counts.
The precompute checkpoint cursor was redacted from the public evidence copy;
no planning application IDs, proposal text or credentials are stored in this
evidence directory.

The official-source probe on 24 December 2026
(`official-source-probe-20261224.json`, `0` failures) matched every active
snapshot:

| Dataset | Official source | Source version | Source count | Accepted / rejected / repaired | Source fingerprint | Snapshot | Content hash |
|---|---|---|---:|---|---|---|---|
| `npws_sac` | `https://services-eu1.arcgis.com/Jhij7i46ouO8Cc0N/arcgis/rest/services/NPWSDesignatedAreas/FeatureServer/3` | Special Area of Conservation @ 2026-07-30T09:47:30.661Z | 433 | 425 / 8 / 3 | `f7b641a0ebd1fbe8ac5b0dd8662aa4f573c0b6ac286b04a82c36b8a089ef538b` | `847603d2-88f2-4c70-b3ed-878bb16da7e6` | `330273872c5588da0d02e325736afea5` |
| `npws_spa` | `https://services-eu1.arcgis.com/Jhij7i46ouO8Cc0N/arcgis/rest/services/NPWSDesignatedAreas/FeatureServer/0` | Special Protection Areas @ 2026-04-01T08:31:02.502Z | 202 | 202 / 0 / 1 | `48640c7e22da5c14c97e710946f1e35939239ca92cf80267e6aa5a55b3ea62bc` | `24f45992-893c-475b-a5ba-7c8b61577146` | `ff508ff5bb6f347873587b487a19a876` |
| `npws_nha` | `https://services-eu1.arcgis.com/Jhij7i46ouO8Cc0N/arcgis/rest/services/NPWSDesignatedAreas/FeatureServer/2` | Natural Heritage Areas @ 2026-04-01T08:31:02.365Z | 171 | 171 / 0 / 1 | `d8406045b635646299c430c68166af002b22a365c01b21a52f1b74c7062a188f` | `3eaa24ff-3f75-4cda-9a82-85dbb28bf17d` | `6bc019e62546edfb4ae84571a7511fa7` |
| `npws_pnha` | `https://services-eu1.arcgis.com/Jhij7i46ouO8Cc0N/arcgis/rest/services/NPWSDesignatedAreas/FeatureServer/1` | Proposed Natural Heritage Areas @ 2026-04-01T08:31:02.637Z | 1,180 | 1,177 / 3 / 0 | `b18b1a26201723ebd9bfdcc5244f542641e68658d107381672d5efba62327984` | `90d5660e-a95e-489d-b8be-db5ff5f09285` | `13d837c541a7a2df991544e18bb6deb5` |
| `niah_buildings` | `https://services-eu1.arcgis.com/HyjXgkV6KGMSF3jt/arcgis/rest/services/NIAHBuildingsOpenData/FeatureServer/0` | NIAHBuildings @ 2025-04-03T15:41:03.591Z | 48,327 | 48,327 / 0 / 0 | `d89a2f0bd0b5e6d6fbffdfd9f28f0b13cba0cb66f49e0e66a3753f3c46eabf06` | `65218cd8-2faf-4a22-9141-b8b02ac0d472` | `236c6aa48be6d9b8807a9b93958bb438` |
| `smr_sites` | `https://services-eu1.arcgis.com/HyjXgkV6KGMSF3jt/arcgis/rest/services/SMROpenData/FeatureServer/0` | SMROpenData @ 2026-06-04T14:54:42.333Z | 151,308 | 140,429 / 10,879 / 0 | `55d817f8f86187bfee56d15de02a55bcaa6f2d3cb74d1ec7c5317aaef3356865` | `6322e19e-ad64-4c1e-bcdb-73c57b3c64ed` | `1a11634d192cc03cf5b6258161ebc596` |
| `epa_radon_risk` | `https://services-eu1.arcgis.com/dr0tIZCDTYbgdc0u/arcgis/rest/services/Radon_Risk_Map_of_Ireland2/FeatureServer/0` | Radon Risk Map of Ireland @ 2023-11-03T16:10:41.084Z | 68,007 | 68,004 / 3 / 398 | `c45a592d91d5d4e5c289ae088f1123c7c9a90bc9450d09775cc5be431f7245c1` | `18ba6579-6023-40bc-87bb-3213bcebb1b5` | `770207cfcbe5ea601ec1098eb9324cae` |

All enabled sources are official public ArcGIS services with approved CC BY 4.0
licences and attribution in `src/geo/config.mjs`. Ingestion, validation,
normalisation, hashing and enrichment code/schema are preserved in git
(`src/geo/`, `sql/geo/001_geo_schema.sql`). The heavy layers deliberately not
staged before cleanup (`rzlt_final_map`, `gzt_current_zoning`, `smr_zones`) and
blocked/deferred layers remain documented in the config; no heavy geometry was
copied to production Supabase. The staged data can therefore be rebuilt from
these official endpoints on ephemeral PostGIS infrastructure; only the
manifest/provenance is retained in this repository.

## 3. Dependency preflight and cleanup

Evidence:

- `evidence/2026-12-24-geo-storage-recovery/preflight-before-cleanup.json`
  (run `51659205400`): no external objects depended on the `geo` schema.
  External PostGIS dependents were limited to extension composite type relations
  `public.geometry_dump` and `public.valid_detail`, plus the transient
  `pg_temp_12.geo_target_batch`. Operational protected state: 25 relations, 23
  tables, 663,535,616 bytes.
- `evidence/2026-12-24-geo-storage-recovery/reclaim-cleanup.json`
  (run `51659250256`): manual `reclaim` executed with confirmation token
  `RECLAIM_GEO_STAGING_V1` after preflight allowed the drop.

Actions performed in one transaction:

1. `drop schema if exists geo cascade` (6 tables, 10 indexes, 2 sequences,
   1 view, functions and 10,893 quarantine rows, 258,735 staged features, run
   history and zero `geo.enrichment_results` rows).
2. Retained the PostGIS extension because the transient temp relation
   `pg_temp_12.geo_target_batch` still references geometry (the dependency check
   also currently flags extension-owned composite type relations
   `public.geometry_dump` and `public.valid_detail`; those should be excluded in
   a follow-up check). It contains no operational data (7.1 MB
   `spatial_ref_sys` plus extension objects) and can be dropped later after the
   temporary session clears and the dependency check is tightened. Heavy
   geographic processing must not run in Neon.
3. Deleted 8 `geo:ingest:%` / `geo:precompute:%` checkpoint rows from
   `worker_jobs` (61 operational rows remain). `VACUUM (ANALYZE) worker_jobs`
   only; no full rewrite of shared tables.

Result: database **1,044 MB -> 649 MB**, `geo` schema absent, PostGIS retained,
operational protected digest identical (only +8,192 bytes catalog/autovacuum
variance in protected total bytes; table membership and digest unchanged).
Production `planning_application_geo_enrichment` was not modified. Note that
concurrent pilot/backfill runs before the stop controls (`51656819805` pilot 250
rows; cancelled `51657270122` ~5,000 upserts; failed `51658193401` ~1,000
upserts) recorded up to ~6,000 published/upserted planning-application rows in
production; exact production row count and any rollback are a separate owner
decision and out of scope of this worker-database recovery.

## 4. Operational health verification

After cleanup the scheduled operational worker runs on the same commit
completed successfully, including:

- `[PUBLIC] Process recent Planning discovery` (`51659424898`, success)
- `[PUBLIC] Process queued ePlan lifecycle work` (`51659420703`, success)
- `[PUBLIC] Process active Planning exact source checks` (`51659416261`, success)
- `[PUBLIC] Process active Agile Planning source checks` (`51659412402`, success)
- `[PUBLIC] Planning site boundary ingestion` (`51659364558`, success)

The worker database is at 649 MB, close to the 650 MiB target and with ~375 MiB
headroom below the 1024 MiB limit. No paid upgrade was requested or applied.

## 5. Ongoing storage growth investigation and retention recommendations (separate; not applied)

Post-cleanup relation sizes from `reclaim-cleanup.json` (estimated rows are
planner statistics, not exact counts):

| Relation | Size | Approx. rows / notes |
|---|---:|---|
| `public.work_items` | 386 MB | ~118.6k live rows, ~28.7k dead tuples at snapshot; compaction updates and prune deletes create bloat |
| `public.planning_professional_canonical_evidence` | 101 MB | planning-professional derived evidence; mostly static/idempotent data |
| `public.planning_professional_evidence` | 58 MB | raw/structured professional evidence |
| `public.source_sync_state` | 30 MB | per-source sync state history |
| `public.source_state` | 26 MB | source health/circuit/backoff state |
| `public.ppr_applied_hashes` | 14 MB | PPR idempotency/dedup hashes |
| `public.change_events` | 10 MB | staged downstream events |
| `public.spatial_ref_sys` + PostGIS | ~7.1 MB | extension data, not business data |
| `public.worker_jobs` | 72 kB | 61 durable cursor/checkpoint rows |

The operational schema is the dominant growth footprint (~640 MB), not the
remaining geo bits. The existing `prune-worker-history.mjs` compacts applied
`work_items` payloads after 6 hours and deletes recurring job tombstones after
1–3 days, bounded at 100,000 rows per run. Because deletes/updates create dead
tuples and autovacuum/background cleanup does not necessarily return space
quickly under the 1024 MiB project cap, repeated UPDATE-based cleanup while near
the limit increased the database during this incident (1,015 MB -> 1,044 MB).

Recommended safe retention policies (deferred for separate approval):

1. **Monitoring and headroom first:** run the read-only `storage-report`
   periodically (or use the existing worker storage admission reserve) and alert
   at 75% (~768 MiB) and 85% (~870 MiB). Keep at least 128 MiB free for
   maintenance and operational bursts. Do not run UPDATE/cleanup sweeps near the
   cap; reclaim with schema/table drops or maintenance windows.
2. **`work_items` (386 MB):** keep the current compaction/tombstone cadence, but
   measure exact live/dead sizes and schedule a bounded off-peak `VACUUM
   (ANALYZE)` after bulk deletes; if growth continues, lower `WORKER_DELETE_...`
   retention only for recurring no-op job types after confirming checkpoint
   replay safety, and cap raw result payloads earlier than 6 hours where
   downstream already has the compact lifecycle observation. Avoid raising the
   daily 100k prune cap without first proving vacuum capacity.
3. **Planning professional evidence (159 MB combined):** move aged raw/structured
   evidence snapshots to approved object-storage/archive retention and keep only
   the compact canonical/evidence index needed by live reports; define a
   versioned retention window with the publisher and retain audit manifests.
   Do not delete without publisher/consumer coordination.
4. **`source_sync_state` / `source_state` (56 MB combined):** cap per-source
   history and retain only current cursors/health plus recent failure windows;
   compact/aggregate old payloads and prune obsolete keys on a weekly schedule.
5. **`ppr_applied_hashes` (14 MB) and `change_events` (10 MB):** retain hashes for
   the replay window required by the idempotent publication contract; archive or
   prune only beyond a verified audit horizon. Prune delivered/applied events
   after alert acknowledgement retention and verify no pending consumer.
6. **Geographic data:** keep zero heavy geometries in Neon. Run ingestion,
   validation and enrichment on ephemeral PostGIS on public GitHub Actions
   runners; publish only compact approved results. Drop the remaining PostGIS
   extension after the stale temp session clears and the dependency check
   excludes extension-owned composite types (if not required by an approved
   operational feature); never recreate `geo` staging in the shared worker DB
   without an explicit capacity/isolation design.
7. **Reclaim mechanics:** for any future large cleanup, prefer `DROP`/`TRUNCATE`
   (physical file unlink) or a maintenance-window table rewrite with headroom;
   row `DELETE`/`UPDATE` followed by `VACUUM ANALYZE` does not shrink relation
   files and can make the 1024 MiB limit worse.

## Evidence index

- `evidence/2026-12-24-geo-storage-recovery/manifest-before-cleanup.json`
- `evidence/2026-12-24-geo-storage-recovery/preflight-before-cleanup.json`
- `evidence/2026-12-24-geo-storage-recovery/reclaim-cleanup.json`
- `evidence/2026-12-24-geo-storage-recovery/official-source-probe-20261224.json`
