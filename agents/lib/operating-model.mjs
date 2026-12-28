import crypto from 'node:crypto';
import { londonDateKey, monthKey } from './config.mjs';

const DEFAULT_ALLOCATION = {
  ownerDirectedInteractive: 50,
  autonomousEngineeringAndRemediation: 25,
  scheduledAnalysis: 15,
  emergencyReserve: 10,
};

const DEFAULT_GATES = {
  'performance-cost': {
    daily_review: {
      cadence: 'fortnightly',
      fortnightAnchorDate: '2026-12-28',
      anomalyTriggers: true,
      stateChangeTriggers: false,
    },
  },
  'quality-security': {
    daily_review: { mode: 'anomaly_only', anomalyTriggers: true, stateChangeTriggers: false },
    weekly_review: { cadence: 'weekly', anomalyTriggers: true, stateChangeTriggers: false },
  },
  'product-growth': {
    weekly_product_strategy: { cadence: 'weekly', anomalyTriggers: true, stateChangeTriggers: false },
  },
};

function canonicalize(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalize(item));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] !== undefined) out[key] = canonicalize(value[key]);
  }
  return out;
}

export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

export function fingerprintValue(value, length = 16) {
  return crypto.createHash('sha256').update(canonicalJson(value)).digest('hex').slice(0, Math.max(8, Number(length) || 16));
}

