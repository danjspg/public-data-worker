# Runbook - continuous learning and prevention

Every meaningful incident record in `agent_incident` must retain:

- `rootCause` and stable `rootCauseKey` (for recurrence detection),
- `customerImpact`,
- `detectionMechanism`,
- `evidence` (sanitised),
- `resolutionMode`,
- `verification` (verified outcome and method),
- `preventionActions`,
- `timeline` of detection, acknowledgement, remediation and verification.

## Review cadence

- Weekly Quality & Security review and Product/Performance reviews read recurrence keys; same root cause twice in 14 days (especially P0/P1) is flagged red in the Morning Scorecard.
- Prevention actions should update one of: monitoring thresholds/signals, runbooks, regression tests, workflow safeguards, or a fix-forward PR proposal.
- Agents may propose improvements to their own operating procedures, but must not autonomously weaken safeguards, relax escalation thresholds or expand permissions. Such changes require explicit owner approval.
- Transient events do not create incidents or noisy notifications; they remain signal state for threshold learning.
