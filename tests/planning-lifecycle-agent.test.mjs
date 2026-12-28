import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluatePlanningLifecycleHealth, PLANNING_LIFECYCLE_THRESHOLDS } from '../agents/lib/planning-lifecycle.mjs';
import { evaluateReliability } from '../agents/lib/reliability.mjs';
import { processIncidentQueue } from '../agents/lib/incident-response.mjs';
import { listIncidents } from '../agents/lib/incidents.mjs';
import { createMemoryStore } from '../agents/lib/store.mjs';
import { loadPolicies, loadRegistry, loadScorecardMetrics } from '../agents/lib/config.mjs';
import { buildScorecard, buildPublishedScorecard, renderScorecardMarkdown } from '../agents/lib/metrics.mjs';

const now = new Date('2026-12-28T07:00:00.000Z');

function healthySnapshot(overrides = {}) {
  return {
    schemaVersion: 1,
    source: 'openlist-planning-pipeline-health',
    checkedAt: now.toISOString(),
    targetDay: '2026-12-27',
    status: 'warning',
    discovery: { completed: 31, applied: 31, total: 31, errors: 0 },
    active: {
      agile: { total: 9600, dueTotal: 8800, dueChecked: 270, dueCoverage: 0.0307, sourceBlockedDue: 1880, accessibleSourceAvailable: false, accessibleReason: 'upstream_agile_api_access_blocked' },
      eplan: { total: 7600, dueTotal: 812, dueChecked: 812, dueCoverage: 1, sourceBlockedDue: 545, accessibleDue: 267, accessibleChecked: 267, accessibleCoverage: 1, accessibleSourceAvailable: true },
    },
    popular: { active: 31, overdue: 10, urgentOverdue: 2, accessible: 21, accessibleOverdue: 0, accessibleUrgentOverdue: 0, unavailableSource: 10, unavailableSourceOverdue: 10, unavailableSourceUrgentOverdue: 2 },
    lifecycle: { checked: 770, changed: 87, updated: 87, unresolved: 0, unavailable: 0 },
    deferrals: {
      totals: { total: 4841, sourceBlocked: 4841, explained: 4841, unexplained: 0, internallyRecoverable: 0, transientUpstreamFailure: 0, upstreamSourceRestriction: 4841 },
      bySource: [{ source: 'agile', count: 4296 }, { source: 'eplan', count: 545 }],
      byErrorCategory: [{ source: 'eplan', errorCategory: 'national_arcgis_missing', classification: 'upstream_source_restriction', count: 545 }],
      byCouncilSourceError: [{ source: 'eplan', authority: 'WICKLOW', errorCategory: 'national_arcgis_missing', classification: 'upstream_source_restriction', count: 363 }],
    },
    ...overrides,
  };
}

function degradedSnapshot() {
  const base = healthySnapshot();
  return {
    ...base,
    active: {
      ...base.active,
      eplan: { ...base.active.eplan, dueChecked: 267, dueCoverage: 267 / 812, accessibleChecked: 267, accessibleCoverage: 1 },
    },
    popular: { ...base.popular, overdue: 27, accessibleOverdue: 18, accessibleUrgentOverdue: 0 },
  };
}

const probesOk = { available: true, checkedAt: now.toISOString(), probes: [], okCount: 0, failedCount: 0, challengedCount: 0 };
const supabaseOk = { available: true, checks: {} };

