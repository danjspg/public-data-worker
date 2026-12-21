import test from 'node:test';import assert from 'node:assert/strict';
import {recentWindowStart,recentPageParams,recentPageResult} from '../src/bcms-recent-window.mjs';
test('date sorted cursor and bounds',()=>{
  assert.equal(recentWindowStart('2026-12-19'),'2026-11-14');
  const page=recentPageParams('0',250,'id');
  assert.equal(page.field,'CN_Validation_Date');
  assert.equal(page.params.resource_id,'id');
  assert.equal(page.params.limit,'250');
  assert.equal(page.params.offset,'0');
  assert.equal(page.params.include_total,'false');
  assert.equal(page.params.sort,'CN_Validation_Date desc nulls last, _id asc');
  assert.equal(recentPageParams('1:250',250,'id').offset,250);
  assert.equal(recentPageParams('2:500',250,'id').field,'CCC_Date_Validated');
  assert.throws(()=>recentPageParams('2:-1',250,'id'));
});
test('recent pages stop at cutoff and proceed to next field',()=>{
  const records=[{CN_Validation_Date:'2026-12-18'},{CN_Validation_Date:'2026-10-01'}];
  const page=recentPageResult(records,'0',2,'2026-12-19');
  assert.deepEqual(page.rows,[records[0]]);
  assert.equal(page.endCursor,'1:0');
  assert.equal(page.diagnostics.observedNewest,'2026-12-18T00:00:00.000Z');
  assert.equal(page.diagnostics.eventField,'CN_Validation_Date');
  assert.equal(page.diagnostics.examinedRows,2);
  assert.equal(page.diagnostics.windowStart,'2026-11-14');
  assert.equal(recentPageResult([{CN_Validation_Date:'2026-12-17'}],'0',1,'2026-12-19').endCursor,'0:1');
  assert.equal(recentPageResult([],'2:0',250,'2026-12-19').endCursor,'0');
});
test('reject source ordering inconsistent with requested sort',()=>{
  assert.throws(()=>recentPageResult([{CN_Validation_Date:null},{CN_Validation_Date:'2026-12-19'}],'0',2,'2026-12-19'));
  assert.throws(()=>recentPageResult([{CN_Validation_Date:null}],'0',1,'2026-12-19'));
  assert.throws(()=>recentPageResult([{CN_Validation_Date:'bad'}],'0',1,'2026-12-19'));
});

test('recent window rejects invalid source freshness and invalid cursors or page sizes',()=>{
  for(const invalid of [null,undefined,'','not-a-date']){
    assert.throws(()=>recentWindowStart(invalid),/valid source freshness/);
  }
  for(const cursor of ['-1:0','0:-1','3:0','0:1:2','1.5:0','x:0']){
    assert.throws(()=>recentPageParams(cursor,250,'id'),/Invalid BCMS recent cursor/);
  }
  for(const limit of [0,-1,1001,1.5,NaN]){
    assert.throws(()=>recentPageParams('0',limit,'id'),/Invalid BCMS recent cursor/);
  }
});

test('recent cursor advances across all three event fields before completing',()=>{
  const full=(field)=>({[field]:'2026-12-18'});
  const first=recentPageResult([full('CN_Validation_Date'),full('CN_Validation_Date')],'0',2,'2026-12-19');
  assert.equal(first.endCursor,'0:2');
  const second=recentPageResult([full('CN_Validation_Date'),{CN_Validation_Date:'2026-10-01'}],'0:2',2,'2026-12-19');
  assert.equal(second.endCursor,'1:0');
  const third=recentPageResult([
    {CN_Date_Submitted_or_Received:'2026-12-17'},
    {CN_Date_Submitted_or_Received:'2026-12-16'},
  ],'1:0',2,'2026-12-19');
  assert.equal(third.endCursor,'1:2');
  const fourth=recentPageResult([],'1:2',2,'2026-12-19');
  assert.equal(fourth.endCursor,'2:0');
  assert.equal(recentPageResult([],'2:0',2,'2026-12-19').endCursor,'0');
  assert.equal(recentPageResult([],'0',250,'2026-12-19').endCursor,'1:0');
});

test('null and empty event dates are exhausted but malformed non-empty dates fail closed',()=>{
  const nullPage=recentPageResult([{CN_Validation_Date:null}],'0',2,'2026-12-19');
  assert.deepEqual(nullPage.rows,[]);
  assert.equal(nullPage.endCursor,'1:0');
  const emptyString=recentPageResult([{CN_Validation_Date:''}],'0',2,'2026-12-19');
  assert.deepEqual(emptyString.rows,[]);
  assert.equal(emptyString.endCursor,'1:0');
  assert.throws(()=>recentPageResult([{CN_Validation_Date:null},{CN_Validation_Date:'2026-12-18'}],'0',2,'2026-12-19'),/nulls-last/);
  assert.throws(()=>recentPageResult([{CN_Validation_Date:'2026-13-99'}],'0',1,'2026-12-19'),/Invalid nonempty BCMS source event date/);
});

test('recent page handles equal timestamps and rejects ascending or late-null ordering',()=>{
  const equal=recentPageResult([{CN_Validation_Date:'2026-12-18T10:00:00Z'},{CN_Validation_Date:'2026-12-18T10:00:00Z'}],'0',5,'2026-12-19');
  assert.equal(equal.rows.length,2);
  assert.equal(equal.endCursor,'1:0');
  assert.throws(()=>recentPageResult([{CN_Validation_Date:'2026-12-17'},{CN_Validation_Date:'2026-12-18'}],'0',5,'2026-12-19'),/descending date/);
  const lateNull=recentPageResult([{CN_Validation_Date:'2026-12-18'},{CN_Validation_Date:null}],'0',5,'2026-12-19');
  assert.equal(lateNull.endCursor,'1:0');
  assert.equal(lateNull.rows.length,1);
  assert.throws(()=>recentPageResult([{CN_Validation_Date:null},{CN_Validation_Date:'2026-12-18'}],'0',5,'2026-12-19'),/nulls-last/);
});
