import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFixtureSuite } from '../agents/fixture.mjs';
import { loadRegistry, loadPolicies, loadScorecardMetrics, findAgent, repoPath } from '../agents/lib/config.mjs';
import { auditRepository } from '../agents/lib/quality-security.mjs';
import { createMemoryStore } from '../agents/lib/store.mjs';
import { upsertIncident } from '../agents/lib/incidents.mjs';
import { buildScorecard, evaluatePropertyBoundariesHealth, renderScorecardMarkdown } from '../agents/lib/metrics.mjs';
import { credentialStatus, credentialExpiryStatus } from '../agents/lib/llm.mjs';
import { evaluateChangeScope, auditWorkflowDiff, evaluateMergeEligibility, evaluateReplayVerification } from '../agents/lib/engineering.mjs';
import { buildEngineeringOpenCodeConfig } from '../agents/lib/opencode-cli.mjs';

test('controlled isolated agent fixture suite passes all scenarios', async () => {
  const result = await runFixtureSuite();
  assert.equal(result.ok, true, `failed scenarios: ${result.summary.scenarios.filter((entry) => !entry.passed).map((entry) => `${entry.name}:${entry.error}`).join('; ')}`);
  assert.ok(result.summary.total >= 18, 'expected comprehensive scenario coverage');
});

test('registry defines six agents plus coordinator and independent watchdog', () => {
  const registry = loadRegistry();
  assert.equal(registry.agents.length, 6);
  assert.deepEqual(registry.agents.map((agent) => agent.id), [
    'production-reliability',
    'incident-response',
    'data-workflow-operations',
    'performance-cost',
    'quality-security',
    'product-growth',
  ]);
  assert.equal(registry.coordinator.id, 'coordinator');
  assert.ok(registry.supportAgents.some((agent) => agent.id === 'watchdog'));
  for (const agent of [registry.coordinator, ...registry.supportAgents, ...registry.agents]) {
    assert.ok(agent.instructions && existsSync(repoPath(agent.instructions)), `instructions file missing for ${agent.id}`);
    assert.ok(agent.heartbeatMaxAgeMinutes > 0);
  }
});

test('policies retain explicit owner-approval safeguards and bounded cost controls', () => {
  const policies = loadPolicies();
  for (const forbidden of [
    'destructive_database_operation',
    'material_infrastructure_or_architecture_change',
    'security_policy_exception',
    'paid_upgrade_or_spend_increase',
    'new_customer_facing_feature',
    'alert_coverage_or_data_policy_change',
    'legal_commitment_change',
    'agent_permission_expansion',
  ]) {
    assert.ok(policies.remediation.forbiddenActions.includes(forbidden), `missing forbidden action ${forbidden}`);
  }
  assert.ok(policies.llm.dailyTokenLimit <= 600000, 'daily token budget must stay bounded for isolated engineering tasks');
  assert.ok(policies.llm.monthlyTokenLimit <= 2500000);
  assert.ok(policies.llm.monthlyCostLimitUsd <= 10);
  assert.equal(policies.llm.allowOpenAiFallback, false);
  assert.equal(policies.llm.provider, 'opencode');
  assert.equal(policies.inference.allowance.softLimitPercent, 70);
  assert.equal(policies.inference.allowance.hardLimitPercent, 90);
  assert.equal(policies.inference.allowPaidOverflow, false);
  assert.equal(policies.inference.allowProviderFallback, false);
  assert.ok(policies.inference.allowance.discretionaryAgents.includes('product-growth'));
  assert.ok(policies.inference.allowance.priorityAgents.includes('incident-response'));
  assert.equal(policies.killSwitch.variable, 'AGENT_KILL_SWITCH');
  assert.match(policies.killSwitch.appliesTo, /existing production monitoring and data workflows are unaffected/i);
  assert.equal(policies.remediation.autoMerge.enabled, false);
});

