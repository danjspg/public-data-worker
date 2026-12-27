# Runbook - failed workflow investigation

1. Trigger: `workflow_run` completed with conclusion `failure` (agent workflows excluded to avoid recursion) and the scheduled safety net every 30 minutes at `17,47` (last 60 minutes lookback).
2. Deduplicate by workflow run id (`agent_workflow_run` work_key = run id). Repeat events do not create duplicate work or retries.
3. Collect only run metadata and failed job/step names via GitHub API. Do not download raw logs into prompts or public outputs.
4. Record investigation: incident linked to `data-workflow-operations`, evidence includes workflow path/name, run id, occurrence count in 24h, failed step names.
5. Classify recurring failures: same workflow 3+ times in 24h raises severity to P1 and sets a permanent-fix requirement.
6. Bounded idempotent recovery: only allowlisted workflows in `agents/policies.json` (`worker-maintenance.yml`, `national-geo-production-status.yml`) may be rerun, max 2 attempts per incident, after checking kill switch. Requesting rerun records `agent_remediation`; coordinator verifies the rerun result from GitHub API before closing as autonomous.
7. Failed rerun is not retried blindly. It returns to investigating, and P1/limit-reached incidents require owner attention.
8. Respect upstream source limitations: Agile HTTP 403, council source HTTP 403/429 and `source_blocked:*` pending rows are classified as external/upstream limitations, not OpenList outages, and are excluded from actionable backlog ageing.
