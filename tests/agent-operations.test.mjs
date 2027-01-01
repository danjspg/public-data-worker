import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runFixtureSuite } from '../agents/fixture.mjs';
import { loadRegistry, loadPolicies, loadScorecardMetrics, findAgent, repoPath } from '../agents/lib/config.mjs';
import { auditRepository } from '../agents/lib/quality-security.mjs';
import { createMemoryStore } from '../agents/lib/store.mjs';
import { upsertIncident, listIncidents } from '../agents/lib/incidents.mjs';
import { evaluateReliability } from '../agents/lib/reliability.mjs';
import { buildScorecard, evaluatePropertyBoundariesHealth, evaluatePlanningMapArchiveHealth, evaluateZoningArchiveHealth, renderScorecardMarkdown } from '../agents/lib/metrics.mjs';
import { credentialStatus, credentialExpiryStatus } from '../agents/lib/llm.mjs';
import {
  evaluateChangeScope, auditWorkflowDiff, evaluateMergeEligibility, evaluateReplayVerification,
  loadReplayCases, createEngineeringTask, createReplayTask, dispatchEngineeringTask,
  dispatchPendingEngineeringTasks, privateEngineeringDispatchTarget,
} from '../agents/lib/engineering.mjs';
import { buildEngineeringOpenCodeConfig, buildIsolatedOpenCodeEnv } from '../agents/lib/opencode-cli.mjs';
import { isProductionWorkflowFailureRun } from '../agents/lib/data-ops.mjs';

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
    'zoning_archive',
    'planning_lifecycle_freshness',
    'audience_measurement_quality',
    'analytics_token_expiry',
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

