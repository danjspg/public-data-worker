import test from 'node:test';
import assert from 'node:assert/strict';
import { runHistoricalAppeals } from '../src/historical-appeals.mjs';

const JOB_KEY = 'historical-appeal-reference-catchup';

function cloneMap(map) {
  return new Map([...map].map(([key, value]) => [key, { fingerprint: value.fingerprint, state: JSON.parse(JSON.stringify(value.state)) }]));
}

function fakeWorkerClient({ job = null, failEventInserts = 0 } = {}) {
  const sourceState = new Map();
  const events = [];
  const jobs = new Map();
  const calls = [];
  let transaction = null;
  let eventFailures = failEventInserts;
  if (job) jobs.set(JOB_KEY, { cursor: job.cursor, lastStatus: job.last_status ?? null });
  const client = {
    async query(sql, args = []) {
      calls.push({ sql, args });
      if (sql === 'begin') {
        transaction = { state: cloneMap(sourceState), events: JSON.parse(JSON.stringify(events)) };
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'commit') {
        transaction = null;
        return { rows: [], rowCount: 0 };
      }
      if (sql === 'rollback') {
        if (transaction) {
          sourceState.clear();
          for (const [key, value] of transaction.state) sourceState.set(key, value);
          events.splice(0, events.length, ...transaction.events);
          transaction = null;
        }
        return { rows: [], rowCount: 0 };
      }
      if (sql.startsWith('select pg_advisory_xact_lock')) return { rows: [], rowCount: 0 };
      if (sql.startsWith('select fingerprint, state from source_state')) {
        const row = sourceState.get(args[0]);
        return { rows: row ? [{ fingerprint: row.fingerprint, state: row.state }] : [] };
      }
      if (sql.includes('insert into source_state')) {
        sourceState.set(args[0], { fingerprint: args[1], state: JSON.parse(args[2]) });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('insert into change_events')) {
        if (eventFailures > 0) {
          eventFailures -= 1;
          throw new Error('simulated change_events failure');
        }
        events.push({ source_key: args[0], before: JSON.parse(args[1]), after: JSON.parse(args[2]) });
        return { rows: [], rowCount: 1 };
      }
      if (sql.startsWith('select cursor, last_status from worker_jobs')) {
        const row = jobs.get(args[0]);
        return { rows: row ? [{ cursor: row.cursor, last_status: row.lastStatus }] : [] };
      }
      if (sql.includes('insert into worker_jobs')) {
        const existing = jobs.get(args[0]) || {};
        jobs.set(args[0], {
          cursor: JSON.parse(args[1]),
          lastStartedAt: args[2] ?? existing.lastStartedAt ?? null,
          lastCompletedAt: args[3] ?? existing.lastCompletedAt ?? null,
          lastStatus: args[4] ?? existing.lastStatus ?? null,
          lastError: args[5] ?? null,
        });
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  return { client, sourceState, events, jobs, calls };
}

const feature = (id, overrides = {}) => ({
  attributes: {
    ABPCASEID: String(id),
    LINKABPWEB: `https://www.pleanala.ie/en-ie/case/${id}`,
    DECIDED_ON: 1797206400000,
    UPDATED_ON: 1797206400000,
    CATEGORY: 'Appeals',
    ...overrides,
  },
});
const page = (reference) => `<table><tr><td>Planning Authority Case Reference</td><td>${reference}</td></tr></table>`;

test('manual reset clears the saved offset and retry queue and restarts the scan at zero', async () => {
  const db = fakeWorkerClient({
    job: {
      cursor: { offset: 900, retry: [{ row: feature(500001).attributes, attempts: 2 }] },
      last_status: 'complete',
    },
  });
  const offsets = [];
  const report = await runHistoricalAppeals({
    client: db.client,
    reset: true,
    batchSize: 450,
    lookupDelayMs: 0,
    fetchSourceBatchImpl: async (offset) => { offsets.push(offset); return [feature(500700)]; },
    fetchHtmlImpl: async () => page('PL06D.500700'),
    sleepImpl: async () => {},
    now: () => new Date('2026-12-21T00:00:00Z'),
    logger: { warn() {} },
  });
  assert.deepEqual(offsets, [0]);
  assert.equal(report.offset, 0);
  assert.equal(report.nextOffset, 1);
  assert.equal(report.complete, true);
  assert.equal(report.pendingRetries, 0);
  assert.equal(report.stagedEvents, 1);
  const saves = db.calls.filter(({ sql }) => sql.includes('insert into worker_jobs'));
  const running = JSON.parse(saves[0].args[1]);
  assert.equal(running.offset, 0);
  assert.deepEqual(running.retry, []);
  assert.equal(db.jobs.get(JOB_KEY).cursor.offset, 1);
  assert.deepEqual(db.jobs.get(JOB_KEY).cursor.retry, []);
  assert.equal(db.jobs.get(JOB_KEY).lastStatus, 'complete');
  assert.equal(db.events.length, 1);
});

test('a transient failed lookup is automatically retried and emits its alert exactly once', async () => {
  const db = fakeWorkerClient();
  const lookupCalls = new Map();
  const htmlByUrl = new Map([
    ['https://www.pleanala.ie/en-ie/case/501001', page('PL06D.501001')],
    ['https://www.pleanala.ie/en-ie/case/501002', page('PL06D.501002')],
  ]);
  const fetchHtmlImpl = async (url) => {
    lookupCalls.set(url, (lookupCalls.get(url) || 0) + 1);
    if (url.endsWith('/501002') && lookupCalls.get(url) === 1) throw new Error('timeout');
    return htmlByUrl.get(url);
  };
  const offsets = [];
  const options = {
    client: db.client,
    batchSize: 5,
    lookupDelayMs: 0,
    maxLookupAttempts: 3,
    fetchSourceBatchImpl: async (offset) => {
      offsets.push(offset);
      return offset === 0 ? [feature(501001), feature(501002)] : [];
    },
    fetchHtmlImpl,
    sleepImpl: async () => {},
    now: () => new Date('2026-12-21T00:00:00Z'),
    logger: { warn() {} },
  };
  const first = await runHistoricalAppeals(options);
  assert.equal(first.found, 1);
  assert.equal(first.failed, 1);
  assert.equal(first.complete, false);
  assert.equal(first.status, 'ready');
  assert.equal(first.pendingRetries, 1);
  assert.equal(db.events.length, 1);
  let saved = db.jobs.get(JOB_KEY);
  assert.equal(saved.lastStatus, 'ready');
  assert.equal(saved.cursor.offset, 2);
  assert.equal(saved.cursor.retry.length, 1);
  assert.equal(saved.cursor.retry[0].row.ABPCASEID, '501002');
  assert.equal(saved.cursor.retry[0].attempts, 1);
  assert.match(saved.lastError, /queued for automatic retry/);

  const second = await runHistoricalAppeals(options);
  assert.deepEqual(offsets, [0, 2]);
  assert.equal(second.offset, 2);
  assert.equal(second.retried, 1);
  assert.equal(second.retrySucceeded, 1);
  assert.equal(second.found, 1);
  assert.equal(second.complete, true);
  assert.equal(second.status, 'complete');
  assert.equal(second.pendingRetries, 0);
  assert.equal(db.events.length, 2);
  assert.equal(db.events[0].source_key, 'appeal:501001');
  assert.equal(db.events[1].source_key, 'appeal:501002');
  assert.equal(lookupCalls.get('https://www.pleanala.ie/en-ie/case/501002'), 2);
  saved = db.jobs.get(JOB_KEY);
  assert.equal(saved.lastStatus, 'complete');
  assert.deepEqual(saved.cursor.retry, []);
  assert.equal(saved.cursor.offset, 2);
});

test('automatic retries are bounded per run and stop after the attempt limit', async () => {
  const db = fakeWorkerClient();
  const lookupCalls = new Map();
  const fetchHtmlImpl = async (url) => {
    lookupCalls.set(url, (lookupCalls.get(url) || 0) + 1);
    throw new Error('source still unavailable');
  };
  const options = {
    client: db.client,
    batchSize: 5,
    lookupDelayMs: 0,
    maxLookupAttempts: 2,
    retryLimitPerRun: 1,
    fetchSourceBatchImpl: async (offset) => offset === 0 ? [feature(502001), feature(502002)] : [],
    fetchHtmlImpl,
    sleepImpl: async () => {},
    now: () => new Date('2026-12-21T00:00:00Z'),
    logger: { warn() {} },
  };
  const first = await runHistoricalAppeals(options);
  assert.equal(first.failed, 2);
  assert.equal(first.pendingRetries, 2);
  assert.equal(first.status, 'ready');

  const second = await runHistoricalAppeals(options);
  assert.equal(second.retried, 1);
  assert.equal(second.retryFailed, 1);
  assert.equal(second.retryExhausted, 1);
  assert.equal(second.pendingRetries, 1);
  assert.equal(second.status, 'ready');
  assert.equal(lookupCalls.get('https://www.pleanala.ie/en-ie/case/502001'), 2);
  assert.equal(lookupCalls.get('https://www.pleanala.ie/en-ie/case/502002'), 1);

  const third = await runHistoricalAppeals(options);
  assert.equal(third.retried, 1);
  assert.equal(third.retryExhausted, 1);
  assert.equal(third.pendingRetries, 0);
  assert.equal(third.complete, true);
  assert.equal(third.status, 'complete');
  assert.equal(lookupCalls.get('https://www.pleanala.ie/en-ie/case/502002'), 2);

  const fourth = await runHistoricalAppeals(options);
  assert.equal(fourth.status, 'complete');
  assert.equal(fourth.message, 'Historical catch-up already completed. Set RESET_WORKER_CURSOR=true to rescan.');
  assert.equal(lookupCalls.get('https://www.pleanala.ie/en-ie/case/502001'), 2);
  assert.equal(db.events.length, 0);
});

test('a full automatic retry queue pauses new scanning until retries drain', async () => {
  const db = fakeWorkerClient();
  const offsets = [];
  const options = {
    client: db.client,
    batchSize: 5,
    lookupDelayMs: 0,
    maxLookupAttempts: 3,
    retryLimitPerRun: 1,
    retryQueueLimit: 2,
    fetchSourceBatchImpl: async (offset) => {
      offsets.push(offset);
      return offset === 0 ? [feature(504001), feature(504002)] : [];
    },
    fetchHtmlImpl: async () => { throw new Error('source unavailable'); },
    sleepImpl: async () => {},
    now: () => new Date('2026-12-21T00:00:00Z'),
    logger: { warn() {} },
  };
  const first = await runHistoricalAppeals(options);
  assert.equal(first.scanPausedForRetries, false);
  assert.equal(first.pendingRetries, 2);
  assert.deepEqual(offsets, [0]);

  const second = await runHistoricalAppeals(options);
  assert.equal(second.scanPausedForRetries, true);
  assert.equal(second.attempted, 0);
  assert.equal(second.offset, 2);
  assert.equal(second.nextOffset, 2);
  assert.deepEqual(offsets, [0]);
  assert.equal(second.status, 'ready');
});

test('a staging database error aborts without advancing the cursor and retries without duplicate alerts', async () => {
  const db = fakeWorkerClient({
    job: { cursor: { offset: 10 }, last_status: 'ready' },
    failEventInserts: 1,
  });
  const options = {
    client: db.client,
    batchSize: 50,
    lookupDelayMs: 0,
    fetchSourceBatchImpl: async (offset) => offset === 10 ? [feature(503001)] : [],
    fetchHtmlImpl: async () => page('PL06D.503001'),
    sleepImpl: async () => {},
    now: () => new Date('2026-12-21T00:00:00Z'),
    logger: { warn() {} },
  };
  await assert.rejects(() => runHistoricalAppeals(options), /simulated change_events failure/);
  assert.equal(db.jobs.get(JOB_KEY).lastStatus, 'failed');
  assert.equal(db.jobs.get(JOB_KEY).cursor.offset, 10);
  assert.equal(db.events.length, 0);
  assert.equal(db.sourceState.has('appeal:503001'), false);

  const recovered = await runHistoricalAppeals(options);
  assert.equal(recovered.status, 'complete');
  assert.equal(recovered.nextOffset, 11);
  assert.equal(recovered.stagedEvents, 1);
  assert.equal(db.events.length, 1);
  assert.equal(db.jobs.get(JOB_KEY).cursor.offset, 11);
});
