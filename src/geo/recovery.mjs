import crypto from 'node:crypto';

// Targeted storage recovery for the experimental worker-side geographic staging
// schema. This module intentionally only inspects/manages `geo` objects, the
// PostGIS extension, and `geo:*` checkpoint rows in `worker_jobs`. Operational
// tables and queues outside those scopes are never modified.

export const RECLAIM_CONFIRMATION = 'RECLAIM_GEO_STAGING_V1';
export const GEO_JOB_PREFIXES = ['geo:ingest:%', 'geo:precompute:%'];

const INTERNAL_SCHEMAS = ['pg_catalog', 'information_schema', 'pg_toast'];

export function assertReclaimConfirmation(value) {
  if (value !== RECLAIM_CONFIRMATION) {
    throw new Error(`reclaim_confirmation_required: pass confirmation exactly "${RECLAIM_CONFIRMATION}"`);
  }
}

export function buildProtectedDigest(rows) {
  const sorted = [...rows]
    .map((row) => `${row.schema_name}.${row.relation_name}`)
    .sort();
  return crypto.createHash('sha256').update(sorted.join('\n')).digest('hex');
}

export function buildProtectedSummary(rows) {
  const tables = rows.filter((row) => ['r', 'm', 'p'].includes(row.relkind));
  return {
    relation_count: rows.length,
    table_count: tables.length,
    total_bytes: rows.reduce((sum, row) => sum + Number(row.total_bytes || 0), 0),
    digest: buildProtectedDigest(rows),
  };
}

export function reclaimDecision(dependencies) {
  if (dependencies.geo_external_dependents?.length) {
    return {
      allowed: false,
      reason: 'geo_external_dependents_present',
      drop_geo: false,
      drop_postgis: false,
    };
  }
  return {
    allowed: true,
    reason: null,
    drop_geo: Boolean(dependencies.geo_schema_exists),
    drop_postgis: Boolean(dependencies.postgis_present) && !dependencies.postgis_external_dependents?.length,
    postgis_retained_reason: dependencies.postgis_present && dependencies.postgis_external_dependents?.length
      ? 'postgis_external_dependents_present'
      : null,
  };
}

function placeholders(prefix, values) {
  return values.map((_, index) => `${prefix}${index + 1}`);
}

async function collectDatabaseOverview(client) {
  const { rows } = await client.query(`
    select current_database() as database_name,
           current_setting('server_version') as server_version,
           pg_size_pretty(pg_database_size(current_database())) as database_size,
           pg_database_size(current_database())::bigint as database_bytes
  `);
  return rows[0];
}

async function collectSchemas(client) {
  const { rows } = await client.query(`
    select n.nspname as schema_name,
           pg_size_pretty(sum(pg_total_relation_size(c.oid))) as total_size,
           sum(pg_total_relation_size(c.oid))::bigint as total_bytes,
           count(*) filter (where c.relkind in ('r', 'm', 'p'))::int as table_count
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where c.relkind in ('r', 'm', 'p')
      and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
    group by n.nspname
    order by sum(pg_total_relation_size(c.oid)) desc, n.nspname
  `);
  return rows;
}

async function collectTopRelations(client, limit = 40) {
  const { rows } = await client.query(`
    select n.nspname as schema_name,
           c.relname as relation_name,
           c.relkind,
           pg_size_pretty(pg_relation_size(c.oid)) as table_size,
           pg_size_pretty(pg_indexes_size(c.oid)) as index_size,
           pg_size_pretty(pg_total_relation_size(c.oid)) as total_size,
           pg_total_relation_size(c.oid)::bigint as total_bytes,
           coalesce(s.n_live_tup, 0)::bigint as estimated_rows,
           coalesce(s.n_dead_tup, 0)::bigint as estimated_dead_rows,
           s.last_vacuum,
           s.last_autovacuum
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    left join pg_stat_user_tables s on s.relid = c.oid
    where c.relkind in ('r', 'm', 'p')
      and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast')
    order by pg_total_relation_size(c.oid) desc, n.nspname, c.relname
    limit $1
  `, [Math.max(1, Math.min(Number(limit) || 40, 200))]);
  return rows;
}

async function collectExtensions(client) {
  const { rows } = await client.query(`
    select e.extname, e.extversion, n.nspname as schema_name
    from pg_extension e
    join pg_namespace n on n.oid = e.extnamespace
    order by e.extname
  `);
  return rows;
}

