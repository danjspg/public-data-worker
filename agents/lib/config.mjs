import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const AGENTS_ROOT = new URL('../', import.meta.url);
const REPO_ROOT = new URL('../../', import.meta.url);

export function agentsPath(relativePath) {
  return fileURLToPath(new URL(relativePath, AGENTS_ROOT));
}

export function repoPath(relativePath) {
  return fileURLToPath(new URL(relativePath, REPO_ROOT));
}

export function loadJson(relativePath) {
  return JSON.parse(readFileSync(agentsPath(relativePath), 'utf8'));
}

export function loadRegistry() {
  return loadJson('registry.json');
}

export function loadPolicies() {
  return loadJson('policies.json');
}

export function loadScorecardMetrics() {
  return loadJson('scorecard-metrics.json');
}

export function findAgent(registry, agentId) {
  if (agentId === registry.coordinator.id) return { kind: 'coordinator', ...registry.coordinator };
  const support = (registry.supportAgents || []).find((candidate) => candidate.id === agentId);
  if (support) return { kind: 'support', ...support };
  const agent = registry.agents.find((candidate) => candidate.id === agentId);
  return agent || null;
}

export function londonDateKey(date = new Date(), timeZone = 'Europe/London') {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

export function utcDayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

export function monthKey(dayKey) {
  return String(dayKey).slice(0, 7);
}

export function hoursSince(value, now = new Date()) {
  if (!value) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return (now.getTime() - parsed) / 3600000;
}

export function minutesSince(value, now = new Date()) {
  const hours = hoursSince(value, now);
  return hours === null ? null : hours * 60;
}

export function iso(value = new Date()) {
  return new Date(value).toISOString();
}

export function envFlag(value) {
  return /^(1|true|yes|on)$/i.test(String(value || '').trim());
}

export function redactErrorMessage(error, redactString) {
  const message = error instanceof Error ? error.message : String(error ?? 'unknown error');
  return redactString(message).slice(0, 500);
}
