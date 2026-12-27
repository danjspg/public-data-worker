#!/usr/bin/env node
import { loadRegistry, loadPolicies, loadScorecardMetrics, redactErrorMessage } from './lib/config.mjs';
import { createPgStore, createMemoryStore, connectPgClient } from './lib/store.mjs';
import { readKillSwitch, readBulkControl, setControl, budgetSummary } from './lib/budget.mjs';
import { buildScorecard, renderScorecardMarkdown } from './lib/metrics.mjs';
import { listIncidents, isOpenIncident, getIncident, closeIncidentWithVerification } from './lib/incidents.mjs';
import { createReplayTask, engineeringSummary } from './lib/engineering.mjs';
import { redactString } from './lib/redact.mjs';

function parseArgs(argv) {
  const args = { action: 'status', reason: '', limit: 20, incidentId: '', verificationMethod: '', replayCase: '', taskId: '' };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--action') args.action = argv[++i];
    else if (argv[i] === '--reason') args.reason = argv[++i];
    else if (argv[i] === '--limit') args.limit = Number(argv[++i]);
    else if (argv[i] === '--incident-id') args.incidentId = argv[++i];
    else if (argv[i] === '--verification-method') args.verificationMethod = argv[++i];
    else if (argv[i] === '--replay-case') args.replayCase = argv[++i];
    else if (argv[i] === '--task-id') args.taskId = argv[++i];
    else if (argv[i] === '--help' || argv[i] === '-h') {
      console.log('Usage: node agents/control.mjs --action <status|kill|restore|pause|resume|incidents|scorecard|register|resolve-incident|create-replay-task|requeue-engineering-task|resume-engineering-task> [--incident-id ID --verification-method METHOD --reason TEXT] [--replay-case CASE --task-id ID] [--limit N]');
      process.exit(0);
    }
  }
  return args;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const registry = loadRegistry();
  const policies = loadPolicies();
  const env = process.env;
  let client = null;
  let store;
  if (String(env.AGENT_STORE || '').toLowerCase() === 'memory') {
    store = createMemoryStore();
  } else {
    if (!env.WORKER_DATABASE_URL) throw new Error('WORKER_DATABASE_URL is required');
    client = await connectPgClient(env.WORKER_DATABASE_URL);
    store = createPgStore(client);
  }
  try {
    const now = new Date();
    const killKey = policies?.killSwitch?.dbKey || 'kill_switch';
    if (args.action === 'kill') {
      await setControl(store, killKey, { enabled: true, reason: args.reason || 'manual_emergency_stop', updatedAt: now.toISOString(), updatedBy: 'operator' });
      console.log(JSON.stringify({ ok: true, action: 'kill', scope: policies?.killSwitch?.appliesTo }));
      return;
    }
    if (args.action === 'restore') {
      await setControl(store, killKey, { enabled: false, reason: args.reason || 'manual_restore', updatedAt: now.toISOString(), updatedBy: 'operator' });
      console.log(JSON.stringify({ ok: true, action: 'restore', scope: policies?.killSwitch?.appliesTo }));
      return;
    }
    if (args.action === 'pause') {
      await setControl(store, 'bulk_processing', { state: 'paused', reason: args.reason || 'manual_pause', since: now.toISOString(), updatedAt: now.toISOString(), updatedBy: 'operator' });
      console.log(JSON.stringify({ ok: true, action: 'pause' }));
      return;
    }
    if (args.action === 'resume') {
      await setControl(store, 'bulk_processing', { state: 'normal', reason: args.reason || 'manual_resume', since: now.toISOString(), updatedAt: now.toISOString(), updatedBy: 'operator' });
      console.log(JSON.stringify({ ok: true, action: 'resume' }));
      return;
    }
    if (args.action === 'resolve-incident') {
      if (!args.incidentId || !args.verificationMethod || !args.reason) throw new Error('resolve-incident requires --incident-id, --verification-method and --reason');
      const existing = await getIncident(store, args.incidentId);
      if (!existing) throw new Error(`Unknown incident ${args.incidentId}`);
      if (!isOpenIncident(existing)) {
        console.log(JSON.stringify({ ok: true, action: 'resolve-incident', alreadyClosed: true, incidentId: args.incidentId }));
        return;
      }
      const record = await closeIncidentWithVerification(store, args.incidentId, {
        verification: {
          outcome: 'verified',
          method: args.verificationMethod,
          verifiedAt: now.toISOString(),
          evidence: { reason: args.reason, verifiedBy: 'operator_control', incidentId: args.incidentId },
        },
        resolutionMode: 'external_observed',
        rootCause: existing.rootCause || args.reason,
        rootCauseKey: existing.rootCauseKey || `${args.verificationMethod}:${existing.category}:${existing.service}`,
        preventionActions: [{ action: 'correct_monitoring_rule_or_self_monitoring_boundary', detail: args.reason }],
        agent: 'operator-control',
        now,
      });
      console.log(JSON.stringify({ ok: true, action: 'resolve-incident', incidentId: record.incidentId, verification: record.verification.method, rootCauseKey: record.rootCauseKey }));
      return;
    }
    if (args.action === 'create-replay-task') {
      if (!args.replayCase) throw new Error('create-replay-task requires --replay-case');
      const outcome = await createReplayTask({ store, policies, replayCase: args.replayCase, taskId: args.taskId || null, actor: 'operator-control', now });
      console.log(JSON.stringify({ ok: true, action: 'create-replay-task', created: outcome.created, task: outcome.task, summary: engineeringSummary({ result: outcome.task }), incidentId: outcome.incident.incidentId }));
      return;
    }
    if (args.action === 'requeue-engineering-task') {
      if (!args.taskId) throw new Error('requeue-engineering-task requires --task-id');
      const row = await store.get('agent_engineering_task', args.taskId);
      if (!row) throw new Error(`Unknown engineering task ${args.taskId}`);
      const task = { ...row.result };
      const allowedStatuses = ['failed', 'validation_failed', 'scope_violation', 'running', 'awaiting_dispatch'];
      if (!allowedStatuses.includes(task.status)) throw new Error(`Engineering task status ${task.status} cannot be requeued`);
      const previousStatus = task.status;
      task.status = 'queued';
      task.requeuedFrom = previousStatus;
      task.requeuedAt = now.toISOString();
      task.requeueReason = args.reason || 'operator_requeue';
      task.operatorAssistance = [...(Array.isArray(task.operatorAssistance) ? task.operatorAssistance : []), { action: 'requeue-engineering-task', at: now.toISOString(), reason: task.requeueReason, previousStatus }];
      task.dispatch = { ...(task.dispatch || {}), lastResult: 'operator_requeued', lastReason: task.requeueReason };
      task.updatedAt = now.toISOString();
      await store.put('agent_engineering_task', args.taskId, { input: row.input, result: task, status: 'completed', completedAt: task.updatedAt });
      console.log(JSON.stringify({ ok: true, action: 'requeue-engineering-task', taskId: args.taskId, previousStatus, status: 'queued' }));
      return;
    }
    if (args.action === 'resume-engineering-task') {
      if (!args.taskId) throw new Error('resume-engineering-task requires --task-id');
      const row = await store.get('agent_engineering_task', args.taskId);
      if (!row) throw new Error(`Unknown engineering task ${args.taskId}`);
      const task = { ...row.result };
      if (!['failed', 'review_changes_requested'].includes(task.status)) throw new Error(`Only failed or review-retryable tasks can be resumed; current status ${task.status}`);
      if (!task.branchName) throw new Error('Task has no pushed branch to resume');
      const previousStatus = task.status;
      task.status = 'queued';
      task.resumeRequested = true;
      task.resumedFromStatus = previousStatus;
      task.resumeReason = args.reason || 'operator_resume_after_protected_step_failure';
      task.previousError = task.lastError || null;
      task.lastError = null;
      task.operatorAssistance = [...(Array.isArray(task.operatorAssistance) ? task.operatorAssistance : []), { action: 'resume-engineering-task', at: now.toISOString(), reason: task.resumeReason, previousStatus }];
      task.dispatch = { ...(task.dispatch || {}), lastResult: 'operator_resume_requested', lastReason: task.resumeReason };
      task.updatedAt = now.toISOString();
      await store.put('agent_engineering_task', args.taskId, { input: row.input, result: task, status: 'completed', completedAt: task.updatedAt });
      console.log(JSON.stringify({ ok: true, action: 'resume-engineering-task', taskId: args.taskId, previousStatus, status: 'queued', branch: task.branchName }));
      return;
    }
    if (args.action === 'incidents') {
      const incidents = await listIncidents(store, { limit: Math.max(1, Math.min(args.limit, 100)) });
      const summary = incidents.map(({ record }) => ({
        incidentId: record.incidentId,
        severity: record.severity,
        status: record.status,
        ownerAgent: record.ownerAgent,
        category: record.category,
        detectedAt: record.detectedAt,
        resolvedAt: record.resolvedAt || null,
        verification: record.verification?.outcome || null,
        title: record.title,
        open: isOpenIncident(record),
      }));
      console.log(JSON.stringify(summary, null, 2));
      return;
    }
    if (args.action === 'scorecard') {
      const killSwitch = await readKillSwitch({ store, policies, env });
      const bulk = await readBulkControl(store);
      const [cloudflareRow, githubUsageRow] = await Promise.all([store.get('agent_health', 'latest:cloudflare'), store.get('agent_health', 'latest:github_usage')]);
      const scorecard = await buildScorecard({
        store, registry, policies, metricDefinitions: loadScorecardMetrics(), now, env,
        extras: { cloudflare: cloudflareRow?.result || { available: false, reason: 'not_collected' }, githubUsage: githubUsageRow?.result || { available: false, reason: 'not_collected' }, killSwitch, bulkProcessing: bulk },
      });
      console.log(renderScorecardMarkdown(scorecard));
      return;
    }
    if (args.action === 'register') {
      const [incidents, runs, heartbeats, engineeringTasks] = await Promise.all([
        listIncidents(store, { limit: 100 }),
        store.list('agent_run', { limit: 50 }),
        store.list('agent_heartbeat', { limit: 50 }),
        store.list('agent_engineering_task', { limit: 50 }),
      ]);
      console.log(JSON.stringify({
        generatedAt: now.toISOString(),
        killSwitch: await readKillSwitch({ store, policies, env }),
        bulkProcessing: await readBulkControl(store),
        budget: await budgetSummary({ store, policies, now, env }),
        heartbeats: heartbeats.map((row) => ({ agentId: row.workKey, ...row.result })),
        recentRuns: runs.slice(0, 20).map((row) => ({ runId: row.workKey, agentId: row.result?.agentId, status: row.result?.status, trigger: row.result?.trigger, startedAt: row.result?.startedAt, finishedAt: row.result?.finishedAt, summary: row.result?.summary })),
        engineeringTasks: engineeringTasks.map((row) => engineeringSummary(row)),
        openIncidents: incidents.filter(({ record }) => isOpenIncident(record)).map(({ record }) => ({ incidentId: record.incidentId, severity: record.severity, status: record.status, ownerAgent: record.ownerAgent, category: record.category, service: record.service, detectedAt: record.detectedAt, title: record.title })),
      }, null, 2));
      return;
    }
    // status
    const killSwitch = await readKillSwitch({ store, policies, env });
    const bulk = await readBulkControl(store);
    const budget = await budgetSummary({ store, policies, now, env });
    const incidents = await listIncidents(store, { limit: 100 });
    const open = incidents.filter(({ record }) => isOpenIncident(record));
    console.log(JSON.stringify({
      generatedAt: now.toISOString(),
      killSwitch,
      bulkProcessing: bulk,
      budget,
      openIncidents: open.length,
      openBySeverity: { P0: open.filter(({ record }) => record.severity === 'P0').length, P1: open.filter(({ record }) => record.severity === 'P1').length, P2: open.filter(({ record }) => record.severity === 'P2').length },
    }, null, 2));
  } finally {
    if (client) await client.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(redactString(error instanceof Error ? error.message : String(error)).slice(0, 500));
  process.exit(1);
});
