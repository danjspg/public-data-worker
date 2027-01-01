import { assertPublicSafe, redactString } from './redact.mjs';
import { renderScorecardPublication } from './metrics.mjs';

async function githubRequest({ token, repo, path, method = 'GET', body, fetchImpl = globalThis.fetch }) {
  const response = await fetchImpl(`https://api.github.com/repos/${repo}${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      'user-agent': 'OpenList-Agent-Publisher/1.0',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(15000),
  });
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!response.ok) throw new Error(`GitHub API ${method} ${path} failed (${response.status}): ${redactString(text).slice(0, 300)}`);
  return data;
}

export async function findOpenIssueByTitle({ token, repo, title, fetchImpl = globalThis.fetch }) {
  for (let page = 1; page <= 3; page += 1) {
    const issues = await githubRequest({ token, repo, path: `/issues?state=open&per_page=100&page=${page}`, fetchImpl });
    if (!Array.isArray(issues)) return null;
    const found = issues.find((issue) => !issue.pull_request && issue.title === title);
    if (found) return found;
    if (issues.length < 100) break;
  }
  return null;
}

export async function upsertRollingIssue({ token, repo, title, body, fetchImpl = globalThis.fetch, labels = [], maxLength = 64000, allowTruncation = true }) {
  if (!token) return { published: false, reason: 'github_token_missing' };
  const rawBody = String(body || '');
  if (rawBody.length > maxLength && !allowTruncation) {
    throw new Error(`issue_body_too_large:${rawBody.length}:limit=${maxLength}`);
  }
  const safeBody = assertPublicSafe(rawBody.length > maxLength ? rawBody.slice(0, maxLength) : rawBody);
  const safeTitle = assertPublicSafe(redactString(title).slice(0, 200));
  const existing = await findOpenIssueByTitle({ token, repo, title: safeTitle, fetchImpl });
  if (existing) {
    const updated = await githubRequest({ token, repo, path: `/issues/${existing.number}`, method: 'PATCH', body: { body: safeBody }, fetchImpl });
    return { published: true, action: 'updated', issueNumber: updated.number, url: updated.html_url };
  }
  const created = await githubRequest({ token, repo, path: '/issues', method: 'POST', body: { title: safeTitle, body: safeBody, labels }, fetchImpl });
  return { published: true, action: 'created', issueNumber: created.number, url: created.html_url };
}

export async function publishScorecardIssue({ token, repo = 'danjspg/public-data-worker', scorecard, policies, fetchImpl = globalThis.fetch } = {}) {
  const title = policies?.publication?.metricsIssueTitle || '[Automated] OpenList agent effectiveness metrics';
  const { markdown, publication } = renderScorecardPublication(scorecard);
  const result = await upsertRollingIssue({ token, repo, title, body: markdown, fetchImpl, allowTruncation: false });
  return {
    ...result,
    publication: {
      renderedChars: publication.renderedChars,
      bodyLimitChars: publication.bodyLimitChars,
      targetMaxChars: publication.targetMaxChars,
      compactionApplied: publication.compaction.applied,
      compactionLevel: publication.compaction.level,
      compactionActions: publication.compaction.actionCount,
    },
  };
}

export async function publishOwnerAlerts({ token, repo = 'danjspg/public-data-worker', alerts = [], policies, fetchImpl = globalThis.fetch } = {}) {
  const title = policies?.escalation?.ownerNotificationIssueTitle || '[Owner attention] OpenList autonomous operations';
  if (!alerts.length) {
    if (!token) return [{ published: false, incidentIds: [] }];
    try {
      const existing = await findOpenIssueByTitle({ token, repo, title, fetchImpl });
      if (existing) {
        await githubRequest({ token, repo, path: `/issues/${existing.number}/comments`, method: 'POST', body: { body: 'No open owner-attention alerts remain. Consolidated alert condition cleared. Routine outcomes are reported in the Morning Scorecard metrics issue.' }, fetchImpl });
        await githubRequest({ token, repo, path: `/issues/${existing.number}`, method: 'PATCH', body: { state: 'closed' }, fetchImpl });
      }
    } catch { /* best effort */ }
    return [{ published: false, incidentIds: [] }];
  }
  const lines = [
    '# Owner attention required',
    '',
    'Consolidated operational escalation. Confidential details are stored privately in the Worker Postgres agent register and are not posted publicly.',
    '',
    ...alerts.map((alert) => [
      `## ${alert.severity} — ${alert.incidentId}`,
      `- Owner agent: ${alert.ownerAgent}`,
      `- Category: ${alert.category}`,
      `- Reason: ${alert.reason}`,
      `- Detected: ${alert.detectedAt}`,
      `- Summary: ${String(alert.summary || alert.title || '').slice(0, 300)}`,
      '',
    ].join('\n')),
    'Routine successful autonomous resolutions are reported in the Morning Scorecard, not here.',
    '',
  ].join('\n');
  const result = await upsertRollingIssue({ token, repo, title, body: lines, fetchImpl });
  return [{ ...result, incidentIds: alerts.map((alert) => alert.incidentId) }];
}

export async function publishProductReportIssue({ token, repo = 'danjspg/public-data-worker', report, markdown, fetchImpl = globalThis.fetch } = {}) {
  const title = '[Automated] OpenList weekly product opportunity report';
  const body = [
    markdown,
    '',
    '```json',
    JSON.stringify(assertPublicSafe(report), null, 2),
    '```',
    '',
  ].join('\n');
  return upsertRollingIssue({ token, repo, title, body, fetchImpl });
}

export async function publishAgentFailureIssue({ token, repo = 'danjspg/public-data-worker', agentId, error, fetchImpl = globalThis.fetch } = {}) {
  const title = '[Automated] OpenList agent runtime watchdog alert';
  const body = assertPublicSafe([
    '# Agent runtime watchdog alert',
    '',
    `The independent watchdog could not complete or observed a runtime failure for **${agentId}**.`,
    '',
    `Redacted error: ${redactString(error || 'unknown').slice(0, 300)}`,
    '',
    'Existing production monitoring and processing workflows are separate and were not disabled by this failure.',
    'Confidential diagnostics remain in private Worker Postgres where available.',
    '',
  ].join('\n'));
  return upsertRollingIssue({ token, repo, title, body, fetchImpl });
}
