import test from 'node:test';
import assert from 'node:assert/strict';
import { runEplanLifecycle } from '../src/eplan-lifecycle.mjs';
import {
  NATIONAL_ARCGIS_QUERY_URL,
  eplanDecisionText,
  fetchEplanNationalFallbackBatch,
  mapNationalEplanApplication,
} from '../src/eplan-national-fallback.mjs';

function fakeDb(rows) {
  const calls = [];
  return {
    calls,
    async query(sql, args = []) {
      calls.push({ sql, args });
      if (sql.includes('superseded_reason')) return { rows: [], rowCount: 0 };
      if (sql.includes("job_type in ('eplan_lifecycle','eplan_active_lifecycle')")) return { rows };
      return { rows: [], rowCount: 1 };
    },
  };
}
const item = (id, authority = 'MEATH', reference = `266130${id}`) => ({
  id,
  job_type: 'eplan_active_lifecycle',
  input: {
    application_id: `app-${id}`,
    local_authority_code: authority,
    reference,
    normalized_status: 'registered',
    status: 'NEW APPLICATION',
  },
});

test('ArcGIS fallback replaces unreachable ePlan detail fetches and records honest provenance', async () => {
  const rows = [item(1), item(2), item(3, 'LIMERICK', '2660001')];
  const db = fakeDb(rows);
  const fallbackCalls = [];
  const report = await runEplanLifecycle({
    client: db,
    fetchApplication: async () => ({ ok: false, reason: 'fetch_error', error: 'connect timeout' }),
    fallbackBatch: async ({ authorityCode, references }) => {
      fallbackCalls.push({ authorityCode, references });
      return new Map(references.map((reference) => [reference.replace(/\s+/g, '').toUpperCase(), {
        ok: true,
        reference,
        status: 'DECISION MADE',
        decision_text: 'Conditional',
        decision_date: '2026-12-15',
        valid_date: null,
        fallback_used: true,
        source_type: 'national_arcgis',
        fallback_reason: 'eplan_source_unavailable',
      }]));
    },
    limit: rows.length,
    concurrency: 3,
    paceMs: 0,
    sleepImpl: async () => {},
  });
  assert.equal(report.completed, 3);
  assert.equal(report.fallbackUsed, 3);
  assert.equal(report.deferred, 0);
  assert.equal(report.fallbackMissing, 0);
  assert.deepEqual(fallbackCalls.map((call) => call.authorityCode).sort(), ['LIMERICK', 'MEATH']);
  const syncCalls = db.calls.filter(({ sql }) => sql.includes('insert into source_sync_state'));
  assert.equal(syncCalls.length, 3);
  assert.equal(syncCalls.every(({ args }) => args[10] === 'national_arcgis' && args[11] === true), true);
  const completed = db.calls.filter(({ sql }) => sql.includes("set status='completed'") && sql.includes('result=$2::jsonb'));
  assert.equal(completed.length, 3);
  assert.equal(completed.every(({ args }) => {
    const value = JSON.parse(args[1]);
    return value.fallback_used === true && value.source_type === 'national_arcgis' && value.source_preferred === 'eplan';
  }), true);
});

test('missing fallback records remain pending and are deferred, never marked checked', async () => {
  const rows = [item(1), item(2)];
  const db = fakeDb(rows);
  const report = await runEplanLifecycle({
    client: db,
    fetchApplication: async () => ({ ok: false, reason: 'http_403' }),
    fallbackBatch: async () => new Map(),
    limit: 2,
    concurrency: 2,
    paceMs: 0,
    sleepImpl: async () => {},
  });
  assert.equal(report.completed, 0);
  assert.equal(report.deferred, 2);
  assert.equal(report.fallbackMissing, 2);
  assert.equal(db.calls.filter(({ sql }) => sql.includes('insert into source_sync_state')).length, 0);
  const deferred = db.calls.filter(({ sql, args }) => sql.includes("set status='pending'") && sql.includes('leased_at=null') && args.length === 2);
  assert.equal(deferred.length, 2);
  assert.equal(deferred.every(({ args }) => args[1] === 'national_arcgis_missing'), true);
  assert.equal(deferred.every(({ sql }) => sql.includes("interval '30 minutes'")), true);
});