async function collectProtectedRelations(client) {
  // Extension-owned objects (for example PostGIS spatial_ref_sys) are excluded:
  // they follow the extension lifecycle and are not operational OpenList state.
  const { rows } = await client.query(`
    select n.nspname as schema_name,
           c.relname as relation_name,
           c.relkind,
           pg_total_relation_size(c.oid)::bigint as total_bytes,
           coalesce(s.n_live_tup, 0)::bigint as estimated_rows
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    left join pg_stat_user_tables s on s.relid = c.oid
    where c.relkind in ('r', 'm', 'p', 'S', 'v', 'f')
      and n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast', 'geo')
      and not exists (
        select 1 from pg_depend d
        where d.classid = 'pg_class'::regclass::oid
          and d.objid = c.oid
          and d.deptype = 'e'
      )
    order by n.nspname, c.relname
    limit 500
  `);
  return rows;
}

async function collectDependencyReport(client) {
  const { rows: extensionRows } = await client.query(`
    select extname, extversion from pg_extension where extname = 'postgis'
  `);
  const postgis = extensionRows[0] || null;
  const { rows: schemaRows } = await client.query(`
    select oid from pg_namespace where nspname = 'geo'
  `);
  const geoExists = schemaRows.length > 0;

  const { rows: geoObjects } = geoExists
    ? await client.query(`
        select c.relkind, count(*)::int as count
        from pg_class c
        join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'geo'
        group by c.relkind
        order by c.relkind
      `)
    : { rows: [] };

  const { rows: geoDependents } = geoExists
    ? await client.query(`
        with geo_objects as (
          select 'pg_class'::regclass::oid as classid, c.oid as objid
          from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'geo'
          union all
          select 'pg_proc'::regclass::oid, p.oid
          from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'geo'
          union all
          select 'pg_type'::regclass::oid, t.oid
          from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname = 'geo'
          union all
          select 'pg_namespace'::regclass::oid, n.oid from pg_namespace n where n.nspname = 'geo'
        ), raw_dep as (
          select distinct d.classid, d.objid, d.objsubid
          from pg_depend d
          join geo_objects g on g.classid = d.refclassid and g.objid = d.refobjid
          where d.classid in (
            'pg_class'::regclass::oid, 'pg_proc'::regclass::oid,
            'pg_type'::regclass::oid, 'pg_rewrite'::regclass::oid
          )
            and not exists (
              select 1 from geo_objects g2 where g2.classid = d.classid and g2.objid = d.objid
            )
        ), external_dep as (
          select 'pg_class' as object_class, 'relation ' || n.nspname || '.' || c.relname as object_description
          from raw_dep r
          join pg_class c on r.classid = 'pg_class'::regclass::oid and c.oid = r.objid
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast', 'geo')
            and not exists (
              select 1 from pg_depend e
              where e.classid = 'pg_class'::regclass::oid and e.objid = c.oid and e.deptype = 'e'
            )
          union all
          select 'pg_proc', 'function ' || n.nspname || '.' || p.proname
          from raw_dep r
          join pg_proc p on r.classid = 'pg_proc'::regclass::oid and p.oid = r.objid
          join pg_namespace n on n.oid = p.pronamespace
          where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast', 'geo')
            and not exists (
              select 1 from pg_depend e
              where e.classid = 'pg_proc'::regclass::oid and e.objid = p.oid and e.deptype = 'e'
            )
          union all
          select 'pg_type', 'type ' || n.nspname || '.' || t.typname
          from raw_dep r
          join pg_type t on r.classid = 'pg_type'::regclass::oid and t.oid = r.objid
          join pg_namespace n on n.oid = t.typnamespace
          where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast', 'geo')
            and not exists (
              select 1 from pg_depend e
              where e.classid = 'pg_type'::regclass::oid and e.objid = t.oid and e.deptype = 'e'
            )
          union all
          select 'pg_rewrite', 'view ' || n.nspname || '.' || c.relname
          from raw_dep r
          join pg_rewrite rw on r.classid = 'pg_rewrite'::regclass::oid and rw.oid = r.objid
          join pg_class c on c.oid = rw.ev_class
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast', 'geo')
            and not exists (
              select 1 from pg_depend e
              where e.classid = 'pg_class'::regclass::oid and e.objid = c.oid and e.deptype = 'e'
            )
        )
        select distinct object_class, object_description
        from external_dep
        order by object_class, object_description
        limit 100
      `)
    : { rows: [] };

  const { rows: postgisDependents } = postgis
    ? await client.query(`
        with members as (
          select d.classid, d.objid
          from pg_depend d
          join pg_extension e on e.oid = d.refobjid
          where e.extname = 'postgis'
            and d.refclassid = 'pg_extension'::regclass::oid
            and d.deptype = 'e'
        ), raw_dep as (
          select distinct d.classid, d.objid, d.objsubid
          from pg_depend d
          join members m on m.classid = d.refclassid and m.objid = d.refobjid
          where d.classid in (
            'pg_class'::regclass::oid, 'pg_proc'::regclass::oid,
            'pg_type'::regclass::oid, 'pg_rewrite'::regclass::oid
          )
            and not exists (
              select 1 from members m2 where m2.classid = d.classid and m2.objid = d.objid
            )
        ), external_dep as (
          select 'pg_class' as object_class, 'relation ' || n.nspname || '.' || c.relname as object_description
          from raw_dep r
          join pg_class c on r.classid = 'pg_class'::regclass::oid and c.oid = r.objid
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast', 'geo')
            and not exists (
              select 1 from pg_depend e
              where e.classid = 'pg_class'::regclass::oid and e.objid = c.oid and e.deptype = 'e'
            )
          union all
          select 'pg_proc', 'function ' || n.nspname || '.' || p.proname
          from raw_dep r
          join pg_proc p on r.classid = 'pg_proc'::regclass::oid and p.oid = r.objid
          join pg_namespace n on n.oid = p.pronamespace
          where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast', 'geo')
            and not exists (
              select 1 from pg_depend e
              where e.classid = 'pg_proc'::regclass::oid and e.objid = p.oid and e.deptype = 'e'
            )
          union all
          select 'pg_type', 'type ' || n.nspname || '.' || t.typname
          from raw_dep r
          join pg_type t on r.classid = 'pg_type'::regclass::oid and t.oid = r.objid
          join pg_namespace n on n.oid = t.typnamespace
          where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast', 'geo')
            and not exists (
              select 1 from pg_depend e
              where e.classid = 'pg_type'::regclass::oid and e.objid = t.oid and e.deptype = 'e'
            )
          union all
          select 'pg_rewrite', 'view ' || n.nspname || '.' || c.relname
          from raw_dep r
          join pg_rewrite rw on r.classid = 'pg_rewrite'::regclass::oid and rw.oid = r.objid
          join pg_class c on c.oid = rw.ev_class
          join pg_namespace n on n.oid = c.relnamespace
          where n.nspname not in ('pg_catalog', 'information_schema', 'pg_toast', 'geo')
            and not exists (
              select 1 from pg_depend e
              where e.classid = 'pg_class'::regclass::oid and e.objid = c.oid and e.deptype = 'e'
            )
        )
        select distinct object_class, object_description
        from external_dep
        order by object_class, object_description
        limit 100
      `)
    : { rows: [] };

  const { rows: geoJobRows } = await client.query(`
    select job_key, last_status, updated_at
    from worker_jobs
    where ${GEO_JOB_PREFIXES.map((_, index) => `job_key like $${index + 1}`).join(' or ')}
    order by job_key
  `, GEO_JOB_PREFIXES);

  return {
    geo_schema_exists: geoExists,
    geo_schema_objects: geoObjects,
    geo_external_dependents: geoDependents,
    postgis_present: Boolean(postgis),
    postgis_version: postgis?.extversion || null,
    postgis_external_dependents: postgisDependents,
    geo_worker_job_rows: geoJobRows.length,
    geo_worker_job_keys: geoJobRows.map((row) => row.job_key),
  };
}

