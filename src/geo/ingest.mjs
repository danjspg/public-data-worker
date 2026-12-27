import { normaliseArcgisFeature, normaliseGeoJsonFeature, shortHash } from './geometry.mjs';
import { applyFullSourceKeyPolicy } from './source-keys.mjs';
import { createSource } from './sources.mjs';
import { assertEphemeralWorkspace } from './ephemeral-guard.mjs';
import { assertNoCanonicalPlanningGeometryDuplication } from '../planning-site-geometry-contract.mjs';
import {
  createSnapshot,
  createWorkerClient,
  finalizeAndPublishSnapshot,
  finishRun,
  getDataset,
  getSnapshot,
  ingestPage,
  markSnapshotFailed,
  readJobCursor,
  redactError,
  startRun,
  syncDatasetRegistry,
  upsertDataset,
  writeJobCursor,
} from './store.mjs';

const silentLog = () => {};

export function normalisePage(dataset, features, { sourceType = dataset.sourceType } = {}) {
  const records = [];
  let rejected = 0;
  for (const feature of features) {
    const outcome = sourceType === 'geojson'
      ? normaliseGeoJsonFeature(feature, dataset)
      : normaliseArcgisFeature(feature, dataset);
    if (outcome.ok) {
      const r = outcome.record;
      records.push({
        feature_key: r.featureKey,
        name: r.name,
        category: r.category,
        attributes: r.attributes,
        geom_json: JSON.stringify(r.geometry),
        geom_hash: r.geomHash,
        feature_hash: r.featureHash,
        reason_hint: null,
      });
    } else {
      rejected += 1;
      records.push({
        feature_key: outcome.featureKey,
        name: null,
        category: null,
        attributes: {},
        geom_json: null,
        geom_hash: shortHash('missing'),
        feature_hash: shortHash(`rejected:${outcome.reason}`),
        reason_hint: outcome.reason,
      });
    }
  }
  return { records, rejected };
}

function previewSummary(version, dataset, preview) {
  const fields = Object.keys(preview.sampleProperties || {}).sort();
  return {
    dataset_id: dataset.id,
    mode: 'preview',
    source_type: dataset.sourceType,
    source_version: version.sourceVersion || null,
    source_fingerprint: version.fingerprint || null,
    source_count: version.count,
    layer_id: version.layerId ?? null,
    fetched_features: preview.fetched,
    normalisable_features: preview.normalised,
    rejected_features: preview.rejected,
    geometry_types: preview.geometryTypes,
    property_fields: fields,
    sample_categories: preview.categories,
  };
}

export async function previewDataset(dataset, { limit = 5, source = null, log = silentLog } = {}) {
  assertNoCanonicalPlanningGeometryDuplication(dataset);
  const datasetSource = source || createSource(dataset);
  const version = await datasetSource.version();
  const fetchCount = Math.max(1, Math.min(Number(limit) || 5, dataset.pageSize || 1000, version.count || 1));
  let preview = { fetched: 0, normalised: 0, rejected: 0, geometryTypes: [], sampleProperties: {}, categories: [] };
  if (version.count > 0) {
    const page = await datasetSource.page(0, fetchCount);
    const features = page.features || [];
    const { records, rejected } = normalisePage(dataset, features);
    const geometryTypes = new Set();
    const categories = new Map();
    const sampleProperties = features[0]?.attributes || features[0]?.properties || {};
    for (const f of features) {
      const g = f?.geometry;
      if (!g) continue;
      const type = sourceTypeOfGeometry(g, dataset);
      if (type) geometryTypes.add(type);
    }
    for (const r of records) {
      if (r.category) categories.set(r.category, (categories.get(r.category) || 0) + 1);
    }
    preview = {
      fetched: features.length,
      normalised: records.length - rejected,
      rejected,
      geometryTypes: [...geometryTypes].sort(),
      sampleProperties: sampleProperties || {},
      categories: [...categories.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([category, count]) => ({ category, count })),
    };
  }
  const summary = previewSummary(version, dataset, preview);
  log(`preview ${dataset.id}: source_count=${summary.source_count} fetched=${summary.fetched_features} rejected=${summary.rejected_features} version=${summary.source_version}`);
  return { summary, version };
}

