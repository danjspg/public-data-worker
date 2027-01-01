import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('daily collector uses maintained national snapshot instead of full raw PPR facts scan', () => {
  const source = readFileSync(new URL('../agents/lib/collectors.mjs', import.meta.url), 'utf8');
  assert.match(source, /ppr_national_snapshots\?select=sales_count,latest_sale_date,updated_at&range_key=eq\.all&limit=1/);
  assert.doesNotMatch(source, /rpc\/openlist_ppr_snapshot_integrity_facts/);
});
