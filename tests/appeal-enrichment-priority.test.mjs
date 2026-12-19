import test from 'node:test'
import assert from 'node:assert/strict'
import { caseUrl,eventTime,selectAppealEnrichmentCandidates,parseRobots,usableReference } from '../src/appeal-enrichment-priority.mjs'
const now=Date.parse('2026-12-19T12:00:00Z')
const row=(id,lodged,decided=null)=>({ABPCASEID:id,CATEGORY:'Appeals',LODGEDON:Date.parse(lodged),DECIDED_ON:decided&&Date.parse(decided),UPDATED_ON:now})
test('actual recent lodgements and decisions outrank historic open cases despite identical bulk update dates',()=>{
  const older=row('500001','2024-01-01'), newCase=row('502685','2026-12-14'), newDecision=row('501991','2026-08-07','2026-12-10')
  assert.deepEqual(selectAppealEnrichmentCandidates([older,newDecision,newCase],new Map(),2,now).map(x=>x.ABPCASEID),['502685','501991'])
})
test('do not repeat successful lookups; respect retry interval and include recent decisions',()=>{
  const rows=[row('502685','2026-12-14'),row('502694','2026-12-14'),row('502699','2026-12-14'),row('502108','2026-09-15','2026-12-11')]
  const previous=new Map([['502685',{reference:'D26B/0513/WEB'}],['502694',{attemptedAt:'2026-12-18T12:00:00Z',status:'not_found'}],['502699',{attemptedAt:'2026-12-17T11:00:00Z',status:'failed'}]])
  assert.deepEqual(selectAppealEnrichmentCandidates(rows,previous,20,now).map(x=>x.ABPCASEID),['502699','502108'])
  assert.equal(eventTime('1797206400000'),1797206400000)
  assert.equal(caseUrl('PL06D.502685'),'https://www.pleanala.ie/en-ie/case/502685')
  assert.equal(caseUrl('https://somewhere/502685'),null)
})
test('respect robots deny, longest allow and crawl delay, never out-of-scope host',()=>{
  const policy=parseRobots('User-agent: *\nDisallow: /en-ie/case/\nAllow: /en-ie/case/502685$\nCrawl-delay: 2','Public records data worker')
  assert.equal(policy.delay,2000)
  assert.equal(policy.allowed(caseUrl('502685')),true)
  assert.equal(policy.allowed(caseUrl('502699')),false)
  assert.equal(policy.allowed('https://example.com/en-ie/case/502685'),false)
})
test('specific robots user-agent group wins over wildcard and tie favours Allow',()=>{
  const policy=parseRobots('User-agent: *\nDisallow: /\nUser-agent: Public records data worker\nDisallow: /en-ie/case/*\nAllow: /en-ie/case/*','Public records data worker')
  assert.equal(policy.allowed(caseUrl('502685')),true)
})

test("reject headings and missing-reference placeholders",()=>{
 assert.equal(usableReference("D26B/0513/WEB"),"D26B/0513/WEB")
 assert.equal(usableReference("Planning Authority Case Reference"),null)
 assert.equal(usableReference("Not available"),null)
})
