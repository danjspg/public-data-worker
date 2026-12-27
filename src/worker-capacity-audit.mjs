import pg from 'pg';

// Read-only worker Neon capacity audit. This script emits aggregate sizes,
// counts, growth buckets and object names only; it never prints table payloads,
// credentials, connection strings or application/user data.
const connectionString = process.env.WORKER_DATABASE_URL;
if (!connectionString) throw new Error('WORKER_DATABASE_URL is required');

const client = new pg.Client({
  connectionString,
  ssl: { rejectUnauthorized: false },
  application_name: 'openlist-capacity-audit',
  statement_timeout: 20000,
  query_timeout: 30000,
});

const safe = (value) => {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map(safe);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, safe(v)]));
  }
  return value;
};

async function q(sql, params = []) {
  const result = await client.query(sql, params);
  return safe(result.rows);
}

async function optional(name, fn) {
  try {
    return { ok: true, data: await fn() };
  } catch (error) {
    return { ok: false, error: `${name}: ${error.message}` };
  }
}

function capacityBand(percent) {
  if (!Number.isFinite(percent)) return 'unavailable';
  if (percent >= 85) return 'red';
  if (percent >= 70) return 'amber';
  return 'green';
}

async function collectNeonApiCapacity() {
  const apiKey = String(process.env.NEON_API_KEY || '').trim();
  const projectId = String(process.env.NEON_PROJECT_ID || '').trim();
  const organizationId = String(process.env.NEON_ORGANIZATION_ID || '').trim();
  if (!apiKey) {
    return {
      available: false,
      reason: 'neon_api_key_not_configured',
      detail: 'Configure the dedicated read-only NEON_API_KEY only in the protected neon-capacity-production environment for this workflow. No personal browser, cookie or OAuth-session fallback is permitted.',
    };
  }
  if (!projectId || !organizationId) {
    return { available: false, reason: 'neon_project_or_organization_id_not_configured' };
  }
  const headers = {
    authorization: `Bearer ${apiKey}`,
    accept: 'application/json',
    'user-agent': 'OpenList-Capacity-Audit/1.0',
  };
  const get = async (path) => {
    const response = await fetch(`https://console.neon.tech/api/v2${path}`, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) throw new Error(`Neon API HTTP ${response.status}`);
    return response.json();
  };
  try {
    const [projectBody, consumption, limitsBody] = await Promise.all([
      get(`/projects/${encodeURIComponent(projectId)}`),
      get(`/projects/${encodeURIComponent(projectId)}/consumption`),
      get(`/organizations/${encodeURIComponent(organizationId)}/limits`),
    ]);
    const project = projectBody.project || {};
    const limits = limitsBody.limits || {};
    const perProject = limits.per_project || {};
    const computeSeconds = Number(consumption.compute_time_seconds || 0);
    const computeLimitSeconds = Number(perProject.compute_time_seconds || 0);
    const storageBytes = Number(consumption.logical_size_for_root_bytes || project.data_storage_bytes_hour || 0);
    const storageLimitBytes = Number(project.branch_logical_size_limit_bytes || 0);
    const historyBytes = Number(consumption.pitr_history_size_for_root_bytes || 0);
    const networkBytes = Number(consumption.data_transfer_bytes || 0);
    const networkLimitBytes = Number(perProject.data_transfer_bytes || 0);
    const computePercent = computeLimitSeconds > 0 ? (computeSeconds / computeLimitSeconds) * 100 : NaN;
    const storagePercent = storageLimitBytes > 0 ? (storageBytes / storageLimitBytes) * 100 : NaN;
    const networkPercent = networkLimitBytes > 0 ? (networkBytes / networkLimitBytes) * 100 : NaN;
    const metrics = {
      compute: {
        usedCuHours: Math.round((computeSeconds / 3600) * 100) / 100,
        limitCuHours: Math.round((computeLimitSeconds / 3600) * 100) / 100,
        usedCuSeconds: computeSeconds,
        limitCuSeconds: computeLimitSeconds,
        percentUsed: Number.isFinite(computePercent) ? Math.round(computePercent * 100) / 100 : null,
        status: capacityBand(computePercent),
      },
      storage: {
        usedBytes: storageBytes,
        usedMiB: Math.round((storageBytes / (1024 * 1024)) * 100) / 100,
        limitBytes: storageLimitBytes,
        limitMiB: storageLimitBytes > 0 ? Math.round((storageLimitBytes / (1024 * 1024)) * 100) / 100 : null,
        percentUsed: Number.isFinite(storagePercent) ? Math.round(storagePercent * 100) / 100 : null,
        status: capacityBand(storagePercent),
      },
      history: {
        usedBytes: historyBytes,
        usedMiB: Math.round((historyBytes / (1024 * 1024)) * 100) / 100,
      },
      network: {
        usedBytes: networkBytes,
        usedDecaGigabytes: Math.round((networkBytes / 1_000_000_000) * 100) / 100,
        limitBytes: networkLimitBytes,
        limitDecaGigabytes: networkLimitBytes / 1_000_000_000,
        percentUsed: Number.isFinite(networkPercent) ? Math.round(networkPercent * 100) / 100 : null,
        status: capacityBand(networkPercent),
      },
    };
    const statuses = [metrics.compute.status, metrics.storage.status, metrics.network.status];
    const overallStatus = statuses.includes('red') ? 'red' : statuses.includes('amber') ? 'amber' : statuses.includes('unavailable') ? 'unavailable' : 'green';
    return {
      available: true,
      checkedAt: new Date().toISOString(),
      projectId,
      projectName: project.name || null,
      consumptionPeriodStart: project.consumption_period_start || null,
      consumptionPeriodEnd: project.consumption_period_end || null,
      thresholds: { green: '<70%', amber: '70-84.99%', red: '>=85%' },
      metrics,
      overallStatus,
      note: 'Read-only Neon API capacity metrics. Never use personal browser sessions or credentials; missing key means unavailable, not zero.',
    };
  } catch (error) {
    return { available: false, reason: 'neon_api_unavailable', error: String(error.message || error).slice(0, 200) };
  }
}