test('Land-use zoning archive scorecard metric enforces green, amber and red health criteria', () => {
  const now = new Date('2026-12-27T10:00:00.000Z');
  const snapshot = (overrides = {}) => ({
    available: true,
    checkedAt: now.toISOString(),
    consecutiveCoreFailures: 0,
    manifest: { ok: true, valid: true, invalid: false, status: 200, latencyMs: 40, error: null, generation: 'zn-20261022-aaaaaaaaaaaa', sourceModifiedAt: '2026-10-22T14:27:29.010Z', archiveSha256: 'a'.repeat(64), archiveBytes: 40000000 },
    tiles: {
      overview: { ok: true, invalid: false, status: 200, bytes: 12345, latencyMs: 45, error: null },
      detail: { ok: true, invalid: false, status: 200, bytes: 54321, latencyMs: 65, error: null },
    },
    legacy: { ok: true, available: true, status: 200, latencyMs: 35, featureCount: 1, error: null },
    cloudflare: {
      available: true,
      reason: null,
      queryVariant: 'path_filtered',
      checkedAt: now.toISOString(),
      window: { from: '2026-12-26T10:00:00.000Z', to: '2026-12-27T10:00:00.000Z', hours: 24 },
      r2: {
        available: true,
        operations24h: 4120,
        classA24h: 120,
        classB24h: 4000,
        putObjects24h: 120,
        getObject20024h: 3980,
        getObject40424h: 20,
        storageBytes: 200000000,
        storageGiB: 0.186,
        objectCount: 1200,
        withinExpectedAllowance: true,
        reason: null,
      },
      fallback: {
        available: true,
        archiveHealthy: true,
        legacyMapRequests24h: 1,
        manifestRequests24h: 24,
        tileRequests24h: 500,
        fallbackEvents24h: 0,
        analyticsEngineAvailable: true,
        zonePathTelemetryAvailable: true,
        allowance24h: 5,
        unexpected: false,
        reason: null,
      },
    },
    source: { available: true, valid: true, licenceOk: true, sourceModifiedAt: '2026-10-22T14:27:29.010Z', sourceAgeDays: 66, totalFeatures: 382979, matchesManifest: true, newerUnpublishedSource: false, processingState: 'current', error: null },
    refreshWorkflow: { available: true, active: false, latestFailed: false, stale: false, latestRun: { conclusion: 'success' }, lastSuccessAt: '2026-12-21T05:17:00.000Z', lastSuccessAgeHours: 148 },
    currency: { sourceAgeDays: 66, sourceStale: false, processingState: 'current' },
    cost: {
      available: true,
      storageBytesUpperBound: 80000000,
      storageGiB: 0.07,
      freeTierGiB: 10,
      withinExpectedAllowance: true,
      sharedBucket: 'openlist-property-boundaries',
      archivePrefix: 'zoning/',
      sharedWith: ['property-boundaries'],
      incrementalServing: { manifestCacheControl: 'public, s-maxage=300', rangeReadModel: 'range reads only on edge cache miss' },
      reason: null,
    },
    ...overrides,
  });
  const green = evaluateZoningArchiveHealth(snapshot(), { now });
  assert.equal(green.status, 'green');
  assert.equal(green.reason, null);
  assert.equal(green.metric.id, 'zoning_archive');
  assert.equal(green.metric.value.overviewTileOk, true);
  assert.equal(green.metric.value.detailTileOk, true);
  assert.equal(green.metric.value.legacyFallbackOk, true);
  assert.equal(green.metric.value.r2ClassA24h, 120);
  assert.equal(green.metric.value.r2ClassB24h, 4000);
  assert.equal(green.metric.value.r2WithinExpectedAllowance, true);
  assert.equal(green.metric.value.unexpectedLegacyFallback, false);
  assert.equal(green.metric.value.legacyMapRequests24h, 1);
  assert.equal(green.metric.value.fallbackEvents24h, 0);
  assert.equal(green.metric.value.analyticsEngineFallbackTelemetryAvailable, true);
  assert.equal(green.cause, null);
  assert.match(green.customerImpact, /validated national PMTiles archive/);
  assert.equal(green.metric.value.sharedBucket, 'openlist-property-boundaries');
  assert.equal(green.metric.value.incrementalServingCostsMonitored, true);

  assert.equal(evaluateZoningArchiveHealth(null, { now }).status, 'amber');
  assert.equal(evaluateZoningArchiveHealth(snapshot({ checkedAt: '2026-12-25T00:00:00.000Z' }), { now }).reason, 'stale_zoning_archive_monitoring_evidence');

  const unexpectedFallback = evaluateZoningArchiveHealth(snapshot({
    cloudflare: {
      ...snapshot().cloudflare,
      fallback: { ...snapshot().cloudflare.fallback, fallbackEvents24h: 40, legacyMapRequests24h: 41, unexpected: true, reason: 'unexpected_legacy_map_fallback_events' },
    },
  }), { now });
  assert.equal(unexpectedFallback.status, 'amber');
  assert.match(unexpectedFallback.reason, /unexpected_legacy_map_fallback_events/);
  assert.match(unexpectedFallback.cause, /customer legacy \/api\/zoning\/map fallback activity exceeded/);
  assert.equal(unexpectedFallback.metric.value.fallbackEvents24h, 40);
  assert.match(unexpectedFallback.customerImpact, /remain available/);
  assert.match(unexpectedFallback.ownerAction, /Review/);

  const elevatedR2 = evaluateZoningArchiveHealth(snapshot({
    cloudflare: {
      ...snapshot().cloudflare,
      r2: { ...snapshot().cloudflare.r2, withinExpectedAllowance: false, reason: 'r2_class_a_elevated' },
    },
  }), { now });
  assert.equal(elevatedR2.status, 'amber');
  assert.match(elevatedR2.reason, /r2_class_a_elevated/);
  assert.match(elevatedR2.cause, /R2 storage\/Class A\/B consumption exceeded/);

  const cloudflareUnavailable = evaluateZoningArchiveHealth(snapshot({
    cloudflare: { available: false, reason: 'cloudflare_read_token_missing', r2: {}, fallback: {} },
  }), { now });
  assert.equal(cloudflareUnavailable.status, 'amber');
  assert.match(cloudflareUnavailable.reason, /cloudflare_r2_observability_unavailable:cloudflare_read_token_missing/);

  const legacyFailed = evaluateZoningArchiveHealth(snapshot({
    legacy: { ok: false, available: false, status: 503, latencyMs: 40, error: 'http_503' },
  }), { now });
  assert.equal(legacyFailed.status, 'amber');
  assert.match(legacyFailed.reason, /legacy_fallback_probe_failed:http_503/);
  assert.equal(legacyFailed.probes.legacy.ok, false);

  const failedTiles = { overview: { ok: false, invalid: false, status: 503, error: 'http_503' }, detail: { ok: false, invalid: false, status: 503, error: 'http_503' } };
  const inactiveManifest = evaluateZoningArchiveHealth(snapshot({ manifest: { ok: false, valid: false, invalid: false, status: 503, error: 'http_503' }, tiles: failedTiles, consecutiveCoreFailures: 1 }), { now });
  assert.equal(inactiveManifest.status, 'amber', 'one failed observation is intermittent, not sustained');
  assert.match(inactiveManifest.reason, /manifest_unavailable/);
  assert.match(inactiveManifest.reason, /overview_tile_probe_failed/);
  assert.match(inactiveManifest.reason, /detail_tile_probe_failed/);
  const sustainedManifest = evaluateZoningArchiveHealth(snapshot({ manifest: { ok: false, valid: false, invalid: false, status: 503, error: 'http_503' }, tiles: failedTiles, consecutiveCoreFailures: 2 }), { now });
  assert.equal(sustainedManifest.status, 'red', 'two consecutive core failures are sustained serving failure');
  const bothUnavailable = evaluateZoningArchiveHealth(snapshot({
    manifest: { ok: false, valid: false, invalid: false, status: 503, error: 'http_503' },
    tiles: failedTiles,
    legacy: { ok: false, available: false, status: 503, error: 'http_503' },
    consecutiveCoreFailures: 0,
  }), { now });
  assert.equal(bothUnavailable.status, 'red', 'archive and legacy fallback both unavailable is immediately red');
  assert.equal(bothUnavailable.reason, 'archive_and_legacy_map_unavailable');
  assert.match(bothUnavailable.customerImpact, /unavailable to customers/);
  assert.match(bothUnavailable.ownerAction, /Restore the PMTiles manifest/);
  assert.equal(evaluateZoningArchiveHealth(snapshot({ manifest: { ok: false, invalid: true, valid: false, status: 200, error: 'invalid_manifest' } }), { now }).status, 'red', 'invalid published generation is immediately red');

  const pending = evaluateZoningArchiveHealth(snapshot({
    source: { ...snapshot().source, matchesManifest: false, newerUnpublishedSource: true, processingState: 'pending_beyond_window' },
    refreshWorkflow: { ...snapshot().refreshWorkflow, stale: true, active: false },
  }), { now });
  assert.equal(pending.status, 'amber');
  assert.match(pending.reason, /source_update_pending_beyond_expected_processing_window/);
  assert.match(pending.reason, /refresh_check_stale/);
  assert.equal(evaluateZoningArchiveHealth(snapshot({ source: { ...snapshot().source, available: false, error: 'source_unreachable' } }), { now }).status, 'amber');
  assert.equal(evaluateZoningArchiveHealth(snapshot({ cost: { ...snapshot().cost, withinExpectedAllowance: false, reason: 'retained_storage_exceeds_expected_free_allowance' } }), { now }).status, 'amber');
  assert.equal(evaluateZoningArchiveHealth(snapshot({ cost: { ...snapshot().cost, incrementalServing: null } }), { now }).reason, 'incremental_serving_cost_model_unavailable');
  assert.equal(evaluateZoningArchiveHealth(snapshot({ refreshWorkflow: { ...snapshot().refreshWorkflow, latestFailed: true, latestRun: { conclusion: 'failure' } } }), { now }).status, 'amber');
});

