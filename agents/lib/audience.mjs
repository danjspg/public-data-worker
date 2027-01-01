// Read-only evaluation of the private OpenList audience-measurement snapshot.
// Distinguishes corroborated audience growth from suspicious raw pageview
// spikes, reports sampling uncertainty and never treats estimated human
// traffic as verified unique visitors.

function metric(id, label, value, status, reason, extra = {}) {
  return { id, label, value, status, reason: reason || null, ...extra };
}

function parseDate(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function numberOrNull(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function compactVisible(entry) {
  if (!entry) return null;
  return {
    estimatedPageviews: numberOrNull(entry.estimatedPageviews),
    ci95Low: numberOrNull(entry.ci95Low),
    ci95High: numberOrNull(entry.ci95High),
    sampleSharePct: numberOrNull(entry.sampleSharePct),
  };
}

function compactWindow(window) {
  if (!window) return null;
  return {
    from: window.from || null,
    to: window.to || null,
    rawIrishPageviews: numberOrNull(window.rawIrishPageviews),
    estimatedVisibleAtLeast2s: compactVisible(window.dwell?.cumulative?.atLeast2s),
    estimatedVisibleAtLeast3s: compactVisible(window.dwell?.cumulative?.atLeast3s),
    estimatedVisibleAtLeast5s: compactVisible(window.dwell?.cumulative?.atLeast5s),
    trustedInteraction: compactVisible(window.trustedInteractionSignals?.estimatedSampledTrustedInteractions || window.dwell?.trustedInteraction),
    qualifiedMarketViews: numberOrNull(window.qualifiedMarketViews?.events),
    marketEngagementEvents: numberOrNull(window.marketEngagementEvents?.events),
    googleSearchConsoleClicks: numberOrNull(window.googleSearchConsoleClicks?.clicks),
    googleSearchConsoleAvailable: window.googleSearchConsoleClicks?.available === true,
    dwellSampleObservations: numberOrNull(window.dwell?.sampling?.sampleObservations),
    dwellSampleRateDenominator: numberOrNull(window.dwell?.sampling?.sampleRateDenominator),
    trafficQuality: window.trafficQuality ? {
      status: window.trafficQuality.status || null,
      classification: window.trafficQuality.classification || null,
      warnings: window.trafficQuality.warnings || {},
      warnedDays: window.trafficQuality.daysWithWarnings || [],
      suspectedAutomationDays: window.trafficQuality.suspectedAutomationDays || [],
    } : null,
  };
}

export function evaluateAudienceMeasurement(snapshot, { now = new Date(), evidenceMaxAgeHours = 36 } = {}) {
  const checkedMs = parseDate(snapshot?.checkedAt);
  const evidenceAgeHours = checkedMs === null ? null : Math.max(0, (now.getTime() - checkedMs) / 3600000);
  const evidenceFresh = checkedMs !== null && evidenceAgeHours <= evidenceMaxAgeHours;
  const latest24h = compactWindow(snapshot?.windows?.['24h']);
  const latest7d = compactWindow(snapshot?.windows?.['7d']);
  const latestDay = snapshot?.latestDay?.day || null;
  const automationSignals = snapshot?.latestDay?.automationSignals || {};
  const rawFactor = numberOrNull(automationSignals.rawPageviewFactorVsTrailing7DayAverage);
  const qualifiedFactor = numberOrNull(automationSignals.qualifiedMarketViewFactorVsTrailing7DayAverage);
  const engagementFactor = numberOrNull(automationSignals.engagementFactorVsTrailing7DayAverage);
  const gscFactor = numberOrNull(automationSignals.gscClickFactorVsTrailing7DayAverage);
  const warningCodes = Object.keys(latest24h?.trafficQuality?.warnings || {});
  const classification = latest24h?.trafficQuality?.classification || automationSignals.classification || 'unavailable';
  const suspectedDays = latest24h?.trafficQuality?.suspectedAutomationDays || [];
  const suspected = classification === 'suspected_automation_unconfirmed_actor' || suspectedDays.length > 0;
  const dwellSamples24h = numberOrNull(latest24h?.dwellSampleObservations);
  const dwellCollecting = dwellSamples24h === null || dwellSamples24h <= 0;
  const gscAvailable = latest24h?.googleSearchConsoleAvailable === true;
  const raw24h = numberOrNull(latest24h?.rawIrishPageviews);
  const qualified24h = numberOrNull(latest24h?.qualifiedMarketViews);
  const engagement24h = numberOrNull(latest24h?.marketEngagementEvents);
  const gsc24h = numberOrNull(latest24h?.googleSearchConsoleClicks);

  const credential = snapshot?.credential && typeof snapshot.credential === 'object' ? snapshot.credential : null;
  const credentialExpiresMs = parseDate(credential?.expiresAt);
  const credentialDaysRemaining = credentialExpiresMs === null
    ? null
    : Math.round(((credentialExpiresMs - now.getTime()) / 86400000) * 10) / 10;
  const credentialExpiryStatus = credentialDaysRemaining === null
    ? 'unavailable'
    : credentialDaysRemaining <= 0 || credentialDaysRemaining <= 7
      ? 'red'
      : credentialDaysRemaining <= 30
        ? 'amber'
        : credential?.dedicatedTokenUsed === false
          ? 'amber'
          : 'green';
  const credentialExpiryReason = credentialDaysRemaining === null
    ? 'analytics_token_expiry_metadata_unavailable'
    : credentialDaysRemaining <= 0
      ? 'analytics_read_token_expired'
      : credentialDaysRemaining <= 7
        ? 'analytics_read_token_expires_within_7_days'
        : credentialDaysRemaining <= 30
          ? 'analytics_read_token_expires_within_30_days'
          : credential?.dedicatedTokenUsed === false
            ? 'analytics_report_used_non_dedicated_fallback_token'
            : null;
  const credentialExpiry = {
    name: credential?.name || 'CLOUDFLARE_ANALYTICS_READ_TOKEN',
    available: credentialDaysRemaining !== null,
    expiresAt: credentialExpiresMs === null ? null : new Date(credentialExpiresMs).toISOString(),
    daysRemaining: credentialDaysRemaining,
    warningDays: 30,
    criticalDays: 7,
    dedicatedTokenUsed: credential?.dedicatedTokenUsed === true,
    reportTokenSource: credential?.reportTokenSource || null,
    permissionsNote: credential?.permissionsNote || null,
    status: credentialExpiryStatus,
    reason: credentialExpiryReason,
  };

  let growthAssessment = 'no_suspicious_spike_detected';
  if (suspected || warningCodes.includes('raw_spike_not_matched_by_qualified_market_views') || warningCodes.includes('raw_spike_not_matched_by_gsc_clicks')) {
    growthAssessment = 'suspicious_raw_spike_or_automation_signal';
  } else if (rawFactor !== null && rawFactor >= 2) {
    const corroborated = [qualifiedFactor, engagementFactor, gscFactor].some((factor) =>
      factor !== null && factor >= rawFactor * 0.6);
    growthAssessment = corroborated ? 'corroborated_growth_signal' : 'raw_growth_not_corroborated';
  } else if (warningCodes.length > 0) {
    growthAssessment = 'traffic_quality_warning';
  }

  const base = {
    available: snapshot?.available !== false && Boolean(snapshot),
    checkedAt: snapshot?.checkedAt || null,
    evidenceAgeHours: evidenceAgeHours === null ? null : Math.round(evidenceAgeHours * 10) / 10,
    fresh: evidenceFresh,
    latestDay,
    credentialExpiry,
    growthAssessment,
    rawIrishPageviews24h: raw24h,
    rawIrishPageviews7d: numberOrNull(latest7d?.rawIrishPageviews),
    rawPageviewFactorVsTrailing7DayAverage: rawFactor,
    qualifiedMarketViews24h: qualified24h,
    qualifiedMarketViews7d: numberOrNull(latest7d?.qualifiedMarketViews),
    qualifiedMarketViewFactorVsTrailing7DayAverage: qualifiedFactor,
    marketEngagementEvents24h: engagement24h,
    marketEngagementFactorVsTrailing7DayAverage: engagementFactor,
    googleSearchConsoleClicks24h: gsc24h,
    googleSearchConsoleAvailable: gscAvailable,
    gscClickFactorVsTrailing7DayAverage: gscFactor,
    estimatedVisiblePageviews24h: {
      atLeast2s: compactVisible(latest24h?.estimatedVisibleAtLeast2s),
      atLeast3s: compactVisible(latest24h?.estimatedVisibleAtLeast3s),
      atLeast5s: compactVisible(latest24h?.estimatedVisibleAtLeast5s),
    },
    trustedInteraction24h: compactVisible(latest24h?.trustedInteraction),
    dwellExperiment: {
      sampleRateDenominator: latest24h?.dwellSampleRateDenominator ?? numberOrNull(snapshot?.experiment?.sampleRateDenominator),
      sampleObservations24h: dwellSamples24h,
      sampleObservations7d: numberOrNull(latest7d?.dwellSampleObservations),
      collecting: dwellCollecting,
    },
    trafficQuality: {
      status: latest24h?.trafficQuality?.status || 'unavailable',
      classification,
      warnings: latest24h?.trafficQuality?.warnings || {},
      warningCodes,
      suspectedAutomationDays: suspectedDays,
      actorAttribution: 'unconfirmed; aggregate signals do not identify a named bot or person',
    },
    windows: { '24h': latest24h, '7d': latest7d },
    rolling7DayTrend: Array.isArray(snapshot?.rolling7DayTrend) ? snapshot.rolling7DayTrend.slice(-7).map(entry => ({
      day: entry.day || null,
      rawIrishPageviews: numberOrNull(entry.rawIrishPageviews),
      estimatedVisibleAtLeast2s: compactVisible(entry.estimatedVisibleAtLeast2s),
      estimatedVisibleAtLeast3s: compactVisible(entry.estimatedVisibleAtLeast3s),
      estimatedVisibleAtLeast5s: compactVisible(entry.estimatedVisibleAtLeast5s),
      qualifiedMarketViews: numberOrNull(entry.qualifiedMarketViews),
      googleSearchConsoleClicks: numberOrNull(entry.googleSearchConsoleClicks?.clicks),
      dwellSampleObservations: numberOrNull(entry.dwellSampleObservations),
      warnings: entry.warnings || {},
      suspectedAutomationDays: entry.suspectedAutomationDays || [],
      classification: entry.classification || null,
    })) : [],
    notes: snapshot?.notes || [],
    metricValue: {
      latestDay,
      growthAssessment,
      rawIrishPageviews24h: raw24h,
      rawIrishPageviews7d: numberOrNull(latest7d?.rawIrishPageviews),
      rawPageviewFactorVsTrailing7DayAverage: rawFactor,
      qualifiedMarketViews24h: qualified24h,
      qualifiedMarketViewFactorVsTrailing7DayAverage: qualifiedFactor,
      marketEngagementEvents24h: engagement24h,
      googleSearchConsoleClicks24h: gsc24h,
      googleSearchConsoleAvailable: gscAvailable,
      estimatedVisibleAtLeast2s24h: compactVisible(latest24h?.estimatedVisibleAtLeast2s),
      estimatedVisibleAtLeast3s24h: compactVisible(latest24h?.estimatedVisibleAtLeast3s),
      estimatedVisibleAtLeast5s24h: compactVisible(latest24h?.estimatedVisibleAtLeast5s),
      trustedInteraction24h: compactVisible(latest24h?.trustedInteraction),
      dwellSampleObservations24h: dwellSamples24h,
      dwellSampleRateDenominator: latest24h?.dwellSampleRateDenominator ?? null,
      trafficQualityClassification: classification,
      warningCodes,
      suspectedAutomationDays: suspectedDays,
      dwellExperimentCollecting: dwellCollecting,
      analyticsTokenExpiresAt: credentialExpiry.expiresAt,
      analyticsTokenDaysRemaining: credentialExpiry.daysRemaining,
      analyticsTokenStatus: credentialExpiry.status,
      analyticsDedicatedTokenUsed: credentialExpiry.dedicatedTokenUsed,
      notUniqueVisitors: true,
    },
  };

  const guidance = (status, reason) => {
    if (status === 'green') {
      return {
        cause: null,
        customerImpact: 'Audience reporting is fresh and no suspected automation or raw-spike divergence is currently flagged.',
        ownerAction: 'None; continue the dwell experiment and scheduled 24h/72h/7d reviews before changing the qualification threshold.',
      };
    }
    if (status === 'red') {
      return {
        cause: `Audience measurement integrity is severely affected (${reason || 'suspected automation spike dominates raw growth'}).`,
        customerImpact: 'Raw audience growth cannot be treated as genuine; public or commercial decisions must not rely on raw pageviews alone.',
        ownerAction: 'Treat raw pageviews as unreliable until corroborated; review private audience report, geographic attribution and edge request evidence; do not attribute to a named bot without corroboration.',
      };
    }
    return {
      cause: `Audience measurement requires review (${reason || 'warning'}).`,
      customerImpact: 'Audience reporting remains available but raw pageviews may overstate genuine human growth or sampling confidence may be limited.',
      ownerAction: 'Review traffic-quality warnings and dwell-experiment sampling uncertainty in the private report before treating raw pageviews as genuine growth.',
    };
  };

  const make = (status, reason, extra = {}) => {
    const guidanceText = guidance(status, reason);
    const value = base.metricValue;
    return {
      ...base,
      ...extra,
      status,
      reason: reason || null,
      ...guidanceText,
      metric: metric('audience_measurement_quality', 'Audience measurement quality and human-traffic confidence', value, status, reason),
    };
  };

  if (!snapshot) return make('unavailable', 'audience_analytics_snapshot_unavailable');
  if (snapshot.available === false) return make('unavailable', snapshot.reason || 'audience_analytics_report_unavailable');
  if (!evidenceFresh) return make('amber', 'stale_audience_analytics_snapshot');
  if (suspected && rawFactor !== null && rawFactor >= 5 && (
    (qualifiedFactor !== null && qualifiedFactor < rawFactor * 0.25) ||
    (gscFactor !== null && gscFactor < rawFactor * 0.25)
  )) {
    return make('red', 'suspected_automation_spike_dominates_raw_growth');
  }
  if (suspected) return make('amber', 'suspected_automation_signal_unconfirmed_actor');
  if (!gscAvailable) return make('amber', 'gsc_clicks_unavailable_for_growth_corroboration');
  if (dwellCollecting) return make('amber', 'dwell_experiment_collecting_no_samples_yet');
  if (warningCodes.length > 0) return make('amber', warningCodes.join('; '));
  if (growthAssessment === 'raw_growth_not_corroborated') return make('amber', 'raw_growth_not_corroborated');
  return make('green', null);
}
