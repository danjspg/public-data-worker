import test from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchCorkCityApasBatch,
  fetchFingalArcGisBatch,
  fetchNationalAgileBatch,
  mapCorkCityApasLifecycle,
  mapCorkMapalertsLifecycleObservation,
  mapFingalArcGisLifecycle,
  mapNationalAgileLifecycle,
  runAgileOfficialFallbackLifecycle,
} from '../src/agile-official-fallback.mjs';
import {
  fetchDublinCityMapzonePending,
  parseDublinCityMapzonePending,
} from '../src/council-dublincity-mapzone.mjs';

const NOW = new Date('2026-12-22T10:00:00.000Z');
const CHECKED_AT = NOW.toISOString();

function fakeDb(rows) {
  const calls = [];
  const completionResults = [];
  return {
    calls,
    completionResults,
    async query(sql, args = []) {
      calls.push({ sql, args });
      if (sql.includes("order by coalesce((input->>'priority')::numeric, 0) desc")) return { rows };
      if (sql.includes('with batch as (')) {
        const entries = JSON.parse(args[0]);
        completionResults.push(...entries.map((entry) => entry.result));
        return { rows: [{ completed: entries.length, state_written: entries.length }], rowCount: 1 };
      }
      if (sql.includes('update work_items') && sql.includes('where id=any($1::bigint[])')) {
        return { rows: [], rowCount: Array.isArray(args[0]) ? args[0].length : 0 };
      }
      return { rows: [], rowCount: 1 };
    },
  };
}

test('Cork City official APAS fields map lifecycle dates and outcomes without inventing absent values', () => {
  const decided = mapCorkCityApasLifecycle({
    PlanningRefNo: '26/44587',
    recievedDate: Date.UTC(2026, 2, 10),
    appStatus: 'Decision Issued',
    publicStatus: 'DECISION MADE',
    Decision: 'Conditional Permission',
    decisionDate: Date.UTC(2026, 11, 1),
    fiRequestDate: Date.UTC(2026, 4, 5),
    fiRecievedDate: Date.UTC(2026, 10, 2),
    decisionDueDate: Date.UTC(2026, 10, 30),
  }, { checkedAt: CHECKED_AT });
  assert.equal(decided.reference, '26/44587');
  assert.equal(decided.normalized_status, 'decision_made');
  assert.equal(decided.status, 'Decision made');
  assert.equal(decided.decision_text, 'Conditional Permission');
  assert.equal(decided.decision_date, '2026-12-01');
  assert.equal(decided.further_information_requested_date, '2026-05-05');
  assert.equal(decided.further_information_received_date, '2026-11-02');
  assert.equal(decided.decision_due_date, '2026-11-30');
  assert.equal(decided.source_type, 'corkcity_apas_arcgis');
  assert.equal(decided.source_observed_at, CHECKED_AT);

  const fi = mapCorkCityApasLifecycle({
    PlanningRefNo: '26/44915',
    recievedDate: Date.UTC(2026, 6, 20),
    appStatus: 'FI Awaiting Recommendation',
    publicStatus: 'FURTHER INFORMATION',
    fiRequestDate: Date.UTC(2026, 8, 14),
    fiRecievedDate: Date.UTC(2026, 10, 20),
  }, { checkedAt: CHECKED_AT });
  assert.equal(fi.normalized_status, 'further_information_received');
  assert.equal(fi.decision_date, undefined);

  const neutral = mapCorkCityApasLifecycle({
    PlanningRefNo: '26/45067',
    recievedDate: Date.UTC(2026, 8, 1),
    appStatus: 'Decision Issued',
    publicStatus: 'DECISION MADE',
    Decision: null,
    decisionDate: null,
  }, { checkedAt: CHECKED_AT });
  assert.equal(neutral.normalized_status, 'decision_made');
  assert.equal(neutral.decision_text, undefined);
  assert.equal(neutral.decision_date, undefined);
});

test('Cork City mapper rejects future and chronologically impossible decision dates', () => {
  assert.equal(mapCorkCityApasLifecycle({
    PlanningRefNo: '26/44587',
    recievedDate: Date.UTC(2026, 2, 10),
    Decision: 'Refused',
    decisionDate: Date.UTC(2027, 0, 5),
  }, { checkedAt: CHECKED_AT }), null);
  assert.equal(mapCorkCityApasLifecycle({
    PlanningRefNo: '26/44587',
    recievedDate: Date.UTC(2026, 9, 1),
    Decision: 'Refused',
    decisionDate: Date.UTC(2026, 8, 1),
  }, { checkedAt: CHECKED_AT }), null);
});

