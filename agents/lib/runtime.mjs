import crypto from 'node:crypto';
import { redactString } from './redact.mjs';
import { sanitizeEvidence } from './untrusted.mjs';

export function randomId(prefix = 'run') {
  return `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
}

export async function readSignalState(store, key) {
  const row = await store.get('agent_signal_state', key);
  return row?.result || {
    signalKey: key,
    status: 'unknown',
    consecutiveFailures: 0,
    failures: [],
    firstFailureAt: null,
    lastFailureAt: null,
    lastOkAt: null,
    lastUnavailableAt: null,
    lastError: null,
    updatedAt: null,
  };
}

export async function writeSignalState(store, key, state, now = new Date()) {
  const stamp = now.toISOString();
  const result = { ...state, signalKey: key, updatedAt: stamp };
  await store.put('agent_signal_state', key, {
    input: { signalKey: key },
    result,
    status: 'completed',
    completedAt: stamp,
  });
  return result;
}

export async function observeSignal(store, key, { ok, unavailable = false, error = null, now = new Date(), redThreshold = 2, windowMinutes = 30 } = {}) {
  const previous = await readSignalState(store, key);
  const stamp = now.toISOString();
  if (unavailable) {
    return writeSignalState(store, key, {
      ...previous,
      status: 'unavailable',
      lastUnavailableAt: stamp,
      lastError: error ? redactString(error).slice(0, 300) : 'unavailable',
    }, now);
  }
  if (ok) {
    return writeSignalState(store, key, {
      ...previous,
      status: 'healthy',
      consecutiveFailures: 0,
      failures: [],
      firstFailureAt: null,
      lastOkAt: stamp,
      lastError: null,
      reducedAt: previous.consecutiveFailures > 0 ? stamp : previous.reducedAt || null,
    }, now);
  }
  const cutoff = now.getTime() - Math.max(5, Number(windowMinutes) || 30) * 60_000;
  const failures = [...(previous.failures || []).filter((value) => Date.parse(value) >= cutoff), stamp].slice(-20);
  const consecutiveFailures = Number(previous.consecutiveFailures || 0) + 1;
  const status = consecutiveFailures >= redThreshold ? 'red' : 'failure';
  return writeSignalState(store, key, {
    ...previous,
    status,
    consecutiveFailures,
    failures,
    firstFailureAt: previous.firstFailureAt || stamp,
    lastFailureAt: stamp,
    lastError: error ? redactString(error).slice(0, 300) : 'failure',
  }, now);
}

export async function beginAgentRun({ store, registry, agentId, trigger = 'manual', mode = 'live', now = new Date(), env = process.env, metadata = {} }) {
  const support = (registry.supportAgents || []).find((entry) => entry.id === agentId);
  const agent = agentId === registry.coordinator.id
    ? { ...registry.coordinator, kind: 'coordinator' }
    : support ? { ...support, kind: 'support' } : registry.agents.find((entry) => entry.id === agentId);
  if (!agent) throw new Error(`Unknown agent: ${agentId}`);
  const runId = randomId(`${agentId}`);
  const lockName = `agent-run:${agentId}`;
  const lockTtl = Number(agent.maxDurationMinutes || 10) * 120;
  const claimed = await store.claimLock(lockName, runId, lockTtl);
  if (!claimed) {
    return { skipped: true, reason: 'duplicate_active_run', agentId, runId: null, agent };
  }
  const stamp = now.toISOString();
  const result = {
    runId,
    agentId,
    agentNumber: agent.number || 0,
    trigger,
    mode,
    status: 'running',
    startedAt: stamp,
    finishedAt: null,
    durationMs: null,
    model: null,
    findings: [],
    notes: [],
    metadata: sanitizeEvidence(metadata),
    error: null,
  };
  await store.put('agent_run', runId, {
    input: { agentId, trigger, mode, runId, agentKind: agent.kind || 'agent' },
    result,
    status: 'running',
    leasedAt: stamp,
    completedAt: null,
  });
  return { skipped: false, agentId, runId, agent, startedAt: now, result };
}

export async function finishAgentRun({ store, ctx, status = 'success', result = {}, summary = null, findings = [], error = null, now = new Date() }) {
  const stamp = now.toISOString();
  const durationMs = ctx.startedAt ? Math.max(0, now.getTime() - ctx.startedAt.getTime()) : null;
  const record = {
    ...(ctx.result || {}),
    ...result,
    runId: ctx.runId,
    agentId: ctx.agentId,
    status,
    finishedAt: stamp,
    durationMs,
    findings: sanitizeEvidence(findings || result.findings || []),
    summary: summary ? redactString(summary).slice(0, 1000) : null,
    error: error ? redactString(error instanceof Error ? error.message : error).slice(0, 500) : null,
  };
  await store.put('agent_run', ctx.runId, {
    input: { agentId: ctx.agentId, runId: ctx.runId },
    result: record,
    status: status === 'success' ? 'completed' : 'failed',
    lastError: record.error,
    leasedAt: null,
    completedAt: stamp,
  });
  if (status === 'success') {
    await store.put('agent_heartbeat', ctx.agentId, {
      input: { agentId: ctx.agentId },
      result: {
        agentId: ctx.agentId,
        lastSuccessAt: stamp,
        lastRunId: ctx.runId,
        lastStatus: 'success',
        trigger: record.trigger,
        durationMs,
        summary: record.summary,
      },
      status: 'completed',
      completedAt: stamp,
    });
  } else {
    const previous = await store.get('agent_heartbeat', ctx.agentId);
    await store.put('agent_heartbeat', ctx.agentId, {
      input: { agentId: ctx.agentId },
      result: {
        ...(previous?.result || { agentId: ctx.agentId }),
        lastRunId: ctx.runId,
        lastStatus: 'failed',
        lastFailureAt: stamp,
        lastError: record.error,
      },
      status: 'completed',
      completedAt: stamp,
    });
  }
  await store.releaseLock(`agent-run:${ctx.agentId}`, ctx.runId).catch(() => {});
  return record;
}

export async function saveHealthSnapshot(store, key, snapshot, now = new Date()) {
  const stamp = now.toISOString();
  await store.put('agent_health', key, {
    input: { key },
    result: { ...snapshot, snapshotAt: stamp },
    status: 'completed',
    completedAt: stamp,
  });
}
