import test from 'node:test';
import assert from 'node:assert/strict';
import { loadRegistry, loadPolicies, loadScorecardMetrics } from '../agents/lib/config.mjs';
import { createMemoryStore } from '../agents/lib/store.mjs';
import {
  buildScorecard,
  buildPublishedScorecard,
  renderScorecardMarkdown,
  renderScorecardPublication,
  SCORECARD_ISSUE_BODY_LIMIT,
  SCORECARD_PUBLICATION_TARGET_CHARS,
} from '../agents/lib/metrics.mjs';
import { publishScorecardIssue } from '../agents/lib/publish.mjs';

const now = new Date('2027-01-01T00:42:00.000Z');

async function baseScorecard() {
  const store = createMemoryStore({ now: () => now });
  return buildScorecard({
    store,
    registry: loadRegistry(),
    policies: loadPolicies(),
    metricDefinitions: loadScorecardMetrics(),
    now,
    env: {},
    extras: {
      cloudflare: { available: false, reason: 'credential_missing' },
      githubUsage: { available: false, reason: 'not_collected' },
    },
  });
}

function task(index, status = 'merged') {
  return {
    taskId: `publication-task-${index}`,
    repo: 'danjspg/openlist',
    privateRepo: true,
    status,
    source: 'replay',
    isolatedReplay: true,
    severity: 'P2',
    prNumber: null,
    prUrl: null,
    reviewDecision: status === 'failed' ? null : 'approved',
    merged: status === 'merged',
    mergedToMain: false,
    recoveryVerified: status === 'merged',
    mergeEligible: status === 'merged',
    dispatchActor: 'coordinator',
    dispatchMethod: 'workflow_dispatch',
    dispatchAttempts: 1,
    dispatchResult: status === 'failed' ? 'dispatch_failed' : 'dispatched',
    deferralReason: null,
    operatorAssistanceCount: 0,
    prCreatedByRunner: true,
    lifecycleMode: 'fully_autonomous',
    updatedAt: `2026-12-${String(28 - (index % 20)).padStart(2, '0')}T03:29:18.823Z`,
  };
}

function review(index, decision = 'approved') {
  return {
    pr: null,
    repo: 'private_repository',
    privateRepo: true,
    reviewerAgent: 'quality-security',
    implementerAgent: 'incident-response',
    decision,
    independent: true,
    reviewedAt: `2026-12-${String(28 - (index % 20)).padStart(2, '0')}T03:29:15.402Z`,
  };
}

function finding(index, severity = 'warning') {
  return { severity, code: `publication_finding_${index}`, message: `Diagnostic finding ${index} for scorecard size validation`, metric: 'data_freshness_and_coverage' };
}

