import { pathToFileURL } from 'node:url';
import { recoverStaleLeases } from './worker-platform.mjs';

export async function collectMaintenance(client, staleLeaseMinutes = 120) {
  const recovered = await recoverStaleLeases(client, staleLeaseMinutes);
  const {rows:queues}=await client.query(`
    select job_type,status,count(*)::int as count,
           count(*) filter(where applied_at is null)::int as unapplied,
           count(*) filter(where status='pending' and available_at<=now())::int as due_now,
           count(*) filter(where status='pending' and available_at>now())::int as deferred,
           count(*) filter(where status='pending' and attempts=0)::int as never_attempted,
           count(*) filter(where status='pending' and last_error is not null)::int as retrying,
           count(*) filter(where completed_at>=now()-interval '24 hours')::int as completed_last_24h,
           min(created_at) filter(where status='pending') as oldest_pending_created,
           min(available_at) filter(where status='pending' and applied_at is null) as oldest_available
    from work_items group by job_type,status order by job_type,status
  `);
  const {rows:dead}=await client.query(`
    select job_type,count(*)::int as count,min(updated_at) as oldest,max(updated_at) as newest
    from work_items
    where status='failed' and applied_at is null and coalesce(last_error,'') like 'dead_letter:%'
    group by job_type order by count(*) desc
  `);
  const {rows:health}=await client.query(`
    select source_key,state from source_state
    where source_key like 'health:%'
    order by greatest(coalesce((state->>'consecutive_failures')::int,0),coalesce((state->>'http_429')::int,0)) desc, source_key
    limit 50
  `);
  return {recoveredStaleLeases:recovered,queues,deadLetters:dead,sourceHealth:health};
}

async function main() {
  const connectionString = process.env.WORKER_DATABASE_URL;
  if (!connectionString) throw new Error('WORKER_DATABASE_URL is required');
  const { default: pg } = await import('pg');
  const { Client } = pg;
  const client = new Client({ connectionString, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    const report = await collectMaintenance(client, Number(process.env.STALE_LEASE_MINUTES || 120));
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
