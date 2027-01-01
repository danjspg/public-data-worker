import { listIncidents, getIncident, saveIncident, upsertIncident, isOpenIncident, closeIncidentWithVerification, consolidateRelatedIncidents, markOwnerNotification } from './incidents.mjs';
import { buildScorecard, renderScorecardPublication } from './metrics.mjs';
import { readKillSwitch, readBulkControl, setControl } from './budget.mjs';
import { processIncidentQueue } from './incident-response.mjs';
import { minutesSince, loadScorecardMetrics } from './config.mjs';
import { credentialStatus, checkInferenceAllowance } from './llm.mjs';
import { dispatchPendingEngineeringTasks } from './engineering.mjs';
import { redactString } from './redact.mjs';

const SEVERITY_RANK = { P0: 3, P1: 2, P2: 1 };

async function fetchRun({ token, repo, runId, fetchImpl }) {
  if (!token || !runId) return { available: false, reason: 'missing_token_or_run_id' };
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}/actions/runs/${runId}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'OpenList-Agent-Runtime/1.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return { available: false, reason: `http_${response.status}` };
    const data = await response.json();
    return { available: true, status: data.status, conclusion: data.conclusion, runAttempt: data.run_attempt, updatedAt: data.updated_at, htmlUrl: data.html_url, name: data.name, path: data.path };
  } catch (error) {
    return { available: false, reason: redactString(error.message).slice(0, 120) };
  }
}

export async function verifyPendingWorkflowRemediations({ store, now = new Date(), githubToken = '', repo = 'danjspg/public-data-worker', fetchImpl = globalThis.fetch } = {}) {
  const incidents = await listIncidents(store, { limit: 500 });
  const verified = [];
  for (const { record } of incidents) {
    if (!isOpenIncident(record)) continue;
    if (record.remediation?.action !== 'retry_workflow' || !record.remediation?.runId) continue;
    if (record.remediation?.result?.verified === true) continue;
    if (record.remediation?.result?.ok !== true) continue;
    const requestedAt = Date.parse(record.remediation.lastAttemptAt || record.remediation.result.requestedAt || 0);
    const run = await fetchRun({ token: githubToken, repo, runId: record.remediation.runId, fetchImpl });
    if (!run.available) continue;
    const updatedMs = Date.parse(run.updatedAt || 0);
    if (run.status !== 'completed' || !Number.isFinite(updatedMs) || updatedMs < requestedAt) continue;
    const incident = await getIncident(store, record.incidentId);
    if (!incident) continue;
    if (run.conclusion === 'success') {
      incident.remediation.result = { ...(incident.remediation.result || {}), verified: true, verifiedAt: now.toISOString(), verificationMethod: 'workflow_rerun_completed_successfully', runAttempt: run.runAttempt, runConclusion: run.conclusion };
      await saveIncident(store, incident, now);
      const closed = await closeIncidentWithVerification(store, incident.incidentId, {
        verification: { outcome: 'verified', method: 'workflow_rerun_completed_successfully', verifiedAt: now.toISOString(), evidence: { runId: incident.remediation.runId, runAttempt: run.runAttempt, conclusion: run.conclusion, updatedAt: run.updatedAt } },
        resolutionMode: 'autonomous',
        rootCause: incident.rootCause || 'Workflow rerun succeeded after a failed run; treat as retry-resolvable/transient pending recurrence analysis.',
        rootCauseKey: incident.rootCauseKey || `retry_resolved_workflow_failure:${incident.workflowPath || incident.service}`,
        preventionActions: Number(incident.evidence?.some?.((item) => Number(item?.evidence?.occurrence24h || 0) >= 2)) ? [{ action: 'investigate_recurring_workflow_failure_permanently', workflowPath: incident.workflowPath }] : [],
        agent: 'coordinator',
        now,
      });
      await store.put('agent_remediation', `${incident.incidentId}:verify`, {
        input: { incidentId: incident.incidentId, runId: incident.remediation.runId },
        result: { incidentId: incident.incidentId, action: 'retry_workflow', verified: true, verifiedAt: now.toISOString(), evidencedBy: 'github_run_conclusion' },
        status: 'completed',
        completedAt: now.toISOString(),
      });
      verified.push({ incidentId: closed.incidentId, outcome: 'verified_success' });
    } else if (run.conclusion && ['failure', 'cancelled', 'timed_out', 'action_required'].includes(run.conclusion)) {
      incident.remediation.result = { ...(incident.remediation.result || {}), verified: false, failureObservedAt: now.toISOString(), runConclusion: run.conclusion, runAttempt: run.runAttempt };
      incident.status = 'investigating';
      incident.timeline = [...(incident.timeline || []), { at: now.toISOString(), event: 'retry_verification_failed', agent: 'coordinator', detail: `rerun concluded ${run.conclusion}; not retrying blindly` }].slice(-50);
      if (incident.severity === 'P1' || Number(incident.remediation?.attempts || 0) >= 2) {
        incident.ownerInterventionRequired = true;
        incident.escalation = { ...(incident.escalation || {}), ownerNotificationRequired: true, reason: 'bounded_retry_failed_or_incident_worsening', requestedAt: now.toISOString() };
      }
      await saveIncident(store, incident, now);
      verified.push({ incidentId: incident.incidentId, outcome: 'verified_failure', conclusion: run.conclusion });
    }
  }
  return verified;
}