test('Fingal official layer maps only unambiguous statuses and never infers grant or refusal', () => {
  const decided = mapFingalArcGisLifecycle({
    PLANNING_REFERENCE: 'FW26A/0001',
    CURRENT_STATUS: 'Decided',
    DECISION_DATE: Date.UTC(2026, 11, 15),
  }, { checkedAt: CHECKED_AT });
  assert.equal(decided.normalized_status, 'decision_made');
  assert.equal(decided.decision_date, '2026-12-15');
  assert.equal(decided.decision_text, undefined);
  const pending = mapFingalArcGisLifecycle({
    PLANNING_REFERENCE: 'FW26A/0002', CURRENT_STATUS: 'Pending', DECISION_DATE: null,
  }, { checkedAt: CHECKED_AT });
  assert.equal(pending, null);
  const ambiguous = mapFingalArcGisLifecycle({
    PLANNING_REFERENCE: 'FW26A/0003', CURRENT_STATUS: 'Invalid or Withdrawn',
  }, { checkedAt: CHECKED_AT });
  assert.equal(ambiguous, null);
});

test('National Agile fallback enforces the 21-day ETL freshness gate and authority identity', () => {
  const fresh = mapNationalAgileLifecycle({
    PlanningAuthority: 'Wexford County Council',
    ApplicationNumber: 'WEB3733/26',
    ApplicationStatus: 'APPLICATION UNDER APPEAL',
    Decision: 'GRANT PERMISSION',
    DecisionDate: Date.UTC(2026, 10, 23),
    AppealSubmittedDate: Date.UTC(2026, 10, 26),
    ETL_DATE: Date.UTC(2026, 11, 17),
  }, 'WEXFORD', { checkedAt: CHECKED_AT, now: NOW });
  assert.equal(fresh.reference, 'WEB3733/26');
  assert.equal(fresh.normalized_status, 'appealed');
  assert.equal(fresh.decision_text, 'Grant Permission');
  assert.equal(fresh.decision_date, '2026-11-23');
  assert.equal(fresh.appeal_lodged_date, '2026-11-26');
  assert.equal(fresh.national_etl_date, '2026-12-17');

  const stale = mapNationalAgileLifecycle({
    PlanningAuthority: 'Wexford County Council',
    ApplicationNumber: 'WEB3733/26',
    ApplicationStatus: 'APPLICATION UNDER APPEAL',
    ETL_DATE: Date.UTC(2026, 10, 1),
  }, 'WEXFORD', { checkedAt: CHECKED_AT, now: NOW });
  assert.equal(stale, null);

  const wrongAuthority = mapNationalAgileLifecycle({
    PlanningAuthority: 'Cork County Council',
    ApplicationNumber: '26/2817',
    ApplicationStatus: 'INVALID APPLICATION',
    ETL_DATE: Date.UTC(2026, 11, 17),
  }, 'WEXFORD', { checkedAt: CHECKED_AT, now: NOW });
  assert.equal(wrongAuthority, null);
});

test('MapAlerts lifecycle mapping keeps observed week as provenance, not an event date', () => {
  const invalid = mapCorkMapalertsLifecycleObservation({
    reference: '26/2817',
    normalized_status: 'invalid',
    decision_text: 'Decision Made',
    decision_date: '2026-12-21',
    observed_week: '2026-12-21',
    source_url: 'https://mapalerts.corkcoco.ie/alerts/item?ref=latest',
  }, { checkedAt: CHECKED_AT });
  assert.equal(invalid.normalized_status, 'invalid');
  assert.equal(invalid.status, 'Invalid Application');
  assert.equal(invalid.decision_text, undefined);
  assert.equal(invalid.decision_date, undefined);
  assert.equal(invalid.observed_week, '2026-12-21');
  assert.equal(invalid.source_type, 'cork_county_mapalerts_lifecycle');

  const fi = mapCorkMapalertsLifecycleObservation({
    reference: '26/2625',
    normalized_status: 'further_information_received',
    observed_week: '2026-11-30',
  }, { checkedAt: CHECKED_AT });
  assert.equal(fi.normalized_status, 'further_information_received');
  assert.equal(fi.further_information_received_date, undefined);
});