test('reliability incident integration deduplicates zoning archive red alerts and closes with verified recovery', async () => {
  const now = new Date('2026-12-27T10:00:00.000Z');
  const policies = loadPolicies();
  const store = createMemoryStore({ now: () => now });
  const base = (overrides = {}) => ({
    available: true,
    checkedAt: now.toISOString(),
    consecutiveCoreFailures: 0,
    manifest: { ok: true, valid: true, invalid: false, status: 200, latencyMs: 40, error: null, generation: 'zn-20261022-aaaaaaaaaaaa', sourceModifiedAt: '2026-10-22T14:27:29.010Z', archiveSha256: 'a'.repeat(64), archiveBytes: 40000000 },
    tiles: {
      overview: { ok: true, invalid: false, status: 200, bytes: 12345, latencyMs: 45, error: null },
      detail: { ok: true, invalid: false, status: 200, bytes: 54321, latencyMs: 65, error: null },
    },
    legacy: { ok: true, available: true, status: 200, latencyMs: 35, featureCount: 1, error: null },
    cloudflare: {
      available: true,
      reason: null,
      queryVariant: 'path_filtered',
      checkedAt: now.toISOString(),
      r2: { available: true, operations24h: 100, classA24h: 10, classB24h: 90, storageGiB: 0.12, objectCount: 100, withinExpectedAllowance: true, reason: null },
      fallback: { available: true, archiveHealthy: true, legacyMapRequests24h: 1, manifestRequests24h: 10, tileRequests24h: 100, allowance24h: 5, unexpected: false, reason: null },
    },
    source: { available: true, valid: true, licenceOk: true, sourceModifiedAt: '2026-10-22T14:27:29.010Z', sourceAgeDays: 66, totalFeatures: 382979, matchesManifest: true, newerUnpublishedSource: false, processingState: 'current', error: null },
    refreshWorkflow: { available: true, active: false, latestFailed: false, stale: false, latestRun: { conclusion: 'success' }, lastSuccessAt: '2026-12-21T05:17:00.000Z', lastSuccessAgeHours: 148 },
    currency: { sourceAgeDays: 66, sourceStale: false, processingState: 'current' },
    cost: { available: true, storageBytesUpperBound: 80000000, storageGiB: 0.07, freeTierGiB: 10, withinExpectedAllowance: true, sharedBucket: 'openlist-property-boundaries', archivePrefix: 'zoning/', sharedWith: ['property-boundaries'], incrementalServing: { manifestCacheControl: 'public, s-maxage=300' }, reason: null },
    ...overrides,
  });
  const httpResult = { probes: [], okCount: 0, failedCount: 0, challengedCount: 0 };
  const supabaseResult = { available: true, checks: {} };
  const red = base({
    manifest: { ok: false, valid: false, invalid: false, status: 503, error: 'http_503' },
    tiles: { overview: { ok: false, invalid: false, status: 503, error: 'http_503' }, detail: { ok: false, invalid: false, status: 503, error: 'http_503' } },
    legacy: { ok: false, available: false, status: 503, error: 'http_503' },
  });
  await store.put('agent_health', 'latest:zoning_archive', { input: { key: 'latest:zoning_archive' }, result: red, status: 'completed', completedAt: now.toISOString() });
  await evaluateReliability({ store, policies, now, httpResult, supabaseResult });
  let incidents = (await listIncidents(store)).filter(({ record }) => record.service === 'zoning_archive');
  assert.equal(incidents.length, 1, 'first red snapshot creates one zoning archive incident');
  assert.equal(incidents[0].record.severity, 'P0');
  assert.equal(incidents[0].record.customerImpact, 'zoning_map_availability');
  assert.match(incidents[0].record.summary, /Both the zoning PMTiles archive/);
  await evaluateReliability({ store, policies, now: new Date(now.getTime() + 60000), httpResult, supabaseResult });
  incidents = (await listIncidents(store)).filter(({ record }) => record.service === 'zoning_archive');
  assert.equal(incidents.length, 1, 'repeated red snapshots update the same incident without duplicate alerts');
  assert.equal(incidents[0].record.dedupeCount, 1);
  await store.put('agent_health', 'latest:zoning_archive', { input: { key: 'latest:zoning_archive' }, result: base({ checkedAt: new Date(now.getTime() + 120000).toISOString() }), status: 'completed', completedAt: new Date(now.getTime() + 120000).toISOString() });
  await evaluateReliability({ store, policies, now: new Date(now.getTime() + 120000), httpResult, supabaseResult });
  incidents = (await listIncidents(store)).filter(({ record }) => record.service === 'zoning_archive');
  assert.equal(incidents.length, 1);
  assert.equal(incidents[0].record.status, 'closed');
  assert.equal(incidents[0].record.verification.outcome, 'verified');
  assert.equal(incidents[0].record.verification.method, 'deterministic_health_check_recovered');
});

