# Runbook - kill switch, pause/resume and control

## Emergency kill switch

Use when agent execution or autonomous remediation must stop immediately.

1. Set repository variable `AGENT_KILL_SWITCH=true` on `danjspg/public-data-worker` (Settings -> Secrets and variables -> Actions -> Variables), or dispatch `.github/workflows/agent-control.yml` with `action=kill` and a reason.
2. Confirm via dispatch `action=status` or `node agents/control.mjs --action status` that `killSwitch.enabled` is true.
3. Existing OpenList production monitoring, Cloudflare scheduler, Supabase cron, data pipelines, alerts delivery and GitHub workflows are **not** disabled by this switch. The kill switch disables agent model calls, monitoring runs, PR review and autonomous remediation only.
4. Restore with `AGENT_KILL_SWITCH` unset/false and dispatch `action=restore` (or `node agents/control.mjs --action restore`). Confirm the next scheduled cycle records fresh heartbeats.

## Pause/resume non-essential agent work

- Coordinator automatically records `bulk_processing=paused` while any open P0/P1 incident exists; performance, quality and product model reviews defer.
- Manual `action=pause` / `--action pause` pauses non-essential agent reviews. `action=resume` returns to normal. Never resume during an open verified-unresolved P0/P1.
- OpenList database pressure guards independently protect production background work.

## Control store unavailable

If the Worker database is unavailable:
- Agents fail closed for model/remediation (no credential or store means no autonomous action).
- Existing production monitoring/processing remains unaffected.
- Use the repository variable kill switch (works without DB) and verify the database via the existing maintenance health workflow.
