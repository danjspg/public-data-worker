import test from 'node:test';
import assert from 'node:assert/strict';
import { isSourceUnavailable, observeSource } from '../src/source-circuit.mjs';

test('transient outage opens after 12 failures and stays open for run',()=>{
  const state=new Map();
  for(let i=0;i<11;i++)assert.equal(observeSource(state,'eplan',{ok:false,reason:'fetch_error'}).open,false);
  assert.equal(observeSource(state,'eplan',{ok:false,reason:'timeout'}).open,true);
  assert.equal(observeSource(state,'eplan',{ok:true}).open,true);
});

test('explicit deny and rate limit open immediately; other families remain independent',()=>{
  const s=new Map();
  assert.equal(observeSource(s,'agile',{ok:false,reason:'http_403'}).open,true);
  assert.equal(observeSource(s,'eplan',{ok:false,reason:'http_429'}).open,true);
  assert.equal(observeSource(s,'other',{ok:true}).open,false);
});

test('valid response resets transport streak; not-found is not a transport fault',()=>{
  const s=new Map();
  observeSource(s,'eplan',{ok:false,reason:'fetch_error'});
  assert.equal(observeSource(s,'eplan',{ok:true}).consecutive,0);
  assert.equal(isSourceUnavailable({ok:false,reason:'not_found'}),false);
});

test('all retryable HTTP faults count as source unavailability but terminal statuses do not',()=>{
  for(const status of [403,408,425,429,500,502,503,504]){
    assert.equal(isSourceUnavailable({ok:false,reason:`http_${status}`}),true,`http_${status}`);
  }
  for(const result of [
    {ok:false,reason:'not_found'},
    {ok:false,reason:'reference_mismatch'},
    {ok:false,reason:'unsupported_authority'},
    {ok:false,reason:'http_400'},
    {ok:false,reason:'http_401'},
    {ok:false,reason:'http_404'},
    {ok:true,reason:'http_503'},
    null,
  ]){
    assert.equal(isSourceUnavailable(result),false);
  }
});

test('threshold is configurable and non-consecutive results do not accumulate toward an outage',()=>{
  const s=new Map();
  assert.equal(observeSource(s,'agile',{ok:false,reason:'timeout'},3).consecutive,1);
  assert.equal(observeSource(s,'agile',{ok:false,reason:'not_found'},3).consecutive,0);
  assert.equal(observeSource(s,'agile',{ok:false,reason:'http_503'},3).consecutive,1);
  assert.equal(observeSource(s,'agile',{ok:false,reason:'http_503'},3).open,false);
  assert.equal(observeSource(s,'agile',{ok:false,reason:'http_503'},3).open,true);
});

test('blocked and rate-limited responses are never treated as successful checks',()=>{
  const s=new Map();
  const blocked=observeSource(s,'eplan',{ok:false,reason:'http_403'});
  assert.equal(blocked.open,true);
  assert.equal(isSourceUnavailable({ok:false,reason:'http_403'}),true);
  const limited=observeSource(s,'eplan',{ok:false,reason:'http_429'});
  assert.equal(limited.open,true);
  assert.equal(isSourceUnavailable({ok:false,reason:'http_429'}),true);
  // Once open, later success-shaped results cannot silently close the circuit mid-run.
  assert.equal(observeSource(s,'eplan',{ok:true}).open,true);
});
