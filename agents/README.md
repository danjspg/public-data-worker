# OpenList Autonomous Operations framework

This directory is the version-controlled operating framework for the OpenList agent team. It lives in the public `danjspg/public-data-worker` repository so scheduled and event-driven orchestration uses public-repository GitHub Actions allowances. Confidential operational state is stored in the private Worker Postgres `work_items` table, never in public issues, artifacts, caches or logs.

## Agent team

| Agent | Name | Trigger / schedule | Model cadence (deterministic monitoring is unchanged) | Primary responsibility |
|---|---|---|---|---|
| Coordinator | Operations Coordinator | every 30 minutes (`17,47`), dispatch | Lightweight deterministic checks; model only for qualifying new/changed incident conditions | Shared register, one owner per issue, dedupe/consolidation, conflicts, stalled-run recovery, escalation, metrics |
| 1 | Production Reliability | every 30 minutes (`17,47`), dispatch | Deterministic only (no direct model call) | Cloudflare/Supabase/Neon/API/DB/rate-limit/cache/release integrity monitoring; transient vs sustained classification |
| 2 | Incident Response and Resolution | event-driven assignment, dispatch | New or materially changed incident condition only; unchanged state reuses existing analysis | Full incident lifecycle, root cause, safe containment, fix proposals/PRs, verification, closure, prevention |
| 3 | Data and Workflow Operations | every 30 minutes (`17,47`), `workflow_run` failure, dispatch | Deterministic workflow/queue/freshness checks; model only via anomaly/qualifying incident state change | GitHub Actions failures, queues, freshness, checkpoints, upstream source limitations, bounded idempotent recovery |
| 4 | Performance and Cost Optimisation | daily 06:30 UTC, dispatch | Daily deterministic snapshot unchanged; model fortnightly when material state changed, or immediately on critical anomaly | Supabase/Neon/Cloudflare/GitHub Actions/DeepSeek cost and resource review, baseline/post-change metrics |
| 5 | Quality and Security | daily 06:30 UTC, weekly Sunday 05:00 UTC, PR review, dispatch | Daily deterministic checks + daily anomaly-only model; weekly deeper model review when state changed; PR model gated by deterministic blockers/fingerprint | Independent assurance, CI/security/compliance review, weekly deeper review, PR review |
| 6 | Product and Growth Intelligence | weekly Monday 06:15 UTC, dispatch | Weekly model only when evidence/backlog changed; unchanged evidence reuses prior findings zero-token | Evidence-backed weekly report (max 5 recommendations), prioritised product backlog |
| Watchdog | Agent Runtime Watchdog | every 30 minutes (`17,47`), dispatch | Deterministic only | Independent heartbeat, stalled-run and kill-switch check; publishes a redacted alert if the watchdog itself fails |

The operations cycle and watchdog are aligned with the hourly worker cluster to reduce Neon free-plan compute wakeups (5-minute idle timeout) and stay within the 100 CU-hour/month allowance. Target operating cadences are recorded in `agents/policies.json` `operatingModel.cadences`: deterministic ingestion/monitoring unchanged; P0/P1 detection continuous; UI/UX review weekly; SEO/growth analysis weekly; architecture/technical-debt fortnightly; strategic review monthly (consolidated into the first weekly product report, with no separate standing LLM invocation). Existing deterministic UI/SEO/data-quality workflows continue unchanged; no new standing LLM agent was added.

### Event-driven reasoning principle

24/7 autonomous operational capability, not 24/7 autonomous reasoning. A scheduled workflow never invokes an LLM simply because it started:

