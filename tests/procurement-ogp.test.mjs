import test from 'node:test';
import assert from 'node:assert/strict';
import { OGP_CSV_URL, parseCsv, normalizeOgpRow } from '../src/procurement-common.mjs';
import { runProcurementOgp, setJob } from '../src/procurement-ogp.mjs';

function fakeClient({ cursors = {}, failOn = null } = {}) {
  const calls = [];
  let currentCursors = { ...cursors };
  return {
    calls,
    cursors: () => currentCursors,
    async query(sql, args = []) {
      calls.push({ sql, args });
      if (failOn && failOn(sql, args)) throw new Error('simulated database failure');
      if (sql.startsWith('select cursor from worker_jobs where job_key=$1')) {
        const cursor = currentCursors[args[0]];
        return { rows: cursor ? [{ cursor }] : [] };
      }
      if (sql.startsWith("select cursor from worker_jobs where job_key='procurement-ogp-backfill'")) {
        const cursor = currentCursors['procurement-ogp-backfill'];
        return { rows: cursor ? [{ cursor }] : [] };
      }
      if (sql.includes('insert into worker_jobs')) {
        currentCursors[args[0]] = JSON.parse(args[1]);
        return { rows: [], rowCount: 1 };
      }
      return { rows: [], rowCount: 1 };
    },
  };
}

test('OGP backfill failure preserves the previously durably saved row cursor', async () => {
  const client = fakeClient({ cursors: { 'procurement-ogp-backfill': { row: 42, row_count: 500, complete: false } } });
  await assert.rejects(
    () => runProcurementOgp({
      client,
      mode: 'backfill',
      fetchTextImpl: async () => { throw new Error('OGP download failed'); },
    }),
    /OGP download failed/,
  );
  const failedSave = client.calls.findLast(({ sql }) => sql.includes('insert into worker_jobs'));
  assert.equal(failedSave.args[0], 'procurement-ogp-backfill');
  assert.equal(failedSave.args[2], 'failed');
  assert.equal(failedSave.args[3], 'Error: OGP download failed');
  const saved = JSON.parse(failedSave.args[1]);
  assert.equal(saved.row, 42);
  assert.equal(saved.row_count, 500);
  assert.equal(saved.complete, false);
  assert.match(saved.failed_at, /^\d{4}-\d{2}-\d{2}T/);
});

