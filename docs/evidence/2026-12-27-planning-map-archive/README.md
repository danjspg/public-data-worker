# Planning map PMTiles archive — implementation evidence (27 December 2026)

Status: **offline implementation evidence; no production build, R2 upload, migration or deployment was performed by this change.** The isolated PoC measurements and browser screenshots are recorded in the companion OpenList repository at `docs/evidence/planning-map-hybrid-2026-12-27/` (137/137 correctness checks, Chromium/WebKit desktop+mobile screenshots, production baseline and cost model).

## Implemented in this repository

| Area | Evidence |
|---|---|
| Read-only source RPC export/state client | `tests/planning-archive.test.mjs` — verifies POST-only RPC calls, pagination cursor, allowed-authority export filtering and source/authority counts. |
| Static schema | `src/planning-archive/schema.mjs` — compact `i,h,m,n,a,s` MVT properties; tests cover required keys, hash format, area/boundary count validation and deterministic row fingerprint. |
| Licensing gate | `src/planning-archive/config.mjs` — default archives licensed NPAD only and excludes CORKCITY; APAS requires both `PLANNING_ARCHIVE_APAS_PERMITTED=true` and a documented permission evidence reference. Tests cover default, missing-evidence and permitted policies. |
| Build/reconciliation | `src/planning-archive/build.mjs` — deterministic cursor-order NDJSON export, count reconciliation against authoritative state, NDJSON path escaping, PMTiles header/tile validation and base/overlay manifest generation. Offline tests cover deterministic fingerprints across page sizes and count-mismatch fail-closed behaviour. |
| Overlay refresh | `src/planning-archive/refresh.mjs` + `source.mjs` — tests verify no-published-manifest -> base, allowed-authority changed state -> overlay, Cork-only changes remain up-to-date under default policy, and APAS-permitted changes trigger overlay after documented permission. |
| Publish/retention | `src/planning-archive/prepare-publish.mjs` — tests verify current + previous base/overlay retention, cleanup confined to `planning-boundaries/generations/`, and rejection of keys outside the dedicated prefix. |
| Workflow guard | `.github/workflows/planning-map-archive.yml` — 15-minute state check, boundary-ingestion `workflow_run` integration, main-only publish, `PLANNING_MAP_ARCHIVE_PUBLISH_ENABLED`, protected `planning-map-archive-production` environment, shared bucket/prefix and artifact checksum verification. Tests assert workflow protections. |
| Monitoring/scorecard | `agents/lib/metrics.mjs` + `agents/scorecard-metrics.json` + `tests/agent-operations.test.mjs` — `planning_map_archive` metric green/amber/red criteria for manifest+base tile, metadata latency/parity, refresh workflow, fallback/parity telemetry, APAS gate and shared-bucket storage model. |

## Offline validation commands

```bash
node scripts/check-syntax.mjs
node --test tests/planning-archive.test.mjs tests/agent-operations.test.mjs
```

All planning archive tests and scorecard metric tests passed on 27 December 2026. SQL validation for the paired OpenList RPCs runs in the OpenList disposable PostGIS workflow (`tests/sql-fixtures/planning-map-hybrid-test.sql`). Actual data volume/count reconciliation, PMTiles national build size and production latency/cost must be measured after the first approved shadow build; earlier PoC projections are labelled estimates until then.