test('Hybrid planning map archive scorecard metric enforces green, amber and red health criteria', () => {
  const now = new Date('2026-12-27T16:00:00.000Z');
  const snapshot = (overrides = {}) => ({
    available: true,
    checkedAt: now.toISOString(),
    consecutiveCoreFailures: 0,
    manifest: { ok: true, valid: true, invalid: false, status: 200, latencyMs: 40, error: null, generation: 'pm-20261227-aaaaaaaaaaaa', builtAt: '2026-12-27T15:30:00.000Z', sourceCutoffAt: '2026-12-27T15:25:00.000Z', archiveSha256: 'a'.repeat(64), archiveBytes: 200000000, overlay: { generation: 'po-20261227-bbbbbbbbbbbb', builtAt: '2026-12-27T15:45:00.000Z', bytes: 2000000 }, coverage: { reconciliationPassed: true, activeApplicationCount: 405960, exportedApplicationCount: 394331, excludedAuthorityCount: 1, excludedAuthorities: ['CORKCITY'] } },
    tile: { ok: true, invalid: false, status: 200, bytes: 12345, latencyMs: 45, error: null },
    overlay: { present: true, generation: 'po-20261227-bbbbbbbbbbbb', builtAt: '2026-12-27T15:45:00.000Z', ageMinutes: 15, maxExpectedLagMinutes: 45, stale: false },
    metadata: { available: true, disabled: false, status: 200, latencyMs: 180, parityOk: true, parityFailure: false, latencyRed: false, latencyOk: true, error: null },
    refreshWorkflow: { available: true, active: false, latestFailed: false, stale: false, latestRun: { conclusion: 'success' }, lastSuccessAt: '2026-12-27T15:50:00.000Z', lastSuccessAgeMinutes: 10, recentFailureCount: 2, consecutiveFailureCount: 0, recentRunCount: 20 },
    fallbackUsage: { available: true, loadedCount: 96, fallbackCount: 0, parityFailureCount: 0, fallbackRatePct: 0, checkedAt: now.toISOString(), error: null },
    loadReduction: { available: true, windowHours: 24, hybridLoadedViews: 96, legacyBoundaryGeometryRequestsAvoided: 96, legacyFallbackRequests: 0, fallbackRatePct: 0, method: 'One compact batched metadata lookup plus immutable cached PMTiles tiles replaces a per-viewport legacy geometry request.' },
    parity: { reconciliationPassed: true, apasGated: true, metadataParityOk: true, metadataParityFailure: false, clientParityFailureCount: 0 },
    cost: { available: true, storageBytesUpperBound: 404000000, storageGiB: 0.38, freeTierGiB: 10, withinExpectedAllowance: true, sharedBucket: 'openlist-property-boundaries', archivePrefix: 'planning-boundaries/', sharedWith: ['property-boundaries', 'zoning'], incrementalServing: { manifestCacheControl: 'public, s-maxage=300' }, reason: null },
    ...overrides,
  });
  const green = evaluatePlanningMapArchiveHealth(snapshot(), { now });
  assert.equal(green.status, 'green');
  assert.equal(green.reason, null);
  assert.equal(green.metric.id, 'planning_map_archive');
  assert.equal(green.metric.value.baseTileOk, true);
  assert.equal(green.metric.value.metadataLatencyMs, 180);
  assert.equal(green.metric.value.apasGated, true);
  assert.equal(green.metric.value.generationAgeHours, 0.5);
  assert.equal(green.metric.value.boundaryCoverageExportedApplications, 394331);
  assert.equal(green.metric.value.fallbackRatePct, 0);
  assert.equal(green.metric.value.legacyBoundaryGeometryRequestsAvoided24h, 96);
  assert.equal(green.metric.value.incrementalServingCostsMonitored, true);

  assert.equal(evaluatePlanningMapArchiveHealth(null, { now }).status, 'amber');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ checkedAt: '2026-12-25T00:00:00.000Z' }), { now }).reason, 'stale_planning_map_archive_monitoring_evidence');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ manifest: { ...snapshot().manifest, ok: false, valid: false, status: 503 }, tile: { ok: false, invalid: false, status: 503 }, consecutiveCoreFailures: 1 }), { now }).status, 'amber');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ manifest: { ...snapshot().manifest, ok: false, valid: false, status: 503 }, tile: { ok: false, invalid: false, status: 503 }, consecutiveCoreFailures: 2 }), { now }).status, 'red');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ manifest: { ...snapshot().manifest, ok: true, valid: false, invalid: true, status: 200 } }), { now }).status, 'red');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ metadata: { ...snapshot().metadata, latencyMs: 4500, latencyRed: true } }), { now }).reason, 'planning_map_archive_metadata_latency_exceeded');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ metadata: { ...snapshot().metadata, parityOk: false, parityFailure: true }, parity: { ...snapshot().parity, metadataParityOk: false, metadataParityFailure: true } }), { now }).reason, 'planning_map_archive_metadata_parity_failure');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ parity: { ...snapshot().parity, clientParityFailureCount: 1 }, fallbackUsage: { ...snapshot().fallbackUsage, parityFailureCount: 1 } }), { now }).reason, 'planning_map_archive_client_parity_failure');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ metadata: { ...snapshot().metadata, available: false, disabled: true, status: 404 }, parity: { ...snapshot().parity, metadataParityOk: null } }), { now }).status, 'amber');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ fallbackUsage: { available: true, loadedCount: 98, fallbackCount: 2, parityFailureCount: 0, fallbackRatePct: 2 } }), { now }).status, 'amber');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ fallbackUsage: { available: false, error: 'client_telemetry_not_configured' } }), { now }).status, 'amber');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ loadReduction: { available: false } }), { now }).reason, 'load_reduction_telemetry_unavailable');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ refreshWorkflow: { ...snapshot().refreshWorkflow, recentFailureCount: 3, consecutiveFailureCount: 0 } }), { now }).status, 'green');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ refreshWorkflow: { ...snapshot().refreshWorkflow, recentFailureCount: 1, consecutiveFailureCount: 1 } }), { now }).status, 'amber');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ manifest: { ...snapshot().manifest, coverage: { ...snapshot().manifest.coverage, exportedApplicationCount: 0 } }, parity: { ...snapshot().parity, reconciliationPassed: false } }), { now }).reason.includes('boundary_coverage_unavailable'), true);
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ refreshWorkflow: { ...snapshot().refreshWorkflow, latestFailed: true, stale: true } }), { now }).status, 'amber');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ cost: { ...snapshot().cost, withinExpectedAllowance: false, reason: 'retained_storage_exceeds_expected_free_allowance' } }), { now }).status, 'amber');
  assert.equal(evaluatePlanningMapArchiveHealth(snapshot({ cost: { ...snapshot().cost, incrementalServing: null } }), { now }).reason, 'incremental_serving_cost_model_unavailable');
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
  const markdown = renderScorecardMarkdown(scorecard);
  assert.ok(markdown.includes('Overall:'));
  assert.ok(markdown.length <= 64000, 'public scorecard issue body must fit the rolling issue limit without truncation');
  const start = markdown.indexOf('```json');
  const end = markdown.lastIndexOf('```');
  assert.ok(start > 0 && end > start, 'scorecard must contain one complete fenced JSON block');
  assert.equal(markdown.slice(end).trim(), '```');
  const published = JSON.parse(markdown.slice(start + 7, end).trim());
  assert.equal(published.metricDefinitionsRef, 'agents/scorecard-metrics.json');
  assert.equal(published.overallStatus, scorecard.overallStatus);
  assert.equal(published.engineering.verifiedRecoveryReplay, 1);
  assert.ok(published.propertyBoundaries && published.zoningArchive && published.planningMapArchive, 'top-level metric sections stay complete');
  for (const [id, entry] of Object.entries(published.metrics)) {
    assert.equal(entry.id, id);
    assert.ok(entry.status, `metric ${id} keeps status`);
    assert.ok(!('source' in entry) && !('calculation' in entry) && !('thresholds' in entry), `metric ${id} omits static definitions supplied by scorecard-metrics.json`);
  }
  assert.ok(published.metrics.agent_availability.value?.agents?.length, 'agent availability value required by the contract is retained');
  for (const id of ['agent_availability', 'agent_failures_and_stalled', 'data_freshness_and_coverage']) {
    if (scorecard.metrics[id]?.value !== undefined) assert.ok('value' in published.metrics[id], `${id} value is retained when present`);
  }
  assert.equal(published.metrics.property_boundaries.value, undefined, 'duplicated large metric values are omitted');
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