test('OGP first-run failure still records a failed job instead of an empty cursor', async () => {
  const client = fakeClient();
  await assert.rejects(() => runProcurementOgp({
    client,
    mode: 'backfill',
    fetchTextImpl: async () => { throw new Error('offline'); },
  }), /offline/);
  const failedSave = client.calls.findLast(({ sql }) => sql.includes('insert into worker_jobs'));
  const saved = JSON.parse(failedSave.args[1]);
  assert.match(saved.failed_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(failedSave.args[2], 'failed');
});

function statefulOgpClient() {
  const sourceState = new Map();
  const workItems = new Map();
  const calls = [];
  const client = {
    async query(sql, args = []) {
      calls.push({ sql, args });
      if (sql === 'select source_key,fingerprint from source_state where source_key = any($1::text[])') {
        return { rows: args[0].filter((key) => sourceState.has(key)).map((key) => ({ source_key: key, fingerprint: sourceState.get(key) })) };
      }
      if (sql.includes('insert into source_state')) {
        sourceState.set(args[0], args[1]);
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('insert into work_items')) {
        const key = `${args[0]}:${args[1]}`;
        const next = args[3];
        const prior = workItems.get(key);
        if (!prior || prior.rawResult !== next) workItems.set(key, { rawResult: next, result: JSON.parse(next), appliedAt: null });
        return { rows: [], rowCount: 1 };
      }
      if (sql.includes('insert into worker_jobs')) return { rows: [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  };
  return { client, sourceState, workItems, calls };
}

test('OGP incremental run skips unchanged fingerprints and stages only changed records', async () => {
  const csv = [
    'Tender ID,Title,Publication Date,Buyer Name,Description,Awarded Value',
    'T1,First tender,2026-12-01,Buyer One,First description,100',
    'T2,Second tender,2026-12-02,Buyer Two,Second description,200',
  ].join('\n');
  const client = fakeClient();
  const priorFingerprint = normalizeOgpRow(parseCsv(csv)[0], 0).source_hash;
  const realQuery = client.query;
  client.query = async (sql, args = []) => {
    if (sql === 'select source_key,fingerprint from source_state where source_key = any($1::text[])') {
      client.calls.push({ sql, args });
      return { rows: [{ source_key: args[0][0], fingerprint: priorFingerprint }] };
    }
    return realQuery(sql, args);
  };
  const result = await runProcurementOgp({
    client,
    mode: 'incremental',
    recentDays: 210,
    now: new Date('2026-12-21T00:00:00Z'),
    fetchTextImpl: async (url) => {
      assert.equal(url, OGP_CSV_URL);
      return csv;
    },
  });
  assert.equal(result.mode, 'incremental');
  assert.equal(result.rows, 2);
  assert.equal(result.unchanged, 1);
  assert.equal(result.staged, 1);
  const staged = client.calls.filter(({ sql }) => sql.includes('insert into work_items'));
  assert.equal(staged.length, 1);
  assert.equal(staged[0].args[0], 'procurement_ogp_record');
  assert.match(staged[0].args[1], /^ogp:/);
});

test('OGP backfill advances cursor only after staging its bounded batch', async () => {
  const csv = [
    'Tender ID,Title,Publication Date,Buyer Name,Description,Awarded Value',
    ...Array.from({ length: 5 }, (_, i) => `T${i + 1},Tender ${i + 1},2026-12-0${i + 1},Buyer ${i + 1},Description ${i + 1},${100 + i}`),
  ].join('\n');
  const client = fakeClient({ cursors: { 'procurement-ogp-backfill': { row: 0 } } });
  const result = await runProcurementOgp({
    client,
    mode: 'backfill',
    batch: 2,
    fetchTextImpl: async () => csv,
  });
  assert.equal(result.start, 0);
  assert.equal(result.end, 2);
  assert.equal(result.staged, 2);
  const saves = client.calls.filter(({ sql }) => sql.includes('insert into worker_jobs'));
  assert.equal(JSON.parse(saves[0].args[1]).row, 0);
  assert.equal(saves[0].args[2], 'running');
  const saved = JSON.parse(saves[1].args[1]);
  assert.equal(saved.row, 2);
  assert.equal(saved.row_count, 5);
  assert.equal(saved.complete, false);
  assert.match(saved.file_hash, /^[a-f0-9]{64}$/);
  assert.equal(saves[1].args[2], 'ready');
});

test('setJob keeps timestamps and failure text in worker_jobs', async () => {
  const client = fakeClient();
  await setJob(client, 'procurement-ogp-test', { row: 10 }, 'failed', 'boom');
  const call = client.calls[0];
  assert.match(call.sql, /on conflict\(job_key\) do update/);
  assert.deepEqual(call.args, ['procurement-ogp-test', JSON.stringify({ row: 10 }), 'failed', 'boom']);
});

test('repeated OGP incremental runs are idempotent and only changed records reset applied_at', async () => {
  const { client, workItems } = statefulOgpClient();
  const base = [
    'Tender ID,Title,Publication Date,Buyer Name,Description,Awarded Value',
    'T1,First tender,2026-12-01,Buyer One,First description,100',
    'T2,Second tender,2026-12-02,Buyer Two,Second description,200',
  ].join('\n');
  const options = { client, mode: 'incremental', recentDays: 210, now: new Date('2026-12-21T00:00:00Z') };
  const first = await runProcurementOgp({ ...options, fetchTextImpl: async () => base });
  assert.equal(first.staged, 2);
  assert.equal(first.unchanged, 0);
  assert.equal(workItems.size, 2);
  for (const item of workItems.values()) item.appliedAt = 'applied';
  const second = await runProcurementOgp({ ...options, fetchTextImpl: async () => base });
  assert.equal(second.staged, 0);
  assert.equal(second.unchanged, 2);
  assert.equal(workItems.size, 2);
  for (const item of workItems.values()) assert.equal(item.appliedAt, 'applied');
  const changed = base.replace('First description', 'Updated first description');
  const third = await runProcurementOgp({ ...options, fetchTextImpl: async () => changed });
  assert.equal(third.staged, 1);
  assert.equal(third.unchanged, 1);
  const changedEntry = [...workItems.values()].find((entry) => entry.result.description === 'Updated first description');
  assert.ok(changedEntry);
  assert.equal(changedEntry.appliedAt, null);
  assert.equal([...workItems.values()].filter((entry) => entry.appliedAt === 'applied').length, 1);
});

test('OGP incremental batching drains every pending record without skipping older rows', async () => {
  const { client, workItems } = statefulOgpClient();
  const csv = [
    'Tender ID,Title,Publication Date,Buyer Name,Description,Awarded Value',
    ...Array.from({ length: 5 }, (_, i) => `T${i + 1},Tender ${i + 1},2026-12-0${i + 1},Buyer ${i + 1},Description ${i + 1},${100 + i}`),
  ].join('\n');
  const options = { client, mode: 'incremental', batch: 2, recentDays: 210, now: new Date('2026-12-21T00:00:00Z') };
  const first = await runProcurementOgp({ ...options, fetchTextImpl: async () => csv });
  assert.equal(first.staged, 2);
  assert.equal(first.unchanged, 0);
  const second = await runProcurementOgp({ ...options, fetchTextImpl: async () => csv });
  assert.equal(second.staged, 2);
  assert.equal(second.unchanged, 2);
  const third = await runProcurementOgp({ ...options, fetchTextImpl: async () => csv });
  assert.equal(third.staged, 1);
  assert.equal(third.unchanged, 4);
  assert.equal(workItems.size, 5);
  assert.deepEqual([...workItems.values()].map((entry) => entry.result.source_notice_id).sort(), ['T1', 'T2', 'T3', 'T4', 'T5']);
  const fourth = await runProcurementOgp({ ...options, fetchTextImpl: async () => csv });
  assert.equal(fourth.staged, 0);
  assert.equal(fourth.unchanged, 5);
});
