import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateAudienceMeasurement } from '../agents/lib/audience.mjs';
import { loadRegistry, loadPolicies, loadScorecardMetrics } from '../agents/lib/config.mjs';
import { createMemoryStore } from '../agents/lib/store.mjs';
import { buildScorecard, renderScorecardMarkdown } from '../agents/lib/metrics.mjs';

const now = new Date('2027-01-02T06:30:00.000Z');

function snapshot(overrides = {}) {
  const base = {
    schemaVersion: 'audience-measurement-v1',
    available: true,
    checkedAt: '2027-01-02T05:30:00.000Z',
    credential: {
      name: 'CLOUDFLARE_ANALYTICS_READ_TOKEN',
      reportTokenSource: 'CLOUDFLARE_ANALYTICS_READ_TOKEN',
      dedicatedTokenUsed: true,
      expiresAt: '2027-04-01T00:00:00Z',
      expirySource: 'repository_variable_CLOUDFLARE_ANALYTICS_TOKEN_EXPIRES_AT',
      permissionsNote: 'Account Analytics Read; Zone Analytics Read scoped to openlist.ie; read-only credential; no value stored.',
    },
    experiment: { sampleRateDenominator: 20, existingQualifiedMarketKpiPreserved: true },
    windows: {
      '24h': {
        from: '2027-01-01T00:00:00.000Z',
        to: '2027-01-02T00:00:00.000Z',
        days: ['2027-01-01'],
        rawIrishPageviews: 900,
        dwell: {
          sampling: { sampleRateDenominator: 20, sampleObservations: 45 },
          buckets: { lt2: { estimatedPageviews: 180, ci95Low: 100, ci95High: 280, sampleSharePct: 20 } },
          cumulative: {
            atLeast2s: { estimatedPageviews: 720, ci95Low: 610, ci95High: 810, sampleSharePct: 80 },
            atLeast3s: { estimatedPageviews: 610, ci95Low: 500, ci95High: 720, sampleSharePct: 68 },
            atLeast5s: { estimatedPageviews: 430, ci95Low: 330, ci95High: 540, sampleSharePct: 48 },
          },
          trustedInteraction: { estimatedPageviews: 120, ci95Low: 70, ci95High: 210, sampleSharePct: 13 },
        },
        trustedInteractionSignals: { estimatedSampledTrustedInteractions: { estimatedPageviews: 120, ci95Low: 70, ci95High: 210, sampleSharePct: 13 } },
        qualifiedMarketViews: { events: 420 },
        marketEngagementEvents: { events: 130 },
        googleSearchConsoleClicks: { available: true, clicks: 310 },
        trafficQuality: {
          status: 'no_warnings_detected',
          classification: 'corroborated_growth_signal',
          warnings: {},
          daysWithWarnings: [],
          suspectedAutomationDays: [],
        },
      },
      '7d': {
        from: '2026-12-26T00:00:00.000Z',
        to: '2027-01-02T00:00:00.000Z',
        rawIrishPageviews: 5200,
        dwell: { sampling: { sampleRateDenominator: 20, sampleObservations: 260 }, cumulative: {} },
        qualifiedMarketViews: { events: 2500 },
        marketEngagementEvents: { events: 700 },
        googleSearchConsoleClicks: { available: true, clicks: 1800 },
      },
    },
    latestDay: {
      day: '2027-01-01',
      rawIrishPageviews: 900,
      automationSignals: {
        rawPageviewFactorVsTrailing7DayAverage: 1.4,
        qualifiedMarketViewFactorVsTrailing7DayAverage: 1.35,
        engagementFactorVsTrailing7DayAverage: 1.3,
        gscClickFactorVsTrailing7DayAverage: 1.25,
        warnings: [],
        classification: 'no_automation_signal_detected',
      },
    },
    rolling7DayTrend: Array.from({ length: 7 }, (_, index) => ({
      day: `2026-12-${String(26 + index).padStart(2, '0')}`,
      rawIrishPageviews: 700 + index * 20,
      estimatedVisibleAtLeast2s: { estimatedPageviews: 560 + index * 16, ci95Low: 500, ci95High: 620 },
      estimatedVisibleAtLeast3s: { estimatedPageviews: 470 + index * 14, ci95Low: 410, ci95High: 540 },
      estimatedVisibleAtLeast5s: { estimatedPageviews: 330 + index * 10, ci95Low: 280, ci95High: 390 },
      qualifiedMarketViews: 320 + index * 10,
      googleSearchConsoleClicks: { clicks: 230 + index * 5 },
      dwellSampleObservations: 35,
      warnings: {},
      suspectedAutomationDays: [],
      classification: 'no_automation_signal_detected',
    })),
  };
  return { ...base, ...overrides };
}

