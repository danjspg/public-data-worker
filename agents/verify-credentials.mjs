#!/usr/bin/env node
import { loadPolicies } from './lib/config.mjs';
import { verifyInferenceCredential, credentialStatus } from './lib/llm.mjs';

const args = process.argv.slice(2);
const live = args.includes('--live');
const policies = loadPolicies();
const status = credentialStatus(process.env, policies);
const result = live
  ? await verifyInferenceCredential({ env: process.env, policies, live: true })
  : { ...status, verified: false, allowance: await (async () => {
      const { checkInferenceAllowance } = await import('./lib/llm.mjs');
      return checkInferenceAllowance({ env: process.env, policies });
    })() };
console.log(JSON.stringify({
  ...result,
  unattendedExecutionReady: Boolean(result.available && (live ? result.verified : false)),
  checkedAt: new Date().toISOString(),
  note: result.available
    ? (live
      ? 'Unattended execution verified with a bounded request. Remaining provider allowance is reported where available.'
      : 'Credential is present. Run with --live to verify a bounded unattended OpenCode CLI/API completion and measure allowance.')
    : `Credential unavailable (${status.reason}). The framework remains model-independent; configure OPENCODE_API_KEY (OpenCode Go personal/service API key or verified subscription API credential) for unattended OpenCode CLI execution, or explicitly configure another supported provider.`,
}, null, 2));
if (!result.available) process.exitCode = 2;
else if (live && !result.verified) process.exitCode = 1;
