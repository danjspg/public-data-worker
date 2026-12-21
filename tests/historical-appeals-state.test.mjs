import test from 'node:test';
import assert from 'node:assert/strict';
import { stageResult, upsertJob } from '../src/historical-appeals.mjs';

function fakeStateClient() {
  const state = new Map();
  const events = [];
  const calls = [];
  return {
    state,
    events,
    calls,
    async query(sql, args = []) {
      calls.push({ sql, args });
      if (sql.startsWith('select fingerprint, state from source_state')) {
        const row = state.get(args[0]);
        return { rows: row ? [{ fingerprint: row.fingerprint, state: row.state }] : [] };
      }
      if (sql.includes('insert into source_state')) {
        state.set(args[0], { fingerprint: args[1], state: JSON.parse(args[2]) });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('insert into change_events')) {
        events.push({ source_key: args[0], before: JSON.parse(args[1]), after: JSON.parse(args[2]) });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
}

const row = { ABPCASEID: '502685', LINKABPWEB: 'https://www.pleanala.ie/en-ie/case/502685', DECIDED_ON: 1797206400000, UPDATED_ON: 1797206400000, CATEGORY: 'Appeals' };

test('historical appeals emit once for a newly discovered reference and never duplicate unchanged lookups', async () => {
  const client = fakeStateClient();
  assert.equal(await stageResult(client, row, 'found', 'PL06D.502685'), true);
  assert.equal(client.events.length, 1);
  assert.equal(client.events[0].source_key, 'appeal:502685');
  assert.equal(client.events[0].after.planning_authority_case_reference, 'PL06D.502685');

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
