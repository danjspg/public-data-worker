import test from 'node:test';
import assert from 'node:assert/strict';
import { readLlmBudget } from '../src/llm-budget.mjs';

test('shared scheduled worker LLM budget leaves headroom for planning content allowance', async () => {
  const fake = { async query() { return { rows: [] }; } };
  const budget = await readLlmBudget(fake, '2026-12-22');
  assert.equal(budget.day, '2026-12-22');
  assert.equal(budget.limit_tokens, 500000);
  assert.equal(budget.reserved_tokens, 0);
});

test('worker shared LLM cap plus content stop stays inside the 2.0M organisation stop with 500k margin', async () => {
  const fake = { async query() { return { rows: [] }; } };
  const budget = await readLlmBudget(fake, '2026-12-22');
  const contentStop = 1_500_000;
  const organizationStop = 2_000_000;
  const assumedAllowance = 2_500_000;
  assert.ok(budget.limit_tokens + contentStop <= organizationStop);
  assert.equal(budget.limit_tokens + contentStop, organizationStop);
  assert.equal(assumedAllowance - organizationStop, 500000);
});
