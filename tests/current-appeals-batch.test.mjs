import assert from 'node:assert/strict'
import test from 'node:test'
import { planCurrentAppealsBatch } from '../src/current-appeals-batch.mjs'
import { appealSignature } from '../src/meaningful-source-signature.mjs'

const attrs = {
  ABPCASEID: 'ABP-000123-25',
  DEVDESC: 'Residential development',
  DEVADDRESS: 'Example Road',
  LODGEDON: '2025-01-01',
  DECISION: 'Granted',
  DECIDED_ON: '2025-06-01',
  LINKABPWEB: '',
  PLANINGATY: 'Cork City Council',
  CATEGORY: 'Appeals',
  UPDATED_ON: '2025-06-02',
}
const sourceUrl = 'https://www.pleanala.ie/en-ie/case/123'

test('unchanged applied ACP cases are not rewritten', () => {
  const base = { attributes: attrs, planning_authority_case_reference: '25/1234', source_url: sourceUrl }
  const signature = appealSignature(base)
  const prior = {
    work_key: attrs.ABPCASEID,
    applied_at: '2025-06-03T00:00:00.000Z',
    result: { planning_authority_case_reference: '25/1234', source_signature: signature, checked_at: '2025-06-03T00:00:00.000Z', lifecycle_observation_compacted: true },
  }
  const plan = planCurrentAppealsBatch({
    cases: [attrs],
    referenceFor: () => '25/1234',
    sourceUrlFor: () => sourceUrl,
    priorByKey: new Map([[attrs.ABPCASEID, prior]]),
    now: new Date('2026-12-27T00:00:00.000Z'),
  })
  assert.equal(plan.staged, 1)
  assert.equal(plan.writes.length, 0)
  assert.equal(plan.unchangedChecked, 1)
  assert.equal(plan.changesStaged, 0)
})

test('changed ACP source stages a full unapplied observation', () => {
  const base = { attributes: attrs, planning_authority_case_reference: '25/1234', source_url: sourceUrl }
  const prior = { work_key: attrs.ABPCASEID, applied_at: '2025-06-03T00:00:00.000Z', result: { planning_authority_case_reference: '25/1234', source_signature: appealSignature(base) } }
  const changed = { ...attrs, DECISION: 'Refused' }
  const plan = planCurrentAppealsBatch({
    cases: [changed],
    referenceFor: () => '25/1234',
    sourceUrlFor: () => sourceUrl,
    priorByKey: new Map([[attrs.ABPCASEID, prior]]),
    now: new Date('2026-12-27T00:00:00.000Z'),
  })
  assert.equal(plan.changesStaged, 1)
  assert.equal(plan.writes.length, 1)
  assert.equal(plan.writes[0].change_detected, true)
  assert.equal(plan.writes[0].result.change_detected, true)
  assert.equal(plan.writes[0].result.attributes.DECISION, 'Refused')
})

test('metadata-only ACP lookup updates stay compact and retain cached reference fields', () => {
  const base = { attributes: attrs, planning_authority_case_reference: '25/1234', source_url: sourceUrl }
  const prior = {
    work_key: attrs.ABPCASEID,
    applied_at: '2025-06-03T00:00:00.000Z',
    result: { planning_authority_case_reference: '25/1234', source_signature: appealSignature(base), checked_at: '2025-06-03T00:00:00.000Z', lifecycle_observation_compacted: true },
  }
  const plan = planCurrentAppealsBatch({
    cases: [attrs],
    referenceFor: () => '25/1234',
    lookupFor: () => ({ attemptedAt: '2026-12-27T00:00:00.000Z', status: 'found' }),
    sourceUrlFor: () => sourceUrl,
    priorByKey: new Map([[attrs.ABPCASEID, prior]]),
    now: new Date('2026-12-27T00:00:00.000Z'),
  })
  assert.equal(plan.writes.length, 1)
  assert.equal(plan.metadataUpdated, 1)
  assert.equal(plan.writes[0].change_detected, false)
  assert.equal(plan.writes[0].result.lifecycle_observation_compacted, true)
  assert.equal(plan.writes[0].result.planning_authority_case_reference, '25/1234')
  assert.equal(plan.writes[0].result.reference_lookup_at, '2026-12-27T00:00:00.000Z')
  assert.equal(plan.writes[0].result.reference_lookup_status, 'found')
  assert.equal(plan.writes[0].result.attributes, undefined)
})

test('new and previously-unapplied ACP cases stage full observations', () => {
  const plan = planCurrentAppealsBatch({
    cases: [{ ...attrs, ABPCASEID: 'ABP-NEW-1' }],
    referenceFor: () => null,
    sourceUrlFor: () => sourceUrl,
    priorByKey: new Map(),
    now: new Date('2026-12-27T00:00:00.000Z'),
  })
  assert.equal(plan.changesStaged, 1)
  assert.equal(plan.writes.length, 1)
  assert.equal(plan.writes[0].change_detected, true)

  const base = { attributes: attrs, planning_authority_case_reference: null, source_url: sourceUrl }
  const unappliedPrior = { work_key: attrs.ABPCASEID, applied_at: null, result: { source_signature: appealSignature(base) } }
  const retry = planCurrentAppealsBatch({
    cases: [attrs],
    sourceUrlFor: () => sourceUrl,
    priorByKey: new Map([[attrs.ABPCASEID, unappliedPrior]]),
    now: new Date('2026-12-27T00:00:00.000Z'),
  })
  assert.equal(retry.changesStaged, 1)
  assert.equal(retry.writes.length, 1)
})
