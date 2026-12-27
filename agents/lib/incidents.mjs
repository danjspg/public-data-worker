import crypto from 'node:crypto';
import { redactString } from './redact.mjs';
import { sanitizeEvidence } from './untrusted.mjs';

export const OPEN_INCIDENT_STATUSES = new Set(['open', 'acknowledged', 'investigating', 'contained', 'verifying', 'watching']);
export const SEVERITY_RANK = { P0: 3, P1: 2, P2: 1, info: 0 };

export function stableFingerprint(parts) {
  return crypto.createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
}

export function incidentIdFor(fingerprint) {
  return `inc-${String(fingerprint).slice(0, 16)}`;
}

export function maxSeverity(left, right) {
  return (SEVERITY_RANK[right] || 0) > (SEVERITY_RANK[left] || 0) ? right : left;
}

export function isOpenIncident(record) {
  if (!record) return false;
  if (record.closed === true || record.closedAt) return false;
  if (record.status === 'closed' || record.status === 'resolved') return false;
  return OPEN_INCIDENT_STATUSES.has(record.status || 'open');
}

export function ownerForSignal(signal) {
  if (signal.ownerAgent) return signal.ownerAgent;
  if (signal.category === 'workflow_failure' || signal.category === 'data_freshness' || signal.category === 'queue_backlog') return 'data-workflow-operations';
  if (signal.category === 'security' || signal.category === 'quality' || signal.category === 'agent_compliance') return 'quality-security';
  if (signal.category === 'cost' || signal.category === 'performance') return 'performance-cost';
  if (signal.category === 'product') return 'product-growth';
  if (signal.category === 'agent_failure') return 'coordinator';
  return 'incident-response';
}

export async function listIncidents(store, { limit = 500 } = {}) {
  const rows = await store.list('agent_incident', { limit });
  return rows.map((row) => ({ row, record: row.result || {} }));
}

export async function getIncident(store, id) {
  const row = await store.get('agent_incident', id);
  return row?.result || null;
}

export function findActiveRelated(incidents, signal, now = new Date()) {
  const service = signal.service || signal.category || 'general';
  const dedupeGroup = signal.dedupeGroup || null;
  const windowMs = Number(signal.relatedWindowMinutes || 30) * 60_000;
  for (const { record } of incidents) {
    if (!isOpenIncident(record)) continue;
    if (signal.fingerprint && record.fingerprint === signal.fingerprint) return record;
    if (record.incidentId && record.incidentId === signal.incidentId) return record;
    if (signal.workflowRunId && record.workflowRunId === signal.workflowRunId) return record;
    const stamp = Date.parse(record.lastObservedAt || record.detectedAt || record.createdAt || 0);
    if (Number.isFinite(stamp) && now.getTime() - stamp > windowMs) continue;
    if (dedupeGroup && record.dedupeGroup && record.dedupeGroup === dedupeGroup) return record;
    if (record.service === service && record.category === (signal.category || 'production')) return record;
    if (signal.consolidateWith && (record.incidentId === signal.consolidateWith || record.fingerprint === signal.consolidateWith)) return record;
  }
  return null;
}

