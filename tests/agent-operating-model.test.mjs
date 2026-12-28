import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../agents/lib/store.mjs';
import { loadPolicies, loadRegistry, loadScorecardMetrics } from '../agents/lib/config.mjs';
import {
  evaluateScheduledModelGate,
  recordModelGateInvocation,
  recordModelGateSkip,
  fingerprintValue,
  budgetGovernancePolicy,
  checkWeeklyProxyBudget,
  selectModelForCall,
  applyModelEscalationLimit,
} from '../agents/lib/operating-model.mjs';
import { upsertIncident, listIncidents, getIncident, saveIncident } from '../agents/lib/incidents.mjs';
import { processIncidentQueue } from '../agents/lib/incident-response.mjs';
import { runPerformanceCostReview } from '../agents/lib/perf-cost.mjs';
import { runQualitySecurityReview } from '../agents/lib/quality-security.mjs';
import { runProductGrowthReview } from '../agents/lib/product-growth.mjs';
import { buildScorecard, renderScorecardMarkdown } from '../agents/lib/metrics.mjs';

function mockLlm(handler, { provider = 'deepseek', model = 'deepseek-chat' } = {}) {
  const calls = [];
  const status = { available: true, provider, model, reason: null };
  return {
    calls,
    status,
    available: () => status.available,
    provider,
    config: { reasoningModel: 'deepseek-reasoner' },
    async chat(options) {
      calls.push(options);
      const content = typeof handler === 'function' ? handler(options) : handler;
      return {
        content: typeof content === 'string' ? content : JSON.stringify(content),
        model: options.model || model,
        provider,
        usage: { promptTokens: 100, completionTokens: 20, totalTokens: 120 },
        costUsd: 0,
        providerCostUsd: 0,
      };
    },
  };
}

test('scheduled model gate suppresses unchanged state, respects fortnightly cadence and reacts to anomalies', async () => {
  const policies = loadPolicies();
  let clock = new Date('2026-12-28T07:00:00.000Z');
  const store = createMemoryStore({ now: () => clock });
  const fingerprintA = fingerprintValue({ state: 'a' });
  const fingerprintB = fingerprintValue({ state: 'b' });

  const first = await evaluateScheduledModelGate({ store, policies, agentId: 'performance-cost', purpose: 'daily_review', now: clock, stateFingerprint: fingerprintA });
  assert.equal(first.eligible, true);
  assert.equal(first.reason, 'first_scheduled_review');
  await recordModelGateInvocation({ store, gate: first, agentId: 'performance-cost', purpose: 'daily_review', now: clock, stateFingerprint: fingerprintA, modelStatus: 'ok' });

  clock = new Date('2026-12-29T07:00:00.000Z');
  const unchanged = await evaluateScheduledModelGate({ store, policies, agentId: 'performance-cost', purpose: 'daily_review', now: clock, stateFingerprint: fingerprintA });
  assert.equal(unchanged.eligible, false);
  assert.equal(unchanged.reason, 'unchanged_state_reused_previous_findings');
  assert.equal(unchanged.duplicatePrevented, true);
  await recordModelGateSkip({ store, gate: unchanged, agentId: 'performance-cost', purpose: 'daily_review', now: clock, reason: unchanged.reason });

  clock = new Date('2026-12-30T07:00:00.000Z');
  const offCadence = await evaluateScheduledModelGate({ store, policies, agentId: 'performance-cost', purpose: 'daily_review', now: clock, stateFingerprint: fingerprintB });
  assert.equal(offCadence.eligible, false);
  assert.equal(offCadence.reason, 'cadence_not_due');

  const anomaly = await evaluateScheduledModelGate({ store, policies, agentId: 'performance-cost', purpose: 'daily_review', now: clock, stateFingerprint: fingerprintB, anomaly: true });
  assert.equal(anomaly.eligible, true);
  assert.equal(anomaly.reason, 'anomaly_triggered');

  clock = new Date('2027-01-11T07:00:00.000Z');
  const due = await evaluateScheduledModelGate({ store, policies, agentId: 'performance-cost', purpose: 'daily_review', now: clock, stateFingerprint: fingerprintB });
  assert.equal(due.eligible, true);
  assert.equal(due.reason, 'scheduled_cadence_due_with_changed_state');
});