function sourceTypeOfGeometry(geometry, dataset) {
  if (!geometry) return null;
  if (dataset.sourceType === 'arcgis') {
    if (dataset.geometryKind === 'point') return 'Point';
    if (dataset.geometryKind === 'line') return 'Line';
    return Array.isArray(geometry.rings) ? 'Polygon' : (geometry.type || null);
  }
  return geometry.type || null;
}

function choosePageSize(dataset, version) {
  const ephemeral = String(process.env.GEO_EPHEMERAL_WORKSPACE ?? '').toLowerCase() === '1';
  const configured = Number((ephemeral && dataset.ephemeralPageSize) || dataset.pageSize || 1000);
  const max = Number(version.layerMeta?.maxRecordCount || version.maxRecordCount || configured);
  return Math.max(1, Math.min(configured, max, 2000));
}

async function beginApplySnapshot({ client, dataset, datasetRow, source, limit, restart, log, sourceType }) {
  const jobKey = `geo:ingest:${dataset.id}`;
  const version = await source.version();
  const pageSize = choosePageSize(dataset, version);
  const targetCount = Number(limit) > 0 ? Math.min(Number(limit), version.count) : version.count;
  if (version.count <= 0 || targetCount <= 0) return { empty: true, version, jobKey };
  const checkpoint = await readJobCursor(client, jobKey);
  let snapshotId = null;
  let nextOffset = 0;
  const canResume = !restart && checkpoint?.last_status === 'in_progress' && checkpoint?.cursor?.snapshot_id
    && checkpoint.cursor.source_fingerprint === version.fingerprint
    && Number(checkpoint.cursor.source_count) === targetCount
    && Number(checkpoint.cursor.limit || 0) === Number(limit || 0);
  if (canResume) {
    const existing = await getSnapshot(client, checkpoint.cursor.snapshot_id);
    if (existing && existing.status === 'staging') {
      snapshotId = existing.snapshot_id;
      nextOffset = Number(checkpoint.cursor.next_offset || 0);
      log(`Resuming ${dataset.id} snapshot ${snapshotId} at offset ${nextOffset}/${targetCount}`);
    }
  }
  if (!snapshotId) {
    if (checkpoint?.cursor?.snapshot_id) {
      const previous = await getSnapshot(client, checkpoint.cursor.snapshot_id);
      if (previous && previous.status === 'staging') {
        await markSnapshotFailed(client, previous.snapshot_id, restart ? 'restarted_by_operator' : 'source_changed_before_resume');
      }
    }
    snapshotId = await createSnapshot(client, dataset, {
      sourceVersion: version.sourceVersion,
      sourceFingerprint: version.fingerprint,
      sourceFeatureCount: 0,
      metadata: {
      source_url: dataset.serviceUrl || dataset.sourceUrl || null,
      layer_id: version.layerId ?? dataset.layerId ?? null,
      ephemeral_only: Boolean(dataset.ephemeralOnly),
      source_count: targetCount,
        total_source_count: version.count,
        limit: Number(limit || 0),
        source_type: sourceType,
      },
    });
    nextOffset = 0;
    await writeJobCursor(client, jobKey, {
      snapshot_id: snapshotId,
      next_offset: 0,
      source_count: targetCount,
      total_source_count: version.count,
      source_version: version.sourceVersion,
      source_fingerprint: version.fingerprint,
      limit: Number(limit || 0),
      page_size: pageSize,
    }, 'in_progress');
    log(`Started ${dataset.id} snapshot ${snapshotId}: source_count=${targetCount} (total=${version.count})`);
  }
  return { empty: false, version, jobKey, snapshotId, nextOffset, targetCount, pageSize };
}