export async function upsertIncident({
  store,
  signal,
  now = new Date(),
  policies = null,
  actor = 'production-reliability',
}) {
  const stamp = now.toISOString();
  const existingRows = await listIncidents(store);
  const related = signal.consolidateWith || signal.fingerprint
    ? existingRows.find(({ record }) => (signal.consolidateWith && record.incidentId === signal.consolidateWith) || (signal.fingerprint && record.fingerprint === signal.fingerprint && isOpenIncident(record)))?.record
    : null;
  const activeRelated = related || findActiveRelated(existingRows, signal, now);
  const severity = signal.severity || 'P2';
  const nowIso = stamp;

  if (activeRelated) {
    const record = { ...activeRelated };
    const beforeSeverity = record.severity;
    record.severity = maxSeverity(record.severity, severity);
    record.lastObservedAt = nowIso;
    record.updatedAt = nowIso;
    record.dedupeCount = Number(record.dedupeCount || 0) + 1;
    const signalKey = signal.signalKey || signal.fingerprint || `${signal.category}:${signal.service || 'general'}`;
    record.signalKeys = [...new Set([...(record.signalKeys || []), signalKey])];
    record.evidence = sanitizeEvidence([
      ...(Array.isArray(record.evidence) ? record.evidence : []),
      { at: nowIso, agent: actor, summary: signal.title || signal.summary || 'related signal observed', evidence: signal.evidence || {} },
    ].slice(-12));
    record.timeline = [...(record.timeline || []), { at: nowIso, event: 'related_signal_observed', agent: actor, detail: redactString(signal.summary || signal.title || '').slice(0, 300) }].slice(-50);
    if (SEVERITY_RANK[record.severity] > SEVERITY_RANK[beforeSeverity]) {
      record.timeline.push({ at: nowIso, event: 'severity_raised', from: beforeSeverity, to: record.severity, agent: actor });
    }
    if (Array.isArray(signal.relatedIncidentIds)) {
      record.relatedIncidentIds = [...new Set([...(record.relatedIncidentIds || []), ...signal.relatedIncidentIds])];
    }
    await store.put('agent_incident', record.incidentId, {
      input: { fingerprint: record.fingerprint, category: record.category, service: record.service },
      result: record,
      status: 'completed',
      completedAt: stamp,
    });
    return { action: 'updated', record };
  }

  const fingerprint = signal.fingerprint || stableFingerprint({ category: signal.category || 'production', service: signal.service || 'general', signalKey: signal.signalKey || signal.title || 'signal' });
  const incidentId = signal.incidentId || incidentIdFor(fingerprint);
  const existingSameId = await store.get('agent_incident', incidentId);
  if (existingSameId && isOpenIncident(existingSameId.result)) {
    // Race-safe merge into the canonical id.
    const record = { ...existingSameId.result };
    record.severity = maxSeverity(record.severity, severity);
    record.lastObservedAt = nowIso;
    record.updatedAt = nowIso;
    record.dedupeCount = Number(record.dedupeCount || 0) + 1;
    await store.put('agent_incident', incidentId, { input: existingSameId.input, result: record, status: 'completed', completedAt: stamp });
    return { action: 'updated', record };
  }

  const ownerAgent = ownerForSignal(signal);
  const record = {
    incidentId,
    fingerprint,
    title: redactString(signal.title || 'Operational incident').slice(0, 180),
    summary: redactString(signal.summary || signal.title || '').slice(0, 500),
    category: signal.category || 'production',
    service: signal.service || 'general',
    dedupeGroup: signal.dedupeGroup || null,
    severity,
    status: signal.initialStatus || 'open',
    ownerAgent,
    detectionAgent: actor,
    signalKeys: [signal.signalKey || signal.fingerprint || `${signal.category}:${signal.service || 'general'}`],
    firstObservedAt: signal.firstObservedAt || signal.observedAt || nowIso,
    detectedAt: signal.detectedAt || nowIso,
    acknowledgedAt: signal.acknowledgedAt || (ownerAgent === 'incident-response' ? null : nowIso),
    resolvedAt: null,
    closedAt: null,
    lastObservedAt: nowIso,
    createdAt: nowIso,
    updatedAt: nowIso,
    dedupeCount: 0,
    evidence: sanitizeEvidence([{ at: nowIso, agent: actor, summary: redactString(signal.title || 'signal detected').slice(0, 180), evidence: signal.evidence || {} }]),
    evidenceSummary: redactString(signal.summary || signal.title || '').slice(0, 1000),
    customerImpact: signal.customerImpact || 'unknown',
    detectionMechanism: signal.detectionMechanism || 'deterministic_health_check',
    rootCause: null,
    rootCauseKey: null,
    resolutionMode: null,
    ownerInterventionRequired: false,
    remediation: { attempts: 0, lastAttemptAt: null, action: 'none', result: null },
    verification: { outcome: 'unverified', verifiedAt: null, method: null, evidence: null },
    preventionActions: [],
    relatedIncidentIds: signal.relatedIncidentIds || [],
    escalationDeadlineAt: signal.escalationDeadlineAt || null,
    notifiedOwnerAt: null,
    workflowRunId: signal.workflowRunId || null,
    workflowPath: signal.workflowPath || null,
    workflowName: signal.workflowName || null,
    timeline: [{ at: nowIso, event: 'incident_created', agent: actor, detail: `severity=${severity} owner=${ownerAgent}` }],
  };
  if (signal.relatedSignal) {
    record.relatedIncidentIds = [...new Set([...record.relatedIncidentIds, signal.relatedSignal])];
  }
  await store.put('agent_incident', incidentId, {
    input: { fingerprint, category: record.category, service: record.service },
    result: record,
    status: 'completed',
    completedAt: stamp,
  });
  // Record a durable remediation/assignment marker for incident-response processing.
  if (ownerAgent === 'incident-response') {
    await store.put('agent_assignment', incidentId, {
      input: { incidentId, severity, ownerAgent },
      result: { incidentId, status: 'pending', assignedAt: nowIso, severity, ownerAgent },
      status: 'completed',
      completedAt: stamp,
    });
  }
  return { action: 'created', record };
}

