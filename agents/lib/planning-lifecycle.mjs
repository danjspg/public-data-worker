// Evaluate the OpenList planning lifecycle freshness snapshot stored in the
// private worker register by the daily pipeline-health report. This module is
// pure so the scorecard, reliability monitor and fixture tests share the same
// explicit green/amber/red thresholds.

const ALL_AUTHORITY_COUNT = 31;

function parseDate(value) {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : 1;
}

function metric(id, label, value, status, reason) {
  return { id, label, value, status, reason: reason || null };
}

export const PLANNING_LIFECYCLE_THRESHOLDS = Object.freeze({
  evidenceMaxAgeHours: 36,
  accessibleDueCoverageGreen: 0.95,
  accessibleDueCoverageAmber: 0.70,
  accessiblePopularOverdueGreen: 0,
  accessiblePopularOverdueAmber: 6,
  accessibleNearDecisionOverdueGreen: 0,
  discoveryCompleteCount: ALL_AUTHORITY_COUNT,
  verifiedUpdatesGreen: 1,
  verifiedUpdatesAmber: 0.95,
  avoidableDeferralsGreen: 0,
  transientUpstreamFailureAmber: 0,
});

export function evaluatePlanningLifecycleHealth(snapshot, { now = new Date(), thresholds = PLANNING_LIFECYCLE_THRESHOLDS } = {}) {
  const checkedMs = parseDate(snapshot?.checkedAt);
  const evidenceAgeHours = checkedMs === null ? null : Math.max(0, (now.getTime() - checkedMs) / 3600000);
  const evidenceFresh = checkedMs !== null && evidenceAgeHours <= thresholds.evidenceMaxAgeHours;
  const active = snapshot?.active || {};
  const eplan = active.eplan || {};
  const agile = active.agile || {};
  const discovery = snapshot?.discovery || {};
  const lifecycle = snapshot?.lifecycle || {};
  const popular = snapshot?.popular || snapshot?.popularFreshness || {};
  const deferrals = snapshot?.deferrals || {};
  const deferralTotals = deferrals.totals || {};
  const changed = number(lifecycle.changed);
  const updated = number(lifecycle.updated);
  const unresolved = number(lifecycle.unresolved);
  const unavailable = number(lifecycle.unavailable);
  const verifiedUpdateRatio = changed > 0 ? updated / changed : (unresolved === 0 && unavailable === 0 ? 1 : 0);
  const base = {
    available: snapshot?.available !== false,
    checkedAt: snapshot?.checkedAt || null,
    targetDay: snapshot?.targetDay || snapshot?.target_day || null,
    evidenceAgeHours: evidenceAgeHours === null ? null : Math.round(evidenceAgeHours * 10) / 10,
    fresh: evidenceFresh,
    discovery: {
      completed: number(discovery.completed),
      applied: number(discovery.applied),
      total: number(discovery.total, ALL_AUTHORITY_COUNT),
      errors: number(discovery.errors),
    },
    eplan: {
      totalActive: number(eplan.total),
      grossDue: number(eplan.dueTotal),
      grossChecked: number(eplan.dueChecked),
      grossCoverage: eplan.dueCoverage === undefined || eplan.dueCoverage === null ? null : number(eplan.dueCoverage),
      sourceBlockedDue: number(eplan.sourceBlockedDue),
      accessibleDue: number(eplan.accessibleDue),
      accessibleChecked: number(eplan.accessibleChecked),
      accessibleCoverage: eplan.accessibleCoverage === undefined || eplan.accessibleCoverage === null ? null : number(eplan.accessibleCoverage),
      accessibleSourceAvailable: eplan.accessibleSourceAvailable !== false,
    },
    agile: {
      totalActive: number(agile.total),
      grossDue: number(agile.dueTotal),
      grossChecked: number(agile.dueChecked),
      grossCoverage: agile.dueCoverage === undefined || agile.dueCoverage === null ? null : number(agile.dueCoverage),
      sourceBlockedDue: number(agile.sourceBlockedDue),
      accessibleSourceAvailable: Boolean(agile.accessibleSourceAvailable),
      accessibleReason: agile.accessibleReason || (agile.accessibleSourceAvailable ? null : 'upstream_agile_api_access_blocked'),
    },
    lifecycle: {
      checked: number(lifecycle.checked),
      changed,
      updated,
      unresolved,
      unavailable,
      verifiedUpdateRatio,
    },
    popular: {
      active: number(popular.active),
      overdue: number(popular.overdue),
      urgentOverdue: number(popular.urgentOverdue),
      accessible: number(popular.accessible),
      accessibleOverdue: number(popular.accessibleOverdue),
      accessibleUrgentOverdue: number(popular.accessibleUrgentOverdue),
      unavailableSource: number(popular.unavailableSource),
      unavailableSourceOverdue: number(popular.unavailableSourceOverdue),
      unavailableSourceUrgentOverdue: number(popular.unavailableSourceUrgentOverdue),
    },
    deferrals: {
      total: number(deferralTotals.total),
      sourceBlocked: number(deferralTotals.sourceBlocked),
      explained: number(deferralTotals.explained),
      unexplained: number(deferralTotals.unexplained),
      internallyRecoverable: number(deferralTotals.internallyRecoverable),
      transientUpstreamFailure: number(deferralTotals.transientUpstreamFailure),
      upstreamSourceRestriction: number(deferralTotals.upstreamSourceRestriction),
      bySource: deferrals.bySource || [],
      byErrorCategory: deferrals.byErrorCategory || [],
      byCouncilSourceError: deferrals.byCouncilSourceError || [],
    },
    thresholds,
  };

  const make = (status, reason, findings = []) => ({
    ...base,
    status,
    reason: reason || null,
    findings,
    cause: status === 'green' ? null : (findings[0]?.message || reason || 'Planning lifecycle freshness requires attention.'),
    customerImpact: status === 'red'
      ? 'Popular or due planning pages may show stale status, decision dates or miss change updates.'
      : status === 'amber'
        ? 'Planning lifecycle freshness is partly unverified, stale or subject to known upstream source restrictions.'
        : 'Accessible planning sources meet the verification and freshness targets; upstream source restrictions remain explicitly reported.',
    ownerAction: status === 'green'
      ? (base.deferrals.upstreamSourceRestriction > 0 ? 'Monitor known upstream source restrictions; keep deferred checks visible and never count them as verified.' : 'None.')
      : status === 'red'
        ? 'Restore source verification for accessible popular/near-decision and due applications, explain or fix avoidable deferrals, and confirm the next health report recovers.'
        : 'Review the listed planning lifecycle findings and confirm evidence freshness/source recovery.',
    metric: metric('planning_lifecycle_freshness', 'Planning lifecycle source freshness and verification', {
      targetDay: base.targetDay,
      checkedAt: base.checkedAt,
      evidenceAgeHours: base.evidenceAgeHours,
      discoveryCompleted: base.discovery.completed,
      discoveryApplied: base.discovery.applied,
      eplanGrossDue: base.eplan.grossDue,
      eplanGrossChecked: base.eplan.grossChecked,
      eplanGrossCoverage: base.eplan.grossCoverage,
      eplanAccessibleDue: base.eplan.accessibleDue,
      eplanAccessibleChecked: base.eplan.accessibleChecked,
      eplanAccessibleCoverage: base.eplan.accessibleCoverage,
      eplanSourceBlockedDue: base.eplan.sourceBlockedDue,
      agileSourceBlockedDue: base.agile.sourceBlockedDue,
      agileAccessibleSourceAvailable: base.agile.accessibleSourceAvailable,
      popularActive: base.popular.active,
      popularOverdue: base.popular.overdue,
      popularAccessible: base.popular.accessible,
      popularAccessibleOverdue: base.popular.accessibleOverdue,
      popularAccessibleUrgentOverdue: base.popular.accessibleUrgentOverdue,
      popularUnavailableSourceOverdue: base.popular.unavailableSourceOverdue,
      popularUnavailableSourceUrgentOverdue: base.popular.unavailableSourceUrgentOverdue,
      lifecycleChecked: base.lifecycle.checked,
      lifecycleChanged: base.lifecycle.changed,
      lifecycleUpdated: base.lifecycle.updated,
      verifiedUpdateRatio: base.lifecycle.verifiedUpdateRatio,
      deferralsTotal: base.deferrals.total,
      deferralsUnexplained: base.deferrals.unexplained,
      deferralsInternallyRecoverable: base.deferrals.internallyRecoverable,
      deferralsTransientUpstreamFailure: base.deferrals.transientUpstreamFailure,
      deferralsUpstreamSourceRestriction: base.deferrals.upstreamSourceRestriction,
    }, status, reason),
  });

  if (!snapshot) return make('amber', 'planning_lifecycle_monitoring_evidence_unavailable', [{ severity: 'warning', code: 'planning_lifecycle_evidence_unavailable', message: 'Planning lifecycle health evidence is unavailable.' }]);
  if (snapshot.available === false) return make('amber', snapshot.reason || 'planning_lifecycle_health_unavailable', [{ severity: 'warning', code: 'planning_lifecycle_health_unavailable', message: 'Planning lifecycle health evidence is marked unavailable.' }]);
  if (!evidenceFresh) return make('amber', 'stale_planning_lifecycle_monitoring_evidence', [{ severity: 'warning', code: 'stale_planning_lifecycle_evidence', message: `Planning lifecycle evidence is ${base.evidenceAgeHours ?? 'unknown'}h old (limit ${thresholds.evidenceMaxAgeHours}h).` }]);

  const critical = [];
  const warnings = [];
  const addCritical = (code, message) => critical.push({ severity: 'critical', code, message });
  const addWarning = (code, message) => warnings.push({ severity: 'warning', code, message });

  if (base.discovery.completed < thresholds.discoveryCompleteCount || base.discovery.applied < thresholds.discoveryCompleteCount) {
    addCritical('application_discovery_incomplete', `New application discovery completed ${base.discovery.completed}/${thresholds.discoveryCompleteCount} and applied ${base.discovery.applied}/${thresholds.discoveryCompleteCount} councils.`);
  }
  if (base.eplan.accessibleDue > 0) {
    if (base.eplan.accessibleCoverage < thresholds.accessibleDueCoverageAmber) {
      addCritical('eplan_accessible_coverage_red', `ePlan accessible-source due verification coverage is ${(base.eplan.accessibleCoverage * 100).toFixed(1)}% (${base.eplan.accessibleChecked}/${base.eplan.accessibleDue}); red threshold is below ${(thresholds.accessibleDueCoverageAmber * 100).toFixed(0)}%.`);
    } else if (base.eplan.accessibleCoverage < thresholds.accessibleDueCoverageGreen) {
      addWarning('eplan_accessible_coverage_amber', `ePlan accessible-source due verification coverage is ${(base.eplan.accessibleCoverage * 100).toFixed(1)}% (${base.eplan.accessibleChecked}/${base.eplan.accessibleDue}); target is >=${(thresholds.accessibleDueCoverageGreen * 100).toFixed(0)}%.`);
    }
  }
  if (base.popular.accessibleUrgentOverdue > thresholds.accessibleNearDecisionOverdueGreen) {
    addCritical('popular_near_decision_stale_red', `${base.popular.accessibleUrgentOverdue} accessible popular near-decision application(s) exceed 48h since successful verification.`);
  }
  if (base.popular.accessibleOverdue > thresholds.accessiblePopularOverdueAmber) {
    addCritical('popular_accessible_stale_red', `${base.popular.accessibleOverdue}/${base.popular.accessible} accessible popular active applications exceed 48h since successful verification; red threshold is >${thresholds.accessiblePopularOverdueAmber}.`);
  } else if (base.popular.accessibleOverdue > thresholds.accessiblePopularOverdueGreen) {
    addWarning('popular_accessible_stale_amber', `${base.popular.accessibleOverdue}/${base.popular.accessible} accessible popular active applications exceed 48h since successful verification; target is ${thresholds.accessiblePopularOverdueGreen}.`);
  }
  if (base.lifecycle.changed > 0 && base.lifecycle.verifiedUpdateRatio < thresholds.verifiedUpdatesAmber) {
    addCritical('verified_updates_red', `Verified production application of source changes is ${(base.lifecycle.verifiedUpdateRatio * 100).toFixed(1)}% (${base.lifecycle.updated}/${base.lifecycle.changed}); red threshold is below ${(thresholds.verifiedUpdatesAmber * 100).toFixed(0)}%.`);
  } else if (base.lifecycle.changed > 0 && base.lifecycle.verifiedUpdateRatio < thresholds.verifiedUpdatesGreen) {
    addWarning('verified_updates_amber', `Verified production application of source changes is ${(base.lifecycle.verifiedUpdateRatio * 100).toFixed(1)}% (${base.lifecycle.updated}/${base.lifecycle.changed}); target is ${(thresholds.verifiedUpdatesGreen * 100).toFixed(0)}%.`);
  } else if (base.lifecycle.changed === 0 && (base.lifecycle.unresolved > 0 || base.lifecycle.unavailable > 0)) {
    addWarning('lifecycle_outcomes_unresolved', `Lifecycle outcomes include ${base.lifecycle.unresolved} unresolved and ${base.lifecycle.unavailable} unavailable check(s).`);
  }
  if (base.deferrals.unexplained > thresholds.avoidableDeferralsGreen || base.deferrals.internallyRecoverable > thresholds.avoidableDeferralsGreen) {
    addCritical('avoidable_deferrals_red', `${base.deferrals.unexplained} unexplained and ${base.deferrals.internallyRecoverable} internally recoverable deferred checks require remediation; only genuine upstream source restrictions may remain deferred.`);
  } else if (base.deferrals.transientUpstreamFailure > thresholds.transientUpstreamFailureAmber) {
    addWarning('transient_upstream_failures_amber', `${base.deferrals.transientUpstreamFailure} deferred checks are transient upstream failures awaiting bounded retry.`);
  }
  if (base.popular.unavailableSourceUrgentOverdue > 0) {
    addWarning('popular_near_decision_upstream_unavailable', `${base.popular.unavailableSourceUrgentOverdue} popular near-decision application(s) are stale because their upstream source is unavailable; reported separately and not counted as accessible.`);
  }
  if (base.popular.unavailableSourceOverdue > 0) {
    addWarning('popular_upstream_unavailable', `${base.popular.unavailableSourceOverdue}/${base.popular.unavailableSource} popular active application(s) are stale because their upstream source is unavailable; reported separately and not counted as accessible.`);
  }
  if (base.deferrals.upstreamSourceRestriction > 0) {
    addWarning('known_upstream_source_restrictions', `${base.deferrals.upstreamSourceRestriction} checks remain deferred for genuine upstream source restrictions (all explained; not counted as verified or fresh).`);
  }
  if (base.eplan.grossCoverage !== null && base.eplan.grossCoverage < thresholds.accessibleDueCoverageGreen && base.eplan.sourceBlockedDue > 0) {
    addWarning('eplan_gross_coverage_upstream_blocked', `ePlan gross due coverage is ${(base.eplan.grossCoverage * 100).toFixed(1)}% (${base.eplan.grossChecked}/${base.eplan.grossDue}); accessible-source coverage is ${(base.eplan.accessibleCoverage * 100).toFixed(1)}% with ${base.eplan.sourceBlockedDue} upstream source-blocked due checks.`);
  }
  if (base.agile.sourceBlockedDue > 0) {
    addWarning('agile_upstream_blocked', `Agile upstream API remains blocked; ${base.agile.sourceBlockedDue} due checks are source-blocked and official fallback observations remain the only valid source evidence.`);
  }

  if (critical.length) {
    return make('red', critical[0].code, [...critical, ...warnings]);
  }
  if (warnings.some((item) => item.code !== 'known_upstream_source_restrictions' && item.code !== 'agile_upstream_blocked' && item.code !== 'eplan_gross_coverage_upstream_blocked' && item.code !== 'popular_upstream_unavailable' && item.code !== 'popular_near_decision_upstream_unavailable')) {
    return make('amber', warnings.find((item) => !['known_upstream_source_restrictions', 'agile_upstream_blocked', 'eplan_gross_coverage_upstream_blocked', 'popular_upstream_unavailable', 'popular_near_decision_upstream_unavailable'].includes(item.code)).code, warnings);
  }
  return make('green', null, warnings);
}
