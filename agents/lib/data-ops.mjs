import { collectWorkerHealth, collectSupabaseLight, collectGitHubWorkflowFailures } from './collectors.mjs';
import { upsertIncident, reconcileRecoveredIncidents, appendIncidentEvent, listIncidents } from './incidents.mjs';
import { observeSignal, saveHealthSnapshot } from './runtime.mjs';
import { hoursSince } from './config.mjs';
import { readKillSwitch } from './budget.mjs';
import { redactString } from './redact.mjs';
import { createEngineeringTask } from './engineering.mjs';

export function isProductionWorkflowFailureRun(run = {}) {
  const event = String(run.event || '').trim();
  if (['pull_request', 'pull_request_target', 'merge_group'].includes(event)) return false;
  if (event === 'push' && run.headBranch && String(run.headBranch) !== 'main') return false;
  return true;
}

async function fetchFailedRunJobs({ token, repo, runId, fetchImpl }) {
  if (!token || !runId) return null;
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}/actions/runs/${runId}/jobs?per_page=30`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'OpenList-Agent-Monitor/1.0' },
      signal: AbortSignal.timeout(10000),
    });
    if (!response.ok) return { available: false, error: `HTTP ${response.status}` };
    const body = await response.json();
    const failedJobs = (body.jobs || []).filter((job) => job.conclusion === 'failure').map((job) => ({
      name: job.name,
      failedSteps: (job.steps || []).filter((step) => step.conclusion === 'failure').map((step) => step.name).slice(0, 10),
    }));
    return { available: true, failedJobs: failedJobs.slice(0, 10) };
  } catch (error) {
    return { available: false, error: redactString(error.message).slice(0, 120) };
  }
}

async function rerunFailedWorkflow({ token, repo, runId, fetchImpl }) {
  if (!token) return { attempted: false, reason: 'github_token_missing' };
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}/actions/runs/${runId}/rerun`, {
      method: 'POST',
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28', 'content-type': 'application/json', 'user-agent': 'OpenList-Agent-Monitor/1.0' },
      body: JSON.stringify({ enable_debug_logging: false }),
      signal: AbortSignal.timeout(10000),
    });
    return { attempted: true, ok: response.ok, status: response.status };
  } catch (error) {
    return { attempted: true, ok: false, status: null, error: redactString(error.message).slice(0, 120) };
  }
}