test('unchanged incident condition invokes the model once and reuses analysis until evidence changes', async () => {
  const policies = loadPolicies();
  let clock = new Date('2026-12-28T07:00:00.000Z');
  const store = createMemoryStore({ now: () => clock });
  await upsertIncident({
    store,
    policies,
    now: clock,
    actor: 'production-reliability',
    signal: {
      fingerprint: 'probe:homepage',
      signalKey: 'probe:homepage',
      category: 'production',
      service: 'customer_facing',
      severity: 'P1',
      title: 'Sustained failure: Homepage',
      summary: 'Homepage failed consecutive checks.',
      evidence: { probeId: 'homepage', status: 503, consecutiveFailures: 2 },
    },
  });
  const llm = mockLlm({
    analysis: { rootCause: 'Upstream origin returned 503 repeatedly.', impactAssessment: 'Customer homepage unavailable.', severityRecommendation: 'P1', containment: 'Monitor origin health.', prevention: ['Add origin probe alert.'] },
    proposedAction: { action: 'record_findings', reason: 'Evidence is sufficient for deterministic containment.' },
    confidence: 0.8,
    evidenceUsed: ['probe:homepage'],
    needsOwnerApproval: false,
  });
  const first = await processIncidentQueue({ store, policies, now: clock, llmClient: llm, instructionsText: '', env: {}, maxIncidents: 2 });
  assert.equal(llm.calls.length, 1);
  assert.equal(first.length, 1);
  assert.equal(first[0].modelInvoked, true);
  assert.equal(first[0].duplicatePrevented, false);

  clock = new Date('2026-12-28T07:20:00.000Z');
  const second = await processIncidentQueue({ store, policies, now: clock, llmClient: llm, instructionsText: '', env: {}, maxIncidents: 2 });
  assert.equal(llm.calls.length, 1, 'unchanged incident condition must not invoke the model again');
  assert.equal(second[0].modelInvoked, false);
  assert.equal(second[0].duplicatePrevented, true);
  assert.equal(second[0].modelReason, 'unchanged_condition_reused_analysis');

  const incidents = await listIncidents(store);
  const incident = await getIncident(store, incidents[0].record.incidentId);
  incident.evidence = [...(incident.evidence || []), { at: clock.toISOString(), agent: 'production-reliability', summary: 'new signal', evidence: { probeId: 'planning', status: 503 } }];
  await saveIncident(store, incident, clock);

  clock = new Date('2026-12-28T07:40:00.000Z');
  const third = await processIncidentQueue({ store, policies, now: clock, llmClient: llm, instructionsText: '', env: {}, maxIncidents: 2 });
  assert.equal(llm.calls.length, 2, 'new condition evidence may invoke the model again');
  assert.equal(third[0].modelInvoked, true);
});

test('performance/cost deterministic snapshot remains daily while model review is gated to changed state or critical anomaly', async () => {
  const policies = loadPolicies();
  let clock = new Date('2026-12-28T07:00:00.000Z');
  const store = createMemoryStore({ now: () => clock });
  const worker = { available: true, checkedAt: clock.toISOString(), databaseMb: 650, databaseBytes: 1, storage: { status: 'ok', warningMb: 900, alarmMb: 1024 }, queues: {}, checkpoints: [], sourceHealth: [] };
  const supabaseDaily = {
    available: true,
    checkedAt: clock.toISOString(),
    checks: {
      io24hLatest: { available: true, data: [{ blks_read: 100, blks_hit: 900, temp_bytes: 0 }] },
      io24hOldest: { available: true, data: [{ blks_read: 90, blks_hit: 800, temp_bytes: 0 }] },
      pressure24h: { available: true, data: [] },
      integrity: { available: true, data: { total: 100, missingSourceUrl: 0, genericArcGisSourceUrl: 0, obsoleteOrWrongSourceUrl: 0, legacyAuthorityRows: 0, baseGeogOutsideIreland: 0, baseGridIrishGrid: 0, zeroGrid: 0, contradictoryFinalGrant: 0, staleNormalizedStatus: 0 } },
      contentQueue: { available: true, data: { pending: 0, processing: 0, failed: 0 } },
      construction: { available: true, data: { active: 1 } },
      boundaryCoverage: { available: true, data: [] },
    },
  };
  const cloudflare = { available: false, reason: 'credential_missing' };
  const githubUsage = { available: true, repo: 'danjspg/public-data-worker', totalRuns: 20, totalRunDurationMinutes: 5, agentRuns: 10, agentRunDurationMinutes: 2 };
  const llm = mockLlm({
    recommendations: [{
      title: 'Reduce repeated queue polling', problem: 'Queue polling repeats unchanged work.', evidence: '20 runs observed in 24h.',
      proposedSolution: 'Check checkpoint before polling.', expectedImprovement: 'Fewer runs.', complexity: 'low',
      ongoingCost: 'none', risks: 'None known.', priority: 'P3', confidence: 0.6,
    }],
  });
  const run = (now, overrides = {}) => runPerformanceCostReview({
    store, policies, now, llmClient: llm, instructionsText: '', env: {}, fetchImpl: async () => { throw new Error('no network expected'); },
    workerHealthOverride: overrides.worker || worker,
    supabaseDailyOverride: supabaseDaily,
    cloudflareOverride: cloudflare,
    githubUsageOverride: githubUsage,
  });

  const first = await run(clock);
  assert.equal(llm.calls.length, 1);
  assert.equal(first.model.status, 'ok');

  clock = new Date('2026-12-29T07:00:00.000Z');
  const second = await run(clock);
  assert.equal(llm.calls.length, 1, 'unchanged material state must not invoke the model again');
  assert.equal(second.model.status, 'unchanged_state_reused_previous_findings');
  assert.equal(second.recommendations.length, 1, 'previous findings are reused');
  assert.equal(second.model.reusedFrom, '2026-12-28');
  assert.equal(second.runtime.duplicateInvestigationsPrevented, 1);

  clock = new Date('2026-12-30T07:00:00.000Z');
  const alarmWorker = { ...worker, checkedAt: clock.toISOString(), databaseMb: 1030, storage: { status: 'alarm', warningMb: 900, alarmMb: 1024 } };
  const third = await run(clock, { worker: alarmWorker });
  assert.equal(llm.calls.length, 2, 'critical anomaly triggers immediate model review');
  assert.equal(third.model.status, 'ok');
});