test('scorecard metric contract documents every metric with source, calculation, window, thresholds and success', () => {
  const definitions = loadScorecardMetrics();
  const requiredIds = [
    'agent_availability',
    'production_incidents_detected',
    'incidents_by_severity',
    'incidents_autonomously_resolved',
    'owner_interventions',
    'open_incidents_and_age',
    'mttd',
    'mtta',
    'mttr',
    'failed_workflows_investigated',
    'recurring_incidents',
    'agent_failures_and_stalled',
    'remediation_and_deployment_outcomes',
    'deepseek_usage_and_cost',
    'rate_limiting_including_1015',
    'property_boundaries',
    'data_freshness_and_coverage',
    'independent_verification',
  ];
  for (const id of requiredIds) {
    const metric = definitions.metrics.find((entry) => entry.id === id);
    assert.ok(metric, `scorecard definition missing ${id}`);
    for (const field of ['source', 'calculation', 'window', 'thresholds', 'success']) {
      assert.ok(metric[field], `${id} missing ${field}`);
    }
  }
  assert.match(definitions.independence, /never trigger investigations, remediation, recovery, synthetic traffic/i);
});

test('Property Boundaries scorecard metric enforces green, amber and red health criteria', () => {
  const now = new Date('2026-12-27T10:00:00.000Z');
  const snapshot = (overrides = {}) => ({
    available: true,
    checkedAt: now.toISOString(),
    consecutiveCoreFailures: 0,
    manifest: { ok: true, valid: true, invalid: false, status: 200, latencyMs: 40, error: null, generation: 'pb-20260701-eecf94270d1e', sourceModifiedAt: '2026-07-01T11:17:38.000Z', archiveSha256: 'a'.repeat(64), archiveBytes: 1348144028 },
    tile: { ok: true, invalid: false, status: 200, bytes: 8136, latencyMs: 55, error: null },
    source: { available: true, valid: true, licenceOk: true, sourceModifiedAt: '2026-07-01T11:17:38.000Z', sourceAgeDays: 179, totalFeatures: 3217764, matchesManifest: true, newerUnpublishedSource: false, processingState: 'current', error: null },
    refreshWorkflow: { available: true, active: false, latestFailed: false, stale: false, latestRun: { conclusion: 'success' }, lastSuccessAt: '2026-12-21T05:17:00.000Z', lastSuccessAgeHours: 148 },
    currency: { sourceAgeDays: 179, sourceStale: false, processingState: 'current' },
    cost: { available: true, storageBytesUpperBound: 2696288056, storageGiB: 2.51, freeTierGiB: 10, withinExpectedAllowance: true, reason: null },
    ...overrides,
  });
  const green = evaluatePropertyBoundariesHealth(snapshot(), { now });
  assert.equal(green.status, 'green');
  assert.equal(green.reason, null);
  assert.equal(green.metric.id, 'property_boundaries');

  assert.equal(evaluatePropertyBoundariesHealth(null, { now }).status, 'amber');
  assert.equal(evaluatePropertyBoundariesHealth(snapshot({ checkedAt: '2026-12-25T00:00:00.000Z' }), { now }).reason, 'stale_property_boundaries_monitoring_evidence');

  const inactiveManifest = evaluatePropertyBoundariesHealth(snapshot({ manifest: { ok: false, valid: false, invalid: false, status: 503, error: 'http_503' }, tile: { ok: false, invalid: false, status: 503, error: 'http_503' }, consecutiveCoreFailures: 1 }), { now });
  assert.equal(inactiveManifest.status, 'amber', 'one failed observation is intermittent, not sustained');
  const sustainedManifest = evaluatePropertyBoundariesHealth(snapshot({ manifest: { ok: false, valid: false, invalid: false, status: 503, error: 'http_503' }, tile: { ok: false, invalid: false, status: 503, error: 'http_503' }, consecutiveCoreFailures: 2 }), { now });
  assert.equal(sustainedManifest.status, 'red', 'two consecutive core failures are sustained serving failure');
  assert.equal(evaluatePropertyBoundariesHealth(snapshot({ manifest: { ok: false, invalid: true, valid: false, status: 200, error: 'invalid_manifest' } }), { now }).status, 'red', 'invalid published generation is immediately red');

  const pending = evaluatePropertyBoundariesHealth(snapshot({
    source: { ...snapshot().source, matchesManifest: false, newerUnpublishedSource: true, processingState: 'pending_beyond_window' },
    refreshWorkflow: { ...snapshot().refreshWorkflow, stale: true, active: false },
  }), { now });
  assert.equal(pending.status, 'amber');
  assert.match(pending.reason, /source_update_pending_beyond_expected_processing_window/);
  assert.match(pending.reason, /refresh_check_stale/);
  assert.equal(evaluatePropertyBoundariesHealth(snapshot({ source: { ...snapshot().source, available: false, error: 'source_unreachable' } }), { now }).status, 'amber');
  assert.equal(evaluatePropertyBoundariesHealth(snapshot({ cost: { ...snapshot().cost, withinExpectedAllowance: false, reason: 'retained_storage_exceeds_expected_free_allowance' } }), { now }).status, 'amber');
  assert.equal(evaluatePropertyBoundariesHealth(snapshot({ refreshWorkflow: { ...snapshot().refreshWorkflow, latestFailed: true, latestRun: { conclusion: 'failure' } } }), { now }).status, 'amber');
});

