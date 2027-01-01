import { credentialStatus } from './llm.mjs';
import { budgetSummary } from './budget.mjs';
import { buildBudgetGovernanceSummary } from './operating-model.mjs';
import { hoursSince, minutesSince } from './config.mjs';
import { isOpenIncident, SEVERITY_RANK } from './incidents.mjs';
import { redactObject, assertPublicSafe } from './redact.mjs';
import { evaluatePlanningLifecycleHealth } from './planning-lifecycle.mjs';
import { evaluateAudienceMeasurement } from './audience.mjs';

const OPEN_STATUSES = new Set(['open', 'acknowledged', 'investigating', 'contained', 'verifying', 'watching']);

function worst(statuses) {
  if (statuses.includes('red')) return 'red';
  if (statuses.includes('unavailable')) return 'unavailable';
  if (statuses.includes('amber')) return 'amber';
  return 'green';
}

function parseDate(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function mean(values) {
  if (!values.length) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function inWindow(value, nowMs, hours) {
  const ms = parseDate(value);
  return ms !== null && ms >= nowMs - hours * 3600_000 && ms <= nowMs + 60_000;
}

function metric(id, label, value, status, reason, extra = {}) {
  return { id, label, value, status, reason: reason || null, ...extra };
}

function rateLimitingSummary(cloudflare, authoritativeFresh) {
  if (authoritativeFresh) {
    const c = cloudflare.rateLimit || {};
    return {
      source: cloudflare.source,
      window: c.window || null,
      observedEvents: c.observedEvents ?? null,
      weightedBlockedRequests: Number(c.weightedRequests || 0),
      uniqueAffectedIpDigests: c.uniqueIps ?? null,
      effectiveEvidence: c.effectiveEvidence || null,
      suspectedLegitimateUserImpact: c.suspectedLegitimateUserImpact || null,
      mostAffectedRoutes: (c.mostAffectedRoutes || []).slice(0, 8),
      sevenDayWeightedBlockedRequests: Number(c.currentSevenDays?.weightedRequests || 0),
      previousSevenDayWeightedBlockedRequests: Number(c.previousSevenDays?.weightedRequests || 0),
      sevenDayChangePct: c.currentSevenDays?.comparedWithPreviousSevenDays?.changePct ?? null,
    };
  }
  return {
    boundedSampleRows: cloudflare.rateLimit?.boundedSampleRows ?? null,
    sampled: cloudflare.rateLimit?.sampled ?? null,
    weightedBlockedRequests: cloudflare.rateLimit?.weightedBlockedRequests ?? null,
    error1015SampleRows: cloudflare.rateLimit?.error1015SampleRows ?? null,
    http429Requests: cloudflare.http?.byStatus?.['429'] ?? null,
    http5xxRequests: Object.entries(cloudflare.http?.byStatus || {}).filter(([status]) => Number(status) >= 500).reduce((sum, [, count]) => sum + count, 0),
  };
}

export function evaluatePropertyBoundariesHealth(snapshot, { now = new Date(), evidenceMaxAgeHours = 36 } = {}) {
  const checkedMs = parseDate(snapshot?.checkedAt);
  const evidenceAgeHours = checkedMs === null ? null : Math.max(0, (now.getTime() - checkedMs) / 3600000);
  const evidenceFresh = checkedMs !== null && evidenceAgeHours <= evidenceMaxAgeHours;
  const base = {
    available: snapshot?.available !== false,
    checkedAt: snapshot?.checkedAt || null,
    evidenceAgeHours: evidenceAgeHours === null ? null : Math.round(evidenceAgeHours * 10) / 10,
    fresh: evidenceFresh,
    generation: snapshot?.manifest?.generation || null,
    sourceModifiedAt: snapshot?.manifest?.sourceModifiedAt || snapshot?.source?.sourceModifiedAt || null,
    archiveSha256: snapshot?.manifest?.archiveSha256 || null,
    archiveBytes: snapshot?.manifest?.archiveBytes ?? null,
    consecutiveCoreFailures: Number(snapshot?.consecutiveCoreFailures || 0),
    probes: {
      manifest: {
        ok: snapshot?.manifest?.ok === true,
        valid: snapshot?.manifest?.valid === true,
        invalid: snapshot?.manifest?.invalid === true,
        status: snapshot?.manifest?.status ?? null,
        latencyMs: snapshot?.manifest?.latencyMs ?? null,
        error: snapshot?.manifest?.error || null,
      },
      tile: {
        ok: snapshot?.tile?.ok === true,
        invalid: snapshot?.tile?.invalid === true,
        status: snapshot?.tile?.status ?? null,
        bytes: snapshot?.tile?.bytes ?? null,
        latencyMs: snapshot?.tile?.latencyMs ?? null,
        error: snapshot?.tile?.error || null,
      },
    },
    source: {
      available: snapshot?.source?.available === true,
      valid: snapshot?.source?.valid === true,
      licenceOk: snapshot?.source?.licenceOk ?? null,
      sourceModifiedAt: snapshot?.source?.sourceModifiedAt || null,
      sourceAgeDays: snapshot?.source?.sourceAgeDays ?? null,
      totalFeatures: snapshot?.source?.totalFeatures ?? null,
      matchesManifest: snapshot?.source?.matchesManifest ?? null,
      newerUnpublishedSource: snapshot?.source?.newerUnpublishedSource ?? null,
      processingState: snapshot?.source?.processingState || snapshot?.currency?.processingState || null,
      error: snapshot?.source?.error || null,
    },
    refreshWorkflow: {
      available: snapshot?.refreshWorkflow?.available === true,
      latestConclusion: snapshot?.refreshWorkflow?.latestRun?.conclusion ?? null,
      active: snapshot?.refreshWorkflow?.active === true,
      latestFailed: snapshot?.refreshWorkflow?.latestFailed === true,
      stale: snapshot?.refreshWorkflow?.stale === true,
      lastSuccessAt: snapshot?.refreshWorkflow?.lastSuccessAt || null,
      lastSuccessAgeHours: snapshot?.refreshWorkflow?.lastSuccessAgeHours ?? null,
    },
    cost: {
      storageBytesUpperBound: snapshot?.cost?.storageBytesUpperBound ?? null,
      storageGiB: snapshot?.cost?.storageGiB ?? null,
      freeTierGiB: snapshot?.cost?.freeTierGiB ?? 10,
      withinExpectedAllowance: snapshot?.cost?.withinExpectedAllowance === true,
      reason: snapshot?.cost?.reason || null,
    },
  };
  const make = (status, reason, value = base) => ({
    ...base,
    status,
    reason: reason || null,
    metric: metric('property_boundaries', 'Property Boundaries archive health', {
      generation: base.generation,
      sourceModifiedAt: base.sourceModifiedAt,
      archiveSha256: base.archiveSha256,
      archiveBytes: base.archiveBytes,
      manifestOk: base.probes.manifest.ok,
      manifestValid: base.probes.manifest.valid,
      tileOk: base.probes.tile.ok,
      tileBytes: base.probes.tile.bytes,
      sourceAvailable: base.source.available,
      sourceFingerprintMatches: base.source.matchesManifest,
      newerUnpublishedSource: base.source.newerUnpublishedSource,
      sourceAgeDays: base.source.sourceAgeDays,
      processingState: base.source.processingState,
      refreshWorkflowAvailable: base.refreshWorkflow.available,
      refreshWorkflowFailed: base.refreshWorkflow.latestFailed,
      refreshWorkflowStale: base.refreshWorkflow.stale,
      storageGiB: base.cost.storageGiB,
      costsWithinExpectedAllowance: base.cost.withinExpectedAllowance,
      evidenceAgeHours: base.evidenceAgeHours,
      consecutiveCoreFailures: base.consecutiveCoreFailures,
    }, status, reason),
  });
  if (!snapshot) return make('amber', 'property_boundaries_monitoring_evidence_unavailable');
  if (snapshot.available === false) return make('amber', snapshot.reason || 'property_boundaries_health_probe_unavailable');
  if (!evidenceFresh) return make('amber', 'stale_property_boundaries_monitoring_evidence');
  const manifest = snapshot.manifest || {};
  const tile = snapshot.tile || {};
  const source = snapshot.source || {};
  const refresh = snapshot.refreshWorkflow || {};
  const cost = snapshot.cost || {};
  const coreOk = manifest.ok === true && manifest.valid === true && manifest.invalid !== true && tile.ok === true && tile.invalid !== true;
  const invalidGeneration = manifest.invalid === true || tile.invalid === true || snapshot.invalidGeneration === true;
  if (invalidGeneration) return make('red', 'invalid_published_property_boundaries_generation');
  if (!coreOk && base.consecutiveCoreFailures >= 2) return make('red', 'sustained_property_boundaries_archive_or_tile_serving_failure');
  const warnings = [];
  if (!manifest.ok) warnings.push(manifest.error ? `manifest_unavailable:${manifest.error}` : 'manifest_unavailable');
  else if (!manifest.valid) warnings.push('manifest_invalid');
  if (!tile.ok) warnings.push(tile.error ? `tile_probe_failed:${tile.error}` : 'tile_probe_failed');
  if (source.available !== true) warnings.push(source.error ? `source_check_unavailable:${source.error}` : 'source_check_unavailable');
  else {
    if (source.valid === false) warnings.push('source_metadata_invalid');
    if (source.newerUnpublishedSource === true) {
      warnings.push((source.processingState || snapshot.currency?.processingState) === 'pending_beyond_window'
        ? 'source_update_pending_beyond_expected_processing_window'
        : 'source_update_pending');
    } else if (source.newerUnpublishedSource === null || source.newerUnpublishedSource === undefined) {
      warnings.push('source_fingerprint_unavailable');
    }
    if (snapshot.currency?.sourceStale === true || source.sourceStale === true) warnings.push('source_older_than_expected');
  }
  if (refresh.available !== true) warnings.push('refresh_workflow_status_unavailable');
  else {
    if (refresh.latestFailed === true) warnings.push('refresh_workflow_failed');
    if (refresh.stale === true) warnings.push('refresh_check_stale');
    if (refresh.active === true && source.newerUnpublishedSource === true) warnings.push('source_update_processing');
  }
  if (cost.available === false) warnings.push('cost_allowance_unavailable');
  else if (cost.withinExpectedAllowance !== true) warnings.push(cost.reason || 'unexpected_property_boundaries_cost_growth');
  return make(warnings.length ? 'amber' : 'green', warnings.join('; ') || null);
}

function zoningArchiveGuidance(status, reason) {
  if (status === 'green') {
    return {
      cause: null,
      customerImpact: 'Zoning maps are served from the current validated national PMTiles archive; no unexpected legacy fallback detected.',
      ownerAction: 'None.',
    };
  }
  if (status === 'red') {
    if (String(reason).includes('archive_and_legacy_map_unavailable')) {
      return {
        cause: 'Both the zoning PMTiles archive (manifest/tiles) and the legacy /api/zoning/map fallback probe are unavailable.',
        customerImpact: 'Zoning maps are unavailable to customers.',
        ownerAction: 'Restore the PMTiles manifest/tile path (shared R2 binding and edge handler) and/or the legacy zoning API/database; follow the incident response runbook.',
      };
    }
    if (String(reason).includes('invalid_published_zoning_archive_generation')) {
      return {
        cause: 'The published zoning manifest or tile metadata failed integrity validation.',
        customerImpact: 'Archive-backed zoning maps cannot be trusted; users may depend on legacy fallback.',
        ownerAction: 'Inspect the zoning_archive probe manifest/tile errors, keep fallback serving, and republish or restore the last validated archive generation.',
      };
    }
    return {
      cause: 'Zoning archive manifest/tile probes failed across consecutive observations.',
      customerImpact: 'Archive-backed zoning maps are degraded; legacy fallback may be carrying customer traffic.',
      ownerAction: 'Check the shared R2 manifest/tiles, edge handler and recent release, then restore the archive or confirm legacy fallback health.',
    };
  }
  const causes = String(reason || '').split('; ').filter(Boolean).map((item) => {
    if (item.startsWith('unexpected_legacy_map_fallback')) return 'customer legacy /api/zoning/map fallback activity exceeded the monitoring allowance while the archive was healthy';
    if (item.startsWith('cloudflare_r2_observability_unavailable')) return 'Cloudflare R2/request analytics telemetry is unavailable';
    if (item.startsWith('r2_') || item.includes('r2_') || item.includes('cost')) return 'measured or estimated R2 storage/Class A/B consumption exceeded the expected allowance';
    if (item.includes('stale_zoning_archive_monitoring_evidence')) return 'the daily zoning archive health telemetry snapshot is stale';
    if (item.includes('legacy_fallback')) return 'the legacy fallback probe failed while the archive was available';
    if (item.includes('refresh') || item.includes('source_')) return 'official source freshness or the refresh workflow needs attention';
    if (item.includes('probe') || item.includes('manifest')) return 'one or more archive probes are degraded';
    return item.replace(/_/g, ' ');
  });
  return {
    cause: causes.length ? causes.join('; ') : 'Zoning archive health warning reported by the scorecard.',
    customerImpact: 'Zoning maps remain available (archive or fallback), but freshness, serving path or cost headroom is degraded.',
    ownerAction: 'Review the zoning archive health details and refresh workflow; resolve the listed warning(s) and confirm the next probe is green.',
  };
}

export function evaluatePlanningMapArchiveHealth(snapshot, { now = new Date(), evidenceMaxAgeHours = 36 } = {}) {
  const checkedMs = parseDate(snapshot?.checkedAt);
  const evidenceAgeHours = checkedMs === null ? null : Math.max(0, (now.getTime() - checkedMs) / 3600000);
  const evidenceFresh = checkedMs !== null && evidenceAgeHours <= evidenceMaxAgeHours;
  const tile = snapshot?.tile || {};
  const metadata = snapshot?.metadata || {};
  const overlay = snapshot?.overlay || {};
  const refresh = snapshot?.refreshWorkflow || {};
  const parity = snapshot?.parity || {};
  const fallback = snapshot?.fallbackUsage || {};
  const cost = snapshot?.cost || {};
  const coverage = snapshot?.manifest?.coverage || {};
  const loadReduction = snapshot?.loadReduction || {};
  const builtMs = parseDate(snapshot?.manifest?.builtAt);
  const generationAgeHours = builtMs === null ? null : Math.round(Math.max(0, (now.getTime() - builtMs) / 3600000) * 10) / 10;
  const base = {
    available: snapshot?.available !== false,
    checkedAt: snapshot?.checkedAt || null,
    evidenceAgeHours: evidenceAgeHours === null ? null : Math.round(evidenceAgeHours * 10) / 10,
    fresh: evidenceFresh,
    generation: snapshot?.manifest?.generation || null,
    overlayGeneration: snapshot?.manifest?.overlay?.generation || null,
    builtAt: snapshot?.manifest?.builtAt || null,
    sourceCutoffAt: snapshot?.manifest?.sourceCutoffAt || null,
    generationAgeHours,
    archiveSha256: snapshot?.manifest?.archiveSha256 || null,
    archiveBytes: snapshot?.manifest?.archiveBytes ?? null,
    overlayBytes: snapshot?.manifest?.overlay?.bytes ?? null,
    coverage: {
      reconciliationPassed: parity.reconciliationPassed === true,
      activeApplicationCount: coverage.activeApplicationCount ?? null,
      exportedApplicationCount: coverage.exportedApplicationCount ?? null,
      excludedAuthorityCount: coverage.excludedAuthorityCount ?? null,
      excludedAuthorities: Array.isArray(coverage.excludedAuthorities) ? coverage.excludedAuthorities : [],
    },
    consecutiveCoreFailures: Number(snapshot?.consecutiveCoreFailures || 0),
    probes: {
      manifest: {
        ok: snapshot?.manifest?.ok === true,
        valid: snapshot?.manifest?.valid === true,
        invalid: snapshot?.manifest?.invalid === true,
        status: snapshot?.manifest?.status ?? null,
        latencyMs: snapshot?.manifest?.latencyMs ?? null,
        error: snapshot?.manifest?.error || null,
      },
      baseTile: {
        ok: tile.ok === true,
        invalid: tile.invalid === true,
        status: tile.status ?? null,
        bytes: tile.bytes ?? null,
        latencyMs: tile.latencyMs ?? null,
        error: tile.error || null,
      },
      metadata: {
        available: metadata.available === true,
        disabled: metadata.disabled === true,
        status: metadata.status ?? null,
        latencyMs: metadata.latencyMs ?? null,
        parityOk: metadata.parityOk ?? null,
        latencyOk: metadata.latencyOk ?? null,
        error: metadata.error || null,
      },
    },
    overlay: {
      present: overlay.present === true,
      generation: overlay.generation || null,
      builtAt: overlay.builtAt || null,
      ageMinutes: overlay.ageMinutes ?? null,
      maxExpectedLagMinutes: overlay.maxExpectedLagMinutes ?? 45,
      stale: overlay.stale === true,
    },
    refreshWorkflow: {
      available: refresh.available === true,
      latestConclusion: refresh.latestRun?.conclusion ?? null,
      active: refresh.active === true,
      latestFailed: refresh.latestFailed === true,
      stale: refresh.stale === true,
      lastSuccessAt: refresh.lastSuccessAt || null,
      lastSuccessAgeMinutes: refresh.lastSuccessAgeMinutes ?? null,
      recentFailureCount: Number.isInteger(refresh.recentFailureCount) ? refresh.recentFailureCount : null,
      consecutiveFailureCount: Number.isInteger(refresh.consecutiveFailureCount) ? refresh.consecutiveFailureCount : null,
      recentRunCount: Number.isInteger(refresh.recentRunCount) ? refresh.recentRunCount : null,
    },
    parity: {
      reconciliationPassed: parity.reconciliationPassed === true,
      apasGated: parity.apasGated ?? null,
      metadataParityOk: parity.metadataParityOk ?? null,
      metadataParityFailure: parity.metadataParityFailure === true,
      clientParityFailureCount: parity.clientParityFailureCount ?? null,
    },
    fallbackUsage: {
      available: fallback.available === true,
      loadedCount: fallback.loadedCount ?? null,
      fallbackCount: fallback.fallbackCount ?? null,
      parityFailureCount: fallback.parityFailureCount ?? null,
      fallbackRatePct: fallback.fallbackRatePct ?? null,
      checkedAt: fallback.checkedAt || null,
      error: fallback.error || null,
    },
    loadReduction: {
      available: loadReduction.available === true,
      windowHours: loadReduction.windowHours ?? 24,
      hybridLoadedViews: loadReduction.hybridLoadedViews ?? null,
      legacyBoundaryGeometryRequestsAvoided: loadReduction.legacyBoundaryGeometryRequestsAvoided ?? null,
      legacyFallbackRequests: loadReduction.legacyFallbackRequests ?? null,
      fallbackRatePct: loadReduction.fallbackRatePct ?? fallback.fallbackRatePct ?? null,
      method: loadReduction.method || null,
      error: loadReduction.error || fallback.error || null,
    },
    cost: {
      storageBytesUpperBound: cost.storageBytesUpperBound ?? null,
      storageGiB: cost.storageGiB ?? null,
      freeTierGiB: cost.freeTierGiB ?? 10,
      withinExpectedAllowance: cost.withinExpectedAllowance === true,
      sharedBucket: cost.sharedBucket || 'openlist-property-boundaries',
      archivePrefix: cost.archivePrefix || 'planning-boundaries/',
      sharedWith: cost.sharedWith || ['property-boundaries', 'zoning'],
      incrementalServing: cost.incrementalServing || null,
      reason: cost.reason || null,
    },
  };
  const make = (status, reason, value = base) => ({
    ...base,
    status,
    reason: reason || null,
    metric: metric('planning_map_archive', 'Hybrid planning map archive health', {
      generation: base.generation,
      overlayGeneration: base.overlayGeneration,
      builtAt: base.builtAt,
      generationAgeHours: base.generationAgeHours,
      archiveBytes: base.archiveBytes,
      manifestOk: base.probes.manifest.ok,
      manifestValid: base.probes.manifest.valid,
      baseTileOk: base.probes.baseTile.ok,
      baseTileBytes: base.probes.baseTile.bytes,
      metadataAvailable: base.probes.metadata.available,
      metadataDisabled: base.probes.metadata.disabled,
      metadataLatencyMs: base.probes.metadata.latencyMs,
      metadataParityOk: base.probes.metadata.parityOk,
      overlayPresent: base.overlay.present,
      overlayAgeMinutes: base.overlay.ageMinutes,
      overlayStale: base.overlay.stale,
      refreshWorkflowAvailable: base.refreshWorkflow.available,
      refreshWorkflowFailed: base.refreshWorkflow.latestFailed,
      refreshWorkflowStale: base.refreshWorkflow.stale,
      refreshFailureCount24h: base.refreshWorkflow.recentFailureCount,
      refreshConsecutiveFailureCount: base.refreshWorkflow.consecutiveFailureCount,
      fallbackUsageAvailable: base.fallbackUsage.available,
      fallbackLoadedCount: base.fallbackUsage.loadedCount,
      fallbackCount: base.fallbackUsage.fallbackCount,
      fallbackRatePct: base.fallbackUsage.fallbackRatePct,
      parityFailureCount: base.parity.clientParityFailureCount,
      reconciliationPassed: base.parity.reconciliationPassed,
      boundaryCoverageActiveApplications: base.coverage.activeApplicationCount,
      boundaryCoverageExportedApplications: base.coverage.exportedApplicationCount,
      boundaryCoverageExcludedAuthorities: base.coverage.excludedAuthorities,
      apasGated: base.parity.apasGated,
      loadReductionAvailable: base.loadReduction.available,
      hybridLoadedViews24h: base.loadReduction.hybridLoadedViews,
      legacyBoundaryGeometryRequestsAvoided24h: base.loadReduction.legacyBoundaryGeometryRequestsAvoided,
      storageGiB: base.cost.storageGiB,
      costsWithinExpectedAllowance: base.cost.withinExpectedAllowance,
      sharedBucket: base.cost.sharedBucket,
      incrementalServingCostsMonitored: Boolean(base.cost.incrementalServing),
      evidenceAgeHours: base.evidenceAgeHours,
      consecutiveCoreFailures: base.consecutiveCoreFailures,
    }, status, reason),
  });
  if (!snapshot) return make('amber', 'planning_map_archive_monitoring_evidence_unavailable');
  if (snapshot.available === false) return make('amber', snapshot.reason || 'planning_map_archive_health_probe_unavailable');
  if (!evidenceFresh) return make('amber', 'stale_planning_map_archive_monitoring_evidence');
  const manifest = snapshot.manifest || {};
  const metadataProbe = snapshot.metadata || {};
  const coreOk = manifest.ok === true && manifest.valid === true && manifest.invalid !== true
    && tile.ok === true && tile.invalid !== true;
  const invalidGeneration = manifest.invalid === true || tile.invalid === true || snapshot.invalidGeneration === true;
  if (invalidGeneration) return make('red', 'invalid_published_planning_map_archive_generation');
  if (!coreOk && base.consecutiveCoreFailures >= 2) return make('red', 'sustained_planning_map_archive_or_tile_serving_failure');
  if (metadataProbe.available === true && metadataProbe.latencyRed === true) return make('red', 'planning_map_archive_metadata_latency_exceeded');
  if (metadataProbe.available === true && metadataProbe.parityFailure === true) return make('red', 'planning_map_archive_metadata_parity_failure');
  if ((base.parity.clientParityFailureCount ?? 0) > 0) return make('red', 'planning_map_archive_client_parity_failure');
  const warnings = [];
  if (!manifest.ok) warnings.push(manifest.error ? `manifest_unavailable:${manifest.error}` : 'manifest_unavailable');
  else if (!manifest.valid) warnings.push('manifest_invalid');
  if (!tile.ok) warnings.push(tile.error ? `base_tile_probe_failed:${tile.error}` : 'base_tile_probe_failed');
  if (base.parity.reconciliationPassed !== true) warnings.push('archive_reconciliation_failed');
  if (base.coverage.exportedApplicationCount === null || base.coverage.exportedApplicationCount <= 0) warnings.push('boundary_coverage_unavailable');
  if (base.parity.apasGated !== true) warnings.push('apas_licensing_gate_not_applied');
  if (refresh.available !== true) warnings.push('refresh_workflow_status_unavailable');
  else {
    if (refresh.latestFailed === true) warnings.push('refresh_workflow_failed');
    if (refresh.stale === true) warnings.push('refresh_check_stale');
    if (!Number.isInteger(refresh.recentFailureCount) || !Number.isInteger(refresh.consecutiveFailureCount)) warnings.push('refresh_failure_telemetry_unavailable');
    else if (refresh.consecutiveFailureCount > 0) warnings.push(`refresh_failures_unresolved:${refresh.consecutiveFailureCount}`);
  }
  if (base.overlay.stale === true) warnings.push('overlay_generation_stale');
  if (!metadataProbe.available) {
    if (metadataProbe.disabled === true) warnings.push('hybrid_metadata_feature_flag_disabled');
    else warnings.push(metadataProbe.error ? `metadata_probe_failed:${metadataProbe.error}` : 'metadata_probe_failed');
  } else {
    if (metadataProbe.latencyMs > 1500) warnings.push('metadata_latency_above_target');
    if (metadataProbe.parityOk !== true) warnings.push('metadata_parity_not_verified');
  }
  if (!base.fallbackUsage.available) warnings.push(base.fallbackUsage.error ? `fallback_usage_unavailable:${base.fallbackUsage.error}` : 'fallback_usage_unavailable');
  else if ((base.fallbackUsage.fallbackCount ?? 0) > 0) warnings.push(`hybrid_fallback_used:${base.fallbackUsage.fallbackCount}`);
  if (base.fallbackUsage.available && (base.fallbackUsage.parityFailureCount ?? 0) > 0) warnings.push(`client_parity_failures:${base.fallbackUsage.parityFailureCount}`);
  if (base.fallbackUsage.available && !base.loadReduction.available) warnings.push('load_reduction_telemetry_unavailable');
  if (base.cost.available === false) warnings.push('cost_allowance_unavailable');
  else if (base.cost.withinExpectedAllowance !== true) warnings.push(base.cost.reason || 'unexpected_planning_map_archive_cost_growth');
  if (base.cost.incrementalServing === null || base.cost.incrementalServing === undefined) warnings.push('incremental_serving_cost_model_unavailable');
  return make(warnings.length ? 'amber' : 'green', warnings.join('; ') || null);
}

export function evaluateZoningArchiveHealth(snapshot, { now = new Date(), evidenceMaxAgeHours = 36 } = {}) {
  const checkedMs = parseDate(snapshot?.checkedAt);
  const evidenceAgeHours = checkedMs === null ? null : Math.max(0, (now.getTime() - checkedMs) / 3600000);
  const evidenceFresh = checkedMs !== null && evidenceAgeHours <= evidenceMaxAgeHours;
  const overviewTile = snapshot?.tiles?.overview || {};
  const detailTile = snapshot?.tiles?.detail || {};
  const legacySnapshot = snapshot?.legacy || {};
  const cloudflareSnapshot = snapshot?.cloudflare || {};
  const cloudflareR2 = cloudflareSnapshot.r2 || {};
  const cloudflareFallback = cloudflareSnapshot.fallback || {};
  const probeSummary = (probe) => ({
    ok: probe.ok === true,
    invalid: probe.invalid === true,
    status: probe.status ?? null,
    bytes: probe.bytes ?? null,
    latencyMs: probe.latencyMs ?? null,
    error: probe.error || null,
  });
  const base = {
    available: snapshot?.available !== false,
    checkedAt: snapshot?.checkedAt || null,
    evidenceAgeHours: evidenceAgeHours === null ? null : Math.round(evidenceAgeHours * 10) / 10,
    fresh: evidenceFresh,
    generation: snapshot?.manifest?.generation || null,
    sourceModifiedAt: snapshot?.manifest?.sourceModifiedAt || snapshot?.source?.sourceModifiedAt || null,
    archiveSha256: snapshot?.manifest?.archiveSha256 || null,
    archiveBytes: snapshot?.manifest?.archiveBytes ?? null,
    consecutiveCoreFailures: Number(snapshot?.consecutiveCoreFailures || 0),
    probes: {
      manifest: {
        ok: snapshot?.manifest?.ok === true,
        valid: snapshot?.manifest?.valid === true,
        invalid: snapshot?.manifest?.invalid === true,
        status: snapshot?.manifest?.status ?? null,
        latencyMs: snapshot?.manifest?.latencyMs ?? null,
        error: snapshot?.manifest?.error || null,
      },
      tiles: {
        overview: probeSummary(overviewTile),
        detail: probeSummary(detailTile),
      },
      legacy: {
        ok: legacySnapshot.ok === true,
        available: legacySnapshot.available === true || legacySnapshot.ok === true,
        status: legacySnapshot.status ?? null,
        latencyMs: legacySnapshot.latencyMs ?? null,
        featureCount: legacySnapshot.featureCount ?? null,
        error: legacySnapshot.error || null,
      },
    },
    source: {
      available: snapshot?.source?.available === true,
      valid: snapshot?.source?.valid === true,
      licenceOk: snapshot?.source?.licenceOk ?? null,
      sourceModifiedAt: snapshot?.source?.sourceModifiedAt || null,
      sourceAgeDays: snapshot?.source?.sourceAgeDays ?? null,
      totalFeatures: snapshot?.source?.totalFeatures ?? null,
      matchesManifest: snapshot?.source?.matchesManifest ?? null,
      newerUnpublishedSource: snapshot?.source?.newerUnpublishedSource ?? null,
      processingState: snapshot?.source?.processingState || snapshot?.currency?.processingState || null,
      error: snapshot?.source?.error || null,
    },
    refreshWorkflow: {
      available: snapshot?.refreshWorkflow?.available === true,
      latestConclusion: snapshot?.refreshWorkflow?.latestRun?.conclusion ?? null,
      active: snapshot?.refreshWorkflow?.active === true,
      latestFailed: snapshot?.refreshWorkflow?.latestFailed === true,
      stale: snapshot?.refreshWorkflow?.stale === true,
      lastSuccessAt: snapshot?.refreshWorkflow?.lastSuccessAt || null,
      lastSuccessAgeHours: snapshot?.refreshWorkflow?.lastSuccessAgeHours ?? null,
    },
    cloudflare: {
      available: cloudflareSnapshot.available === true,
      reason: cloudflareSnapshot.reason || null,
      queryVariant: cloudflareSnapshot.queryVariant || null,
      checkedAt: cloudflareSnapshot.checkedAt || null,
      window: cloudflareSnapshot.window || null,
      r2: {
        available: cloudflareR2.available === true,
        operations24h: cloudflareR2.operations24h ?? null,
        classA24h: cloudflareR2.classA24h ?? null,
        classB24h: cloudflareR2.classB24h ?? null,
        putObjects24h: cloudflareR2.putObjects24h ?? null,
        getObject20024h: cloudflareR2.getObject20024h ?? null,
        getObject40424h: cloudflareR2.getObject40424h ?? null,
        storageBytes: cloudflareR2.storage?.totalBytes ?? null,
        storageGiB: cloudflareR2.storage?.totalGiB ?? null,
        objectCount: cloudflareR2.storage?.objectCount ?? null,
        withinExpectedAllowance: cloudflareR2.withinExpectedAllowance === true,
        reason: cloudflareR2.reason || null,
      },
      fallback: {
        available: cloudflareFallback.available === true,
        archiveHealthy: cloudflareFallback.archiveHealthy === true,
        legacyMapRequests24h: cloudflareFallback.legacyMapRequests24h ?? null,
        manifestRequests24h: cloudflareFallback.manifestRequests24h ?? null,
        tileRequests24h: cloudflareFallback.tileRequests24h ?? null,
        fallbackEvents24h: cloudflareFallback.fallbackEvents24h ?? null,
        analyticsEngineAvailable: cloudflareFallback.analyticsEngineAvailable === true,
        zonePathTelemetryAvailable: cloudflareFallback.zonePathTelemetryAvailable === true,
        allowance24h: cloudflareFallback.legacyFallbackAllowance24h ?? null,
        unexpected: cloudflareFallback.unexpected === true ? true : cloudflareFallback.unexpected === false ? false : null,
        reason: cloudflareFallback.reason || null,
      },
    },
    cost: {
      storageBytesUpperBound: snapshot?.cost?.storageBytesUpperBound ?? null,
      storageGiB: snapshot?.cost?.storageGiB ?? null,
      freeTierGiB: snapshot?.cost?.freeTierGiB ?? 10,
      withinExpectedAllowance: snapshot?.cost?.withinExpectedAllowance === true,
      sharedBucket: snapshot?.cost?.sharedBucket || 'openlist-property-boundaries',
      archivePrefix: snapshot?.cost?.archivePrefix || 'zoning/',
      sharedWith: snapshot?.cost?.sharedWith || ['property-boundaries'],
      incrementalServing: snapshot?.cost?.incrementalServing || null,
      reason: snapshot?.cost?.reason || null,
    },
  };
  const make = (status, reason, value = base) => {
    const guidance = zoningArchiveGuidance(status, reason);
    return {
      ...base,
      status,
      reason: reason || null,
      cause: guidance.cause,
      customerImpact: guidance.customerImpact,
      ownerAction: guidance.ownerAction,
      guidance,
      metric: metric('zoning_archive', 'Land-use zoning archive health', {
        generation: base.generation,
        sourceModifiedAt: base.sourceModifiedAt,
        archiveSha256: base.archiveSha256,
        archiveBytes: base.archiveBytes,
        manifestOk: base.probes.manifest.ok,
        manifestValid: base.probes.manifest.valid,
        overviewTileOk: base.probes.tiles.overview.ok,
        overviewTileBytes: base.probes.tiles.overview.bytes,
        detailTileOk: base.probes.tiles.detail.ok,
        detailTileBytes: base.probes.tiles.detail.bytes,
        legacyFallbackOk: base.probes.legacy.ok,
        legacyFallbackAvailable: base.probes.legacy.available,
        legacyFallbackStatus: base.probes.legacy.status,
        sourceAvailable: base.source.available,
        sourceFingerprintMatches: base.source.matchesManifest,
        newerUnpublishedSource: base.source.newerUnpublishedSource,
        sourceAgeDays: base.source.sourceAgeDays,
        processingState: base.source.processingState,
        refreshWorkflowAvailable: base.refreshWorkflow.available,
        refreshWorkflowFailed: base.refreshWorkflow.latestFailed,
        refreshWorkflowStale: base.refreshWorkflow.stale,
        storageGiB: base.cost.storageGiB,
        costsWithinExpectedAllowance: base.cost.withinExpectedAllowance,
        sharedBucket: base.cost.sharedBucket,
        incrementalServingCostsMonitored: Boolean(base.cost.incrementalServing),
        cloudflareObservabilityAvailable: base.cloudflare.available,
        r2ConsumptionTelemetryAvailable: base.cloudflare.r2.available,
        r2ClassA24h: base.cloudflare.r2.classA24h,
        r2ClassB24h: base.cloudflare.r2.classB24h,
        r2StorageGiBActual: base.cloudflare.r2.storageGiB,
        r2WithinExpectedAllowance: base.cloudflare.r2.withinExpectedAllowance,
        fallbackTelemetryAvailable: base.cloudflare.fallback.available,
        legacyMapRequests24h: base.cloudflare.fallback.legacyMapRequests24h,
        fallbackEvents24h: base.cloudflare.fallback.fallbackEvents24h,
        analyticsEngineFallbackTelemetryAvailable: base.cloudflare.fallback.analyticsEngineAvailable,
        legacyFallbackAllowance24h: base.cloudflare.fallback.allowance24h,
        unexpectedLegacyFallback: base.cloudflare.fallback.unexpected,
        evidenceAgeHours: base.evidenceAgeHours,
        consecutiveCoreFailures: base.consecutiveCoreFailures,
      }, status, reason),
    };
  };
  if (!snapshot) return make('amber', 'zoning_archive_monitoring_evidence_unavailable');
  if (snapshot.available === false) return make('amber', snapshot.reason || 'zoning_archive_health_probe_unavailable');
  if (!evidenceFresh) return make('amber', 'stale_zoning_archive_monitoring_evidence');
  const manifest = snapshot.manifest || {};
  const source = snapshot.source || {};
  const refresh = snapshot.refreshWorkflow || {};
  const cost = snapshot.cost || {};
  const legacyOk = legacySnapshot.ok === true && legacySnapshot.available !== false && legacySnapshot.invalid !== true;
  const legacyAvailable = legacySnapshot.available === true || legacySnapshot.ok === true;
  const cloudflare = cloudflareSnapshot.available === true;
  const coreOk = manifest.ok === true && manifest.valid === true && manifest.invalid !== true
    && overviewTile.ok === true && overviewTile.invalid !== true
    && detailTile.ok === true && detailTile.invalid !== true;
  const invalidGeneration = manifest.invalid === true || overviewTile.invalid === true || detailTile.invalid === true || snapshot.invalidGeneration === true;
  if (invalidGeneration) return make('red', 'invalid_published_zoning_archive_generation');
  if (!coreOk && !legacyOk) return make('red', 'archive_and_legacy_map_unavailable');
  if (!coreOk && base.consecutiveCoreFailures >= 2) return make('red', 'sustained_zoning_archive_or_tile_serving_failure');
  const warnings = [];
  if (!manifest.ok) warnings.push(manifest.error ? `manifest_unavailable:${manifest.error}` : 'manifest_unavailable');
  else if (!manifest.valid) warnings.push('manifest_invalid');
  if (!overviewTile.ok) warnings.push(overviewTile.error ? `overview_tile_probe_failed:${overviewTile.error}` : 'overview_tile_probe_failed');
  if (!detailTile.ok) warnings.push(detailTile.error ? `detail_tile_probe_failed:${detailTile.error}` : 'detail_tile_probe_failed');
  if (!legacyOk) warnings.push(legacySnapshot.error ? `legacy_fallback_probe_failed:${legacySnapshot.error}` : 'legacy_fallback_probe_failed');
  if (source.available !== true) warnings.push(source.error ? `source_check_unavailable:${source.error}` : 'source_check_unavailable');
  else {
    if (source.valid === false) warnings.push('source_metadata_invalid');
    if (source.newerUnpublishedSource === true) {
      warnings.push((source.processingState || snapshot.currency?.processingState) === 'pending_beyond_window'
        ? 'source_update_pending_beyond_expected_processing_window'
        : 'source_update_pending');
    } else if (source.newerUnpublishedSource === null || source.newerUnpublishedSource === undefined) {
      warnings.push('source_fingerprint_unavailable');
    }
    if (snapshot.currency?.sourceStale === true || source.sourceStale === true) warnings.push('source_older_than_expected');
  }
  if (refresh.available !== true) warnings.push('refresh_workflow_status_unavailable');
  else {
    if (refresh.latestFailed === true) warnings.push('refresh_workflow_failed');
    if (refresh.stale === true) warnings.push('refresh_check_stale');
    if (refresh.active === true && source.newerUnpublishedSource === true) warnings.push('source_update_processing');
  }
  if (cost.available === false) warnings.push('cost_allowance_unavailable');
  else if (cost.withinExpectedAllowance !== true) warnings.push(cost.reason || 'unexpected_zoning_archive_cost_growth');
  if (cost.incrementalServing === null || cost.incrementalServing === undefined) warnings.push('incremental_serving_cost_model_unavailable');
  if (base.cloudflare.r2.available !== true) {
    warnings.push(!cloudflare && cloudflareSnapshot.reason ? `cloudflare_r2_observability_unavailable:${cloudflareSnapshot.reason}` : 'r2_consumption_telemetry_unavailable');
  } else if (base.cloudflare.r2.withinExpectedAllowance !== true) {
    warnings.push(base.cloudflare.r2.reason || 'elevated_r2_consumption');
  }
  if (base.cloudflare.fallback.available !== true) warnings.push('fallback_telemetry_unavailable');
  else if (coreOk && base.cloudflare.fallback.unexpected === true) warnings.push(base.cloudflare.fallback.reason || 'unexpected_legacy_map_fallback');
  else if (coreOk && base.cloudflare.fallback.unexpected !== false) warnings.push('fallback_telemetry_unavailable');
  return make(warnings.length ? 'amber' : 'green', warnings.join('; ') || null);
}

function computeIncidentMetrics(incidents, now, { monitoringHealthy }) {
  const nowMs = now.getTime();
  const all = incidents.map(({ record }) => record).filter(Boolean);
  const replayIncidents = all.filter((record) => record.category === 'replay_demonstration');
  const live = all.filter((record) => record.category !== 'replay_demonstration');
  const last24 = live.filter((record) => inWindow(record.detectedAt, nowMs, 24));
  const last7d = live.filter((record) => inWindow(record.detectedAt, nowMs, 168));
  const last28d = live.filter((record) => inWindow(record.detectedAt, nowMs, 672));
  const open = all.filter(isOpenIncident);
  const bySeverityOpen = { P0: 0, P1: 0, P2: 0 };
  for (const record of open) bySeverityOpen[record.severity] = (bySeverityOpen[record.severity] || 0) + 1;
  const bySeverity7d = { P0: 0, P1: 0, P2: 0 };
  for (const record of last7d) bySeverity7d[record.severity] = (bySeverity7d[record.severity] || 0) + 1;

  const closed = all.filter((record) => record.closedAt || record.status === 'closed');
  const unverifiedClosures = closed.filter((record) => record.verification?.outcome !== 'verified');
  const autonomousResolved = closed.filter((record) => inWindow(record.closedAt, nowMs, 168) && record.resolutionMode === 'autonomous' && record.verification?.outcome === 'verified');
  const ownerInterventions = all.filter((record) => inWindow(record.detectedAt || record.closedAt, nowMs, 168) && (record.ownerInterventionRequired || record.resolutionMode === 'owner'));
  const ownerInterventions28 = all.filter((record) => inWindow(record.detectedAt || record.closedAt, nowMs, 672) && (record.ownerInterventionRequired || record.resolutionMode === 'owner'));
  const oldestOpen = [...open].sort((a, b) => Date.parse(a.detectedAt || 0) - Date.parse(b.detectedAt || 0))[0] || null;
  const oldestOpenAgeHours = oldestOpen ? hoursSince(oldestOpen.detectedAt, now) : 0;

  const mttdSamples = last28d.map((record) => {
    const first = parseDate(record.firstObservedAt);
    const detected = parseDate(record.detectedAt);
    return first !== null && detected !== null ? Math.max(0, detected - first) : null;
  });
  const mttaSamples = last28d.map((record) => {
    const detected = parseDate(record.detectedAt);
    const ack = parseDate(record.acknowledgedAt || (record.ownerAgent !== 'incident-response' ? record.createdAt || record.detectedAt : null));
    return detected !== null && ack !== null ? Math.max(0, ack - detected) : null;
  });
  const mttrSamples = last28d.filter((record) => record.verification?.outcome === 'verified' && parseDate(record.resolvedAt)).map((record) => {
    const detected = parseDate(record.detectedAt);
    const resolved = parseDate(record.resolvedAt);
    return detected !== null && resolved !== null ? Math.max(0, resolved - detected) : null;
  });

  const timeliness = (samples, label) => {
    if (last28d.length === 0) return { valueMs: null, valueMinutes: null, status: 'green', reason: `no incidents detected in the last 28 days (${label}); detection coverage is reported separately` };
    if (samples.some((sample) => sample === null)) return { valueMs: null, valueMinutes: null, status: 'unavailable', reason: `${label} unavailable: incident timestamps incomplete; not treated as zero` };
    const avg = mean(samples);
    return { valueMs: avg, valueMinutes: avg === null ? null : Math.round((avg / 60000) * 100) / 100, status: 'green', reason: null };
  };
  const mttd = timeliness(mttdSamples, 'MTTD');
  if (mttd.status === 'green' && mttd.valueMinutes !== null) {
    mttd.status = mttd.valueMinutes <= 5 ? 'green' : mttd.valueMinutes <= 15 ? 'amber' : 'red';
  }
  const mtta = timeliness(mttaSamples, 'MTTA');
  if (mtta.status === 'green' && mtta.valueMinutes !== null) {
    mtta.status = mtta.valueMinutes <= 30 ? 'green' : 'red';
  }
  const mttr = timeliness(mttrSamples, 'MTTR');
  if (mttr.status === 'green' && mttr.valueMinutes !== null) {
    const p1 = last28d.filter((record) => record.severity === 'P1' && parseDate(record.resolvedAt));
    const avgHours = mttr.valueMinutes / 60;
    mttr.status = avgHours <= 4 ? 'green' : avgHours <= 12 ? 'amber' : 'red';
    if (p1.length === 0 && avgHours > 4) mttr.status = avgHours <= 24 ? 'amber' : 'red';
  }

  const rootKeys14 = new Map();
  for (const record of all) {
    const key = record.rootCauseKey;
    if (!key) continue;
    const at = parseDate(record.closedAt || record.resolvedAt || record.detectedAt);
    if (at === null || at < nowMs - 14 * 86400_000) continue;
    rootKeys14.set(key, (rootKeys14.get(key) || 0) + 1);
  }
  const recurring = [...rootKeys14.entries()].filter(([, count]) => count >= 2);
  const rootKeysPrev = new Map();
  for (const record of all) {
    const key = record.rootCauseKey;
    if (!key) continue;
    const at = parseDate(record.closedAt || record.resolvedAt || record.detectedAt);
    if (at === null || at < nowMs - 28 * 86400_000 || at >= nowMs - 14 * 86400_000) continue;
    rootKeysPrev.set(key, (rootKeysPrev.get(key) || 0) + 1);
  }
  const recurringPrev = [...rootKeysPrev.entries()].filter(([, count]) => count >= 2).length;
  const recurringStatus = recurring.length < recurringPrev ? 'green' : recurring.length > recurringPrev ? 'red' : recurring.length === 0 ? 'green' : 'amber';
  const sameRootP0P1 = recurring.some(([key]) => all.some((record) => record.rootCauseKey === key && ['P0', 'P1'].includes(record.severity) && inWindow(record.detectedAt, nowMs, 14 * 24)));

  const investigated24 = last24.filter((record) => record.investigation || ['acknowledged', 'investigating', 'verifying', 'watching'].includes(record.status) || record.acknowledgedAt);
  const investigated7d = last7d.filter((record) => record.investigation || ['acknowledged', 'investigating', 'verifying', 'watching'].includes(record.status) || record.acknowledgedAt);
  const live24 = last24;
  const detectedStatus = live24.some((record) => record.severity === 'P0') || bySeverity7d.P0 > 0
    ? 'red'
    : live24.filter((record) => record.severity === 'P1').length >= 2 ? 'amber' : 'green';
  const severityStatus = bySeverityOpen.P0 > 0 || bySeverityOpen.P1 > 0 ? 'red' : bySeverityOpen.P2 > 0 ? 'amber' : 'green';
  const autonomousStatus = unverifiedClosures.length > 0 ? 'red' : autonomousResolved.length > 0 ? 'green' : last24.length === 0 ? 'green' : 'amber';
  const ownerTrendStatus = ownerInterventions.length === 0 ? 'green' : ownerInterventions28.length > ownerInterventions.length ? 'red' : 'amber';
  const openStatus = oldestOpenAgeHours > 24 && (oldestOpen?.severity === 'P0' || oldestOpen?.severity === 'P1') ? 'red' : oldestOpenAgeHours > 168 ? 'red' : oldestOpen ? 'amber' : 'green';

  return {
    total: all.length,
    detected24h: last24.length,
    detected7d: last7d.length,
    detected28d: last28d.length,
    liveDetected24h: live24.length,
    replayIncidents: replayIncidents.length,
    investigated24h: investigated24.length,
    investigated7d: investigated7d.length,
    bySeverity24h: { P0: last24.filter((r) => r.severity === 'P0').length, P1: last24.filter((r) => r.severity === 'P1').length, P2: last24.filter((r) => r.severity === 'P2').length },
    bySeverity7d,
    bySeverityOpen,
    openCount: open.length,
    openIncidents: open.map((record) => ({
      incidentId: record.incidentId,
      severity: record.severity,
      status: record.status,
      ownerAgent: record.ownerAgent,
      category: record.category,
      detectedAt: record.detectedAt,
      title: String(record.title || 'Operational incident').slice(0, 140),
    })),
    oldestOpen: oldestOpen ? { incidentId: oldestOpen.incidentId, severity: oldestOpen.severity, ageHours: Math.round(oldestOpenAgeHours * 100) / 100 } : null,
    autonomousResolved7d: autonomousResolved.length,
    ownerInterventions7d: ownerInterventions.length,
    ownerInterventions28d: ownerInterventions28.length,
    unverifiedClosures: unverifiedClosures.length,
    recurring: { current14d: recurring.length, previous14d: recurringPrev, keys: recurring.map(([key, count]) => ({ key, count })).slice(0, 10) },
    mttd, mtta, mttr,
    metrics: {
      production_incidents_detected: metric('production_incidents_detected', 'Production incidents detected', { last24h: last24.length, last7d: last7d.length, liveLast24h: live24.length }, detectedStatus, detectedStatus === 'red' ? 'P0 incident detected in window' : null),
      incidents_investigated: metric('incidents_investigated', 'Incidents investigated', { last24h: investigated24.length, last7d: investigated7d.length, detected24h: last24.length }, last24.some((record) => !investigated24.includes(record)) ? 'amber' : 'green', last24.some((record) => !investigated24.includes(record)) ? 'some detected incidents lack investigation evidence' : null),
      incidents_by_severity: metric('incidents_by_severity', 'Incidents by severity', { open: bySeverityOpen, last7d: bySeverity7d, last24h: { P0: last24.filter((r) => r.severity === 'P0').length, P1: last24.filter((r) => r.severity === 'P1').length, P2: last24.filter((r) => r.severity === 'P2').length } }, severityStatus),
      incidents_autonomously_resolved: metric('incidents_autonomously_resolved', 'Incidents autonomously resolved', { last7d: autonomousResolved.length, unverifiedClosures: unverifiedClosures.length }, autonomousStatus, unverifiedClosures.length ? 'closure without verification detected' : (last24.length && !autonomousResolved.length ? 'incidents present but none autonomously resolved yet' : null)),
      owner_interventions: metric('owner_interventions', 'Incidents requiring owner intervention', { last7d: ownerInterventions.length, last28d: ownerInterventions28.length }, ownerTrendStatus),
      open_incidents_and_age: metric('open_incidents_and_age', 'Open incidents and age', { open: open.length, bySeverity: bySeverityOpen, oldest: oldestOpen ? { incidentId: oldestOpen.incidentId, severity: oldestOpen.severity, ageHours: Math.round(oldestOpenAgeHours * 100) / 100 } : null }, openStatus),
      mttd: metric('mttd', 'Mean time to detect', { valueMinutes: mttd.valueMinutes, samples: last28d.length }, mttd.status, mttd.reason),
      mtta: metric('mtta', 'Mean time to acknowledge', { valueMinutes: mtta.valueMinutes, samples: last28d.length }, mtta.status, mtta.reason),
      mttr: metric('mttr', 'Mean time to resolve', { valueMinutes: mttr.valueMinutes, samples: mttrSamples.length, openIncidents: open.length }, mttr.status, mttr.reason),
      recurring_incidents: metric('recurring_incidents', 'Recurring incidents', { current14d: recurring.length, previous14d: recurringPrev, keys: recurring.map(([key, count]) => ({ key, count })).slice(0, 10) }, sameRootP0P1 ? 'red' : recurringStatus, sameRootP0P1 ? 'P0/P1 root cause repeated within 14 days' : null),
    },
    monitoringHealthy,
  };
}

function agentStatusFor({ agent, heartbeat, runs, now }) {
  const id = agent.id;
  const isCoordinator = id === 'coordinator' || id === 'watchdog';
  const eventDriven = agent.schedule === 'event-driven';
  const maxAge = Number(agent.heartbeatMaxAgeMinutes || 60);
  const age = heartbeat?.lastSuccessAt ? minutesSince(heartbeat.lastSuccessAt, now) : null;
  if (age !== null) {
    const status = age <= maxAge ? 'green' : age <= maxAge * 2 ? 'amber' : 'red';
    return {
      id,
      name: agent.name,
      status,
      lastSuccessAt: heartbeat.lastSuccessAt,
      lastRunId: heartbeat.lastRunId || null,
      ageMinutes: Math.round(age * 10) / 10,
      expectedEveryMinutes: maxAge,
      lastStatus: heartbeat.lastStatus || 'success',
      lastError: heartbeat.lastError || null,
      cadence: agent.schedule,
    };
  }
  if (eventDriven) {
    return {
      id,
      name: agent.name,
      status: 'idle_no_events',
      lastSuccessAt: null,
      lastRunId: null,
      ageMinutes: null,
      expectedEveryMinutes: maxAge,
      lastStatus: 'no_events_assigned',
      lastError: null,
      cadence: agent.schedule,
    };
  }
  const anyRun = runs.find((row) => (row.input?.agentId || row.result?.agentId) === id);
  if (!anyRun) {
    return {
      id,
      name: agent.name,
      status: isCoordinator ? 'red' : 'unavailable',
      lastSuccessAt: null,
      lastRunId: null,
      ageMinutes: null,
      expectedEveryMinutes: maxAge,
      lastStatus: 'never_executed',
      lastError: null,
      cadence: agent.schedule,
    };
  }
  return {
    id,
    name: agent.name,
    status: 'unavailable',
    lastSuccessAt: null,
    lastRunId: anyRun.workKey || null,
    ageMinutes: null,
    expectedEveryMinutes: maxAge,
    lastStatus: anyRun.status,
    lastError: anyRun.lastError || null,
    cadence: agent.schedule,
  };
}

function piecesPrivateReview(review, policies) {
  const repo = String(review?.repo || '');
  return Boolean(review?.reviewKind === 'engineering_code_review' && policies?.engineering?.repoPolicy?.[repo]?.private);
}

export async function buildScorecard({ store, registry, policies, metricDefinitions, now = new Date(), env = process.env, extras = {} } = {}) {
  const [incidentRows, runRows, heartbeatRows, reviewRows, projectRows, healthRows, usageRows, allowanceRow, engineeringRows, cloudflareAuthoritativeRow, cloudflareHealthRow, releaseVerificationRow, privateWorkflowsRow, propertyBoundariesRow, zoningArchiveRow, planningMapArchiveRow, planningLifecycleRow, audienceAnalyticsRow, dailyMetricsRows, budget] = await Promise.all([
    store.list('agent_incident', { limit: 1000 }),
    store.list('agent_run', { limit: 2000 }),
    store.list('agent_heartbeat', { limit: 100 }),
    store.list('agent_review', { limit: 500 }),
    store.list('agent_change_proposal', { limit: 500 }),
    store.list('agent_health', { limit: 30 }),
    store.list('agent_usage', { limit: 1000 }),
    store.get('agent_health', 'latest:opencode_usage'),
    store.list('agent_engineering_task', { limit: 500 }),
    store.get('agent_health', 'latest:cloudflare_authoritative'),
    store.get('agent_health', 'latest:cloudflare_health'),
    store.get('agent_health', 'latest:release_verification'),
    store.get('agent_health', 'latest:private_workflows'),
    store.get('agent_health', 'latest:property_boundaries'),
    store.get('agent_health', 'latest:zoning_archive'),
    store.get('agent_health', 'latest:planning_map_archive'),
    store.get('agent_health', 'latest:planning_lifecycle'),
    store.get('agent_health', 'latest:audience_analytics'),
    store.list('agent_metrics', { limit: 30 }),
    budgetSummary({ store, policies, now, env }),
  ]);
  const incidents = incidentRows.map((row) => ({ row, record: row.result || {} }));
  const heartbeatById = Object.fromEntries(heartbeatRows.map((row) => [row.workKey, row.result || {}]));
  const agents = [registry.coordinator, ...(registry.supportAgents || []), ...registry.agents].map((agent) => agentStatusFor({ agent, heartbeat: heartbeatById[agent.id], runs: runRows, now }));
  const scheduledAgents = agents.filter((agent) => agent.status !== 'idle_no_events');
  const availabilityStatus = worst(agents.map((agent) => {
    if (agent.status === 'green') return 'green';
    if (agent.status === 'amber') return 'amber';
    if (agent.status === 'idle_no_events') return 'green';
    return 'red';
  }));
  const agentUnavailable = agents.filter((agent) => ['red', 'unavailable'].includes(agent.status)).map((agent) => agent.id);

  const runs24h = runRows.filter((row) => inWindow(row.createdAt, now.getTime(), 24));
  const failedRuns = runs24h.filter((row) => row.status === 'failed' || ['failed', 'aborted', 'error'].includes(row.result?.status));
  const stalledRuns = runs24h.filter((row) => row.result?.error === 'stalled_run_recovered' || row.lastError === 'stalled_run_recovered');
  const failureRate = runs24h.length ? failedRuns.length / runs24h.length : 0;
  const agentFailureStatus = stalledRuns.length > 1 || failureRate > 0.2 || agentUnavailable.length ? 'red' : stalledRuns.length === 1 || failureRate >= 0.05 ? 'amber' : 'green';

  const healthByKey = Object.fromEntries(healthRows.map((row) => [row.workKey, row.result || {}]));
  const reliabilityHealth = healthByKey['latest:reliability'] || null;
  const dataHealth = healthByKey['latest:data'] || null;

  const customerFindings = reliabilityHealth?.findings || [];
  const customerIncidents = incidents.filter(({ record }) => ['production', 'customer_facing', 'database', 'release_integrity', 'rate_limit'].includes(record.category) && isOpenIncident(record));
  const probeStatuses = reliabilityHealth?.probes || [];
  const probeUnavailable = probeStatuses.filter((probe) => probe.unavailable).length;
  const probesOk = probeStatuses.filter((probe) => probe.ok).length;
  let customerStatus = 'green';
  if (!reliabilityHealth) customerStatus = 'unavailable';
  else if (customerIncidents.some(({ record }) => record.severity === 'P0' || record.severity === 'P1') || customerFindings.some((finding) => finding.severity === 'critical')) customerStatus = 'red';
  else if (probeStatuses.length && probesOk === 0) customerStatus = 'unavailable';
  else if (customerFindings.some((finding) => finding.severity === 'warning') || probeUnavailable > 0) customerStatus = 'amber';
  const edgeHealth = cloudflareHealthRow?.result || null;
  const edgeHealthFresh = edgeHealth?.available === true && edgeHealth?.checkedAt && hoursSince(edgeHealth.checkedAt, now) <= 36;
  if (edgeHealthFresh && edgeHealth.serverErrors5xx === 0 && Number(edgeHealth.rateLimit429 || 0) === 0 && probeStatuses.length && probeStatuses.some((probe) => probe.edgeChallenge)) {
    customerStatus = customerStatus === 'amber' && (reliabilityHealth?.findings || []).every((finding) => finding.code === 'probe_unavailable') ? 'amber' : customerStatus;
  }
  const customerFacing = {
    status: customerStatus,
    available: Boolean(reliabilityHealth),
    edgeHealth: edgeHealthFresh ? {
      available: true,
      source: edgeHealth.source,
      checkedAt: edgeHealth.checkedAt,
      window: edgeHealth.window,
      requests: edgeHealth.requests,
      success2xx: edgeHealth.success2xx,
      clientErrors4xx: edgeHealth.clientErrors4xx,
      rateLimit429: edgeHealth.rateLimit429,
      serverErrors5xx: edgeHealth.serverErrors5xx,
      note: edgeHealth.note,
    } : { available: false, reason: edgeHealth?.reason || 'not_collected' },
    checkedAt: reliabilityHealth?.checkedAt || null,
    probes: probeStatuses.map((probe) => ({ id: probe.id, status: probe.status, ok: probe.ok, latencyMs: probe.latencyMs, edgeChallenge: probe.edgeChallenge, rateLimited1015: probe.rateLimited1015, error: probe.error })),
    releaseMarkerCommit: probeStatuses.find((probe) => probe.id === 'release-marker')?.markerCommit || null,
    findings: customerFindings,
    openIncidents: customerIncidents.length,
    latencySummary: (() => {
      const latencies = probeStatuses.filter((probe) => probe.ok).map((probe) => probe.latencyMs).sort((a, b) => a - b);
      if (!latencies.length) return { p50: null, p95: null, samples: 0 };
      const pick = (q) => latencies[Math.min(latencies.length - 1, Math.floor(q * latencies.length))];
      return { p50: pick(0.5), p95: pick(0.95), samples: latencies.length };
    })(),
  };

  const dataFindings = dataHealth?.findings || [];
  const openDataIncidents = incidents.filter(({ record }) => ['workflow_failure', 'data_freshness', 'queue_backlog', 'alert_delivery', 'reconciliation', 'agent_failure'].includes(record.category) && isOpenIncident(record));
  const planningLifecycle = evaluatePlanningLifecycleHealth(planningLifecycleRow?.result || null, { now });
  const planningLifecycleSummary = {
    status: planningLifecycle.status,
    reason: planningLifecycle.reason,
    available: planningLifecycle.available,
    checkedAt: planningLifecycle.checkedAt,
    targetDay: planningLifecycle.targetDay,
    evidenceAgeHours: planningLifecycle.evidenceAgeHours,
    fresh: planningLifecycle.fresh,
    discovery: planningLifecycle.discovery,
    eplan: planningLifecycle.eplan,
    agile: planningLifecycle.agile,
    lifecycle: planningLifecycle.lifecycle,
    popular: planningLifecycle.popular,
    deferrals: {
      ...planningLifecycle.deferrals,
      bySource: (planningLifecycle.deferrals.bySource || []).map((row) => ({ source: row.source, count: row.count })),
      byErrorCategory: (planningLifecycle.deferrals.byErrorCategory || []).map((row) => ({ source: row.source, errorCategory: row.errorCategory, classification: row.classification, count: row.count })),
      byCouncilSourceError: (planningLifecycle.deferrals.byCouncilSourceError || []).map((row) => ({ authority: row.authority, source: row.source, errorCategory: row.errorCategory, classification: row.classification, count: row.count })),
    },
    findings: (planningLifecycle.findings || []).map((finding) => ({ severity: finding.severity, code: finding.code })),
    cause: planningLifecycle.cause,
    customerImpact: planningLifecycle.customerImpact,
    ownerAction: planningLifecycle.ownerAction,
  };
  let backgroundStatus = 'green';
  if (planningLifecycle.status === 'red') backgroundStatus = 'red';
  else if (!dataHealth) backgroundStatus = 'unavailable';
  else if (dataFindings.some((finding) => finding.severity === 'critical') || openDataIncidents.some(({ record }) => record.severity === 'P1')) backgroundStatus = 'red';
  else if (dataFindings.some((finding) => finding.severity === 'warning') || openDataIncidents.length || planningLifecycle.status === 'amber') backgroundStatus = 'amber';
  const privateWorkflows = privateWorkflowsRow?.result || null;
  const privateWorkflowsFresh = privateWorkflows?.available === true && privateWorkflows?.checkedAt && hoursSince(privateWorkflows.checkedAt, now) <= 36;
  if (privateWorkflowsFresh && Number(privateWorkflows.failedCount || 0) > 0) {
    dataFindings.push({ severity: 'warning', code: 'private_workflow_failures_observed', message: `${privateWorkflows.failedCount} private OpenList workflow failure(s) in the last ${privateWorkflows.windowHours || 24}h (aggregate bridge; details private).`, metric: 'private_workflows' });
    if (backgroundStatus === 'green') backgroundStatus = 'amber';
  }
  const backgroundProcessing = {
    status: backgroundStatus,
    available: Boolean(dataHealth),
    checkedAt: dataHealth?.checkedAt || null,
    privateWorkflowFailures: privateWorkflowsFresh ? {
      available: true,
      checkedAt: privateWorkflows.checkedAt,
      windowHours: privateWorkflows.windowHours || 24,
      failedCount: Number(privateWorkflows.failedCount || 0),
      source: privateWorkflows.source,
      note: privateWorkflows.note,
    } : { available: false, reason: privateWorkflows?.reason || 'not_collected' },
    findings: dataFindings,
    workerDatabaseMb: dataHealth?.worker?.databaseMb ?? null,
    queues: dataHealth?.worker?.queues || null,
    ppr: dataHealth?.ppr || null,
    siteIntelligence: dataHealth?.siteIntelligence || null,
    planningLifecycle: { status: planningLifecycle.status, reason: planningLifecycle.reason, checkedAt: planningLifecycle.checkedAt, targetDay: planningLifecycle.targetDay },
    workflowFailuresObserved24h: dataHealth?.workflowFailures?.observed ?? null,
    workflowFailuresInvestigated24h: dataHealth?.workflowFailures?.investigated ?? null,
    openIncidents: openDataIncidents.length,
  };

  const credential = credentialStatus(env, policies, now);
  const credentialExpiry = credential.credentialExpiry || { status: 'unknown', reason: 'credential_expiry_not_declared' };
  const monthUsageRows = usageRows.filter((row) => ['ok', 'invalid_output', 'error'].includes(row.result?.status) && inWindow(row.createdAt, now.getTime(), 24 * 40));
  const usage24h = monthUsageRows.filter((row) => inWindow(row.createdAt, now.getTime(), 24));
  const providerReportedCostMonth = Math.round(monthUsageRows.reduce((sum, row) => sum + Number(row.result?.providerReportedCostUsd ?? row.result?.estimatedCostUsd ?? 0), 0) * 1_000_000) / 1_000_000;
  const estimatedEquivalentCostMonth = Math.round(monthUsageRows.reduce((sum, row) => sum + Number(row.result?.estimatedEquivalentCostUsd ?? row.result?.estimatedCostUsd ?? 0), 0) * 1_000_000) / 1_000_000;
  const deepSeekCostMonth = Number(budget.month.used_cost_usd || 0);
  const deepSeekTokensMonth = Number(budget.month.used_tokens || 0);
  const dailyUseRatio = Number(budget.day.used_tokens || 0) / Math.max(1, budget.dailyTokenLimit);
  const monthlyUseRatio = deepSeekTokensMonth / Math.max(1, budget.monthlyTokenLimit);
  const costRatio = deepSeekCostMonth / Math.max(0.01, budget.monthlyCostLimitUsd);
  const maxRatio = Math.max(dailyUseRatio, monthlyUseRatio, costRatio);
  const allowance = allowanceRow?.result || {
    available: false,
    provider: credential.provider,
    reason: credential.available ? 'allowance_not_collected' : credential.reason,
    checkedAt: null,
  };
  const allowanceConfig = policies?.inference?.allowance || {};
  const softPercent = Number(allowanceConfig.softLimitPercent ?? 70);
  const hardPercent = Number(allowanceConfig.hardLimitPercent ?? 90);
  let deepseekStatus;
  let deepseekReason = null;
  if (!credential.available) {
    deepseekStatus = 'red';
    deepseekReason = `${credential.reason}: unattended inference is not active`;
  } else if (credential.provider === 'opencode') {
    if (!allowance.available) {
      deepseekStatus = 'unavailable';
      deepseekReason = `inference_allowance_unavailable: ${allowance.reason || 'not collected'}`;
    } else if (allowance.rateLimited) {
      deepseekStatus = 'red';
      deepseekReason = 'inference_allowance_rate_limited: discretionary calls skipped; no paid overflow permitted';
    } else if (Number.isFinite(Number(allowance.maxPercent)) && Number(allowance.maxPercent) >= hardPercent) {
      deepseekStatus = 'red';
      deepseekReason = `inference_allowance_hard_limit: ${allowance.maxPercent}% used; only P0/P1 incident response may invoke reasoning`;
    } else if (Number.isFinite(Number(allowance.maxPercent)) && Number(allowance.maxPercent) >= softPercent) {
      deepseekStatus = 'amber';
      deepseekReason = `inference_allowance_soft_limit: ${allowance.maxPercent}% used (${allowance.highestMeter || 'window'}); discretionary agents deferred`;
    } else {
      deepseekStatus = maxRatio >= 0.9 ? 'red' : maxRatio >= 0.7 ? 'amber' : 'green';
      if (maxRatio >= 0.7) deepseekReason = 'local inference budget approaching limit';
    }
  } else {
    deepseekStatus = maxRatio >= 0.9 ? 'red' : maxRatio >= 0.7 ? 'amber' : 'green';
    if (maxRatio >= 0.7) deepseekReason = 'local inference budget approaching limit';
  }
  const allowanceSummary = allowance.available ? {
    available: true,
    source: allowance.source || allowanceConfig.usageUrl || null,
    checkedAt: allowance.checkedAt || allowanceRow?.updatedAt || null,
    meters: {
      rolling: allowance.meters?.rolling || null,
      weekly: allowance.meters?.weekly || null,
      monthly: allowance.meters?.monthly || null,
    },
    usedPercent: allowance.maxPercent ?? null,
    remainingPercent: allowance.remainingPercent ?? null,
    highestMeter: allowance.highestMeter || null,
    resetsAt: allowance.resetsAt || null,
    rateLimited: Boolean(allowance.rateLimited),
  } : {
    available: false,
    reason: allowance.reason || 'not_collected',
    checkedAt: allowance.checkedAt || allowanceRow?.updatedAt || null,
  };
  const credentialExpiryStatusValue = credentialExpiry.status || 'unknown';
  const deepseek = {
    credentialAvailable: credential.available,
    provider: credential.provider,
    billingMode: credential.billingMode || (credential.provider === 'opencode' ? 'subscription_allowance' : 'metered_api'),
    credentialSource: credential.credentialSource || null,
    model: credential.model,
    reason: credential.reason || null,
    detail: credential.detail || null,
    credentialExpiry: {
      status: credentialExpiryStatusValue,
      expiresAt: credentialExpiry.expiresAt || null,
      daysRemaining: credentialExpiry.daysRemaining ?? null,
      neverExpires: credentialExpiry.neverExpires === true,
      warningDays: credentialExpiry.warningDays ?? null,
      criticalDays: credentialExpiry.criticalDays ?? null,
      reason: credentialExpiry.reason || null,
      detail: credentialExpiry.detail || null,
      recommendedKind: credentialExpiry.recommendedKind || null,
    },
    allowance: allowanceSummary,
    usedAllowancePercent: allowanceSummary.usedPercent ?? null,
    remainingAllowancePercent: allowanceSummary.remainingPercent ?? null,
    allowanceResetsAt: allowanceSummary.resetsAt ?? null,
    calls24h: usage24h.length,
    callsMonth: monthUsageRows.length,
    tokens24h: usage24h.reduce((sum, row) => sum + Number(row.result?.usage?.totalTokens || 0), 0),
    tokensMonth: deepSeekTokensMonth,
    providerReportedCostUsdMonth: providerReportedCostMonth,
    estimatedEquivalentCostUsdMonth: estimatedEquivalentCostMonth,
    estimatedCostUsdMonth: Math.round(deepSeekCostMonth * 1_000_000) / 1_000_000,
    estimatedCostUsd24h: Math.round(usage24h.reduce((sum, row) => sum + Number(row.result?.estimatedCostUsd || 0), 0) * 1_000_000) / 1_000_000,
    dailyTokenLimit: budget.dailyTokenLimit,
    monthlyTokenLimit: budget.monthlyTokenLimit,
    monthlyCostLimitUsd: budget.monthlyCostLimitUsd,
    dayUsedTokens: Number(budget.day.used_tokens || 0),
    dayReservedTokens: Number(budget.day.reserved_tokens || 0),
    usageSource: 'Worker Postgres agent_budget/agent_usage ledger + OpenCode Go usage endpoint (remaining allowance where available)',
    status: deepseekStatus,
    metric: metric('deepseek_usage_and_cost', 'Inference usage, allowance and cost (DeepSeek via OpenCode Go / direct API)', {
      provider: credential.provider,
      billingMode: credential.billingMode || null,
      credentialAvailable: credential.available,
      reason: credential.reason || null,
      allowance: allowanceSummary,
      remainingAllowancePercent: allowanceSummary.remainingPercent ?? null,
      usedAllowancePercent: allowanceSummary.usedPercent ?? null,
      resetsAt: allowanceSummary.resetsAt ?? null,
      calls24h: usage24h.length,
      tokens24h: usage24h.reduce((sum, row) => sum + Number(row.result?.usage?.totalTokens || 0), 0),
      tokensMonth: deepSeekTokensMonth,
      providerReportedCostUsdMonth: providerReportedCostMonth,
      estimatedEquivalentCostUsdMonth: estimatedEquivalentCostMonth,
      estimatedCostUsdMonth: Math.round(deepSeekCostMonth * 1_000_000) / 1_000_000,
      dailyTokenLimit: budget.dailyTokenLimit,
      monthlyTokenLimit: budget.monthlyTokenLimit,
      monthlyCostLimitUsd: budget.monthlyCostLimitUsd,
    }, deepseekStatus, deepseekReason),
  };

  const authoritativeCloudflare = cloudflareAuthoritativeRow?.result || null;
  const authoritativeFresh = authoritativeCloudflare?.available === true && authoritativeCloudflare?.checkedAt && hoursSince(authoritativeCloudflare.checkedAt, now) <= 48;
  const cloudflare = authoritativeFresh ? {
    available: true,
    source: authoritativeCloudflare.source || 'cloudflare_authoritative_rate_limit_report',
    checkedAt: authoritativeCloudflare.checkedAt,
    rateLimit: {
      ...authoritativeCloudflare.current,
      currentSevenDays: authoritativeCloudflare.currentSevenDays || null,
      previousSevenDays: authoritativeCloudflare.previousSevenDays || null,
    },
    authoritative: true,
  } : (extras.cloudflare || { available: false, reason: 'not_collected' });
  const legitImpact = authoritativeFresh ? Number(authoritativeCloudflare?.current?.suspectedLegitimateUserImpact?.requests || 0) : null;
  const weightedBlocks = authoritativeFresh ? Number(authoritativeCloudflare?.current?.weightedRequests || 0) : null;
  const sevenDayBlocks = authoritativeFresh ? Number(authoritativeCloudflare?.currentSevenDays?.weightedRequests || 0) : null;
  const prevSevenDayBlocks = authoritativeFresh ? Number(authoritativeCloudflare?.previousSevenDays?.weightedRequests || 0) : null;
  const rateLimitStatus = !cloudflare.available ? 'unavailable'
    : authoritativeFresh
      ? (legitImpact > 0 && (sevenDayBlocks > prevSevenDayBlocks || legitImpact >= 50) ? 'red' : legitImpact > 0 ? 'amber' : 'green')
      : (Number(cloudflare.rateLimit?.error1015SampleRows || 0) > 2 ? 'amber' : 'green');
  const rateLimiting = {
    available: Boolean(cloudflare.available),
    authoritative: Boolean(authoritativeFresh),
    source: cloudflare.source || null,
    reason: cloudflare.reason || null,
    detail: cloudflare.detail || cloudflare.error || null,
    checkedAt: cloudflare.checkedAt || null,
    summary: cloudflare.available ? (authoritativeFresh ? {
      source: authoritativeCloudflare.source || 'existing_openlist_rate_limit_collector',
      window: authoritativeCloudflare.current?.window || null,
      observedEvents: authoritativeCloudflare.current?.observedEvents ?? null,
      weightedBlockedRequests: weightedBlocks,
      uniqueAffectedIpDigests: authoritativeCloudflare.current?.uniqueIps ?? null,
      effectiveEvidence: authoritativeCloudflare.current?.effectiveEvidence || null,
      suspectedLegitimateUserImpact: authoritativeCloudflare.current?.suspectedLegitimateUserImpact || null,
      mostAffectedRoutes: (authoritativeCloudflare.current?.mostAffectedRoutes || []).slice(0, 8),
      sevenDayWeightedBlockedRequests: sevenDayBlocks,
      previousSevenDayWeightedBlockedRequests: prevSevenDayBlocks,
      sevenDayChangePct: authoritativeCloudflare.currentSevenDays?.comparedWithPreviousSevenDays?.changePct ?? null,
    } : {
      boundedSampleRows: cloudflare.rateLimit?.boundedSampleRows ?? null,
      sampled: cloudflare.rateLimit?.sampled ?? null,
      weightedBlockedRequests: cloudflare.rateLimit?.weightedBlockedRequests ?? null,
      error1015SampleRows: cloudflare.rateLimit?.error1015SampleRows ?? null,
      http429Requests: cloudflare.http?.byStatus?.['429'] ?? null,
      http5xxRequests: Object.entries(cloudflare.http?.byStatus || {}).filter(([status]) => Number(status) >= 500).reduce((sum, [, count]) => sum + count, 0),
    }) : null,
    metric: metric('rate_limiting_including_1015', 'Rate limiting including Cloudflare Error 1015', cloudflare.available ? rateLimitingSummary(cloudflare, authoritativeFresh) : null, rateLimitStatus, cloudflare.available ? (rateLimitStatus !== 'green' ? `legitimate impact heuristic=${legitImpact ?? 'n/a'}` : null) : `${cloudflare.reason || 'credential_missing'}: Cloudflare rate-limit metrics unavailable, not zero`),
  };

  const propertyBoundaries = evaluatePropertyBoundariesHealth(propertyBoundariesRow?.result || null, { now });
  const zoningArchive = evaluateZoningArchiveHealth(zoningArchiveRow?.result || null, { now });
  const planningMapArchive = evaluatePlanningMapArchiveHealth(planningMapArchiveRow?.result || null, { now });
  const audienceMeasurement = evaluateAudienceMeasurement(audienceAnalyticsRow?.result || null, { now });

  const freshnessStatus = !dataHealth ? 'unavailable' : dataFindings.some((finding) => finding.severity === 'critical') || planningLifecycle.status === 'red' ? 'red' : dataFindings.some((finding) => finding.severity === 'warning') || planningLifecycle.status === 'amber' ? 'amber' : 'green';
  const dataFreshness = {
    status: freshnessStatus,
    available: Boolean(dataHealth),
    checkedAt: dataHealth?.checkedAt || null,
    ppr: dataHealth?.ppr || null,
    siteIntelligence: dataHealth?.siteIntelligence || null,
    planningLifecycleStatus: planningLifecycle.status,
    workerDatabaseMb: dataHealth?.worker?.databaseMb ?? null,
    queues: dataHealth?.worker?.queues || null,
    findings: dataFindings,
    metric: metric('data_freshness_and_coverage', 'Data freshness and coverage', dataHealth ? {
      pprAgeHours: dataHealth?.ppr?.ageHours ?? null,
      pprLatestSaleDate: dataHealth?.ppr?.latestSaleDate ?? null,
      siteIntelligence: dataHealth?.siteIntelligence || null,
      planningLifecycle: planningLifecycle.metric.value,
      workerDatabaseMb: dataHealth?.worker?.databaseMb ?? null,
      actionableQueues: Object.fromEntries(Object.entries(dataHealth?.worker?.queues || {}).map(([key, value]) => [key, { actionablePending: value.actionablePending, sourceBlocked: value.sourceBlocked, withError: value.withError }])),
    } : null, freshnessStatus, !dataHealth ? 'data health observation unavailable' : planningLifecycle.reason),
  };

  const reviewSeen = new Set();
  const reviews = reviewRows.map((row) => row.result || {}).filter((review) => {
    const key = review.taskId && review.diffSha256
      ? `${review.reviewKind || 'review'}:${review.taskId}:${review.diffSha256}`
      : `${review.repo || ''}:${review.prNumber || ''}:${review.reviewedAt || review.createdAt || ''}:${review.reviewerAgent || ''}:${review.decision || ''}`;
    if (reviewSeen.has(key)) return false;
    reviewSeen.add(key);
    return true;
  });
  const reviews28d = reviews.filter((review) => inWindow(review.createdAt || review.reviewedAt, now.getTime(), 672));
  const selfReviews = reviews28d.filter((review) => review.implementerAgent && review.implementerAgent === review.reviewerAgent);
  const failedReviews = reviews28d.filter((review) => review.decision === 'changes_requested' || review.decision === 'blocked');
  const passedReviews = reviews28d.filter((review) => review.decision === 'approved');
  const pendingReviews = projectRows.filter((row) => row.result?.status === 'open' && row.result?.requiresIndependentReview && !row.result?.reviewedAt);
  const unverifiedClosureCount = incidents.filter(({ record }) => (record.closedAt || record.status === 'closed') && record.verification?.outcome !== 'verified').length;
  const verificationStatus = selfReviews.length || unverifiedClosureCount ? 'red' : failedReviews.length ? 'amber' : pendingReviews.length ? 'amber' : 'green';
  const independentVerification = {
    status: verificationStatus,
    checkedAt: now.toISOString(),
    reviews28d: reviews28d.length,
    passed: passedReviews.length,
    failed: failedReviews.length,
    pending: pendingReviews.length,
    selfReviews: selfReviews.length,
    closuresWithoutVerification: unverifiedClosureCount,
    recentReviews: reviews28d.slice(0, 10).map((review) => {
      const privateRepo = piecesPrivateReview(review, policies);
      return {
        pr: privateRepo ? null : review.prNumber ?? null,
        repo: privateRepo ? 'private_repository' : review.repo || null,
        privateRepo,
        reviewerAgent: review.reviewerAgent,
        implementerAgent: review.implementerAgent || null,
        decision: review.decision,
        independent: !review.implementerAgent || review.implementerAgent !== review.reviewerAgent,
        reviewedAt: review.reviewedAt || review.createdAt || null,
      };
    }),
    metric: metric('independent_verification', 'Independent verification outcomes', {
      reviews28d: reviews28d.length,
      passed: passedReviews.length,
      failed: failedReviews.length,
      pending: pendingReviews.length,
      selfReviews: selfReviews.length,
      closuresWithoutVerification: unverifiedClosureCount,
    }, verificationStatus, unverifiedClosureCount ? 'closure without verification detected' : selfReviews.length ? 'implementer self-review detected' : null),
  };

  const incidentSummary = computeIncidentMetrics(incidents, now, { monitoringHealthy: availabilityStatus === 'green' });
  const releaseVerificationData = releaseVerificationRow?.result || null;
  const releaseVerificationFresh = releaseVerificationData?.available === true && releaseVerificationData?.checkedAt && hoursSince(releaseVerificationData.checkedAt, now) <= 30;
  const deploymentVerification = extras.deploymentVerification || (releaseVerificationFresh ? {
    available: true,
    checkedAt: releaseVerificationData.checkedAt,
    mainSha: releaseVerificationData.mainSha || null,
    markerCommit: releaseVerificationData.markerCommit || customerFacing.releaseMarkerCommit || null,
    matches: releaseVerificationData.matches === true,
    source: releaseVerificationData.source || 'private_openlist_release_verification_bridge',
    note: 'Exact comparison of repository main SHA against public /cloudflare-release.json marker from the private OpenList workspace.',
  } : {
    available: false,
    reason: releaseVerificationData?.reason || 'private_main_sha_not_observable_without_scoped_cross_repo_token',
    publicMarkerCommit: customerFacing.releaseMarkerCommit,
    note: 'Public release marker is observed; exact match against private openlist main is not claimed.',
  });
  const remediationStatus = unverifiedClosureCount ? 'red' : (releaseVerificationFresh && releaseVerificationData.matches === false) ? 'red' : failedRuns.length && failedRuns.length > passedReviews.length + 5 ? 'amber' : 'green';
  const remediation = {
    status: remediationStatus,
    autonomousResolved7d: incidentSummary.autonomousResolved7d,
    unverifiedClosures: unverifiedClosureCount,
    deploymentVerification,
    metric: metric('remediation_and_deployment_outcomes', 'Remediation and deployment outcomes', {
      autonomousResolved7d: incidentSummary.autonomousResolved7d,
      unverifiedClosures: unverifiedClosureCount,
      deploymentVerificationAvailable: Boolean(deploymentVerification.available),
      deploymentVerificationMatches: deploymentVerification.matches ?? null,
    }, remediationStatus, unverifiedClosureCount ? 'unverified closure' : deploymentVerification.matches === false ? 'live release marker does not match main SHA' : null),
  };

  // Agent-specific inference consumption (distinct from shared interactive subscription usage).
  const agentConsumption = {};
  for (const row of usageRows) {
    const items = Array.isArray(row.result?.items) ? row.result.items : [row];
    for (const item of items) {
      const agentId = row.result?.agentId || row.input?.agentId || 'engineering-task';
      const entry = agentConsumption[agentId] || {
        calls: 0, invocations24h: 0, invocations7d: 0, tokens24h: 0, tokens7d: 0, tokensMonth: 0,
        providerReportedCostUsdMonth: 0, estimatedEquivalentCostUsdMonth: 0,
      };
      const tokens = Number(item.result?.usage?.totalTokens || 0);
      const createdMs = parseDate(row.createdAt);
      if (createdMs !== null && createdMs >= now.getTime() - 86400000) {
        entry.calls += 1;
        entry.invocations24h += 1;
        entry.tokens24h += tokens;
      }
      if (createdMs !== null && createdMs >= now.getTime() - 7 * 86400000) {
        entry.invocations7d += 1;
        entry.tokens7d += tokens;
      }
      if (createdMs !== null && createdMs >= now.getTime() - 40 * 86400000) {
        entry.tokensMonth += tokens;
        entry.providerReportedCostUsdMonth += Number(item.result?.providerReportedCostUsd ?? item.result?.estimatedCostUsd ?? 0);
        entry.estimatedEquivalentCostUsdMonth += Number(item.result?.estimatedEquivalentCostUsd ?? item.result?.estimatedCostUsd ?? 0);
      }
      agentConsumption[agentId] = entry;
    }
  }
  for (const entry of Object.values(agentConsumption)) {
    entry.providerReportedCostUsdMonth = Math.round(entry.providerReportedCostUsdMonth * 1_000_000) / 1_000_000;
    entry.estimatedEquivalentCostUsdMonth = Math.round(entry.estimatedEquivalentCostUsdMonth * 1_000_000) / 1_000_000;
  }
  const usage7dRows = usageRows.filter((row) => inWindow(row.createdAt, now.getTime(), 168));
  const measuredTokens7d = usage7dRows.reduce((sum, row) => sum + Number(row.result?.usage?.totalTokens || 0), 0);
  const unmeasuredCalls7d = usage7dRows.filter((row) => !(Number(row.result?.usage?.totalTokens || 0) > 0)).length;
  const estimatedPerUnmeasuredCall = Number(policies?.llm?.estimatedTokensPerCall || 3500);
  const runtime7d = runRows.filter((row) => inWindow(row.createdAt, now.getTime(), 168));
  const runtime24h = runRows.filter((row) => inWindow(row.createdAt, now.getTime(), 24));
  const sumRuntime = (rows, field) => rows.reduce((sum, row) => sum + Number(row.result?.runtime?.[field] || 0), 0);
  const operatingModel = {
    window: 'last 24h and 7d',
    invocations: {
      last24h: usage24h.length,
      last7d: usage7dRows.length,
      byAgentLast7d: Object.fromEntries(Object.entries(agentConsumption).map(([agentId, entry]) => [agentId, Number(entry.invocations7d || 0)])),
    },
    tokens: {
      measuredLast24h: usage24h.reduce((sum, row) => sum + Number(row.result?.usage?.totalTokens || 0), 0),
      measuredLast7d: measuredTokens7d,
      unmeasuredCallsLast7d: unmeasuredCalls7d,
      estimatedTokensPerUnmeasuredCall: estimatedPerUnmeasuredCall,
      estimatedUnmeasuredTokensLast7d: unmeasuredCalls7d * estimatedPerUnmeasuredCall,
    },
    deterministicNoOpRuns: { last24h: sumRuntime(runtime24h, 'deterministicNoOp'), last7d: sumRuntime(runtime7d, 'deterministicNoOp') },
    duplicateInvestigationsPrevented: { last24h: sumRuntime(runtime24h, 'duplicateInvestigationsPrevented'), last7d: sumRuntime(runtime7d, 'duplicateInvestigationsPrevented') },
    actionableOutcomes: { last24h: sumRuntime(runtime24h, 'actionableOutcomes'), last7d: sumRuntime(runtime7d, 'actionableOutcomes') },
  };
  const budgetGovernance = buildBudgetGovernanceSummary({ usageRows, allowance: allowanceSummary, budget, policies, now });
  const scheduledAnalysisProxyPct = budgetGovernance.measuredProxy.scheduledAnalysis.pctOfProxyBudget;
  const providerWeeklyUsedPct = budgetGovernance.providerWeekly.available ? Number(budgetGovernance.providerWeekly.usedPercent) : null;
  let operatingModelStatus = 'green';
  let operatingModelReason = null;
  if (!credential.available) {
    operatingModelStatus = 'red';
    operatingModelReason = credential.reason || 'inference_credential_missing';
  } else if (allowance.rateLimited || (providerWeeklyUsedPct !== null && providerWeeklyUsedPct >= hardPercent)) {
    operatingModelStatus = 'red';
    operatingModelReason = 'provider_weekly_allowance_hard_limit';
  } else if (scheduledAnalysisProxyPct !== null && scheduledAnalysisProxyPct >= 100) {
    operatingModelStatus = 'red';
    operatingModelReason = 'scheduled_analysis_proxy_budget_exhausted';
  } else if ((providerWeeklyUsedPct !== null && providerWeeklyUsedPct >= softPercent) || (scheduledAnalysisProxyPct !== null && scheduledAnalysisProxyPct >= 80)) {
    operatingModelStatus = 'amber';
    operatingModelReason = scheduledAnalysisProxyPct !== null && scheduledAnalysisProxyPct >= 80
      ? 'scheduled_analysis_proxy_budget_near_limit'
      : 'provider_weekly_allowance_soft_limit';
  }
  operatingModel.budgetUtilisation = {
    scheduledAnalysisProxyPct: scheduledAnalysisProxyPct ?? null,
    autonomousEngineeringProxyPct: budgetGovernance.measuredProxy.autonomousEngineeringAndRemediation.pctOfProxyBudget ?? null,
    providerWeeklyUsedPct,
    providerWeeklyRemainingPct: providerWeeklyUsedPct === null ? null : Math.max(0, 100 - providerWeeklyUsedPct),
    localMonthlyTokensUsedPct: Math.round((Number(budget.month.used_tokens || 0) / Math.max(1, Number(budget.monthlyTokenLimit || 1))) * 1000) / 10,
  };
  operatingModel.remainingHeadroom = budgetGovernance.remainingHeadroom;

  // Engineering pipeline metrics.
  const tasks = engineeringRows.map((row) => row.result || {});
  const replayTasks = tasks.filter((task) => task.isolatedReplay === true);
  const liveTasks = tasks.filter((task) => task.isolatedReplay !== true);
  const codeFixesProduced = tasks.filter((task) => Boolean(task.pr?.number) || ['changes_ready', 'reviewed', 'merged', 'verified'].includes(task.status)).length;
  const prsOpened = tasks.filter((task) => task.pr?.number).length;
  const fixesReviewed = tasks.filter((task) => task.review?.decision).length;
  const fixesMerged = tasks.filter((task) => task.merge?.merged === true).length;
  const fixesMergedToMain = tasks.filter((task) => task.merge?.merged === true && task.merge?.baseBranch === 'main').length;
  const recoveredVerified = tasks.filter((task) => task.recoveryVerification?.passed === true).length;
  const recoveredVerifiedLive = liveTasks.filter((task) => task.recoveryVerification?.passed === true).length;
  const recoveredVerifiedReplay = replayTasks.filter((task) => task.recoveryVerification?.passed === true).length;
  const failedEngineeringTasks = tasks.filter((task) => ['failed', 'validation_failed', 'scope_violation', 'merge_failed', 'review_changes_requested', 'blocked'].includes(task.status)).length;
  const suspendedOrBlocked = tasks.filter((task) => ['queued', 'running', 'awaiting_dispatch', 'awaiting_owner_approval'].includes(task.status)).length;
  const autonomousVerifiedTasks = tasks.filter((task) => task.lifecycle?.fullyAutonomous === true && task.recoveryVerification?.passed === true).length;
  const operatorAssistedTasks = tasks.filter((task) => task.lifecycle?.operatorAssisted === true || (!task.lifecycle && ['merged', 'verified'].includes(task.status))).length;
  const awaitingDispatchTasks = tasks.filter((task) => task.status === 'awaiting_dispatch').length;
  const deferredEngineeringTasks = tasks.filter((task) => task.deferral?.reason && ['queued', 'awaiting_dispatch', 'needs_dispatch'].includes(task.status)).length;
  const dispatchBlockedTasks = tasks.filter((task) => ['queued', 'awaiting_dispatch', 'needs_dispatch'].includes(task.status)
    && (task.dispatch?.lastResult === 'dispatch_failed' || task.dispatch?.lastResult === 'token_missing' || String(task.deferral?.reason || '').startsWith('dispatch_'))).length;
  const engineeringStatus = failedEngineeringTasks > 0 ? 'amber' : suspendedOrBlocked > 0 ? 'amber' : 'green';
  const engineering = {
    status: engineeringStatus,
    totalTasks: tasks.length,
    liveTasks: liveTasks.length,
    replayTasks: replayTasks.length,
    queuedOrRunning: liveTasks.filter((task) => ['queued', 'running', 'awaiting_dispatch'].includes(task.status)).length,
    awaitingDispatchTasks,
    deferredEngineeringTasks,
    dispatchBlockedTasks,
    codeFixesProduced,
    prsOpened,
    fixesIndependentlyReviewed: fixesReviewed,
    fixesMerged,
    fixesMergedToMain,
    fixesReplayedMerged: tasks.filter((task) => task.isolatedReplay === true && task.merge?.merged === true).length,
    fullyAutonomousVerifiedTasks: autonomousVerifiedTasks,
    operatorAssistedTasks,
    verifiedRecovery: recoveredVerified,
    verifiedRecoveryLive: recoveredVerifiedLive,
    verifiedRecoveryReplay: recoveredVerifiedReplay,
    productionReleasesDeployedAutonomously: 0,
    productionReleasePolicy: policies?.engineering?.productionRelease || { autonomousEnabled: false },
    ownerApprovalRequired: tasks.filter((task) => task.mergeEligibility?.requiresOwnerApproval || task.status === 'awaiting_owner_approval').length,
    recentTasks: tasks.slice(0, 10).map((task) => {
      const privateRepo = Boolean(policies?.engineering?.repoPolicy?.[task.repo]?.private);
      return {
        taskId: task.taskId,
        repo: task.repo,
        privateRepo,
        status: task.status,
        source: task.source,
        isolatedReplay: task.isolatedReplay === true,
        severity: task.severity,
        // Never publish private repository PR links/numbers in the public scorecard.
        prNumber: privateRepo ? null : task.pr?.number ?? null,
        prUrl: privateRepo ? null : task.pr?.htmlUrl ?? null,
        reviewDecision: task.review?.decision ?? null,
        merged: task.merge?.merged === true,
        mergedToMain: task.merge?.merged === true && task.merge?.baseBranch === 'main',
        recoveryVerified: task.recoveryVerification?.passed === true,
        mergeEligible: task.mergeEligibility?.eligible ?? null,
        dispatchActor: task.dispatch?.actor ?? null,
        dispatchMethod: task.dispatch?.method ?? null,
        dispatchAttempts: task.dispatch?.attempts ?? 0,
        dispatchResult: task.dispatch?.lastResult ?? null,
        deferralReason: task.deferral?.reason ?? null,
        operatorAssistanceCount: Array.isArray(task.operatorAssistance) ? task.operatorAssistance.length : 0,
        prCreatedByRunner: task.pr?.createdByRunner === true,
        lifecycleMode: task.lifecycle?.fullyAutonomous === true
          ? 'fully_autonomous'
          : task.lifecycle?.operatorAssisted === true || task.lifecycle?.runtimeAutonomous === false
            ? 'operator_assisted'
            : task.pr && task.recoveryVerification?.passed
              ? 'operator_assisted_or_legacy'
              : 'in_progress_or_unverified',
        updatedAt: task.updatedAt || null,
      };
    }),
    metric: metric('engineering_pipeline', 'Autonomous engineering pipeline', {
      liveTasks: liveTasks.length,
      replayTasks: replayTasks.length,
      codeFixesProduced,
      prsOpened,
      fixesIndependentlyReviewed: fixesReviewed,
      fixesMerged,
      fixesMergedToMain,
      fixesReplayedMerged: tasks.filter((task) => task.isolatedReplay === true && task.merge?.merged === true).length,
      fullyAutonomousVerifiedTasks: autonomousVerifiedTasks,
      operatorAssistedTasks,
      awaitingDispatchTasks,
      deferredEngineeringTasks,
      dispatchBlockedTasks,
      verifiedRecovery: recoveredVerified,
      verifiedRecoveryLive: recoveredVerifiedLive,
      verifiedRecoveryReplay: recoveredVerifiedReplay,
      productionReleasesDeployedAutonomously: 0,
      failedOrBlockedTasks: failedEngineeringTasks,
    }, engineeringStatus, failedEngineeringTasks ? `${failedEngineeringTasks} engineering task(s) failed or blocked` : null),
  };
  engineering.prsOpened = prsOpened;

  const baselineStart = policies?.phase2?.baselineStartDate || null;
  const targetDays = Number(policies?.phase2?.observationDays || 7);
  const baselineElapsedDays = baselineStart ? Math.max(0, Math.floor((now.getTime() - Date.parse(`${baselineStart}T00:00:00Z`)) / 86400000) + 1) : 0;
  const operatingObservation = policies?.operatingModel?.observationPeriod || {};
  const operatingObservationStart = operatingObservation.startDate || baselineStart;
  const operatingObservationDays = Number(operatingObservation.days || targetDays);
  const operatingObservationElapsedDays = operatingObservationStart ? Math.max(0, Math.floor((now.getTime() - Date.parse(`${operatingObservationStart}T00:00:00Z`)) / 86400000) + 1) : 0;
  const observationBaseline = {
    startedAt: baselineStart,
    targetDays,
    elapsedDays: baselineElapsedDays,
    complete: baselineElapsedDays >= targetDays,
    dailySnapshotCount: dailyMetricsRows.filter((row) => /^daily:\d{4}-\d{2}-\d{2}$/.test(row.workKey || '')).length,
    operatingModel: {
      startedAt: operatingObservationStart,
      endDate: operatingObservation.endDate || null,
      targetDays: operatingObservationDays,
      elapsedDays: operatingObservationElapsedDays,
      complete: operatingObservationElapsedDays >= operatingObservationDays,
      metrics: operatingObservation.metrics || [],
    },
    note: 'Seven-day observation baseline measures trends; live alerting remains active during the baseline. No further agent optimisation during the operating-model observation period unless a material defect is identified.',
  };

  const monitoringBlindSpots = [];
  if (!rateLimiting.available) monitoringBlindSpots.push({ id: 'cloudflare_rate_limit_1015', status: 'open', reason: rateLimiting.reason || 'unavailable', mitigation: 'Existing private OpenList rate-limit telemetry bridge or scoped CLOUDFLARE_OPS_READ_TOKEN' });
  const challengedRequired = probeStatuses.filter((probe) => probe.required && probe.edgeChallenge);
  if (challengedRequired.length) monitoringBlindSpots.push({
    id: 'customer_html_availability',
    status: 'partial',
    reason: `GitHub runner HTTP probes receive Cloudflare managed challenge for ${challengedRequired.length} required HTML journey(s); ${edgeHealthFresh ? `24h Cloudflare edge summary available (5xx=${edgeHealth.serverErrors5xx}, 429=${edgeHealth.rateLimit429})` : 'no edge summary available'}`,
    mitigation: 'Private Cloudflare edge telemetry + existing trusted-network smoke remain authoritative; do not bypass challenges',
  });
  if (!deploymentVerification.available) monitoringBlindSpots.push({ id: 'exact_main_vs_release_marker', status: 'open', reason: deploymentVerification.reason, mitigation: 'Private OpenList read-only release verification bridge' });
  if (!privateWorkflowsFresh) monitoringBlindSpots.push({ id: 'private_workflow_failures', status: 'partial', reason: privateWorkflows?.reason || 'Private OpenList workflow failure summaries not yet bridged', mitigation: 'Private read-only workflow failure bridge' });
  if (incidentSummary.mtta.status === 'unavailable') monitoringBlindSpots.push({ id: 'mtta_timestamps', status: 'open', reason: incidentSummary.mtta.reason, mitigation: 'Automatic acknowledge timestamps for all agents' });
  if (!credential.available || credentialExpiry.status !== 'green') monitoringBlindSpots.push({ id: 'durable_inference_credential', status: credentialExpiry.status === 'red' ? 'open' : 'partial', reason: credential.reason || credentialExpiry.reason || 'credential rotation/warning', mitigation: 'OpenCode Console personal/service API key (oc_sk_...) before expiry' });
  if (!credential.available) monitoringBlindSpots.push({ id: 'inference_reasoning', status: 'open', reason: credential.reason || 'unavailable', mitigation: 'Configure durable OpenCode credential/allowance' });
  else if (deepseekStatus !== 'green') monitoringBlindSpots.push({ id: 'inference_discretionary_capacity', status: 'partial', reason: deepseekReason || 'allowance or expiry warning', mitigation: 'Incident response remains prioritised; restore allowance/rotate credential' });
  if (!propertyBoundaries.available || !propertyBoundaries.fresh) monitoringBlindSpots.push({
    id: 'property_boundaries_health',
    status: 'partial',
    reason: propertyBoundaries.reason || 'stale monitoring evidence',
    mitigation: 'Restore the daily read-only OpenList property-boundaries health probe into the private telemetry bridge',
  });
  if (!planningMapArchive.available || !planningMapArchive.fresh || !planningMapArchive.fallbackUsage.available) monitoringBlindSpots.push({
    id: 'planning_map_archive_health',
    status: 'amber',
    reason: planningMapArchive.reason || (planningMapArchive.fallbackUsage.available ? 'stale monitoring evidence' : 'client fallback/parity telemetry unavailable'),
    mitigation: 'Restore the daily read-only OpenList planning-map-archive health probe and client telemetry in the private telemetry bridge',
  });
  if (!zoningArchive.available || !zoningArchive.fresh) monitoringBlindSpots.push({
    id: 'zoning_archive_health',
    status: 'partial',
    reason: zoningArchive.reason || 'stale monitoring evidence',
    mitigation: 'Restore the daily read-only OpenList zoning-archive health probe into the private telemetry bridge',
  });
  if (!audienceMeasurement.available || !audienceMeasurement.fresh) monitoringBlindSpots.push({
    id: 'audience_measurement_quality',
    status: 'partial',
    reason: audienceMeasurement.reason || 'stale monitoring evidence',
    mitigation: 'Restore the daily private market-audience report and telemetry bridge snapshot; raw pageviews remain observed traffic, not verified human visitors',
  });
  if (!audienceMeasurement.credentialExpiry.available) monitoringBlindSpots.push({
    id: 'analytics_read_token_expiry',
    status: 'partial',
    reason: audienceMeasurement.credentialExpiry.reason || 'analytics token expiry metadata unavailable',
    mitigation: 'Set non-secret repository variable CLOUDFLARE_ANALYTICS_TOKEN_EXPIRES_AT and store it in latest:audience_analytics via the telemetry bridge',
  });
  else if (audienceMeasurement.credentialExpiry.status !== 'green') monitoringBlindSpots.push({
    id: 'analytics_read_token_expiry',
    status: audienceMeasurement.credentialExpiry.status === 'red' ? 'open' : 'partial',
    reason: audienceMeasurement.credentialExpiry.reason || 'analytics read token expiry warning',
    mitigation: 'Rotate the dedicated read-only CLOUDFLARE_ANALYTICS_READ_TOKEN before expiry and update the secret and expiry variable; preserve least privilege',
  });
  const monitoringBlindSpotStatus = monitoringBlindSpots.length ? 'amber' : 'green';

  const githubUsage = extras.githubUsage || { available: false, reason: 'not_collected' };
  const githubRuns24h = githubUsage.available ? Number(githubUsage.totalRuns || 0) : null;
  const githubStatus = !githubUsage.available ? 'unavailable' : githubRuns24h >= Number(policies?.monitoring?.githubActionsDailyRunAlarm || 800) ? 'red' : githubRuns24h >= Number(policies?.monitoring?.githubActionsDailyRunWarning || 400) ? 'amber' : 'green';

  const workflowFailures = dataHealth?.workflowFailures || null;
  const wfObserved = Number(workflowFailures?.observed || 0);
  const wfInvestigated = Number(workflowFailures?.investigated || 0);
  const wfRatio = wfObserved ? wfInvestigated / wfObserved : 1;
  const workflowMetricStatus = !dataHealth || workflowFailures === null ? 'unavailable' : wfRatio >= 0.95 ? 'green' : wfRatio >= 0.8 ? 'amber' : 'red';

  const agentFailureMetric = metric('agent_failures_and_stalled', 'Agent failures and stalled investigations', {
    runs24h: runs24h.length,
    failedRuns24h: failedRuns.length,
    stalledInvestigations24h: stalledRuns.length,
    failureRate: Math.round(failureRate * 1000) / 1000,
    unavailableAgents: agentUnavailable,
  }, agentFailureStatus, agentUnavailable.length ? `agent heartbeat unavailable: ${agentUnavailable.join(', ')}` : null);

  const metrics = {
    property_boundaries: propertyBoundaries.metric,
    agent_availability: metric('agent_availability', 'Agent availability', { agents }, availabilityStatus, availabilityStatus !== 'green' ? `agents needing attention: ${agentUnavailable.join(', ') || agents.filter((a) => a.status === 'amber').map((a) => a.id).join(', ')}` : null),
    ...incidentSummary.metrics,
    engineering_pipeline: engineering.metric,
    agent_model_consumption: metric('agent_model_consumption', 'Agent-specific model consumption', {
      byAgent: agentConsumption,
      sharedAllowance: allowanceSummary,
      attributionNote: 'Token/cost ledger measures autonomous-agent calls only. The OpenCode Go allowance meter is shared with interactive OpenCode usage; interactive usage is not visible to GitHub Actions runners.',
    }, deepseekStatus === 'red' ? 'red' : deepseekStatus === 'amber' ? 'amber' : 'green', deepseekStatus === 'amber' ? 'shared subscription allowance/credential rotation action needed' : null),
    monitoring_blind_spots: metric('monitoring_blind_spots', 'Monitoring blind spots', {
      count: monitoringBlindSpots.length,
      spots: monitoringBlindSpots,
      independentVerification: verificationStatus,
    }, monitoringBlindSpotStatus, monitoringBlindSpots.map((spot) => `${spot.id}:${spot.status}`).join(', ') || null),
    observation_baseline: metric('observation_baseline', 'Seven-day observation baseline', observationBaseline, observationBaseline.complete ? 'green' : 'amber', observationBaseline.complete ? null : `baseline building (${observationBaseline.elapsedDays}/${observationBaseline.targetDays} days)`),
    failed_workflows_investigated: metric('failed_workflows_investigated', 'Failed workflows investigated', {
      observed24h: workflowFailures ? wfObserved : null,
      investigated24h: workflowFailures ? wfInvestigated : null,
      ratio: workflowFailures ? Math.round(wfRatio * 1000) / 1000 : null,
    }, workflowMetricStatus, workflowFailures === null ? 'workflow failure observation unavailable' : null),
    agent_failures_and_stalled: agentFailureMetric,
    agent_operating_efficiency: metric('agent_operating_efficiency', 'Agent operating efficiency and reasoning gating', {
      invocations24h: operatingModel.invocations.last24h,
      invocations7d: operatingModel.invocations.last7d,
      byAgentLast7d: operatingModel.invocations.byAgentLast7d,
      measuredTokens24h: operatingModel.tokens.measuredLast24h,
      measuredTokens7d: operatingModel.tokens.measuredLast7d,
      estimatedUnmeasuredTokens7d: operatingModel.tokens.estimatedUnmeasuredTokensLast7d,
      deterministicNoOpRuns7d: operatingModel.deterministicNoOpRuns.last7d,
      duplicateInvestigationsPrevented7d: operatingModel.duplicateInvestigationsPrevented.last7d,
      actionableOutcomes7d: operatingModel.actionableOutcomes.last7d,
      scheduledAnalysisProxyPct: operatingModel.budgetUtilisation.scheduledAnalysisProxyPct,
      autonomousEngineeringProxyPct: operatingModel.budgetUtilisation.autonomousEngineeringProxyPct,
      providerWeeklyRemainingPct: operatingModel.budgetUtilisation.providerWeeklyRemainingPct,
    }, operatingModelStatus, operatingModelReason),
    remediation_and_deployment_outcomes: remediation.metric,
    deepseek_usage_and_cost: deepseek.metric,
    credential_expiry: metric('credential_expiry', 'Inference credential expiry', {
      expiresAt: credentialExpiry.expiresAt || null,
      daysRemaining: credentialExpiry.daysRemaining ?? null,
      neverExpires: credentialExpiry.neverExpires === true,
      warningDays: credentialExpiry.warningDays ?? null,
      criticalDays: credentialExpiry.criticalDays ?? null,
      recommendedKind: credentialExpiry.recommendedKind || null,
    }, credentialExpiryStatusValue === 'unknown' ? 'unavailable' : credentialExpiryStatusValue, credentialExpiry.status === 'green' ? null : (credentialExpiry.reason || 'expiry metadata unavailable')),
    rate_limiting_including_1015: rateLimiting.metric,
    zoning_archive: zoningArchive.metric,
    planning_map_archive: planningMapArchive.metric,
    planning_lifecycle_freshness: planningLifecycle.metric,
    audience_measurement_quality: audienceMeasurement.metric,
    analytics_token_expiry: metric('analytics_token_expiry', 'Dedicated analytics read token expiry', {
      name: audienceMeasurement.credentialExpiry.name,
      expiresAt: audienceMeasurement.credentialExpiry.expiresAt,
      daysRemaining: audienceMeasurement.credentialExpiry.daysRemaining,
      dedicatedTokenUsed: audienceMeasurement.credentialExpiry.dedicatedTokenUsed,
      reportTokenSource: audienceMeasurement.credentialExpiry.reportTokenSource,
      warningDays: audienceMeasurement.credentialExpiry.warningDays,
      criticalDays: audienceMeasurement.credentialExpiry.criticalDays,
    }, audienceMeasurement.credentialExpiry.status, audienceMeasurement.credentialExpiry.reason),
    data_freshness_and_coverage: dataFreshness.metric,
    independent_verification: independentVerification.metric,
  };

  const metricDefs = Object.fromEntries((metricDefinitions?.metrics || []).map((entry) => [entry.id, entry]));
  for (const entry of Object.values(metrics)) {
    const definition = metricDefs[entry.id];
    if (definition) {
      entry.source = definition.source;
      entry.calculation = definition.calculation;
      entry.window = definition.window;
      entry.thresholds = definition.thresholds;
      entry.success = definition.success;
    }
  }

  const coreStatuses = [
    availabilityStatus,
    customerFacing.status,
    backgroundStatus,
    deepseekStatus,
    operatingModelStatus,
    verificationStatus,
    engineeringStatus,
    propertyBoundaries.status,
    zoningArchive.status,
    planningMapArchive.status,
    planningLifecycle.status,
  ];
  const coverageGaps = Object.values(metrics).filter((entry) => entry.status === 'unavailable').map((entry) => ({ id: entry.id, reason: entry.reason || 'unavailable' }));
  let overallStatus = worst(coreStatuses);
  // Coverage gaps never make the overall status green: a core all-green result with
  // missing optional data is amber ("not fully verified"), not healthy and not a red outage.
  if (overallStatus === 'green' && coverageGaps.length > 0) overallStatus = 'amber';

  const scorecard = {
    schemaVersion: 1,
    generatedAt: now.toISOString(),
    independence: metricDefinitions?.independence || 'Read-only reporting contract; never triggers investigations, recovery or production traffic.',
    overallStatus,
    coverageGaps,
    customerFacing,
    backgroundProcessing,
    agents,
    incidents: incidentSummary,
    deepseek,
    modelConsumption: {
      byAgent: agentConsumption,
      operatingModel,
      budgetGovernance,
      attributionNote: 'Autonomous-agent token/cost ledger is distinct from interactive OpenCode usage; the subscription allowance meter is shared and interactive usage is not visible to runners.',
      interactiveUsage: { available: false, reason: 'interactive_usage_not_visible_from_ci', note: 'Local interactive OpenCode usage is not reported to GitHub Actions; only the shared provider allowance percentage is available.' },
    },
    engineering,
    releaseVerification: deploymentVerification,
    observationBaseline,
    rateLimiting,
    propertyBoundaries,
    zoningArchive,
    planningMapArchive,
    planningLifecycle: planningLifecycleSummary,
    audienceMeasurement,
    dataFreshness,
    independentVerification,
    remediation,
    monitoringBlindSpots: {
      count: monitoringBlindSpots.length,
      status: monitoringBlindSpotStatus,
      spots: monitoringBlindSpots,
    },
    githubActions: {
      available: Boolean(githubUsage.available),
      reason: githubUsage.reason || null,
      repo: githubUsage.repo || 'danjspg/public-data-worker',
      runs24h: githubRuns24h,
      durationSampledRuns: githubUsage.available ? githubUsage.durationSampledRuns ?? null : null,
      runDurationMinutes24h: githubUsage.available ? githubUsage.totalRunDurationMinutes : null,
      agentRuns24h: githubUsage.available ? githubUsage.agentRuns : null,
      agentRunDurationMinutes24h: githubUsage.available ? githubUsage.agentRunDurationMinutes : null,
      thresholdWarningRunsPerDay: Number(policies?.monitoring?.githubActionsDailyRunWarning || 400),
      thresholdAlarmRunsPerDay: Number(policies?.monitoring?.githubActionsDailyRunAlarm || 800),
      status: githubStatus,
      note: githubUsage.note || 'Counts public-data-worker runs; standard GitHub-hosted runners on public repositories are free within public allowances. OpenList private repository Actions consumption is not readable without a scoped credential.',
    },
    controls: {
      killSwitch: extras.killSwitch || { checked: false },
      bulkProcessing: extras.bulkProcessing || { state: 'normal' },
      concurrency: policies?.concurrency || {},
      budget,
    },
    metrics,
  };
  const cleanIncidents = { ...scorecard.incidents };
  delete cleanIncidents.metrics;
  scorecard.incidents = cleanIncidents;
  return assertPublicSafe(redactObject(scorecard, { maxString: 1200, maxArray: 40, maxDepth: 9 }));
}

// The public rolling issue has a conservative 64,000-character cap, also
// enforced by upsertRollingIssue. Use the full permitted budget rather than
// rejecting a valid issue below the cap; compact verbose diagnostics as needed.
export const SCORECARD_ISSUE_BODY_LIMIT = 64000;
export const SCORECARD_PUBLICATION_TARGET_CHARS = SCORECARD_ISSUE_BODY_LIMIT;

// Static metric definitions stay in agents/scorecard-metrics.json. Metric
// values are retained only for metrics the Morning Scorecard reads via `.value`;
// all other values are in the top-level sections.
const KEEP_METRIC_VALUES = new Set([
  'agent_availability',
  'agent_failures_and_stalled',
  'data_freshness_and_coverage',
  'planning_lifecycle_freshness',
]);

const COMPACTION_LEVELS = [
  { level: 0, name: 'full_compact_projection' },
  {
    level: 1,
    name: 'diagnostic_array_cap',
    maxByCouncilSourceError: 12,
    maxByErrorCategory: 20,
    maxBySource: 10,
    maxRecentReviews: 6,
    maxRecentTasks: 6,
    maxFindings: 40,
    maxProbes: 24,
    maxBlindSpots: 24,
    maxOpenIncidents: 30,
    maxRecurringKeys: 10,
    maxMostAffectedRoutes: 8,
    maxLimitations: 4,
    maxOperatingMetrics: 20,
    maxQueues: 20,
    maxAgentsByConsumption: 20,
    maxString: 1000,
    maxGenericArray: 40,
  },
  {
    level: 2,
    name: 'diagnostic_array_cap_tight',
    maxByCouncilSourceError: 4,
    maxByErrorCategory: 10,
    maxBySource: 6,
    maxRecentReviews: 3,
    maxRecentTasks: 3,
    maxFindings: 15,
    maxProbes: 12,
    maxBlindSpots: 12,
    maxOpenIncidents: 15,
    maxRecurringKeys: 8,
    maxMostAffectedRoutes: 6,
    maxLimitations: 3,
    maxOperatingMetrics: 12,
    maxQueues: 12,
    maxAgentsByConsumption: 12,
    maxString: 500,
    maxGenericArray: 20,
  },
  {
    level: 3,
    name: 'diagnostic_summary_only',
    maxByCouncilSourceError: 0,
    maxByErrorCategory: 5,
    maxBySource: 4,
    maxRecentReviews: 1,
    maxRecentTasks: 1,
    maxFindings: 8,
    maxProbes: 8,
    maxBlindSpots: 8,
    maxOpenIncidents: 10,
    maxRecurringKeys: 5,
    maxMostAffectedRoutes: 4,
    maxLimitations: 2,
    maxOperatingMetrics: 8,
    maxQueues: 8,
    maxAgentsByConsumption: 8,
    maxString: 320,
    maxGenericArray: 10,
  },
  {
    level: 4,
    name: 'critical_headline_guard',
    maxByCouncilSourceError: 0,
    maxByErrorCategory: 0,
    maxBySource: 0,
    maxRecentReviews: 0,
    maxRecentTasks: 0,
    maxFindings: 4,
    maxProbes: 4,
    maxBlindSpots: 4,
    maxOpenIncidents: 4,
    maxRecurringKeys: 4,
    maxMostAffectedRoutes: 2,
    maxLimitations: 1,
    maxOperatingMetrics: 4,
    maxQueues: 4,
    maxAgentsByConsumption: 4,
    maxString: 200,
    maxGenericArray: 4,
  },
];

const PROTECTED_ARRAY_PATHS = new Set([
  'agents',
  'metrics.agent_availability.value.agents',
  'coverageGaps',
]);

const FINDING_SEVERITY_RANK = { critical: 0, error: 0, red: 0, p0: 0, p1: 1, warning: 1, amber: 1, info: 2 };
const BLIND_SPOT_STATUS_RANK = { open: 0, red: 0, amber: 1, partial: 1 };
const INCIDENT_SEVERITY_RANK = { P0: 0, P1: 1, P2: 2 };
const ACTIONABLE_TASK_STATUSES = new Set([
  'failed', 'validation_failed', 'scope_violation', 'merge_failed',
  'review_changes_requested', 'blocked', 'awaiting_dispatch', 'needs_dispatch',
  'queued', 'running', 'awaiting_owner_approval',
]);

function compareText(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  return left < right ? -1 : left > right ? 1 : 0;
}

function findingCompare(a, b) {
  const rank = (item) => FINDING_SEVERITY_RANK[String(item?.severity || '').toLowerCase()] ?? 3;
  return rank(a) - rank(b);
}

function blindSpotCompare(a, b) {
  const rank = (item) => BLIND_SPOT_STATUS_RANK[String(item?.status || '').toLowerCase()] ?? 2;
  return rank(a) - rank(b);
}

function probeCompare(a, b) {
  const rank = (probe) => {
    if (probe?.id === 'release-marker') return 0;
    if (probe?.ok === false) return 1;
    if (probe?.edgeChallenge || probe?.rateLimited1015) return 2;
    return 3;
  };
  return rank(a) - rank(b);
}

function openIncidentCompare(a, b) {
  const rank = (record) => INCIDENT_SEVERITY_RANK[record?.severity] ?? 3;
  return rank(a) - rank(b);
}

function recentTaskCompare(a, b) {
  const rank = (task) => (ACTIONABLE_TASK_STATUSES.has(task?.status) || task?.dispatchResult === 'dispatch_failed' ? 0 : 1);
  return rank(a) - rank(b);
}

function recentReviewCompare(a, b) {
  const rank = (review) => (review?.decision !== 'approved' || review?.independent === false ? 0 : 1);
  return rank(a) - rank(b);
}

function deferralRowCompare(a, b) {
  return (Number(b?.count) || 0) - (Number(a?.count) || 0)
    || compareText(a?.authority, b?.authority)
    || compareText(a?.source, b?.source)
    || compareText(a?.errorCategory, b?.errorCategory)
    || compareText(a?.classification, b?.classification);
}

function recurringKeyCompare(a, b) {
  return (Number(b?.count) || 0) - (Number(a?.count) || 0) || compareText(a?.key, b?.key);
}

function capArray(container, key, max, compareFn, actions, path, context, { metadata = true, sumOmitted = null } = {}) {
  const list = container && Array.isArray(container[key]) ? container[key] : null;
  if (!list || !Number.isFinite(max) || list.length <= max) return;
  const ranked = list.map((item, index) => ({ item, index }));
  ranked.sort((a, b) => (compareFn ? compareFn(a.item, b.item) : 0) || a.index - b.index);
  const kept = ranked.slice(0, Math.max(0, max)).sort((a, b) => a.index - b.index).map((entry) => entry.item);
  container[key] = kept;
  if (metadata) {
    container[`${key}Total`] = list.length;
    container[`${key}Omitted`] = list.length - kept.length;
    if (sumOmitted) {
      const original = list.reduce((sum, item) => sum + (Number(item?.[sumOmitted]) || 0), 0);
      const retained = kept.reduce((sum, item) => sum + (Number(item?.[sumOmitted]) || 0), 0);
      container[`${key}Omitted${sumOmitted[0].toUpperCase()}${sumOmitted.slice(1)}`] = original - retained;
    }
  }
  context.explicitTruncatedPaths.add(path);
  actions.push({ path, kept: kept.length, total: list.length, reason: 'diagnostic_detail_cap' });
}

function capObject(container, key, max, compareFn, actions, path, parent, prefix, context) {
  const value = container && container[key];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const entries = Object.entries(value);
  if (!Number.isFinite(max) || entries.length <= max) return;
  entries.sort((a, b) => (compareFn ? compareFn(a, b) : 0) || compareText(a[0], b[0]));
  const kept = Object.fromEntries(entries.slice(0, Math.max(0, max)));
  container[key] = kept;
  parent[`${prefix}Total`] = entries.length;
  parent[`${prefix}Omitted`] = entries.length - Object.keys(kept).length;
  context.explicitTruncatedPaths.add(path);
  actions.push({ path, kept: Object.keys(kept).length, total: entries.length, reason: 'diagnostic_detail_cap' });
}

function truncateLongStrings(node, maxString, path, truncated, depth = 0) {
  if (!Number.isFinite(maxString)) return node;
  if (typeof node === 'string') {
    if (node.length <= maxString) return node;
    truncated.count += 1;
    if (truncated.examples.length < 5) truncated.examples.push({ path: path || '$', originalLength: node.length });
    return `${node.slice(0, maxString)}...[truncated]`;
  }
  if (depth > 14 || node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) node[i] = truncateLongStrings(node[i], maxString, `${path}[${i}]`, truncated, depth + 1);
    return node;
  }
  for (const key of Object.keys(node)) {
    node[key] = truncateLongStrings(node[key], maxString, path ? `${path}.${key}` : key, truncated, depth + 1);
  }
  return node;
}

function capGenericArrays(node, maxArray, path, context, depth = 0) {
  if (!Number.isFinite(maxArray)) return node;
  if (depth > 14 || node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) {
    if (PROTECTED_ARRAY_PATHS.has(path) || context.explicitTruncatedPaths.has(path)) {
      for (let i = 0; i < node.length; i += 1) node[i] = capGenericArrays(node[i], maxArray, `${path}[${i}]`, context, depth + 1);
      return node;
    }
    if (node.length > maxArray) {
      const omitted = node.length - maxArray;
      const kept = node.slice(0, Math.max(0, maxArray));
      for (let i = 0; i < kept.length; i += 1) kept[i] = capGenericArrays(kept[i], maxArray, `${path}[${i}]`, context, depth + 1);
      kept.push(`[truncated ${omitted} items; full detail in agent_metrics]`);
      context.genericTruncations += 1;
      if (context.genericExamples.length < 5) context.genericExamples.push({ path: path || '$', total: node.length, kept: Math.max(0, maxArray) });
      return kept;
    }
    for (let i = 0; i < node.length; i += 1) node[i] = capGenericArrays(node[i], maxArray, `${path}[${i}]`, context, depth + 1);
    return node;
  }
  for (const key of Object.keys(node)) {
    node[key] = capGenericArrays(node[key], maxArray, path ? `${path}.${key}` : key, context, depth + 1);
  }
  return node;
}

function basePublishedProjection(scorecard) {
  const published = structuredClone(scorecard || {});
  const metrics = {};
  for (const [key, entry] of Object.entries(published.metrics || {})) {
    if (!entry || typeof entry !== 'object') continue;
    const compact = {
      id: entry.id,
      label: entry.label,
      status: entry.status,
      reason: entry.reason,
    };
    if (KEEP_METRIC_VALUES.has(key) && entry.value !== undefined) compact.value = entry.value;
    metrics[key] = compact;
  }
  published.metricDefinitionsRef = 'agents/scorecard-metrics.json';
  published.metrics = metrics;
  const removedDuplicateMetricSections = [];
  for (const [key, value] of Object.entries(published)) {
    if (key === 'metrics' || !value || typeof value !== 'object' || Array.isArray(value)) continue;
    if (Object.hasOwn(value, 'metric')) {
      const { metric, ...rest } = value;
      published[key] = rest;
      removedDuplicateMetricSections.push(key);
    }
  }
  return { published, removedDuplicateMetricSections };
}

function applyCompactionLevel(published, config, actions) {
  if (!config || config.level === 0) return;
  const context = { explicitTruncatedPaths: new Set(), genericTruncations: 0, genericExamples: [] };
  const planningLifecycle = published.planningLifecycle;
  const deferrals = planningLifecycle?.deferrals;
  if (deferrals && typeof deferrals === 'object') {
    capArray(deferrals, 'byCouncilSourceError', config.maxByCouncilSourceError, deferralRowCompare, actions, 'planningLifecycle.deferrals.byCouncilSourceError', context, { sumOmitted: 'count' });
    capArray(deferrals, 'byErrorCategory', config.maxByErrorCategory, deferralRowCompare, actions, 'planningLifecycle.deferrals.byErrorCategory', context);
    capArray(deferrals, 'bySource', config.maxBySource, deferralRowCompare, actions, 'planningLifecycle.deferrals.bySource', context);
  }
  capArray(published.customerFacing, 'findings', config.maxFindings, findingCompare, actions, 'customerFacing.findings', context);
  capArray(published.customerFacing, 'probes', config.maxProbes, probeCompare, actions, 'customerFacing.probes', context);
  capArray(published.backgroundProcessing, 'findings', config.maxFindings, findingCompare, actions, 'backgroundProcessing.findings', context);
  capArray(published.dataFreshness, 'findings', config.maxFindings, findingCompare, actions, 'dataFreshness.findings', context);
  capArray(planningLifecycle, 'findings', config.maxFindings, findingCompare, actions, 'planningLifecycle.findings', context);
  capArray(published.monitoringBlindSpots, 'spots', config.maxBlindSpots, blindSpotCompare, actions, 'monitoringBlindSpots.spots', context);
  capArray(published.incidents, 'openIncidents', config.maxOpenIncidents, openIncidentCompare, actions, 'incidents.openIncidents', context);
  if (published.incidents?.recurring && typeof published.incidents.recurring === 'object') {
    capArray(published.incidents.recurring, 'keys', config.maxRecurringKeys, recurringKeyCompare, actions, 'incidents.recurring.keys', context);
  }
  capArray(published.engineering, 'recentTasks', config.maxRecentTasks, recentTaskCompare, actions, 'engineering.recentTasks', context);
  capArray(published.independentVerification, 'recentReviews', config.maxRecentReviews, recentReviewCompare, actions, 'independentVerification.recentReviews', context);
  capArray(published.observationBaseline?.operatingModel, 'metrics', config.maxOperatingMetrics, null, actions, 'observationBaseline.operatingModel.metrics', context);
  capArray(published.modelConsumption?.budgetGovernance, 'limitations', config.maxLimitations, null, actions, 'modelConsumption.budgetGovernance.limitations', context);
  if (published.rateLimiting?.summary && typeof published.rateLimiting.summary === 'object') {
    capArray(published.rateLimiting.summary, 'mostAffectedRoutes', config.maxMostAffectedRoutes, null, actions, 'rateLimiting.summary.mostAffectedRoutes', context, { metadata: false });
  }
  const queueCompare = (a, b) => {
    const actionable = (entry) => (Number(entry?.[1]?.actionablePending || 0) + Number(entry?.[1]?.withError || 0) > 0 ? 0 : 1);
    return actionable(a) - actionable(b);
  };
  capObject(published.backgroundProcessing, 'queues', config.maxQueues, queueCompare, actions, 'backgroundProcessing.queues', published.backgroundProcessing, 'queues', context);
  capObject(published.dataFreshness, 'queues', config.maxQueues, queueCompare, actions, 'dataFreshness.queues', published.dataFreshness, 'queues', context);
  const freshnessValue = published.metrics?.data_freshness_and_coverage?.value;
  if (freshnessValue && typeof freshnessValue === 'object' && freshnessValue.actionableQueues && typeof freshnessValue.actionableQueues === 'object') {
    capObject(freshnessValue, 'actionableQueues', config.maxQueues, queueCompare, actions, 'metrics.data_freshness_and_coverage.value.actionableQueues', freshnessValue, 'actionableQueues', context);
  }
  if (published.modelConsumption && typeof published.modelConsumption === 'object') {
    const consumptionCompare = (a, b) => (Number(b?.[1]?.tokensMonth || 0) - Number(a?.[1]?.tokensMonth || 0));
    capObject(published.modelConsumption, 'byAgent', config.maxAgentsByConsumption, consumptionCompare, actions, 'modelConsumption.byAgent', published.modelConsumption, 'byAgent', context);
    const invocations = published.modelConsumption.operatingModel?.invocations;
    if (invocations && typeof invocations === 'object') {
      const invocationCompare = (a, b) => (Number(b?.[1] || 0) - Number(a?.[1] || 0));
      capObject(invocations, 'byAgentLast7d', config.maxAgentsByConsumption, invocationCompare, actions, 'modelConsumption.operatingModel.invocations.byAgentLast7d', invocations, 'byAgentLast7d', context);
    }
  }
  if (Number.isFinite(config.maxString)) {
    const truncated = { count: 0, examples: [] };
    truncateLongStrings(published, config.maxString, '', truncated);
    if (truncated.count > 0) {
      actions.push({
        path: 'verbose_diagnostic_strings',
        fields: truncated.count,
        maxChars: config.maxString,
        examples: truncated.examples,
        reason: 'verbose_string_cap',
      });
    }
  }
  if (Number.isFinite(config.maxGenericArray)) {
    capGenericArrays(published, config.maxGenericArray, '', context);
    if (context.genericTruncations > 0) {
      actions.push({
        path: 'additional_arrays',
        arrays: context.genericTruncations,
        maxItems: config.maxGenericArray,
        examples: context.genericExamples,
        reason: 'generic_diagnostic_array_cap',
      });
    }
  }
}

function renderMarkdownFromProjection(scorecard, published) {
  // Render the human summary from the same compacted projection as the JSON
  // so every omitted/truncated diagnostic is covered by the explicit
  // publication.compaction metadata rather than bypassing the size guard.
  scorecard = published;
  const icon = (status) => status === 'green' ? 'GREEN' : status === 'amber' ? 'AMBER' : status === 'red' ? 'RED' : 'UNAVAILABLE';
  const publication = published.publication;
  const compaction = publication?.compaction;
  const actionSummary = compaction?.applied
    ? compaction.actions.slice(0, 6).map((action) => `${action.path} ${action.total ?? action.fields ?? action.arrays}->${action.kept ?? action.maxChars ?? action.maxItems}`).join('; ')
    : null;
  const lines = [
    `# OpenList agent effectiveness metrics`,
    '',
    `Generated: ${scorecard.generatedAt}`,
    `Overall: **${icon(scorecard.overallStatus)}**`,
    ...(scorecard.coverageGaps?.length ? [`Coverage gaps (reported unavailable, never zero/healthy): ${scorecard.coverageGaps.map((gap) => `${gap.id} (${gap.reason})`).join('; ')}`] : []),
    `Read-only reporting contract; never triggers investigations, recovery, changes or production traffic.`,
    ...(publication ? [
      `- Publication: ${compaction?.applied ? `**COMPACTED** at level ${compaction.level} (${actionSummary}${compaction.omittedActions ? `; +${compaction.omittedActions} more` : ''})` : 'complete, no diagnostic compaction'}; ${publication.renderedChars} / ${publication.targetMaxChars} target characters (GitHub limit ${publication.bodyLimitChars}); full uncompacted scorecard retained privately in Worker Postgres ${publication.detailedEvidence.storage} (${publication.detailedEvidence.keys.join(', ')})`,
    ] : []),
    '',
    `- Customer-facing reliability: **${icon(scorecard.customerFacing.status)}** (release marker: ${scorecard.customerFacing.releaseMarkerCommit || 'unavailable'})`,
    `- Background processing health: **${icon(scorecard.backgroundProcessing.status)}**`,
    `- Inference (${scorecard.deepseek.provider}${scorecard.deepseek.model ? `, ${scorecard.deepseek.model}` : ''}): **${icon(scorecard.deepseek.status)}**${scorecard.deepseek.reason ? ` (${scorecard.deepseek.reason})` : ''}`,
    `- Inference allowance: ${scorecard.deepseek.allowance?.available ? `${scorecard.deepseek.usedAllowancePercent}% used / ${scorecard.deepseek.remainingAllowancePercent}% remaining (${scorecard.deepseek.allowance.highestMeter}, resets ${scorecard.deepseek.allowance.resetsAt || 'unknown'})` : `unavailable (${scorecard.deepseek.allowance?.reason || 'not collected'})`}`,
    `- Inference credential expiry: ${scorecard.deepseek.credentialExpiry?.expiresAt ? `${scorecard.deepseek.credentialExpiry.expiresAt} (${scorecard.deepseek.credentialExpiry.daysRemaining} days remaining, ${scorecard.deepseek.credentialExpiry.status})` : (scorecard.deepseek.credentialExpiry?.neverExpires ? 'non-expiring declared' : `unknown (${scorecard.deepseek.credentialExpiry?.reason || 'not declared'})`)}`,
    `- Independent verification: **${icon(scorecard.independentVerification.status)}**`,
    `- Property Boundaries: **${icon(scorecard.propertyBoundaries?.status || 'amber')}**${scorecard.propertyBoundaries?.generation ? ` (${scorecard.propertyBoundaries.generation})` : ''}${scorecard.propertyBoundaries?.reason ? ` - ${scorecard.propertyBoundaries.reason}` : ''}`,
    `- Land-use zoning archive: **${icon(scorecard.zoningArchive?.status || 'amber')}**${scorecard.zoningArchive?.generation ? ` (${scorecard.zoningArchive.generation})` : ''}${scorecard.zoningArchive?.reason ? ` - ${scorecard.zoningArchive.reason}` : ''}`,
    `- Hybrid planning map archive: **${icon(scorecard.planningMapArchive?.status || 'amber')}**${scorecard.planningMapArchive?.generation ? ` (${scorecard.planningMapArchive.generation}${scorecard.planningMapArchive.overlayGeneration ? `, overlay ${scorecard.planningMapArchive.overlayGeneration}` : ''})` : ''}${scorecard.planningMapArchive?.reason ? ` - ${scorecard.planningMapArchive.reason}` : ''}`,
    `- Planning lifecycle freshness: **${icon(scorecard.planningLifecycle?.status || 'amber')}**${scorecard.planningLifecycle?.reason ? ` - ${scorecard.planningLifecycle.reason}` : ''} (target day ${scorecard.planningLifecycle?.targetDay || 'unknown'}): discovery ${scorecard.planningLifecycle?.discovery?.completed ?? 'n/a'}/${scorecard.planningLifecycle?.discovery?.total ?? 31}, ePlan accessible due ${scorecard.planningLifecycle?.eplan?.accessibleChecked ?? 'n/a'}/${scorecard.planningLifecycle?.eplan?.accessibleDue ?? 'n/a'} (${scorecard.planningLifecycle?.eplan?.accessibleCoverage === null || scorecard.planningLifecycle?.eplan?.accessibleCoverage === undefined ? 'n/a' : `${(scorecard.planningLifecycle.eplan.accessibleCoverage * 100).toFixed(1)}%`}; gross ${scorecard.planningLifecycle?.eplan?.grossChecked ?? 'n/a'}/${scorecard.planningLifecycle?.eplan?.grossDue ?? 'n/a'}), accessible popular stale >48h ${scorecard.planningLifecycle?.popular?.accessibleOverdue ?? 'n/a'}/${scorecard.planningLifecycle?.popular?.accessible ?? 'n/a'}, near-decision stale ${scorecard.planningLifecycle?.popular?.accessibleUrgentOverdue ?? 'n/a'}, verified updates ${scorecard.planningLifecycle?.lifecycle?.changed ? `${scorecard.planningLifecycle.lifecycle.updated}/${scorecard.planningLifecycle.lifecycle.changed}` : 'n/a'}, deferrals ${scorecard.planningLifecycle?.deferrals?.sourceBlocked ?? 'n/a'} source-blocked (${scorecard.planningLifecycle?.deferrals?.internallyRecoverable ?? 'n/a'} internally recoverable, ${scorecard.planningLifecycle?.deferrals?.unexplained ?? 'n/a'} unexplained)`,
    `- Release verification: ${scorecard.releaseVerification?.available ? `${scorecard.releaseVerification.matches ? 'main SHA matches live release marker' : 'MISMATCH'} (main ${String(scorecard.releaseVerification.mainSha || '').slice(0, 12)}, marker ${String(scorecard.releaseVerification.markerCommit || '').slice(0, 12)})` : `unavailable (${scorecard.releaseVerification?.reason || 'not collected'})`}`,
    `- Observation baseline: ${scorecard.observationBaseline?.elapsedDays ?? 0}/${scorecard.observationBaseline?.targetDays ?? 7} days (${scorecard.observationBaseline?.complete ? 'complete' : 'building'})`,
    '',
    '## Agents',
    '',
    `- ${scorecard.agents.filter((agent) => agent.status === 'green').length}/${scorecard.agents.length} green${scorecard.agents.some((agent) => agent.status !== 'green') ? `; attention: ${scorecard.agents.filter((agent) => agent.status !== 'green').map((agent) => `${agent.id}=${agent.status} (age ${agent.ageMinutes ?? 'n/a'}m, expected ${agent.expectedEveryMinutes}m)`).join('; ')}` : ` (${scorecard.agents.map((agent) => `${agent.id} age ${agent.ageMinutes ?? 'n/a'}m`).join(', ')})`}`,
    '',
    '## Incidents',
    '',
    `- Detected: 24h **${scorecard.incidents.detected24h}**, 7d **${scorecard.incidents.detected7d}**; by severity 7d P0 ${scorecard.incidents.bySeverity7d.P0} / P1 ${scorecard.incidents.bySeverity7d.P1} / P2 ${scorecard.incidents.bySeverity7d.P2}`,
    `- Open: **${scorecard.incidents.openCount}** (P0 ${scorecard.incidents.bySeverityOpen.P0} / P1 ${scorecard.incidents.bySeverityOpen.P1} / P2 ${scorecard.incidents.bySeverityOpen.P2}); oldest: ${scorecard.incidents.oldestOpen ? `${scorecard.incidents.oldestOpen.incidentId} ${scorecard.incidents.oldestOpen.severity} ${scorecard.incidents.oldestOpen.ageHours}h` : 'none'}`,
    `- Autonomously resolved (7d verified): **${scorecard.incidents.autonomousResolved7d}**; owner interventions 7d: **${scorecard.incidents.ownerInterventions7d}**; closures without verification: **${scorecard.incidents.unverifiedClosures}**`,
    `- MTTD ${scorecard.incidents.mttd.valueMinutes ?? 'n/a'} min / MTTA ${scorecard.incidents.mtta.valueMinutes ?? 'n/a'} min / MTTR ${scorecard.incidents.mttr.valueMinutes ?? 'n/a'} min; recurring 14d ${scorecard.incidents.recurring.current14d} vs prior ${scorecard.incidents.recurring.previous14d}`,
    `- Investigated 24h: **${scorecard.incidents.investigated24h}**; replay incidents (excluded from live counts): **${scorecard.incidents.replayIncidents ?? 0}**`,
    '',
    '## Autonomous engineering',
    '',
    `- Tasks: ${scorecard.engineering?.totalTasks ?? 0} (live ${scorecard.engineering?.liveTasks ?? 0}, replay ${scorecard.engineering?.replayTasks ?? 0}); fixes ${scorecard.engineering?.codeFixesProduced ?? 0}; PRs ${scorecard.engineering?.prsOpened ?? 0}; reviewed ${scorecard.engineering?.fixesIndependentlyReviewed ?? 0}; merged ${scorecard.engineering?.fixesMerged ?? 0} (main ${scorecard.engineering?.fixesMergedToMain ?? 0}); replay merged ${scorecard.engineering?.fixesReplayedMerged ?? 0}; verified recovery live ${scorecard.engineering?.verifiedRecoveryLive ?? 0} / replay ${scorecard.engineering?.verifiedRecoveryReplay ?? 0}; fully autonomous verified ${scorecard.engineering?.fullyAutonomousVerifiedTasks ?? 0}; operator-assisted ${scorecard.engineering?.operatorAssistedTasks ?? 0}; awaiting dispatch ${scorecard.engineering?.awaitingDispatchTasks ?? 0}; deferred ${scorecard.engineering?.deferredEngineeringTasks ?? 0}; dispatch blocked ${scorecard.engineering?.dispatchBlockedTasks ?? 0}`,
    `- Production autonomous release: ${scorecard.engineering?.productionReleasePolicy?.autonomousEnabled ? 'enabled' : 'disabled (owner-controlled exact-SHA release)'}`,
    ...(published.engineering?.recentTasks?.length ? published.engineering.recentTasks.map((task) => `  - ${task.taskId} [${task.repo}] ${task.source}${task.isolatedReplay ? ' (replay)' : ''}: ${task.status}${task.prNumber ? ` PR #${task.prNumber}` : ''}${task.reviewDecision ? ` review=${task.reviewDecision}` : ''}${task.merged ? ` merged=${task.mergedToMain ? 'main' : 'replay-branch'}` : ''}${task.recoveryVerified ? ' recovery=verified' : ''}`) : []),
    '',
    '## Archive and data health',
    '',
    `- Property Boundaries: manifest ${scorecard.propertyBoundaries?.probes?.manifest?.ok ? 'OK' : 'FAIL'}, tile ${scorecard.propertyBoundaries?.probes?.tile?.ok ? 'OK' : 'FAIL'}, source ${scorecard.propertyBoundaries?.source?.available ? (scorecard.propertyBoundaries.source.matchesManifest ? 'current' : 'newer source pending') : 'unavailable'}, storage ${scorecard.propertyBoundaries?.cost?.storageGiB ?? 'n/a'} GiB, within expected allowance=${scorecard.propertyBoundaries?.cost?.withinExpectedAllowance}`,
    `- Zoning archive: manifest ${scorecard.zoningArchive?.probes?.manifest?.ok ? 'OK' : 'FAIL'}, overview/detail/legacy probes ${[scorecard.zoningArchive?.probes?.tiles?.overview?.ok, scorecard.zoningArchive?.probes?.tiles?.detail?.ok, scorecard.zoningArchive?.probes?.legacy?.ok].map((ok) => ok ? 'OK' : 'FAIL').join('/')}, unexpected fallback=${scorecard.zoningArchive?.cloudflare?.fallback?.unexpected ?? 'unavailable'}, R2 available=${Boolean(scorecard.zoningArchive?.cloudflare?.available)}, storage ${scorecard.zoningArchive?.cost?.storageGiB ?? 'n/a'} GiB`,
    `- Planning map archive: base tile ${scorecard.planningMapArchive?.probes?.baseTile?.ok ? 'OK' : 'FAIL'}, metadata ${scorecard.planningMapArchive?.probes?.metadata?.available ? 'OK' : (scorecard.planningMapArchive?.probes?.metadata?.disabled ? 'disabled' : 'FAIL')}, reconciliation=${scorecard.planningMapArchive?.coverage?.reconciliationPassed}, refresh stale=${scorecard.planningMapArchive?.refreshWorkflow?.stale}, fallback usage available=${Boolean(scorecard.planningMapArchive?.fallbackUsage?.available)}, storage ${scorecard.planningMapArchive?.cost?.storageGiB ?? 'n/a'} GiB`,
    `- Audience measurement: **${icon(scorecard.audienceMeasurement?.status || 'unavailable')}** ${scorecard.audienceMeasurement?.growthAssessment || 'unavailable'}${scorecard.audienceMeasurement?.reason ? ` - ${scorecard.audienceMeasurement.reason}` : ''}; raw 24h ${scorecard.audienceMeasurement?.rawIrishPageviews24h ?? 'n/a'} (7d ${scorecard.audienceMeasurement?.rawIrishPageviews7d ?? 'n/a'}), qualified market views 24h ${scorecard.audienceMeasurement?.qualifiedMarketViews24h ?? 'n/a'}, GSC clicks 24h ${scorecard.audienceMeasurement?.googleSearchConsoleClicks24h ?? 'n/a'}, visible >=2s/3s/5s ${[scorecard.audienceMeasurement?.estimatedVisiblePageviews24h?.atLeast2s?.estimatedPageviews, scorecard.audienceMeasurement?.estimatedVisiblePageviews24h?.atLeast3s?.estimatedPageviews, scorecard.audienceMeasurement?.estimatedVisiblePageviews24h?.atLeast5s?.estimatedPageviews].map(value => value ?? 'n/a').join('/')}, dwell samples 24h ${scorecard.audienceMeasurement?.dwellExperiment?.sampleObservations24h ?? 'n/a'} (1 in ${scorecard.audienceMeasurement?.dwellExperiment?.sampleRateDenominator ?? 'n/a'}), warnings ${(scorecard.audienceMeasurement?.trafficQuality?.warningCodes || []).join(',') || 'none'}; analytics token ${scorecard.audienceMeasurement?.credentialExpiry?.expiresAt ?? 'expiry unknown'} (${scorecard.audienceMeasurement?.credentialExpiry?.daysRemaining ?? 'n/a'} days, ${scorecard.audienceMeasurement?.credentialExpiry?.status ?? 'unavailable'}); not verified unique visitors`,
    `- Data freshness: ${scorecard.dataFreshness?.status || 'unavailable'}; queues/backlog summary in JSON`,
    '',
    '## Monitoring blind spots',
    '',
    ...(published.monitoringBlindSpots?.spots?.length ? published.monitoringBlindSpots.spots.map((spot) => `- ${spot.id} (${spot.status}): ${spot.reason} - ${spot.mitigation}`) : ['- None reported']),
    '',
    '## Cost and limits',
    '',
    `- Inference calls 24h: ${scorecard.deepseek.calls24h}; tokens today: ${scorecard.deepseek.dayUsedTokens}/${scorecard.deepseek.dailyTokenLimit}; tokens month: ${scorecard.deepseek.tokensMonth}/${scorecard.deepseek.monthlyTokenLimit}; provider-reported cost month: $${scorecard.deepseek.providerReportedCostUsdMonth.toFixed(4)}; estimated equivalent month: $${scorecard.deepseek.estimatedEquivalentCostUsdMonth.toFixed(4)}; local budget cap: $${scorecard.deepseek.monthlyCostLimitUsd}`,
    `- Agent-specific consumption: ${Object.entries(scorecard.modelConsumption?.byAgent || {}).map(([agent, value]) => `${agent}: ${value.calls} calls/24h, ${value.tokensMonth} tokens/month`).join('; ') || 'no agent calls recorded'}`,
    `- Operating model (7d): ${scorecard.modelConsumption?.operatingModel?.invocations?.last7d ?? 0} LLM invocations (${Object.entries(scorecard.modelConsumption?.operatingModel?.invocations?.byAgentLast7d || {}).map(([agent, count]) => `${agent}=${count}`).join(', ') || 'none'}); tokens measured ${scorecard.modelConsumption?.operatingModel?.tokens?.measuredLast7d ?? 0} + estimated ${scorecard.modelConsumption?.operatingModel?.tokens?.estimatedUnmeasuredTokensLast7d ?? 0} across ${scorecard.modelConsumption?.operatingModel?.tokens?.unmeasuredCallsLast7d ?? 0} unmeasured call(s); deterministic no-op runs ${scorecard.modelConsumption?.operatingModel?.deterministicNoOpRuns?.last7d ?? 0}; duplicate investigations prevented ${scorecard.modelConsumption?.operatingModel?.duplicateInvestigationsPrevented?.last7d ?? 0}; actionable outcomes ${scorecard.modelConsumption?.operatingModel?.actionableOutcomes?.last7d ?? 0}`,
    `- Budget governance proxy: allocation owner/interactive ${scorecard.modelConsumption?.budgetGovernance?.allocationPercent?.ownerDirectedInteractive ?? 50}% / autonomous engineering + remediation ${scorecard.modelConsumption?.budgetGovernance?.allocationPercent?.autonomousEngineeringAndRemediation ?? 25}% / scheduled analysis ${scorecard.modelConsumption?.budgetGovernance?.allocationPercent?.scheduledAnalysis ?? 15}% / emergency reserve ${scorecard.modelConsumption?.budgetGovernance?.allocationPercent?.emergencyReserve ?? 10}%; 7d scheduled analysis proxy ${scorecard.modelConsumption?.budgetGovernance?.measuredProxy?.scheduledAnalysis?.pctOfProxyBudget ?? 0}% used; autonomous engineering proxy ${scorecard.modelConsumption?.budgetGovernance?.measuredProxy?.autonomousEngineeringAndRemediation?.pctOfProxyBudget ?? 0}% used; provider weekly ${scorecard.modelConsumption?.budgetGovernance?.providerWeekly?.available ? `${scorecard.modelConsumption.budgetGovernance.providerWeekly.usedPercent}% used / ${scorecard.modelConsumption.budgetGovernance.providerWeekly.remainingPercent}% remaining (shared; interactive split unavailable)` : `unavailable (${scorecard.modelConsumption?.budgetGovernance?.providerWeekly?.reason || 'not collected'})`}`,
    `- GitHub Actions (public-data-worker, 24h): ${scorecard.githubActions.available ? `${scorecard.githubActions.runs24h} runs, ${scorecard.githubActions.runDurationMinutes24h} min elapsed; agent runs ${scorecard.githubActions.agentRuns24h}, ${scorecard.githubActions.agentRunDurationMinutes24h} min` : `unavailable (${scorecard.githubActions.reason})`}`,
    `- Cloudflare rate-limiting/1015: ${scorecard.rateLimiting.available ? `observed ${scorecard.rateLimiting.summary?.observedEvents ?? 'n/a'} events / ${scorecard.rateLimiting.summary?.weightedBlockedRequests ?? 'n/a'} weighted blocked requests; unique affected IP digests ${scorecard.rateLimiting.summary?.uniqueAffectedIpDigests ?? 'n/a'}; suspected legitimate impact ${scorecard.rateLimiting.summary?.suspectedLegitimateUserImpact?.requests ?? 'n/a'}; 7d ${scorecard.rateLimiting.summary?.sevenDayWeightedBlockedRequests ?? 'n/a'} vs prior 7d ${scorecard.rateLimiting.summary?.previousSevenDayWeightedBlockedRequests ?? 'n/a'} (full summary in JSON)` : `unavailable (${scorecard.rateLimiting.reason})`}`,
    `- Bulk processing control: ${scorecard.controls.bulkProcessing?.state || 'normal'}; kill switch: ${scorecard.controls.killSwitch?.enabled ? 'ENABLED' : 'not enabled'}`,
    '',
    '## Metric statuses',
    '',
    `- Non-green metrics: ${Object.values(scorecard.metrics).filter((entry) => entry.status !== 'green').map((entry) => `${entry.id}=${entry.status}${entry.reason ? ` (${String(entry.reason).replace(/\r?\n+/g, ' ').slice(0, 120)})` : ''}`).join('; ') || 'none'}; green metrics in JSON (${Object.values(scorecard.metrics).filter((entry) => entry.status === 'green').length})`,
    '',
    `JSON projection (metric definitions: \`${published.metricDefinitionsRef}\`):`,
    '',
    '```json',
    JSON.stringify(published),
    '```',
    '',
  ];
  return assertPublicSafe(lines.join('\n'));
}

function finalizeProjection(scorecard, config, projection, actions, removedDuplicateMetricSections, targetChars) {
  const boundedActions = actions.slice(0, 25);
  const publicationBase = {
    schemaVersion: 1,
    bodyLimitChars: SCORECARD_ISSUE_BODY_LIMIT,
    targetMaxChars: targetChars,
    compaction: {
      applied: actions.length > 0,
      level: config.level,
      name: config.name,
      actionCount: actions.length,
      actions: boundedActions,
      omittedActions: Math.max(0, actions.length - boundedActions.length),
    },
    removedDuplicateMetricSections,
    detailedEvidence: {
      storage: 'work_items agent_metrics',
      keys: ['latest', `daily:${String(scorecard.generatedAt || '').slice(0, 10)}`],
      note: 'Full uncompacted scorecard (subject to existing redaction bounds) is stored by the coordinator before rendering; compaction only affects this public issue projection.',
    },
  };
  let renderedChars = 0;
  let markdown = '';
  for (let pass = 0; pass < 10; pass += 1) {
    projection.publication = { ...publicationBase, renderedChars };
    markdown = renderMarkdownFromProjection(scorecard, projection);
    if (markdown.length === renderedChars) break;
    renderedChars = markdown.length;
  }
  if (projection.publication.renderedChars !== markdown.length) {
    projection.publication = { ...publicationBase, renderedChars: markdown.length };
    markdown = renderMarkdownFromProjection(scorecard, projection);
  }
  return { markdown, published: projection, publication: projection.publication };
}

export function renderScorecardPublication(scorecard, { targetChars = SCORECARD_PUBLICATION_TARGET_CHARS } = {}) {
  const target = Number(targetChars);
  if (!Number.isFinite(target) || target <= 0 || target > SCORECARD_ISSUE_BODY_LIMIT) {
    throw new Error(`scorecard_publication_invalid_target:${targetChars}`);
  }
  // Guard the complete input before any compaction so omitted diagnostics cannot
  // hide a secret from the public-exposure check.
  assertPublicSafe(scorecard);
  let lastLength = null;
  let lastLevel = null;
  for (const config of COMPACTION_LEVELS) {
    const { published, removedDuplicateMetricSections } = basePublishedProjection(scorecard);
    const actions = [];
    applyCompactionLevel(published, config, actions);
    const finalized = finalizeProjection(scorecard, config, published, actions, removedDuplicateMetricSections, target);
    lastLength = finalized.markdown.length;
    lastLevel = config.level;
    if (lastLength <= target) return finalized;
  }
  throw new Error(`scorecard_issue_body_too_large:${lastLength}:compaction_exhausted:target=${target}:level=${lastLevel}`);
}

export function buildPublishedScorecard(scorecard, options = {}) {
  return renderScorecardPublication(scorecard, options).published;
}

export function renderScorecardMarkdown(scorecard, options = {}) {
  return renderScorecardPublication(scorecard, options).markdown;
}
