import test from 'node:test';
import assert from 'node:assert/strict';
import { recentWindowStart, recentSourceSql } from '../src/bcms-recent-window.mjs';
const id='0774e781-7af8-46da-b623-872e74cf541e';
test('recent acquisition uses submitted and validated event dates and stable keyset pagination', () => {
  const sql=recentSourceSql(id, 80, 250, '2026-12-19T12:00:00Z');
  assert.equal(recentWindowStart('2026-12-19T12:00:00Z'), '2026-11-14');
  for (const field of ['CN_Validation_Date','CN_Date_Submitted_or_Received','CCC_Date_Validated']) assert.ok(sql.includes(`"${field}" >= TIMESTAMP '2026-11-14'`));
  assert.match(sql, /"_id" > 80 .*ORDER BY "_id" ASC LIMIT 250/);
  assert.ok(!sql.includes('CN_Commencement_Date'));
});
test('recent acquisition rejects invalid dates and unbounded pages', () => {
  assert.throws(()=>recentSourceSql(id,0,250,null));
  assert.throws(()=>recentSourceSql(id,-1,250,'2026-12-19'));
  assert.throws(()=>recentSourceSql(id,1,1001,'2026-12-19'));
});
