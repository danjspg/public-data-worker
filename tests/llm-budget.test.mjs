import test from 'node:test';
import assert from 'node:assert/strict';
import { readLlmBudget } from '../src/llm-budget.mjs';

test('shared scheduled worker LLM budget leaves headroom for planning content allowance', async () => {
  const fake = { async query() { return { rows: [] }; } };
  const budget = await readLlmBudget(fake, '2026-12-22');
  assert.equal(budget.day, '2026-12-22');
  assert.equal(budget.limit_tokens, 750000);
  assert.equal(budget.reserved_tokens, 0);
});