test('audience measurement evaluates genuine growth as green with uncertainty and trends', () => {
  const result = evaluateAudienceMeasurement(snapshot(), { now });
  assert.equal(result.status, 'green');
  assert.equal(result.growthAssessment, 'no_suspicious_spike_detected');
  assert.equal(result.rawIrishPageviews24h, 900);
  assert.equal(result.qualifiedMarketViews24h, 420);
  assert.equal(result.googleSearchConsoleClicks24h, 310);
  assert.equal(result.estimatedVisiblePageviews24h.atLeast5s.estimatedPageviews, 430);
  assert.equal(result.estimatedVisiblePageviews24h.atLeast5s.ci95Low, 330);
  assert.equal(result.dwellExperiment.sampleObservations24h, 45);
  assert.equal(result.dwellExperiment.collecting, false);
  assert.equal(result.rolling7DayTrend.length, 7);
  assert.equal(result.metric.id, 'audience_measurement_quality');
  assert.equal(result.metric.status, 'green');
  assert.equal(result.credentialExpiry.name, 'CLOUDFLARE_ANALYTICS_READ_TOKEN');
  assert.equal(result.credentialExpiry.dedicatedTokenUsed, true);
  assert.equal(result.credentialExpiry.status, 'green');
  assert.equal(result.credentialExpiry.expiresAt, '2027-04-01T00:00:00.000Z');
  assert.ok(result.credentialExpiry.daysRemaining > 30);
  assert.equal(result.metric.value.analyticsDedicatedTokenUsed, true);
  assert.equal(result.metric.value.analyticsTokenStatus, 'green');
  assert.match(result.ownerAction, /24h\/72h\/7d reviews/);
});

test('dedicated analytics read token expiry is monitored for amber, red, missing and fallback states', () => {
  const setCredential = overrides => {
    const value = snapshot();
    value.credential = { ...value.credential, ...overrides };
    return value;
  };
  const amber = evaluateAudienceMeasurement(setCredential({ expiresAt: '2027-01-25T06:30:00.000Z' }), { now });
  assert.equal(amber.credentialExpiry.status, 'amber');
  assert.equal(amber.credentialExpiry.reason, 'analytics_read_token_expires_within_30_days');
  const red = evaluateAudienceMeasurement(setCredential({ expiresAt: '2027-01-08T00:00:00.000Z' }), { now });
  assert.equal(red.credentialExpiry.status, 'red');
  assert.equal(red.credentialExpiry.reason, 'analytics_read_token_expires_within_7_days');
  const expired = evaluateAudienceMeasurement(setCredential({ expiresAt: '2027-01-01T00:00:00.000Z' }), { now });
  assert.equal(expired.credentialExpiry.status, 'red');
  assert.equal(expired.credentialExpiry.reason, 'analytics_read_token_expired');
  const unavailable = evaluateAudienceMeasurement(setCredential({ expiresAt: null }), { now });
  assert.equal(unavailable.credentialExpiry.status, 'unavailable');
  assert.equal(unavailable.credentialExpiry.reason, 'analytics_token_expiry_metadata_unavailable');
  const fallback = evaluateAudienceMeasurement(setCredential({ dedicatedTokenUsed: false, reportTokenSource: 'CLOUDFLARE_API_TOKEN' }), { now });
  assert.equal(fallback.credentialExpiry.status, 'amber');
  assert.equal(fallback.credentialExpiry.reason, 'analytics_report_used_non_dedicated_fallback_token');
});

