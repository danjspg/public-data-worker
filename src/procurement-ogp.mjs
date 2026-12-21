import { pathToFileURL } from 'node:url';
import { OGP_CSV_URL, fetchText, parseCsv, normalizeOgpRow, stageProcurement, sha256 } from './procurement-common.mjs';

const MODE = (process.env.PROCUREMENT_OGP_MODE || 'backfill').toLowerCase();
const BATCH = Math.max(100, Math.min(Number(process.env.PROCUREMENT_OGP_BATCH || 1000), 5000));
const RECENT_DAYS = Math.max(60, Math.min(Number(process.env.PROCUREMENT_OGP_RECENT_DAYS || 210), 730));

function withStableKey(row, index) {
  return normalizeOgpRow(row, index);
}
export async function setJob(client, jobKey, cursor, status, error = null) {
  await client.query(`insert into worker_jobs(job_key,cursor,last_started_at,last_completed_at,last_status,last_error,updated_at)
    values($1,$2::jsonb,now(),case when $3 in ('ready','idle','failed') then now() else null end,$3,$4,now())
    on conflict(job_key) do update set cursor=excluded.cursor,last_started_at=excluded.last_started_at,
      last_completed_at=coalesce(excluded.last_completed_at,worker_jobs.last_completed_at),last_status=excluded.last_status,last_error=excluded.last_error,updated_at=now()`,
    [jobKey, JSON.stringify(cursor), status, error]);
}

export async function runProcurementOgp({
  client,
  fetchTextImpl = fetchText,
  mode = MODE,
  batch = BATCH,
  recentDays = RECENT_DAYS,
  now = new Date(),
} = {}) {
  mode = String(mode || 'backfill').toLowerCase();
  try {
    const text = await fetchTextImpl(OGP_CSV_URL, 120000);
    const fileHash = sha256(text);
    const rows = parseCsv(text);
    const headers = rows.length ? Object.keys(rows[0]) : [];
    let staged = 0, unchanged = 0, start = 0, end = 0;

    if (mode === 'incremental') {
      const cutoff = new Date(now);
      cutoff.setUTCDate(cutoff.getUTCDate() - recentDays);
      const cutoffText = cutoff.toISOString().slice(0, 10);
      const candidates = rows.map((row, index) => ({ row, index, record: withStableKey(row, index) }))
        .filter(({ record }) => {
          const latest = [record.publication_date, record.award_date].filter(Boolean).sort().at(-1) || '';
          return latest >= cutoffText;
        });
      const fingerprints = new Map();
      for (let offset = 0; offset < candidates.length; offset += 500) {
        const keys = candidates.slice(offset, offset + 500).map(({ record }) => `procurement:ogp:${record.source_record_key}`);
        const prior = await client.query('select source_key,fingerprint from source_state where source_key = any($1::text[])', [keys]);
        for (const row of prior.rows) fingerprints.set(row.source_key, row.fingerprint);
      }
      const pending = candidates.filter(({ record }) => fingerprints.get(`procurement:ogp:${record.source_record_key}`) !== record.source_hash);
      unchanged = candidates.length - pending.length;
      // Process a bounded batch of pending records, not a fixed slice of the
      // source file, so large recent windows eventually drain without skips.
      const batchCandidates = pending.slice(0, batch);
      for (const { record } of batchCandidates) {
        const stateKey = `procurement:ogp:${record.source_record_key}`;
        await stageProcurement(client, 'procurement_ogp_record', record);
        await client.query(`insert into source_state(source_key,fingerprint,state,first_seen_at,last_seen_at,updated_at)
          values($1,$2,$3::jsonb,now(),now(),now()) on conflict(source_key) do update set fingerprint=excluded.fingerprint,state=excluded.state,last_seen_at=now(),updated_at=now()`,
          [stateKey, record.source_hash, JSON.stringify({ publication_date: record.publication_date, award_date: record.award_date, source_record_key: record.source_record_key })]);
        staged += 1;
      }
      start = Math.max(0, rows.length - candidates.length); end = rows.length;
      await setJob(client, 'procurement-ogp-incremental', { file_hash: fileHash, row_count: rows.length, cutoff: cutoffText, candidates: candidates.length, pending: pending.length - staged }, 'ready');
    } else {
      const state = await client.query("select cursor from worker_jobs where job_key='procurement-ogp-backfill'");
      start = Math.max(0, Number(state.rows[0]?.cursor?.row || 0));
      if (start > rows.length) start = 0;
      end = Math.min(rows.length, start + batch);
      await setJob(client, 'procurement-ogp-backfill', { row: start, row_count: rows.length, file_hash: fileHash }, 'running');
      for (let index = start; index < end; index += 1) {
        await stageProcurement(client, 'procurement_ogp_record', withStableKey(rows[index], index));
        staged += 1;
      }
      await setJob(client, 'procurement-ogp-backfill', { row: end, row_count: rows.length, file_hash: fileHash, complete: end >= rows.length }, end >= rows.length ? 'idle' : 'ready');
    }

    await client.query(`insert into source_state(source_key,fingerprint,state,first_seen_at,last_seen_at,updated_at)
      values('procurement:ogp_etenders',$1,$2::jsonb,now(),now(),now()) on conflict(source_key) do update set fingerprint=excluded.fingerprint,state=excluded.state,last_seen_at=now(),updated_at=now()`,
      [fileHash, JSON.stringify({ source: 'ogp_etenders', mode, rows: rows.length, start, end, staged, unchanged, headers })]);
    return { mode, rows: rows.length, start, end, staged, unchanged, headers };
  } catch (error) {
    const jobKey = `procurement-ogp-${mode}`;
    const existing = await client.query('select cursor from worker_jobs where job_key=$1', [jobKey]).catch(() => ({ rows: [] }));
    const previous = existing.rows[0]?.cursor && typeof existing.rows[0].cursor === 'object' && !Array.isArray(existing.rows[0].cursor)
      ? existing.rows[0].cursor
      : {};
    await setJob(client, jobKey, { ...previous, failed_at: new Date().toISOString() }, 'failed', String(error).slice(0, 500)).catch(() => {});
    throw error;
  }
}

async function main() {
  const connectionString = process.env.WORKER_DATABASE_URL;
  if (!connectionString) throw new Error('WORKER_DATABASE_URL is required');
  const { default: pg } = await import('pg');
  const { Client } = pg;
  const client = new Client({ connectionString, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    const summary = await runProcurementOgp({ client });
    console.log(JSON.stringify(summary, null, 2));
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