export async function saveIncident(store, record, now = new Date()) {
  record.updatedAt = now.toISOString();
  await store.put('agent_incident', record.incidentId, {
    input: { fingerprint: record.fingerprint, category: record.category, service: record.service },
    result: record,
    status: 'completed',
    completedAt: record.updatedAt,
  });
  return record;
}

export async function acknowledgeIncident(store, incidentId, { agent, now = new Date() } = {}) {
  const record = await getIncident(store, incidentId);
  if (!record) throw new Error(`Unknown incident ${incidentId}`);
  if (!record.acknowledgedAt) record.acknowledgedAt = now.toISOString();
  if (record.status === 'open') record.status = 'investigating';
  record.timeline = [...(record.timeline || []), { at: now.toISOString(), event: 'acknowledged', agent }].slice(-50);
  return saveIncident(store, record, now);
}

export async function appendIncidentEvent(store, incidentId, { event, agent, detail, evidence, now = new Date() }) {
  const record = await getIncident(store, incidentId);
  if (!record) throw new Error(`Unknown incident ${incidentId}`);
  record.timeline = [...(record.timeline || []), { at: now.toISOString(), event, agent, detail: redactString(detail || '').slice(0, 400) }].slice(-50);
  if (evidence) {
    record.evidence = sanitizeEvidence([...(Array.isArray(record.evidence) ? record.evidence : []), { at: now.toISOString(), agent, summary: redactString(detail || event).slice(0, 180), evidence }].slice(-12));
  }
  return saveIncident(store, record, now);
}

export async function closeIncidentWithVerification(store, incidentId, {
  verification,
  resolutionMode = 'autonomous',
  rootCause = null,
  rootCauseKey = null,
  preventionActions = [],
  agent = 'incident-response',
  now = new Date(),
} = {}) {
  if (!verification || verification.outcome !== 'verified' || !verification.method) {
    const error = new Error('Refusing to close incident without verified outcome evidence');
    error.code = 'INCIDENT_CLOSURE_UNVERIFIED';
    throw error;
  }
  const record = await getIncident(store, incidentId);
  if (!record) throw new Error(`Unknown incident ${incidentId}`);
  const stamp = now.toISOString();
  record.status = 'closed';
  record.closed = true;
  record.resolvedAt = record.resolvedAt || stamp;
  record.closedAt = stamp;
  record.resolutionMode = resolutionMode;
  record.verification = {
    outcome: 'verified',
    method: verification.method,
    verifiedAt: verification.verifiedAt || stamp,
    evidence: sanitizeEvidence(verification.evidence || {}),
  };
  if (rootCause !== null) record.rootCause = redactString(rootCause).slice(0, 1000);
  if (rootCauseKey !== null) record.rootCauseKey = String(rootCauseKey).slice(0, 120);
  if (preventionActions.length) {
    record.preventionActions = sanitizeEvidence([...(record.preventionActions || []), ...preventionActions].slice(-20));
  }
  record.timeline = [...(record.timeline || []), {
    at: stamp,
    event: 'closed_with_verification',
    agent,
    detail: `method=${verification.method} resolutionMode=${resolutionMode}`,
  }].slice(-50);
  await saveIncident(store, record, now);
  if (record.ownerAgent === 'incident-response') {
    const assignment = await store.get('agent_assignment', incidentId);
    if (assignment) {
      await store.put('agent_assignment', incidentId, {
        input: assignment.input,
        result: { ...(assignment.result || {}), status: 'completed', completedAt: stamp },
        status: 'completed',
        completedAt: stamp,
      });
    }
  }
  return record;
}

export async function markOwnerNotification(store, incidentId, { channel = 'public_redacted_issue', now = new Date() } = {}) {
  const record = await getIncident(store, incidentId);
  if (!record) throw new Error(`Unknown incident ${incidentId}`);
  record.notifiedOwnerAt = record.notifiedOwnerAt || now.toISOString();
  record.ownerInterventionRequired = true;
  record.notifications = { ...(record.notifications || {}), [channel]: now.toISOString(), consolidated: true };
  record.timeline = [...(record.timeline || []), { at: now.toISOString(), event: 'owner_notified', detail: channel }].slice(-50);
  return saveIncident(store, record, now);
}

