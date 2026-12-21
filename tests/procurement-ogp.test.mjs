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

test('OGP incremental run skips unchanged fingerprints and stages only changed records', async () => {
  const csv = [
    'Tender ID,Title,Publication Date,Buyer Name,Description,Awarded Value',
    'T1,First tender,2026-12-01,Buyer One,First description,100',
    'T2,Second tender,2026-12-02,Buyer Two,Second description,200',
  ].join('\n');
  const client = fakeClient();
  const priorFingerprint = normalizeOgpRow(parseCsv(csv)[0], 0).source_hash;
  let fingerprintLookups = 0;
  const realQuery = client.query;
  client.query = async (sql, args = []) => {
    if (sql === 'select fingerprint from source_state where source_key=$1') {
      client.calls.push({ sql, args });
      fingerprintLookups += 1;
      return { rows: fingerprintLookups === 1 ? [{ fingerprint: priorFingerprint }] : [] };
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