test('quality/security daily checks do not invoke the model without a new critical anomaly; weekly unchanged state reuses findings', async () => {
  const policies = loadPolicies();
  let clock = new Date('2026-12-28T06:30:00.000Z');
  const store = createMemoryStore({ now: () => clock });
  const healthyAudit = { repo: 'fixture', auditedAt: clock.toISOString(), workflowCount: 1, agentFileCount: 10, workflowsMissingPermissions: 0, findings: [], criticalCount: 0, warningCount: 0, status: 'healthy' };
  const npmAudit = { available: false, reason: 'not_enabled', status: 'unavailable' };
  const llm = mockLlm({ summary: 'No material issue found in supplied audit.', recommendations: [] });

  const daily = await runQualitySecurityReview({ store, policies, now: clock, env: {}, llmClient: llm, instructionsText: '', weekly: false, root: process.cwd(), auditOverride: healthyAudit, npmAuditOverride: npmAudit });
  assert.equal(llm.calls.length, 0, 'daily deterministic check must be zero-token without anomaly');
  assert.equal(daily.model.status, 'deterministic_check_no_actionable_change');

  const weekly = await runQualitySecurityReview({ store, policies, now: clock, env: {}, llmClient: llm, instructionsText: '', weekly: true, root: process.cwd(), auditOverride: healthyAudit, npmAuditOverride: npmAudit });
  assert.equal(llm.calls.length, 1);
  assert.equal(weekly.model.status, 'ok');

  clock = new Date('2027-01-04T06:30:00.000Z');
  const nextWeek = await runQualitySecurityReview({ store, policies, now: clock, env: {}, llmClient: llm, instructionsText: '', weekly: true, root: process.cwd(), auditOverride: healthyAudit, npmAuditOverride: npmAudit });
  assert.equal(llm.calls.length, 1, 'unchanged weekly audit reuses previous findings');
  assert.equal(nextWeek.model.status, 'unchanged_state_reused_previous_findings');
  assert.equal(nextWeek.aiReview.summary, 'No material issue found in supplied audit.');
  assert.equal(nextWeek.runtime.duplicateInvestigationsPrevented, 1);

  const criticalAudit = { ...healthyAudit, auditedAt: clock.toISOString(), findings: [{ severity: 'critical', code: 'fixture_critical', message: 'Critical fixture finding.' }], criticalCount: 1, status: 'critical' };
  const anomaly = await runQualitySecurityReview({ store, policies, now: clock, env: {}, llmClient: llm, instructionsText: '', weekly: false, root: process.cwd(), auditOverride: criticalAudit, npmAuditOverride: npmAudit });
  assert.equal(llm.calls.length, 2, 'new critical anomaly triggers immediate bounded review');
  assert.equal(anomaly.model.status, 'ok');
});

