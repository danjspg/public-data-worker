#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { loadRegistry, loadPolicies, loadScorecardMetrics, findAgent, repoPath, redactErrorMessage } from './lib/config.mjs';
import { createPgStore, createMemoryStore, connectPgClient } from './lib/store.mjs';
import { beginAgentRun, finishAgentRun } from './lib/runtime.mjs';
import { readKillSwitch, readBulkControl } from './lib/budget.mjs';
import { evaluateReliability } from './lib/reliability.mjs';
import { evaluateDataOps } from './lib/data-ops.mjs';
import { runCoordinatorCycle } from './lib/coordinator.mjs';
import { runWatchdog } from './lib/watchdog.mjs';
import { processIncidentQueue } from './lib/incident-response.mjs';
import { runPerformanceCostReview } from './lib/perf-cost.mjs';
import { runQualitySecurityReview } from './lib/quality-security.mjs';
import { runProductGrowthReview, renderProductReportMarkdown } from './lib/product-growth.mjs';
import { createInferenceClient } from './lib/llm.mjs';
import { publishScorecardIssue, publishOwnerAlerts, publishProductReportIssue, publishAgentFailureIssue } from './lib/publish.mjs';
import { renderScorecardMarkdown } from './lib/metrics.mjs';
import { assertPublicSafe, redactString } from './lib/redact.mjs';
import { envFlag } from './lib/config.mjs';

function parseArgs(argv) {
  const args = { agent: null, trigger: process.env.AGENT_TRIGGER || 'manual', mode: 'live', publish: false, publishAlerts: false, weekly: false, out: null, now: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--agent') args.agent = argv[++i];
    else if (arg === '--trigger') args.trigger = argv[++i];
    else if (arg === '--mode') args.mode = argv[++i];
    else if (arg === '--publish') args.publish = true;
    else if (arg === '--publish-alerts') args.publishAlerts = true;
    else if (arg === '--weekly') args.weekly = true;
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--now') args.now = argv[++i];
    else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node agents/run.mjs --agent <id|coordinator|watchdog> [--trigger schedule|event|manual] [--mode live] [--publish] [--weekly] [--out FILE]');
      process.exit(0);
    }
  }
  if (!args.agent) throw new Error('--agent is required');
  return args;
}

function loadInstructions(registry, agentId) {
  const agent = findAgent(registry, agentId);
  if (!agent?.instructions) return '';
  try {
    return readFileSync(repoPath(agent.instructions), 'utf8');
  } catch {
    return '';
  }
}

