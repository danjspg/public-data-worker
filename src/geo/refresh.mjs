import { applyDataset } from './ingest.mjs';
import { createSource } from './sources.mjs';
import { assertEphemeralWorkspace } from './ephemeral-guard.mjs';
import {
  createWorkerClient,
  getDataset,
  redactError,
  syncDatasetRegistry,
} from './store.mjs';

const silentLog = () => {};

function nextCheckIso(cadenceDays, now = new Date()) {
  const days = Math.max(1, Number(cadenceDays || 180));
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

export async function checkDataset({
  client,
  dataset,
  force = false,
  log = silentLog,
  source = null,
}) {
  const startedMs = Date.now();
  assertEphemeralWorkspace({ operation: `dataset ${dataset.id} refresh check` });
  const datasetBefore = await getDataset(client, dataset.id);
  const nowBefore = new Date();
  const dueBefore = datasetBefore?.next_check_at ? new Date(datasetBefore.next_check_at) : null;
  const isDue = force || !datasetBefore?.current_snapshot_id || !dueBefore || dueBefore.getTime() <= nowBefore.getTime();
  if (!isDue) {
    return {
      dataset_id: dataset.id,
      status: 'not_due',
      next_check_at: dueBefore ? dueBefore.toISOString() : null,
      runtime_ms: Date.now() - startedMs,
    };
  }
  const sourceImpl = source || createSource(dataset);
  let version;
  try {
    version = await sourceImpl.version();
  } catch (error) {
    await client.query(`
      update geo.datasets set last_checked_at=now(), last_check_status='check_failed', updated_at=now()
      where dataset_id=$1
    `, [dataset.id]);
    await client.query(`
      insert into geo.runs (dataset_id, run_type, status, completed_at, runtime_ms, summary, error)
      values ($1,'check','failed',now(),$2,$3::jsonb,$4)
    `, [dataset.id, Date.now() - startedMs, JSON.stringify({ source_count: null }), redactError(error)]);
    throw error;
  }
  const datasetRow = await getDataset(client, dataset.id);
  const currentSnapshot = datasetRow?.current_snapshot_id || null;
  const now = new Date();
  const dueAt = datasetRow?.next_check_at ? new Date(datasetRow.next_check_at) : null;
  const fingerprintChanged = !datasetRow?.last_source_fingerprint || datasetRow.last_source_fingerprint !== version.fingerprint;
  const neverIngested = !currentSnapshot;
  const cadenceElapsed = !dueAt || dueAt.getTime() <= now.getTime();
  const needsDownload = force || neverIngested || fingerprintChanged;

  if (!needsDownload) {
    // Metadata/hash check only: no bulk download. Record the check and push
    // the next cadence check out from now.
    const nextCheck = nextCheckIso(dataset.refreshCadenceDays, now);
    await client.query(`
      update geo.datasets set last_checked_at=now(), last_check_status=$2, next_check_at=$3, updated_at=now()
      where dataset_id=$1
    `, [dataset.id, force ? 'forced_unchanged' : 'unchanged', nextCheck]);
    await client.query(`
      insert into geo.runs (dataset_id, run_type, status, completed_at, runtime_ms, summary)
      values ($1,'check','unchanged',now(),$2,$3::jsonb)
    `, [dataset.id, Date.now() - startedMs, JSON.stringify({ source_count: version.count, source_fingerprint: version.fingerprint, cadence_elapsed: cadenceElapsed, source_version: version.sourceVersion })]);
    log(`unchanged ${dataset.id}: source_count=${version.count} (no download)`);
    return { dataset_id: dataset.id, status: 'unchanged', source_count: version.count, source_version: version.sourceVersion, fingerprint: version.fingerprint, runtime_ms: Date.now() - startedMs };
  }

  log(`${neverIngested ? 'initial' : fingerprintChanged ? 'changed' : 'forced'} ${dataset.id}: source_count=${version.count} -> ingest`);
  const summary = await applyDataset({ client, dataset, limit: 0, restart: false, log, source: sourceImpl });
  return { ...summary, check: { source_count: version.count, source_fingerprint: version.fingerprint, source_version: version.sourceVersion, fingerprint_changed: fingerprintChanged } };
}

export async function runRefresh({ datasets, force = false, log = console.log, client = null }) {
  assertEphemeralWorkspace({ operation: 'geo refresh orchestration' });
  let db = client;
  let ownsClient = false;
  if (!db) { db = createWorkerClient(); await db.connect(); ownsClient = true; }
  const results = [];
  let failures = 0;
  try {
    await syncDatasetRegistry(db, datasets);
    for (const dataset of datasets) {
      if (!dataset.enabled) {
        results.push({ dataset_id: dataset.id, status: 'skipped', reason: dataset.licenceStatus || 'disabled' });
        continue;
      }
      try {
        const result = await checkDataset({ client: db, dataset, force, log });
        results.push(result);
      } catch (error) {
        failures += 1;
        const message = redactError(error);
        log(`FAILED refresh ${dataset.id}: ${message}`);
        results.push({ dataset_id: dataset.id, status: 'failed', error: message });
      }
    }
  } finally {
    if (ownsClient && db) await db.end().catch(() => {});
  }
  return { mode: 'refresh', force, results, failures };
}

export async function probeDatasets({ datasets, log = console.log, arcgisClient = undefined }) {
  const results = [];
  let failures = 0;
  for (const dataset of datasets) {
    if (!dataset.enabled) {
      results.push({ dataset_id: dataset.id, status: 'disabled', reason: dataset.acceptanceReason || dataset.licenceStatus || 'disabled' });
      continue;
    }
    const startedMs = Date.now();
    try {
      const source = createSource(dataset, { client: arcgisClient, log });
      const version = await source.version();
      const details = source.details ? source.details() : null;
      const summary = {
        dataset_id: dataset.id,
        status: 'ok',
        source_type: dataset.sourceType,
        source_version: version.sourceVersion || null,
        source_fingerprint: version.fingerprint || null,
        source_count: version.count,
        layer_id: version.layerId ?? null,
        layer_name: details?.layerName ?? null,
        property_fields: details?.fields || null,
        runtime_ms: Date.now() - startedMs,
      };
      results.push(summary);
      log(`probe ${dataset.id}: count=${summary.source_count} layer=${summary.layer_id ?? '-'} version=${summary.source_version}`);
    } catch (error) {
      failures += 1;
      const message = redactError(error);
      results.push({ dataset_id: dataset.id, status: 'failed', error: message });
      log(`FAILED probe ${dataset.id}: ${message}`);
    }
  }
  return { mode: 'probe', results, failures };
}
