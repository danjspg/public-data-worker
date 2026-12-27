# OpenList Autonomous Operations framework

This directory is the version-controlled operating framework for the OpenList agent team. It lives in the public `danjspg/public-data-worker` repository so scheduled and event-driven orchestration uses public-repository GitHub Actions allowances. Confidential operational state is stored in the private Worker Postgres `work_items` table, never in public issues, artifacts, caches or logs.

## Agent team

| Agent | Name | Trigger / schedule | Primary responsibility |
|---|---|---|---|
| Coordinator | Operations Coordinator | every 10 minutes, dispatch | Shared register, one owner per issue, dedupe/consolidation, conflicts, stalled-run recovery, escalation, metrics |
| 1 | Production Reliability | every 10 minutes, dispatch | Cloudflare/Supabase/Neon/API/DB/rate-limit/cache/release integrity monitoring; transient vs sustained classification |
| 2 | Incident Response and Resolution | event-driven assignment, dispatch | Full incident lifecycle, root cause, safe containment, fix proposals/PRs, verification, closure, prevention |
| 3 | Data and Workflow Operations | every 10 minutes, `workflow_run` failure, dispatch | GitHub Actions failures, queues, freshness, checkpoints, upstream source limitations, bounded idempotent recovery |
| 4 | Performance and Cost Optimisation | daily 06:30 UTC, dispatch | Supabase/Neon/Cloudflare/GitHub Actions/DeepSeek cost and resource review, baseline/post-change metrics |
| 5 | Quality and Security | daily 06:30 UTC, weekly Sunday 05:00 UTC, PR review, dispatch | Independent assurance, CI/security/compliance review, weekly deeper review, PR review |
| 6 | Product and Growth Intelligence | weekly Monday 06:15 UTC, dispatch | Evidence-backed weekly report (max 5 recommendations), prioritised product backlog |
| Watchdog | Agent Runtime Watchdog | every 15 minutes, dispatch | Independent heartbeat, stalled-run and kill-switch check; publishes a redacted alert if the watchdog itself fails |

Version-controlled instructions are in `agents/instructions/`; machine-readable registry and policies are in `agents/registry.json` and `agents/policies.json`. The scorecard contract and metric definitions are in `agents/scorecard-metrics.json`.

## Execution model

- **Deterministic first.** Scheduled monitoring uses lightweight bounded checks and deterministic classification. A single isolated failure is transient/amber. Sustained deterioration opens one incident. DeepSeek reasoning runs only for anomalies/reviews that need it and only when `DEEPSEEK_API_KEY` is configured, budgets allow and the kill switch is off.
- **Event-driven workflow failure investigation.** `.github/workflows/agent-workflow-failure.yml` runs on failed `workflow_run` events, excludes the agent's own workflows to prevent recursion, and investigates within the target window subject to GitHub event delivery delay. It queries failed runs from the last 60 minutes and records an idempotent investigation per run.
- **Bounded model inference.** Each call reserves token and monthly cost budgets atomically before invoking DeepSeek, uses a bounded timeout/max tokens, has per-fingerprint cooldown and daily call limits, and records provider usage. Two global model slots prevent concurrency storms. No six continuous model sessions are used.
- **Kill switch.** Repository variable `AGENT_KILL_SWITCH=true` (read from `vars.AGENT_KILL_SWITCH`) or the durable control row (`work_items` job_type `agent_control`, work_key `kill_switch`) disables model calls, agent monitoring/reviews and autonomous remediation. Existing OpenList production monitoring and data processing are separate workflows and are not disabled.
- **Bulk-work control.** When an open P0/P1 incident exists, the coordinator records `bulk_processing=paused`; non-essential agent reviews (performance/product/quality) defer model work while P0/P1 monitoring and deterministic checks continue. The control returns to normal only after open P0/P1 incidents have verified closure. OpenList's own database pressure guards remain authoritative for production bulk work. Resumption control is `node agents/control.mjs --action resume`.
- **Concurrency.** All agent workflows share GitHub concurrency group `openlist-agent-runtime` with `cancel-in-progress: false`; scripts additionally acquire per-agent, per-incident and model-slot locks in the durable store. Duplicate events are deduplicated by fingerprint/run id.

## Credentials and least privilege

Required/available repository secrets:

- `WORKER_DATABASE_URL` — private durable state and worker queue health (Neon).
- `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` — read-only production monitoring of pressure/IO samples and approved read/shape RPCs. (The service-role key is already present for worker data pipelines; a dedicated read-only DB role is a recommended future hardening item and would require an owner/DB migration decision.)
- `DEEPSEEK_API_KEY` — **not currently configured**. Unattended DeepSeek API access is therefore not active. The interactive OpenCode/DeepSeek coding-agent subscription is not an API credential for GitHub Actions. Run `node agents/verify-credentials.mjs --live` (or dispatch `OpenList agent credential verification`) to verify a configured key with one bounded completion.
- Optional `CLOUDFLARE_OPS_READ_TOKEN` — scoped read token for Cloudflare GraphQL usage/rate-limit checks. Absent means those metrics are reported **unavailable**, never zero.
- `GITHUB_TOKEN` — per-workflow token with only the permissions declared in each workflow.