test('persistent missing fallback records become visible source-blocked daily retries', async () => {
  const rows = [
    { ...item(1), attempts: 2 },
    { ...item(2), attempts: 4 },
  ];
  const db = fakeDb(rows);
  const report = await runEplanLifecycle({
    client: db,
    fetchApplication: async () => ({ ok: false, reason: 'http_403' }),
    fallbackBatch: async () => new Map(),
    limit: 2,
    concurrency: 2,
    paceMs: 0,
    sleepImpl: async () => {},
  });
  assert.equal(report.completed, 0);
  assert.equal(report.deferred, 2);
  assert.equal(report.fallbackMissing, 2);
  assert.equal(db.calls.filter(({ sql }) => sql.includes('insert into source_sync_state')).length, 0);
  const deferred = db.calls.filter(({ sql, args }) => sql.includes("set status='pending'") && sql.includes('leased_at=null') && args.length === 2);
  assert.equal(deferred.length, 2);
  assert.equal(deferred.every(({ args }) => args[1] === 'source_blocked:national_arcgis_missing'), true);
  assert.equal(deferred.every(({ sql }) => sql.includes("interval '24 hours'") && !sql.includes("interval '30 minutes'")), true);
});

test('fallback mapper uses national ArcGIS authority naming and conservative field mapping', () => {
  assert.equal(eplanDecisionText('CONDITIONAL'), 'Conditional');
  assert.equal(eplanDecisionText('GRANT PERMISSION & GRANT RETENTION'), 'Grant Permission & Grant Retention');
  assert.equal(eplanDecisionText('Granted (Conditional)'), 'Granted (Conditional)');
  assert.equal(eplanDecisionText('N/A'), null);
  const mapped = mapNationalEplanApplication({
    PlanningAuthority: 'Limerick County Council',
    ApplicationNumber: '2660001',
    ApplicationStatus: 'DECISION MADE',
    Decision: 'CONDITIONAL',
    DecisionDate: Date.UTC(2026, 11, 15),
    DecisionDueDate: Date.UTC(2026, 11, 20),
    FIRequestDate: null,
    ETL_DATE: Date.UTC(2026, 11, 22),
    LinkAppDetails: 'https://www.eplanning.ie/LimerickCCC/AppFileRefDetails/2660001/0',
  }, 'LIMERICK', { checkedAt: '2026-12-22T09:00:00.000Z' });
  assert.equal(mapped.local_authority, 'Limerick City and County Council');
  assert.equal(mapped.status, 'DECISION MADE');
  assert.equal(mapped.decision_text, 'Conditional');
  assert.equal(mapped.decision_date, '2026-12-15');
  assert.equal(mapped.decision_due_date, '2026-12-20');
  assert.equal(mapped.valid_date, null);
  assert.equal(mapped.source_type, 'national_arcgis');
  assert.equal(mapped.fallback_used, true);
  assert.equal(mapNationalEplanApplication({ PlanningAuthority: 'Meath County Council', ApplicationNumber: '1' }, 'LIMERICK'), null);
});

test('fallback batch query is bounded, reference-filtered and rejects stale ETL data', async () => {
  const requests = [];
  const fetcher = async (url, options) => {
    requests.push({ url, options });
    const params = new URL(url).searchParams;
    assert.equal(params.get('f'), 'json');
    assert.match(params.get('where'), /PlanningAuthority = 'Limerick County Council'/);
    return {
      ok: true,
      async json() {
        return { features: [
          { attributes: { PlanningAuthority: 'Limerick County Council', ApplicationNumber: '2660001', ApplicationStatus: 'NEW APPLICATION', Decision: 'N/A', ETL_DATE: Date.UTC(2026, 11, 22) } },
          { attributes: { PlanningAuthority: 'Limerick County Council', ApplicationNumber: '2660002', ApplicationStatus: 'NEW APPLICATION', ETL_DATE: Date.UTC(2026, 10, 1) } },
          { attributes: { PlanningAuthority: 'Meath County Council', ApplicationNumber: '2660001', ApplicationStatus: 'NEW APPLICATION', ETL_DATE: Date.UTC(2026, 11, 22) } },
        ] };
      },
    };
  };
  const result = await fetchEplanNationalFallbackBatch({
    authorityCode: 'LIMERICK',
    references: ['2660001', '2660002', '2660003'],
    fetcher,
    now: new Date('2026-12-22T09:00:00.000Z'),
  });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].url.startsWith(`${NATIONAL_ARCGIS_QUERY_URL}?`), true);
  assert.equal(result.has('2660001'), true);
  assert.equal(result.has('2660002'), false);
  assert.equal(result.has('2660003'), false);
  await assert.rejects(() => fetchEplanNationalFallbackBatch({
    authorityCode: 'MEATH',
    references: Array.from({ length: 201 }, (_, index) => String(index + 1)),
    fetcher,
  }), /batch_too_large/);
});