test('batch fetchers bound queries, filter to requested references and preserve official provenance', async () => {
  const requested = [];
  const fetcher = async (url) => {
    requested.push(url);
    const params = new URL(url).searchParams;
    const where = params.get('where');
    if (where.includes('PlanningRefNo')) {
      return new Response(JSON.stringify({ features: [
        { attributes: { PlanningRefNo: '26/44587', recievedDate: Date.UTC(2026, 2, 10), appStatus: 'Decision Issued', Decision: 'Refused', decisionDate: Date.UTC(2026, 11, 1) } },
        { attributes: { PlanningRefNo: '26/99999', recievedDate: Date.UTC(2026, 2, 10), appStatus: 'Decision Issued' } },
      ] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (where.includes('PLANNING_REFERENCE')) {
      return new Response(JSON.stringify({ features: [
        { attributes: { PLANNING_REFERENCE: 'FW26A/0001', CURRENT_STATUS: 'Decided', DECISION_DATE: Date.UTC(2026, 11, 15) } },
      ] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({ features: [
      { attributes: { PlanningAuthority: 'Wexford County Council', ApplicationNumber: 'WEB3733/26', ApplicationStatus: 'DECISION MADE', Decision: 'GRANT PERMISSION', ETL_DATE: Date.UTC(2026, 11, 17) } },
      { attributes: { PlanningAuthority: 'Wexford County Council', ApplicationNumber: 'WEB0001/26', ApplicationStatus: 'DECISION MADE', ETL_DATE: Date.UTC(2026, 9, 1) } },
    ] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const city = await fetchCorkCityApasBatch({ references: ['26/44587'], fetcher, now: NOW });
  assert.deepEqual([...city.keys()], ['26/44587']);
  assert.equal(city.get('26/44587').decision_text, 'Refused');
  const fingal = await fetchFingalArcGisBatch({ references: ['FW26A/0001'], fetcher, now: NOW });
  assert.equal(fingal.get('FW26A/0001').normalized_status, 'decision_made');
  const national = await fetchNationalAgileBatch({ authorityCode: 'WEXFORD', references: ['WEB3733/26', 'WEB0001/26'], fetcher, now: NOW });
  assert.deepEqual([...national.keys()], ['WEB3733/26']);
  assert.equal(national.get('WEB3733/26').source_type, 'national_arcgis');
  assert.equal(requested.length, 3);
});

test('fallback lifecycle completes verified official observations and keeps unverified records deferred', async () => {
  const rows = [
    { id: 1, input: { application_id: 'app-1', local_authority_code: 'CORKCITY', reference: '26/44587', priority: 100 } },
    { id: 2, input: { application_id: 'app-2', local_authority_code: 'CORKCOCO', reference: '26/2796', priority: 90 } },
    { id: 3, input: { application_id: 'app-3', local_authority_code: 'CORKCOCO', reference: '26/2817', priority: 80 } },
    { id: 4, input: { application_id: 'app-4', local_authority_code: 'DUBLINCITY', reference: 'D26A/0001', priority: 70 } },
  ];
  const db = fakeDb(rows);
  let fetchCalls = 0;
  const fetcher = async (url) => {
    fetchCalls += 1;
    assert.match(url, /PlanningRefNo/);
    return new Response(JSON.stringify({ features: [
      { attributes: {
        PlanningRefNo: '26/44587', recievedDate: Date.UTC(2026, 2, 10), appStatus: 'Decision Issued',
        publicStatus: 'DECISION MADE', Decision: 'Conditional Permission', decisionDate: Date.UTC(2026, 11, 1),
      } },
    ] }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const report = await runAgileOfficialFallbackLifecycle({
    client: db,
    fetcher,
    now: () => NOW,
    sleepImpl: async () => {},
    loadMapalerts: async () => new Map([
      ['26/2817', {
        reference: '26/2817', normalized_status: 'invalid', status_label: 'Invalid Application',
        observed_week: '2026-12-21', source_url: 'https://mapalerts.corkcoco.ie/alerts/item?ref=latest',
      }],
    ]),
    loadDublinCityMapzone: async () => new Map(),
    limit: 10,
  });
  assert.equal(report.selected, 4);
  assert.equal(report.completed, 2);
  assert.equal(report.deferred, 2);
  assert.equal(report.failed, 0);
  assert.equal(fetchCalls, 1);
  const batchWrites = db.calls.filter(({ sql }) => sql.includes('with batch as ('));
  assert.equal(batchWrites.length, 2);
  assert.equal(batchWrites.every(({ sql }) => sql.includes('insert into source_sync_state')), true);
  assert.equal(db.completionResults.length, 2);
  const results = db.completionResults;
  const city = results.find((result) => result.authority === 'CORKCITY');
  assert.equal(city.fallback_used, true);
  assert.equal(city.source_type, 'corkcity_apas_arcgis');
  assert.equal(city.observation.normalized_status, 'decision_made');
  assert.equal(city.observation.decision_text, 'Conditional Permission');
  assert.equal(city.checked_at, CHECKED_AT);
  const invalid = results.find((result) => result.authority === 'CORKCOCO');
  assert.equal(invalid.source_type, 'cork_county_mapalerts_lifecycle');
  assert.equal(invalid.observation.normalized_status, 'invalid');
  assert.equal(invalid.observation.decision_date, undefined);
  const stateWrites = db.calls.filter(({ sql }) => sql.includes('insert into source_sync_state'));
  assert.equal(stateWrites.length, 2);
  const deferred = db.calls.filter(({ sql, args }) => sql.includes('last_error=$2') && sql.includes('available_at=now()+($3::bigint') && args.length === 3);
  assert.equal(deferred.length, 2);
  assert.ok(deferred.some(({ args }) => args[1] === 'source_blocked:mapalerts_change_feed_no_verified_observation'));
  assert.ok(deferred.some(({ args }) => args[1] === 'source_blocked:dublincity_mapzone_record_missing'));
  assert.equal(db.calls.filter(({ sql }) => sql.includes('insert into source_sync_state')).length, 2);
});

test('Dublin City MapZone pending layer maps conservative official statuses and rejects malformed payloads', async () => {
  const payload = { type: 'FeatureCollection', features: [
    { properties: { Plan_Ref: 'WEB3733/26', Status_Desc: 'Registered Application', Regdate: '20261109', Location: 'Dublin', SProposal: 'Works', Applicant: 'Private' } },
    { properties: { Plan_Ref: 'WEB2486/26', Status_Desc: 'Planners Report', Regdate: '20261203' } },
    { properties: { Plan_Ref: 'WEB0001/26', Status_Desc: 'Unknown Future Status', Regdate: '20261203' } },
  ] };
  const mapped = parseDublinCityMapzonePending(payload, { checkedAt: CHECKED_AT });
  assert.deepEqual([...mapped.keys()], ['WEB3733/26', 'WEB2486/26']);
  assert.equal(mapped.get('WEB3733/26').normalized_status, 'registered');
  assert.equal(mapped.get('WEB3733/26').status, 'Registered Application');
  assert.equal(mapped.get('WEB3733/26').registration_date, '2026-11-09');
  assert.equal(mapped.get('WEB2486/26').normalized_status, 'under_assessment');
  assert.equal(mapped.get('WEB2486/26').status, 'Planners Report');
  assert.equal(mapped.get('WEB3733/26').source_type, 'dublincity_mapzone_pending');
  assert.equal('Applicant' in mapped.get('WEB3733/26'), false);
  assert.throws(() => parseDublinCityMapzonePending({ type: 'FeatureCollection', features: null }), /invalid_response/);
  const calls = [];
  const fetched = await fetchDublinCityMapzonePending({
    now: NOW,
    fetcher: async (url) => {
      calls.push(url);
      const u = new URL(url);
      assert.equal(u.hostname, 'mapzone.dublincity.ie');
      assert.equal(u.searchParams.get('typename'), 'Pending');
      assert.equal(u.searchParams.get('outputformat'), 'geojson');
      assert.ok(u.searchParams.get('apiKey'));
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/geo+json' } });
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(fetched.size, 2);
});

test('Dublin City MapZone fallback completes verified pending references and blocks missing ones', async () => {
  const rows = [
    { id: 1, input: { application_id: 'app-1', local_authority_code: 'DUBLINCITY', reference: 'WEB3733/26', priority: 100 } },
    { id: 2, input: { application_id: 'app-2', local_authority_code: 'DUBLINCITY', reference: 'WEB5244/26', priority: 90 } },
  ];
  const db = fakeDb(rows);
  const report = await runAgileOfficialFallbackLifecycle({
    client: db,
    fetcher: async () => { throw new Error('network should not be called when loader provided'); },
    loadDublinCityMapzone: async () => new Map([
      ['WEB3733/26', {
        reference: 'WEB3733/26', normalized_status: 'registered', status: 'Registered Application',
        source_type: 'dublincity_mapzone_pending', source_url: 'https://mapzone.dublincity.ie/MapZonePlanning/MapZone.aspx?map=PlanningApplication&search=Plan_Ref&tooltip=Plan_Ref',
        source_observed_at: CHECKED_AT,
      }],
    ]),
    now: () => NOW,
    sleepImpl: async () => {},
    limit: 10,
  });
  assert.equal(report.completed, 1);
  assert.equal(report.deferred, 1);
  assert.equal(db.completionResults[0].source_type, 'dublincity_mapzone_pending');
  const deferred = db.calls.filter(({ sql, args }) => sql.includes('last_error=$2') && sql.includes('available_at=now()+($3::bigint') && args.length === 3);
  assert.equal(deferred.length, 1);
  assert.equal(deferred[0].args[1], 'source_blocked:dublincity_mapzone_record_missing');
});