test('private engineering dispatch uses only the allowlisted workflow token, endpoint and fixed ref', async () => {
  const policies = loadPolicies();
  const now = new Date('2026-12-28T00:10:00.000Z');
  const store = createMemoryStore({ now: () => now });
  const first = await createReplayTask({ store, policies, replayCase: 'site-intelligence-point-basis', taskId: 'test-private-dispatch', actor: 'operator-control', now });
  assert.equal(first.task.repo, 'danjspg/openlist');
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method, headers: options.headers, body: options.body ? JSON.parse(options.body) : null });
    return { ok: true, status: 204, text: async () => '' };
  };
  const env = { OPENLIST_OPS_TOKEN: 'ops-secret-value-not-for-agent', GITHUB_TOKEN: 'public-token' };
  const allowance = { available: true, maxPercent: 5, remainingPercent: 95, highestMeter: 'weekly', resetsAt: '2027-01-04T00:00:00.000Z' };
  const result = await dispatchPendingEngineeringTasks({ store, policies, env, now, allowance, githubToken: 'public-token', fetchImpl, actor: 'coordinator' });
  assert.deepEqual(result.dispatched.map((entry) => entry.taskId), ['test-private-dispatch']);
  assert.equal(calls.length, 1);
  const target = privateEngineeringDispatchTarget();
  assert.equal(target.repo, 'danjspg/openlist');
  assert.equal(target.workflow, 'agent-engineering.yml');
  assert.equal(target.ref, 'main');
  assert.equal(calls[0].url, 'https://api.github.com/repos/danjspg/openlist/actions/workflows/agent-engineering.yml/dispatches');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers.authorization, 'Bearer ops-secret-value-not-for-agent');
  assert.deepEqual(calls[0].body, { ref: 'main', inputs: { task_id: 'test-private-dispatch' } });
  const stored = (await store.get('agent_engineering_task', 'test-private-dispatch')).result;
  assert.equal(stored.status, 'queued');
  assert.equal(stored.dispatch.actor, 'coordinator');
  assert.equal(stored.dispatch.method, 'workflow_dispatch');
  assert.equal(stored.dispatch.workflow, 'agent-engineering.yml');
  assert.equal(stored.dispatch.ref, 'main');
  assert.equal(stored.dispatch.tokenEnv, 'OPENLIST_OPS_TOKEN');
  assert.equal(stored.dispatch.attempts, 1);
  assert.ok(!JSON.stringify(stored).includes('ops-secret-value-not-for-agent'), 'token value must never be stored');

  // Duplicate dispatch while the workflow is in flight is suppressed.
  const duplicate = await dispatchPendingEngineeringTasks({ store, policies, env, now, allowance, githubToken: 'public-token', fetchImpl, actor: 'coordinator' });
  assert.equal(duplicate.dispatched.length, 0);
  assert.equal(duplicate.skipped[0].reason, 'dispatch_inflight_grace');
  assert.equal(calls.length, 1);

  // A runner-side deferral followed by operator-free coordinator retry reuses the same task and branch.
  const rowBeforeRetry = (await store.get('agent_engineering_task', 'test-private-dispatch')).result;
  rowBeforeRetry.status = 'awaiting_dispatch';
  rowBeforeRetry.dispatch = { ...rowBeforeRetry.dispatch, lastResult: 'deferred_by_runner', lastReason: 'deferred_allowance_hard_limit', lastAttemptAt: '2026-12-28T00:10:00.000Z' };
  await store.put('agent_engineering_task', 'test-private-dispatch', { input: { taskId: 'test-private-dispatch' }, result: rowBeforeRetry, status: 'completed' });
  const retry = await dispatchPendingEngineeringTasks({ store, policies, env, now: new Date('2026-12-28T00:26:00.000Z'), allowance, githubToken: 'public-token', fetchImpl, actor: 'coordinator' });
  assert.deepEqual(retry.dispatched.map((entry) => entry.taskId), ['test-private-dispatch']);
  assert.equal(calls.length, 2);
  const rows = await store.list('agent_engineering_task', { limit: 100 });
  assert.equal(rows.length, 1, 'retries must not create duplicate engineering tasks');
  assert.equal(rows[0].result.taskId, 'test-private-dispatch');
  assert.equal(rows[0].result.dispatch.attempts, 2);

  // Completed task dispatch is skipped without any HTTP call.
  rowBeforeRetry.status = 'merged';
  await store.put('agent_engineering_task', 'test-private-dispatch', { input: { taskId: 'test-private-dispatch' }, result: rowBeforeRetry, status: 'completed' });
  const mergedDispatch = await dispatchEngineeringTask({ store, task: rowBeforeRetry, env, fetchImpl, now: new Date('2026-12-28T01:00:00.000Z') });
  assert.equal(mergedDispatch.skipped, true);
  assert.equal(mergedDispatch.reason, 'task_status_merged');
  assert.equal(calls.length, 2);

  const invalid = await dispatchEngineeringTask({ store, task: { ...rowBeforeRetry, taskId: '../bad task' }, env, fetchImpl });
  assert.equal(invalid.dispatched, false);
  assert.equal(invalid.reason, 'invalid_task_id');

  // Authorization failure from the provider is recorded safely with explicit owner action and deferral state.
  const authStore = createMemoryStore({ now: () => new Date('2026-12-28T01:00:00.000Z') });
  await createReplayTask({ store: authStore, policies, replayCase: 'site-intelligence-point-basis', taskId: 'test-auth-dispatch', actor: 'operator-control', now: new Date('2026-12-28T01:00:00.000Z') });
  const denied = await dispatchPendingEngineeringTasks({
    store: authStore, policies, env, now: new Date('2026-12-28T01:00:00.000Z'), allowance,
    fetchImpl: async () => ({
      ok: false, status: 403,
      headers: { get: (name) => (String(name).toLowerCase() === 'x-accepted-github-permissions' ? 'actions=write' : null) },
      text: async () => JSON.stringify({ message: 'Resource not accessible by personal access token' }),
    }),
  });
  assert.equal(denied.dispatched.length, 0);
  assert.equal(denied.deferred.length, 1);
  const authTask = (await authStore.get('agent_engineering_task', 'test-auth-dispatch')).result;
  assert.equal(authTask.status, 'awaiting_dispatch');
  assert.equal(authTask.dispatch.lastResult, 'dispatch_failed');
  assert.equal(authTask.dispatch.ownerActionRequired, true);
  assert.match(authTask.dispatch.detail, /HTTP 403/);
  assert.match(authTask.dispatch.detail, /accepted-permissions=actions=write/);
  assert.match(authTask.dispatch.detail, /Resource not accessible by personal access token/);
  assert.equal(authTask.deferral.reason, 'dispatch_authorization_failed');
  assert.equal(authTask.deferral.httpStatus, 403);
  assert.equal(authTask.deferral.ownerActionRequired, true);
  assert.ok(!JSON.stringify(authTask).includes('ops-secret-value-not-for-agent'));
});