export async function applyDataset({
  client,
  dataset,
  limit = 0,
  restart = false,
  log = silentLog,
  source = null,
  sourceType = dataset.sourceType,
}) {
  assertNoCanonicalPlanningGeometryDuplication(dataset);
  assertEphemeralWorkspace({ operation: `dataset ${dataset.id} ephemeral PostGIS ingest` });
  const startedMs = Date.now();
  await upsertDataset(client, dataset);
  const datasetRow = await getDataset(client, dataset.id);
  const sourceImpl = source || createSource(dataset);
  const runId = await startRun(client, { datasetId: dataset.id, runType: 'ingest', summary: { mode: 'apply', limit: Number(limit || 0) } });
  let snapshotId = null;
  let jobKey = `geo:ingest:${dataset.id}`;
  let cursor = null;
  try {
    const plan = await beginApplySnapshot({ client, dataset, datasetRow, source: sourceImpl, limit, restart, log, sourceType });
    if (plan.empty) {
      await finishRun(client, runId, { status: 'empty', summary: { source_count: plan.version.count }, startedAtMs: startedMs });
      return { dataset_id: dataset.id, status: 'empty', source_count: plan.version.count };
    }
    snapshotId = plan.snapshotId;
    jobKey = plan.jobKey;
    cursor = await readJobCursor(client, jobKey);
    let offset = plan.nextOffset;
    let pages = 0;
    let pageAccepted = 0;
    const configuredConcurrency = Number(process.env.GEO_PAGE_CONCURRENCY || (process.env.GEO_EPHEMERAL_WORKSPACE === '1' ? 4 : 1));
    const pageConcurrency = Math.max(1, Math.min(8, Number.isFinite(configuredConcurrency) ? configuredConcurrency : 1));
    const inFlight = new Map();
    let nextFetchOffset = offset;
    const launchAhead = () => {
      while (nextFetchOffset < plan.targetCount && inFlight.size < pageConcurrency) {
        const fetchOffset = nextFetchOffset;
        const fetchCount = Math.min(plan.pageSize, plan.targetCount - fetchOffset);
        const pendingPage = sourceImpl.page(fetchOffset, fetchCount);
        // Mark prefetched rejections as handled so a transient failure on an
        // in-flight page cannot crash the process before the main loop's
        // bounded retry/error path runs.
        pendingPage.catch(() => {});
        inFlight.set(fetchOffset, pendingPage);
        nextFetchOffset += fetchCount;
      }
    };
    while (offset < plan.targetCount) {
      launchAhead();
      let pending = inFlight.get(offset);
      if (!pending) {
        const fetchCount = Math.min(plan.pageSize, plan.targetCount - offset);
        pending = sourceImpl.page(offset, fetchCount);
        nextFetchOffset = offset + fetchCount;
      }
      inFlight.delete(offset);
      const page = await pending;
      const features = page.features || [];
      const count = Math.min(plan.pageSize, plan.targetCount - offset);
      if (features.length === 0) throw new Error(`source_page_empty_at_offset_${offset}`);
      if (features.length > count) throw new Error('source_page_exceeded_requested_count');
      const { records } = normalisePage(dataset, features, { sourceType });
      const result = await ingestPage(client, {
        snapshotId,
        datasetId: dataset.id,
        sourceCrs: dataset.sourceCrs,
        geometryKind: dataset.geometryKind,
        simplifyToleranceM: dataset.simplifyToleranceM,
        records,
      });
      offset += features.length;
      if (features.length < count) {
        // Unexpected short page: discard prefetched offsets that no longer align
        // and continue from the actual returned offset.
        inFlight.clear();
        nextFetchOffset = offset;
      }
      pages += 1;
      pageAccepted += Number(result.accepted || 0);
      await writeJobCursor(client, jobKey, {
        ...(cursor?.cursor || {}),
        snapshot_id: snapshotId,
        next_offset: offset,
        source_count: plan.targetCount,
        total_source_count: plan.version.count,
        source_version: plan.version.sourceVersion,
        source_fingerprint: plan.version.fingerprint,
        limit: Number(limit || 0),
        page_size: plan.pageSize,
        last_page: { fetched: features.length, accepted: result.accepted, rejected: result.rejected, repaired: result.repaired, duplicates: result.duplicates },
      }, 'in_progress');
      cursor = await readJobCursor(client, jobKey);
      if (pages <= 2 || pages % 10 === 0 || offset >= plan.targetCount) {
        log(`  ${dataset.id}: ${offset}/${plan.targetCount} features (page accepted=${result.accepted}, rejected=${result.rejected}, repaired=${result.repaired}, dup=${result.duplicates})`);
      }
      if (Number(limit) > 0 && offset >= Number(limit)) break;
    }
    const published = await finalizeAndPublishSnapshot(client, snapshotId, { expectedSourceCount: plan.targetCount, log });
    await writeJobCursor(client, jobKey, {
      ...(cursor?.cursor || {}),
      snapshot_id: snapshotId,
      next_offset: offset,
      source_count: plan.targetCount,
      status: 'completed',
    }, 'completed', null, true);
    const snapshot = published.snapshot;
    const summary = {
      dataset_id: dataset.id,
      status: 'published',
      snapshot_id: snapshotId,
      source_version: snapshot.source_version,
      source_count: Number(snapshot.source_feature_count),
      features_downloaded: Number(snapshot.source_feature_count),
      features_accepted: Number(snapshot.accepted_count),
      features_rejected: Number(snapshot.rejected_count),
      features_repaired: Number(snapshot.repaired_count),
      duplicate_features: Number(snapshot.duplicate_count),
      storage_bytes: Number(snapshot.storage_bytes || 0),
      content_hash: snapshot.content_hash,
      diff: published.diff || null,
      pages_fetched: pages,
      published: published.published,
      reason: published.reason || null,
      runtime_ms: Date.now() - startedMs,
    };
    await finishRun(client, runId, { status: 'success', snapshotId, summary, startedAtMs: startedMs });
    log(`Published ${dataset.id}: accepted=${summary.features_accepted} rejected=${summary.features_rejected} repaired=${summary.features_repaired} duplicates=${summary.duplicate_features} storage_bytes=${summary.storage_bytes} runtime_ms=${summary.runtime_ms}`);
    return summary;
  } catch (error) {
    const message = redactError(error);
    if (/snapshot_validation_failed|source_page_empty|source_page_exceeded/.test(message) && snapshotId) {
      await markSnapshotFailed(client, snapshotId, message).catch(() => {});
      await writeJobCursor(client, jobKey, { ...(cursor?.cursor || {}), snapshot_id: snapshotId, status: 'failed' }, 'failed', message).catch(() => {});
    }
    await finishRun(client, runId, { status: 'failed', snapshotId, summary: { error: message }, error, startedAtMs: startedMs }).catch(() => {});
    throw error;
  }
}