export async function detectConflictingProposals(store, now = new Date()) {
  const rows = await store.list('agent_change_proposal', { limit: 500 });
  const open = rows.filter((row) => row.result?.status === 'open' || row.result?.status === 'conflict');
  const conflicts = [];
  for (const rowA of open) {
    const a = rowA.result;
    for (const rowB of open) {
      if (rowA.workKey >= rowB.workKey) continue;
      const b = rowB.result;
      if (a.incidentId === b.incidentId) continue;
      const filesA = new Set(a.files || []);
      const filesB = new Set(b.files || []);
      const overlap = [...filesA].filter((file) => filesB.has(file));
      const sameMigration = [...filesA].some((file) => /^supabase\/migrations\//.test(file)) && [...filesB].some((file) => /^supabase\/migrations\//.test(file));
      const sameRepo = (a.repo || '') === (b.repo || '');
      if (sameRepo && (overlap.length || sameMigration || (!filesA.size && !filesB.size && a.branch && a.branch === b.branch))) {
        conflicts.push({ repo: a.repo || null, proposals: [rowA.workKey, rowB.workKey], overlap, sameMigration });
        for (const [row, other] of [[rowA, b], [rowB, a]]) {
          const updated = { ...row.result, status: 'conflict', conflictsWith: [...new Set([...(row.result.conflictsWith || []), other.proposalId || other.incidentId])], conflictDetectedAt: now.toISOString() };
          await store.put('agent_change_proposal', row.workKey, {
            input: row.input,
            result: updated,
            status: 'completed',
            completedAt: now.toISOString(),
          });
        }
      }
    }
  }
  return conflicts;
}

export async function checkAgentHeartbeats({ store, registry, policies, now = new Date() } = {}) {
  const findings = [];
  const targets = [registry.coordinator, ...(registry.supportAgents || []), ...registry.agents].filter((agent) => agent.schedule !== 'event-driven');
  const heartbeatRows = await store.list('agent_heartbeat', { limit: 100 });
  const byId = Object.fromEntries(heartbeatRows.map((row) => [row.workKey, row.result || {}]));
  for (const agent of targets) {
    const heartbeat = byId[agent.id];
    const maxAge = Number(agent.heartbeatMaxAgeMinutes || 30);
    const age = heartbeat?.lastSuccessAt ? minutesSince(heartbeat.lastSuccessAt, now) : null;
    const stale = age === null || age > maxAge * 2;
    if (!stale) continue;
    const severity = agent.id === 'coordinator' || agent.id === 'watchdog' ? 'P1' : 'P2';
    const service = `agent_heartbeat:${agent.id}`;
    const result = await upsertIncident({
      store, now, policies, actor: 'coordinator',
      signal: {
        fingerprint: `agent_heartbeat:${agent.id}`,
        signalKey: `heartbeat:${agent.id}`,
        category: 'agent_failure',
        service,
        severity,
        title: `Agent heartbeat missing or stale: ${agent.id}`,
        summary: `No successful ${agent.id} heartbeat within ${maxAge * 2} minutes (expected every ${maxAge} minutes).`,
        firstObservedAt: heartbeat?.lastSuccessAt || now.toISOString(),
        detectedAt: now.toISOString(),
        customerImpact: 'agent_system_availability',
        evidence: { agentId: agent.id, lastSuccessAt: heartbeat?.lastSuccessAt || null, ageMinutes: age, maxAgeMinutes: maxAge, lastStatus: heartbeat?.lastStatus || null },
      },
    });
    findings.push({ agentId: agent.id, stale: true, severity, incidentId: result.record.incidentId, action: result.action });
  }
  // Recover stale-heartbeat incidents once a fresh heartbeat exists.
  const incidents = await listIncidents(store, { limit: 500 });
  const recovered = [];
  for (const { record } of incidents) {
    if (!isOpenIncident(record) || record.category !== 'agent_failure' || !String(record.service || '').startsWith('agent_heartbeat:')) continue;
    const agentId = String(record.service).split(':')[1];
    const target = targets.find((agent) => agent.id === agentId);
    if (!target) continue;
    const heartbeat = byId[agentId];
    if (!heartbeat?.lastSuccessAt) continue;
    const lastObserved = Date.parse(record.lastObservedAt || record.detectedAt || 0);
    if (Date.parse(heartbeat.lastSuccessAt) < lastObserved) continue;
    const closed = await closeIncidentWithVerification(store, record.incidentId, {
      verification: { outcome: 'verified', method: 'agent_heartbeat_recovered', verifiedAt: now.toISOString(), evidence: { agentId, lastSuccessAt: heartbeat.lastSuccessAt, lastRunId: heartbeat.lastRunId || null } },
      resolutionMode: 'external_observed',
      rootCause: record.rootCause || 'Agent execution resumed and reported a fresh heartbeat.',
      rootCauseKey: record.rootCauseKey || `agent_heartbeat_gap:${agentId}`,
      preventionActions: record.preventionActions?.length ? [] : [{ action: 'verify_scheduled_triggers_and_stall_recovery', agentId }],
      agent: 'coordinator',
      now,
    });
    recovered.push(closed.incidentId);
  }
  return { findings, recovered };
}

export async function evaluateEscalations({ store, policies, now = new Date() } = {}) {
  const incidents = await listIncidents(store, { limit: 500 });
  const alerts = [];
  for (const { record } of incidents) {
    if (!isOpenIncident(record)) continue;
    if (record.notifiedOwnerAt) continue;
    const needs = record.ownerInterventionRequired && record.escalation?.ownerNotificationRequired;
    const p0 = record.severity === 'P0' && !record.notifiedOwnerAt;
    const worsening = record.escalation?.ownerNotificationRequired && record.escalation?.reason?.includes('worsening');
    if (needs || p0 || worsening) {
      alerts.push({
        incidentId: record.incidentId,
        severity: record.severity,
        title: record.title,
        summary: record.summary,
        reason: record.escalation?.reason || (p0 ? 'p0_incident_requires_attention' : 'owner_attention_required'),
        ownerAgent: record.ownerAgent,
        detectedAt: record.detectedAt,
        category: record.category,
      });
    }
  }
  return alerts.slice(0, 10);
}

export async function runCoordinatorCycle({
  store,
  registry,
  policies,
  env = process.env,
  now = new Date(),
  llmClient = null,
  instructionsText = '',
  githubToken = '',
  repo = 'danjspg/public-data-worker',
  fetchImpl = globalThis.fetch,
  onOwnerAlerts = null,
} = {}) {
  const lockOwner = `coordinator:${now.getTime()}`;
  const claimed = await store.claimLock('agent-coordinator', lockOwner, 150);
  if (!claimed) return { skipped: true, reason: 'coordinator_lock_held' };
  try {
    const killSwitch = await readKillSwitch({ store, policies, env });
    const staleRuns = await store.markStaleRuns(Number(policies?.concurrency?.staleRunMinutes || 20));
    for (const run of staleRuns) {
      const agentId = run.result?.agentId || run.input?.agentId || 'unknown';
      await upsertIncident({
        store, now, policies, actor: 'coordinator',
        signal: {
          fingerprint: `agent_stalled:${agentId}`,
          signalKey: `agent_run:${run.workKey}`,
          category: 'agent_failure',
          service: `agent_run:${agentId}`,
          severity: 'P2',
          title: `Stalled agent run recovered: ${agentId}`,
          summary: `Run ${run.workKey} exceeded the stale-run limit and was marked aborted so execution can recover safely.`,
          firstObservedAt: run.createdAt,
          detectedAt: now.toISOString(),
          customerImpact: 'agent_system_availability',
          evidence: { runId: run.workKey, agentId, startedAt: run.createdAt, recoveredAt: now.toISOString() },
        },
      });
    }

    const heartbeatCheck = await checkAgentHeartbeats({ store, registry, policies, now });
    const mergedIncidents = await consolidateRelatedIncidents(store, now);
    const conflicts = await detectConflictingProposals(store, now);

    // Prioritise P0/P1: pause non-essential agent reviews; resume only after no verified open P0/P1 remains.
    const incidentsNow = await listIncidents(store, { limit: 500 });
    const redOpen = incidentsNow.filter(({ record }) => isOpenIncident(record) && ['P0', 'P1'].includes(record.severity));
    const currentBulk = await readBulkControl(store);
    let bulkChanged = null;
    if (redOpen.length > 0 && currentBulk.state !== 'paused') {
      await setControl(store, 'bulk_processing', { state: 'paused', reason: `open ${redOpen[0].record.severity} incident ${redOpen[0].record.incidentId}`, incidentId: redOpen[0].record.incidentId, since: now.toISOString(), updatedAt: now.toISOString() });
      bulkChanged = { from: currentBulk.state || 'normal', to: 'paused', incidentId: redOpen[0].record.incidentId };
    } else if (redOpen.length === 0 && currentBulk.state === 'paused') {
      await setControl(store, 'bulk_processing', { state: 'normal', reason: 'no open P0/P1 incidents; recovery verified by closure evidence', since: now.toISOString(), updatedAt: now.toISOString() });
      bulkChanged = { from: 'paused', to: 'normal' };
    }

    const remediationVerification = await verifyPendingWorkflowRemediations({ store, now, githubToken, repo, fetchImpl });
    const maxIncidents = Number(policies?.operatingModel?.incidentInvestigation?.maxIncidentsPerCycle || 2);
    const incidentProcessing = await processIncidentQueue({ store, policies, env, now, llmClient, instructionsText, githubToken, repo, fetchImpl, maxIncidents });

    const alerts = await evaluateEscalations({ store, policies, now });
    let alertsPublished = 0;
    if (onOwnerAlerts && alerts.length) {
      const results = await onOwnerAlerts(alerts, { store, now });
      for (const result of results || []) {
        if (result.published && result.incidentIds?.length) {
          for (const incidentId of result.incidentIds) {
            await markOwnerNotification(store, incidentId, { channel: 'public_redacted_issue', now });
            alertsPublished += 1;
          }
        }
      }
    }

    const [heartbeatRows, cloudflareRow, githubUsageRow, githubUsageRows] = await Promise.all([
      store.list('agent_heartbeat', { limit: 100 }),
      store.get('agent_health', 'latest:cloudflare'),
      store.get('agent_health', 'latest:github_usage'),
      store.list('agent_workflow_run', { limit: 500 }),
    ]);
    const freshBulk = await readBulkControl(store);
    const credential = credentialStatus(env, policies);
    let allowanceRow = await store.get('agent_health', 'latest:opencode_usage').catch(() => null);
    if (credential.available && credential.provider === 'opencode') {
      const checkedAt = allowanceRow?.result?.checkedAt;
      const ageMinutes = checkedAt ? minutesSince(checkedAt, now) : null;
      const refreshMinutes = Number(policies?.inference?.allowance?.refreshMinutes || 15);
      if (!allowanceRow?.result?.available || ageMinutes === null || ageMinutes >= refreshMinutes) {
        const allowance = await checkInferenceAllowance({ env, policies, fetchImpl, now }).catch((error) => ({ available: false, provider: 'opencode', reason: 'allowance_unavailable', error: redactString(error.message).slice(0, 200), checkedAt: now.toISOString() }));
        const result = { ...allowance, snapshotAt: now.toISOString() };
        await store.put('agent_health', 'latest:opencode_usage', {
          input: { key: 'latest:opencode_usage' },
          result,
          status: 'completed',
          completedAt: now.toISOString(),
        }).catch(() => {});
        allowanceRow = { result };
      }
    }
    // Coordinator is the single trusted orchestration dispatcher for guarded
    // engineering tasks. It applies kill-switch, allowance and budget gates
    // before using the narrowly scoped cross-repository dispatch token.
    const engineeringDispatch = await dispatchPendingEngineeringTasks({
      store,
      policies,
      env,
      now,
      allowance: allowanceRow?.result || null,
      githubToken,
      fetchImpl,
      actor: 'coordinator',
    });
    const scorecard = await buildScorecard({
      store,
      registry,
      policies,
      metricDefinitions: loadScorecardMetrics(),
      now,
      env,
      extras: {
        cloudflare: cloudflareRow?.result || { available: false, reason: 'not_collected_yet' },
        githubUsage: githubUsageRow?.result || { available: false, reason: 'not_collected_yet' },
        killSwitch: { checkedAt: now.toISOString(), ...killSwitch },
        bulkProcessing: freshBulk,
      },
    });
    await store.put('agent_metrics', 'latest', {
      input: { generatedAt: now.toISOString() },
      result: scorecard,
      status: 'completed',
      completedAt: now.toISOString(),
    });
    const dayKey = now.toISOString().slice(0, 10);
    await store.put('agent_metrics', `daily:${dayKey}`, {
      input: { generatedAt: now.toISOString() },
      result: scorecard,
      status: 'completed',
      completedAt: now.toISOString(),
    });

    const llmInvocations = incidentProcessing.filter((entry) => entry.modelInvoked).length;
    const duplicateInvestigationsPrevented = incidentProcessing.reduce((sum, entry) => sum + (entry.duplicatePrevented ? 1 : 0), 0);
    const actionableOutcomes = staleRuns.length
      + heartbeatCheck.findings.length
      + heartbeatCheck.recovered.length
      + mergedIncidents.length
      + conflicts.length
      + (bulkChanged ? 1 : 0)
      + remediationVerification.length
      + incidentProcessing.filter((entry) => entry.actionable || entry.modelInvoked).length
      + (engineeringDispatch?.dispatched?.length || 0)
      + alertsPublished;
    const runtime = {
      llmInvocations,
      deterministicNoOp: llmInvocations === 0 && actionableOutcomes === 0,
      duplicateInvestigationsPrevented,
      actionableOutcomes,
    };

    const scorecardPublication = renderScorecardPublication(scorecard);
    return {
      skipped: false,
      staleRunsRecovered: staleRuns.length,
      heartbeatFindings: heartbeatCheck.findings,
      heartbeatRecovered: heartbeatCheck.recovered,
      mergedIncidents,
      conflicts,
      bulkChanged,
      remediationVerification,
      incidentProcessing,
      engineeringDispatch,
      alerts,
      alertsPublished,
      scorecard,
      runtime,
      publication: scorecardPublication.publication,
      markdown: scorecardPublication.markdown,
      counts: {
        openIncidents: scorecard.incidents.openCount,
        openP0P1: redOpen.length,
        agents: scorecard.agents.length,
      },
    };
  } finally {
    await store.releaseLock('agent-coordinator', lockOwner).catch(() => {});
  }
}