test('coordinator gates engineering dispatch on allowance and budget and defers without model or API calls', async () => {
  const policies = loadPolicies();
  const userId = 'test-gated-dispatch';
  const budgetStore = createMemoryStore({ now: () => new Date('2026-12-27T18:00:00.000Z') });
  await createReplayTask({ store: budgetStore, policies, replayCase: 'site-intelligence-point-basis', taskId: userId, actor: 'operator-control', now: new Date('2026-12-27T18:00:00.000Z') });
  await budgetStore.put('agent_budget', 'day:2026-12-27', {
    input: { dayKey: '2026-12-27' },
    result: { used_tokens: 590000, reserved_tokens: 0, calls: 20, used_cost_usd: 0, limit_tokens: 600000 },
    status: 'completed',
  });
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: true, status: 204, text: async () => '' }; };
  const allowanceGood = { available: true, maxPercent: 5, remainingPercent: 95, highestMeter: 'weekly', resetsAt: '2027-01-04T00:00:00.000Z' };
  const env = { OPENLIST_OPS_TOKEN: 'ops-secret' };
  const budgetDeferred = await dispatchPendingEngineeringTasks({ store: budgetStore, policies, env, now: new Date('2026-12-27T18:00:00.000Z'), allowance: allowanceGood, fetchImpl });
  assert.equal(budgetDeferred.dispatched.length, 0);
  assert.equal(budgetDeferred.deferred[0].reason, 'daily_token_limit_exceeded');
  assert.equal(calls, 0);
  const afterBudgetDeferral = (await budgetStore.get('agent_engineering_task', userId)).result;
  assert.equal(afterBudgetDeferral.status, 'awaiting_dispatch');
  assert.equal(afterBudgetDeferral.deferral.reason, 'daily_token_limit_exceeded');
  assert.equal(afterBudgetDeferral.dispatch.actor, null);

  // Allowance hard limit (>=90%) also defers a P2 replay without dispatch.
  const allowanceStore = createMemoryStore({ now: () => new Date('2026-12-27T18:00:00.000Z') });
  await createReplayTask({ store: allowanceStore, policies, replayCase: 'site-intelligence-point-basis', taskId: 'test-allowance-dispatch', actor: 'operator-control', now: new Date('2026-12-27T18:00:00.000Z') });
  const hardLimit = await dispatchPendingEngineeringTasks({ store: allowanceStore, policies, env, now: new Date('2026-12-27T18:00:00.000Z'), allowance: { available: true, maxPercent: 91, remainingPercent: 9, highestMeter: 'weekly', resetsAt: '2026-12-28T00:00:00.000Z' }, fetchImpl });
  assert.equal(hardLimit.deferred[0].reason, 'deferred_allowance_hard_limit');
  assert.equal(calls, 0);
  const afterAllowanceDeferral = (await allowanceStore.get('agent_engineering_task', 'test-allowance-dispatch')).result;
  assert.equal(afterAllowanceDeferral.status, 'awaiting_dispatch');

  // After allowance/day reset the same outstanding task dispatches automatically.
  const afterReset = await dispatchPendingEngineeringTasks({ store: allowanceStore, policies, env, now: new Date('2026-12-28T00:10:00.000Z'), allowance: allowanceGood, fetchImpl });
  assert.deepEqual(afterReset.dispatched.map((entry) => entry.taskId), ['test-allowance-dispatch']);
  assert.equal(calls, 1);
});