test('planning lifecycle evaluator splits gross and accessible coverage and enforces explicit thresholds', () => {
  const healthy = evaluatePlanningLifecycleHealth(healthySnapshot(), { now });
  assert.equal(healthy.status, 'green');
  assert.equal(healthy.eplan.grossCoverage, 1);
  assert.equal(healthy.eplan.accessibleCoverage, 1);
  assert.equal(healthy.popular.accessibleOverdue, 0);
  assert.ok(healthy.findings.some((finding) => finding.code === 'known_upstream_source_restrictions'));
  assert.equal(healthy.metric.id, 'planning_lifecycle_freshness');
  assert.equal(PLANNING_LIFECYCLE_THRESHOLDS.accessibleDueCoverageGreen, 0.95);
  assert.equal(healthy.thresholds.accessibleDueCoverageGreen, 0.95);

  const degraded = evaluatePlanningLifecycleHealth(degradedSnapshot(), { now });
  assert.equal(degraded.status, 'red');
  assert.match(degraded.reason, /popular_accessible_stale_red/);
  assert.match(degraded.findings[0].message, /18\/21 accessible popular/);

  const amberCoverage = evaluatePlanningLifecycleHealth(healthySnapshot({
    active: { ...healthySnapshot().active, eplan: { ...healthySnapshot().active.eplan, accessibleDue: 100, accessibleChecked: 80, accessibleCoverage: 0.8, dueTotal: 645, dueChecked: 80, dueCoverage: 80 / 645 } },
  }), { now });
  assert.equal(amberCoverage.status, 'amber');
  assert.match(amberCoverage.reason, /eplan_accessible_coverage_amber/);

  const redCoverage = evaluatePlanningLifecycleHealth(healthySnapshot({
    active: { ...healthySnapshot().active, eplan: { ...healthySnapshot().active.eplan, accessibleDue: 100, accessibleChecked: 60, accessibleCoverage: 0.6, dueTotal: 645, dueChecked: 60, dueCoverage: 60 / 645 } },
  }), { now });
  assert.equal(redCoverage.status, 'red');
  assert.match(redCoverage.reason, /eplan_accessible_coverage_red/);

  const avoidable = evaluatePlanningLifecycleHealth(healthySnapshot({
    deferrals: { ...healthySnapshot().deferrals, totals: { ...healthySnapshot().deferrals.totals, internallyRecoverable: 2, explained: 4841, upstreamSourceRestriction: 4839 } },
  }), { now });
  assert.equal(avoidable.status, 'red');
  assert.match(avoidable.reason, /avoidable_deferrals_red/);

  const stale = evaluatePlanningLifecycleHealth(healthySnapshot({ checkedAt: '2026-12-26T00:00:00.000Z' }), { now });
  assert.equal(stale.status, 'amber');
  assert.match(stale.reason, /stale_planning_lifecycle_monitoring_evidence/);

  assert.equal(evaluatePlanningLifecycleHealth(null, { now }).status, 'amber');
});

test('Production Reliability raises one deduplicated P1 planning lifecycle incident and closes only after verified recovery', async () => {
  const policies = loadPolicies();
  const store = createMemoryStore({ now: () => now });
  await store.put('agent_health', 'latest:planning_lifecycle', {
    input: { key: 'latest:planning_lifecycle' },
    result: degradedSnapshot(),
    status: 'completed',
    completedAt: now.toISOString(),
  });
  const first = await evaluateReliability({ store, policies, now, httpResult: probesOk, supabaseResult: supabaseOk });
  assert.ok(first.findings.some((finding) => finding.severity === 'critical' && finding.code === 'planning_lifecycle_freshness'));
  let incidents = (await listIncidents(store)).filter(({ record }) => record.service === 'planning_lifecycle');
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].record.severity, 'P1');
  assert.equal(incidents[0].record.category, 'data_freshness');
  assert.equal(incidents[0].record.ownerAgent, 'incident-response');
  assert.equal(incidents[0].record.detectionAgent, 'production-reliability');
  assert.equal(incidents[0].record.detectionMechanism, 'planning_pipeline_health_snapshot');
  assert.equal(incidents[0].record.evidence[0].evidence.eplan.accessibleCoverage, 1);
  assert.equal(incidents[0].record.evidence[0].evidence.eplan.grossCoverage, 267 / 812);

  await evaluateReliability({ store, policies, now: new Date(now.getTime() + 60_000), httpResult: probesOk, supabaseResult: supabaseOk });
  incidents = (await listIncidents(store)).filter(({ record }) => record.service === 'planning_lifecycle');
  assert.equal(incidents.length, 1, 'repeated degraded snapshots must update the same incident');
  assert.equal(incidents[0].record.dedupeCount, 1);

  const recoveredAt = new Date(now.getTime() + 120_000);
  await store.put('agent_health', 'latest:planning_lifecycle', {
    input: { key: 'latest:planning_lifecycle' },
    result: healthySnapshot({ checkedAt: recoveredAt.toISOString() }),
    status: 'completed',
    completedAt: recoveredAt.toISOString(),
  });
  await evaluateReliability({ store, policies, now: recoveredAt, httpResult: probesOk, supabaseResult: supabaseOk });
  incidents = (await listIncidents(store)).filter(({ record }) => record.service === 'planning_lifecycle');
  assert.equal(incidents[0].record.status, 'closed');
  assert.equal(incidents[0].record.verification.outcome, 'verified');
  assert.equal(incidents[0].record.verification.method, 'deterministic_health_check_recovered');
});

