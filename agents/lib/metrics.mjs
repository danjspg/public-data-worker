import { credentialStatus } from './llm.mjs';
import { budgetSummary } from './budget.mjs';
import { hoursSince, minutesSince } from './config.mjs';
import { isOpenIncident, SEVERITY_RANK } from './incidents.mjs';
import { redactObject, assertPublicSafe } from './redact.mjs';

const OPEN_STATUSES = new Set(['open', 'acknowledged', 'investigating', 'contained', 'verifying', 'watching']);

function worst(statuses) {
  if (statuses.includes('red')) return 'red';
  if (statuses.includes('unavailable')) return 'unavailable';
  if (statuses.includes('amber')) return 'amber';
  return 'green';
}

function parseDate(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function mean(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function inWindow(value, nowMs, hours) {
  const ms = parseDate(value);
  return ms !== null && ms >= nowMs - hours * 3600_000 && ms <= nowMs + 60_000;
}

function metric(id, label, value, status, reason, extra = {}) {
  return { id, label, value, status, reason: reason || null, ...extra };
}

function computeIncidentMetrics(incidents, now, { monitoringHealthy }) {
  const nowMs = now.getTime();
  const all = incidents.map(({ record }) => record).filter(Boolean);
  const last24 = all.filter((record) => inWindow(record.detectedAt, nowMs, 24));
  const last7d = all.filter((record) => inWindow(record.detectedAt, nowMs, 168));
  const last28d = all.filter((record) => inWindow(record.detectedAt, nowMs, 672));
  const open = all.filter(isOpenIncident);
  const bySeverityOpen = { P0: 0, P1: 0, P2: 0 };
  for (const record of open) bySeverityOpen[record.severity] = (bySeverityOpen[record.severity] || 0) + 1;
  const bySeverity7d = { P0: 0, P1: 0, P2: 0 };
  for (const record of last7d) bySeverity7d[record.severity] = (bySeverity7d[record.severity] || 0) + 1;

  const closed = all.filter((record) => record.closedAt || record.status === 'closed');
  const unverifiedClosures = closed.filter((record) => record.verification?.outcome !== 'verified');
  const autonomousResolved = closed.filter((record) => inWindow(record.closedAt, nowMs, 168) && record.resolutionMode === 'autonomous' && record.verification?.outcome === 'verified');
  const ownerInterventions = all.filter((record) => inWindow(record.detectedAt || record.closedAt, nowMs, 168) && (record.ownerInterventionRequired || record.resolutionMode === 'owner'));
  const ownerInterventions28 = all.filter((record) => inWindow(record.detectedAt || record.closedAt, nowMs, 672) && (record.ownerInterventionRequired || record.resolutionMode === 'owner'));
  const oldestOpen = [...open].sort((a, b) => Date.parse(a.detectedAt || 0) - Date.parse(b.detectedAt || 0))[0] || null;
  const oldestOpenAgeHours = oldestOpen ? hoursSince(oldestOpen.detectedAt, now) : 0;

  const mttdSamples = last28d.map((record) => {
    const first = parseDate(record.firstObservedAt);
    const detected = parseDate(record.detectedAt);
    return first !== null && detected !== null ? Math.max(0, detected - first) : null;
  });
  const mttaSamples = last28d.map((record) => {
    const detected = parseDate(record.detectedAt);
    const ack = parseDate(record.acknowledgedAt);
    return detected !== null && ack !== null ? Math.max(0, ack - detected) : null;
  });
  const mttrSamples = last28d.filter((record) => record.verification?.outcome === 'verified' && parseDate(record.resolvedAt)).map((record) => {
    const detected = parseDate(record.detectedAt);
    const resolved = parseDate(record.resolvedAt);
    return detected !== null && resolved !== null ? Math.max(0, resolved - detected) : null;
  });

  const timeliness = (samples, label) => {
    if (last28d.length === 0) return { valueMs: null, valueMinutes: null, status: 'green', reason: `no incidents detected in the last 28 days (${label}); detection coverage is reported separately` };
    if (samples.some((sample) => sample === null)) return { valueMs: null, valueMinutes: null, status: 'unavailable', reason: `${label} unavailable: incident timestamps incomplete; not treated as zero` };
    const avg = mean(samples);
    return { valueMs: avg, valueMinutes: avg === null ? null : Math.round((avg / 60000) * 100) / 100, status: 'green', reason: null };
  };
  const mttd = timeliness(mttdSamples, 'MTTD');
  if (mttd.status === 'green' && mttd.valueMinutes !== null) {
    mttd.status = mttd.valueMinutes <= 5 ? 'green' : mttd.valueMinutes <= 15 ? 'amber' : 'red';
  }
  const mtta = timeliness(mttaSamples, 'MTTA');
  if (mtta.status === 'green' && mtta.valueMinutes !== null) {
    mtta.status = mtta.valueMinutes <= 30 ? 'green' : 'red';
  }
  const mttr = timeliness(mttrSamples, 'MTTR');
  if (mttr.status === 'green' && mttr.valueMinutes !== null) {
    const p1 = last28d.filter((record) => record.severity === 'P1' && parseDate(record.resolvedAt));
    const avgHours = mttr.valueMinutes / 60;
    mttr.status = avgHours <= 4 ? 'green' : avgHours <= 12 ? 'amber' : 'red';
    if (p1.length === 0 && avgHours > 4) mttr.status = avgHours <= 24 ? 'amber' : 'red';
  }

  const rootKeys14 = new Map();
  for (const record of all) {
    const key = record.rootCauseKey;
    if (!key) continue;
    const at = parseDate(record.closedAt || record.resolvedAt || record.detectedAt);
    if (at === null || at < nowMs - 14 * 86400_000) continue;
    rootKeys14.set(key, (rootKeys14.get(key) || 0) + 1);
  }
  const recurring = [...rootKeys14.entries()].filter(([, count]) => count >= 2);
  const rootKeysPrev = new Map();
  for (const record of all) {
    const key = record.rootCauseKey;
    if (!key) continue;
    const at = parseDate(record.closedAt || record.resolvedAt || record.detectedAt);
    if (at === null || at < nowMs - 28 * 86400_000 || at >= nowMs - 14 * 86400_000) continue;
    rootKeysPrev.set(key, (rootKeysPrev.get(key) || 0) + 1);
  }
  const recurringPrev = [...rootKeysPrev.entries()].filter(([, count]) => count >= 2).length;
  const recurringStatus = recurring.length < recurringPrev ? 'green' : recurring.length > recurringPrev ? 'red' : recurring.length === 0 ? 'green' : 'amber';
  const sameRootP0P1 = recurring.some(([key]) => all.some((record) => record.rootCauseKey === key && ['P0', 'P1'].includes(record.severity) && inWindow(record.detectedAt, nowMs, 14 * 24)));

  const detectedStatus = last24.some((record) => record.severity === 'P0') || bySeverity7d.P0 > 0
    ? 'red'
    : last24.filter((record) => record.severity === 'P1').length >= 2 ? 'amber' : 'green';
  const severityStatus = bySeverityOpen.P0 > 0 || bySeverityOpen.P1 > 0 ? 'red' : bySeverityOpen.P2 > 0 ? 'amber' : 'green';
  const autonomousStatus = unverifiedClosures.length > 0 ? 'red' : autonomousResolved.length > 0 ? 'green' : last24.length === 0 ? 'green' : 'amber';
  const ownerTrendStatus = ownerInterventions.length === 0 ? 'green' : ownerInterventions28.length > ownerInterventions.length ? 'red' : 'amber';
  const openStatus = oldestOpenAgeHours > 24 && (oldestOpen?.severity === 'P0' || oldestOpen?.severity === 'P1') ? 'red' : oldestOpenAgeHours > 168 ? 'red' : oldestOpen ? 'amber' : 'green';

  return {
    total: all.length,
    detected24h: last24.length,
    detected7d: last7d.length,
    detected28d: last28d.length,
    bySeverity24h: { P0: last24.filter((r) => r.severity === 'P0').length, P1: last24.filter((r) => r.severity === 'P1').length, P2: last24.filter((r) => r.severity === 'P2').length },
    bySeverity7d,
    bySeverityOpen,
    openCount: open.length,
    openIncidents: open.map((record) => ({
      incidentId: record.incidentId,
      severity: record.severity,
      status: record.status,
      ownerAgent: record.ownerAgent,
      category: record.category,
      detectedAt: record.detectedAt,
      title: String(record.title || 'Operational incident').slice(0, 140),
    })),
    oldestOpen: oldestOpen ? { incidentId: oldestOpen.incidentId, severity: oldestOpen.severity, ageHours: Math.round(oldestOpenAgeHours * 100) / 100 } : null,
    autonomousResolved7d: autonomousResolved.length,
    ownerInterventions7d: ownerInterventions.length,
    ownerInterventions28d: ownerInterventions28.length,
    unverifiedClosures: unverifiedClosures.length,
    recurring: { current14d: recurring.length, previous14d: recurringPrev, keys: recurring.map(([key, count]) => ({ key, count })).slice(0, 10) },
    mttd, mtta, mttr,
    metrics: {
      production_incidents_detected: metric('production_incidents_detected', 'Production incidents detected', { last24h: last24.length, last7d: last7d.length }, detectedStatus, detectedStatus === 'red' ? 'P0 incident detected in window' : null),
      incidents_by_severity: metric('incidents_by_severity', 'Incidents by severity', { open: bySeverityOpen, last7d: bySeverity7d, last24h: { P0: last24.filter((r) => r.severity === 'P0').length, P1: last24.filter((r) => r.severity === 'P1').length, P2: last24.filter((r) => r.severity === 'P2').length } }, severityStatus),
      incidents_autonomously_resolved: metric('incidents_autonomously_resolved', 'Incidents autonomously resolved', { last7d: autonomousResolved.length, unverifiedClosures: unverifiedClosures.length }, autonomousStatus, unverifiedClosures.length ? 'closure without verification detected' : (last24.length && !autonomousResolved.length ? 'incidents present but none autonomously resolved yet' : null)),
      owner_interventions: metric('owner_interventions', 'Incidents requiring owner intervention', { last7d: ownerInterventions.length, last28d: ownerInterventions28.length }, ownerTrendStatus),
      open_incidents_and_age: metric('open_incidents_and_age', 'Open incidents and age', { open: open.length, bySeverity: bySeverityOpen, oldest: oldestOpen ? { incidentId: oldestOpen.incidentId, severity: oldestOpen.severity, ageHours: Math.round(oldestOpenAgeHours * 100) / 100 } : null }, openStatus),
      mttd: metric('mttd', 'Mean time to detect', { valueMinutes: mttd.valueMinutes, samples: last28d.length }, mttd.status, mttd.reason),
      mtta: metric('mtta', 'Mean time to acknowledge', { valueMinutes: mtta.valueMinutes, samples: last28d.length }, mtta.status, mtta.reason),
      mttr: metric('mttr', 'Mean time to resolve', { valueMinutes: mttr.valueMinutes, samples: mttrSamples.length, openIncidents: open.length }, mttr.status, mttr.reason),
      recurring_incidents: metric('recurring_incidents', 'Recurring incidents', { current14d: recurring.length, previous14d: recurringPrev, keys: recurring.map(([key, count]) => ({ key, count })).slice(0, 10) }, sameRootP0P1 ? 'red' : recurringStatus, sameRootP0P1 ? 'P0/P1 root cause repeated within 14 days' : null),
    },
    monitoringHealthy,
  };
}

function agentStatusFor({ agent, heartbeat, runs, now }) {
  const id = agent.id;
  const isCoordinator = id === 'coordinator' || id === 'watchdog';
  const eventDriven = agent.schedule === 'event-driven';
  const maxAge = Number(agent.heartbeatMaxAgeMinutes || 60);
  const age = heartbeat?.lastSuccessAt ? minutesSince(heartbeat.lastSuccessAt, now) : null;
  if (age !== null) {
    const status = age <= maxAge ? 'green' : age <= maxAge * 2 ? 'amber' : 'red';
    return {
      id,
      name: agent.name,
      status,
      lastSuccessAt: heartbeat.lastSuccessAt,
      lastRunId: heartbeat.lastRunId || null,
      ageMinutes: Math.round(age * 10) / 10,
      expectedEveryMinutes: maxAge,
      lastStatus: heartbeat.lastStatus || 'success',
      lastError: heartbeat.lastError || null,
      cadence: agent.schedule,
    };
  }
  if (eventDriven) {
    return {
      id,
      name: agent.name,
      status: 'idle_no_events',
      lastSuccessAt: null,
      lastRunId: null,
      ageMinutes: null,
      expectedEveryMinutes: maxAge,
      lastStatus: 'no_events_assigned',
      lastError: null,
      cadence: agent.schedule,
    };
  }
  const anyRun = runs.find((row) => (row.input?.agentId || row.result?.agentId) === id);
  if (!anyRun) {
    return {
      id,
      name: agent.name,
      status: isCoordinator ? 'red' : 'unavailable',
      lastSuccessAt: null,
      lastRunId: null,
      ageMinutes: null,
      expectedEveryMinutes: maxAge,
      lastStatus: 'never_executed',
      lastError: null,
      cadence: agent.schedule,
    };
  }
  return {
    id,
    name: agent.name,
    status: 'unavailable',
    lastSuccessAt: null,
    lastRunId: anyRun.workKey || null,
    ageMinutes: null,
    expectedEveryMinutes: maxAge,
    lastStatus: anyRun.status,
    lastError: anyRun.lastError || null,
    cadence: agent.schedule,
  };
}

export async function buildScorecard({ store, registry, policies, metricDefinitions, now = new Date(), env = process.env, extras = {} } = {}) {
  const [incidentRows, runRows, heartbeatRows, reviewRows, projectRows, healthRows, usageRows, allowanceRow, budget] = await Promise.all([
    store.list('agent_incident', { limit: 1000 }),
    store.list('agent_run', { limit: 2000 }),
    store.list('agent_heartbeat', { limit: 100 }),
    store.list('agent_review', { limit: 500 }),
    store.list('agent_change_proposal', { limit: 500 }),
    store.list('agent_health', { limit: 30 }),
    store.list('agent_usage', { limit: 1000 }),
    store.get('agent_health', 'latest:opencode_usage'),
    budgetSummary({ store, policies, now, env }),
  ]);
  const incidents = incidentRows.map((row) => ({ row, record: row.result || {} }));
  const heartbeatById = Object.fromEntries(heartbeatRows.map((row) => [row.workKey, row.result || {}]));
  const agents = [registry.coordinator, ...(registry.supportAgents || []), ...registry.agents].map((agent) => agentStatusFor({ agent, heartbeat: heartbeatById[agent.id], runs: runRows, now }));
  const scheduledAgents = agents.filter((agent) => agent.status !== 'idle_no_events');
  const availabilityStatus = worst(agents.map((agent) => {
    if (agent.status === 'green') return 'green';
    if (agent.status === 'amber') return 'amber';
    if (agent.status === 'idle_no_events') return 'green';
    return 'red';
  }));
  const agentUnavailable = agents.filter((agent) => ['red', 'unavailable'].includes(agent.status)).map((agent) => agent.id);

  const runs24h = runRows.filter((row) => inWindow(row.createdAt, now.getTime(), 24));
  const failedRuns = runs24h.filter((row) => row.status === 'failed' || ['failed', 'aborted', 'error'].includes(row.result?.status));
  const stalledRuns = runs24h.filter((row) => row.result?.error === 'stalled_run_recovered' || row.lastError === 'stalled_run_recovered');
  const failureRate = runs24h.length ? failedRuns.length / runs24h.length : 0;
  const agentFailureStatus = stalledRuns.length > 1 || failureRate > 0.2 || agentUnavailable.length ? 'red' : stalledRuns.length === 1 || failureRate >= 0.05 ? 'amber' : 'green';

  const healthByKey = Object.fromEntries(healthRows.map((row) => [row.workKey, row.result || {}]));
  const reliabilityHealth = healthByKey['latest:reliability'] || null;
  const dataHealth = healthByKey['latest:data'] || null;

  const customerFindings = reliabilityHealth?.findings || [];
  const customerIncidents = incidents.filter(({ record }) => ['production', 'customer_facing', 'database', 'release_integrity', 'rate_limit'].includes(record.category) && isOpenIncident(record));
  const probeStatuses = reliabilityHealth?.probes || [];
  const probeUnavailable = probeStatuses.filter((probe) => probe.unavailable).length;
  const probesOk = probeStatuses.filter((probe) => probe.ok).length;
  let customerStatus = 'green';
  if (!reliabilityHealth) customerStatus = 'unavailable';
  else if (customerIncidents.some(({ record }) => record.severity === 'P0' || record.severity === 'P1') || customerFindings.some((finding) => finding.severity === 'critical')) customerStatus = 'red';
  else if (probeStatuses.length && probesOk === 0) customerStatus = 'unavailable';
  else if (customerFindings.some((finding) => finding.severity === 'warning') || probeUnavailable > 0) customerStatus = 'amber';
  const customerFacing = {
    status: customerStatus,
    available: Boolean(reliabilityHealth),
    checkedAt: reliabilityHealth?.checkedAt || null,
    probes: probeStatuses.map((probe) => ({ id: probe.id, status: probe.status, ok: probe.ok, latencyMs: probe.latencyMs, edgeChallenge: probe.edgeChallenge, rateLimited1015: probe.rateLimited1015, error: probe.error })),
    releaseMarkerCommit: probeStatuses.find((probe) => probe.id === 'release-marker')?.markerCommit || null,
    findings: customerFindings,
    openIncidents: customerIncidents.length,
    latencySummary: (() => {
      const latencies = probeStatuses.filter((probe) => probe.ok).map((probe) => probe.latencyMs).sort((a, b) => a - b);
      if (!latencies.length) return { p50: null, p95: null, samples: 0 };
      const pick = (q) => latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))];
      return { p50: pick(0.5), p95: pick(0.95), samples: latencies.length };
    })(),
  };

  const dataFindings = dataHealth?.findings || [];
  const openDataIncidents = incidents.filter(({ record }) => ['workflow_failure', 'data_freshness', 'queue_backlog', 'alert_delivery', 'reconciliation', 'agent_failure'].includes(record.category) && isOpenIncident(record));
  let backgroundStatus = 'green';
  if (!dataHealth) backgroundStatus = 'unavailable';
  else if (dataFindings.some((finding) => finding.severity === 'critical') || openDataIncidents.some(({ record }) => record.severity === 'P1')) backgroundStatus = 'red';
  else if (dataFindings.some((finding) => finding.severity === 'warning') || openDataIncidents.length) backgroundStatus = 'amber';
  const backgroundProcessing = {
    status: backgroundStatus,
    available: Boolean(dataHealth),
    checkedAt: dataHealth?.checkedAt || null,
    findings: dataFindings,
    workerDatabaseMb: dataHealth?.worker?.databaseMb ?? null,
    queues: dataHealth?.worker?.queues || null,
    ppr: dataHealth?.ppr || null,
    siteIntelligence: dataHealth?.siteIntelligence || null,
    workflowFailuresObserved24h: dataHealth?.workflowFailures?.observed ?? null,
    workflowFailuresInvestigated24h: dataHealth?.workflowFailures?.investigated ?? null,
    openIncidents: openDataIncidents.length,
  };

  const credential = credentialStatus(env, policies);
  const monthUsageRows = usageRows.filter((row) => ['ok', 'invalid_output', 'error'].includes(row.result?.status) && inWindow(row.createdAt, now.getTime(), 24 * 40));
  const usage24h = monthUsageRows.filter((row) => inWindow(row.createdAt, now.getTime(), 24));
  const providerReportedCostMonth = Math.round(monthUsageRows.reduce((sum, row) => sum + Number(row.result?.providerReportedCostUsd ?? row.result?.estimatedCostUsd ?? 0), 0) * 1_000_000) / 1_000_000;
  const estimatedEquivalentCostMonth = Math.round(monthUsageRows.reduce((sum, row) => sum + Number(row.result?.estimatedEquivalentCostUsd ?? row.result?.estimatedCostUsd ?? 0), 0) * 1_000_000) / 1_000_000;
  const deepSeekCostMonth = Number(budget.month.used_cost_usd || 0);
  const deepSeekTokensMonth = Number(budget.month.used_tokens || 0);
  const dailyUseRatio = Number(budget.day.used_tokens || 0) / Math.max(1, budget.dailyTokenLimit);
  const monthlyUseRatio = deepSeekTokensMonth / Math.max(1, budget.monthlyTokenLimit);
  const costRatio = deepSeekCostMonth / Math.max(0.01, budget.monthlyCostLimitUsd);
  const maxRatio = Math.max(dailyUseRatio, monthlyUseRatio, costRatio);
  const allowance = allowanceRow?.result || {
    available: false,
    provider: credential.provider,
    reason: credential.available ? 'allowance_not_collected' : credential.reason,
    checkedAt: null,
  };
  const allowanceConfig = policies?.inference?.allowance || {};
  const softPercent = Number(allowanceConfig.softLimitPercent ?? 70);
  const hardPercent = Number(allowanceConfig.hardLimitPercent ?? 90);
  let deepseekStatus;
  let deepseekReason = null;
  if (!credential.available) {
    deepseekStatus = 'red';
    deepseekReason = `${credential.reason}: unattended inference is not active`;
  } else if (credential.provider === 'opencode') {
    if (!allowance.available) {
      deepseekStatus = 'unavailable';
      deepseekReason = `inference_allowance_unavailable: ${allowance.reason || 'not collected'}`;
    } else if (allowance.rateLimited) {
      deepseekStatus = 'red';
      deepseekReason = 'inference_allowance_rate_limited: discretionary calls skipped; no paid overflow permitted';
    } else if (Number.isFinite(Number(allowance.maxPercent)) && Number(allowance.maxPercent) >= hardPercent) {
      deepseekStatus = 'red';
      deepseekReason = `inference_allowance_hard_limit: ${allowance.maxPercent}% used; only P0/P1 incident response may invoke reasoning`;
    } else if (Number.isFinite(Number(allowance.maxPercent)) && Number(allowance.maxPercent) >= softPercent) {
      deepseekStatus = 'amber';
      deepseekReason = `inference_allowance_soft_limit: ${allowance.maxPercent}% used (${allowance.highestMeter || 'window'}); discretionary agents deferred`;
    } else {
      deepseekStatus = maxRatio >= 0.9 ? 'red' : maxRatio >= 0.7 ? 'amber' : 'green';
      if (maxRatio >= 0.7) deepseekReason = 'local inference budget approaching limit';
    }
  } else {
    deepseekStatus = maxRatio >= 0.9 ? 'red' : maxRatio >= 0.7 ? 'amber' : 'green';
    if (maxRatio >= 0.7) deepseekReason = 'local inference budget approaching limit';
  }
  const allowanceSummary = allowance.available ? {
    available: true,
    source: allowance.source || allowanceConfig.usageUrl || null,
    checkedAt: allowance.checkedAt || allowanceRow?.updatedAt || null,
    meters: {
      rolling: allowance.meters?.rolling || null,
      weekly: allowance.meters?.weekly || null,
      monthly: allowance.meters?.monthly || null,
    },
    usedPercent: allowance.maxPercent ?? null,
    remainingPercent: allowance.remainingPercent ?? null,
    highestMeter: allowance.highestMeter || null,
    resetsAt: allowance.resetsAt || null,
    rateLimited: Boolean(allowance.rateLimited),
  } : {
    available: false,
    reason: allowance.reason || 'not_collected',
    checkedAt: allowance.checkedAt || allowanceRow?.updatedAt || null,
  };
  const deepseek = {
    credentialAvailable: credential.available,
    provider: credential.provider,
    billingMode: credential.billingMode || (credential.provider === 'opencode' ? 'subscription_allowance' : 'metered_api'),
    credentialSource: credential.credentialSource || null,
    model: credential.model,
    reason: credential.reason || null,
    detail: credential.detail || null,
    allowance: allowanceSummary,
    usedAllowancePercent: allowanceSummary.usedPercent ?? null,
    remainingAllowancePercent: allowanceSummary.remainingPercent ?? null,
    allowanceResetsAt: allowanceSummary.resetsAt ?? null,
    calls24h: usage24h.length,
    callsMonth: monthUsageRows.length,
    tokens24h: usage24h.reduce((sum, row) => sum + Number(row.result?.usage?.totalTokens || 0), 0),
    tokensMonth: deepSeekTokensMonth,
    providerReportedCostUsdMonth: providerReportedCostMonth,
    estimatedEquivalentCostUsdMonth: estimatedEquivalentCostMonth,
    estimatedCostUsdMonth: Math.round(deepSeekCostMonth * 1_000_000) / 1_000_000,
    estimatedCostUsd24h: Math.round(usage24h.reduce((sum, row) => sum + Number(row.result?.estimatedCostUsd || 0), 0) * 1_000_000) / 1_000_000,
    dailyTokenLimit: budget.dailyTokenLimit,
    monthlyTokenLimit: budget.monthlyTokenLimit,
    monthlyCostLimitUsd: budget.monthlyCostLimitUsd,
    dayUsedTokens: Number(budget.day.used_tokens || 0),
    dayReservedTokens: Number(budget.day.reserved_tokens || 0),
    usageSource: 'Worker Postgres agent_budget/agent_usage ledger + OpenCode Go usage endpoint (remaining allowance where available)',
    status: deepseekStatus,
    metric: metric('deepseek_usage_and_cost', 'Inference usage, allowance and cost (DeepSeek via OpenCode Go / direct API)', {
      provider: credential.provider,
      billingMode: credential.billingMode || null,
      credentialAvailable: credential.available,
      reason: credential.reason || null,
      allowance: allowanceSummary,
      remainingAllowancePercent: allowanceSummary.remainingPercent ?? null,
      usedAllowancePercent: allowanceSummary.usedPercent ?? null,
      resetsAt: allowanceSummary.resetsAt ?? null,
      calls24h: usage24h.length,
      tokens24h: usage24h.reduce((sum, row) => sum + Number(row.result?.usage?.totalTokens || 0), 0),
      tokensMonth: deepSeekTokensMonth,
      providerReportedCostUsdMonth: providerReportedCostMonth,
      estimatedEquivalentCostUsdMonth: estimatedEquivalentCostMonth,
      estimatedCostUsdMonth: Math.round(deepSeekCostMonth * 1_000_000) / 1_000_000,
      dailyTokenLimit: budget.dailyTokenLimit,
      monthlyTokenLimit: budget.monthlyTokenLimit,
      monthlyCostLimitUsd: budget.monthlyCostLimitUsd,
    }, deepseekStatus, deepseekReason),
  };

  const cloudflare = extras.cloudflare || { available: false, reason: 'not_collected' };
  const rateLimiting = {
    available: Boolean(cloudflare.available),
    reason: cloudflare.reason || null,
    detail: cloudflare.detail || cloudflare.error || null,
    checkedAt: cloudflare.checkedAt || null,
    summary: cloudflare.available ? {
      boundedSampleRows: cloudflare.rateLimit?.boundedSampleRows ?? null,
      sampled: cloudflare.rateLimit?.sampled ?? null,
      weightedBlockedRequests: cloudflare.rateLimit?.weightedBlockedRequests ?? null,
      error1015SampleRows: cloudflare.rateLimit?.error1015SampleRows ?? null,
      http429Requests: cloudflare.http?.byStatus?.['429'] ?? null,
      http5xxRequests: Object.entries(cloudflare.http?.byStatus || {}).filter(([status]) => Number(status) >= 500).reduce((sum, [, count]) => sum + count, 0),
    } : null,
    metric: metric('rate_limiting_including_1015', 'Rate limiting including Cloudflare Error 1015', cloudflare.available ? cloudflare.rateLimit : null, cloudflare.available ? (Number(cloudflare.rateLimit?.error1015SampleRows || 0) > 2 ? 'amber' : 'green') : 'unavailable', cloudflare.available ? null : `${cloudflare.reason || 'credential_missing'}: Cloudflare rate-limit metrics unavailable, not zero`),
  };

  const freshnessStatus = !dataHealth ? 'unavailable' : dataFindings.some((finding) => finding.severity === 'critical') ? 'red' : dataFindings.some((finding) => finding.severity === 'warning') ? 'amber' : 'green';
  const dataFreshness = {
    status: freshnessStatus,
    available: Boolean(dataHealth),
    checkedAt: dataHealth?.checkedAt || null,
    ppr: dataHealth?.ppr || null,
    siteIntelligence: dataHealth?.siteIntelligence || null,
    workerDatabaseMb: dataHealth?.worker?.databaseMb ?? null,
    queues: dataHealth?.worker?.queues || null,
    findings: dataFindings,
    metric: metric('data_freshness_and_coverage', 'Data freshness and coverage', dataHealth ? {
      pprAgeHours: dataHealth?.ppr?.ageHours ?? null,
      pprLatestSaleDate: dataHealth?.ppr?.latestSaleDate ?? null,
      siteIntelligence: dataHealth?.siteIntelligence || null,
      workerDatabaseMb: dataHealth?.worker?.databaseMb ?? null,
      actionableQueues: Object.fromEntries(Object.entries(dataHealth?.worker?.queues || {}).map(([key, value]) => [key, { actionablePending: value.actionablePending, sourceBlocked: value.sourceBlocked, withError: value.withError }])),
    } : null, freshnessStatus, !dataHealth ? 'data health observation unavailable' : null),
  };

  const reviews = reviewRows.map((row) => row.result || {});
  const reviews28d = reviews.filter((review) => inWindow(review.createdAt || review.reviewedAt, now.getTime(), 672));
  const selfReviews = reviews28d.filter((review) => review.implementerAgent && review.implementerAgent === review.reviewerAgent);
  const failedReviews = reviews28d.filter((review) => review.decision === 'changes_requested' || review.decision === 'blocked');
  const passedReviews = reviews28d.filter((review) => review.decision === 'approved');
  const pendingReviews = projectRows.filter((row) => row.result?.status === 'open' && row.result?.requiresIndependentReview && !row.result?.reviewedAt);
  const unverifiedClosureCount = incidents.filter(({ record }) => (record.closedAt || record.status === 'closed') && record.verification?.outcome !== 'verified').length;
  const verificationStatus = selfReviews.length || unverifiedClosureCount ? 'red' : failedReviews.length ? 'amber' : pendingReviews.length ? 'amber' : 'green';
  const independentVerification = {
    status: verificationStatus,
    checkedAt: now.toISOString(),
    reviews28d: reviews28d.length,
    passed: passedReviews.length,
    failed: failedReviews.length,
    pending: pendingReviews.length,
    selfReviews: selfReviews.length,
    closuresWithoutVerification: unverifiedClosureCount,
    recentReviews: reviews28d.slice(0, 10).map((review) => ({
      pr: review.prNumber ?? null,
      repo: review.repo || null,
      reviewerAgent: review.reviewerAgent,
      implementerAgent: review.implementerAgent || null,
      decision: review.decision,
      independent: !review.implementerAgent || review.implementerAgent !== review.reviewerAgent,
      reviewedAt: review.reviewedAt || review.createdAt || null,
    })),
    metric: metric('independent_verification', 'Independent verification outcomes', {
      reviews28d: reviews28d.length,
      passed: passedReviews.length,
      failed: failedReviews.length,
      pending: pendingReviews.length,
      selfReviews: selfReviews.length,
      closuresWithoutVerification: unverifiedClosureCount,
    }, verificationStatus, unverifiedClosureCount ? 'closure without verification detected' : selfReviews.length ? 'implementer self-review detected' : null),
  };

  const incidentSummary = computeIncidentMetrics(incidents, now, { monitoringHealthy: availabilityStatus === 'green' });
  const remediationStatus = unverifiedClosureCount ? 'red' : failedRuns.length && failedRuns.length > passedReviews.length + 5 ? 'amber' : 'green';
  const remediation = {
    status: remediationStatus,
    autonomousResolved7d: incidentSummary.autonomousResolved7d,
    unverifiedClosures: unverifiedClosureCount,
    deploymentVerification: extras.deploymentVerification || {
      available: false,
      reason: 'private_main_sha_not_observable_without_scoped_cross_repo_token',
      publicMarkerCommit: customerFacing.releaseMarkerCommit,
      note: 'Public release marker is observed; exact match against private openlist main is not claimed.',
    },
    metric: metric('remediation_and_deployment_outcomes', 'Remediation and deployment outcomes', {
      autonomousResolved7d: incidentSummary.autonomousResolved7d,
      unverifiedClosures: unverifiedClosureCount,
      deploymentVerificationAvailable: Boolean(extras.deploymentVerification?.available),
    }, remediationStatus, unverifiedClosureCount ? 'unverified closure' : null),
  };

  const githubUsage = extras.githubUsage || { available: false, reason: 'not_collected' };
  const githubRuns24h = githubUsage.available ? Number(githubUsage.totalRuns || 0) : null;
  const githubStatus = !githubUsage.available ? 'unavailable' : githubRuns24h >= Number(policies?.monitoring?.githubActionsDailyRunAlarm || 800) ? 'red' : githubRuns24h >= Number(policies?.monitoring?.githubActionsDailyRunWarning || 400) ? 'amber' : 'green';

  const workflowFailures = dataHealth?.workflowFailures || null;
  const wfObserved = Number(workflowFailures?.observed || 0);
  const wfInvestigated = Number(workflowFailures?.investigated || 0);
  const wfRatio = wfObserved ? wfInvestigated / wfObserved : 1;
  const workflowMetricStatus = !dataHealth || workflowFailures === null ? 'unavailable' : wfRatio >= 0.95 ? 'green' : wfRatio >= 0.8 ? 'amber' : 'red';

  const agentFailureMetric = metric('agent_failures_and_stalled', 'Agent failures and stalled investigations', {
    runs24h: runs24h.length,
    failedRuns24h: failedRuns.length,
    stalledInvestigations24h: stalledRuns.length,
    failureRate: Math.round(failureRate * 1000) / 1000,
    unavailableAgents: agentUnavailable,
  }, agentFailureStatus, agentUnavailable.length ? `agent heartbeat unavailable: ${agentUnavailable.join(', ')}` : null);

  const metrics = {
    agent_availability: metric('agent_availability', 'Agent availability', { agents }, availabilityStatus, availabilityStatus !== 'green' ? `agents needing attention: ${agentUnavailable.join(', ') || agents.filter((a) => a.status === 'amber').map((a) => a.id).join(', ')}` : null),
    ...incidentSummary.metrics,
    failed_workflows_investigated: metric('failed_workflows_investigated', 'Failed workflows investigated', {
      observed24h: workflowFailures ? wfObserved : null,
      investigated24h: workflowFailures ? wfInvestigated : null,
      ratio: workflowFailures ? Math.round(wfRatio * 1000) / 1000 : null,
    }, workflowMetricStatus, workflowFailures === null ? 'workflow failure observation unavailable' : null),
    agent_failures_and_stalled: agentFailureMetric,
    remediation_and_deployment_outcomes: remediation.metric,
    deepseek_usage_and_cost: deepseek.metric,
    rate_limiting_including_1015: rateLimiting.metric,
    data_freshness_and_coverage: dataFreshness.metric,
    independent_verification: independentVerification.metric,
  };

  const metricDefs = Object.fromEntries((metricDefinitions?.metrics || []).map((entry) => [entry.id, entry]));
  for (const entry of Object.values(metrics)) {
    const definition = metricDefs[entry.id];
    if (definition) {
      entry.source = definition.source;
      entry.calculation = definition.calculation;
      entry.window = definition.window;
      entry.thresholds = definition.thresholds;
      entry.success = definition.success;
    }
  }

  const coreStatuses = [
    availabilityStatus,
    customerFacing.status,
    backgroundStatus,
    deepseekStatus,
    verificationStatus,
  ];
  const coverageGaps = Object.values(metrics).filter((entry) => entry.status === 'unavailable').map((entry) => ({ id: entry.id, reason: entry.reason || 'unavailable' }));
  let overallStatus = worst(coreStatuses);
  // Coverage gaps never make the overall status green: a core all-green result with
  // missing optional data is amber ("not fully verified"), not healthy and not a red outage.
  if (overallStatus === 'green' && coverageGaps.length > 0) overallStatus = 'amber';

  const scorecard = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    independence: metricDefinitions?.independence || 'Read-only reporting contract; never triggers investigations, recovery or production traffic.',
    overallStatus,
    coverageGaps,
    customerFacing,
    backgroundProcessing,
    agents,
    incidents: incidentSummary,
    deepseek,
    rateLimiting,
    dataFreshness,
    independentVerification,
    remediation,
    githubActions: {
      available: Boolean(githubUsage.available),
      reason: githubUsage.reason || null,
      repo: githubUsage.repo || 'danjspg/public-data-worker',
      runs24h: githubRuns24h,
      durationSampledRuns: githubUsage.available ? githubUsage.durationSampledRuns ?? null : null,
      runDurationMinutes24h: githubUsage.available ? githubUsage.totalRunDurationMinutes : null,
      agentRuns24h: githubUsage.available ? githubUsage.agentRuns : null,
      agentRunDurationMinutes24h: githubUsage.available ? githubUsage.agentRunDurationMinutes : null,
      thresholdWarningRunsPerDay: Number(policies?.monitoring?.githubActionsDailyRunWarning || 400),
      thresholdAlarmRunsPerDay: Number(policies?.monitoring?.githubActionsDailyRunAlarm || 800),
      status: githubStatus,
      note: githubUsage.note || 'Counts public-data-worker runs; standard GitHub-hosted runners on public repositories are free within public allowances. OpenList private repository Actions consumption is not readable without a scoped credential.',
    },
    controls: {
      killSwitch: extras.killSwitch || { checked: false },
      bulkProcessing: extras.bulkProcessing || { state: 'normal' },
      concurrency: policies?.concurrency || {},
      budget,
    },
    metrics,
  };
  const cleanIncidents = { ...scorecard.incidents };
  delete cleanIncidents.metrics;
  scorecard.incidents = cleanIncidents;
  return assertPublicSafe(redactObject(scorecard, { maxString: 1200, maxArray: 40, maxDepth: 9 }));
}