test('engineering task creation is idempotent across statuses and replay cases keep protected paths read-only', async () => {
  const policies = loadPolicies();
  const now = new Date('2026-12-28T00:10:00.000Z');
  const store = createMemoryStore({ now: () => now });
  const first = await createEngineeringTask({ store, policies, repo: 'danjspg/openlist', source: 'replay', replayCase: 'site-intelligence-point-basis', taskId: 'test-idempotent-task', now, actor: 'operator-control' });
  assert.equal(first.created, true);
  first.task.status = 'failed';
  await store.put('agent_engineering_task', 'test-idempotent-task', { input: { taskId: 'test-idempotent-task' }, result: first.task, status: 'completed' });
  const again = await createEngineeringTask({ store, policies, repo: 'danjspg/openlist', source: 'replay', replayCase: 'site-intelligence-point-basis', taskId: 'test-idempotent-task', now, actor: 'incident-response' });
  assert.equal(again.created, false);
  assert.equal(again.task.taskId, 'test-idempotent-task');
  assert.equal(again.task.status, 'failed');
  const rows = await store.list('agent_engineering_task', { limit: 100 });
  assert.equal(rows.length, 1);
  const replay = loadReplayCases()['site-intelligence-point-basis'];
  assert.ok(replay, 'expected second historical replay case');
  assert.equal(replay.severity, 'P2');
  assert.ok(replay.baseRef.startsWith('replay/'));
  assert.equal(replay.prBase, replay.baseRef);
  assert.ok(replay.allowedPathPrefixes.includes('lib/planning-geo-enrichment-presentation.ts'));
  assert.ok(!replay.allowedPathPrefixes.some((prefix) => prefix.startsWith('.github/workflows')));
  assert.ok(replay.readOnlyPathPrefixes.includes('components/planning/PlanningSiteIntelligence.tsx'));
});

test('pull-request CI failures are not production incidents and closed-incident engineering tasks are cancelled before dispatch', async () => {
  assert.equal(isProductionWorkflowFailureRun({ event: 'pull_request', headBranch: 'feat/example' }), false);
  assert.equal(isProductionWorkflowFailureRun({ event: 'pull_request_target' }), false);
  assert.equal(isProductionWorkflowFailureRun({ event: 'merge_group' }), false);
  assert.equal(isProductionWorkflowFailureRun({ event: 'push', headBranch: 'feat/example' }), false);
  assert.equal(isProductionWorkflowFailureRun({ event: 'push', headBranch: 'main' }), true);
  assert.equal(isProductionWorkflowFailureRun({ event: 'schedule', headBranch: 'main' }), true);
  assert.equal(isProductionWorkflowFailureRun({ event: 'workflow_dispatch', headBranch: 'main' }), true);

  const policies = loadPolicies();
  const now = new Date('2026-12-28T00:10:00.000Z');
  const store = createMemoryStore({ now: () => now });
  await store.put('agent_incident', 'inc-test-closed', {
    input: { incidentId: 'inc-test-closed' },
    result: { incidentId: 'inc-test-closed', status: 'closed', category: 'workflow_failure', ownerAgent: 'incident-response', severity: 'P2' },
    status: 'completed',
  });
  const created = await createEngineeringTask({
    store,
    policies,
    incident: { incidentId: 'inc-test-closed', ownerAgent: 'incident-response', severity: 'P2', title: 'Closed incident task', summary: 'Already resolved' },
    repo: 'danjspg/public-data-worker',
    source: 'incident',
    ownerAgent: 'incident-response',
    severity: 'P2',
    now,
    actor: 'data-workflow-operations',
  });
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: true, status: 204, text: async () => '' }; };
  const result = await dispatchPendingEngineeringTasks({
    store, policies, env: { GITHUB_TOKEN: 'public-token' }, now,
    allowance: { available: true, maxPercent: 5, remainingPercent: 95, highestMeter: 'weekly', resetsAt: '2027-01-04T00:00:00.000Z' },
    githubToken: 'public-token', fetchImpl,
  });
  assert.equal(result.dispatched.length, 0);
  assert.equal(result.skipped[0].reason, 'incident_closed_before_dispatch');
  assert.equal(calls, 0);
  const row = (await store.get('agent_engineering_task', created.task.taskId)).result;
  assert.equal(row.status, 'cancelled');
  assert.equal(row.cancellation.reason, 'incident_closed_before_dispatch');
});