test('product/growth weekly evidence reuse avoids repeated model calls and invokes again when evidence changes', async () => {
  const policies = loadPolicies();
  let clock = new Date('2026-12-28T06:15:00.000Z');
  const store = createMemoryStore({ now: () => clock });
  const evidence = { capturedAt: '2026-12-27', sources: { gsc: { qualifyingOpportunities: 101 } }, caveats: ['fixture evidence'] };
  const sitemapSignals = { available: true, checkedAt: clock.toISOString(), sitemaps: [{ url: 'https://www.openlist.ie/sitemap.xml', status: 200, ok: true, locCount: 10, edgeChallenge: false }] };
  const llm = mockLlm({
    summary: 'Evidence-backed summary for this week.',
    assumptionsToValidate: ['Validate demand window.'],
    recommendations: [{
      problemOrOpportunity: 'Improve existing high-demand page.', supportingEvidence: '101 qualifying opportunities in 28d.',
      proposedSolution: 'Improve internal links.', expectedCustomerValue: 'Better discovery.', potentialTrafficOrRevenueImpact: 'Moderate organic clicks.',
      implementationComplexity: 'low', ongoingOperatingCost: 'low', dependenciesAndRisks: 'None known.', recommendedPriority: 'P2', confidence: 0.7,
    }],
  });
  const run = (now, evidenceOverride = evidence) => runProductGrowthReview({
    store, policies, now, llmClient: llm, instructionsText: '', env: {}, root: process.cwd(),
    fetchImpl: async () => { throw new Error('no network expected'); },
    evidenceOverride,
    sitemapSignalsOverride: { ...sitemapSignals, checkedAt: now.toISOString() },
  });

  const first = await run(clock);
  assert.equal(llm.calls.length, 1);
  assert.equal(first.status, 'complete');

  clock = new Date('2027-01-04T06:15:00.000Z');
  const second = await run(clock);
  assert.equal(llm.calls.length, 1, 'unchanged evidence/sitemap content must not invoke the model');
  assert.equal(second.status, 'reused_previous_analysis');
  assert.equal(second.model.status, 'unchanged_state_reused_previous_findings');
  assert.equal(second.recommendations.length, 1);
  assert.equal(second.runtime.duplicateInvestigationsPrevented, 1);

  const changedEvidence = { ...evidence, capturedAt: '2027-01-03', sources: { ...evidence.sources, gsc: { qualifyingOpportunities: 140 } } };
  const third = await run(clock, changedEvidence);
  assert.equal(llm.calls.length, 2, 'changed evidence invokes the weekly analysis again');
  assert.equal(third.status, 'complete');
});

test('weekly proxy budget gates discretionary scheduled analysis without blocking incident remediation', async () => {
  const policies = loadPolicies();
  const clock = new Date('2026-12-28T07:00:00.000Z');
  const store = createMemoryStore({ now: () => clock });
  const governance = budgetGovernancePolicy(policies);
  assert.equal(governance.allocation.ownerDirectedInteractive, 50);
  assert.equal(governance.allocation.autonomousEngineeringAndRemediation, 25);
  assert.equal(governance.allocation.scheduledAnalysis, 15);
  assert.equal(governance.allocation.emergencyReserve, 10);
  await store.put('agent_usage', 'usage-scheduled-over-proxy', {
    input: { agentId: 'performance-cost', purpose: 'daily_review' },
    result: { agentId: 'performance-cost', purpose: 'daily_review', status: 'ok', usage: { promptTokens: 80000, completionTokens: 20000, totalTokens: 100000 } },
    status: 'completed',
    completedAt: clock.toISOString(),
  });
  const blocked = await checkWeeklyProxyBudget({ store, policies, agentId: 'performance-cost', purpose: 'daily_review', estimateTokens: 3500, now: clock });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, 'weekly_scheduled_analysis_proxy_budget_exhausted');
  const incident = await checkWeeklyProxyBudget({ store, policies, agentId: 'incident-response', purpose: 'incident_investigation', severity: 'P1', estimateTokens: 3500, now: clock });
  assert.equal(incident.allowed, true, 'incident remediation remains governed by its own allocation/provider gates, not the scheduled-analysis stop');
});

