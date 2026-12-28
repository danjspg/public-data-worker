# Runbook - production incident response

## Detection and severity

- Deterministic reliability checks run every 30 minutes at `17,47` (aligned with the hourly worker cluster) on bounded public endpoints and Supabase pressure/IO samples.
- One isolated failure = transient/amber, no incident.
- Two consecutive failures = sustained. Severity:
  - P0: all required customer-facing probes failing in the same cycle or broad production unavailability.
  - P1: sustained required probe failure, release marker invalid/unavailable, sustained 1015, Supabase REST unavailable, or database pressure/timeouts sustained.
  - P2: secondary surface failure, or non-customer-facing rate limiting.
- Database pressure thresholds: active connections >=40 (warning 25), waiting >=5 (warning 2), max active query >=15s (warning 5s) sustained over two checks.

## Triage (Incident Response agent)

1. Coordinator assigns exactly one accountable owner (`incident-response`) and consolidates related symptoms into one incident.
2. Acknowledgement sets `acknowledgedAt`; status moves to `investigating`.
3. Evidence is sanitised and kept in private Worker Postgres. Never place logs, raw IPs, customer data or secrets in public issues/PRs.
4. DeepSeek reasoning is invoked only when credential/budget/cooldown allow and the incident condition is new or materially changed. An unchanged condition reuses the existing analysis with zero tokens; deterministic triage and containment checks still run. Routine work uses the validated economy model; only P0 incident investigation may escalate within the daily limit. It may propose only allowlisted actions; deterministic code validates and refuses unsafe actions.
5. Safe containment:
   - `pause_bulk_processing` is permitted only for a P0/P1 red incident.
   - `retry_workflow` only for allowlisted idempotent workflows and only when bounded retry limits apply.
6. For changes beyond safe containment, create a fix branch/PR in the authorised repository with tests and request independent Quality & Security review. The implementer must not be sole reviewer.
7. Production release only through the existing Cloudflare exact-SHA procedure and existing gates. Agents must not bypass gates; cross-repo release credential is currently absent.

## Verification and closure

An incident is closed only with `verification.outcome = verified` and evidence:
- deterministic health check recovered (with recovery timestamp), or
- bounded workflow rerun completed successfully, or
- post-release customer-facing/operational verification.

Closing without verified evidence is refused (`INCIDENT_CLOSURE_UNVERIFIED`). A merged PR or completed deployment alone is not closure. Each meaningful incident keeps root cause, customer impact, detection mechanism, resolution, why existing controls did not prevent/detect earlier, prevention actions and verification evidence.

## Escalation

Owner alert when: material P0/P1 requires attention; the agent cannot safely resolve; approval threshold reached; worsening despite remediation; significant recurring risk. Alerts are consolidated into one rolling public issue with confidential detail kept private. Routine successful autonomous resolutions appear in the Morning Scorecard instead.