test('OPENLIST_OPS_TOKEN is restricted to coordinator orchestration steps and scrubbed from coding agent environment', () => {
  const workflow = (name) => readFileSync(join(process.cwd(), '.github', 'workflows', name), 'utf8');
  for (const name of [
    'agent-engineering.yml', 'agent-quality-review.yml', 'agent-quality-review-durable.yml', 'agent-weekly-quality.yml',
    'agent-weekly-product.yml', 'agent-workflow-failure.yml', 'agent-control.yml', 'agent-watchdog.yml',
    'agent-verify-credentials.yml', 'agent-fixture-validation.yml',
  ]) {
    assert.ok(!workflow(name).includes('OPENLIST_OPS_TOKEN'), `${name} must not receive OPENLIST_OPS_TOKEN`);
  }
  for (const [name, marker] of [['agent-ops-cycle.yml', '- name: Operations coordinator'], ['agent-daily-review.yml', '- name: Coordinator metrics publication']]) {
    const text = workflow(name);
    const matches = text.match(/^\s*OPENLIST_OPS_TOKEN:/gm) || [];
    assert.equal(matches.length, 1, `${name} must expose OPENLIST_OPS_TOKEN only once`);
    assert.ok(text.indexOf('OPENLIST_OPS_TOKEN:') > text.indexOf(marker), `${name} token must be scoped to the coordinator step`);
    assert.ok(text.indexOf('OPENLIST_OPS_TOKEN:') > text.indexOf('steps:'), `${name} token must not be global job env`);
  }
  const isolated = buildIsolatedOpenCodeEnv({
    baseEnv: {
      PATH: '/usr/bin', OPENLIST_OPS_TOKEN: 'ops-secret', GITHUB_TOKEN: 'github-secret',
      WORKER_DATABASE_URL: 'postgres://secret', OPENCODE_API_KEY: 'model-key',
      OPENCODE_CREDENTIAL_EXPIRES_AT: '2027-01-20T00:00:00Z',
    },
    apiKey: 'model-key',
    dataRoot: '/tmp/isolated-opencode',
  });
  assert.equal(isolated.OPENCODE_API_KEY, 'model-key');
  for (const forbidden of ['OPENLIST_OPS_TOKEN', 'GITHUB_TOKEN', 'WORKER_DATABASE_URL', 'OPENCODE_CREDENTIAL_EXPIRES_AT']) {
    assert.equal(isolated[forbidden], undefined, `${forbidden} must never reach the coding agent`);
  }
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
  const autonomousReplay = evidence.replays.find((entry) => entry.taskId === 'replay-site-intelligence-point-basis-20261228');
  assert.ok(autonomousReplay, 'second verified replay must be recorded');
  assert.equal(autonomousReplay.classification, 'isolated_historical_replay');
  assert.equal(autonomousReplay.notLiveIncident, true);
  assert.equal(autonomousReplay.mergedToReplayBranch, true);
  assert.equal(autonomousReplay.mergedToMain, false);
  assert.equal(autonomousReplay.prNumber, 806);
  assert.equal(autonomousReplay.mergeCommit, 'ef7926bedb45b9dcaebc1c115c81a670872714a8');
  assert.equal(autonomousReplay.independentReview, true);
  assert.equal(autonomousReplay.reviewDecision, 'approved');
  assert.equal(autonomousReplay.recoveryVerified, true);
  assert.equal(autonomousReplay.incidentResolutionMode, 'replay_demonstration');
  assert.equal(autonomousReplay.productionReleaseEligible, false);
  assert.equal(autonomousReplay.productionReleasePerformed, false);
  assert.equal(autonomousReplay.productionReleaseGuardRefused, true);
  assert.equal(autonomousReplay.autonomy.fullyAutonomous, true);
  assert.equal(autonomousReplay.autonomy.operatorAssisted, false);
  assert.equal(autonomousReplay.autonomy.dispatchedBy, 'coordinator');
  assert.equal(autonomousReplay.autonomy.prCreatedByRunner, true);
  assert.equal(autonomousReplay.autonomy.operatorAssistanceCount, 0);
  assert.equal(autonomousReplay.validation.replayVerification.passed, true);
  assert.equal((evidence.pendingVerification || []).length, 0);
  const policies = loadPolicies();
  assert.equal(policies.phase2.baselineStartDate, '2026-12-28', 'observation period starts only after autonomous verification');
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
