import pg from 'pg';

// Narrow, confirmation-gated physical storage reclamation for the shared
// worker database. It never deletes rows or schema objects. It rewrites only
// the known high-churn work_items table (heap, TOAST and indexes) after the
// bounded payload compactor has reduced the live footprint.
const confirmation = process.argv.find((arg) => arg.startsWith('--confirm='))?.slice('--confirm='.length) || '';
const CONFIRMATION = 'RECLAIM_WORKER_CAPACITY_20261227';
const connectionString = process.env.WORKER_DATABASE_URL;
if (!connectionString) throw new Error('WORKER_DATABASE_URL is required');

const dryRun = confirmation !== CONFIRMATION;
const client = new pg.Client({
  connectionString,
  ssl: { rejectUnauthorized: false },
  application_name: 'openlist-capacity-repair',
  statement_timeout: 0,
  query_timeout: 0,
});

const safe = (value) => JSON.stringify(value, (_key, item) => (typeof item === 'bigint' ? item.toString() : item));

async function snapshot(label) {
  const { rows } = await client.query(`
    select current_database() as database_name,
           pg_database_size(current_database())::bigint as database_bytes,
           pg_total_relation_size('public.work_items'::regclass)::bigint as work_items_total_bytes,
           pg_relation_size('public.work_items'::regclass)::bigint as work_items_heap_bytes,
           pg_indexes_size('public.work_items'::regclass)::bigint as work_items_index_bytes,
           (select pg_relation_size(reltoastrelid) from pg_class where oid='public.work_items'::regclass)::bigint as work_items_toast_bytes,
           (select count(*)::bigint from work_items) as work_items_rows
  `);
  return { label, ...rows[0] };
}

await client.connect();
try {
  const before = await snapshot('before');
  console.log(safe({
    mode: dryRun ? 'dry_run' : 'apply',
    confirmationRequired: dryRun ? CONFIRMATION : undefined,
    before,
    plannedActions: [
      'SET statement_timeout=0 and lock_timeout=20s for this bounded maintenance session',
      'VACUUM (FULL, ANALYZE) public.work_items (rewrites heap, TOAST and indexes; no rows or schema changed)',
      'ANALYZE public schema tables',
      'Verify row count unchanged and report physical bytes recovered',
    ],
  }));
  if (dryRun) {
    process.exitCode = 0;
  } else {
    await client.query("set statement_timeout = 0");
    await client.query("set lock_timeout = '20s'");
    await client.query("set maintenance_work_mem = '128MB'");
    await client.query('vacuum (full, analyze) public.work_items');
    await client.query('analyze');
    const after = await snapshot('after');
    const result = {
      mode: 'apply',
      before,
      after,
      reclaimedBytes: Number(before.database_bytes) - Number(after.database_bytes),
      reclaimedWorkItemsBytes: Number(before.work_items_total_bytes) - Number(after.work_items_total_bytes),
      // The snapshot is taken just before VACUUM FULL acquires its exclusive
      // lock. A concurrent worker may insert a row between the snapshot and the
      // rewrite, so require no row loss (after >= before) rather than exact
      // equality; report the observed delta explicitly.
      rowsPreserved: Number(after.work_items_rows) >= Number(before.work_items_rows),
      rowDelta: Number(after.work_items_rows) - Number(before.work_items_rows),
    };
    console.log(safe(result));
    if (!result.rowsPreserved) {
      console.error('work_items row count decreased unexpectedly');
      process.exitCode = 1;
    }
  }
} finally {
  await client.end().catch(() => {});
}
