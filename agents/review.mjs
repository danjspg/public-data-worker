#!/usr/bin/env node
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadRegistry, loadPolicies, agentsPath, redactErrorMessage } from './lib/config.mjs';
import { createPgStore, createMemoryStore, connectPgClient } from './lib/store.mjs';
import { createInferenceClient } from './lib/llm.mjs';
import { reviewPullRequest } from './lib/review.mjs';
import { redactString } from './lib/redact.mjs';

function parseArgs(argv) {
  const args = { fixture: null, out: null, noComment: false };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--fixture') args.fixture = argv[++i];
    else if (argv[i] === '--out') args.out = argv[++i];
    else if (argv[i] === '--no-comment') args.noComment = true;
  }
  return args;
}

function eventFromGitHub() {
  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) throw new Error('GITHUB_EVENT_PATH is required');
  const event = JSON.parse(readFileSync(eventPath, 'utf8'));
  const pr = event.pull_request || {};
  return {
    prNumber: Number(pr.number || event.number),
    headSha: pr.head?.sha || null,
    branch: pr.head?.ref || null,
    prTitle: pr.title || '',
    prBody: pr.body || '',
    prAuthor: pr.user?.login || '',
    labels: pr.labels || [],
    repo: process.env.GITHUB_REPOSITORY || event.repository?.full_name || 'danjspg/public-data-worker',
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const registry = loadRegistry();
  const policies = loadPolicies();
  const env = process.env;
  const llmClient = createInferenceClient({ env, policies });
  let instructionsText = '';
  try {
    instructionsText = readFileSync(agentsPath('instructions/quality-security.md'), 'utf8');
  } catch { /* optional */ }

  let input;
  let files = null;
  if (args.fixture) {
    const fixture = JSON.parse(readFileSync(resolve(args.fixture), 'utf8'));
    input = {
      prNumber: fixture.prNumber || 1,
      headSha: fixture.headSha || null,
      branch: fixture.branch || '',
      prTitle: fixture.prTitle || fixture.title || '',
      prBody: fixture.prBody || fixture.body || '',
      prAuthor: fixture.prAuthor || fixture.author || '',
      labels: fixture.labels || [],
      repo: fixture.repo || 'danjspg/public-data-worker',
    };
    files = fixture.files || [];
  } else {
    input = eventFromGitHub();
  }
  let client = null;
  let store;
  if (String(env.AGENT_STORE || '').toLowerCase() === 'memory' || !env.WORKER_DATABASE_URL) {
    // Fork pull requests intentionally do not receive repository secrets.
    // Deterministic review still runs; durable persistence is skipped there.
    store = createMemoryStore();
  } else {
    client = await connectPgClient(env.WORKER_DATABASE_URL);
    store = createPgStore(client);
  }
  // Trusted manual dispatch can review an existing PR by number with secrets
  // present in the default-branch workflow (never checking out PR code).
  if (!args.fixture && env.AGENT_REVIEW_PR_NUMBER) {
    const prNum = Number(env.AGENT_REVIEW_PR_NUMBER);
    const repo = input.repo || env.GITHUB_REPOSITORY || 'danjspg/public-data-worker';
    const response = await globalThis.fetch(`https://api.github.com/repos/${repo}/pulls/${prNum}`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${env.GITHUB_TOKEN || ''}`, 'x-github-api-version': '2022-11-28', 'user-agent': 'OpenList-Quality-Review/1.0' },
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Could not fetch PR ${prNum} (HTTP ${response.status})`);
    const pr = await response.json();
    input = {
      prNumber: prNum,
      headSha: pr.head?.sha || null,
      branch: pr.head?.ref || '',
      prTitle: pr.title || '',
      prBody: pr.body || '',
      prAuthor: pr.user?.login || '',
      labels: pr.labels || [],
      repo,
    };
  }
  if (!input.prNumber || !Number.isFinite(Number(input.prNumber))) throw new Error('Pull request number is required');
  try {
    const review = await reviewPullRequest({
      store,
      policies,
      env,
      now: new Date(),
      llmClient,
      instructionsText,
      token: env.GITHUB_TOKEN || '',
      repo: input.repo,
      prNumber: input.prNumber,
      headSha: { sha: input.headSha || `${input.prNumber}-fixture` },
      branch: input.branch,
      prTitle: input.prTitle,
      prBody: input.prBody,
      prAuthor: input.prAuthor,
      labels: input.labels,
      files,
      postComment: !args.noComment && !args.fixture,
      fetchImpl: globalThis.fetch,
    });
    const summary = {
      ok: review.decision !== 'blocked',
      prNumber: review.prNumber,
      headSha: review.headSha,
      reviewerAgent: review.reviewerAgent,
      implementerAgent: review.implementerAgent,
      independent: review.independent,
      decision: review.decision,
      requiresOwnerApproval: review.requiresOwnerApproval,
      findings: review.findings.length,
      modelStatus: review.model.status,
      commentPosted: review.commentPosted || false,
    };
    if (args.out) {
      mkdirSync(dirname(args.out), { recursive: true });
      writeFileSync(args.out, JSON.stringify(review, null, 2) + '\n');
    }
    if (process.env.GITHUB_STEP_SUMMARY) {
      const { appendFileSync } = await import('node:fs');
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${review.publicSafeComment || ''}\n`);
    }
    if (process.env.GITHUB_OUTPUT) {
      const { appendFileSync } = await import('node:fs');
      appendFileSync(process.env.GITHUB_OUTPUT, `decision=${review.decision}\nrequires_owner_approval=${review.requiresOwnerApproval}\n`);
    }
    console.log(JSON.stringify(summary));
    if (review.decision === 'blocked') process.exitCode = 1;
  } finally {
    if (client) await client.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(redactString(error instanceof Error ? error.message : String(error)).slice(0, 500));
  process.exit(1);
});
