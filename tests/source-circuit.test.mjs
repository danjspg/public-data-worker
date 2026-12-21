import test from 'node:test';
import assert from 'node:assert/strict';
import { isSourceUnavailable, observeSource } from '../src/source-circuit.mjs';
test('transient outage opens after 12 failures and stays open for run',()=>{const state=new Map();for(let i=0;i<11;i++)assert.equal(observeSource(state,'eplan',{ok:false,reason:'fetch_error'}).open,false);assert.equal(observeSource(state,'eplan',{ok:false,reason:'timeout'}).open,true);assert.equal(observeSource(state,'eplan',{ok:true}).open,true);});
test('explicit deny and rate limit open immediately; other families remain independent',()=>{const s=new Map();assert.equal(observeSource(s,'agile',{ok:false,reason:'http_403'}).open,true);assert.equal(observeSource(s,'eplan',{ok:false,reason:'http_429'}).open,true);assert.equal(observeSource(s,'other',{ok:true}).open,false);});
test('valid response resets transport streak; not-found is not a transport fault',()=>{const s=new Map();observeSource(s,'eplan',{ok:false,reason:'fetch_error'});assert.equal(observeSource(s,'eplan',{ok:true}).consecutive,0);assert.equal(isSourceUnavailable({ok:false,reason:'not_found'}),false);});
