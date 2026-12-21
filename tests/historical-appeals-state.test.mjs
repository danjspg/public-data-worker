import test from 'node:test';
import assert from 'node:assert/strict';
import { stageResult, upsertJob } from '../src/historical-appeals.mjs';

function cloneMap(map) {
  return new Map([...map].map(([key, value]) => [key, { fingerprint: value.fingerprint, state: JSON.parse(JSON.stringify(value.state)) }]));
}

function fakeStateClient() {
  const state = new Map();
  const events = [];
  const calls = [];
  let transaction = null;
  let failingEventInserts = 0;
  const client = {
    state,
    events,
    calls,
    failEventInserts(count = 1) {
      failingEventInserts += count;
    },
    async query(sql, args = []) {
      calls.push({ sql, args });
      if (sql === 'begin') {
        transaction = { state: cloneMap(state), events: JSON.parse(JSON.stringify(events)) };
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'commit') {
        transaction = null;
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'rollback') {
        if (transaction) {
          state.clear();
          for (const [key, value] of transaction.state) state.set(key, value);
          events.splice(0, events.length, ...transaction.events);
          transaction = null;
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith('select pg_advisory_xact_lock')) {
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith('select fingerprint, state from source_state')) {
        const row = state.get(args[0]);
        return { rows: row ? [{ fingerprint: row.fingerprint, state: row.state }] : [] };
      }
      if (sql.includes('insert into source_state')) {
        state.set(args[0], { fingerprint: args[1], state: JSON.parse(args[2]) });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('insert into change_events')) {
        if (failingEventInserts > 0) {
          failingEventInserts -= 1;
          throw new Error('simulated change_events failure');
        }
        events.push({ source_key: args[0], before: JSON.parse(args[1]), after: JSON.parse(args[2]) });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return client;
}

const row = { ABPCASEID: '502685', LINKABPWEB: 'https://www.pleanala.ie/en-ie/case/502685', DECIDED_ON: 1797206400000, UPDATED_ON: 1797206400000, CATEGORY: 'Appeals' };

test('historical appeals emit once for a newly discovered reference and never duplicate unchanged lookups', async () => {
  const client = fakeStateClient();
  assert.equal(await stageResult(client, row, 'found', 'PL06D.502685'), true);
  assert.equal(client.events.length, 1);
  assert.equal(client.events[0].source_key, 'appeal:502685');
  assert.equal(client.events[0].after.planning_authority_case_reference, 'PL06D.502685');
  assert.deepEqual(client.calls.slice(0, 3).map(({ sql }) => sql === 'begin' ? 'begin' : sql.startsWith('select pg_advisory_xact_lock') ? 'lock' : sql.startsWith('select fingerprint') ? 'select' : sql), ['begin', 'lock', 'select']);
  assert.equal(client.calls.some(({ sql }) => sql === 'commit'), true);

  assert.equal(await stageResult(client, row, 'found', 'PL06D.502685'), false);
  assert.equal(await stageResult(client, { ...row, UPDATED_ON: 1797206401000 }, 'found', 'PL06D.502685'), false);
  assert.equal(client.events.length, 1);
});

test('a transient lookup failure preserves a verified reference and cannot duplicate the event on recovery', async () => {
  const client = fakeStateClient();
  await stageResult(client, row, 'found', 'PL06D.502685');
  assert.equal(client.events.length, 1);

  const failed = await stageResult(client, row, 'failed', null, 'timeout');
  assert.equal(failed, false);
  assert.equal(client.state.get('appeal:502685').state.planning_authority_case_reference, 'PL06D.502685');
  assert.equal(client.state.get('appeal:502685').state.lookup_status, 'failed');

  const notFound = await stageResult(client, row, 'not_found');
  assert.equal(notFound, false);
  assert.equal(client.state.get('appeal:502685').state.planning_authority_case_reference, 'PL06D.502685');

  const recovered = await stageResult(client, row, 'found', 'PL06D.502685');
  assert.equal(recovered, false);
  assert.equal(client.events.length, 1);
  assert.equal(client.state.get('appeal:502685').state.lookup_status, 'found');
});

test('a corrected planning-authority reference emits one replacement event', async () => {
  const client = fakeStateClient();
  await stageResult(client, row, 'found', 'PL06D.502685');
  assert.equal(await stageResult(client, row, 'found', 'PL06D.502699'), true);
  assert.equal(client.events.length, 2);
  assert.equal(client.events[1].before.planning_authority_case_reference, 'PL06D.502685');
  assert.equal(client.events[1].after.planning_authority_case_reference, 'PL06D.502699');
});

test('state and change event staging is atomic and retry-safe after an event insert failure', async () => {
  const client = fakeStateClient();
  client.failEventInserts(1);
  await assert.rejects(() => stageResult(client, row, 'found', 'PL06D.502685'), /simulated change_events failure/);
  assert.equal(client.state.has('appeal:502685'), false);
  assert.equal(client.events.length, 0);
  assert.ok(client.calls.some(({ sql }) => sql === 'rollback'));
  assert.ok(!client.calls.some(({ sql }) => sql === 'commit'));

  assert.equal(await stageResult(client, row, 'found', 'PL06D.502685'), true);
  assert.equal(client.state.get('appeal:502685').state.planning_authority_case_reference, 'PL06D.502685');
  assert.equal(client.events.length, 1);
  assert.equal(await stageResult(client, row, 'found', 'PL06D.502685'), false);
  assert.equal(client.events.length, 1);
});

test('historical catch-up job updates always include the durable cursor', async () => {
  const calls = [];
  const client = {
    async query(sql, args = []) {
      calls.push({ sql, args });
      return { rows: [], rowCount: 1 };
    },
  };
  await upsertJob(client, { cursor: { offset: 300 }, lastStartedAt: '2026-12-21T00:00:00.000Z', status: 'running', error: null });
  assert.match(calls[0].sql, /on conflict \(job_key\) do update set/);
  assert.match(calls[0].sql, /cursor = excluded\.cursor/);
  assert.deepEqual(JSON.parse(calls[0].args[1]), { offset: 300 });
  assert.equal(calls[0].args[4], 'running');
});
