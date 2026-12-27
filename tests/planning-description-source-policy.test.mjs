import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  AGILE_DESCRIPTION_AUTHORITIES,
  AGILE_SOURCE_BLOCKED_ERROR,
  AGILE_SPECIAL_AUTHORITIES,
  agileAccessBlocked,
  descriptionClaimableSql,
  isSourceBlockedMessage,
} from '../src/planning-description-source-policy.mjs';

const source = (path) => readFile(new URL(`../${path}`, import.meta.url), 'utf8');

test('source-blocked classification is recoverable and distinct from unresolved failures', () => {
  assert.equal(isSourceBlockedMessage(AGILE_SOURCE_BLOCKED_ERROR), true);
  assert.equal(isSourceBlockedMessage('source_blocked:national_arcgis_http_403'), true);
  assert.equal(isSourceBlockedMessage('HTTP 403'), false);
  assert.equal(isSourceBlockedMessage('unresolved:reference_not_found'), false);
  assert.match(AGILE_SOURCE_BLOCKED_ERROR, /^source_blocked:agile_http_403$/);
  assert.equal(agileAccessBlocked({ AGILE_ACCESS_BLOCKED: 'true' }), true);
  assert.equal(agileAccessBlocked({ AGILE_ACCESS_BLOCKED: 'false' }), false);
  assert.match(descriptionClaimableSql(), /source_blocked:/);
});

test('description workers respect source blocking, park recoverable rows and do not fail on blocked source', async () => {
  const policy = await source('src/planning-description-source-policy.mjs');
  assert.match(policy, /not like 'source_blocked:%'/);
  for (const path of ['src/planning-descriptions.mjs', 'src/planning-description-agile-special.mjs']) {
    const text = await source(path);
    assert.match(text, /AGILE_ACCESS_BLOCKED/);
    assert.match(text, /descriptionClaimableSql/);
    assert.match(text, /isSourceBlockedMessage/);
    assert.match(text, /sourceBlocked/);
    assert.match(text, /sourceBlocked \+=/);
  }
});

test('description workflow explicitly disables blocked Agile calls and keeps specialist classification', async () => {
  const workflow = await source('.github/workflows/planning-descriptions.yml');
  assert.match(workflow, /AGILE_ACCESS_BLOCKED: "true"/);
  assert.match(workflow, /Process remaining queued description repairs/);
  assert.match(workflow, /classify_specialist/);
  assert.match(workflow, /source_blocked/);
});

test('Agile sources are separated from permitted council list retrieval', async () => {
  const special = await source('src/planning-description-agile-special.mjs');
  assert.match(special, /AGILE_SPECIAL_AUTHORITIES/);
  assert.match(special, /wexfordPlanningListProposal/);
  assert.match(special, /agileAvailable/);
  assert.equal(AGILE_DESCRIPTION_AUTHORITIES.includes('FINGAL'), true);
  assert.equal(AGILE_SPECIAL_AUTHORITIES.includes('FINGAL'), true);
});