- **Deterministic eligibility first.** Business-hours, service-health, workflow, evidence and audit checks run deterministically; model invocation requires a qualifying state change, anomaly or scheduled review period with changed state. Transient/unchanged states produce a zero-token no-op and reuse prior findings/report checkpoints.
- **State-change suppression and dedupe.** Incident analysis stores a condition fingerprint (severity, evidence, remediation/verification state). An unchanged condition reuses the recorded analysis; new evidence or material state may invoke reasoning again. Scheduled review gates store per-agent period/fingerprint state in `agent_model_gate` (`agents/lib/operating-model.mjs`).
- **Compact task context and bounded execution.** Prompts are capped (`maxSystemPromptChars`/`maxPromptChars`), evidence bundles are reduced to task-specific fields, provider calls remain single bounded attempts, existing per-fingerprint cooldown/daily limits, concurrency slots and engineering scope/step/token/time bounds remain enforced.
- **Model tiering.** Routine JSON/review/planning work stays on the validated economy model (`opencode-go/deepseek-v4.1-flash`). Escalation is policy-gated: only a P0 incident investigation may use the reasoning model, limited to one escalation per UTC day; all other work falls back to economy.
- **Budget governance.** Indicative weekly allocation: **50%** owner-directed interactive engineering, **25%** autonomous engineering and incident remediation, **15%** scheduled analysis, **10%** emergency reserve. The provider exposes only shared rolling/weekly/monthly percentage meters (interactive split is not visible to CI); local API token caps are separate and never confused with interactive subscription allowance. A conservative configurable seven-day local-ledger proxy is derived from `monthlyTokenLimit / weeksPerMonth`; scheduled-analysis proxy exhaustion defers discretionary model work, while autonomous engineering is advisory/conservative to preserve P0/P1 remediation. Limitations are published in `budgetGovernance.limitations` and the scorecard.

Version-controlled instructions are in `agents/instructions/`; machine-readable registry and policies are in `agents/registry.json` and `agents/policies.json`. The scorecard contract and metric definitions are in `agents/scorecard-metrics.json`.

## Execution model

- **Deterministic first.** Scheduled monitoring uses lightweight bounded checks and deterministic classification. A single isolated failure is transient/amber. Sustained deterioration opens one incident. Model reasoning (OpenCode CLI with OpenCode Go/DeepSeek allowance by default; provider-independent) runs only for anomalies/reviews that need it and only when a credential is configured, allowance/budgets allow and the kill switch is off.
- **Event-driven workflow failure investigation.** `.github/workflows/agent-workflow-failure.yml` runs on failed `workflow_run` events, excludes the agent's own workflows to prevent recursion, and investigates within the target window subject to GitHub event delivery delay. It queries failed runs from the last 60 minutes and records an idempotent investigation per run.
- **Bounded model inference.** Each call reserves token and monthly cost budgets atomically before invoking DeepSeek, uses a bounded timeout/max tokens, has per-fingerprint cooldown and daily call limits, and records provider usage. Two global model slots prevent concurrency storms. No six continuous model sessions are used.
- **Kill switch.** Repository variable `AGENT_KILL_SWITCH=true` (read from `vars.AGENT_KILL_SWITCH`) or the durable control row (`work_items` job_type `agent_control`, work_key `kill_switch`) disables model calls, agent monitoring/reviews and autonomous remediation. Existing OpenList production monitoring and data processing are separate workflows and are not disabled.
- **Bulk-work control.** When an open P0/P1 incident exists, the coordinator records `bulk_processing=paused`; non-essential agent reviews (performance/product/quality) defer model work while P0/P1 monitoring and deterministic checks continue. The control returns to normal only after open P0/P1 incidents have verified closure. OpenList's own database pressure guards remain authoritative for production bulk work. Resumption control is `node agents/control.mjs --action resume`.
- **Concurrency.** All agent workflows share GitHub concurrency group `openlist-agent-runtime` with `cancel-in-progress: false`; scripts additionally acquire per-agent, per-incident and model-slot locks in the durable store. Duplicate events are deduplicated by fingerprint/run id.

## Credentials, inference provider and least privilege

Required/available repository secrets:

- `WORKER_DATABASE_URL` — private durable state and worker queue health (Neon).
- `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` — read-only production monitoring of pressure/IO samples and approved read/shape RPCs. (The service-role key is already present for worker data pipelines; a dedicated read-only DB role is a recommended future hardening item and would require an owner/DB migration decision.)
- `OPENCODE_API_KEY` — **preferred unattended inference credential**. Workflows install the pinned OpenCode CLI (`@opencode/cli@2.6.7`) and invoke it non-interactively with `opencode run --standalone --archived --format json --model opencode-go/deepseek-v4.1-flash --agent openlist-json`. The agent config denies all tools (`permissions: deny *`), runs in an isolated temp project/XDG directory, receives a scrubbed environment (no GitHub/database/Cloudflare secrets inherited), sends the task over stdin, and parses newline-delimited JSON events for text, token usage and provider-reported cost. This uses the existing OpenCode subscription / DeepSeek model allowance rather than a separate paid API.
  - Official CI guidance: `opencode run` supports non-interactive execution and `OPENCODE_API_KEY` authenticates OpenCode/OpenCode Go models in CI. OpenCode Go exposes `GET https://opencode.ai/inference/go/v1/usage` returning rolling (5h), weekly and monthly allowance meters.
  - Verify with `node agents/verify-credentials.mjs --live` or dispatch `OpenList agent credential verification` with `live=true` (one bounded completion; reports remaining allowance). A non-live check verifies credential presence and allowance only.
  - The current subscription credential is an OAuth access token used as `OPENCODE_API_KEY`; its expiry is recorded in the owner handover. Create a Console personal/service API key (`oc_sk_...`) before expiry for durable CI rotation. The framework never prints or commits the key.