function inflate(scorecard, options = {}) {
  const s = structuredClone(scorecard);
  const diagnosticRows = options.diagnosticRows ?? 25;
  const taskCount = options.taskCount ?? 10;
  const reviewCount = options.reviewCount ?? 10;
  const findingCount = options.findingCount ?? 4;
  const extreme = options.extreme === true;

  s.planningLifecycle ||= {};
  s.planningLifecycle.deferrals ||= {};
  s.planningLifecycle.deferrals.byCouncilSourceError = Array.from({ length: diagnosticRows }, (_, i) => ({
    authority: `AUTHORITY_${i}`,
    source: i % 2 ? 'agile' : 'eplan',
    errorCategory: `upstream_error_${i}`,
    classification: 'upstream_source_restriction',
    count: diagnosticRows - i,
  }));
  s.planningLifecycle.deferrals.byErrorCategory = Array.from({ length: Math.max(3, Math.min(60, diagnosticRows)) }, (_, i) => ({
    source: i % 2 ? 'agile' : 'eplan',
    errorCategory: `category_${i}`,
    classification: 'upstream_source_restriction',
    count: diagnosticRows - i,
  }));
  s.planningLifecycle.deferrals.bySource = Array.from({ length: Math.max(3, Math.min(30, diagnosticRows)) }, (_, i) => ({
    source: `source_${i}`,
    count: diagnosticRows - i,
  }));
  s.engineering ||= {};
  s.engineering.recentTasks = Array.from({ length: taskCount }, (_, i) => task(i, i === taskCount - 1 ? 'failed' : 'merged'));
  s.independentVerification ||= {};
  s.independentVerification.recentReviews = Array.from({ length: reviewCount }, (_, i) => review(i, i === reviewCount - 1 ? 'changes_requested' : 'approved'));
  s.customerFacing ||= {};
  s.customerFacing.findings = Array.from({ length: findingCount }, (_, i) => finding(i, i === findingCount - 1 ? 'critical' : 'warning'));
  s.customerFacing.probes = Array.from({ length: options.probeCount ?? 5 }, (_, i) => ({
    id: i === (options.probeCount ?? 5) - 1 ? 'release-marker' : `probe_${i}`,
    status: 'ok',
    ok: true,
    latencyMs: 100,
    edgeChallenge: false,
    rateLimited1015: false,
    error: null,
  }));
  s.backgroundProcessing ||= {};
  s.backgroundProcessing.findings = Array.from({ length: findingCount }, (_, i) => finding(i, i === findingCount - 1 ? 'critical' : 'warning'));
  s.dataFreshness ||= {};
  s.dataFreshness.findings = Array.from({ length: findingCount }, (_, i) => finding(i, i === findingCount - 1 ? 'critical' : 'warning'));
  s.planningLifecycle.findings = Array.from({ length: Math.max(1, Math.min(20, findingCount)) }, (_, i) => ({ severity: 'warning', code: `planning_finding_${i}` }));
  s.incidents ||= {};
  s.incidents.openIncidents = Array.from({ length: options.openIncidentCount ?? 5 }, (_, i) => ({
    incidentId: `inc-${i}`,
    severity: i === (options.openIncidentCount ?? 5) - 1 ? 'P0' : 'P2',
    status: 'open',
    ownerAgent: 'incident-response',
    category: 'production',
    detectedAt: now.toISOString(),
    title: `Open incident ${i}`,
  }));
  s.incidents.recurring ||= {};
  s.incidents.recurring.keys = Array.from({ length: options.recurringCount ?? 4 }, (_, i) => ({ key: `root_${i}`, count: i + 2 }));
  s.monitoringBlindSpots ||= {};
  const blindSpotCount = options.blindSpotCount ?? 4;
  s.monitoringBlindSpots.spots = Array.from({ length: blindSpotCount }, (_, i) => ({
    id: i === blindSpotCount - 1 ? 'critical_blind_spot' : `blind_spot_${i}`,
    status: i === blindSpotCount - 1 ? 'open' : 'partial',
    reason: 'validation blind spot',
    mitigation: 'owner review',
  }));
  s.monitoringBlindSpots.count = s.monitoringBlindSpots.spots.length;
  s.modelConsumption ||= {};
  s.modelConsumption.operatingModel ||= {};
  s.modelConsumption.operatingModel.invocations ||= {};
  s.modelConsumption.operatingModel.invocations.byAgentLast7d = Object.fromEntries(
    Array.from({ length: options.agentCount ?? 6 }, (_, i) => [`agent_${i}`, i === (options.agentCount ?? 6) - 1 ? 999 : i]),
  );
  s.modelConsumption.byAgent = Object.fromEntries(
    Array.from({ length: options.agentCount ?? 6 }, (_, i) => [`agent_${i}`, {
      calls: i,
      invocations24h: i,
      invocations7d: i,
      tokens24h: i * 10,
      tokens7d: i * 10,
      tokensMonth: i === (options.agentCount ?? 6) - 1 ? 999999 : i * 10,
      providerReportedCostUsdMonth: 0,
      estimatedEquivalentCostUsdMonth: 0,
    }]),
  );
  s.modelConsumption.budgetGovernance ||= {};
  s.modelConsumption.budgetGovernance.limitations = Array.from({ length: options.limitationCount ?? 4 }, (_, i) => `Limitation ${i}: local proxy ledger is not the shared provider subscription allowance.`);
  s.observationBaseline ||= {};
  s.observationBaseline.operatingModel ||= {};
  s.observationBaseline.operatingModel.metrics = Array.from({ length: options.operatingMetricCount ?? 4 }, (_, i) => `metric_${i}`);
  s.rateLimiting ||= {};
  s.rateLimiting.summary ||= {};
  s.rateLimiting.summary.mostAffectedRoutes = Array.from({ length: options.routeCount ?? 8 }, (_, i) => ({ route: `/route-${i}`, requests: i + 1 }));
  s.backgroundProcessing.queues = Object.fromEntries(
    Array.from({ length: options.queueCount ?? 5 }, (_, i) => [`queue_${i}`, { actionablePending: 0, sourceBlocked: 0, withError: 0 }]),
  );
  if (options.queueCount) {
    s.backgroundProcessing.queues.z_error_queue = { actionablePending: 1, sourceBlocked: 0, withError: 1 };
    s.dataFreshness.queues = structuredClone(s.backgroundProcessing.queues);
  }
  if (extreme) {
    s.modelConsumption.attributionNote = 'verbose diagnostic '.repeat(2500);
    s.deepseek = { ...s.deepseek, detail: 'x'.repeat(50000) };
    s.extraDiagnostics = Array.from({ length: 500 }, (_, i) => ({ id: i, detail: 'diagnostic '.repeat(20) }));
  }
  return s;
}

