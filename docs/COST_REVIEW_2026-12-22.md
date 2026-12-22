# GitHub Actions scheduler cost and efficiency review — 22 December 2026

Scope: `danjspg/public-data-worker` (public repository; standard GitHub-hosted runner minutes are free/unmetered, but queueing and source work still affect database and upstream load).

## Findings

- 30-day runs (22 Nov–22 Dec): 5,220 total — 2,744 schedule, 2,384 workflow_dispatch, 39 push, 53 pull_request.
- Last 7 days: 1,595 runs, including 1,040 schedule and 485 workflow_dispatch.
- The highest-volume workflows are hourly production data workers: active Planning exact (1,028 runs/30d), recent Planning discovery (1,008), ePlan lifecycle (918), and Agile Planning (546).
- **Duplicate scheduling:** OpenList's `ops-scheduler` route already dispatches `active-planning-agile.yml`, `active-planning-exact.yml`, `eplan-lifecycle.yml` and `active-planning-recent.yml` every hour at `12 * * * *`. The worker workflows also carried native GitHub schedules (`15 * * * *`, `35 * * * *`, `25 6 * * *`), producing duplicate runs every hour (e.g. 154 scheduled + 154 dispatched exact runs in 7 days). In particular, ePlan lifecycle's long jobs were serialized behind a 75-minute concurrency group, creating queue pressure.
- PR validation workflows were path-filtered but nine lacked PR concurrency cancellation, so superseded commits could continue consuming runners.

## Changes

- Removed the duplicate native `schedule` triggers from `active-planning-exact.yml`, `active-planning-recent.yml`, `eplan-lifecycle.yml` and `active-planning-agile.yml`. Cloudflare's `ops-scheduler` (OpenList) is the single clock owner; `workflow_dispatch` remains for scheduler/manual calls and push checks remain for code changes. Expected effect: roughly 450 fewer runs/week, lower ePlan lifecycle queueing and less concurrent source/database pressure. No monitoring or freshness cadence was reduced.
- Added pull-request-only concurrency cancellation to nine validation workflows: `appeal-enrichment-validation.yml`, `bcms-recent-tests.yml`, `council-dublincity-pilot.yml`, `council-fingal-pilot.yml`, `council-southdublin-pilot.yml`, `council-weekly-dlr.yml`, `fingal-legacy-verify.yml`, `verify-active-eplan-worker.yml`, `verify-discovery-retention.yml`.
- Added Markdown/docs `paths-ignore` to `offline-quality-gate.yml` for both PRs and pushes to main.

## Monitoring thresholds

- Watch duplicate schedule + workflow_dispatch runs per workflow: alert if a workflow receives more than one non-push run in the same UTC hour.
- Queue health: ePlan lifecycle pending/oldest work item should trend down; alert if queue age exceeds the existing pipeline freshness threshold (20h) or if scheduled runs remain queued for more than 30 minutes.
- Keep full offline quality gate on non-documentation changes; no production release process is owned by this repository.