export async function reconcileRecoveredIncidents(store, { observedKeys, now = new Date(), actor = 'production-reliability', excludeKeys = [] } = {}) {
  const incidents = await listIncidents(store);
  const closed = [];
  const excluded = new Set(excludeKeys);
  for (const { record } of incidents) {
    if (!isOpenIncident(record)) continue;
    const keys = record.signalKeys || [];
    if (!keys.length) continue;
    if (keys.some((key) => excluded.has(key) || !(observedKeys instanceof Map) || !observedKeys.has(key))) continue;
    const states = keys.map((key) => observedKeys.get(key));
    const allHealthy = states.every((state) => state && state.status === 'healthy');
    if (!allHealthy) continue;
    const lastObservedMs = Date.parse(record.lastObservedAt || record.detectedAt || 0);
    const recoveredAfter = states.every((state) => {
      const okMs = Date.parse(state.lastOkAt || 0);
      return Number.isFinite(okMs) && (!Number.isFinite(lastObservedMs) || okMs >= lastObservedMs - 60_000);
    });
    if (!recoveredAfter) continue;
    if (record.remediation?.attempts > 0 && record.remediation?.result?.verified !== true) continue;
    const closedRecord = await closeIncidentWithVerification(store, record.incidentId, {
      verification: {
        outcome: 'verified',
        method: 'deterministic_health_check_recovered',
        verifiedAt: now.toISOString(),
        evidence: {
          recoveredSignals: keys,
          lastOkAt: states.map((state) => state.lastOkAt),
          remediationAction: record.remediation?.action || 'none',
        },
      },
      resolutionMode: record.remediation?.result?.verified === true ? 'autonomous' : 'external_observed',
      rootCause: record.rootCause || 'Recovered before root cause was confirmed; recurrence review recorded.',
      rootCauseKey: record.rootCauseKey || `recovered_without_confirmed_root_cause:${record.service}`,
      preventionActions: record.preventionActions?.length ? [] : [{ action: 'review_recurrence_if_repeated_within_14_days', signalKeys: keys }],
      agent: actor,
      now,
    });
    closed.push(closedRecord);
  }
  return closed;
}

export async function consolidateRelatedIncidents(store, now = new Date()) {
  const incidents = await listIncidents(store);
  const open = incidents.filter(({ record }) => isOpenIncident(record));
  const merged = [];
  for (let i = 0; i < open.length; i += 1) {
    const primary = open[i].record;
    for (let j = i + 1; j < open.length; j += 1) {
      const secondary = open[j].record;
      if (!isOpenIncident(primary) || !isOpenIncident(secondary)) continue;
      const related = (primary.service && primary.service === secondary.service && primary.category === secondary.category)
        || (primary.dedupeGroup && primary.dedupeGroup === secondary.dedupeGroup)
        || (secondary.relatedIncidentIds || []).includes(primary.incidentId);
      if (!related) continue;
      const keep = Date.parse(primary.createdAt || 0) <= Date.parse(secondary.createdAt || 0) ? primary : secondary;
      const fold = keep === primary ? secondary : primary;
      keep.severity = maxSeverity(keep.severity, fold.severity);
      keep.signalKeys = [...new Set([...(keep.signalKeys || []), ...(fold.signalKeys || [])])];
      keep.relatedIncidentIds = [...new Set([...(keep.relatedIncidentIds || []), fold.incidentId, ...(fold.relatedIncidentIds || [])].filter((id) => id !== keep.incidentId))];
      keep.evidence = sanitizeEvidence([...(keep.evidence || []), { at: now.toISOString(), agent: 'coordinator', summary: `consolidated ${fold.incidentId}`, evidence: { consolidatedIncidentId: fold.incidentId, title: fold.title } }].slice(-12));
      keep.timeline = [...(keep.timeline || []), { at: now.toISOString(), event: 'incident_consolidated', agent: 'coordinator', detail: `absorbed ${fold.incidentId}` }].slice(-50);
      fold.status = 'closed';
      fold.closed = true;
      fold.closedAt = now.toISOString();
      fold.resolvedAt = fold.resolvedAt || now.toISOString();
      fold.verification = { outcome: 'verified', method: 'consolidated_into_parent_incident', verifiedAt: now.toISOString(), evidence: { parentIncidentId: keep.incidentId } };
      fold.resolutionMode = 'external_observed';
      fold.timeline = [...(fold.timeline || []), { at: now.toISOString(), event: 'consolidated_duplicate_closed', agent: 'coordinator', detail: `parent=${keep.incidentId}` }].slice(-50);
      fold.rootCauseKey = fold.rootCauseKey || keep.rootCauseKey || null;
      await saveIncident(store, keep, now);
      await saveIncident(store, fold, now);
      merged.push({ kept: keep.incidentId, absorbed: fold.incidentId });
    }
  }
  return merged;
}