export function isoWeekKey(dayKey) {
  const date = new Date(`${dayKey}T00:00:00Z`);
  if (!Number.isFinite(date.getTime())) return String(dayKey);
  const day = date.getUTCDay() || 7;
  date.setUTCDate(date.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((date.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export function periodKeyFor(cadence, now = new Date(), timezone = 'Europe/London', { anchorDate = '2026-12-28' } = {}) {
  const dayKey = londonDateKey(now, timezone);
  if (cadence === 'daily') return dayKey;
  if (cadence === 'weekly') return isoWeekKey(dayKey);
  if (cadence === 'fortnightly') {
    const diffDays = Math.floor((Date.parse(`${dayKey}T00:00:00Z`) - Date.parse(`${anchorDate}T00:00:00Z`)) / 86400000);
    return `fortnight:${Math.floor(diffDays / 14)}`;
  }
  if (cadence === 'monthly') return monthKey(dayKey);
  return dayKey;
}

export function scheduledGateConfig(policies, agentId, purpose) {
  const configured = policies?.operatingModel?.scheduledModelGates?.[agentId];
  if (configured && typeof configured === 'object') {
    if (configured[purpose]) return configured[purpose];
    if (!Object.keys(configured).some((key) => configured[key] && typeof configured[key] === 'object' && ('cadence' in configured[key] || 'mode' in configured[key]))) {
      return configured;
    }
  }
  return DEFAULT_GATES?.[agentId]?.[purpose] || null;
}

export async function evaluateScheduledModelGate({
  store,
  policies,
  agentId,
  purpose,
  now = new Date(),
  stateFingerprint,
  anomaly = false,
  materialChange = false,
} = {}) {
  const timezone = policies?.timezone || 'Europe/London';
  const config = scheduledGateConfig(policies, agentId, purpose);
  if (!config) return { eligible: true, reason: 'no_gate_configured', gateKey: null, periodKey: null, previous: null, config: null };
  if (config.enabled === false) return { eligible: false, reason: 'scheduled_model_disabled', gateKey: null, periodKey: null, previous: null, config };
  const gateKey = `${agentId}:${purpose}`;
  const previous = (await store.get('agent_model_gate', gateKey))?.result || null;
  const periodKey = config.cadence
    ? periodKeyFor(config.cadence, now, timezone, { anchorDate: config.fortnightAnchorDate || '2026-12-28' })
    : null;
  const base = { gateKey, periodKey, previous, config };
  if (previous?.lastFingerprint && stateFingerprint && previous.lastFingerprint === stateFingerprint) {
    return { ...base, eligible: false, reason: 'unchanged_state_reused_previous_findings', duplicatePrevented: true };
  }
  if (anomaly && config.anomalyTriggers !== false) {
    return { ...base, eligible: true, reason: 'anomaly_triggered' };
  }
  if (materialChange && config.stateChangeTriggers === true) {
    return { ...base, eligible: true, reason: 'material_change_triggered' };
  }
  if (config.mode === 'anomaly_only' || !config.cadence) {
    return { ...base, eligible: false, reason: 'deterministic_check_no_actionable_change', duplicatePrevented: false };
  }
  if (!previous) return { ...base, eligible: true, reason: 'first_scheduled_review' };
  if (periodKey && previous.lastPeriodKey === periodKey) {
    return { ...base, eligible: false, reason: 'cadence_not_due', duplicatePrevented: false };
  }
  return { ...base, eligible: true, reason: 'scheduled_cadence_due_with_changed_state' };
}

export async function recordModelGateInvocation({
  store,
  gate,
  agentId,
  purpose,
  now = new Date(),
  stateFingerprint = null,
  modelStatus = 'ok',
  reportKey = null,
  summary = null,
} = {}) {
  if (!gate?.gateKey) return null;
  const previous = gate.previous || null;
  const result = {
    ...(previous || {}),
    gateKey: gate.gateKey,
    agentId,
    purpose,
    lastFingerprint: stateFingerprint || previous?.lastFingerprint || null,
    lastPeriodKey: gate.periodKey || previous?.lastPeriodKey || null,
    lastInvokedAt: now.toISOString(),
    lastCheckedAt: now.toISOString(),
    lastOutcome: modelStatus,
    lastReason: gate.reason || null,
    lastReportKey: reportKey || previous?.lastReportKey || null,
    lastSummary: summary ? String(summary).slice(0, 600) : (previous?.lastSummary || null),
    invocationCount: Number(previous?.invocationCount || 0) + 1,
  };
  await store.put('agent_model_gate', gate.gateKey, {
    input: { gateKey: gate.gateKey, agentId, purpose },
    result,
    status: 'completed',
    completedAt: now.toISOString(),
  });
  return result;
}

export async function recordModelGateSkip({
  store,
  gate,
  agentId,
  purpose,
  now = new Date(),
  reason = null,
} = {}) {
  if (!gate?.gateKey) return null;
  const previous = gate.previous || null;
  const result = {
    ...(previous || { gateKey: gate.gateKey, agentId, purpose }),
    lastCheckedAt: now.toISOString(),
    lastSkipReason: reason || gate.reason || null,
    skipCount: Number(previous?.skipCount || 0) + 1,
  };
  await store.put('agent_model_gate', gate.gateKey, {
    input: { gateKey: gate.gateKey, agentId, purpose },
    result,
    status: 'completed',
    completedAt: now.toISOString(),
  });
  return result;
}

export async function loadLatestAgentReport({ store, prefix, predicate = null } = {}) {
  const rows = await store.list('agent_report', { prefix, limit: 30 });
  for (const row of rows) {
    const result = row.result || null;
    if (result && (!predicate || predicate(result))) return result;
  }
  return null;
}

export function classifyUsageCategory(row = {}) {
  const result = row.result || {};
  const input = row.input || {};
  const agentId = result.agentId || input.agentId || '';
  const purpose = String(result.purpose || input.purpose || '');
  const taskId = result.taskId || input.taskId || null;
  if (purpose.startsWith('engineering_') || taskId) return 'autonomousEngineeringAndRemediation';
  if (agentId === 'incident-response') return 'autonomousEngineeringAndRemediation';
  if (['performance-cost', 'quality-security', 'product-growth'].includes(agentId)) return 'scheduledAnalysis';
  return 'otherAutonomous';
}

export function classifyCallCategory({ agentId = '', purpose = '', taskId = null } = {}) {
  return classifyUsageCategory({ input: { agentId, purpose, taskId } });
}

export function budgetGovernancePolicy(policies) {
  const cfg = policies?.budgetGovernance || {};
  const allocation = { ...DEFAULT_ALLOCATION, ...(cfg.weeklyAllowanceAllocationPercent || {}) };
  const monthlyTokenLimit = Number(policies?.llm?.monthlyTokenLimit || 2500000);
  const weeksPerMonth = Number(cfg.weeksPerMonth || 4.33);
  const weeklyBaseTokens = Number(cfg.weeklyBaseTokens || Math.round(monthlyTokenLimit / Math.max(1, weeksPerMonth)));
  const proxyBudgets = cfg.weeklyTokenProxyBudgets || {};
  const proxy = {
    basis: cfg.proxyBasis || 'Derived from the local monthlyTokenLimit / weeksPerMonth. This is a conservative governance proxy for autonomous ledger spend, not the provider subscription quota; the provider only reports percentage meters.',
    weeklyBaseTokens,
    ownerDirectedInteractiveTokens: Math.max(0, Number(proxyBudgets.ownerDirectedInteractive ?? Math.round(weeklyBaseTokens * (Number(allocation.ownerDirectedInteractive) || 0) / 100))),
    autonomousEngineeringAndRemediationTokens: Math.max(0, Number(proxyBudgets.autonomousEngineeringAndRemediation ?? Math.round(weeklyBaseTokens * (Number(allocation.autonomousEngineeringAndRemediation) || 0) / 100))),
    scheduledAnalysisTokens: Math.max(0, Number(proxyBudgets.scheduledAnalysis ?? Math.round(weeklyBaseTokens * (Number(allocation.scheduledAnalysis) || 0) / 100))),
    emergencyReserveTokens: Math.max(0, Number(proxyBudgets.emergencyReserve ?? Math.round(weeklyBaseTokens * (Number(allocation.emergencyReserve) || 0) / 100))),
  };
  return {
    allocation,
    proxy,
    enforceScheduledAnalysis: cfg.enforceScheduledAnalysis !== false,
    enforceAutonomousEngineering: cfg.enforceAutonomousEngineering === true,
    weeksPerMonth,
    limitations: cfg.limitations || [
      'Interactive/owner-directed usage is not visible to CI runners; only the shared provider percentage meter is observable.',
      'API token budgets (local daily/monthly ledgers) are separate from interactive subscription allowances and are never presented as the same quota.',
      'Category token totals are measured from the autonomous agent ledger; the weekly proxy budget is derived from the local monthly cap and is configurable.',
    ],
  };
}

export function summarizeWeeklyUsage({ usageRows = [], policies = null, now = new Date() } = {}) {
  const estimatePerUnmeasuredCall = Math.max(0, Number(policies?.llm?.estimatedTokensPerCall || 3500));
  const cutoff = now.getTime() - 7 * 86400000;
  const categories = {
    scheduledAnalysis: { calls: 0, measuredTokens: 0, estimatedTokens: 0, tokens: 0, providerReportedTokens: 0 },
    autonomousEngineeringAndRemediation: { calls: 0, measuredTokens: 0, estimatedTokens: 0, tokens: 0, providerReportedTokens: 0 },
    otherAutonomous: { calls: 0, measuredTokens: 0, estimatedTokens: 0, tokens: 0, providerReportedTokens: 0 },
  };
  let totalCalls = 0;
  let totalTokens = 0;
  let totalMeasuredTokens = 0;
  let totalEstimatedTokens = 0;
  let unmeasuredCalls = 0;
  for (const row of usageRows) {
    const createdMs = Date.parse(row.createdAt || row.result?.completedAt || row.updatedAt || '');
    if (!Number.isFinite(createdMs) || createdMs < cutoff || createdMs > now.getTime() + 60000) continue;
    const category = classifyUsageCategory(row);
    const entry = categories[category] || categories.otherAutonomous;
    const rowTokens = Number(row.result?.usage?.totalTokens || 0);
    const measured = rowTokens > 0;
    const estimated = measured ? 0 : estimatePerUnmeasuredCall;
    entry.calls += 1;
    entry.measuredTokens += measured ? rowTokens : 0;
    entry.estimatedTokens += estimated;
    entry.tokens += rowTokens + estimated;
    entry.providerReportedTokens += rowTokens;
    totalCalls += 1;
    totalTokens += rowTokens + estimated;
    totalMeasuredTokens += measured ? rowTokens : 0;
    totalEstimatedTokens += estimated;
    if (!measured) unmeasuredCalls += 1;
  }
  return {
    windowDays: 7,
    totalCalls,
    totalTokens,
    totalMeasuredTokens,
    totalEstimatedTokens,
    unmeasuredCalls,
    byCategory: categories,
  };
}

export async function checkWeeklyProxyBudget({
  store,
  policies,
  agentId = '',
  purpose = '',
  severity = 'P2',
  estimateTokens = 0,
  now = new Date(),
  taskId = null,
} = {}) {
  const governance = budgetGovernancePolicy(policies);
  const category = classifyCallCategory({ agentId, purpose, taskId });
  if (category !== 'scheduledAnalysis' || !governance.enforceScheduledAnalysis) {
    return {
      allowed: true,
      category,
      reason: category === 'scheduledAnalysis' ? 'scheduled_analysis_proxy_not_enforced' : 'proxy_not_enforced_for_category',
      budgetTokens: governance.proxy.scheduledAnalysisTokens,
      usedTokens: null,
      remainingTokens: null,
    };
  }
  const rows = await store.list('agent_usage', { limit: 2000 });
  const summary = summarizeWeeklyUsage({ usageRows: rows, policies, now });
  const usedTokens = Number(summary.byCategory.scheduledAnalysis?.tokens || 0);
  const budgetTokens = governance.proxy.scheduledAnalysisTokens;
  const remainingTokens = Math.max(0, budgetTokens - usedTokens);
  const estimate = Math.max(0, Number(estimateTokens) || 0);
  if (usedTokens + estimate > budgetTokens) {
    return {
      allowed: false,
      category,
      reason: 'weekly_scheduled_analysis_proxy_budget_exhausted',
      budgetTokens,
      usedTokens,
      remainingTokens,
      estimatedTokens: estimate,
    };
  }
  return { allowed: true, category, reason: 'within_weekly_scheduled_analysis_proxy_budget', budgetTokens, usedTokens, remainingTokens, estimatedTokens: estimate };
}

export function selectModelForCall({ llmClient = null, policies = null, agentId = '', purpose = '', severity = 'P2' } = {}) {
  const tiering = policies?.operatingModel?.modelTiering || {};
  const escalation = tiering.escalation || {};
  const economy = {
    model: null,
    tier: 'economy',
    reason: 'economy_default_model',
  };
  if (escalation.enabled !== true) return economy;
  const agents = Array.isArray(escalation.agents) ? escalation.agents : [];
  const purposes = Array.isArray(escalation.purposes) ? escalation.purposes : [];
  const severities = Array.isArray(escalation.severities) ? escalation.severities : [];
  if (agents.length && !agents.includes(agentId)) return economy;
  if (purposes.length && !purposes.includes(purpose)) return economy;
  if (severities.length && !severities.includes(severity)) return economy;
  const model = escalation.model || policies?.llm?.opencode?.reasoningModel || policies?.llm?.reasoningModel || llmClient?.config?.reasoningModel || null;
  if (!model) return { ...economy, reason: 'escalation_model_not_configured' };
  return { model, tier: 'escalated', reason: 'policy_justified_escalation' };
}

export async function applyModelEscalationLimit({ store, modelChoice, policies, now = new Date() } = {}) {
  if (modelChoice?.tier !== 'escalated') return modelChoice;
  const escalation = policies?.operatingModel?.modelTiering?.escalation || {};
  const maxPerDay = Number(escalation.maxEscalationsPerDay || 0);
  if (!Number.isFinite(maxPerDay) || maxPerDay <= 0) return modelChoice;
  const dayKey = londonDateKey(now, policies?.timezone || 'Europe/London');
  const rows = await store.list('agent_usage', { limit: 1000 });
  const count = rows.filter((row) => {
    if (row.result?.modelTier !== 'escalated') return false;
    const createdAt = Date.parse(row.createdAt || row.result?.completedAt || '');
    return Number.isFinite(createdAt) && londonDateKey(new Date(createdAt), policies?.timezone || 'Europe/London') === dayKey;
  }).length;
  if (count >= maxPerDay) {
    return { model: null, tier: 'economy', reason: 'escalation_daily_limit_reached', requestedTier: 'escalated' };
  }
  return modelChoice;
}

export function buildBudgetGovernanceSummary({
  usageRows = [],
  allowance = null,
  budget = null,
  policies = null,
  now = new Date(),
} = {}) {
  const governance = budgetGovernancePolicy(policies);
  const summary = summarizeWeeklyUsage({ usageRows, policies, now });
  const scheduled = summary.byCategory.scheduledAnalysis;
  const engineering = summary.byCategory.autonomousEngineeringAndRemediation;
  const scheduledPct = governance.proxy.scheduledAnalysisTokens > 0
    ? Math.round((scheduled.tokens / governance.proxy.scheduledAnalysisTokens) * 1000) / 10
    : null;
  const engineeringPct = governance.proxy.autonomousEngineeringAndRemediationTokens > 0
    ? Math.round((engineering.tokens / governance.proxy.autonomousEngineeringAndRemediationTokens) * 1000) / 10
    : null;
  const providerWeekly = allowance?.available && allowance.meters?.weekly
    ? {
        available: true,
        usedPercent: allowance.meters.weekly.percent,
        remainingPercent: allowance.meters.weekly.remainingPercent,
        resetsAt: allowance.meters.weekly.resetsAt,
        sharedAcrossInteractiveAndAutonomous: true,
        interactiveSplitAvailable: false,
      }
    : {
        available: false,
        reason: allowance?.available ? 'weekly_meter_unavailable' : allowance?.reason || 'allowance_not_collected',
        sharedAcrossInteractiveAndAutonomous: true,
        interactiveSplitAvailable: false,
      };
  return {
    allocationPercent: governance.allocation,
    window: 'last 7 days',
    providerWeekly,
    measuredProxy: {
      scheduledAnalysis: {
        calls: scheduled.calls,
        measuredTokens: scheduled.measuredTokens,
        estimatedTokens: scheduled.estimatedTokens,
        totalTokens: scheduled.tokens,
        pctOfProxyBudget: scheduledPct,
      },
      autonomousEngineeringAndRemediation: {
        calls: engineering.calls,
        measuredTokens: engineering.measuredTokens,
        estimatedTokens: engineering.estimatedTokens,
        totalTokens: engineering.tokens,
        pctOfProxyBudget: engineeringPct,
      },
      otherAutonomous: summary.byCategory.otherAutonomous,
      totalAutonomousCalls: summary.totalCalls,
      totalAutonomousTokens: summary.totalTokens,
      unmeasuredCalls: summary.unmeasuredCalls,
    },
    proxyBudgets: {
      basis: governance.proxy.basis,
      weeklyBaseTokens: governance.proxy.weeklyBaseTokens,
      ownerDirectedInteractiveTokens: governance.proxy.ownerDirectedInteractiveTokens,
      autonomousEngineeringAndRemediationTokens: governance.proxy.autonomousEngineeringAndRemediationTokens,
      scheduledAnalysisTokens: governance.proxy.scheduledAnalysisTokens,
      emergencyReserveTokens: governance.proxy.emergencyReserveTokens,
      enforceScheduledAnalysis: governance.enforceScheduledAnalysis,
      enforceAutonomousEngineering: governance.enforceAutonomousEngineering,
    },
    remainingHeadroom: {
      scheduledAnalysisTokens: Math.max(0, governance.proxy.scheduledAnalysisTokens - scheduled.tokens),
      autonomousEngineeringAndRemediationTokens: Math.max(0, governance.proxy.autonomousEngineeringAndRemediationTokens - engineering.tokens),
      emergencyReserveTokens: governance.proxy.emergencyReserveTokens,
      providerWeeklyRemainingPercent: providerWeekly.available ? providerWeekly.remainingPercent : null,
      localBudgetMonthRemainingTokens: budget ? Math.max(0, Number(budget.monthlyTokenLimit || 0) - Number(budget.month?.used_tokens || 0)) : null,
    },
    limitations: governance.limitations,
  };
}