- `DEEPSEEK_API_KEY` — optional direct DeepSeek API credential for the provider adapter only (`AGENT_LLM_PROVIDER=deepseek`). It is **not configured by default in workflows** because direct API usage is metered separately and must not automatically incur extra charges.
- Optional `CLOUDFLARE_OPS_READ_TOKEN` — scoped read token for Cloudflare GraphQL usage/rate-limit checks. Absent means those metrics are reported **unavailable**, never zero.
- `GITHUB_TOKEN` — per-workflow token with only the permissions declared in each workflow.

**Provider independence.** Agents call one generic inference interface (`agents/lib/llm.mjs`); no agent code is tied to a vendor. Select with `AGENT_LLM_PROVIDER`:

- `opencode` (default) — OpenCode CLI non-interactive; supports OpenCode Go models and future local/self-hosted models configured in OpenCode without redesign. Default model is `opencode-go/deepseek-v4.1-flash` (`OPENCODE_MODEL`/`AGENT_MODEL` can switch model; e.g. `opencode-go/deepseek-v4-pro`).
- `deepseek` — direct OpenAI-compatible DeepSeek API via `DEEPSEEK_API_KEY` (metered; explicit opt-in only).
- `openai-compatible` / `local` / `ollama` — explicit `AGENT_LLM_BASE_URL` + `AGENT_MODEL` (+ optional `AGENT_LLM_API_KEY`) for an OpenAI-compatible local/self-hosted endpoint. No redesign required to switch.

**Allowance-aware cost controls (no automatic paid overflow).** Before any model call the runtime polls OpenCode Go usage and applies `agents/policies.json` `inference.allowance`:

- Below 70% of any rolling/weekly/monthly allowance: normal bounded calls.
- At/above **70% soft limit**: discretionary agents (`performance-cost`, `quality-security`, `product-growth`) are deferred; incident response and anomaly investigation continue.
- At/above **90% hard limit**: only P0/P1 incident response may invoke reasoning.
- When any meter is `rate-limited`: all model calls are skipped (no paid overflow or automatic provider fallback).
- When the allowance endpoint is unavailable: only P0/P1 incident response is allowed; discretionary work is deferred.
- `allowOpenAiFallback`, `allowPaidOverflow` and `allowProviderFallback` are false. Missing/unavailable allowance data is reported as unavailable, never zero or healthy. Local daily/monthly token budgets and per-fingerprint cooldowns remain enforced independently. Usage, provider-reported cost, estimated-equivalent cost and remaining allowance/reset time are recorded in the ledger and Morning Scorecard.

Private OpenList read-only telemetry/release comparison uses the private repository's own workflow token in `.github/workflows/agent-operations-telemetry.yml` (aggregate snapshots written to private Worker Postgres). Cross-repository engineering dispatch uses owner-provisioned `OPENLIST_OPS_TOKEN` in `public-data-worker`, scoped only to coordinator orchestration steps and never passed to model/agent processes. The token initially returned HTTP 403 `Resource not accessible by personal access token`; after the owner corrected the token permissions (value unchanged, Actions read/write), the scheduled coordinator successfully dispatched the replay workflow_dispatch on 28 December 2026, and autonomous private PR creation, independent diff review, merge and verified closure all succeeded. Credentials must come only from approved repository/protected-environment secrets; never use personal browser profiles, cookie/session stores, saved passwords, OS credential stores or authenticated personal sessions (`security.credentialHandling`, `docs/agent-credential-security-policy.md`).

Public-repository safety:

- No production secrets, customer data, sensitive infrastructure details, private source code, security findings or unredacted production logs are written to public issues, artifacts, caches or workflow outputs.
- All public outputs pass `assertPublicSafe`/redaction guards; PR review workflow runs deterministically without repository secrets.
- External content, logs, API/PR text and model output are treated as untrusted data (`agents/lib/untrusted.mjs`); models can only propose allowlisted actions, and deterministic code decides whether a bounded action is permitted.
- Agent instructions and policies never allow weakening safeguards, relaxing escalation thresholds, expanding permissions, bypassing gates, destructive DB work, paid upgrades/spending, new customer-facing features or alert/data-policy changes without explicit owner approval.

### Credential and personal-session prohibition

`agents/policies.json` `security.credentialHandling` is mandatory for every agent:

- Use only explicitly provisioned repository or protected GitHub environment secrets for authorised workflows, or dedicated least-privilege service credentials owned by OpenList.
- **Never** access, copy, inspect, decrypt, reuse or drive personal browser profiles, browser cookie stores, session databases, saved-password databases, OS credential stores, local user browser data or authenticated personal Google/GitHub/OAuth sessions.
- Browser automation is only for explicitly authorised non-authenticated public testing; it must not touch personal profiles or sessions.
- If a required credential is missing, report the capability as unavailable with an explicit reason and request owner/operator provisioning. Never bypass missing credentials or substitute a personal session.
- A dedicated Neon API credential (if provisioned) is a project-scoped read-only secret named `NEON_API_KEY`, stored only in the protected `neon-capacity-production` GitHub environment and available only to the allowlisted `worker-capacity-audit.yml` workflow on `main`. It is never a browser login, cookie, saved password or personal Google session. Absent credential means Neon API capacity fields are reported unavailable, never inferred or obtained by bypass.
- Autonomous agents and the engineering runner must never receive a Neon API key or personal-session material in their model/LLM environment; capacity monitoring is deterministic only.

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

## Guarded autonomous engineering (Phase 2)

Routine diagnosis/review remains tool-denying JSON mode. For incidents requiring code changes, the Incident Response and Data & Workflow agents may enqueue a durable `agent_engineering_task`. The task is executed by `agents/engineering-runner.mjs` with strict separation:

