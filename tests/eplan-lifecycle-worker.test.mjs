import test from 'node:test';
import assert from 'node:assert/strict';
import { runEplanLifecycle, lifecycleDelta, resolveSourceLifecycle } from '../src/eplan-lifecycle.mjs';

function fakeDb({ rows = [], superseded = 0, queues = [], dead = [], health = [], failSourceState = 0 } = {}) {
  const calls = [];
  let sourceStateFailures = failSourceState;
  return {
    calls,
    async query(sql, args = []) {
      calls.push({ sql, args });
      if (sql.includes('superseded_reason')) return { rows: new Array(superseded).fill({ id: 1 }), rowCount: superseded };
      if (sql.includes("job_type in ('eplan_lifecycle','eplan_active_lifecycle')")) return { rows };
      if (sql.includes('group by job_type,status')) return { rows: queues };
      if (sql.includes("coalesce(last_error,'') like 'dead_letter:%'")) return { rows: dead };
      if (sql.includes("source_key like 'health:%'")) return { rows: health };
      if (sql.includes('insert into source_sync_state') && sourceStateFailures > 0) {
        sourceStateFailures -= 1;
        throw new Error('simulated source_sync_state failure');
      }
      return { rows: [], rowCount: 1 };
    },
  };
}

function item(id, overrides = {}) {
  return {
    id,
    job_type: 'eplan_active_lifecycle',
    input: {
      local_authority_code: 'MEATH',
      reference: `ME/26/${String(id).padStart(4, '0')}`,
      application_id: `app-${id}`,
      normalized_status: 'registered',
      ...(overrides.input || {}),
    },
  };
}

test('ePlan lifecycle stops after 12 consecutive source failures and defers every attempted lease', async () => {
  const rows = Array.from({ length: 13 }, (_, index) => item(index + 1));
  const db = fakeDb({ rows });
  let fetchCalls = 0;
  const report = await runEplanLifecycle({
    client: db,
    rows,
    fetchApplication: async () => {
      fetchCalls += 1;
      return { ok: false, reason: 'fetch_error', error: 'source down' };
    },
    limit: 13,
    concurrency: 6,
    paceMs: 0,
    sleepImpl: async () => {},
  });
  assert.equal(fetchCalls, 12);
  assert.equal(report.selected, 13);
  assert.equal(report.processed, 12);
  assert.equal(report.deferred, 12);
  assert.equal(report.completed, 0);
  assert.equal(report.sourceCircuitOpen, true);
  assert.equal(report.remainingUnattempted, 1);
  const deferredUpdates = db.calls.filter(({ sql, args }) => sql.includes("set status='pending'") && sql.includes('leased_at=null') && args.length === 2);
  assert.equal(deferredUpdates.length, 12);
  assert.equal(deferredUpdates.every(({ sql }) => sql.includes("interval '30 minutes'") && sql.includes('completed_at=null')), true);
  const completions = db.calls.filter(({ sql }) => sql.includes('set status=\'completed\'') && sql.includes('result=$2::jsonb'));
  assert.equal(completions.length, 0);
  assert.equal(db.calls.filter(({ sql }) => sql.includes('source_sync_state')).length, 0);
});

test('blocked source responses open the circuit immediately and are not treated as successful checks', async () => {
  const rows = Array.from({ length: 7 }, (_, index) => item(index + 1));
  const db = fakeDb({ rows });
  let fetchCalls = 0;
  const report = await runEplanLifecycle({
    client: db,
    fetchApplication: async () => {
      fetchCalls += 1;
      return { ok: false, reason: 'http_403' };
    },
    limit: 7,
    concurrency: 3,
    paceMs: 0,
    sleepImpl: async () => {},
  });
  assert.equal(fetchCalls, 3);
  assert.equal(report.processed, 3);
  assert.equal(report.completed, 0);
  assert.equal(report.deferred, 3);
  assert.equal(report.sourceCircuitOpen, true);
  assert.equal(report.remainingUnattempted, 4);
  assert.equal(db.calls.filter(({ sql }) => sql.includes('last_error=$2')).every(({ sql }) => sql.includes('leased_at=null')), true);
});

test('ePlan lifecycle consumes no-change active checks and records source state', async () => {
  const rows = [item(1, { input: { status: 'Registered' } })];
  const db = fakeDb({ rows, superseded: 2 });
  const report = await runEplanLifecycle({
    client: db,
    fetchApplication: async () => ({ ok: true, status: 'Registered' }),
    limit: 1,
    concurrency: 1,
    paceMs: 0,
    sleepImpl: async () => {},
  });
  assert.equal(report.completed, 1);
  assert.equal(report.deferred, 0);
  assert.equal(report.stateRecorded, 1);
  assert.equal(report.supersededPending, 2);
  const completion = db.calls.find(({ sql }) => sql.includes("set status='completed'") && sql.includes('result=$2::jsonb'));
  assert.equal(completion.args[2], true);
  assert.ok(db.calls.some(({ sql }) => sql.includes('insert into source_sync_state')));
  assert.ok(db.calls.some(({ sql }) => sql === 'commit'));
});

test('ePlan lifecycle rolls back partial state and restores the lease when state persistence fails', async () => {
  const rows = [item(1, { input: { status: 'Registered' } })];
  const db = fakeDb({ rows, failSourceState: 1 });
  const report = await runEplanLifecycle({
    client: db,
    fetchApplication: async () => ({ ok: true, status: 'Registered' }),
    limit: 1,
    concurrency: 1,
    paceMs: 0,
    sleepImpl: async () => {},
  });
  assert.equal(report.completed, 0);
  assert.equal(report.deferred, 1);
  assert.equal(report.stateRecorded, 0);
  assert.ok(db.calls.some(({ sql }) => sql === 'begin'));
  assert.ok(db.calls.some(({ sql }) => sql === 'rollback'));
  assert.equal(db.calls.some(({ sql }) => sql === 'commit'), false);
  const deferral = db.calls.filter(({ sql }) => sql.includes("set status='pending'") && sql.includes('leased_at=null'));
  assert.equal(deferral.length, 1);
  assert.match(deferral[0].args[1], /simulated source_sync_state failure/);
});

test('ePlan lifecycle stops before claiming any row when the time budget is exhausted', async () => {
  const rows = [item(1), item(2)];
  const db = fakeDb({ rows });
  let clock = 0;
  let fetchCalls = 0;
  const report = await runEplanLifecycle({
    client: db,
    fetchApplication: async () => { fetchCalls += 1; return { ok: true }; },
    limit: 2,
    concurrency: 2,
    timeBudgetMs: 10,
    now: () => {
      const value = clock;
      clock += 100;
      return value;
    },
  });
  assert.equal(fetchCalls, 0);
  assert.equal(report.processed, 0);
  assert.equal(report.stoppedForTimeBudget, true);
  assert.equal(report.remainingUnattempted, 2);
  assert.equal(db.calls.filter(({ sql }) => sql.includes("status='running'")).length, 0);
});

test('lifecycle helpers detect meaningful field and resolved-status changes', () => {
  assert.deepEqual(lifecycleDelta({ status: 'Registered', decision_date: null }, { status: 'Decision-Made', decision_date: '2026-10-01' }), {
    status: 'Decision-Made',
    decision_date: '2026-10-01',
  });
  assert.equal(resolveSourceLifecycle({ status: 'Registered', decision_text: 'Grant Permission', decision_date: '2026-10-01' }), 'decision_made');
  assert.equal(resolveSourceLifecycle({ status: 'Withdrawn' }), 'withdrawn');
  assert.equal(resolveSourceLifecycle({ status: 'Further Information' }), 'further_information_requested');
});
