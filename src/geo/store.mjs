import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import pg from 'pg';
import { refreshDueAt } from './config.mjs';
import { assertWorkerStorageAdmission } from '../worker-storage-admission.mjs';
import { assertNoCanonicalPlanningGeometryDuplication } from '../planning-site-geometry-contract.mjs';

const { Client } = pg;
const SQL_DIR = fileURLToPath(new URL('../../sql/geo/', import.meta.url));

export function createWorkerClient(connectionString = process.env.WORKER_DATABASE_URL) {
  if (!connectionString) throw new Error('WORKER_DATABASE_URL is required');
  const local = /^postgres(?:ql)?:\/\/[^\s]*@(?:localhost|127\.0\.0\.1)(?::|\/)/i.test(connectionString) || /[?&]sslmode=disable(?:&|$)/i.test(connectionString);
  return new Client({
    connectionString,
    ...(local ? {} : { ssl: { rejectUnauthorized: false } }),
    connectionTimeoutMillis: 15_000,
  });
}

export function redactError(error) {
  const raw = String(error?.message || error || 'unknown_error');
  return raw
    .replace(/postgres(?:ql)?:\/\/[^\s"']+/gi, '[redacted-database-url]')
    .replace(/password=[^\s&"']+/gi, 'password=[redacted]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/g, 'Bearer [redacted]')
    .slice(0, 500);
}

export async function runMigrations(client, { log = () => {} } = {}) {
  const files = (await readdir(SQL_DIR)).filter((name) => name.endsWith('.sql')).sort();
  for (const file of files) {
    const sql = await readFile(join(SQL_DIR, file), 'utf8');
    log(`Applying sql/geo/${file}`);
    await client.query('begin');
    try {
      await client.query(sql);
      await client.query('commit');
    } catch (error) {
      await client.query('rollback').catch(() => {});
      throw error;
    }
  }
  return files;
}

function sourceUrlFor(dataset) {
  if (dataset.sourceType === 'arcgis') return `${dataset.serviceUrl}/${dataset.layerId ?? ''}`.replace(/\/$/, '');
  return dataset.sourceUrl || dataset.endpoint || null;
}

export async function upsertDataset(client, dataset) {
  assertNoCanonicalPlanningGeometryDuplication(dataset);
  const params = [
    dataset.id,
    dataset.title,
    dataset.publisher,
    dataset.licence,
    dataset.licenceUrl || null,
    dataset.licenceStatus || (dataset.enabled ? 'approved' : 'deferred'),
    dataset.attribution,
    dataset.homepageUrl || null,
    dataset.priority || 'P1',
    dataset.categoryGroup || 'other',
    dataset.coverage || 'national',
    dataset.coverageNotes || null,
    dataset.scopeNote || null,
    dataset.caveat || null,
    dataset.sourceType || 'arcgis',
    sourceUrlFor(dataset),
    Number(dataset.sourceCrs || 2157),
    dataset.geometryKind || 'polygon',
    Boolean(dataset.enabled),
    dataset.enabled ? 'active' : (dataset.licenceStatus === 'blocked' ? 'blocked' : 'deferred'),
    Number(dataset.refreshCadenceDays || 180),
    dataset.refreshPolicy || 'cadence',
    Number(dataset.refreshPriority || 100),
    dataset.simplifyToleranceM ?? null,
    Number(dataset.retentionSnapshots || 1),
    dataset.acceptanceReason || null,
    JSON.stringify({
      keyFields: dataset.keyFields || [],
      nameFields: dataset.nameFields || [],
      categoryField: dataset.categoryField || null,
      constantCategory: dataset.constantCategory || null,
      attributeFields: dataset.attributeFields ?? null,
      ephemeralOnly: Boolean(dataset.ephemeralOnly),
      dateFields: dataset.dateFields || [],
      pageSize: dataset.pageSize || 1000,
      oidField: dataset.oidField || 'OBJECTID',
    }),
  ];
  await client.query(`
    insert into geo.datasets (
      dataset_id, title, publisher, licence, licence_url, licence_status, attribution, homepage_url,
      priority, category_group, coverage, coverage_notes, scope_note, caveat, source_type, source_url,
      source_crs, geometry_kind, enabled, status, refresh_cadence_days, refresh_policy, refresh_priority,
      simplify_tolerance_m, retention_snapshots, acceptance_reason, metadata
    ) values (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27::jsonb
    )
    on conflict (dataset_id) do update set
      title=excluded.title, publisher=excluded.publisher, licence=excluded.licence, licence_url=excluded.licence_url,
      licence_status=excluded.licence_status, attribution=excluded.attribution, homepage_url=excluded.homepage_url,
      priority=excluded.priority, category_group=excluded.category_group, coverage=excluded.coverage,
      coverage_notes=excluded.coverage_notes, scope_note=excluded.scope_note, caveat=excluded.caveat,
      source_type=excluded.source_type, source_url=excluded.source_url, source_crs=excluded.source_crs,
      geometry_kind=excluded.geometry_kind, enabled=excluded.enabled,
      status=case when geo.datasets.current_snapshot_id is null then excluded.status else geo.datasets.status end,
      refresh_cadence_days=excluded.refresh_cadence_days, refresh_policy=excluded.refresh_policy,
      refresh_priority=excluded.refresh_priority, simplify_tolerance_m=excluded.simplify_tolerance_m,
      retention_snapshots=excluded.retention_snapshots, acceptance_reason=excluded.acceptance_reason,
      metadata=excluded.metadata, updated_at=now()
  `, params);
}

export async function syncDatasetRegistry(client, datasets) {
  for (const dataset of datasets) await upsertDataset(client, dataset);
}

export async function getDataset(client, datasetId) {
  const { rows } = await client.query('select * from geo.datasets where dataset_id=$1', [datasetId]);
  return rows[0] || null;
}

export async function listDatasets(client) {
  const { rows } = await client.query('select * from geo.datasets order by refresh_priority asc, dataset_id asc');
  return rows;
}

export async function startRun(client, { datasetId = null, runType = 'ingest', snapshotId = null, summary = {} }) {
  const { rows } = await client.query(`
    insert into geo.runs (dataset_id, run_type, status, snapshot_id, summary)
    values ($1,$2,'running',$3,$4::jsonb) returning run_id
  `, [datasetId, runType, snapshotId, JSON.stringify(summary)]);
  return rows[0].run_id;
}

export async function finishRun(client, runId, { status, snapshotId = null, summary = {}, error = null, startedAtMs = null }) {
  const runtimeMs = startedAtMs ? Math.max(0, Date.now() - startedAtMs) : null;
  await client.query(`
    update geo.runs set status=$2, snapshot_id=coalesce($3,snapshot_id), completed_at=now(),
      runtime_ms=coalesce($4,runtime_ms), summary=$5::jsonb, error=$6 where run_id=$1
  `, [runId, status, snapshotId, runtimeMs, JSON.stringify(summary), error ? redactError(error) : null]);
}

export async function readJobCursor(client, jobKey) {
  const { rows } = await client.query('select cursor, last_status, updated_at from worker_jobs where job_key=$1', [jobKey]);
  return rows[0] || null;
}

export async function writeJobCursor(client, jobKey, cursor, status = 'in_progress', error = null, completed = false) {
  await client.query(`
    insert into worker_jobs (job_key, cursor, last_started_at, last_completed_at, last_status, last_error, updated_at)
    values ($1,$2::jsonb,now(), case when $5 then now() else null end, $3, $4, now())
    on conflict (job_key) do update set
      cursor=excluded.cursor,
      last_started_at=coalesce(worker_jobs.last_started_at, now()),
      last_completed_at=case when $5 then now() else worker_jobs.last_completed_at end,
      last_status=excluded.last_status, last_error=excluded.last_error, updated_at=now()
  `, [jobKey, JSON.stringify(cursor), status, error ? redactError(error) : null, completed]);
}

export async function createSnapshot(client, dataset, { sourceVersion, sourceFingerprint, sourceFeatureCount, metadata = {} }) {
  const snapshotId = crypto.randomUUID();
  await client.query(`
    insert into geo.snapshots (snapshot_id, dataset_id, status, source_version, source_fingerprint, source_feature_count, metadata)
    values ($1,$2,'staging',$3,$4,$5,$6::jsonb)
  `, [snapshotId, dataset.id, sourceVersion || null, sourceFingerprint || null, Number(sourceFeatureCount || 0), JSON.stringify(metadata)]);
  return snapshotId;
}

export async function getSnapshot(client, snapshotId) {
  const { rows } = await client.query('select * from geo.snapshots where snapshot_id=$1', [snapshotId]);
  return rows[0] || null;
}

const GEOMETRY_PROCESSING_ERROR = /GEOS|TopologyException|ptarray|bad_alloc|out of memory|GeoJSON|geometry|transform|parse error|invalid input syntax/i;

export async function ingestPage(client, { snapshotId, datasetId, sourceCrs, geometryKind, simplifyToleranceM, records, log = () => {} }) {
  // Enforce worker storage admission before any page write. Estimated bytes
  // include a 2x allowance for indexes/TOAST overhead.
  const recordJson = JSON.stringify(records);
  const estimatedBytes = Buffer.byteLength(recordJson, 'utf8') * 2;
  await assertWorkerStorageAdmission(client, { operation: `geo.ingest_page:${datasetId}`, estimatedBytes });
  const updateCounters = async (totals) => {
    await client.query(`
      update geo.snapshots set
        source_feature_count = source_feature_count + $2,
        accepted_count = accepted_count + $3,
        rejected_count = rejected_count + $4,
        repaired_count = repaired_count + $5,
        duplicate_count = duplicate_count + $6
      where snapshot_id=$1
    `, [snapshotId, records.length, Number(totals.accepted || 0), Number(totals.rejected || 0), Number(totals.repaired || 0), Number(totals.duplicates || 0)]);
  };
  await client.query('begin');
  try {
    const { rows } = await client.query(
      'select geo.ingest_page($1,$2,$3,$4,$5,$6::jsonb) as result',
      [snapshotId, datasetId, Number(sourceCrs), geometryKind, simplifyToleranceM ?? null, recordJson],
    );
    const result = rows[0].result || {};
    await updateCounters(result);
    await client.query('commit');
    return result;
  } catch (error) {
    await client.query('rollback').catch(() => {});
    if (!GEOMETRY_PROCESSING_ERROR.test(String(error?.message || ''))) throw error;
    // GEOS can throw instead of returning invalid for a malformed or extreme
    // polygon. Isolate the offending record(s) so one bad feature cannot fail
    // an entire page or an entire refresh.
    log(`geometry processing fallback for ${datasetId}: isolating malformed records`);
    const totals = { accepted: 0, rejected: 0, repaired: 0, duplicates: 0, fallbackRecords: 0 };
    await client.query('begin');
    try {
      for (const record of records) {
        await client.query('savepoint geo_record');
        try {
          const { rows } = await client.query(
            'select geo.ingest_page($1,$2,$3,$4,$5,$6::jsonb) as result',
            [snapshotId, datasetId, Number(sourceCrs), geometryKind, simplifyToleranceM ?? null, JSON.stringify([record])],
          );
          const r = rows[0].result || {};
          totals.accepted += Number(r.accepted || 0);
          totals.rejected += Number(r.rejected || 0);
          totals.repaired += Number(r.repaired || 0);
          totals.duplicates += Number(r.duplicates || 0);
          await client.query('release savepoint geo_record');
        } catch (recordError) {
          await client.query('rollback to savepoint geo_record');
          await client.query('release savepoint geo_record');
          totals.rejected += 1;
          totals.fallbackRecords += 1;
          await client.query(`
            insert into geo.quarantine (snapshot_id, dataset_id, feature_key, reason, details)
            values ($1,$2,$3,'geometry_processing_exception',$4::jsonb)
          `, [snapshotId, datasetId, record.feature_key || null, JSON.stringify({ message: String(recordError?.message || 'geometry_error').slice(0, 200) })]);
        }
      }
      await updateCounters(totals);
      await client.query('commit');
      return totals;
    } catch (fallbackError) {
      await client.query('rollback').catch(() => {});
      throw fallbackError;
    }
  }
}

export async function finalizeAndPublishSnapshot(client, snapshotId, { expectedSourceCount = null, log = () => {} } = {}) {
  const snapshot = await getSnapshot(client, snapshotId);
  if (!snapshot) throw new Error('snapshot_not_found');
  if (snapshot.status === 'active') return { snapshot, published: false, reason: 'already_active' };
  const dataset = await getDataset(client, snapshot.dataset_id);
  if (!dataset) throw new Error('dataset_not_found');

  const accounting = await client.query(`
    select
      count(*)::int as features,
      count(*) filter (where repaired)::int as repaired,
      coalesce(md5(string_agg(feature_hash, '' order by feature_key)), '') as content_hash,
      coalesce(sum(
        pg_column_size(feature_key) + coalesce(pg_column_size(name),0) + coalesce(pg_column_size(category),0)
        + pg_column_size(attributes) + pg_column_size(geom) + coalesce(pg_column_size(geom_simple),0)
        + pg_column_size(geom_hash) + pg_column_size(feature_hash)
      ), 0)::bigint as logical_bytes,
      st_setsrid(st_extent(geom)::geometry, 2157) as bbox
    from geo.features where snapshot_id=$1
  `, [snapshotId]);
  const a = accounting.rows[0];
  const featureCount = Number(a.features);
  const rejectedCount = Number(snapshot.rejected_count);
  const duplicateCount = Number(snapshot.duplicate_count);
  const acceptedCount = Number(snapshot.accepted_count);
  const sourceCount = Number(snapshot.source_feature_count);

  if (featureCount <= 0) throw new Error('snapshot_validation_failed:no_features');
  if (!a.content_hash) throw new Error('snapshot_validation_failed:no_content_hash');
  if (acceptedCount !== featureCount) throw new Error('snapshot_validation_failed:accepted_count_mismatch');
  if (sourceCount !== acceptedCount + rejectedCount + duplicateCount) {
    throw new Error('snapshot_validation_failed:accounting_mismatch');
  }
  if (expectedSourceCount !== null && expectedSourceCount !== undefined && sourceCount !== Number(expectedSourceCount)) {
    throw new Error('snapshot_validation_failed:source_count_changed');
  }

  await client.query(`
    update geo.snapshots set status='validated', content_hash=$2, storage_bytes=$3, bbox=$4, completed_at=now(),
      runtime_ms=greatest(0, floor(extract(epoch from (now() - started_at)) * 1000))::int
    where snapshot_id=$1
  `, [snapshotId, a.content_hash, Number(a.logical_bytes), a.bbox]);

  await client.query('begin');
  try {
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [`geo:dataset:${snapshot.dataset_id}`]);
    const locked = await getDataset(client, snapshot.dataset_id);
    if (locked.current_snapshot_id === snapshotId) {
      await client.query('commit');
      return { snapshot: await getSnapshot(client, snapshotId), published: false, reason: 'already_active' };
    }
    const previousSnapshotId = locked.current_snapshot_id || null;
    let diff = { added: featureCount, changed: 0, removed: 0 };
    if (previousSnapshotId) {
      const { rows } = await client.query(`
        with old as (select feature_key, feature_hash from geo.features where snapshot_id=$1),
             new as (select feature_key, feature_hash from geo.features where snapshot_id=$2)
        select
          (select count(*) from new n left join old o using (feature_key) where o.feature_key is null)::int as added,
          (select count(*) from new n join old o using (feature_key) where n.feature_hash <> o.feature_hash)::int as changed,
          (select count(*) from old o left join new n using (feature_key) where n.feature_key is null)::int as removed
      `, [previousSnapshotId, snapshotId]);
      diff = rows[0];
    }
    await client.query(`
      update geo.snapshots set status='active',
        metadata = metadata || jsonb_build_object('diff', $2::jsonb, 'previous_snapshot_id', $3::text)
      where snapshot_id=$1
    `, [snapshotId, JSON.stringify(diff), previousSnapshotId]);
    if (previousSnapshotId) {
      await client.query(`update geo.snapshots set status='superseded' where snapshot_id=$1`, [previousSnapshotId]);
    }
    const nextCheck = refreshDueAt({ refreshCadenceDays: locked.refresh_cadence_days }, new Date());
    const changed = diff.added > 0 || diff.changed > 0 || diff.removed > 0;
    await client.query(`
      update geo.datasets set
        current_snapshot_id=$2,
        status='active',
        last_checked_at=now(),
        last_check_status=$3,
        last_changed_at=case when $4 then now() else last_changed_at end,
        last_success_at=now(),
        last_source_fingerprint=$5,
        next_check_at=$6,
        updated_at=now()
      where dataset_id=$1
    `, [snapshot.dataset_id, snapshotId, changed ? 'changed' : 'unchanged', changed, snapshot.source_fingerprint, nextCheck]);
    // Retention: keep the active snapshot plus the configured number of
    // previous snapshots. Features of older superseded snapshots are removed;
    // snapshot metadata is retained for audit.
    const keepPrevious = Math.max(0, Number(locked.retention_snapshots || 1) - 1);
    const superseded = await client.query(`
      select snapshot_id from geo.snapshots
      where dataset_id=$1 and snapshot_id <> $2 and status in ('superseded','validated','failed','staging')
      order by started_at desc
    `, [snapshot.dataset_id, snapshotId]);
    for (let index = 0; index < superseded.rows.length; index += 1) {
      const id = superseded.rows[index].snapshot_id;
      if (index < keepPrevious && superseded.rows[index].status === 'superseded') continue;
      await client.query('delete from geo.features where snapshot_id=$1', [id]);
      if (superseded.rows[index].status === 'staging' && index >= keepPrevious) {
        await client.query(`update geo.snapshots set status='failed', error='superseded_staging_cleanup' where snapshot_id=$1`, [id]);
      }
    }
    await client.query('commit');
    log(`Published snapshot ${snapshotId} for ${snapshot.dataset_id}: +${diff.added} ~${diff.changed} -${diff.removed}`);
    return { snapshot: await getSnapshot(client, snapshotId), published: true, reason: 'published', diff, previousSnapshotId };
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  }
}

export async function markSnapshotFailed(client, snapshotId, error) {
  await client.query(`
    update geo.snapshots set status='failed', error=$2, completed_at=coalesce(completed_at, now()) where snapshot_id=$1
  `, [snapshotId, redactError(error)]);
}

export async function pruneSupersededFeatures(client, datasetId, retentionSnapshots = 1) {
  const { rows } = await client.query(`
    select snapshot_id from geo.snapshots where dataset_id=$1 and status='superseded' order by started_at desc
  `, [datasetId]);
  const keepPrevious = Math.max(0, retentionSnapshots - 1);
  let deleted = 0;
  for (let index = keepPrevious; index < rows.length; index += 1) {
    const result = await client.query('delete from geo.features where snapshot_id=$1', [rows[index].snapshot_id]);
    deleted += result.rowCount || 0;
  }
  return deleted;
}

export async function storageSummary(client) {
  const { rows } = await client.query(`
    select
      pg_size_pretty(pg_database_size(current_database())) as database_size,
      pg_database_size(current_database()) as database_bytes,
      pg_size_pretty(pg_total_relation_size('geo.features')) as features_total_size,
      pg_total_relation_size('geo.features') as features_total_bytes,
      pg_size_pretty(pg_relation_size('geo.features')) as features_table_size,
      pg_size_pretty(pg_indexes_size('geo.features')) as features_index_size,
      (select count(*) from geo.features)::bigint as staged_features,
      (select coalesce(sum(storage_bytes),0) from geo.snapshots where status='active')::bigint as active_logical_bytes
  `);
  return rows[0];
}