- Coding agent: OpenCode CLI `--standalone --archived --format json` with custom `openlist-engineering` agent confined to an isolated ephemeral git worktree; permissions allow only `read`, `edit`, `glob`, `grep` inside task-allowed paths. Shell, network, web, subagents and external directories are denied. Environment is scrubbed of GitHub/database/Cloudflare/other secrets and only `OPENCODE_API_KEY` + safe runtime vars are passed.
- Harness (deterministic, outside the agent): stages/diffs changes, enforces scope/forbidden-path/line/file limits, audits workflow diffs (no permission/secret/trigger changes), runs fixed validation commands plus replay recovery verification in a scrubbed environment, commits and pushes via an askpass helper, opens a PR, runs an independent tool-denying quality-security code review of the actual diff, evaluates merge eligibility, and only merges eligible low-risk changes. P0/restricted paths require owner approval. Production release stays disabled/owner-controlled (`engineering.productionRelease.autonomousEnabled=false`) because the existing Cloudflare exact-SHA release token/gates are not exposed to agents.
- Private OpenList source is executed only in the private `danjspg/openlist` workflow `.github/workflows/agent-engineering.yml` on an ephemeral GitHub runner; public-data-worker contains the runner/orchestration code, not private source or private diffs. Private workflow failure telemetry/release verification/rate-limit/edge health flow back via `.github/workflows/agent-operations-telemetry.yml` into the private Worker Postgres register.
- Protected surfaces: `.github/workflows/` is read-only for the coding agent (read/glob/grep only) and forbidden by scope policy for autonomous edits; workflow PRs remain owner-managed. The private job `GITHUB_TOKEN` cannot push workflow changes.
- Trigger: the **coordinator is the sole trusted dispatcher**. Incident-response/data-workflow-operations/operator replay creation only enqueue durable tasks (replay incident tasks are excluded from model triage; closed-incident tasks are cancelled). On each cycle the coordinator checks kill switch, allowance, daily/monthly budget/cost, concurrency, cooldown and inflight grace, then calls the fixed allowlisted `POST /repos/danjspg/openlist/actions/workflows/agent-engineering.yml/dispatches` endpoint on `ref: main` with validated `inputs.task_id` using `OPENLIST_OPS_TOKEN` only in the coordinator step. No arbitrary repo/workflow/ref or `repository_dispatch`; token is scrubbed from the coding agent/model environment. A runner-side deferral updates the task for automatic retry. **Verified 28 December 2026:** after owner corrected token permissions, the scheduled coordinator dispatch succeeded automatically (`dispatch.actor=coordinator`, `method=workflow_dispatch`, `workflow=agent-engineering.yml`, `tokenEnv=OPENLIST_OPS_TOKEN`); prior failures remain recorded as historical `dispatch_authorization_failed` diagnostics. The coordinator also cancels stale closed-incident tasks and suppresses duplicate dispatch while inflight/completed; scheduled cycles after successful merge did not create a duplicate task or PR.
- Historical replay: `agents/replay-cases.json` defines sanitized replay inputs; `control.mjs --action create-replay-task --replay-case <case> --task-id <id>` creates a replay incident/task (one-time controlled setup; coordinator then owns dispatch through closure). Isolated replay PRs target `replay/*` branches only; recovery verification never counts as a live autonomous resolution. First completed replay (27 December 2026): task `replay-planning-dev-links-20261227`, merged only to `replay/planning-dev-links-20261227`, independent review approved, harness validation and behavioral replay verification passed, replay incident closed with `resolutionMode=replay_demonstration`; production release guard refused. It was operator-assisted (owner created PR/resumed runner). Second replay `replay-site-intelligence-point-basis-20261228` (base `5856005f`, branch `replay/site-intelligence-point-basis-20261228`) completed **fully autonomously** on 28 December 2026: scheduled coordinator dispatched, runner created private PR #806, validation `npm ci`/`npm test`/`npm run typecheck` all exit 0, behavioral replay verifier passed 7/7 checks, independent `quality-security` review approved bound to actual diff, runner squash-merged only to replay branch at `ef7926be`, incident closed verified, release guard refused, and no operator assistance was recorded. Sanitized live/replay and autonomous/operator-assisted fields are in `agents/replay-evidence.json`; detailed private evidence stays in OpenList private docs/Worker Postgres.
- Autonomous PR creation and lifecycle classification: owner enabled `can_approve_pull_request_reviews=true` on private OpenList and corrected `OPENLIST_OPS_TOKEN` permissions (Actions read/write, value unchanged) on 28 December 2026; the runner records `pr.createdByRunner` and `lifecycle.fullyAutonomous`/`operatorAssisted`. Replay #2 verified autonomous PR creation and full lifecycle with `lifecycle.fullyAutonomous=true`, `operatorAssisted=false`, `operatorAssistanceCount=0`; replay #1 remains `operatorAssisted=true`. Operator controls `requeue-engineering-task`, `resume-engineering-task` (existing pushed branch, exact head SHA/base check, no new coding call) and `control --action resolve-incident` remain break-glass and record `operatorAssistance`; operator-assisted resolutions are reported separately from fully autonomous ones. Seven-day controlled observation baseline started `2026-12-28` under unchanged 600k/2.5M budgets and scope; no paid upgrade or production release.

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
node agents/control.mjs --action create-replay-task --replay-case planning-dev-links-json-output --task-id <id>
node agents/control.mjs --action requeue-engineering-task --task-id <id> --reason "owner retry"
node agents/control.mjs --action resume-engineering-task --task-id <id> --reason "owner resume after protected step"
```

Or dispatch `.github/workflows/agent-control.yml` with an action input. Repository variable `AGENT_KILL_SWITCH=true` is an alternative emergency stop.

## Cost controls

- Inference (OpenCode Go / DeepSeek allowance): provider usage meters are polled before calls; soft limit 70% defers discretionary agents, hard limit 90% reserves inference for P0/P1 incident response, rate-limited state skips all calls, and paid overflow/provider fallback is disabled. Local safety caps: daily 600,000 token limit (tuned for bounded isolated-engineering tasks; monthly caps and allowance gates unchanged), monthly 2,500,000 token limit, monthly estimated cost cap USD 8.00, max 2 calls per run, max 3 calls per fingerprint per day, per-agent/severity cooldowns, max 2 concurrent model slots. Provider usage tokens, provider-reported cost (0 for subscription-covered Go usage), estimated-equivalent cost and remaining allowance are settled to the ledger. If the credential is missing, allowance is unavailable or provider usage is absent, status is unavailable/red as appropriate, not zero.
- GitHub Actions: scheduled/event-driven lightweight workflows in the public repository; daily reports count runs and elapsed minutes. Standard public-repository GitHub-hosted runners are free within public allowances; the private OpenList repo is not used for the agent runtime.
- Scheduled cadence and reasoning gates: deterministic operations cycle every 30 minutes at `17,47`, watchdog at `17,47`, daily deterministic review 06:30 UTC, weekly quality Sunday 05:00 UTC, weekly product Monday 06:15 UTC. No continuous model sessions. Model calls are gated by `operatingModel.scheduledModelGates`: performance/cost model review is fortnightly or critical-anomaly triggered; quality/security daily model is anomaly-only and weekly model runs only when changed; product/growth reuses prior findings when evidence is unchanged; incident-response reuses analysis for unchanged conditions. Event-driven workflow-failure investigation is deterministic only and does not install or receive an LLM credential. The 30-minute cadence is aligned with the hourly worker cluster to avoid unnecessary Neon compute wakeups under the Free plan's 100 CU-hour monthly allowance.
- Budget governance: weekly allocations 50% owner-directed interactive / 25% autonomous engineering and remediation / 15% scheduled analysis / 10% emergency reserve. Configurable conservative proxy budgets are derived from the local monthly token cap; they are documented as local ledger proxies, not provider quotas. Actual provider weekly percentage/remaining/reset is shown separately as a shared meter; interactive attribution is explicitly unavailable rather than fabricated.
- Operating-model observation period: **2026-12-28 to 2027-01-04** (`operatingModel.observationPeriod`). Measure per-agent LLM invocations/tokens, deterministic no-op runs, duplicate investigations prevented, routine analysis versus autonomous engineering consumption, shared provider weekly allowance, incident detection/remediation effectiveness and missed/delayed actionable findings. Report measured results separately from estimates against the 28 December baseline after seven days. No further agent optimisation during the period unless a material defect is identified.

## Morning Scorecard

`agents/scorecard-metrics.json` defines every metric's authoritative source, calculation, reporting window, green/amber/red thresholds and plain-language success definition. The daily coordinator publishes the machine-readable JSON and summary in the public rolling issue `[Automated] OpenList agent effectiveness metrics`. The scorecard extends `modelConsumption` with compact `operatingModel` metrics (LLM invocations by agent, measured tokens plus explicitly labelled estimates for unmeasured calls, deterministic no-op runs, duplicate/unchanged investigations prevented, actionable outcomes) and `budgetGovernance` (allocation, seven-day category proxy utilisation, shared provider weekly remaining/reset, local monthly cap headroom and limitations), surfaced through the `agent_operating_efficiency` metric and the human summary. The issue embeds a compact complete JSON projection (`metricDefinitionsRef: agents/scorecard-metrics.json`): each metric keeps id/label/status/reason, retains `value` for the four metrics the Morning Scorecard contract reads via `.value` (`agent_availability`, `agent_failures_and_stalled`, `data_freshness_and_coverage`, `planning_lifecycle_freshness`), omits static definitions and all duplicated top-level `.metric` payloads, and keeps all top-level Morning Scorecard data sections. Publication is deterministic and size-aware with a 64,000-character target equal to the existing conservative issue-body cap: redundant duplicate metric payloads are removed first, then verbose diagnostic arrays (for example deferral council rows, recent engineering tasks/reviews, probes, blind spots, queues and verbose strings) are progressively capped at explicit levels while retaining headline metrics, critical findings, actionable alerts, historical comparisons and required machine-readable fields. Every cap and omission is recorded in `publication.compaction` (level, actions, retained/total counts) and surfaced in the human summary; detailed evidence remains in the existing private Worker Postgres `work_items` `agent_metrics` `latest`/`daily:<date>` records written before rendering. Rendering fails explicitly instead of truncating JSON or silently dropping critical information if even the final safety level cannot fit the target. Integration instructions for the external OpenAI/ChatGPT Morning Scorecard task are in the private OpenList repository at `docs/handoff/monitoring-after-cloudflare.md` (section "Agent effectiveness and operations"). The scorecard is read-only and never triggers investigations, recovery, synthetic traffic or additional production collectors; publication adds no new workflows, inference calls or database operations.