await client.connect();
try {
  const report = { generatedAt: new Date().toISOString() };

  report.server = await q(`
    select current_database() as database_name,
           current_schema() as current_schema,
           current_setting('server_version') as server_version,
           pg_database_size(current_database())::bigint as database_bytes,
           pg_size_pretty(pg_database_size(current_database())) as database_size,
           inet_server_addr()::text as server_addr,
           inet_server_port() as server_port,
           (select count(*)::int from pg_stat_activity) as connections_total,
           (select count(*)::int from pg_stat_activity where state = 'active') as connections_active,
           (select count(*)::int from pg_stat_activity where state = 'idle in transaction') as connections_idle_in_transaction,
           (select coalesce(max(extract(epoch from now() - query_start)), 0)::int from pg_stat_activity where state = 'active' and pid <> pg_backend_pid()) as longest_active_seconds
  `);

  report.uptime = await q(`
    select pg_postmaster_start_time() as postmaster_start_time,
           pg_conf_load_time() as config_load_time,
           now() - pg_postmaster_start_time() as postmaster_uptime
  `);

  report.neonSettings = await q(`
    select name, setting from pg_settings
    where name ilike '%neon%' or name ilike '%branch%' or name ilike '%project%'
    order by name limit 50
  `);

  report.databases = await q(`
    select datname,
           pg_database_size(oid)::bigint as bytes,
           pg_size_pretty(pg_database_size(oid)) as size,
           datistemplate, datallowconn
    from pg_database order by pg_database_size(oid) desc
  `);

  report.schemas = await q(`
    select n.nspname as schema_name,
           count(*) filter (where c.relkind in ('r','m','p'))::int as tables,
           count(*) filter (where c.relkind = 'i')::int as indexes,
           count(*) filter (where c.relkind in ('v','m'))::int as views,
           coalesce(sum(pg_total_relation_size(c.oid)), 0)::bigint as bytes
    from pg_namespace n
    left join pg_class c on c.relnamespace = n.oid
    where n.nspname not like 'pg_temp%' and n.nspname not like 'pg_toast%'
    group by n.nspname order by bytes desc, schema_name
  `);

  report.extensions = await q(`
    select e.extname, e.extversion, n.nspname as schema_name,
           pg_size_pretty(pg_total_relation_size(c.oid)) as spatial_ref_sys_size
    from pg_extension e
    join pg_namespace n on n.oid = e.extnamespace
    left join pg_class c on c.relnamespace = n.oid and c.relname = 'spatial_ref_sys'
    order by e.extname
  `);

  report.roles = await q(`
    select rolname, rolsuper, rolcreatedb, rolcreaterole, rolcanlogin
    from pg_roles where rolname not like 'pg_%' order by rolname
  `);

  report.relations = await q(`
    select n.nspname as schema_name, c.relname, c.relkind,
           pg_relation_size(c.oid)::bigint as heap_bytes,
           pg_indexes_size(c.oid)::bigint as index_bytes,
           pg_total_relation_size(c.oid)::bigint as total_bytes,
           pg_size_pretty(pg_total_relation_size(c.oid)) as total_size,
           coalesce(s.n_live_tup, 0)::bigint as estimated_live_rows,
           coalesce(s.n_dead_tup, 0)::bigint as estimated_dead_rows,
           s.n_mod_since_analyze,
           s.seq_scan, s.idx_scan,
           s.last_vacuum, s.last_autovacuum, s.last_analyze, s.last_autoanalyze
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    left join pg_stat_user_tables s on s.relid = c.oid
    where c.relkind in ('r','m','p')
      and n.nspname not in ('pg_catalog','information_schema','pg_toast')
    order by pg_total_relation_size(c.oid) desc
  `);

  const exactCounts = [];
  for (const rel of report.relations) {
    const ident = `"${rel.schema_name.replace(/"/g, '""')}"."${rel.relname.replace(/"/g, '""')}"`;
    const count = await optional(`count ${rel.schema_name}.${rel.relname}`, () =>
      q(`select count(*)::bigint as rows from ${ident}`));
    exactCounts.push({
      schema: rel.schema_name,
      relation: rel.relname,
      totalBytes: Number(rel.total_bytes),
      estimatedRows: Number(rel.estimated_live_rows),
      exactRows: count.ok ? Number(count.data[0].rows) : null,
      error: count.ok ? undefined : count.error,
    });
  }
  report.exactCounts = exactCounts;

  report.indexes = await q(`
    select n.nspname as schema_name, t.relname as table_name, i.relname as index_name,
           pg_relation_size(i.oid)::bigint as bytes,
           pg_size_pretty(pg_relation_size(i.oid)) as size,
           coalesce(ix.idx_scan, 0)::bigint as scans,
           coalesce(ix.idx_tup_read, 0)::bigint as tuples_read,
           pg_get_indexdef(i.oid) as definition
    from pg_class i
    join pg_namespace n on n.oid = i.relnamespace
    join pg_index x on x.indexrelid = i.oid
    join pg_class t on t.oid = x.indrelid
    left join pg_stat_user_indexes ix on ix.indexrelid = i.oid
    where i.relkind = 'i'
      and n.nspname not in ('pg_catalog','information_schema','pg_toast')
    order by pg_relation_size(i.oid) desc
    limit 120
  `);

  report.tablesAndColumns = await q(`
    select table_schema, table_name, column_name, data_type, is_nullable
    from information_schema.columns
    where table_schema = 'public'
    order by table_name, ordinal_position
  `);

  report.workItemsByType = await q(`
    select job_type,
           count(*)::bigint as rows,
           count(*) filter (where applied_at is not null)::bigint as applied_rows,
           count(*) filter (where applied_at is null)::bigint as unapplied_rows,
           count(*) filter (where status = 'pending')::bigint as pending_rows,
           count(*) filter (where status = 'running')::bigint as running_rows,
           count(*) filter (where status = 'completed')::bigint as completed_rows,
           count(*) filter (where status = 'failed')::bigint as failed_rows,
           coalesce(sum(pg_column_size(input)), 0)::bigint as input_bytes,
           coalesce(sum(pg_column_size(result)), 0)::bigint as result_bytes,
           coalesce(sum(pg_column_size(last_error)), 0)::bigint as error_bytes,
           max(pg_column_size(input))::int as max_input_bytes,
           max(pg_column_size(result))::int as max_result_bytes,
           min(created_at) as oldest_created,
           max(created_at) as newest_created,
           max(updated_at) as newest_updated,
           count(*) filter (where updated_at >= now() - interval '24 hours')::bigint as updated_24h,
           count(*) filter (where updated_at >= now() - interval '7 days')::bigint as updated_7d
    from work_items
    group by job_type
    order by sum(pg_column_size(input) + pg_column_size(result) + coalesce(pg_column_size(last_error), 0)) desc
  `);

  report.workItemsTotals = await q(`
    select count(*)::bigint as rows,
           count(*) filter (where job_type like 'agent_%')::bigint as agent_rows,
           count(*) filter (where job_type like 'planning_%' or job_type like 'active_%' or job_type like 'eplan_%')::bigint as planning_worker_rows,
           count(*) filter (where job_type like 'acp_%' or job_type like 'appeal%')::bigint as appeal_rows,
           count(*) filter (where job_type like 'ppr_%' or job_type like 'hyperlocal%' or job_type like 'commercial%' or job_type like 'procurement%')::bigint as other_data_rows,
           coalesce(sum(pg_column_size(input) + pg_column_size(result) + coalesce(pg_column_size(last_error), 0)), 0)::bigint as payload_bytes,
           coalesce(sum(case when job_type like 'agent_%' then pg_column_size(input) + pg_column_size(result) + coalesce(pg_column_size(last_error), 0) else 0 end), 0)::bigint as agent_payload_bytes,
           min(created_at) as oldest_created, max(created_at) as newest_created,
           min(updated_at) as oldest_updated, max(updated_at) as newest_updated
    from work_items
  `);

  report.workItemsLargeRows = await q(`
    select job_type, status,
           (pg_column_size(input) + pg_column_size(result) + coalesce(pg_column_size(last_error), 0))::int as row_bytes,
           pg_column_size(input)::int as input_bytes,
           pg_column_size(result)::int as result_bytes,
           created_at, updated_at
    from work_items
    order by (pg_column_size(input) + pg_column_size(result) + coalesce(pg_column_size(last_error), 0)) desc
    limit 30
  `);

  report.workItemsAge = await q(`
    select job_type,
           count(*) filter (where updated_at >= now() - interval '1 hour')::bigint as updated_1h,
           count(*) filter (where updated_at >= now() - interval '24 hours')::bigint as updated_24h,
           count(*) filter (where updated_at >= now() - interval '7 days')::bigint as updated_7d,
           count(*) filter (where updated_at < now() - interval '7 days')::bigint as older_7d,
           count(*) filter (where updated_at < now() - interval '30 days')::bigint as older_30d
    from work_items
    group by job_type
    order by updated_24h desc, count(*) desc
    limit 40
  `);

  report.relationLayout = await q(`
    select n.nspname as schema_name, c.relname,
           pg_relation_size(c.oid)::bigint as heap_bytes,
           case when c.reltoastrelid <> 0 then pg_relation_size(c.reltoastrelid) else 0 end::bigint as toast_bytes,
           pg_indexes_size(c.oid)::bigint as index_bytes,
           pg_total_relation_size(c.oid)::bigint as total_bytes,
           case when c.reltoastrelid <> 0 then t.relname else null end as toast_name,
           coalesce(ts.n_live_tup, 0)::bigint as toast_live_rows,
           coalesce(ts.n_dead_tup, 0)::bigint as toast_dead_rows,
           ts.last_autovacuum as toast_last_autovacuum,
           ts.last_vacuum as toast_last_vacuum
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    left join pg_class t on t.oid = c.reltoastrelid
    left join pg_stat_all_tables ts on ts.relid = c.reltoastrelid
    where c.relkind in ('r','m','p')
      and n.nspname = 'public'
    order by pg_total_relation_size(c.oid) desc
  `);

  report.workItemsLogicalPayload = await q(`
    select coalesce(job_type, '(unknown)') as job_type,
           count(*)::bigint as rows,
           count(*) filter (where result is not null)::bigint as result_rows,
           count(*) filter (where applied_at is not null)::bigint as applied_rows,
           count(*) filter (where applied_at is not null and applied_at < now() - interval '6 hours')::bigint as applied_older_6h,
           min(applied_at) as oldest_applied,
           max(applied_at) as newest_applied,
           coalesce(sum(octet_length(input::text)), 0)::bigint as input_text_bytes,
           coalesce(sum(octet_length(result::text)), 0)::bigint as result_text_bytes,
           coalesce(sum(octet_length(coalesce(last_error,''))), 0)::bigint as error_text_bytes,
           max(coalesce(octet_length(result::text), 0))::int as max_result_text_bytes
    from work_items
    group by job_type
    order by sum(octet_length(input::text)) + sum(coalesce(octet_length(result::text), 0)) + sum(octet_length(coalesce(last_error,''))) desc
  `);

  report.workItemsCompactionCandidates = await q(`
    select job_type, count(*)::bigint as candidates
    from work_items
    where applied_at is not null
      and applied_at < now() - interval '6 hours'
      and (result is not null or input <> '{}'::jsonb or last_error is not null)
      and coalesce(result->>'lifecycle_observation_compacted','false') != 'true'
    group by job_type order by candidates desc
  `);

  report.workItemsRecentGrowth = await q(`
    select date_trunc('day', created_at)::date as day,
           count(*)::bigint as rows,
           count(*) filter (where job_type like 'agent_%')::bigint as agent_rows,
           coalesce(sum(octet_length(result::text)), 0)::bigint as result_text_bytes,
           coalesce(sum(case when job_type like 'agent_%' then octet_length(result::text) else 0 end), 0)::bigint as agent_result_text_bytes
    from work_items
    where created_at >= now() - interval '14 days'
    group by 1 order by 1 desc
  `);

  report.planningProfessionalEvidence = await q(`
    select 'planning_professional_evidence' as table_name,
           count(*)::bigint as rows,
           count(distinct application_id)::bigint as distinct_applications,
           count(distinct application_id || ':' || role || ':' || raw_name_normalized || ':' || source_family)::bigint as distinct_keys,
           coalesce(sum(octet_length(coalesce(raw_name,'')) + octet_length(coalesce(raw_name_normalized,'')) + octet_length(coalesce(source_url,''))),0)::bigint as text_bytes,
           min(first_seen_at) as oldest_first_seen, max(first_seen_at) as newest_first_seen,
           min(last_seen_at) as oldest_last_seen, max(last_seen_at) as newest_last_seen
    from planning_professional_evidence
    union all
    select 'planning_professional_canonical_evidence',
           count(*)::bigint,
           count(distinct application_id)::bigint,
           count(distinct application_id || ':' || role || ':' || professional_key || ':' || source_family || ':' || raw_name)::bigint,
           coalesce(sum(octet_length(coalesce(professional_key,'')) + octet_length(coalesce(canonical_name,'')) + octet_length(coalesce(raw_name,''))),0)::bigint,
           min(first_seen_at), max(first_seen_at), min(last_seen_at), max(last_seen_at)
    from planning_professional_canonical_evidence
  `);

  report.changeEventsByType = await q(`
    select event_type,
           count(*)::bigint as rows,
           count(*) filter (where delivered_at is null)::bigint as undelivered,
           count(*) filter (where delivered_at is not null)::bigint as delivered,
           min(detected_at) as oldest_detected, max(detected_at) as newest_detected,
           min(delivered_at) as oldest_delivered, max(delivered_at) as newest_delivered
    from change_events group by event_type order by rows desc
  `);

  report.pprAppliedHashesByYear = await q(`
    select year, count(*)::bigint as rows, min(applied_at) as oldest_applied, max(applied_at) as newest_applied
    from ppr_applied_hashes group by year order by year
  `);

  report.sourceStatePrefixDetail = await q(`
    select split_part(source_key, ':', 1) as prefix,
           count(*)::bigint as rows,
           count(*) filter (where updated_at < now() - interval '30 days')::bigint as older_30d,
           count(*) filter (where updated_at < now() - interval '90 days')::bigint as older_90d,
           min(first_seen_at) as oldest_first_seen, max(first_seen_at) as newest_first_seen,
           min(last_seen_at) as oldest_last_seen, max(last_seen_at) as newest_last_seen,
           min(updated_at) as oldest_updated, max(updated_at) as newest_updated,
           coalesce(sum(octet_length(state::text)),0)::bigint as state_text_bytes
    from source_state group by 1 order by rows desc
  `);

  report.workerJobs = await q(`
    select split_part(job_key, ':', 1) as prefix,
           count(*)::int as rows,
           coalesce(sum(pg_column_size(cursor)), 0)::bigint as cursor_bytes,
           coalesce(sum(pg_column_size(last_error)), 0)::bigint as error_bytes,
           max(pg_column_size(cursor))::int as max_cursor_bytes,
           min(updated_at) as oldest_updated, max(updated_at) as newest_updated,
           count(*) filter (where last_status = 'failed')::int as failed_rows
    from worker_jobs group by 1 order by rows desc
  `);
  report.workerJobsGeoRows = await q(`
    select count(*)::int as rows,
           coalesce(sum(pg_column_size(cursor)), 0)::bigint as cursor_bytes,
           max(pg_column_size(cursor))::int as max_cursor_bytes,
           min(updated_at) as oldest_updated, max(updated_at) as newest_updated
    from worker_jobs where job_key like 'geo:%'
  `);

  report.sourceSyncState = await q(`
    select coalesce(job_family, '(null)') as job_family,
           count(*)::int as rows,
           coalesce(sum(pg_column_size(job_family) + pg_column_size(application_key) + coalesce(pg_column_size(metadata), 0)), 0)::bigint as payload_bytes,
           max(coalesce(pg_column_size(metadata), 0))::int as max_metadata_bytes,
           min(updated_at) as oldest_updated, max(updated_at) as newest_updated,
           count(*) filter (where updated_at < now() - interval '30 days')::int as older_30d
    from source_sync_state group by 1 order by payload_bytes desc
  `);
  report.sourceSyncStateTotals = await q(`
    select count(*)::int as rows,
           coalesce(sum(pg_column_size(job_family) + pg_column_size(application_key) + coalesce(pg_column_size(metadata), 0)), 0)::bigint as payload_bytes,
           min(updated_at) as oldest_updated, max(updated_at) as newest_updated,
           count(*) filter (where updated_at < now() - interval '30 days')::int as older_30d
    from source_sync_state
  `);

  report.sourceState = await q(`
    select split_part(source_key, ':', 1) as prefix,
           count(*)::int as rows,
           coalesce(sum(pg_column_size(state)), 0)::bigint as state_bytes,
           max(pg_column_size(state))::int as max_state_bytes,
           min(updated_at) as oldest_updated, max(updated_at) as newest_updated,
           count(*) filter (where updated_at < now() - interval '30 days')::int as older_30d
    from source_state group by 1 order by state_bytes desc
  `);
  report.sourceStateTotals = await q(`
    select count(*)::int as rows,
           coalesce(sum(pg_column_size(state)), 0)::bigint as state_bytes,
           min(updated_at) as oldest_updated, max(updated_at) as newest_updated
    from source_state
  `);

  report.changeEvents = await q(`
    select count(*)::bigint as rows,
           count(*) filter (where delivered_at is null)::bigint as undelivered,
           count(*) filter (where delivered_at is not null)::bigint as delivered,
           coalesce(sum(pg_column_size(before_state) + pg_column_size(after_state)), 0)::bigint as payload_bytes,
           min(detected_at) as oldest_detected, max(detected_at) as newest_detected,
           max(delivered_at) as newest_delivered
    from change_events
  `);

  report.pprAppliedHashes = await q(`
    select count(*)::bigint as rows,
           min(applied_at) as oldest_applied, max(applied_at) as newest_applied
    from ppr_applied_hashes
  `).catch((error) => ({ error: error.message }));

  report.pgStatStatements = await optional('pg_stat_statements', () => q(`
    select calls, rows, round(total_exec_time::numeric, 2) as total_ms,
           round(mean_exec_time::numeric, 2) as mean_ms,
           left(regexp_replace(query, '\\s+', ' ', 'g'), 160) as query_head
    from pg_stat_statements
    order by total_exec_time desc limit 20
  `));

  report.pgStatIo = await optional('pg_stat_io', () => q(`
    select backend_type, object, context, reads, writes, extends, evictions, reuses
    from pg_stat_io
    where reads + writes + extends > 0
    order by reads + writes + extends desc limit 30
  `));

  report.pgStatDatabase = await q(`
    select datname, numbackends, xact_commit, xact_rollback, blks_read, blks_hit,
           tup_returned, tup_fetched, tup_inserted, tup_updated, tup_deleted,
           temp_files, temp_bytes, deadlocks,
           stats_reset
    from pg_stat_database where datname = current_database()
  `);

  report.settings = await q(`
    select name, setting, unit from pg_settings
    where name in ('autovacuum','autovacuum_naptime','autovacuum_vacuum_scale_factor',
      'autovacuum_vacuum_threshold','max_connections','work_mem','maintenance_work_mem',
      'shared_buffers','effective_cache_size','statement_timeout','idle_in_transaction_session_timeout',
      'wal_level','max_wal_size','checkpoint_timeout','default_toast_compression')
    order by name
  `);

  report.neonFunctions = await q(`
    select n.nspname as schema_name, p.proname, pg_get_function_identity_arguments(p.oid) as args
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where (n.nspname like '%neon%' or p.proname ilike '%neon%')
      and n.nspname not in ('pg_catalog','information_schema')
    order by n.nspname, p.proname limit 100
  `);

  report.neonApi = await collectNeonApiCapacity();

  console.log('CAPACITY_AUDIT_JSON_BEGIN');
  console.log(JSON.stringify(report, null, 2));
  console.log('CAPACITY_AUDIT_JSON_END');
} finally {
  await client.end().catch(() => {});
}