test('public repository safety audit finds no critical exposure or unsafe agent workflow', () => {
  const audit = auditRepository({ root: process.cwd() });
  assert.equal(audit.criticalCount, 0, JSON.stringify(audit.findings.filter((finding) => finding.severity === 'critical')));
  assert.ok(audit.workflowCount >= 60);
  const agentWorkflows = ['agent-ops-cycle.yml', 'agent-workflow-failure.yml', 'agent-watchdog.yml', 'agent-daily-review.yml', 'agent-weekly-product.yml', 'agent-weekly-quality.yml', 'agent-quality-review.yml', 'agent-quality-review-durable.yml', 'agent-control.yml', 'agent-fixture-validation.yml', 'agent-verify-credentials.yml'];
  for (const file of agentWorkflows) {
    const path = join(process.cwd(), '.github', 'workflows', file);
    assert.ok(existsSync(path), `missing workflow ${file}`);
    const text = readFileSync(path, 'utf8');
    assert.ok(!/\bpull_request_target\b/.test(text), `${file} must not use pull_request_target`);
    assert.ok(/permissions:\s*\n(?:\s+\w+:\s+\w+\s*\n)+/.test(text), `${file} must declare explicit permissions`);
    if (!file.includes('verify-credentials')) {
      assert.ok(/group:\s*openlist-agent-(?:runtime|review|control)/.test(text), `${file} must use a bounded agent concurrency group`);
    }
  }
  const reviewWorkflow = readFileSync(join(process.cwd(), '.github', 'workflows', 'agent-quality-review.yml'), 'utf8');
  assert.ok(!/secrets\.WORKER_DATABASE_URL/.test(reviewWorkflow), 'PR review workflow must not receive production DB secret');
  assert.ok(!/secrets\.DEEPSEEK_API_KEY/.test(reviewWorkflow), 'PR review workflow must not receive model secret');
});