export async function collectStorageReport(client) {
  const database = await collectDatabaseOverview(client);
  const schemas = await collectSchemas(client);
  const relations = await collectTopRelations(client);
  const extensions = await collectExtensions(client);
  const dependencies = await collectDependencyReport(client);
  const protectedRelations = await collectProtectedRelations(client);
  return {
    command: 'storage-report',
    generated_at: new Date().toISOString(),
    worker_commit_sha: process.env.GITHUB_SHA || null,
    workflow_run_id: process.env.GITHUB_RUN_ID || null,
    database,
    schemas,
    extensions,
    dependencies,
    top_relations: relations,
    protected: {
      summary: buildProtectedSummary(protectedRelations),
      relations: protectedRelations,
    },
  };
}

export async function collectGeoManifest(client) {
  const database = await collectDatabaseOverview(client);
  const dependencies = await collectDependencyReport(client);
  const { rows: extensions } = await client.query(`
    select e.extname, e.extversion, n.nspname as schema_name
    from pg_extension e join pg_namespace n on n.oid = e.extnamespace order by e.extname
  `);
  const manifest = {
    command: 'manifest',
    generated_at: new Date().toISOString(),
    worker_commit_sha: process.env.GITHUB_SHA || null,
    workflow_run_id: process.env.GITHUB_RUN_ID || null,
    database,
    extensions,
    dependencies,
    initialised: false,
  };
  if (!dependencies.geo_schema_exists) return manifest;

  const { rows: datasetRows } = await client.query(`
    select d.dataset_id, d.title, d.publisher, d.licence, d.licence_url, d.licence_status,
           d.attribution, d.homepage_url, d.priority, d.category_group, d.coverage,
           d.coverage_notes, d.scope_note, d.caveat, d.source_type, d.source_url,
           d.source_crs, d.geometry_kind, d.enabled, d.status, d.refresh_cadence_days,
           d.refresh_policy, d.refresh_priority, d.simplify_tolerance_m, d.retention_snapshots,
           d.acceptance_reason, d.current_snapshot_id, d.last_checked_at, d.last_check_status,
           d.last_changed_at, d.last_success_at, d.last_source_fingerprint, d.next_check_at,
           d.metadata,
           s.snapshot_id as active_snapshot_id, s.source_version as active_source_version,
           s.source_fingerprint as active_source_fingerprint, s.content_hash as active_content_hash,
           s.accepted_count as active_accepted_count, s.rejected_count as active_rejected_count,
           s.repaired_count as active_repaired_count, s.duplicate_count as active_duplicate_count,
           s.storage_bytes as active_storage_bytes, s.completed_at as active_completed_at,
           s.metadata as active_snapshot_metadata
    from geo.datasets d
    left join geo.snapshots s on s.snapshot_id = d.current_snapshot_id
    order by d.refresh_priority, d.dataset_id
  `);
  const { rows: snapshots } = await client.query(`
    select snapshot_id, dataset_id, status, source_version, source_fingerprint, content_hash,
           source_feature_count, accepted_count, rejected_count, repaired_count, duplicate_count,
           storage_bytes, started_at, completed_at, runtime_ms, error, metadata
    from geo.snapshots
    order by dataset_id, started_at desc
  `);
  const { rows: runs } = await client.query(`
    select run_id, dataset_id, run_type, status, snapshot_id, started_at, completed_at,
           runtime_ms, summary, error
    from geo.runs
    order by run_id desc
    limit 200
  `);
  const { rows: quarantine } = await client.query(`
    select dataset_id, reason, count(*)::int as quarantined, max(created_at) as latest_at
    from geo.quarantine
    group by dataset_id, reason
    order by dataset_id, quarantined desc, reason
  `);
  const { rows: enrichmentRows } = await client.query(`
    select count(*)::int as rows from geo.enrichment_results
  `);
  const { rows: geoJobRows } = await client.query(`
    select job_key, cursor, last_started_at, last_completed_at, last_status, last_error, updated_at
    from worker_jobs
    where ${GEO_JOB_PREFIXES.map((_, index) => `job_key like $${index + 1}`).join(' or ')}
    order by job_key
  `, GEO_JOB_PREFIXES);
  const { rows: geoWorkItems } = await client.query(`
    select job_type, count(*)::int as rows
    from work_items
    where job_type like 'geo%'
    group by job_type
    order by job_type
  `);

  return {
    ...manifest,
    initialised: true,
    datasets: datasetRows,
    snapshots,
    runs,
    quarantine,
    enrichment_results_rows: enrichmentRows[0]?.rows ?? 0,
    worker_job_checkpoints: geoJobRows,
    work_items_geo_rows: geoWorkItems,
  };
}