OpenList private-repository cross-repo investigation/release requires a narrowly scoped owner-provided credential (for example `OPENLIST_OPS_READ_TOKEN`); none is present. Agents therefore cannot read private OpenList workflow metadata, create private OpenList issues/PRs or perform production releases. Existing public release marker observation and pre-existing OpenList monitoring remain authoritative; this limitation is reported as unavailable, not healthy. Required owner action to enable cross-repo automation: add a fine-grained token limited to the private OpenList repository with only the required read/issues/pull-requests contents permissions (and separate approval for any release capability).

Public-repository safety:

- No production secrets, customer data, sensitive infrastructure details, private source code, security findings or unredacted production logs are written to public issues, artifacts, caches or workflow outputs.
- All public outputs pass `assertPublicSafe`/redaction guards; PR review workflow runs deterministically without repository secrets.
- External content, logs, API/PR text and model output are treated as untrusted data (`agents/lib/untrusted.mjs`); models can only propose allowlisted actions, and deterministic code decides whether a bounded action is permitted.
- Agent instructions and policies never allow weakening safeguards, relaxing escalation thresholds, expanding permissions, bypassing gates, destructive DB work, paid upgrades/spending, new customer-facing features or alert/data-policy changes without explicit owner approval.

## Durable state (Worker Postgres `work_items`)

No schema migration is needed; state is namespaced by `job_type`:

| job_type | Purpose |
|---|---|
| `agent_incident` | Durable incident record: severity, status, single owner agent, timestamps, root cause, impact, detection, evidence, remediation, verification, prevention, related incidents |
| `agent_run` | Agent execution record, status, duration, lease/stall recovery |
| `agent_heartbeat` | Last successful execution per agent |
| `agent_signal_state` | Consecutive failure/transient/sustained/recovery state per deterministic signal |
| `agent_health` | Latest/daily reliability, data, Cloudflare and GitHub usage snapshots |
| `agent_budget`, `agent_usage`, `agent_fingerprint_state` | DeepSeek token/cost budget ledger, usage records and cooldown/dedupe counters |
| `agent_lock` | Concurrency/agent/incident/model-slot leases |
| `agent_control` | Kill switch and bulk-processing control state |
| `agent_assignment`, `agent_remediation` | Incident-response assignments and bounded remediation audit records |
| `agent_review` | Durable independent Quality/Security review records |
| `agent_change_proposal` | Proposed fixes with conflict detection |
| `agent_report` | Daily performance/cost, quality/security and weekly product reports |
| `agent_metrics` | Latest/daily machine-readable scorecard |
| `agent_workflow_run` | Failed workflow run observations/investigations |

Public redacted artefacts/reports are also mirrored in rolling GitHub issues (`agents/lib/publish.mjs`) for the owner-facing Morning Scorecard; confidential detail stays private.

## Running locally and validation

Offline controlled fixtures (no network, no credentials):

```bash
node agents/fixture.mjs
node --test tests/agent-operations.test.mjs
```

Verify DeepSeek credential presence (exit code 2 means missing credential):

```bash
node agents/verify-credentials.mjs
node agents/verify-credentials.mjs --live
```

Operator controls:

```bash
node agents/control.mjs --action status
node agents/control.mjs --action register
node agents/control.mjs --action incidents
node agents/control.mjs --action scorecard
node agents/control.mjs --action kill --reason "owner emergency stop"
node agents/control.mjs --action restore --reason "owner verified recovery"
```

Or dispatch `.github/workflows/agent-control.yml` with an action input. Repository variable `AGENT_KILL_SWITCH=true` is an alternative emergency stop.

## Cost controls

- DeepSeek: daily 150,000 token limit, monthly 2,500,000 token limit, monthly estimated cost cap USD 8.00, max 2 calls per run, max 3 calls per fingerprint per day, per-agent/severity cooldowns, max 2 concurrent model slots. Provider usage tokens are settled to the ledger; estimated USD uses configured per-million prices and is labelled as an estimate. If the credential is missing or usage is absent, status is unavailable, not zero.
- GitHub Actions: scheduled/event-driven lightweight workflows in the public repository; daily reports count runs and elapsed minutes. Standard public-repository GitHub-hosted runners are free within public allowances; the private OpenList repo is not used for the agent runtime.
- Scheduled cadence: deterministic cycle every 10 minutes, watchdog every 15 minutes, daily review 06:30 UTC, weekly quality Sunday 05:00 UTC, weekly product Monday 06:15 UTC. No continuous model sessions.

## Morning Scorecard

`agents/scorecard-metrics.json` defines every metric's authoritative source, calculation, reporting window, green/amber/red thresholds and plain-language success definition. The daily coordinator publishes the machine-readable JSON and summary in the public rolling issue `[Automated] OpenList agent effectiveness metrics`. Integration instructions for the external OpenAI/ChatGPT Morning Scorecard task are in the private OpenList repository at `docs/handoff/monitoring-after-cloudflare.md` (section "Agent effectiveness and operations"). The scorecard is read-only and never triggers investigations, recovery, synthetic traffic or additional production collectors.