test('audience measurement marks suspicious raw spikes amber and severe domination red', () => {
  const suspicious = snapshot({
    windows: {
      ...snapshot().windows,
      '24h': {
        ...snapshot().windows['24h'],
        trafficQuality: {
          status: 'suspected_automation_or_anomaly',
          classification: 'suspected_automation_unconfirmed_actor',
          warnings: { raw_spike_not_matched_by_qualified_market_views: 1, systematic_street_estate_singleton_traversal_signal: 1 },
          daysWithWarnings: ['2027-01-01'],
          suspectedAutomationDays: ['2027-01-01'],
        },
      },
    },
    latestDay: {
      day: '2027-01-01',
      automationSignals: {
        rawPageviewFactorVsTrailing7DayAverage: 3.2,
        qualifiedMarketViewFactorVsTrailing7DayAverage: 1.1,
        gscClickFactorVsTrailing7DayAverage: 1.05,
        warnings: ['raw_spike_not_matched_by_qualified_market_views'],
        classification: 'suspected_automation_unconfirmed_actor',
      },
    },
  });
  const amber = evaluateAudienceMeasurement(suspicious, { now });
  assert.equal(amber.status, 'amber');
  assert.equal(amber.growthAssessment, 'suspicious_raw_spike_or_automation_signal');
  assert.deepEqual(amber.trafficQuality.suspectedAutomationDays, ['2027-01-01']);
  assert.equal(amber.metric.value.notUniqueVisitors, true);

  const severe = snapshot({
    windows: {
      ...suspicious.windows,
    },
    latestDay: {
      day: '2027-01-01',
      automationSignals: {
        ...suspicious.latestDay.automationSignals,
        rawPageviewFactorVsTrailing7DayAverage: 6,
      },
    },
  });
  assert.equal(evaluateAudienceMeasurement(severe, { now }).status, 'red');
  assert.match(evaluateAudienceMeasurement(severe, { now }).customerImpact, /Raw audience growth cannot be treated as genuine/);
});

test('audience measurement reports stale, unavailable, missing GSC and collecting experiment honestly', () => {
  assert.equal(evaluateAudienceMeasurement(null, { now }).status, 'unavailable');
  assert.equal(evaluateAudienceMeasurement({ available: false, reason: 'audience_report_unavailable' }, { now }).status, 'unavailable');
  assert.equal(evaluateAudienceMeasurement(snapshot({ checkedAt: '2026-12-30T00:00:00.000Z' }), { now }).status, 'amber');
  assert.equal(evaluateAudienceMeasurement(snapshot({ checkedAt: '2026-12-30T00:00:00.000Z' }), { now }).reason, 'stale_audience_analytics_snapshot');
  const noGsc = snapshot();
  noGsc.windows['24h'].googleSearchConsoleClicks = { available: false, clicks: null };
  assert.equal(evaluateAudienceMeasurement(noGsc, { now }).reason, 'gsc_clicks_unavailable_for_growth_corroboration');
  const noSamples = snapshot();
  noSamples.windows['24h'].dwell.sampling.sampleObservations = 0;
  const collecting = evaluateAudienceMeasurement(noSamples, { now });
  assert.equal(collecting.status, 'amber');
  assert.equal(collecting.reason, 'dwell_experiment_collecting_no_samples_yet');
  assert.equal(collecting.dwellExperiment.collecting, true);
});

test('scorecard publishes audience measurement metric and human summary without claiming unique visitors', async () => {
  const store = createMemoryStore({ now: () => now });
  await store.put('agent_health', 'latest:audience_analytics', {
    input: { key: 'latest:audience_analytics' },
    result: snapshot(),
    status: 'completed',
    completedAt: now.toISOString(),
  });
  const scorecard = await buildScorecard({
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
  assert.equal(scorecard.audienceMeasurement.status, 'green');
  assert.equal(scorecard.metrics.audience_measurement_quality.status, 'green');
  assert.equal(scorecard.metrics.audience_measurement_quality.value.rawIrishPageviews24h, 900);
  assert.equal(scorecard.metrics.analytics_token_expiry.status, 'green');
  assert.equal(scorecard.metrics.analytics_token_expiry.value.daysRemaining, scorecard.audienceMeasurement.credentialExpiry.daysRemaining);
  assert.equal(scorecard.audienceMeasurement.credentialExpiry.dedicatedTokenUsed, true);
  assert.match(scorecard.metrics.audience_measurement_quality.calculation, /not verified unique visitors/i);
  const markdown = renderScorecardMarkdown(scorecard);
  assert.match(markdown, /Audience measurement/);
  assert.match(markdown, /analytics token 2027-04-01T00:00:00.000Z/);
  assert.match(markdown, /not verified unique visitors/);
});

test('scorecard surfaces analytics token expiry warnings as monitoring blind spots', async () => {
  const store = createMemoryStore({ now: () => now });
  const expiring = snapshot();
  expiring.credential = { ...expiring.credential, expiresAt: '2027-01-20T00:00:00.000Z' };
  await store.put('agent_health', 'latest:audience_analytics', {
    input: { key: 'latest:audience_analytics' },
    result: expiring,
    status: 'completed',
    completedAt: now.toISOString(),
  });
  const scorecard = await buildScorecard({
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
  assert.equal(scorecard.metrics.analytics_token_expiry.status, 'amber');
  assert.ok(scorecard.monitoringBlindSpots.spots.some(spot => spot.id === 'analytics_read_token_expiry' && spot.status === 'partial'));
});