export async function reclaimGeoSchema(client, { confirmation, log = () => {} } = {}) {
  assertReclaimConfirmation(confirmation);
  const before = await collectStorageReport(client);
  const decision = reclaimDecision(before.dependencies);
  if (!decision.allowed) {
    throw new Error(`reclaim_refused: ${decision.reason}`);
  }
  const manifestBefore = await collectGeoManifest(client);

  const result = {
    command: 'reclaim',
    started_at: new Date().toISOString(),
    worker_commit_sha: process.env.GITHUB_SHA || null,
    workflow_run_id: process.env.GITHUB_RUN_ID || null,
    confirmation: 'verified',
    decision,
    before: {
      database: before.database,
      dependencies: before.dependencies,
      schemas: before.schemas,
      top_relations: before.top_relations.slice(0, 15),
      protected: before.protected.summary,
    },
    manifest_snapshot: {
      generated_at: manifestBefore.generated_at,
      dataset_count: manifestBefore.datasets?.length ?? 0,
      snapshot_count: manifestBefore.snapshots?.length ?? 0,
      run_count: manifestBefore.runs?.length ?? 0,
      quarantine_reason_groups: manifestBefore.quarantine?.length ?? 0,
      enrichment_results_rows: manifestBefore.enrichment_results_rows ?? 0,
      worker_job_keys: manifestBefore.worker_job_checkpoints?.map((row) => row.job_key) ?? [],
      active_snapshots: (manifestBefore.datasets || []).map((row) => ({
        dataset_id: row.dataset_id,
        snapshot_id: row.active_snapshot_id,
        source_version: row.active_source_version,
        source_fingerprint: row.active_source_fingerprint,
        content_hash: row.active_content_hash,
        accepted_count: row.active_accepted_count,
        rejected_count: row.active_rejected_count,
        repaired_count: row.active_repaired_count,
        duplicate_count: row.active_duplicate_count,
      })),
    },
    actions: [],
  };

  await client.query('begin');
  try {
    if (decision.drop_geo) {
      await client.query('drop schema if exists geo cascade');
      result.actions.push({ name: 'drop_geo_schema_cascade', rows: null });
      log('Dropped isolated geo staging schema (cascade)');
    }
    if (decision.drop_postgis) {
      await client.query('drop extension if exists postgis');
      result.actions.push({ name: 'drop_postgis_extension', rows: null });
      log('Dropped unused PostGIS extension');
    } else if (before.dependencies.postgis_present) {
      result.actions.push({ name: 'retain_postgis_extension', reason: decision.postgis_retained_reason });
      log(`Retained PostGIS extension: ${decision.postgis_retained_reason}`);
    }
    const jobPrefixes = placeholders('$', GEO_JOB_PREFIXES);
    const jobWhere = GEO_JOB_PREFIXES.map((_, index) => `job_key like ${jobPrefixes[index]}`).join(' or ');
    const deletedJobs = await client.query(`delete from worker_jobs where ${jobWhere}`, GEO_JOB_PREFIXES);
    result.actions.push({ name: 'delete_geo_worker_job_checkpoints', rows: deletedJobs.rowCount ?? null });
    log(`Deleted ${deletedJobs.rowCount ?? 0} geo checkpoint row(s) from worker_jobs`);
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  }

  // Remove any small dead-tuple footprint from the targeted checkpoint deletes
  // without rewriting operational tables (no VACUUM FULL on shared tables).
  await client.query('vacuum (analyze) worker_jobs').catch((error) => {
    result.actions.push({ name: 'vacuum_worker_jobs', warning: String(error?.message || error).slice(0, 200) });
  });

  const after = await collectStorageReport(client);
  const protectedPreserved = before.protected.summary.digest === after.protected.summary.digest;
  result.finished_at = new Date().toISOString();
  result.after = {
    database: after.database,
    dependencies: after.dependencies,
    schemas: after.schemas,
    top_relations: after.top_relations.slice(0, 15),
    protected: after.protected.summary,
  };
  result.verification = {
    protected_objects_preserved: protectedPreserved,
    protected_digest_before: before.protected.summary.digest,
    protected_digest_after: after.protected.summary.digest,
    database_bytes_before: Number(before.database.database_bytes),
    database_bytes_after: Number(after.database.database_bytes),
    database_bytes_reclaimed: Number(before.database.database_bytes) - Number(after.database.database_bytes),
    database_size_before: before.database.database_size,
    database_size_after: after.database.database_size,
    geo_schema_present_after: after.dependencies.geo_schema_exists,
    postgis_present_after: after.dependencies.postgis_present,
    geo_worker_job_rows_after: after.dependencies.geo_worker_job_rows,
  };
  return result;
}
