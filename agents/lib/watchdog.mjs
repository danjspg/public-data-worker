import { readKillSwitch } from './budget.mjs';
import { upsertIncident, closeIncidentWithVerification, listIncidents, isOpenIncident } from './incidents.mjs';
import { minutesSince } from './config.mjs';

export async function runWatchdog({ store, registry, policies, env = process.env, now = new Date() } = {}) {
  const killSwitch = await readKillSwitch({ store, policies, env });
  if (killSwitch.enabled) {
    return { status: 'paused', killSwitch: true, findings: [], staleRuns: [], recoveredIncidents: [] };
  }
  const staleRuns = await store.markStaleRuns(Number(policies?.concurrency?.staleRunMinutes || 20));
  const heartbeatRows = await store.list('agent_heartbeat', { limit: 100 });
  const heartbeats = Object.fromEntries(heartbeatRows.map((row) => [row.workKey, row.result || {}]));
  const targets = [registry.coordinator, ...(registry.supportAgents || []), ...registry.agents].filter((agent) => agent.id !== 'watchdog' && agent.schedule !== 'event-driven');
  const findings = [];
  for (const target of targets) {
    const beat = heartbeats[target.id];
    const maxAge = Number(target.heartbeatMaxAgeMinutes || 30);
    const age = beat?.lastSuccessAt ? minutesSince(beat.lastSuccessAt, now) : null;
    if (age !== null && age <= maxAge * 2) continue;
    const severity = target.id === 'coordinator' ? 'P1' : 'P2';
    const service = `agent_heartbeat:${target.id}`;
    const result = await upsertIncident({
      store, now, policies, actor: 'watchdog',
      signal: {
        fingerprint: `agent_heartbeat:${target.id}`,
        signalKey: `heartbeat:${target.id}`,
        category: 'agent_failure',
        service,
        severity,
        title: `Watchdog: agent heartbeat missing or stale: ${target.id}`,
        summary: `Independent watchdog observed no fresh heartbeat for ${target.id} (last success ${beat?.lastSuccessAt || 'never'}, expected every ${maxAge} minutes).`,
        firstObservedAt: beat?.lastSuccessAt || now.toISOString(),
        detectedAt: now.toISOString(),
        customerImpact: 'agent_system_availability',
        evidence: { observedBy: 'watchdog', agentId: target.id, ageMinutes: age, maxAgeMinutes: maxAge, lastStatus: beat?.lastStatus || 'never' },
      },
    });
    findings.push({ agentId: target.id, severity, ageMinutes: age, incidentId: result.record.incidentId, action: result.action });
  }
  const recoveredIncidents = [];
  const incidents = await listIncidents(store, { limit: 300 });
  for (const { record } of incidents) {
    if (!isOpenIncident(record) || record.category !== 'agent_failure' || !String(record.service || '').startsWith('agent_heartbeat:')) continue;
    const agentId = String(record.service).split(':')[1];
    const beat = heartbeats[agentId];
    if (!beat?.lastSuccessAt) continue;
    const lastObserved = Date.parse(record.lastObservedAt || record.detectedAt || 0);
    if (Date.parse(beat.lastSuccessAt) < lastObserved) continue;
    const closed = await closeIncidentWithVerification(store, record.incidentId, {
      verification: { outcome: 'verified', method: 'watchdog_heartbeat_recovered', verifiedAt: now.toISOString(), evidence: { agentId, lastSuccessAt: beat.lastSuccessAt } },
      resolutionMode: 'external_observed',
      rootCause: record.rootCause || 'Agent execution resumed and heartbeat observed by independent watchdog.',
      rootCauseKey: record.rootCauseKey || `agent_heartbeat_gap:${agentId}`,
      preventionActions: record.preventionActions?.length ? [] : [{ action: 'verify_triggers_and_stall_recovery', agentId }],
      agent: 'watchdog',
      now,
    });
    recoveredIncidents.push(closed.incidentId);
  }
  const status = findings.some((finding) => finding.severity === 'P1') || staleRuns.length ? 'red' : findings.length ? 'amber' : 'green';
  return {
    status,
    killSwitch: false,
    findings,
    staleRuns: staleRuns.map((run) => ({ runKey: run.workKey, agentId: run.result?.agentId || run.input?.agentId || 'unknown' })),
    recoveredIncidents,
  };
}
