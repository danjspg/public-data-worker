import { EPLAN_AUTHORITIES } from './planning-source-registry.mjs';

// Mirrors OpenList's decision and ePlan URL safeguards for values staged by
// this worker, so downstream production applies never receive contradictory
// final-grant dates or wrong-authority ePlan links.

function normaliseDecisionText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[_\-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isRefusalDecisionText(value) {
  const text = normaliseDecisionText(value);
  if (!text) return false;
  if (!/\brefus(?:e|ed|al)?\b/.test(text)) return false;
  return !(/\bgrant(?:ed)?\b/.test(text) || /\bapprov(?:e|ed|al)?\b/.test(text) || /\bsplit decision\b/.test(text));
}

export function isInvalidDecisionText(value) {
  const text = normaliseDecisionText(value);
  if (!text) return false;
  if (/^application declared inva\b/.test(text)) return true;
  return /\b(?:invalid|invalidate|invalidated|incomplete|incompleted)\b/.test(text);
}

export function isWithdrawalDecisionText(value) {
  const text = normaliseDecisionText(value);
  if (!text) return false;
  return /\bwithdraw(?:n|al)?\b/.test(text) || /^pending or withdrawn$/.test(text);
}

export function isNonGrantDecisionText(value) {
  return isRefusalDecisionText(value) || isInvalidDecisionText(value) || isWithdrawalDecisionText(value);
}

export function appealDecisionGrants(value) {
  const text = normaliseDecisionText(value);
  if (!text) return false;
  if (/\b(?:refus|dismiss|reject|uphold)\w*/.test(text)) return false;
  return /\b(?:grant(?:ed)?|approv(?:e|ed|al)?|allow(?:ed)?|permission)\b/.test(text);
}

export function sanitizeFinalGrantDate({
  decision_text: decisionText = null,
  final_grant_date: finalGrantDate = null,
  appeal_decision_text: appealDecisionText = null,
} = {}) {
  if (!finalGrantDate) return finalGrantDate ?? null;
  if (isNonGrantDecisionText(decisionText) && !appealDecisionGrants(appealDecisionText)) {
    return null;
  }
  return finalGrantDate;
}

export function sanitizePlanningLifecycleFields(record) {
  if (!record || typeof record !== 'object') return record;
  const next = { ...record };
  if ('final_grant_date' in next || 'decision_text' in next || 'appeal_decision_text' in next) {
    next.final_grant_date = sanitizeFinalGrantDate({
      decision_text: next.decision_text,
      final_grant_date: next.final_grant_date,
      appeal_decision_text: next.appeal_decision_text,
    });
  }
  return next;
}

export function canonicalEplanApplicationUrl(authorityCode, reference) {
  const config = EPLAN_AUTHORITIES[String(authorityCode || '').trim().toUpperCase()];
  const value = String(reference ?? '').trim().replace(/\s+/g, '');
  if (!config?.path || !value) return null;
  return `https://www.eplanning.ie/${config.path}/AppFileRefDetails/${encodeURIComponent(value)}/0`;
}