function parsePublished(markdown) {
  const start = markdown.indexOf('```json');
  const end = markdown.lastIndexOf('```');
  assert.ok(start > 0 && end > start, 'scorecard must contain one fenced JSON block');
  assert.equal(markdown.slice(end).trim(), '```');
  return JSON.parse(markdown.slice(start + 7, end).trim());
}

const REQUIRED_TOP_LEVEL = [
  'schemaVersion', 'generatedAt', 'overallStatus', 'coverageGaps', 'customerFacing',
  'backgroundProcessing', 'agents', 'incidents', 'deepseek', 'modelConsumption',
  'engineering', 'releaseVerification', 'observationBaseline', 'rateLimiting',
  'propertyBoundaries', 'zoningArchive', 'planningMapArchive', 'planningLifecycle',
  'dataFreshness', 'independentVerification', 'remediation', 'monitoringBlindSpots',
  'githubActions', 'controls', 'metrics',
];

test('normal scorecard publication stays complete, machine-readable and uncompacted', async () => {
  const scorecard = await baseScorecard();
  const { markdown, published, publication } = renderScorecardPublication(scorecard);
  assert.ok(markdown.length <= SCORECARD_PUBLICATION_TARGET_CHARS);
  assert.equal(publication.renderedChars, markdown.length);
  assert.equal(publication.compaction.applied, false);
  assert.equal(publication.compaction.level, 0);
  assert.equal(publication.detailedEvidence.storage, 'work_items agent_metrics');
  assert.ok(publication.detailedEvidence.keys.includes('latest'));
  const parsed = parsePublished(markdown);
  assert.equal(parsed.metricDefinitionsRef, 'agents/scorecard-metrics.json');
  for (const key of REQUIRED_TOP_LEVEL) assert.ok(Object.hasOwn(parsed, key), `missing top-level ${key}`);
  for (const section of ['deepseek', 'engineering', 'rateLimiting', 'independentVerification', 'remediation']) {
    assert.equal(Object.hasOwn(parsed[section], 'metric'), false, `published ${section} must not duplicate the metric object`);
  }
  for (const key of ['agent_availability', 'agent_failures_and_stalled', 'data_freshness_and_coverage', 'planning_lifecycle_freshness']) {
    assert.ok(parsed.metrics[key].value !== undefined, `${key}.value must be retained for the Morning Scorecard`);
  }
  assert.ok(parsed.metrics.agent_availability.value.agents.length > 0);
  assert.equal(parsed.overallStatus, scorecard.overallStatus);
  assert.equal(buildPublishedScorecard(scorecard).overallStatus, scorecard.overallStatus);
});