export async function evaluateDataOps({
  store,
  policies,
  workerClient = null,
  now = new Date(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  repo = 'danjspg/public-data-worker',
  githubToken = env.GITHUB_TOKEN || '',
  workerHealthOverride = null,
  supabaseOverride = null,
  workflowFailuresOverride = null,
  eventFailedRun = null,
  eventRunId = null,
} = {}) {
  const findings = [];
  const incidents = [];
  const observedStates = new Map();
  const addFinding = (severity, code, message, metric = null) => findings.push({ severity, code, message, metric });
  const redThreshold = 2;
  const freshness = policies?.monitoring?.freshness || {};

  const worker = workerHealthOverride || await collectWorkerHealth({ client: workerClient, policies, now });
  if (!worker.available) {
    addFinding('warning', 'worker_db_unavailable', `Worker database monitoring unavailable: ${worker.reason || worker.error || 'unknown'}`, 'worker');
  } else {
    if (worker.storage?.status === 'alarm') addFinding('critical', 'worker_storage_alarm', `Worker database storage ${worker.databaseMb} MB exceeds alarm threshold ${worker.storage.alarmMb} MB.`, 'worker_storage');
    else if (worker.storage?.status === 'warning') addFinding('warning', 'worker_storage_warning', `Worker database storage ${worker.databaseMb} MB exceeds warning threshold ${worker.storage.warningMb} MB.`, 'worker_storage');
  }

  // Queues: respect source-blocked caveat and distinguish actionable backlog.
  // Backfill/auxiliary enrichment queues (e.g. planning_professional_backfill)
  // are intentionally long-running and are not part of the authoritative
  // pipeline-health critical backlog set; they are reported informationally.
  const OBSERVATIONAL_QUEUE_TYPES = new Set(['planning_professional_backfill']);
  for (const [jobType, queue] of Object.entries(worker.queues || {})) {
    if (OBSERVATIONAL_QUEUE_TYPES.has(jobType)) continue;
    const key = `queue:${jobType}`;
    const pendingAge = hoursSince(queue.oldestPendingAt, now);
    const runningAge = hoursSince(queue.oldestRunningAt, now);
    const applyAge = hoursSince(queue.oldestCompletedAt, now);
    const criticalAge = queue.actionablePending > 0 && (
      (pendingAge !== null && pendingAge > Number(freshness.planningQueueActionableAgeHoursCritical || 12))
      || (runningAge !== null && runningAge > 4)
      || (applyAge !== null && applyAge > 12)
    );
    const warningAge = queue.actionablePending > 0 && (
      (pendingAge !== null && pendingAge > Number(freshness.planningQueueActionableAgeHoursWarning || 6))
      || (runningAge !== null && runningAge > 2)
      || (applyAge !== null && applyAge > 3)
    );
    const state = await observeSignal(store, key, {
      ok: !criticalAge && !warningAge,
      error: criticalAge ? `actionable backlog critical (pending ${pendingAge?.toFixed?.(1) ?? 'n/a'}h, running ${runningAge?.toFixed?.(1) ?? 'n/a'}h, apply ${applyAge?.toFixed?.(1) ?? 'n/a'}h)` : warningAge ? 'actionable backlog ageing' : null,
      now,
      redThreshold: criticalAge ? 1 : redThreshold,
      windowMinutes: 60,
    });
    observedStates.set(key, state);
    if (criticalAge) {
      addFinding('critical', 'queue_actionable_backlog_critical', `${jobType} actionable backlog is too old: pending ${pendingAge?.toFixed?.(1) ?? 'n/a'}h, running ${runningAge?.toFixed?.(1) ?? 'n/a'}h, apply ${applyAge?.toFixed?.(1) ?? 'n/a'}h; ${queue.sourceBlocked} source-blocked deferred rows excluded.`, key);
      const result = await upsertIncident({
        store, now, policies, actor: 'data-workflow-operations',
        signal: {
          fingerprint: key,
          signalKey: key,
          category: 'queue_backlog',
          service: `queue:${jobType}`,
          severity: 'P1',
          title: `Planning/data backlog ageing: ${jobType}`,
          summary: `Actionable pending work is ageing beyond the documented threshold; source-blocked rows are excluded.`,
          firstObservedAt: state.firstFailureAt,
          detectedAt: now.toISOString(),
          customerImpact: 'background_data_freshness',
          evidence: { ...queue, pendingAgeHours: pendingAge, runningAgeHours: runningAge, applyAgeHours: applyAge },
        },
      });
      incidents.push({ action: result.action, incidentId: result.record.incidentId, severity: result.record.severity });
    } else if (warningAge && state.status === 'red') {
      addFinding('warning', 'queue_actionable_backlog_warning', `${jobType} actionable backlog remains aged; monitoring.`, key);
      const result = await upsertIncident({
        store, now, policies, actor: 'data-workflow-operations',
        signal: {
          fingerprint: key,
          signalKey: key,
          category: 'queue_backlog',
          service: `queue:${jobType}`,
          severity: 'P2',
          title: `Backlog ageing: ${jobType}`,
          summary: 'Actionable pending work has remained above warning age over consecutive checks.',
          firstObservedAt: state.firstFailureAt,
          detectedAt: now.toISOString(),
          customerImpact: 'background_data_freshness',
          evidence: { ...queue, pendingAgeHours: pendingAge, runningAgeHours: runningAge, applyAgeHours: applyAge },
        },
      });
      incidents.push({ action: result.action, incidentId: result.record.incidentId, severity: result.record.severity });
    } else if (warningAge) {
      addFinding('warning', 'queue_ageing_transient', `${jobType} actionable backlog ageing transient; continuing monitoring.`, key);
    }
    if (queue.sourceBlocked > 0) {
      addFinding('warning', 'source_blocked_backlog', `${jobType}: ${queue.sourceBlocked} source-blocked/deferred rows are excluded from actionable backlog and require source coverage recovery, not blind retries.`, key);
    }
  }

  // Site Intelligence incremental checkpoint.
  const siteCheckpoint = (worker.checkpoints || []).find((entry) => entry.jobKey === 'geo:precompute:incremental') || null;
  const siteKey = 'site_intelligence:incremental';
  if (worker.available) {
    const checkpointAge = hoursSince(siteCheckpoint?.lastCompletedAt || siteCheckpoint?.updatedAt, now);
    const staleWarning = checkpointAge !== null && checkpointAge > Number(freshness.siteIntelligenceWorkflowStaleHoursWarning || 30);
    const staleCritical = checkpointAge === null || checkpointAge > 48;
    const lastError = siteCheckpoint?.lastStatus && !['ok', 'success', 'completed'].includes(String(siteCheckpoint.lastStatus).toLowerCase()) ? siteCheckpoint.lastStatus : null;
    const state = await observeSignal(store, siteKey, {
      ok: !staleWarning && !lastError,
      error: staleCritical ? 'site_intelligence_checkpoint_missing_or_stale' : staleWarning ? 'site_intelligence_checkpoint_stale' : lastError,
      now,
      redThreshold: staleCritical ? 1 : redThreshold,
      windowMinutes: 120,
    });
    observedStates.set(siteKey, state);
    if (staleWarning || lastError) {
      const severity = staleCritical ? 'P1' : 'P2';
      addFinding(staleCritical ? 'critical' : 'warning', 'site_intelligence_freshness', `Site Intelligence incremental checkpoint is ${siteCheckpoint ? `${checkpointAge?.toFixed?.(1) ?? 'unknown'}h old` : 'missing'}${lastError ? ` (last status ${lastError})` : ''}.`, siteKey);
      if (staleCritical || state.status === 'red') {
        const result = await upsertIncident({
          store, now, policies, actor: 'data-workflow-operations',
          signal: {
            fingerprint: siteKey, signalKey: siteKey, category: 'data_freshness', service: 'site_intelligence',
            severity, title: 'Site Intelligence incremental enrichment freshness risk',
            summary: 'Site Intelligence incremental checkpoint is old/missing or in an error state.',
            firstObservedAt: state.firstFailureAt, detectedAt: now.toISOString(), customerImpact: 'background_data_freshness',
            evidence: { checkpointAgeHours: checkpointAge, checkpoint: siteCheckpoint },
          },
        });
        incidents.push({ action: result.action, incidentId: result.record.incidentId, severity: result.record.severity });
      }
    }
  }

  // PPR source freshness marker.
  const reliability = await store.get('agent_health', 'latest:reliability');
  let pprStatus = supabaseOverride?.checks?.pprStatus?.row || reliability?.result?.supabase?.pprStatus || null;
  if (!pprStatus) {
    const supabase = supabaseOverride || await collectSupabaseLight({ env, fetchImpl, now, timeoutMs: 7000 });
    pprStatus = supabase?.checks?.pprStatus?.row || null;
  }
  const pprAge = pprStatus?.source_checked_at ? hoursSince(pprStatus.source_checked_at, now) : null;
  const pprKey = 'ppr:source_freshness';
  const pprWarn = pprAge !== null && pprAge > Number(freshness.pprSourceStaleHoursWarning || 216);
  const pprAlarm = pprAge !== null && pprAge > Number(freshness.pprSourceStaleHoursAlarm || 360);
  const pprState = await observeSignal(store, pprKey, {
    ok: !pprWarn && !pprAlarm && pprAge !== null,
    unavailable: pprAge === null,
    error: pprAlarm ? 'ppr_source_stale_alarm' : pprWarn ? 'ppr_source_stale_warning' : 'ppr_source_marker_missing',
    now,
    redThreshold: redThreshold,
    windowMinutes: 360,
  });
  observedStates.set(pprKey, pprState);
  if (pprAge === null) addFinding('warning', 'ppr_freshness_unavailable', 'PPR source freshness marker is missing; not treated as fresh.', pprKey);
  else if (pprAlarm) {
    addFinding('critical', 'ppr_source_stale', `PPR source has not been checked for ${pprAge.toFixed(1)}h (alarm threshold ${freshness.pprSourceStaleHoursAlarm || 360}h).`, pprKey);
    const result = await upsertIncident({
      store, now, policies, actor: 'data-workflow-operations',
      signal: {
        fingerprint: pprKey, signalKey: pprKey, category: 'data_freshness', service: 'ppr_source',
        severity: 'P2', title: 'PPR source freshness stale',
        summary: 'Weekly PPR source check freshness marker is beyond the alarm threshold.',
        firstObservedAt: pprState.firstFailureAt, detectedAt: now.toISOString(), customerImpact: 'sold_prices_freshness',
        evidence: { ageHours: pprAge, sourceCheckedAt: pprStatus?.source_checked_at || null, latestSaleDate: pprStatus?.latest_sale_date || null },
      },
    });
    incidents.push({ action: result.action, incidentId: result.record.incidentId, severity: result.record.severity });
  } else if (pprWarn) addFinding('warning', 'ppr_source_freshness_warning', `PPR source has not been checked for ${pprAge.toFixed(1)}h.`, pprKey);

  // External/upstream source limitations: recorded, not treated as OpenList outages.
  const upstreamLimitations = (worker.sourceHealth || []).filter((entry) => !entry.unavailable).map((entry) => {
    const reason = String(entry.lastReason || '');
    const upstream = /http_(403|429)/.test(reason) || /agile/i.test(entry.sourceKey);
    return { ...entry, classification: upstream ? 'upstream_source_limitation' : 'source_transport_failure' };
  });
  for (const entry of upstreamLimitations) {
    if (entry.consecutiveFailures >= 3) {
      addFinding('warning', `source_${entry.classification}`, `${entry.sourceKey}: ${entry.consecutiveFailures} consecutive ${entry.classification.replace(/_/g, ' ')} (${entry.lastReason || 'unknown'}).`, null);
    }
  }

  // Workflow failures (event-driven and scheduled safety net).
  const failures = workflowFailuresOverride || await collectGitHubWorkflowFailures({
    token: githubToken,
    repo,
    lookbackMinutes: Number(policies?.monitoring?.workflowFailureLookbackMinutes || 60),
    now,
    fetchImpl,
  });
  if (eventFailedRun && failures.available && !(failures.runs || []).some((run) => String(run.id) === String(eventFailedRun.id))) {
    failures.runs = [eventFailedRun, ...(failures.runs || [])].slice(0, 60);
  }
  if (failures.available) {
    // Agent-runtime workflows are monitored by their own run records, heartbeat/watchdog
    // and durable review workflow; pull-request/merge-group CI failures are developer
    // feedback, not production incidents, and must not create engineering tasks.
    failures.runs = (failures.runs || []).filter((run) => isProductionWorkflowFailureRun(run)
      && !String(run.workflowPath || '').includes('/agent-')
      && !String(run.name || '').startsWith('OpenList agent'));
  }
  const killSwitch = await readKillSwitch({ store, policies, env });
  const allowedWorkflows = new Set(policies?.remediation?.allowedWorkflows || []);
  const maxAttempts = Number(policies?.remediation?.maxAttemptsPerIncident || 2);
  let investigated = 0;
  let duplicateWorkflowRunsPrevented = 0;
  for (const run of failures.runs || []) {
    const runKey = String(run.id);
    const existingRun = await store.get('agent_workflow_run', runKey);
    if (existingRun?.result?.investigatedAt) {
      if (eventFailedRun && String(run.id) === String(eventFailedRun.id)) duplicateWorkflowRunsPrevented += 1;
      continue;
    }
    const workflowFile = String(run.workflowPath || '').split('/').pop() || run.name;
    const key = `workflow_failure:${workflowFile}`;
    const previousState = await store.get('agent_signal_state', key);
    const failuresCount = Number(previousState?.result?.failures?.length || 0);
    const jobs = await fetchFailedRunJobs({ token: githubToken, repo, runId: run.id, fetchImpl });
    const recentSame = (await store.list('agent_workflow_run', { limit: 200 })).filter((row) => row.result?.workflowPath === run.workflowPath && Date.parse(row.result?.observedAt || 0) >= now.getTime() - 24 * 3600_000);
    const occurrence = recentSame.length + 1;
    const severity = occurrence >= 3 ? 'P1' : 'P2';
    const state = await observeSignal(store, key, { ok: false, error: `workflow_failed:${workflowFile}`, now, redThreshold: 1, windowMinutes: 60 });
    observedStates.set(key, state);
    const result = await upsertIncident({
      store, now, policies, actor: 'data-workflow-operations',
      signal: {
        fingerprint: key,
        signalKey: key,
        category: 'workflow_failure',
        service: `workflow:${workflowFile}`,
        severity,
        title: `Workflow failure investigated: ${run.name || workflowFile}`,
        summary: `Failed workflow run ${run.id} (${workflowFile}) was detected and triaged deterministically.${occurrence >= 3 ? ' Recurring failure pattern (3+ in 24h).' : ''}`,
        firstObservedAt: run.createdAt,
        detectedAt: now.toISOString(),
        observedAt: run.createdAt,
        customerImpact: 'background_processing',
        workflowRunId: run.id,
        workflowPath: run.workflowPath,
        workflowName: run.name,
        evidence: {
          runId: run.id,
          workflowFile,
          event: run.event,
          failedAt: run.updatedAt,
          occurrence24h: occurrence,
          failedJobs: jobs?.failedJobs || null,
          classification: jobs?.available ? 'deterministic_job_step_evidence' : 'run_metadata_only',
        },
      },
    });
    incidents.push({ action: result.action, incidentId: result.record.incidentId, severity: result.record.severity });

    // Data & Workflow agent may enqueue a guarded engineering task for recurring
    // workflow failures (same agent-owned repo) assigned to Incident Response for implementation.
    if (policies?.engineering?.enabled === true && (occurrence >= 2 || result.record.severity === 'P1')) {
      const existingIncident = (await listIncidents(store)).map((entry) => entry.record).find((entry) => entry.incidentId === result.record.incidentId);
      if (existingIncident && !existingIncident.investigation?.engineeringTaskId) {
        const engineering = await createEngineeringTask({
          store, policies, incident: existingIncident, repo: 'danjspg/public-data-worker', source: 'incident',
          ownerAgent: 'incident-response', severity: existingIncident.severity, now, actor: 'data-workflow-operations',
          instructions: `Investigate and fix recurring workflow failure ${workflowFile} (${run.name || workflowFile}). Evidence: failed run ${run.id}.`, evidence: { incidentId: existingIncident.incidentId, workflowPath: run.workflowPath, workflowName: run.name, runId: run.id, failedJobs: jobs?.failedJobs || null },
        });
        const assignment = engineering.task.dispatch?.lastResult === 'dispatched'
          ? engineering.task.dispatch
          : { assignedTo: 'coordinator', status: 'pending', assignedAt: now.toISOString() };
        existingIncident.investigation = { ...(existingIncident.investigation || {}), engineeringTaskId: engineering.task.taskId, engineeringDispatch: assignment };
        await store.put('agent_incident', existingIncident.incidentId, { input: { fingerprint: existingIncident.fingerprint, category: existingIncident.category, service: existingIncident.service }, result: existingIncident, status: 'completed', completedAt: now.toISOString() });
      }
    }

    let remediation = null;
    const incident = result.record;
    if (allowedWorkflows.has(workflowFile) && !killSwitch.enabled && Number(incident.remediation?.attempts || 0) < maxAttempts) {
      const rerun = await rerunFailedWorkflow({ token: githubToken, repo, runId: run.id, fetchImpl });
      if (rerun.attempted) {
        const nowIso = now.toISOString();
        incident.remediation = {
          attempts: Number(incident.remediation?.attempts || 0) + 1,
          lastAttemptAt: nowIso,
          action: 'retry_workflow',
          workflowFile,
          runId: run.id,
          result: { ok: Boolean(rerun.ok), status: rerun.status ?? null, requestedAt: nowIso, verified: false, reason: rerun.ok ? null : rerun.error || `http_${rerun.status}` },
        };
        incident.status = 'verifying';
        incident.timeline = [...(incident.timeline || []), { at: nowIso, event: 'bounded_retry_requested', agent: 'data-workflow-operations', detail: `allowlisted idempotent workflow ${workflowFile} rerun HTTP ${rerun.status}` }].slice(-50);
        await store.put('agent_incident', incident.incidentId, { input: { fingerprint: incident.fingerprint, category: incident.category, service: incident.service }, result: incident, status: 'completed', completedAt: nowIso });
        await store.put('agent_remediation', `${incident.incidentId}:${run.id}:${incident.remediation.attempts}`, {
          input: { incidentId: incident.incidentId, runId: run.id, workflowName: run.name },
          result: { incidentId: incident.incidentId, runId: run.id, workflowFile, action: 'retry_workflow', attemptedAt: nowIso, ok: Boolean(rerun.ok), httpStatus: rerun.status ?? null, status: rerun.ok ? 'pending_verification' : 'failed', verified: false },
          status: 'completed',
          completedAt: nowIso,
        });
        remediation = { action: 'retry_workflow', ok: Boolean(rerun.ok), status: rerun.status ?? null };
        await appendIncidentEvent(store, incident.incidentId, { event: 'remediation_recorded', agent: 'data-workflow-operations', detail: `retry_workflow requested for run ${run.id} (HTTP ${rerun.status})`, now });
      }
    } else if (allowedWorkflows.has(workflowFile) && killSwitch.enabled) {
      remediation = { action: 'retry_workflow', skipped: true, reason: 'kill_switch' };
    } else {
      remediation = { action: 'none', reason: allowedWorkflows.has(workflowFile) ? 'retry_limit_reached' : 'workflow_not_in_allowlist' };
    }

    const investigation = {
      runId: run.id,
      workflowPath: run.workflowPath,
      workflowName: run.name,
      event: run.event,
      observedAt: run.updatedAt || run.createdAt,
      investigatedAt: now.toISOString(),
      incidentId: result.record.incidentId,
      occurrence24h: occurrence,
      severity,
      classification: occurrence >= 3 ? 'recurring_workflow_failure' : 'workflow_failure_initial_investigation',
      remediation,
      modelReasoning: 'not_invoked_deterministic_evidence_sufficient',
    };
    await store.put('agent_workflow_run', runKey, {
      input: { runId: run.id, workflowPath: run.workflowPath },
      result: investigation,
      status: 'completed',
      completedAt: now.toISOString(),
    });
    investigated += 1;
  }

  const workflowRows24h = (await store.list('agent_workflow_run', { limit: 500 })).map((row) => row.result || {});
  const recentWorkflowRows = workflowRows24h.filter((row) => row.observedAt && Date.parse(row.observedAt) >= now.getTime() - 24 * 3600_000);
  const investigatedRows = recentWorkflowRows.filter((row) => row.investigatedAt && Date.parse(row.investigatedAt) - Date.parse(row.observedAt) <= 24 * 3600_000);
  const openWorkflowIncidents = (await listIncidents(store)).filter(({ record }) => record.category === 'workflow_failure' && (record.status !== 'closed' && !record.closed));

  const recovered = await reconcileRecoveredIncidents(store, {
    observedKeys: observedStates,
    now,
    actor: 'data-workflow-operations',
    excludeKeys: [], // workflow failure incidents need rerun verification, not mere absence of new failures
  });
  // Workflow failures should not auto-close merely because no new failure occurred; exclude their keys from recovery above.
  // (reconcile only closes when signal state is healthy; observeSignal set failed, so open ones remain.)

  const snapshot = {
    checkedAt: now.toISOString(),
    worker: worker.available ? {
      available: true,
      databaseMb: worker.databaseMb,
      databaseBytes: worker.databaseBytes,
      storage: worker.storage,
      queues: worker.queues,
      checkpoints: worker.checkpoints,
    } : { available: false, reason: worker.reason || null, error: worker.error || null },
    ppr: {
      sourceCheckedAt: pprStatus?.source_checked_at || null,
      latestSaleDate: pprStatus?.latest_sale_date || null,
      updatedAt: pprStatus?.updated_at || null,
      ageHours: pprAge,
      available: pprAge !== null,
    },
    siteIntelligence: {
      checkpoint: siteCheckpoint,
      ageHours: siteCheckpoint ? hoursSince(siteCheckpoint.lastCompletedAt || siteCheckpoint.updatedAt, now) : null,
      available: Boolean(siteCheckpoint),
    },
    upstreamLimitations,
    workflowFailures: {
      lookbackMinutes: Number(policies?.monitoring?.workflowFailureLookbackMinutes || 60),
      collectorAvailable: Boolean(failures.available),
      collectorReason: failures.reason || null,
      observedThisRun: (failures.runs || []).length,
      investigatedThisRun: investigated,
      duplicateEventsPrevented: duplicateWorkflowRunsPrevented,
      observed24h: recentWorkflowRows.length,
      investigated24h: investigatedRows.length,
      openIncidents: openWorkflowIncidents.length,
      latestRuns: (failures.runs || []).slice(0, 10).map((run) => ({ id: run.id, workflowPath: run.workflowPath, name: run.name, failedAt: run.updatedAt })),
    },
    findings,
    status: findings.some((finding) => finding.severity === 'critical') ? 'critical' : findings.some((finding) => finding.severity === 'warning') ? 'warning' : 'healthy',
    recoveredIncidentIds: recovered.map((record) => record.incidentId),
    incidents,
  };
  await saveHealthSnapshot(store, 'latest:data', snapshot, now);
  const dayKey = now.toISOString().slice(0, 10);
  await saveHealthSnapshot(store, `daily:data:${dayKey}`, snapshot, now);
  return snapshot;
}