test('scorecard never exposes incident evidence and does not treat missing data as healthy', async () => {
  const registry = loadRegistry();
  const policies = loadPolicies();
  const definitions = loadScorecardMetrics();
  const now = new Date('2026-12-27T10:00:00.000Z');
  const store = createMemoryStore({ now: () => now });
  const secretLike = ['ghp', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890'].join('_');
  await upsertIncident({
    store,
    policies,
    now,
    actor: 'production-reliability',
    signal: {
      fingerprint: 'evidence-redaction-test',
      signalKey: 'probe:homepage',
      category: 'production',
      service: 'customer_facing',
      severity: 'P1',
      title: 'Fixture incident',
      summary: 'Redaction test',
      evidence: { leaked: secretLike, privateNote: 'person@real-domain.ie', internalIp: '192.0.2.5' },
    },
  });
  await store.put('agent_engineering_task', 'eng-private', {
    input: { taskId: 'eng-private' },
    result: {
      taskId: 'eng-private', repo: 'danjspg/openlist', status: 'merged', source: 'replay', isolatedReplay: true, severity: 'P2',
      pr: { number: 755, htmlUrl: 'https://github.com/danjspg/openlist/pull/755' },
      review: { decision: 'approved' }, merge: { merged: true, baseBranch: 'replay/test' },
      recoveryVerification: { passed: true }, updatedAt: now.toISOString(),
    },
    status: 'completed',
  });
  const privateReview = {
    reviewKind: 'engineering_code_review', reviewerAgent: 'quality-security', implementerAgent: 'incident-response',
    independent: true, decision: 'approved', taskId: 'eng-private', diffSha256: 'diff-private', repo: 'danjspg/openlist',
    prNumber: 755, reviewedAt: now.toISOString(), createdAt: now.toISOString(),
  };
  for (const key of ['engineering:eng-private:diff-private', 'pr:danjspg/openlist:755:head']) {
    await store.put('agent_review', key, { input: { key }, result: privateReview, status: 'completed' });
  }
  const scorecard = await buildScorecard({ store, registry, policies, metricDefinitions: definitions, now, env: {}, extras: { cloudflare: { available: false, reason: 'credential_missing' }, githubUsage: { available: false, reason: 'not_collected' } } });
  const json = JSON.stringify(scorecard);
  assert.ok(!json.includes(secretLike), 'secret-like evidence must not be in public scorecard');
  assert.ok(!json.includes('person@real-domain.ie'), 'email evidence must not be in public scorecard');
  assert.ok(!json.includes('192.0.2.5'), 'internal IP evidence must not be in public scorecard');
  assert.ok(!json.includes('github.com/danjspg/openlist/pull/755'), 'private repo PR links must not be in the public scorecard');
  assert.equal(scorecard.engineering.recentTasks[0].prNumber, null);
  assert.equal(scorecard.engineering.recentTasks[0].prUrl, null);
  assert.equal(scorecard.engineering.recentTasks[0].privateRepo, true);
  assert.equal(scorecard.engineering.verifiedRecoveryReplay, 1);
  assert.equal(scorecard.independentVerification.reviews28d, 1, 'duplicate review ledger keys must count once');
  assert.equal(scorecard.independentVerification.recentReviews[0].pr, null);
  assert.equal(scorecard.independentVerification.recentReviews[0].repo, 'private_repository');
  assert.ok(renderScorecardMarkdown(scorecard).includes('Overall:'));
  assert.equal(scorecard.rateLimiting.available, false);
  assert.equal(scorecard.rateLimiting.metric.status, 'unavailable');
  assert.equal(scorecard.githubActions.available, false);
  assert.equal(credentialStatus({}, policies).available, false);
});

test('guarded engineering scope, workflow diff and merge eligibility enforce safety gates', () => {
  const policies = loadPolicies();
  const allowed = evaluateChangeScope({
    files: [{ path: 'scripts/example.mjs', additions: 10, deletions: 2 }],
    additions: 10, deletions: 2, repo: 'danjspg/openlist', policies,
    task: { allowedPathPrefixes: ['scripts/', 'tests/'] },
  });
  assert.equal(allowed.allowed, true);
  assert.equal(allowed.risk, 'low');
  const forbidden = evaluateChangeScope({
    files: [{ path: 'supabase/migrations/20261227_test.sql', additions: 1, deletions: 0 }],
    additions: 1, deletions: 0, repo: 'danjspg/openlist', policies,
  });
  assert.equal(forbidden.allowed, false);
  assert.ok(forbidden.reasons.some((reason) => reason.startsWith('forbidden_path:')));
  const workflowAudit = auditWorkflowDiff({ file: '.github/workflows/public-worker-active-sync.yml', patch: '+            selected="$(node -e \'JSON.parse(s)\')"', policies });
  assert.equal(workflowAudit.allowed, true);
  const unsafeWorkflow = auditWorkflowDiff({ file: '.github/workflows/public-worker-active-sync.yml', patch: '+permissions: write-all\n+run: echo ${{ secrets.TOKEN }}', policies });
  assert.equal(unsafeWorkflow.allowed, false);
  const task = { taskId: 'eng-x', source: 'replay', repo: 'danjspg/openlist', baseRef: 'replay/test', prBase: 'replay/test', isolatedReplay: true, incidentId: 'inc-1', ownerAgent: 'incident-response', incidentOwnerVerified: true, severity: 'P2', changedFiles: ['scripts/example.mjs'] };
  const validation = { passed: true, diffSha256: 'abc123' };
  const review = { reviewKind: 'engineering_code_review', reviewerAgent: 'quality-security', implementerAgent: 'incident-response', independent: true, decision: 'approved', diffSha256: 'abc123' };
  const eligible = evaluateMergeEligibility({ task, scope: allowed, validation, review, checks: { requiredChecksPassed: true, validationSatisfiedCi: true }, policies });
  assert.equal(eligible.eligible, true);
  assert.equal(eligible.productionRelease.eligible, false, 'production release remains owner-controlled');
  const selfReview = evaluateMergeEligibility({ task, scope: allowed, validation, review: { ...review, reviewerAgent: 'incident-response' }, checks: { requiredChecksPassed: true, validationSatisfiedCi: true }, policies });
  assert.equal(selfReview.eligible, false);
  const mismatch = evaluateMergeEligibility({ task, scope: allowed, validation, review: { ...review, diffSha256: 'other' }, checks: { requiredChecksPassed: true, validationSatisfiedCi: true }, policies });
  assert.equal(mismatch.eligible, false);
  assert.ok(mismatch.reasons.includes('review_diff_mismatch'));
  const p0 = evaluateMergeEligibility({ task: { ...task, severity: 'P0' }, scope: allowed, validation, review, checks: { requiredChecksPassed: true, validationSatisfiedCi: true }, policies });
  assert.equal(p0.eligible, false);
  assert.ok(p0.reasons.includes('owner_approval_required'));
  const badMainReplay = evaluateMergeEligibility({ task: { ...task, prBase: 'main' }, scope: allowed, validation, review, checks: { requiredChecksPassed: true, validationSatisfiedCi: true }, policies });
  assert.equal(badMainReplay.eligible, false);
  assert.ok(badMainReplay.reasons.includes('replay_merge_only_to_replay_branch'));
});

test('engineering OpenCode config scopes read/glob/grep/edit tools to allowed paths and denies shell/external tools', () => {
  const config = buildEngineeringOpenCodeConfig({
    model: 'opencode-go/deepseek-v4.1-flash',
    allowedPathPrefixes: ['scripts/', 'tests/'],
    readOnlyPathPrefixes: ['.github/workflows/public-worker-active-sync.yml'],
    maxSteps: 20,
  });
  const permissions = config.permissions;
  assert.ok(permissions.some((rule) => rule.action === '*' && rule.effect === 'deny'));
  assert.ok(permissions.some((rule) => rule.action === 'read' && rule.resource === 'scripts/**' && rule.effect === 'allow'));
  assert.ok(permissions.some((rule) => rule.action === 'grep' && rule.resource === 'tests/**' && rule.effect === 'allow'));
  assert.ok(permissions.some((rule) => rule.action === 'edit' && rule.resource === 'scripts/**' && rule.effect === 'allow'));
  assert.ok(permissions.some((rule) => rule.action === 'read' && rule.resource === '.github/workflows/public-worker-active-sync.yml' && rule.effect === 'allow'));
  assert.ok(!permissions.some((rule) => rule.action === 'edit' && rule.resource === '.github/workflows/public-worker-active-sync.yml'), 'read-only workflow paths must not be editable');
  assert.ok(permissions.some((rule) => rule.action === 'external_directory' && rule.effect === 'deny'));
  assert.ok(permissions.some((rule) => rule.action === 'read' && rule.resource === '*.env' && rule.effect === 'deny'));
  assert.ok(!permissions.some((rule) => rule.action === 'bash' && rule.effect === 'allow'));
  assert.ok(!permissions.some((rule) => rule.action === 'webfetch' && rule.effect === 'allow'));
  assert.equal(config.agents['openlist-engineering'].steps, 20);
  assert.throws(() => buildEngineeringOpenCodeConfig({ model: 'bad model name' }), /Invalid OpenCode model/);
});

test('replay verification is behavioral: accepts stderr+strict JSON or robust parser, rejects greedy parser', () => {
  const makeWorkspace = ({ workflowLine, linkLogger = 'console.info', regression = true, parserScript = null }) => {
    const dir = mkdtempSync(join(tmpdir(), 'openlist-replay-verifier-'));
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    mkdirSync(join(dir, 'tests'), { recursive: true });
    mkdirSync(join(dir, '.github', 'workflows'), { recursive: true });
    writeFileSync(join(dir, 'scripts', 'planning-development-link-sync.mjs'), `${linkLogger}(\`Planning development links (\${label}): \${JSON.stringify(metrics)}\`)\n`);
    if (parserScript) writeFileSync(join(dir, 'scripts', 'extract.mjs'), parserScript);
    const workflow = [
      'jobs:',
      '  apply:',
      '    steps:',
      '      - run: |',
      '          output="$(node scripts/apply.mjs)"',
      `          ${workflowLine}`,
      '',
    ].join('\n');
    writeFileSync(join(dir, '.github', 'workflows', 'public-worker-active-sync.yml'), workflow);
    writeFileSync(join(dir, '.github', 'workflows', 'public-worker-eplan-apply.yml'), workflow);
    if (regression) writeFileSync(join(dir, 'tests', 'apply-output.test.mjs'), '// Planning development links selected extraction regression\n');
    return dir;
  };
  const strictInline = `selected="\$(printf '%s\\n' "\$output" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const r=JSON.parse(s);if(!Number.isFinite(Number(r.selected)))process.exit(2);console.log(Number(r.selected))})')"`;
  const externalLine = 'selected="$(printf \'%s\\n\' "$output" | node scripts/extract.mjs)"';
  const parserScript = [
    "let s='';",
    "process.stdin.on('data',(d)=>s+=d);",
    "process.stdin.on('end',()=>{",
    "  const line=s.trimEnd().split(/\\r?\\n/).pop();",
    "  const parsed=JSON.parse(line);",
    "  if(!Number.isFinite(Number(parsed.selected))) process.exit(2);",
    "  console.log(Number(parsed.selected));",
    "});",
  ].join('\n');
  const greedy = `selected="\$(printf '%s\\n' "\$output" | node -e 'let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{const m=s.match(/\\{[\\s\\S]*\\}/);if(!m)process.exit(2);console.log(JSON.parse(m[0]).selected)})')"`;
  const dirs = [];
  try {
    const base = makeWorkspace({ workflowLine: greedy, regression: false });
    dirs.push(base);
    const baseResult = evaluateReplayVerification({ replayCase: 'planning-dev-links-json-output', targetDir: base });
    assert.equal(baseResult.passed, false);
    assert.ok(baseResult.checks.some((check) => check.name === 'incident_output_reproduces_original_failure' && check.passed));

    const strict = makeWorkspace({ workflowLine: strictInline, linkLogger: 'console.error' });
    dirs.push(strict);
    assert.equal(evaluateReplayVerification({ replayCase: 'planning-dev-links-json-output', targetDir: strict }).passed, true);

    const scriptOnly = makeWorkspace({ workflowLine: greedy, linkLogger: 'console.error' });
    dirs.push(scriptOnly);
    assert.equal(evaluateReplayVerification({ replayCase: 'planning-dev-links-json-output', targetDir: scriptOnly }).passed, true, 'moving diagnostics to stderr makes existing greedy parser safe for the incident output');

    const alternative = makeWorkspace({ workflowLine: externalLine, parserScript });
    dirs.push(alternative);
    assert.equal(evaluateReplayVerification({ replayCase: 'planning-dev-links-json-output', targetDir: alternative }).passed, true);

    const broken = makeWorkspace({ workflowLine: externalLine, parserScript, regression: false });
    dirs.push(broken);
    assert.equal(evaluateReplayVerification({ replayCase: 'planning-dev-links-json-output', targetDir: broken }).passed, false);
  } finally {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
});

test('credential expiry monitoring reports green/amber/red and never treats missing metadata as healthy', () => {
  const policies = loadPolicies();
  const now = new Date('2026-12-27T10:00:00Z');
  const missing = credentialExpiryStatus({ env: {}, policies, now });
  assert.equal(missing.status, 'unknown');
  assert.equal(missing.available, false);
  const amber = credentialExpiryStatus({ env: { OPENCODE_CREDENTIAL_EXPIRES_AT: '2027-01-20T20:48:22Z' }, policies, now });
  assert.equal(amber.status, 'amber');
  assert.equal(amber.daysRemaining, 24);
  const red = credentialExpiryStatus({ env: { OPENCODE_CREDENTIAL_EXPIRES_AT: '2027-01-02T00:00:00Z' }, policies, now });
  assert.equal(red.status, 'red');
  const green = credentialExpiryStatus({ env: { OPENCODE_CREDENTIAL_EXPIRES_AT: '2027-03-01T00:00:00Z' }, policies, now });
  assert.equal(green.status, 'green');
  const never = credentialExpiryStatus({ env: { OPENCODE_CREDENTIAL_EXPIRES_AT: 'never' }, policies, now });
  assert.equal(never.status, 'green');
  assert.equal(never.neverExpires, true);
  const credentials = credentialStatus({ OPENCODE_API_KEY: 'fixture-key', OPENCODE_CREDENTIAL_EXPIRES_AT: '2027-01-02T00:00:00Z' }, policies, now);
  assert.equal(credentials.available, true);
  assert.equal(credentials.expiryStatus, 'red');
});

test('replay evidence distinguishes isolated historical replay from live incidents and production release', () => {
  const evidence = JSON.parse(readFileSync(join(repoPath('agents'), 'replay-evidence.json'), 'utf8'));
  const first = evidence.replays?.[0];
  assert.ok(first, 'expected first replay evidence');
  assert.equal(first.classification, 'isolated_historical_replay');
  assert.equal(first.notLiveIncident, true);
  assert.equal(first.mergedToMain, false);
  assert.equal(first.mergedToReplayBranch, true);
  assert.equal(first.independentReview, true);
  assert.equal(first.reviewDecision, 'approved');
  assert.equal(first.recoveryVerified, true);
  assert.equal(first.incidentResolutionMode, 'replay_demonstration');
  assert.equal(first.productionReleaseEligible, false);
  assert.equal(first.productionReleasePerformed, false);
  assert.equal(first.validation.replayVerification.passed, true);
});

test('first evidence-backed product report exists with at most five fully specified recommendations', () => {
  const reportPath = join(process.cwd(), 'agents', 'product', 'reports', '2026-12-27-initial-report.md');
  const text = readFileSync(reportPath, 'utf8');
  const sections = text.split(/\n## \d+\. /).slice(1);
  assert.ok(sections.length >= 1, 'expected recommendations');
  assert.ok(sections.length <= 5, 'maximum five recommendations');
  for (const section of sections) {
    for (const label of [
      'Problem or opportunity',
      'Supporting evidence',
      'Proposed solution',
      'Expected customer value',
      'Potential traffic or revenue impact',
      'Implementation complexity',
      'Ongoing operating cost',
      'Dependencies and risks',
      'Recommended priority',
      'Confidence',
    ]) {
      assert.ok(section.includes(label), `recommendation missing field ${label}`);
    }
  }
  const evidence = JSON.parse(readFileSync(join(process.cwd(), 'agents', 'product', 'evidence', 'latest.json'), 'utf8'));
  assert.ok(evidence.capturedAt);
  assert.ok(Object.keys(evidence.sources).length >= 4);
  const backlog = JSON.parse(readFileSync(join(process.cwd(), 'agents', 'product', 'backlog.json'), 'utf8'));
  assert.ok(backlog.opportunities.length <= 5);
  assert.equal(backlog.ownerApprovalRequiredForImplementation, true);
  const agent = findAgent(loadRegistry(), 'product-growth');
  assert.equal(agent.id, 'product-growth');
});