export function renderScorecardMarkdown(scorecard) {
  const icon = (status) => status === 'green' ? 'GREEN' : status === 'amber' ? 'AMBER' : status === 'red' ? 'RED' : 'UNAVAILABLE';
  const lines = [
    `# OpenList agent effectiveness metrics`,
    '',
    `Generated: ${scorecard.generatedAt}`,
    `Overall: **${icon(scorecard.overallStatus)}**`,
    ...(scorecard.coverageGaps?.length ? [`Coverage gaps (reported unavailable, never zero/healthy): ${scorecard.coverageGaps.map((gap) => `${gap.id} (${gap.reason})`).join('; ')}`] : []),
    '',
    'Read-only reporting contract. This report never triggers investigations, recovery, changes or production traffic.',
    '',
    `- Customer-facing reliability: **${icon(scorecard.customerFacing.status)}** (release marker: ${scorecard.customerFacing.releaseMarkerCommit || 'unavailable'})`,
    `- Background processing health: **${icon(scorecard.backgroundProcessing.status)}**`,
    `- Inference (${scorecard.deepseek.provider}${scorecard.deepseek.model ? `, ${scorecard.deepseek.model}` : ''}): **${icon(scorecard.deepseek.status)}**${scorecard.deepseek.reason ? ` (${scorecard.deepseek.reason})` : ''}`,
    `- Inference allowance: ${scorecard.deepseek.allowance?.available ? `${scorecard.deepseek.usedAllowancePercent}% used / ${scorecard.deepseek.remainingAllowancePercent}% remaining (${scorecard.deepseek.allowance.highestMeter}, resets ${scorecard.deepseek.allowance.resetsAt || 'unknown'})` : `unavailable (${scorecard.deepseek.allowance?.reason || 'not collected'})`}`,
    `- Independent verification: **${icon(scorecard.independentVerification.status)}**`,
    '',
    '## Agents',
    '',
    '| Agent | Status | Last success | Age (min) | Expected every (min) |',
    '|---|---|---|---:|---:|',
    ...scorecard.agents.map((agent) => `| ${agent.id} | ${agent.status} | ${agent.lastSuccessAt || 'never'} | ${agent.ageMinutes ?? 'n/a'} | ${agent.expectedEveryMinutes} |`),
    '',
    '## Incidents',
    '',
    `- Detected: 24h **${scorecard.incidents.detected24h}**, 7d **${scorecard.incidents.detected7d}**; by severity 7d P0 ${scorecard.incidents.bySeverity7d.P0} / P1 ${scorecard.incidents.bySeverity7d.P1} / P2 ${scorecard.incidents.bySeverity7d.P2}`,
    `- Open: **${scorecard.incidents.openCount}** (P0 ${scorecard.incidents.bySeverityOpen.P0} / P1 ${scorecard.incidents.bySeverityOpen.P1} / P2 ${scorecard.incidents.bySeverityOpen.P2}); oldest: ${scorecard.incidents.oldestOpen ? `${scorecard.incidents.oldestOpen.incidentId} ${scorecard.incidents.oldestOpen.severity} ${scorecard.incidents.oldestOpen.ageHours}h` : 'none'}`,
    `- Autonomously resolved (7d verified): **${scorecard.incidents.autonomousResolved7d}**; owner interventions 7d: **${scorecard.incidents.ownerInterventions7d}**; closures without verification: **${scorecard.incidents.unverifiedClosures}**`,
    `- MTTD ${scorecard.incidents.mttd.valueMinutes ?? 'n/a'} min / MTTA ${scorecard.incidents.mtta.valueMinutes ?? 'n/a'} min / MTTR ${scorecard.incidents.mttr.valueMinutes ?? 'n/a'} min (an unavailable value is never reported as zero)`,
    `- Recurring root causes: 14d ${scorecard.incidents.recurring.current14d} vs previous 14d ${scorecard.incidents.recurring.previous14d}`,
    '',
    '## Cost and limits',
    '',
    `- Inference calls 24h: ${scorecard.deepseek.calls24h}; tokens today: ${scorecard.deepseek.dayUsedTokens}/${scorecard.deepseek.dailyTokenLimit}; tokens month: ${scorecard.deepseek.tokensMonth}/${scorecard.deepseek.monthlyTokenLimit}; provider-reported cost month: $${scorecard.deepseek.providerReportedCostUsdMonth.toFixed(4)}; estimated equivalent month: $${scorecard.deepseek.estimatedEquivalentCostUsdMonth.toFixed(4)}; local budget cap: $${scorecard.deepseek.monthlyCostLimitUsd}`,
    `- GitHub Actions (public-data-worker, 24h): ${scorecard.githubActions.available ? `${scorecard.githubActions.runs24h} runs, ${scorecard.githubActions.runDurationMinutes24h} min elapsed; agent runs ${scorecard.githubActions.agentRuns24h}, ${scorecard.githubActions.agentRunDurationMinutes24h} min` : `unavailable (${scorecard.githubActions.reason})`}`,
    `- Cloudflare rate-limiting/1015: ${scorecard.rateLimiting.available ? JSON.stringify(scorecard.rateLimiting.summary) : `unavailable (${scorecard.rateLimiting.reason})`}`,
    `- Bulk processing control: ${scorecard.controls.bulkProcessing?.state || 'normal'}; kill switch: ${scorecard.controls.killSwitch?.enabled ? 'ENABLED' : 'not enabled'}`,
    '',
    '## Metric statuses',
    '',
    '| Metric | Status | Reason |',
    '|---|---|---|',
    ...Object.values(scorecard.metrics).map((entry) => `| ${entry.id} | ${entry.status} | ${String(entry.reason || '').replace(/\|/g, '/').slice(0, 180)} |`),
    '',
    '```json',
    JSON.stringify(scorecard, null, 2),
    '```',
    '',
  ];
  return assertPublicSafe(lines.join('\n'));
}
