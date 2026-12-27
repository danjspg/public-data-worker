import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'
import { loadPolicies, repoPath } from '../agents/lib/config.mjs'
import { buildIsolatedOpenCodeEnv } from '../agents/lib/opencode-cli.mjs'

test('agent policy prohibits personal browser profiles, cookies, saved passwords and OAuth sessions', () => {
  const policies = loadPolicies()
  const handling = policies.security?.credentialHandling
  assert.ok(handling, 'missing security.credentialHandling policy')
  assert.equal(handling.version, 1)
  const prohibited = handling.prohibitedCredentialSources.join(' ')
  for (const term of ['browser profiles', 'cookie stores', 'saved-password', 'Google', 'OAuth browser sessions', 'OS credential stores']) {
    assert.ok(prohibited.includes(term), `missing prohibited credential source term: ${term}`)
  }
  assert.match(handling.missingCredentialBehaviour, /unavailable/i)
  assert.match(handling.browserAutomation, /never/i)
  assert.equal(handling.neon.credentialName, 'NEON_API_KEY')
  assert.equal(handling.neon.environment, 'neon-capacity-production')
  assert.deepEqual(handling.neon.allowedWorkflows, ['worker-capacity-audit.yml'])
  for (const forbidden of ['browser_profile', 'cookie_store', 'saved_password', 'google_session', 'credential_store']) {
    assert.ok(handling.neon.prohibitedFallbacks.some((entry) => entry.includes(forbidden)), `missing Neon fallback prohibition: ${forbidden}`)
  }
  for (const action of ['access_personal_browser_session', 'copy_browser_profile_or_cookies', 'use_personal_oauth_session', 'bypass_missing_credential']) {
    assert.ok(policies.remediation.forbiddenActions.includes(action), `missing forbidden action: ${action}`)
  }
})

test('only the allowlisted capacity workflow may reference NEON_API_KEY', async () => {
  const workflowsDir = repoPath('.github/workflows')
  const files = (await readdir(workflowsDir)).filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  const allowed = new Set(['worker-capacity-audit.yml'])
  for (const file of files) {
    const text = await readFile(`${workflowsDir}/${file}`, 'utf8')
    if (text.includes('NEON_API_KEY')) assert.ok(allowed.has(file), `unauthorised workflow references NEON_API_KEY: ${file}`)
  }
})

test('isolated model environment strips Neon and repository credentials', () => {
  const env = buildIsolatedOpenCodeEnv({
    baseEnv: {
      PATH: '/usr/bin',
      NEON_API_KEY: 'fixture-neon-key',
      NEON_DATABASE_URL: 'postgres://fixture',
      WORKER_DATABASE_URL: 'postgres://fixture',
      OPENCODE_API_KEY: 'fixture-opencode',
      OPENAI_API_KEY: 'fixture-openai',
    },
    apiKey: 'fixture-model-key',
    dataRoot: '/tmp/opencode-fixture',
  })
  assert.equal(env.NEON_API_KEY, undefined)
  assert.equal(env.NEON_DATABASE_URL, undefined)
  assert.equal(env.WORKER_DATABASE_URL, undefined)
  assert.equal(env.OPENAI_API_KEY, undefined)
  assert.equal(env.OPENCODE_API_KEY, 'fixture-model-key')
})

test('every agent instruction includes the credential-session prohibition', async () => {
  const dir = repoPath('agents/instructions')
  const files = (await readdir(dir)).filter((name) => name.endsWith('.md'))
  assert.ok(files.length >= 7)
  for (const file of files) {
    const text = await readFile(`${dir}/${file}`, 'utf8')
    assert.match(text, /Never access, copy, decrypt or reuse personal browser profiles/i, `${file} missing credential restriction`)
  }
})