export async function runIngest({
  datasets,
  mode = 'preview',
  limit = 0,
  restart = false,
  log = console.log,
  arcgisClient = undefined,
  client = null,
}) {
  const results = [];
  let failures = 0;
  let db = client;
  let ownsClient = false;
  if (mode === 'apply') {
    assertEphemeralWorkspace({ operation: 'geo dataset registry sync and ingest' });
    if (!db) { db = createWorkerClient(); await db.connect(); ownsClient = true; }
    await syncDatasetRegistry(db, datasets);
  }
  try {
    for (const sourceDataset of datasets) {
      const dataset = applyFullSourceKeyPolicy(sourceDataset);
      if (!dataset.enabled) {
        log(`skip ${dataset.id}: ${dataset.licenceStatus || 'disabled'} (${dataset.acceptanceReason || 'not enabled'})`);
        results.push({ dataset_id: dataset.id, status: 'skipped', reason: dataset.acceptanceReason || 'disabled' });
        continue;
      }
      try {
        if (mode === 'preview') {
          const source = createSource(dataset, { client: arcgisClient, log });
          const { summary } = await previewDataset(dataset, { limit: limit || 5, source, log });
          results.push(summary);
        } else {
          const source = createSource(dataset, { client: arcgisClient, log });
          const summary = await applyDataset({ client: db, dataset, limit, restart, log, source });
          results.push(summary);
        }
      } catch (error) {
        failures += 1;
        const message = redactError(error);
        log(`FAILED ${dataset.id}: ${message}`);
        results.push({ dataset_id: dataset.id, status: 'failed', error: message });
      }
    }
  } finally {
    if (ownsClient && db) await db.end().catch(() => {});
  }
  return { mode, results, failures };
}