test('P1 planning lifecycle incident deterministically creates one guarded engineering task without duplicates', async () => {
  const policies = loadPolicies();
  const store = createMemoryStore({ now: () => now });
  await store.put('agent_health', 'latest:planning_lifecycle', {
    input: { key: 'latest:planning_lifecycle' },
    result: degradedSnapshot(),
    status: 'completed',
    completedAt: now.toISOString(),
  });
  await evaluateReliability({ store, policies, now, httpResult: probesOk, supabaseResult: supabaseOk });
  const incidents = (await listIncidents(store)).filter(({ record }) => record.service === 'planning_lifecycle');
  assert.equal(incidents.length, 1);
  const processed = await processIncidentQueue({ store, policies, now, llmClient: null, env: {}, githubToken: '', repo: 'danjspg/public-data-worker' });
  assert.equal(processed.length, 1);
  assert.equal(processed[0].investigated, true);
  const updated = (await listIncidents(store)).find(({ record }) => record.incidentId === incidents[0].record.incidentId).record;
  assert.ok(updated.investigation.engineeringTaskId);
  assert.equal(updated.ownerAgent, 'incident-response');
  assert.match(updated.investigation.engineeringTaskId, /public-data-worker|openlist/);
  const tasks = (await store.list('agent_engineering_task', { limit: 50 })).filter((row) => row.result?.incidentId === updated.incidentId);
  assert.equal(tasks.length, 1, 'one incident must create one engineering task');
  assert.equal(tasks[0].result.repo, 'danjspg/openlist');
  assert.equal(tasks[0].result.ownerAgent, 'incident-response');
  assert.equal(tasks[0].result.source, 'incident');
  assert.equal(tasks[0].result.severity, 'P1');
  // A second pass for the same incident must not duplicate the task.
  await processIncidentQueue({ store, policies, now: new Date(now.getTime() + 60_000), llmClient: null, env: {}, githubToken: '', repo: 'danjspg/public-data-worker' });
  const after = (await store.list('agent_engineering_task', { limit: 50 })).filter((row) => row.result?.incidentId === updated.incidentId);
  assert.equal(after.length, 1);
});

test('scorecard exposes planning lifecycle status, accessible metrics and machine-readable thresholds', async () => {
  const policies = loadPolicies();
  const registry = loadRegistry();
  const metricDefinitions = loadScorecardMetrics();
  const definition = metricDefinitions.metrics.find((entry) => entry.id === 'planning_lifecycle_freshness');
  assert.ok(definition);
  assert.match(definition.thresholds.green, /accessible ePlan due coverage >=95%/);
  assert.match(definition.thresholds.red, /accessible popular stale >48h >6/);

  const store = createMemoryStore({ now: () => now });
  await store.put('agent_health', 'latest:planning_lifecycle', {
    input: { key: 'latest:planning_lifecycle' },
    result: degradedSnapshot(),
    status: 'completed',
    completedAt: now.toISOString(),
  });
  const scorecard = await buildScorecard({ store, registry, policies, metricDefinitions, now, env: {}, extras: { cloudflare: { available: false, reason: 'credential_missing' }, githubUsage: { available: false, reason: 'not_collected' } } });
  assert.equal(scorecard.planningLifecycle.status, 'red');
  assert.equal(scorecard.backgroundProcessing.status, 'red');
  assert.equal(scorecard.metrics.planning_lifecycle_freshness.status, 'red');
  assert.equal(scorecard.metrics.planning_lifecycle_freshness.value.eplanGrossCoverage, 267 / 812);
  assert.equal(scorecard.metrics.planning_lifecycle_freshness.value.eplanAccessibleCoverage, 1);
  assert.equal(scorecard.metrics.planning_lifecycle_freshness.value.popularAccessibleOverdue, 18);
  const markdown = renderScorecardMarkdown(scorecard);
  assert.match(markdown, /Planning lifecycle freshness: \*\*RED\*\*/);
  assert.match(markdown, /ePlan accessible due 267\/267/);
  assert.match(markdown, /gross 267\/812/);
  const published = buildPublishedScorecard(scorecard);
  assert.equal(Object.hasOwn(published.planningLifecycle, 'metric'), false, 'published projection must not duplicate the metric object');
  assert.equal(published.planningLifecycle.eplan.accessibleCoverage, 1);
  assert.equal(published.metrics.planning_lifecycle_freshness.value.popularAccessibleOverdue, 18);
});