test('oversized scorecard publication compacts diagnostics explicitly with headroom and remains deterministic', async () => {
  const base = await baseScorecard();
  const scorecard = inflate(base, {
    diagnosticRows: 120,
    taskCount: 30,
    reviewCount: 30,
    findingCount: 30,
    probeCount: 25,
    openIncidentCount: 25,
    blindSpotCount: 20,
    recurringCount: 20,
    agentCount: 30,
    queueCount: 30,
    routeCount: 24,
    limitationCount: 12,
    operatingMetricCount: 30,
  });
  const first = renderScorecardPublication(scorecard);
  const second = renderScorecardPublication(scorecard);
  assert.equal(first.markdown, second.markdown, 'compaction must be deterministic');
  assert.ok(first.markdown.length <= SCORECARD_PUBLICATION_TARGET_CHARS);
  assert.ok(first.markdown.length <= SCORECARD_ISSUE_BODY_LIMIT - 4000);
  assert.equal(first.publication.compaction.applied, true);
  assert.ok(first.publication.compaction.level >= 1);
  assert.equal(first.publication.renderedChars, first.markdown.length);
  assert.ok(first.publication.compaction.actions.some((action) => action.path === 'planningLifecycle.deferrals.byCouncilSourceError'));
  assert.match(first.markdown, /Publication: \*\*COMPACTED\*\* at level/);
  const parsed = parsePublished(first.markdown);
  assert.equal(parsed.publication.renderedChars, first.markdown.length);
  assert.equal(parsed.publication.compaction.applied, true);
  assert.ok(parsed.planningLifecycle.deferrals.byCouncilSourceErrorTotal >= parsed.planningLifecycle.deferrals.byCouncilSourceError.length);
  assert.ok(parsed.planningLifecycle.deferrals.byCouncilSourceErrorOmitted > 0);
  assert.ok(parsed.planningLifecycle.deferrals.byCouncilSourceError.length <= 12);
  for (const key of REQUIRED_TOP_LEVEL) assert.ok(Object.hasOwn(parsed, key), `missing top-level ${key}`);
  for (const key of ['agent_availability', 'agent_failures_and_stalled', 'data_freshness_and_coverage', 'planning_lifecycle_freshness']) {
    assert.ok(parsed.metrics[key].value !== undefined, `${key}.value must survive compaction`);
  }
  assert.equal(parsed.incidents.detected24h, base.incidents.detected24h);
  assert.equal(scorecard.planningLifecycle.deferrals.byCouncilSourceError.length, 120, 'publication must not mutate the full scorecard');
});

