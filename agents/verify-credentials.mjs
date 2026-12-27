#!/usr/bin/env node
import { loadPolicies } from './lib/config.mjs';
import { verifyDeepSeekCredential, credentialStatus } from './lib/llm.mjs';

const args = process.argv.slice(2);
const live = args.includes('--live');
const policies = loadPolicies();
const status = credentialStatus(process.env, policies);
const result = live
  ? await verifyDeepSeekCredential({ env: process.env, policies, live: true })
  : { ...status, verified: false, note: 'presence check only; pass --live for a bounded API call' };
console.log(JSON.stringify({
  ...result,
  unattendedExecutionReady: Boolean(result.available && (live ? result.verified : false)),
  checkedAt: new Date().toISOString(),
  note: result.available
    ? 'DeepSeek API credential is present. Run with --live to verify a bounded completion.'
    : 'No DEEPSEEK_API_KEY is configured in this environment. Interactive OpenCode/DeepSeek subscription access is not an unattended API credential. Add a narrowly scoped DeepSeek API key as a repository secret before enabling model reasoning.',
}, null, 2));
if (!result.available) process.exitCode = 2;
else if (live && !result.verified) process.exitCode = 1;
