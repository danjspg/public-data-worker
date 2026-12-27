# Worker Neon capacity remediation — 27 December 2026

Project **public-records-worker** (`still-queen-17032705`), Neon Free plan (`free_v3`), period 2026-12-01 → 2027-01-01. One project, one branch (`main` / `br-frosty-unit-a57733t0`), one database (`worker`), one role, one endpoint (fixed 0.25 CU); no snapshots or experimental branches.

## Before

- **Compute: 324,957 CU-seconds = 90.27 CU-hours / 100 CU-hours = 90.27% (RED).** Active time 1,292,868 s (~359 h, ~56% duty). Only 9.73 CU-hours remained before reset.
- **Storage root logical: 705,822,720 bytes (705.82 MB / 673.1 MiB) = 65.74% of 1,024 MiB (GREEN).** SQL database size was 682,377,216 bytes.
- **PITR history:** 27,161,712 bytes.
- **Public network transfer: 2,483,645,324 bytes / 5,000,000,000 bytes = 49.67% (GREEN).**
- Largest relations: `work_items` 404,373,504 bytes (heap 255.7 MB + TOAST 46.1 MB + indexes 101.0 MB; heavily bloated), `planning_professional_canonical_evidence` 106.2 MB, `planning_professional_evidence` 61.1 MB, `source_sync_state` 32.4 MB, `source_state` 27.4 MB, `ppr_applied_hashes` 14.8 MB, `change_events` 10.9 MB.
- Growth contributors: 10-minute agent operations cycle + 15-minute watchdog kept compute awake through the 5-minute idle timeout; completed `planning-historical-discovery` (31 jobs every 2 h) and `historical-appeals` schedules still ran; `current-appeals` rewrote all ~27,548 ACP rows each run; `agent_run` accrued 8.49 MB result text in ~7.5 h with no retention; compaction updated rows without reclaiming relation bloat.

## Fixes

- `src/current-appeals-batch.mjs` + `src/current-appeals.mjs`: only changed signatures or metadata lookup/reference changes are written; unchanged applied ACP rows are skipped.
- `src/prune-worker-history.mjs`: ACP compaction preserves reference/lookup fields; `agent_run` compacted after 24 h keeping execution summary/error/status; 90-day `agent_run` and `agent_metrics daily:*` retention added. No incident/review/engineering/heartbeat/control/budget state is deleted.
- Schedules: agent cycle/watchdog moved to `17,47 * * * *` (30 min aligned with hourly worker cluster); completed historical discovery and appeals schedules removed (manual dispatch retained); registry/runbooks updated.
- Added `src/worker-capacity-audit.mjs` + `worker-capacity-audit.yml` (read-only; optional dedicated Neon API `NEON_API_KEY` in protected environment `neon-capacity-production`, allowlisted to this workflow; absent => unavailable); `src/worker-capacity-repair.mjs` + `worker-capacity-repair.yml` (manual exact-confirmation + main-only; bounded compaction then `VACUUM (FULL, ANALYZE) work_items`; no row/schema deletion).
- Added mandatory credential-security policy in `agents/policies.json` `security.credentialHandling`, all agent instructions, README, model prompt, isolated env stripping and `tests/agent-credential-policy.test.mjs`. Personal browser profiles, cookies, saved passwords, OS credential stores and authenticated Google/OAuth sessions are permanently prohibited; missing credentials must report unavailable and request owner provisioning.

## After

- Repair run `52152646460`: 26,938 applied payloads compacted; 67 recurring tombstones removed; coalesced `VACUUM (FULL, ANALYZE) work_items` reclaimed **294,674,432 bytes (281.0 MiB)**.
- SQL database size: **682,377,216 → 387,702,784 bytes (650.8 → 369.7 MiB)**; `work_items` **404,373,504 → 109,395,968 bytes** (heap 83.4 MB, TOAST 10.4 MB, indexes 15.4 MB). Row count 96,201 → 96,202 (one concurrent ACP insert; no row deletion).
- Storage now 36.1% of 1,024 MiB by SQL database size (estimated Neon root logical ~411 MB ≈ 38–39%); authoritative Neon API reading requires owner-provisioned `NEON_API_KEY`.
- Network transfer was 2.48 GB / 5 GB (49.67%) before remediation. The full pre-change `pg_dump` traversed the public network (47 MB compressed dump, wire bytes roughly logical data size), so the network meter is expected to rise by roughly 0.5–0.7 GB to about 60–63%, still below the 70% green threshold; verify with `NEON_API_KEY`.
- Post-audit run `52152749759`: 14 connections total / 1 active, 0 idle-in-transaction, 0 longest active seconds, no compaction candidates; Neon API section correctly reports `neon_api_key_not_configured` (no browser/session fallback).
- Private logical backup before changes: OpenList artifact `worker-pre-capacity-20261227` (run `52152322169`; 47 MB; SHA-256 `2463d9776694ff1ca46f71b375822478b7dac43133e49c74efa165d7fd2ed0c9`; 30-day retention).
- Compute usage is cumulative for the period and cannot fall retroactively; 30-minute cadence is projected to hold post-reset steady-state to ~38–55 CU-hours/month (below the 60% target) and to avoid hitting 100 CU-hours before 1 Jan reset. Actual post-reset measurement awaits the dedicated Neon API credential.

Ambiguous data was not deleted: undelivered `change_events` (18,428), historical `source_state`/`source_sync_state`, planning professional evidence, `ppr_applied_hashes`, pending BCMS/historical planning work items remain for owner-approved retention decisions.

See OpenList `docs/releases/2026-12-27-neon-capacity-remediation.md`, `docs/handoff/neon-capacity-management-proposal-2026-12-27.md` and `docs/agent-credential-security-policy.md`.