test('extreme-growth scorecard publication stays bounded, keeps critical findings/alerts and records omissions', async () => {
  const base = await baseScorecard();
  const scorecard = inflate(base, {
    extreme: true,
    diagnosticRows: 600,
    taskCount: 200,
    reviewCount: 200,
    findingCount: 150,
    probeCount: 120,
    openIncidentCount: 120,
    blindSpotCount: 120,
    recurringCount: 120,
    agentCount: 150,
    queueCount: 150,
    routeCount: 120,
    limitationCount: 80,
    operatingMetricCount: 120,
  });
  const { markdown, published, publication } = renderScorecardPublication(scorecard);
  assert.ok(markdown.length <= SCORECARD_PUBLICATION_TARGET_CHARS);
  assert.equal(publication.renderedChars, markdown.length);
  assert.equal(publication.compaction.applied, true);
  assert.ok(publication.compaction.actions.length > 0);
  assert.ok(publication.compaction.actions.some((action) => action.path === 'verbose_diagnostic_strings'));
  assert.ok(publication.compaction.actions.some((action) => action.path === 'additional_arrays'));
  const parsed = parsePublished(markdown);
  for (const key of REQUIRED_TOP_LEVEL) assert.ok(Object.hasOwn(parsed, key), `missing top-level ${key}`);
  assert.ok(parsed.customerFacing.findings.some((entry) => entry.severity === 'critical'), 'latest critical finding must be prioritised');
  assert.ok(parsed.customerFacing.findingsTotal > parsed.customerFacing.findings.length);
  assert.equal(parsed.customerFacing.probes.some((probe) => probe.id === 'release-marker'), true, 'release-marker probe must be retained');
  assert.equal(parsed.monitoringBlindSpots.spots.some((spot) => spot.id === 'critical_blind_spot'), true, 'open blind spot must be retained');
  assert.equal(parsed.incidents.openIncidents.some((incident) => incident.severity === 'P0'), true, 'P0 open incident must be retained');
  assert.ok(parsed.engineering.recentTasks.some((entry) => entry.status === 'failed'), 'actionable failed engineering task must be retained');
  assert.ok(parsed.backgroundProcessing.queues.z_error_queue, 'error queue must be prioritised');
  assert.ok(parsed.backgroundProcessing.queuesOmitted > 0);
  assert.ok(parsed.modelConsumption.byAgent.agent_149, 'largest consumption entry must be prioritised');
  assert.ok(parsed.modelConsumption.byAgentOmitted > 0);
  assert.ok(parsed.deepseek.detail.length < 1000, 'verbose strings must be explicitly capped');
  assert.ok(JSON.stringify(parsed.extraDiagnostics).includes('[truncated'), 'unexpected growth arrays must be explicitly capped');
  assert.equal(parsed.publication.detailedEvidence.storage, 'work_items agent_metrics');
  assert.ok(parsed.publication.detailedEvidence.keys[1].startsWith('daily:'));
  assert.ok(markdown.includes('COMPACTED'));
});

test('publication refuses to silently truncate or exceed the hard limit, and preserves public-safety guard', async () => {
  const base = await baseScorecard();
  const tiny = inflate(base, { diagnosticRows: 20, taskCount: 10, reviewCount: 10 });
  assert.throws(() => renderScorecardPublication(tiny, { targetChars: 100 }), /scorecard_issue_body_too_large:.*compaction_exhausted/);
  assert.throws(() => renderScorecardPublication(tiny, { targetChars: SCORECARD_ISSUE_BODY_LIMIT + 1 }), /scorecard_publication_invalid_target/);
  const secretLike = ['ghp', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'].join('_');
  const unsafe = inflate(base, { diagnosticRows: 120, taskCount: 30, reviewCount: 30 });
  // Place the secret in a row that compaction would otherwise omit.
  unsafe.planningLifecycle.deferrals.byCouncilSourceError.push({
    authority: 'SECRET_OWNER',
    source: 'agile',
    errorCategory: secretLike,
    classification: 'upstream_source_restriction',
    count: 1,
  });
  assert.throws(() => renderScorecardPublication(unsafe), (error) => error.code === 'PUBLIC_EXPOSURE_GUARD');

  const scorecard = inflate(base, { diagnosticRows: 120, taskCount: 30, reviewCount: 30 });
  const requests = [];
  const fetchImpl = async (url, options = {}) => {
    requests.push({ url: String(url), options });
    if (String(url).includes('/issues?state=open')) {
      return { ok: true, status: 200, text: async () => JSON.stringify([]) };
    }
    return { ok: true, status: 201, text: async () => JSON.stringify({ number: 999, html_url: 'https://github.com/example/issues/999' }) };
  };
  const result = await publishScorecardIssue({ token: 'fixture-token', repo: 'danjspg/public-data-worker', scorecard, fetchImpl });
  assert.equal(result.published, true);
  assert.ok(result.publication.renderedChars <= SCORECARD_PUBLICATION_TARGET_CHARS);
  const posted = requests.find((entry) => entry.options.method === 'POST');
  assert.ok(posted);
  const body = JSON.parse(posted.options.body).body;
  assert.ok(body.length <= SCORECARD_PUBLICATION_TARGET_CHARS);
  assert.ok(parsePublished(body).publication.compaction.applied);
});