function summaryMarkdown(agentId, result) {
  const lines = [`## OpenList agent run — ${agentId}`, ''];
  if (result?.skipped) {
    lines.push(`Skipped: ${result.reason}`);
    return lines.join('\n');
  }
  if (result?.paused) {
    lines.push('Paused by agent kill switch. Existing production monitoring and processing are unaffected.');
    return lines.join('\n');
  }
  const safe = assertPublicSafe(result);
  lines.push(`Status: **${safe.status || 'completed'}**`);
  if (safe.trigger) lines.push(`Trigger: ${safe.trigger}`);
  if (safe.runId) lines.push(`Run: ${safe.runId}`);
  if (safe.summary) lines.push('', String(safe.summary).slice(0, 2000));
  if (Array.isArray(safe.findings) && safe.findings.length) {
    lines.push('', `Findings: ${safe.findings.length}`);
    for (const finding of safe.findings.slice(0, 12)) {
      lines.push(`- ${finding.severity || 'info'}: ${String(finding.message || finding.code || '').slice(0, 300)}`);
    }
  }
  if (safe.counts) lines.push('', `Counts: ${JSON.stringify(safe.counts)}`);
  if (safe.scorecard) {
    lines.push('', `Overall: ${safe.scorecard.overallStatus}`, `Customer-facing: ${safe.scorecard.customerFacing.status}`, `Background: ${safe.scorecard.backgroundProcessing.status}`);
  }
  lines.push('', 'Read-only report. Confidential details are stored privately in Worker Postgres; public output is redacted.');
  return lines.join('\n');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode === 'fixture') {
    const mod = await import('./fixture.mjs');
    const result = await mod.runFixtureSuite();
    console.log(JSON.stringify(result.summary, null, 2));
    if (!result.ok) process.exit(1);
    return;
  }
  const registry = loadRegistry();
  const policies = loadPolicies();
  const now = args.now ? new Date(args.now) : new Date();
  if (Number.isNaN(now.getTime())) throw new Error('Invalid --now value');
  const repo = process.env.GITHUB_REPOSITORY || 'danjspg/public-data-worker';
  const githubToken = process.env.GITHUB_TOKEN || '';
  const env = process.env;

  const agent = findAgent(registry, args.agent);
  if (!agent) throw new Error(`Unknown agent: ${args.agent}`);

  let client = null;
  let store;
  if (String(env.AGENT_STORE || '').toLowerCase() === 'memory') {
    store = createMemoryStore({ now: () => now });
  } else {
    if (!env.WORKER_DATABASE_URL) throw new Error('WORKER_DATABASE_URL is required for live agent execution');
    client = await connectPgClient(env.WORKER_DATABASE_URL);
    store = createPgStore(client);
  }

  try {
    const killSwitch = await readKillSwitch({ store, policies, env });
    if (killSwitch.enabled) {
      const previous = await store.get('agent_heartbeat', args.agent);
      await store.put('agent_heartbeat', args.agent, {
        input: { agentId: args.agent },
        result: {
          ...(previous?.result || { agentId: args.agent }),
          lastStatus: 'paused_by_kill_switch',
          lastPausedAt: now.toISOString(),
          killSwitchSource: killSwitch.source || 'policy',
        },
        status: 'completed',
        completedAt: now.toISOString(),
      });
      const paused = { paused: true, killSwitch: true, reason: 'kill_switch_enabled', agentId: args.agent };
      const md = summaryMarkdown(args.agent, paused);
      if (process.env.GITHUB_STEP_SUMMARY) {
        const { appendFileSync } = await import('node:fs');
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
      }
      if (args.out) {
        mkdirSync(dirname(args.out), { recursive: true });
        writeFileSync(args.out, JSON.stringify(paused, null, 2) + '\n');
      }
      console.log(JSON.stringify(paused));
      return;
    }

    const llmClient = createInferenceClient({ env, policies });
    const instructionsText = loadInstructions(registry, args.agent);
    const ctx = await beginAgentRun({ store, registry, agentId: args.agent, trigger: args.trigger, mode: args.mode, now, env });
    if (ctx.skipped) {
      const skipped = { skipped: true, reason: ctx.reason, agentId: args.agent };
      console.log(JSON.stringify(skipped));
      return;
    }
    let result;
    let status = 'success';
    let summary = null;
    let findings = [];
    try {
      if (args.agent === 'production-reliability') {
        const snapshot = await evaluateReliability({ store, policies, now, env });
        const createdIncidents = snapshot.incidents.filter((entry) => entry.action === 'created').length;
        const recoveredIncidents = snapshot.recoveredIncidentIds?.length || 0;
        const criticalFinding = snapshot.findings.some((finding) => finding.severity === 'critical');
        const actionableOutcomes = createdIncidents + recoveredIncidents + (criticalFinding ? 1 : 0);
        result = {
          ...snapshot, trigger: args.trigger, runId: ctx.runId, status: snapshot.status,
          runtime: {
            llmInvocations: 0,
            deterministicNoOp: actionableOutcomes === 0,
            duplicateInvestigationsPrevented: 0,
            actionableOutcomes,
          },
        };
        findings = snapshot.findings;
        summary = `Reliability snapshot: ${snapshot.probes.length} probes, ${snapshot.incidents.length} incident action(s), status ${snapshot.status}.`;
      } else if (args.agent === 'data-workflow-operations') {
        let eventFailedRun = null;
        if (args.trigger === 'workflow_run_failure' && env.GITHUB_EVENT_PATH) {
          try {
            const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
            const run = event.workflow_run;
            if (run && run.id) {
              eventFailedRun = {
                id: run.id,
                name: run.name,
                workflowPath: run.path,
                event: run.event,
                headBranch: run.head_branch,
                createdAt: run.created_at,
                updatedAt: run.updated_at,
                htmlUrl: run.html_url,
              };
            }
          } catch { /* event payload optional; collector still runs */ }
        }
        const snapshot = await evaluateDataOps({ store, policies, workerClient: client, now, env, fetchImpl: globalThis.fetch, repo, githubToken, eventFailedRun });
        const workflowFailures = snapshot.workflowFailures || {};
        const createdIncidents = (snapshot.incidents || []).filter((entry) => entry.action === 'created').length;
        const recoveredIncidents = snapshot.recoveredIncidentIds?.length || 0;
        const criticalFinding = (snapshot.findings || []).some((finding) => finding.severity === 'critical');
        const actionableOutcomes = Number(workflowFailures.investigatedThisRun || 0) + createdIncidents + recoveredIncidents + (criticalFinding ? 1 : 0);
        result = {
          ...snapshot, trigger: args.trigger, runId: ctx.runId, status: snapshot.status,
          runtime: {
            llmInvocations: 0,
            deterministicNoOp: actionableOutcomes === 0,
            duplicateInvestigationsPrevented: Number(workflowFailures.duplicateEventsPrevented || 0),
            actionableOutcomes,
          },
        };
        findings = snapshot.findings;
        summary = `Data/workflow snapshot: ${snapshot.workflowFailures?.observedThisRun ?? 0} failed workflow run(s) seen, ${snapshot.workflowFailures?.investigatedThisRun ?? 0} investigated, status ${snapshot.status}.`;
      } else if (args.agent === 'coordinator') {
        const coordinator = await runCoordinatorCycle({
          store, registry, policies, env, now, llmClient, instructionsText, githubToken, repo,
          onOwnerAlerts: (args.publish || args.publishAlerts) ? (alerts) => publishOwnerAlerts({ token: githubToken, repo, alerts, policies }) : null,
        });
        result = coordinator;
        findings = (coordinator.heartbeatFindings || []).map((finding) => ({ severity: finding.severity, message: `heartbeat ${finding.agentId} stale` }));
        summary = `Coordinator: ${coordinator.staleRunsRecovered} stale run(s) recovered, ${coordinator.heartbeatFindings?.length || 0} heartbeat finding(s), ${coordinator.mergedIncidents?.length || 0} consolidated, ${coordinator.conflicts?.length || 0} conflict(s), ${coordinator.incidentProcessing?.length || 0} incident(s) processed, ${coordinator.engineeringDispatch?.dispatched?.length || 0} engineering task(s) dispatched, ${coordinator.engineeringDispatch?.deferred?.length || 0} deferred.`;
        if (args.publish && coordinator.scorecard) {
          result.scorecardPublication = await publishScorecardIssue({ token: githubToken, repo, scorecard: coordinator.scorecard, policies });
        }
        if (args.out && coordinator.markdown) {
          mkdirSync(dirname(args.out), { recursive: true });
          writeFileSync(args.out, coordinator.markdown + '\n');
        }
      } else if (args.agent === 'watchdog') {
        const watchdog = await runWatchdog({ store, registry, policies, env, now });
        const watchdogActionable = (watchdog.findings?.length || 0) + (watchdog.staleRuns?.length || 0) + (watchdog.recoveredIncidents?.length || 0);
        result = {
          ...watchdog, trigger: args.trigger, runId: ctx.runId,
          runtime: {
            llmInvocations: 0,
            deterministicNoOp: watchdog.status === 'green' && watchdogActionable === 0,
            duplicateInvestigationsPrevented: 0,
            actionableOutcomes: watchdogActionable,
          },
        };
        findings = watchdog.findings || [];
        summary = `Watchdog status ${watchdog.status}: ${watchdog.findings.length} finding(s), ${watchdog.staleRuns.length} stale run(s), ${watchdog.recoveredIncidents.length} recovered.`;
        if (watchdog.status === 'red' && args.publish) {
          await publishAgentFailureIssue({ token: githubToken, repo, agentId: 'coordinator-or-agent-heartbeat', error: 'watchdog detected missing heartbeat or stalled agent run' }).catch(() => {});
        }
      } else if (args.agent === 'incident-response') {
        const maxIncidents = Number(policies?.operatingModel?.incidentInvestigation?.maxIncidentsPerCycle || 2);
        const processed = await processIncidentQueue({ store, policies, env, now, llmClient, instructionsText, githubToken, repo, fetchImpl: globalThis.fetch, maxIncidents });
        const llmInvocations = processed.filter((entry) => entry.modelInvoked).length;
        const duplicateInvestigationsPrevented = processed.reduce((sum, entry) => sum + (entry.duplicatePrevented ? 1 : 0), 0);
        const actionableOutcomes = processed.filter((entry) => entry.actionable || entry.modelInvoked).length;
        result = {
          processed, trigger: args.trigger, runId: ctx.runId,
          status: processed.some((entry) => entry.investigated || entry.modelInvoked) ? 'success' : 'idle',
          runtime: { llmInvocations, deterministicNoOp: llmInvocations === 0 && actionableOutcomes === 0, duplicateInvestigationsPrevented, actionableOutcomes },
        };
        summary = `Incident-response processed ${processed.length} incident(s).`;
      } else if (args.agent === 'performance-cost') {
        const report = await runPerformanceCostReview({ store, policies, env, now, llmClient, instructionsText, workerClient: client, fetchImpl: globalThis.fetch, githubToken });
        result = { report, trigger: args.trigger, runId: ctx.runId, status: report.snapshot.status, findings: report.findings, runtime: report.runtime };
        findings = report.findings;
        summary = `Performance/cost review ${report.dayKey}: status ${report.snapshot.status}, ${report.recommendations.length} recommendation(s), model ${report.model.status}.`;
        if (args.out) {
          mkdirSync(dirname(args.out), { recursive: true });
          writeFileSync(args.out, JSON.stringify(assertPublicSafe(report), null, 2) + '\n');
        }
      } else if (args.agent === 'quality-security') {
        const report = await runQualitySecurityReview({ store, policies, env, now, llmClient, instructionsText, weekly: args.weekly, root: process.cwd(), fetchImpl: globalThis.fetch });
        result = { report, trigger: args.trigger, runId: ctx.runId, status: report.audit.status, findings: report.audit.findings, runtime: report.runtime };
        findings = report.audit.findings;
        summary = `Quality/security ${args.weekly ? 'weekly' : 'daily'} review: ${report.audit.workflowCount} workflows, ${report.audit.criticalCount} critical, ${report.audit.warningCount} warnings; model ${report.model.status}.`;
        if (args.out) {
          mkdirSync(dirname(args.out), { recursive: true });
          writeFileSync(args.out, JSON.stringify(assertPublicSafe(report), null, 2) + '\n');
        }
      } else if (args.agent === 'product-growth') {
        const report = await runProductGrowthReview({ store, policies, env, now, llmClient, instructionsText, root: process.cwd(), fetchImpl: globalThis.fetch });
        const markdown = renderProductReportMarkdown(report);
        result = { report, markdown, trigger: args.trigger, runId: ctx.runId, status: report.status, findings: [], runtime: report.runtime };
        summary = `Product & growth ${report.dayKey}: status ${report.status}, ${report.recommendations.length} recommendation(s), model ${report.model.status}.`;
        if (args.publish) {
          result.issuePublication = await publishProductReportIssue({ token: githubToken, repo, report, markdown });
        }
        if (args.out) {
          mkdirSync(dirname(args.out), { recursive: true });
          writeFileSync(args.out, assertPublicSafe(markdown) + '\n');
        }
      } else {
        throw new Error(`Agent ${args.agent} has no live executor`);
      }
    } catch (error) {
      status = 'failed';
      result = { trigger: args.trigger, runId: ctx.runId, error: redactErrorMessage(error, redactString) };
      summary = `Agent run failed: ${result.error}`;
      await finishAgentRun({ store, ctx, status, result, summary, findings, error, now: new Date() });
      console.error(summary);
      process.exitCode = 1;
      return;
    }
    const finished = await finishAgentRun({ store, ctx, status, result, summary, findings, now: new Date() });
    const publicResult = assertPublicSafe({ ...(result || {}), status: finished.status, runId: finished.runId, trigger: finished.trigger, summary: finished.summary, findings: finished.findings });
    const md = summaryMarkdown(args.agent, publicResult);
    if (process.env.GITHUB_STEP_SUMMARY) {
      const { appendFileSync } = await import('node:fs');
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
    }
    if (args.out && !result?.markdown && !['performance-cost', 'quality-security', 'product-growth', 'coordinator'].includes(args.agent)) {
      mkdirSync(dirname(args.out), { recursive: true });
      writeFileSync(args.out, JSON.stringify(publicResult, null, 2) + '\n');
    }
    console.log(JSON.stringify({ ok: true, agentId: args.agent, runId: finished.runId, status: finished.status, summary: finished.summary, findings: finished.findings.length }));
  } finally {
    if (client) await client.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(redactString(error instanceof Error ? error.message : String(error)).slice(0, 500));
  process.exit(1);
});