test('model tiering keeps routine work on the economy model and bounds P0 escalation', async () => {
  const policies = loadPolicies();
  const clock = new Date('2026-12-28T07:00:00.000Z');
  const store = createMemoryStore({ now: () => clock });
  const routine = selectModelForCall({ policies, agentId: 'performance-cost', purpose: 'daily_review', severity: 'P2' });
  assert.equal(routine.tier, 'economy');
  const p1 = selectModelForCall({ policies, agentId: 'incident-response', purpose: 'incident_investigation', severity: 'P1' });
  assert.equal(p1.tier, 'economy');
  const p0 = selectModelForCall({ policies, agentId: 'incident-response', purpose: 'incident_investigation', severity: 'P0' });
  assert.equal(p0.tier, 'escalated');
  assert.equal(p0.model, 'opencode-go/deepseek-v4-pro');
  const first = await applyModelEscalationLimit({ store, modelChoice: p0, policies, now: clock });
  assert.equal(first.tier, 'escalated');
  await store.put('agent_usage', 'escalated-1', {
    input: { agentId: 'incident-response', purpose: 'incident_investigation' },
    result: { agentId: 'incident-response', purpose: 'incident_investigation', status: 'ok', modelTier: 'escalated', usage: { totalTokens: 100 } },
    status: 'completed', completedAt: clock.toISOString(),
  });
  const second = await applyModelEscalationLimit({ store, modelChoice: p0, policies, now: clock });
  assert.equal(second.tier, 'economy');
  assert.equal(second.reason, 'escalation_daily_limit_reached');
});

test('scorecard exposes compact invocation, no-op, duplicate-prevention, outcome and budget governance metrics', async () => {
  const policies = loadPolicies();
  const registry = loadRegistry();
  const now = new Date('2026-12-28T07:00:00.000Z');
  const store = createMemoryStore({ now: () => now });
  await store.put('agent_usage', 'usage-scheduled', {
    input: { agentId: 'performance-cost', purpose: 'daily_review' },
    result: { agentId: 'performance-cost', purpose: 'daily_review', status: 'ok', usage: { promptTokens: 3000, completionTokens: 500, totalTokens: 3500 } },
    status: 'completed', completedAt: now.toISOString(),
  });
  await store.put('agent_run', 'run-noop', {
    input: { agentId: 'coordinator' },
    result: { agentId: 'coordinator', status: 'success', runtime: { llmInvocations: 0, deterministicNoOp: true, duplicateInvestigationsPrevented: 2, actionableOutcomes: 0 } },
    status: 'completed', createdAt: now.toISOString(), completedAt: now.toISOString(),
  });
  await store.put('agent_health', 'latest:opencode_usage', {
    input: { key: 'latest:opencode_usage' },
    result: {
      available: true, checkedAt: now.toISOString(),
      meters: {
        rolling: { status: 'ok', percent: 20, remainingPercent: 80, resetsAt: '2026-12-28T12:00:00Z' },
        weekly: { status: 'ok', percent: 38, remainingPercent: 62, resetsAt: '2027-01-04T00:00:00Z' },
        monthly: { status: 'ok', percent: 50, remainingPercent: 50, resetsAt: '2027-01-21T18:15:09Z' },
      },
      maxPercent: 50, remainingPercent: 50, highestMeter: 'monthly', rateLimited: false,
    },
    status: 'completed', completedAt: now.toISOString(),
  });
  const scorecard = await buildScorecard({
    store, registry, policies, metricDefinitions: loadScorecardMetrics(), now,
    env: { OPENCODE_API_KEY: 'fixture-key', OPENCODE_CREDENTIAL_EXPIRES_AT: '2027-03-01T00:00:00Z' },
    extras: { cloudflare: { available: false, reason: 'credential_missing' }, githubUsage: { available: false, reason: 'not_collected' } },
  });
  const operating = scorecard.modelConsumption.operatingModel;
  assert.equal(operating.invocations.last24h, 1);
  assert.equal(operating.invocations.byAgentLast7d['performance-cost'], 1);
  assert.equal(operating.tokens.measuredLast7d, 3500);
  assert.equal(operating.deterministicNoOpRuns.last24h, 1);
  assert.equal(operating.duplicateInvestigationsPrevented.last24h, 2);
  assert.ok(operating.budgetUtilisation.scheduledAnalysisProxyPct > 0);
  const governance = scorecard.modelConsumption.budgetGovernance;
  assert.equal(governance.allocationPercent.ownerDirectedInteractive, 50);
  assert.equal(governance.allocationPercent.autonomousEngineeringAndRemediation, 25);
  assert.equal(governance.allocationPercent.scheduledAnalysis, 15);
  assert.equal(governance.allocationPercent.emergencyReserve, 10);
  assert.equal(governance.providerWeekly.available, true);
  assert.equal(governance.providerWeekly.remainingPercent, 62);
  assert.equal(governance.providerWeekly.interactiveSplitAvailable, false);
  assert.ok(scorecard.metrics.agent_operating_efficiency);
  const md = renderScorecardMarkdown(scorecard);
  assert.match(md, /Operating model \(7d\)/);
  assert.match(md, /Budget governance proxy/);
  assert.ok(md.length <= 64000, 'public scorecard must remain within the rolling issue body limit');
});
