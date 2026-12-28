import { collectHttpProbes, collectSupabaseLight } from './collectors.mjs';
import { upsertIncident, reconcileRecoveredIncidents } from './incidents.mjs';
import { evaluateZoningArchiveHealth } from './metrics.mjs';
import { evaluatePlanningLifecycleHealth } from './planning-lifecycle.mjs';
import { observeSignal, saveHealthSnapshot } from './runtime.mjs';
import { hoursSince } from './config.mjs';

export async function evaluateReliability({
  store,
  policies,
  now = new Date(),
  env = process.env,
  fetchImpl = globalThis.fetch,
  httpResult = null,
  supabaseResult = null,
} = {}) {
  const findings = [];
  const incidents = [];
  const observedStates = new Map();
  const probes = httpResult || await collectHttpProbes({ policies, fetchImpl, now });
  const supabase = supabaseResult || await collectSupabaseLight({ env, fetchImpl, now });
  const threshold = Number(policies?.monitoring?.consecutiveFailuresForRed || 2);
  const windowMinutes = Number(policies?.monitoring?.failureWindowMinutes || 30);
  const addFinding = (severity, code, message, metric = null) => findings.push({ severity, code, message, metric });

  const requiredProbes = probes.probes.filter((probe) => probe.required && probe.id !== 'release-marker');
  const allRequiredFailed = requiredProbes.length > 0 && requiredProbes.every((probe) => !probe.ok && !probe.unavailable);

  for (const probe of probes.probes) {
    const key = `probe:${probe.id}`;
    const redThreshold = probe.id === 'release-marker' ? 1 : threshold;
    const state = await observeSignal(store, key, {
      ok: probe.ok,
      unavailable: Boolean(probe.unavailable),
      error: probe.error,
      now,
      redThreshold,
      windowMinutes,
    });
    observedStates.set(key, state);

    if (probe.unavailable) {
      addFinding('warning', 'probe_unavailable', `${probe.label} probe was challenged/unavailable from this runner; customer availability for this path is unverified, not healthy.`, key);
      continue;
    }
    if (probe.ok) continue;

    if (state.status !== 'red') {
      addFinding('warning', 'transient_probe_failure', `${probe.label} returned ${probe.error || 'failure'} once (${state.consecutiveFailures}/${redThreshold}); treating as isolated transient and continuing to monitor.`, key);
      continue;
    }

    let severity = 'P1';
    let category = 'production';
    let service = 'customer_facing';
    let title = `Sustained failure: ${probe.label}`;
    if (probe.rateLimited1015) {
      severity = probe.required ? 'P1' : 'P2';
      category = 'rate_limit';
      service = 'cloudflare_edge';
      title = `Cloudflare rate limiting (Error 1015) affecting ${probe.label}`;
    } else if (probe.id === 'release-marker') {
      severity = 'P1';
      category = 'release_integrity';
      service = 'release_marker';
      title = `Production release marker invalid or unavailable: ${probe.error || probe.status}`;
    } else if (!probe.required) {
      severity = 'P2';
    } else if (allRequiredFailed) {
      severity = 'P0';
    }
    addFinding(state.status === 'red' && severity === 'P0' ? 'critical' : 'critical', 'sustained_probe_failure', `${probe.label}: ${state.consecutiveFailures} consecutive failures (${probe.error || probe.status}); escalated as ${severity}.`, key);
    const result = await upsertIncident({
      store,
      now,
      policies,
      actor: 'production-reliability',
      signal: {
        fingerprint: `probe:${probe.id}`,
        signalKey: key,
        dedupeGroup: category === 'rate_limit' ? 'cloudflare-edge-rate-limit' : `customer-facing:${probe.required ? 'required' : 'optional'}`,
        category,
        service,
        severity,
        title,
        summary: `${probe.label} failed ${state.consecutiveFailures} consecutive health checks from the deterministic monitor.`,
        firstObservedAt: state.firstFailureAt,
        detectedAt: now.toISOString(),
        observedAt: state.firstFailureAt,
        customerImpact: probe.required ? 'customer_facing_availability' : 'secondary_surface_availability',
        evidence: { probeId: probe.id, status: probe.status, error: probe.error, latencyMs: probe.latencyMs, consecutiveFailures: state.consecutiveFailures, rateLimited1015: probe.rateLimited1015 },
      },
    });
    incidents.push({ action: result.action, incidentId: result.record.incidentId, severity: result.record.severity });
  }

  // Supabase availability and pressure (reliability read-only check).
  const supabaseKey = 'supabase:availability';
  if (!supabase.available && supabase.reason === 'supabase_credentials_missing') {
    const state = await observeSignal(store, supabaseKey, { ok: false, unavailable: true, error: 'supabase_credentials_missing', now, redThreshold: threshold, windowMinutes });
    observedStates.set(supabaseKey, state);
    addFinding('warning', 'supabase_monitor_unavailable', 'Supabase monitoring credentials are unavailable; database availability and pressure are unverified.', supabaseKey);
  } else if (!supabase.available) {
    const state = await observeSignal(store, supabaseKey, { ok: false, error: supabase.reason || supabase.error || 'supabase unavailable', now, redThreshold: threshold, windowMinutes });
    observedStates.set(supabaseKey, state);
    if (state.status === 'red') {
      addFinding('critical', 'supabase_unavailable', `Supabase REST API failed ${state.consecutiveFailures} consecutive checks (${supabase.reason || 'unavailable'}).`, supabaseKey);
      const result = await upsertIncident({
        store, now, policies, actor: 'production-reliability',
        signal: {
          fingerprint: 'supabase:availability',
          signalKey: supabaseKey,
          category: 'database',
          service: 'supabase',
          severity: 'P1',
          title: 'Supabase API/database availability degraded',
          summary: 'Production Supabase REST checks failed repeatedly from the deterministic monitor.',
          firstObservedAt: state.firstFailureAt,
          detectedAt: now.toISOString(),
          customerImpact: 'customer_facing_and_data_operations',
          evidence: { consecutiveFailures: state.consecutiveFailures, reason: supabase.reason || null, latencyMs: supabase.latencyMs ?? null },
        },
      });
      incidents.push({ action: result.action, incidentId: result.record.incidentId, severity: result.record.severity });
    } else {
      addFinding('warning', 'supabase_transient_failure', `Supabase REST check failed once (${state.consecutiveFailures}/${threshold}); monitoring for sustained failure.`, supabaseKey);
    }
  } else {
    const state = await observeSignal(store, supabaseKey, { ok: true, now, redThreshold: threshold, windowMinutes });
    observedStates.set(supabaseKey, state);
    const io = supabase.checks?.io?.available ? supabase.checks.io.row : null;
    const pressure = supabase.checks?.pressure?.available ? supabase.checks.pressure.row : null;
    const db = policies?.monitoring?.dbPressure || {};
    const pressureFresh = pressure?.captured_at ? hoursSince(pressure.captured_at, now) <= 0.25 : false;
    const alarmReasons = [];
    const warningReasons = [];
    if (io) {
      if (Number(io.active_connections || 0) >= Number(db.connectionsAlarm || 40)) alarmReasons.push(`active_connections=${io.active_connections}`);
      else if (Number(io.active_connections || 0) >= Number(db.connectionsWarning || 25)) warningReasons.push(`active_connections=${io.active_connections}`);
      if (Number(io.waiting_connections || 0) >= Number(db.waitingAlarm || 5)) alarmReasons.push(`waiting_connections=${io.waiting_connections}`);
      else if (Number(io.waiting_connections || 0) >= Number(db.waitingWarning || 2)) warningReasons.push(`waiting_connections=${io.waiting_connections}`);
    }
    if (pressure && pressureFresh) {
      if (Number(pressure.max_active_ms || 0) >= Number(db.maxActiveMsAlarm || 15000)) alarmReasons.push(`max_active_ms=${pressure.max_active_ms}`);
      else if (Number(pressure.max_active_ms || 0) >= Number(db.maxActiveMsWarning || 5000)) warningReasons.push(`max_active_ms=${pressure.max_active_ms}`);
      if (Number(pressure.active_connections || 0) >= Number(db.connectionsAlarm || 40)) alarmReasons.push(`snapshot_active_connections=${pressure.active_connections}`);
    }
    const pressureKey = 'supabase:pressure';
    if (alarmReasons.length) {
      const pstate = await observeSignal(store, pressureKey, { ok: false, error: alarmReasons.join(', '), now, redThreshold: threshold, windowMinutes });
      observedStates.set(pressureKey, pstate);
      if (pstate.status === 'red') {
        addFinding('critical', 'database_pressure', `Supabase database pressure alarm: ${alarmReasons.join(', ')}.`, pressureKey);
        const result = await upsertIncident({
          store, now, policies, actor: 'production-reliability',
          signal: {
            fingerprint: 'supabase:pressure',
            signalKey: pressureKey,
            category: 'database',
            service: 'supabase',
            severity: 'P1',
            title: 'Supabase database pressure / timeout risk',
            summary: `Database connection, waiting or query-duration thresholds exceeded repeatedly (${alarmReasons.join(', ')}).`,
            firstObservedAt: pstate.firstFailureAt,
            detectedAt: now.toISOString(),
            customerImpact: 'customer_facing_and_data_operations',
            evidence: { alarmReasons, io: io || null, pressure: pressureFresh ? pressure : null, consecutiveFailures: pstate.consecutiveFailures },
          },
        });
        incidents.push({ action: result.action, incidentId: result.record.incidentId, severity: result.record.severity });
      } else {
        addFinding('warning', 'database_pressure_transient', `Database pressure warning (${alarmReasons.join(', ')}); watching for sustained deterioration.`, pressureKey);
      }
    } else {
      const pstate = await observeSignal(store, pressureKey, { ok: true, now, redThreshold: threshold, windowMinutes });
      observedStates.set(pressureKey, pstate);
      if (warningReasons.length) addFinding('warning', 'database_pressure_warning', `Database pressure warning: ${warningReasons.join(', ')}.`, pressureKey);
    }
    if (!io) addFinding('warning', 'database_io_sample_unavailable', 'Supabase database IO/connection sample is unavailable; connection headroom is unverified.', 'supabase:io');
  }

  // Consume private release verification snapshot when available: mismatch is a P1 release integrity signal.
  try {
    const releaseRow = await store.get('agent_health', 'latest:release_verification');
    const release = releaseRow?.result || null;
    const releaseFresh = release?.available === true && release?.checkedAt && hoursSince(release.checkedAt, now) <= 30;
    const releaseKey = 'release:main_marker';
    if (releaseFresh) {
      if (release.matches === false) {
        const state = await observeSignal(store, releaseKey, { ok: false, error: `main ${String(release.mainSha || '').slice(0, 12)} != marker ${String(release.markerCommit || '').slice(0, 12)}`, now, redThreshold: 1, windowMinutes: 120 });
        observedStates.set(releaseKey, state);
        addFinding('critical', 'release_main_marker_mismatch', 'Repository main SHA does not match the public Cloudflare release marker.', releaseKey);
        const result = await upsertIncident({
          store, now, policies, actor: 'production-reliability',
          signal: {
            fingerprint: releaseKey, signalKey: releaseKey, category: 'release_integrity', service: 'release_marker',
            severity: 'P1', title: 'Production release marker does not match repository main',
            summary: 'Private read-only release verification bridge observed main SHA and live release marker mismatch.',
            firstObservedAt: release.checkedAt, detectedAt: now.toISOString(), customerImpact: 'release_integrity_risk',
            evidence: { mainSha: release.mainSha, markerCommit: release.markerCommit, checkedAt: release.checkedAt, source: release.source },
          },
        });
        incidents.push({ action: result.action, incidentId: result.record.incidentId, severity: result.record.severity });
      } else {
        const state = await observeSignal(store, releaseKey, { ok: true, now, redThreshold: 1, windowMinutes: 120 });
        observedStates.set(releaseKey, state);
      }
    } else {
      addFinding('warning', 'release_verification_unavailable', `Exact main-vs-release-marker verification unavailable (${release?.reason || 'not collected'}); public marker observed only.`, releaseKey);
    }
  } catch (error) {
    addFinding('warning', 'release_verification_unavailable', `Exact main-vs-release-marker verification unavailable (${error.message}).`, 'release:main_marker');
  }

  // Consume the private zoning archive health snapshot from the OpenList telemetry
  // bridge. Red archive state opens/updates one deduplicated incident; amber is
  // reported as a warning finding without paging; recovery closes only on green.
  const zoningKey = 'archive:zoning';
  try {
    const zoningRow = await store.get('agent_health', 'latest:zoning_archive');
    const zoning = evaluateZoningArchiveHealth(zoningRow?.result || null, { now });
    if (zoning.status === 'red') {
      const state = await observeSignal(store, zoningKey, { ok: false, error: zoning.reason || 'zoning_archive_unhealthy', now, redThreshold: 1, windowMinutes: 30 });
      observedStates.set(zoningKey, state);
      addFinding('critical', 'zoning_archive_serving_failure', `Land-use zoning archive: ${zoning.reason || 'unhealthy'}. ${zoning.customerImpact}`, zoningKey);
      const severity = String(zoning.reason || '').includes('archive_and_legacy_map_unavailable') ? 'P0' : 'P1';
      const result = await upsertIncident({
        store, now, policies, actor: 'production-reliability',
        signal: {
          fingerprint: zoningKey,
          signalKey: zoningKey,
          dedupeGroup: 'customer-facing:zoning-archive',
          category: 'production',
          service: 'zoning_archive',
          severity,
          title: severity === 'P0' ? 'Land-use zoning maps unavailable (archive and legacy fallback failed)' : 'Land-use zoning archive serving failure',
          summary: `${zoning.reason || 'zoning_archive_unhealthy'}: ${zoning.cause || 'zoning archive health check failed'} ${zoning.customerImpact || ''}`.trim().slice(0, 500),
          firstObservedAt: zoningRow?.result?.firstFailureAt || zoning.checkedAt || now.toISOString(),
          detectedAt: now.toISOString(),
          customerImpact: 'zoning_map_availability',
          evidence: {
            status: zoning.status,
            reason: zoning.reason,
            generation: zoning.generation,
            checkedAt: zoning.checkedAt,
            evidenceAgeHours: zoning.evidenceAgeHours,
            manifestOk: zoning.probes?.manifest?.ok,
            overviewTileOk: zoning.probes?.tiles?.overview?.ok,
            detailTileOk: zoning.probes?.tiles?.detail?.ok,
            legacyFallbackOk: zoning.probes?.legacy?.ok,
            consecutiveCoreFailures: zoning.consecutiveCoreFailures,
          },
        },
      });
      incidents.push({ action: result.action, incidentId: result.record.incidentId, severity: result.record.severity });
    } else if (zoning.status === 'green') {
      const state = await observeSignal(store, zoningKey, { ok: true, now, redThreshold: 1, windowMinutes: 30 });
      observedStates.set(zoningKey, state);
    } else {
      const state = await observeSignal(store, zoningKey, { ok: false, unavailable: true, error: zoning.reason || 'zoning_archive_degraded', now, redThreshold: 1, windowMinutes: 30 });
      observedStates.set(zoningKey, state);
      addFinding('warning', 'zoning_archive_degraded', `Land-use zoning archive: ${zoning.reason || 'degraded'}. ${zoning.customerImpact || 'Map remains available via archive or fallback.'}`, zoningKey);
    }
  } catch (error) {
    addFinding('warning', 'zoning_archive_health_unavailable', `Land-use zoning archive health snapshot could not be evaluated (${error.message}); archive health is unverified, not healthy.`, zoningKey);
  }

  // Planning lifecycle freshness is evaluated from the OpenList daily pipeline
  // health snapshot. Accessible-source coverage and freshness drive red/amber;
  // genuine upstream source restrictions remain explicit and never count as
  // verified checks. P1 red incidents are assigned to Incident Response so the
  // normal investigation/guarded-engineering lifecycle applies.
  const planningKey = 'planning:lifecycle_freshness';
  try {
    const planningRow = await store.get('agent_health', 'latest:planning_lifecycle');
    const planning = evaluatePlanningLifecycleHealth(planningRow?.result || null, { now });
    if (planning.status === 'red') {
      const state = await observeSignal(store, planningKey, { ok: false, error: planning.reason || 'planning_lifecycle_freshness_red', now, redThreshold: 1, windowMinutes: 60 });
      observedStates.set(planningKey, state);
      addFinding('critical', 'planning_lifecycle_freshness', `Planning lifecycle freshness is red: ${planning.findings.map((item) => item.message).slice(0, 3).join(' ')}`, planningKey);
      const result = await upsertIncident({
        store, now, policies, actor: 'production-reliability',
        signal: {
          fingerprint: planningKey,
          signalKey: planningKey,
          dedupeGroup: 'data_freshness:planning_lifecycle',
          category: 'data_freshness',
          service: 'planning_lifecycle',
          ownerAgent: 'incident-response',
          severity: 'P1',
          title: 'Planning lifecycle source freshness degraded',
          summary: `Planning lifecycle freshness is red for ${planning.targetDay || 'the latest cohort'}: accessible ePlan due coverage ${planning.eplan.accessibleChecked}/${planning.eplan.accessibleDue}, accessible popular stale >48h ${planning.popular.accessibleOverdue}/${planning.popular.accessible}, accessible near-decision stale ${planning.popular.accessibleUrgentOverdue}, deferrals ${planning.deferrals.total} (${planning.deferrals.internallyRecoverable} internally recoverable, ${planning.deferrals.unexplained} unexplained).`,
          firstObservedAt: planning.checkedAt || now.toISOString(),
          detectedAt: now.toISOString(),
          observedAt: planning.checkedAt || now.toISOString(),
          customerImpact: 'planning_data_freshness',
          detectionMechanism: 'planning_pipeline_health_snapshot',
          evidence: {
            checkedAt: planning.checkedAt,
            targetDay: planning.targetDay,
            evidenceAgeHours: planning.evidenceAgeHours,
            eplan: planning.eplan,
            agile: planning.agile,
            popular: planning.popular,
            lifecycle: planning.lifecycle,
            discovery: planning.discovery,
            deferrals: planning.deferrals,
            findings: planning.findings.slice(0, 8),
          },
        },
      });
      incidents.push({ action: result.action, incidentId: result.record.incidentId, severity: result.record.severity });
    } else if (planning.status === 'green') {
      const state = await observeSignal(store, planningKey, { ok: true, now, redThreshold: 1, windowMinutes: 60 });
      observedStates.set(planningKey, state);
    } else {
      const state = await observeSignal(store, planningKey, { ok: false, unavailable: true, error: planning.reason || 'planning_lifecycle_freshness_amber', now, redThreshold: 1, windowMinutes: 60 });
      observedStates.set(planningKey, state);
      addFinding('warning', 'planning_lifecycle_freshness_amber', `Planning lifecycle freshness requires attention: ${planning.findings.map((item) => item.message).slice(0, 3).join(' ')}`, planningKey);
    }
  } catch (error) {
    addFinding('warning', 'planning_lifecycle_health_unavailable', `Planning lifecycle health snapshot could not be evaluated (${error.message}); planning freshness is unverified, not healthy.`, planningKey);
  }

  const recovered = await reconcileRecoveredIncidents(store, { observedKeys: observedStates, now, actor: 'production-reliability' });
  const snapshot = {
    checkedAt: now.toISOString(),
    probes: probes.probes,
    probeSummary: { ok: probes.okCount, failed: probes.failedCount, challenged: probes.challengedCount },
    supabase: {
      available: supabase.available,
      reason: supabase.reason || null,
      latencyMs: supabase.latencyMs ?? null,
      io: supabase.checks?.io?.row || null,
      pressure: supabase.checks?.pressure?.row || null,
      pprStatus: supabase.checks?.pprStatus?.row || null,
      errors: Object.fromEntries(Object.entries(supabase.checks || {}).filter(([, value]) => !value.available).map(([key, value]) => [key, value.error])),
    },
    findings,
    releaseMarkerCommit: probes.probes.find((probe) => probe.id === 'release-marker')?.markerCommit || null,
    status: findings.some((finding) => finding.severity === 'critical') ? 'critical' : findings.some((finding) => finding.severity === 'warning') ? 'warning' : 'healthy',
    recoveredIncidentIds: recovered.map((record) => record.incidentId),
    incidents,
  };
  await saveHealthSnapshot(store, 'latest:reliability', snapshot, now);
  const dayKey = now.toISOString().slice(0, 10);
  await saveHealthSnapshot(store, `daily:reliability:${dayKey}`, snapshot, now);
  return snapshot;
}
