// Reliable incremental refresh for newly added or amended planning
// applications registered from 1 January 2024 onwards, even when external
// geographic datasets are unchanged. Fetches bounded official-source subsets
// on demand into throwaway PostGIS, computes compact enrichment (with canonical
// boundaries/site history when available) and optionally publishes bounded,
// protected results. Also performs bounded reconciliation of point-only rows
// when canonical boundaries become available and recent coverage gaps.
// No production geometry or Neon geometry is stored; planning_development_links
// is never modified.
import { createClient } from '@supabase/supabase-js';
import { pathToFileURL } from 'node:url';
import { DATASETS, ENABLED_DATASETS } from './config.mjs';
import { ArcGisClient } from './arcgis.mjs';
import { classifyPlanningGrid, sha256Hex, stableStringify } from './geometry.mjs';
import { loadCanonicalBoundaries } from './canonical-boundaries.mjs';
import {
  buildSiteHistoryProvider,
  compactAttributes,
  loadExistingPublishedRows,
  resolveSiteHistoryForChunk,
} from './precompute.mjs';
import { siteHistoryResultForApplication } from './site-history.mjs';
import {
  INCREMENTAL_SCOPE,
  MIN_INCREMENTAL_REGISTRATION_DATE,
  RECONCILE_GAP_SWEEP_KEY,
  RECONCILE_POINT_ROWS_KEY,
  RECONCILE_PROVENANCE_KEY,
  advanceIncrementalCursor,
  buildGapSweepCursor,
  buildIncrementalCursor,
  buildProvenanceReconcileCursor,
  buildPointRowReconcileCursor,
  combineIncrementalApplicationPages,
  isEligibleIncrementalTarget,
  normalizeIncrementalPlan,
  resolveIncrementalCursor,
  resolveReconcileCursor,
  shouldRecomputeIncrementalTarget,
  shouldReconcileGapTarget,
} from './incremental-state.mjs';
import {
  ensureOnDemandWorkspace,
  geometryBBox,
  loadOnDemandFeatures,
  queryOfficialDataset,
  screenOnDemandDataset,
  setOnDemandTarget,
  ON_DEMAND_RADIUS_M,
} from './ondemand-screening.mjs';
import { mergeEnrichmentPreservingRicher, stripInternalMergeMeta } from './publication-merge.mjs';
import { createWorkerClient, readJobCursor, redactError, writeJobCursor } from './store.mjs';

const DISCLAIMER = 'Geographic screening only. Results show mapped dataset intersections or proximity and are not a formal planning, flood-risk, environmental, legal or property determination. Missing coverage or a missing mapped feature does not confirm that no constraint applies.';
const POINT_ONLY_NOTE = 'Point-only screening from the recorded application coordinate; no canonical OpenList site boundary was available for this run. Overlap percentages and boundary intersections are not reported.';
const INCREMENTAL_JOB_KEY = 'geo:precompute:incremental';
const PUBLISH_CHUNK_SIZE = 100;
const DEFAULT_MAX_SCAN_PAGES = 400;
const DEFAULT_POINT_RECONCILE_PAGE = 50;
const DEFAULT_GAP_SWEEP_PAGE = 100;
const DEFAULT_MAX_GAP_SCAN_PAGES = 10;
const POINT_RECONCILE_REPEAT_DAYS = 7;

const DATASET_CAVEATS = {
  niah_buildings: ['NIAH inclusion is an inventory record and is not the statutory Record of Protected Structures.'],
  smr_sites: ['SMR inclusion does not itself confer statutory protection.'],
  smr_zones: ['SMR notification zone geometry is generalised in places; consult the National Monuments Service for statutory advice.'],
  epa_radon_risk: ['Radon risk areas are predictions. A lower-risk area does not guarantee low radon levels; testing is the only way to know a building\u2019s radon level.'],
  gzt_current_zoning: ['Generalised zoning types are a harmonised, non-statutory classification; always check the statutory local authority development plan zoning maps.'],
  rzlt_final_map: ['Residential Zoned Land Tax status is determined by the statutory RZLT map and Revenue; this layer is a mapped-data reference only.'],
};

const UNAVAILABLE_REASONS = {
  opw_flood_maps: 'Not ingested: licence does not permit commercial reuse',
  rps_local_authority: 'Not staged: fragmented local-authority registers',
  aca_local_authority: 'Not staged: fragmented local-authority designations',
  council_development_plan_zoning: 'Not staged: fragmented per-authority layers',
  derelict_sites_registers: 'Not staged: fragmented local-authority registers',
  public_development_land: 'Not staged: no authoritative national dataset',
  gsi_landslide_susceptibility: 'Not staged: official source host unavailable from GitHub-hosted runners',
};

function createProductionClient(env = process.env) {
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_PREVIEW_READ_KEY;
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_PREVIEW_READ_KEY (preview) or SUPABASE_SERVICE_ROLE_KEY (publish) are required');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIndex = 0;
  async function run() {
    while (true) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, run));
  return results;
}

async function upsertRows(supabase, rows, log = () => {}) {
  for (let offset = 0; offset < rows.length; offset += PUBLISH_CHUNK_SIZE) {
    const chunk = rows.slice(offset, offset + PUBLISH_CHUNK_SIZE);
    let lastError = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const { error } = await supabase
        .from('planning_application_geo_enrichment')
        .upsert(chunk, { onConflict: 'planning_application_id' });
      if (!error) { lastError = null; break; }
      lastError = error;
      if (/does not exist|schema cache|42P01|PGRST205/i.test(error.message || '') || (error.code && /42P01|PGRST205/.test(error.code))) break;
      if (attempt < 3) await sleep(500 * (2 ** (attempt - 1)));
    }
    if (lastError) throw new Error(`incremental_publication_failed: ${String(lastError.message || lastError).slice(0, 240)}`);
  }
}

async function loadDatasetMetadata(datasets) {
  const info = new Map();
  for (const dataset of datasets) {
    try {
      const client = new ArcGisClient({ pageDelayMs: 0 });
      const version = await client.sourceVersion(dataset);
      info.set(dataset.id, {
        fingerprint: version.fingerprint,
        sourceVersion: version.sourceVersion || dataset.title,
        count: version.count,
      });
    } catch (error) {
      throw new Error(`incremental_source_metadata_failed:${dataset.id}:${redactError(error)}`);
    }
  }
  const manifest = [...info.entries()].map(([dataset_id, value]) => ({
    dataset_id,
    source_fingerprint: value.fingerprint,
    source_version: value.sourceVersion,
  })).sort((left, right) => left.dataset_id.localeCompare(right.dataset_id));
  const manifestHash = sha256Hex(stableStringify(manifest));
  const datasetVersions = {
    manifest_hash: manifestHash,
    datasets: manifest.map((item) => [item.dataset_id, item.source_fingerprint]),
  };
  return { info, manifest, manifestHash, datasetVersions };
}

function changedApplicationsQuery(supabase) {
  return supabase
    .from('planning_applications')
    .select('id,grid_easting,grid_northing,registration_date,updated_at,local_authority_code,reference')
    .gte('registration_date', MIN_INCREMENTAL_REGISTRATION_DATE)
    .not('registration_date', 'is', null)
    .not('updated_at', 'is', null);
}

async function fetchChangedApplicationsPage(supabase, { cursor, fetchLimit }) {
  const limit = Math.max(1, Number(fetchLimit) || 10);
  if (cursor.lastUpdatedAt && cursor.lastId) {
    const ts = String(cursor.lastUpdatedAt);
    // Index-friendly keyset split avoids a slow OR predicate on large tables.
    const sameTimestamp = await changedApplicationsQuery(supabase)
      .eq('updated_at', ts)
      .gt('id', cursor.lastId)
      .order('id', { ascending: true })
      .limit(limit);
    if (sameTimestamp.error) throw new Error(`incremental_application_read_failed: ${String(sameTimestamp.error.message || sameTimestamp.error).slice(0, 200)}`);
    const sameRows = sameTimestamp.data || [];
    if (sameRows.length >= limit) return sameRows;
    const newer = await changedApplicationsQuery(supabase)
      .gt('updated_at', ts)
      .order('updated_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(limit - sameRows.length);
    if (newer.error) throw new Error(`incremental_application_read_failed: ${String(newer.error.message || newer.error).slice(0, 200)}`);
    return combineIncrementalApplicationPages(sameRows, newer.data || [], limit);
  }
  const first = await changedApplicationsQuery(supabase)
    .gte('updated_at', cursor.initialSince)
    .order('updated_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(limit);
  if (first.error) throw new Error(`incremental_application_read_failed: ${String(first.error.message || first.error).slice(0, 200)}`);
  return first.data || [];
}

async function fetchPointRowsPage(supabase, { cursor, fetchLimit }) {
  const limit = Math.max(1, Number(fetchLimit) || 50);
  const base = () => supabase
    .from('planning_application_geo_enrichment')
    .select('planning_application_id,method,enrichment,computed_at,updated_at,dataset_versions')
    .eq('method', 'point');
  if (cursor.lastUpdatedAt && cursor.lastId) {
    const same = await base()
      .eq('updated_at', cursor.lastUpdatedAt)
      .gt('planning_application_id', cursor.lastId)
      .order('planning_application_id', { ascending: true })
      .limit(limit);
    if (same.error) throw new Error(`incremental_reconcile_read_failed: ${String(same.error.message || same.error).slice(0, 200)}`);
    const sameRows = same.data || [];
    if (sameRows.length >= limit) return sameRows;
    const newer = await base()
      .gt('updated_at', cursor.lastUpdatedAt)
      .order('updated_at', { ascending: true })
      .order('planning_application_id', { ascending: true })
      .limit(limit - sameRows.length);
    if (newer.error) throw new Error(`incremental_reconcile_read_failed: ${String(newer.error.message || newer.error).slice(0, 200)}`);
    return combineIncrementalApplicationPages(sameRows, newer.data || [], limit);
  }
  const first = await base()
    .order('updated_at', { ascending: true })
    .order('planning_application_id', { ascending: true })
    .limit(limit);
  if (first.error) throw new Error(`incremental_reconcile_read_failed: ${String(first.error.message || first.error).slice(0, 200)}`);
  return first.data || [];
}

const APP_FIELDS = 'id,grid_easting,grid_northing,registration_date,updated_at,local_authority_code,reference';

async function loadApplicationsByIds(supabase, ids) {
  const map = new Map();
  for (let offset = 0; offset < ids.length; offset += 50) {
    const chunk = ids.slice(offset, offset + 50);
    const { data, error } = await supabase
      .from('planning_applications')
      .select(APP_FIELDS)
      .in('id', chunk)
      .gte('registration_date', MIN_INCREMENTAL_REGISTRATION_DATE)
      .not('registration_date', 'is', null);
    if (error) throw new Error(`incremental_reconcile_application_read_failed: ${String(error.message || error).slice(0, 200)}`);
    for (const row of data || []) map.set(String(row.id), row);
  }
  return map;
}

async function fetchGapApplicationsPage(supabase, { cursor, fetchLimit }) {
  const limit = Math.max(1, Number(fetchLimit) || 100);
  const base = () => supabase
    .from('planning_applications')
    .select(APP_FIELDS)
    .gte('registration_date', MIN_INCREMENTAL_REGISTRATION_DATE)
    .not('registration_date', 'is', null);
  const dateCursor = cursor.lastRegistrationDate ? String(cursor.lastRegistrationDate).slice(0, 10) : null;
  if (dateCursor && cursor.lastId) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateCursor)) throw new Error('invalid_reconcile_checkpoint_registration_date');
    const sameDate = await base()
      .eq('registration_date', dateCursor)
      .lt('id', cursor.lastId)
      .order('id', { ascending: false })
      .limit(limit);
    if (sameDate.error) throw new Error(`incremental_gap_sweep_read_failed: ${String(sameDate.error.message || sameDate.error).slice(0, 200)}`);
    const sameRows = sameDate.data || [];
    if (sameRows.length >= limit) return sameRows;
    const older = await base()
      .lt('registration_date', dateCursor)
      .order('registration_date', { ascending: false })
      .order('id', { ascending: false })
      .limit(limit - sameRows.length);
    if (older.error) throw new Error(`incremental_gap_sweep_read_failed: ${String(older.error.message || older.error).slice(0, 200)}`);
    return combineIncrementalApplicationPages(sameRows, older.data || [], limit);
  }
  const fresh = await base()
    .order('registration_date', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);
  if (fresh.error) throw new Error(`incremental_gap_sweep_read_failed: ${String(fresh.error.message || fresh.error).slice(0, 200)}`);
  return fresh.data || [];
}

async function gridToLonLat(client, target) {
  const grid = classifyPlanningGrid(target.grid_easting, target.grid_northing);
  if (!grid) return null;
  const { rows } = await client.query(`
    select st_x(st_transform(st_setsrid(st_makepoint($1::double precision, $2::double precision), $3::int), 4326)) as longitude,
           st_y(st_transform(st_setsrid(st_makepoint($1::double precision, $2::double precision), $3::int), 4326)) as latitude
  `, [grid.easting, grid.northing, grid.srid]);
  const lon = Number(rows[0]?.longitude); const lat = Number(rows[0]?.latitude);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  return { longitude: lon, latitude: lat };
}

function buildDatasetResult(dataset, meta, method, screen, now) {
  const caveats = [...(DATASET_CAVEATS[dataset.id] || [])];
  if (dataset.coverage === 'partial') caveats.push('Coverage is partial; no mapped feature in ingested coverage is not evidence that no constraint applies.');
  if (dataset.id === 'smr_sites') caveats.push('Source records without usable coordinates are not represented in screening coverage.');
  return {
    dataset_id: dataset.id,
    title: dataset.title,
    priority: dataset.priority,
    category_group: dataset.categoryGroup,
    coverage: dataset.coverage,
    coverage_status: dataset.coverage === 'national' ? 'complete' : 'partial',
    ...(dataset.coverage === 'partial' && dataset.coverageNotes ? { coverage_notes: dataset.coverageNotes } : {}),
    method,
    relation: screen.relation,
    match_count: screen.match_count,
    nearest_distance_m: screen.nearest_distance_m,
    overlap_percent: screen.overlap_percent,
    matches: screen.matches.map((match) => {
      const compact = { key: match.key, name: match.name, category: match.category };
      if (match.distance_m !== undefined && match.distance_m !== null) compact.distance_m = match.distance_m;
      if (match.intersection_area_m2 !== undefined && match.intersection_area_m2 !== null) compact.intersection_area_m2 = match.intersection_area_m2;
      if (match.overlap_percent !== undefined && match.overlap_percent !== null) compact.overlap_percent = match.overlap_percent;
      const attributes = compactAttributes(dataset.id, match.attributes);
      if (attributes) compact.attributes = attributes;
      if (match.overlay) compact.overlay = match.overlay;
      return compact;
    }),
    snapshot: {
      source_version: meta.sourceVersion,
      completed_at: now,
      freshness_days: 0,
    },
    ...(caveats.length ? { caveats: [...new Set(caveats)] } : {}),
  };
}

function unavailableDatasetResults() {
  return DATASETS
    .filter((dataset) => !dataset.enabled && ['P0', 'P1'].includes(dataset.priority))
    .map((dataset) => ({
      dataset_id: dataset.id,
      title: dataset.title,
      priority: dataset.priority,
      category_group: dataset.categoryGroup,
      relation: 'unavailable',
      coverage_status: 'unavailable',
      reason: UNAVAILABLE_REASONS[dataset.id] || dataset.acceptanceReason || 'Dataset not staged',
      match_count: 0,
      matches: [],
    }));
}

async function resolveTargetPage({ supabase, env, publish, targets, log }) {
  const ids = targets.map((target) => String(target.id));
  const canonical = await loadCanonicalBoundaries({ supabase, applicationIds: ids, env, log });
  if (publish && !canonical.available) {
    throw new Error(`incremental_canonical_boundary_path_unavailable:${canonical.reason || 'unavailable'}`);
  }
  const boundaryMap = new Map((canonical.boundaries || []).map((boundary) => [String(boundary.application_id), boundary]));
  const eligible = [];
  let skippedNoGeometry = 0;
  for (let targetIndex = 0; targetIndex < targets.length; targetIndex += 1) {
    const target = targets[targetIndex];
    const hasBoundary = boundaryMap.has(String(target.id));
    if (!isEligibleIncrementalTarget(target, hasBoundary)) {
      skippedNoGeometry += 1;
      continue;
    }
    eligible.push({ target, boundary: boundaryMap.get(String(target.id)) || null, hasBoundary, index: targetIndex });
  }
  const existingRows = publish && eligible.length
    ? await loadExistingPublishedRows(supabase, eligible.map((item) => String(item.target.id)))
    : new Map();
  return { canonical, boundaryMap, eligible, skippedNoGeometry, existingRows };
}

async function processResolvedTargets({
  supabase, geometryClient, metadata, staticUnavailable, siteHistoryProvider,
  canonical, eligible, existingRows, publish, datasetVersions, env, log, totals, evaluatedAt,
  mode = 'incremental', maxProcess = Infinity, forceRecompute = false, replaceExisting = false,
}) {
  if (!eligible.length) return { rows: [], processed: 0, skippedUnchanged: 0, skippedInvalid: 0, preserved: 0, stoppedEarly: false, consumedIndex: null };
  const targetsForHistory = eligible.map((item) => item.target);
  const siteHistory = await resolveSiteHistoryForChunk({
    supabase, workerClient: geometryClient, canonical, targets: targetsForHistory,
    siteHistoryProvider, fixtureBoundaries: null, env, log,
  });
  const rows = [];
  let processed = 0;
  let skippedUnchanged = 0;
  let skippedInvalid = 0;
  let preserved = 0;
  let stoppedEarly = false;
  let consumedIndex = null;
  for (const item of eligible) {
    if (processed >= maxProcess) {
      stoppedEarly = true;
      consumedIndex = Number.isInteger(item.index) ? item.index - 1 : null;
      break;
    }
    const { target, boundary, hasBoundary } = item;
    const existing = existingRows.get(String(target.id));
    const decision = forceRecompute
      ? { recompute: true, reason: 'provenance_mismatch' }
      : mode === 'reconcile-gap'
        ? shouldReconcileGapTarget({ existing, hasBoundary })
        : shouldRecomputeIncrementalTarget({
          existing,
          targetUpdatedAt: target.updated_at,
          manifestHash: metadata.manifestHash,
          hasBoundary,
        });
    if (!decision.recompute) {
      skippedUnchanged += 1;
      continue;
    }
    const method = boundary ? 'boundary' : 'point';
    let lonLat = null;
    if (!boundary) {
      lonLat = await gridToLonLat(geometryClient, target);
      if (!lonLat) {
        skippedInvalid += 1;
        continue;
      }
    }
    const targetArea = boundary
      ? await setOnDemandTarget(geometryClient, { geometry: boundary.geometry })
      : await setOnDemandTarget(geometryClient, { point: lonLat });
    const bbox = boundary
      ? geometryBBox(boundary.geometry)
      : { west: lonLat.longitude, south: lonLat.latitude, east: lonLat.longitude, north: lonLat.latitude };
    const results = [];
    const queryResults = await mapWithConcurrency(ENABLED_DATASETS, 4, (dataset) => queryOfficialDataset(dataset, bbox, ON_DEMAND_RADIUS_M));
    for (let datasetIndex = 0; datasetIndex < ENABLED_DATASETS.length; datasetIndex += 1) {
      const dataset = ENABLED_DATASETS[datasetIndex];
      const meta = metadata.info.get(dataset.id);
      const query = queryResults[datasetIndex];
      if (!query.ok) throw new Error(`incremental_source_query_failed:${dataset.id}:${query.error}`);
      if (query.truncated) throw new Error(`incremental_source_query_truncated:${dataset.id}:possible_dense_area`);
      await loadOnDemandFeatures(geometryClient, dataset, query.features);
      const screen = await screenOnDemandDataset(geometryClient, {
        dataset,
        method,
        targetAreaM2: targetArea.area_m2,
        radiusM: ON_DEMAND_RADIUS_M,
      });
      results.push(buildDatasetResult(dataset, meta, method, screen, evaluatedAt));
    }
    for (const itemResult of staticUnavailable) results.push({ ...itemResult });
    if (siteHistory) {
      results.push(siteHistoryResultForApplication({
        applicationId: String(target.id),
        available: siteHistory.available,
        boundaryIds: siteHistory.boundaryIds,
        incompleteApplicationIds: siteHistory.incompleteApplicationIds,
        historyMap: siteHistory.historyMap,
        unavailableReason: siteHistory.unavailableReason,
      }));
    }
    const computed = {
      version: 2,
      method,
      evaluated_at: evaluatedAt,
      disclaimer: DISCLAIMER,
      nearby_radius_m: ON_DEMAND_RADIUS_M,
      ...(method === 'point' ? { screening_note: POINT_ONLY_NOTE } : {}),
      results,
    };
    const mergedCandidate = existing && !replaceExisting ? mergeEnrichmentPreservingRicher(existing.enrichment, computed) : null;
    if (mergedCandidate?._merge?.preserved_existing_results > 0) preserved += 1;
    const merged = mergedCandidate ? stripInternalMergeMeta(mergedCandidate) : computed;
    const bytes = Buffer.byteLength(JSON.stringify(merged));
    totals.payload_bytes += bytes;
    if (bytes > totals.max_payload_bytes) totals.max_payload_bytes = bytes;
    rows.push({
      planning_application_id: target.id,
      enrichment: merged,
      method: merged.method === 'boundary' ? 'boundary' : 'point',
      computed_at: evaluatedAt,
      updated_at: evaluatedAt,
      source_worker_run: process.env.GITHUB_RUN_ID ? `github-actions:${process.env.GITHUB_RUN_ID}` : null,
      ...(publish ? { dataset_versions: datasetVersions } : {}),
    });
    processed += 1;
    if (mode === 'reconcile-gap') totals.reconciled_gap_rows += 1;
    if (mode === 'reconcile-point') totals.reconciled_point_rows += 1;
    if (mode === 'reconcile-provenance') totals.reconciled_provenance_rows += 1;
    if (method === 'boundary') totals.boundary_method_rows += 1;
    log(`incremental ${mode} target ${target.id}: method=${method} results=${results.length} bytes=${bytes} reason=${decision.reason}`);
  }
  if (publish && rows.length) await upsertRows(supabase, rows, log);
  return { rows, processed, skippedUnchanged, skippedInvalid, preserved, stoppedEarly, consumedIndex };
}

async function runPointRowReconciliation({
  supabase, geometryClient, metadata, staticUnavailable, siteHistoryProvider,
  checkpointOp, publish, datasetVersions, env, log, totals, evaluatedAt, plan, restart,
}) {
  if (totals.processed >= plan.limit) return;
  const existingState = publish && !restart ? await checkpointOp((client) => readJobCursor(client, RECONCILE_POINT_ROWS_KEY)) : null;
  const resolved = resolveReconcileCursor(existingState, { restart, key: RECONCILE_POINT_ROWS_KEY });
  let cursor = { ...(resolved.cursor || {}) };
  let completedAt = cursor.completed_at ? Date.parse(cursor.completed_at) : null;
  if (Number.isFinite(completedAt) && Date.now() - completedAt < POINT_RECONCILE_REPEAT_DAYS * 86_400_000) {
    totals.reconcile_point_skipped_recent = 1;
    return;
  }
  if (Number.isFinite(completedAt)) cursor = { lastUpdatedAt: null, lastId: null, scanned: Number(cursor.scanned_total || 0), processed: Number(cursor.processed_total || 0), sweepsCompleted: 0 };
  const pageSize = Math.max(1, Math.min(100, Number(env.INCREMENTAL_POINT_RECONCILE_PAGE || DEFAULT_POINT_RECONCILE_PAGE) || DEFAULT_POINT_RECONCILE_PAGE));
  const maxPages = Math.max(1, Math.min(100, Number(env.INCREMENTAL_POINT_RECONCILE_MAX_PAGES || 20) || 20));
  for (let pageIndex = 0; pageIndex < maxPages && totals.processed < plan.limit; pageIndex += 1) {
    const remaining = plan.limit - totals.processed;
    const fetchLimit = Math.max(1, Math.min(pageSize, remaining));
    const rows = await fetchPointRowsPage(supabase, {
      cursor: { lastUpdatedAt: cursor.lastUpdatedAt || cursor.last_updated_at || null, lastId: cursor.lastId || cursor.last_application_id || null },
      fetchLimit,
    });
    if (!rows.length) {
      if (publish) {
        await checkpointOp((client) => writeJobCursor(client, RECONCILE_POINT_ROWS_KEY, buildPointRowReconcileCursor({
          lastUpdatedAt: null,
          lastApplicationId: null,
          scanned: Number(cursor.scanned || 0),
          processed: Number(cursor.processed || 0),
          completed: true,
        }), 'completed', null, true));
      }
      totals.reconcile_point_completed = 1;
      return;
    }
    const ids = rows.map((row) => String(row.planning_application_id));
    const applications = await loadApplicationsByIds(supabase, ids);
    const targets = rows
      .map((row) => applications.get(String(row.planning_application_id)))
      .filter(Boolean);
    const existingMap = new Map(rows.map((row) => [String(row.planning_application_id), row]));
    let processedOnPage = 0;
    if (targets.length) {
      const page = await resolveTargetPage({ supabase, env, publish, targets, log });
      // Only boundary-aware re-screening is useful for point rows; without a
      // newly available boundary the existing point row is kept unchanged.
      const boundaryEligible = page.eligible.filter((item) => item.hasBoundary);
      const result = await processResolvedTargets({
        supabase, geometryClient, metadata, staticUnavailable, siteHistoryProvider,
        canonical: page.canonical, eligible: boundaryEligible, existingRows: existingMap,
        publish, datasetVersions, env, log, totals, evaluatedAt, mode: 'reconcile-point',
        maxProcess: plan.limit - totals.processed,
      });
      processedOnPage = result.processed;
      totals.processed += result.processed;
    }
    const last = rows[rows.length - 1];
    const lastUpdatedAt = last.updated_at;
    const lastId = String(last.planning_application_id);
    cursor = {
      lastUpdatedAt,
      lastId,
      scanned: Number(cursor.scanned || 0) + rows.length,
      processed: Number(cursor.processed || 0) + processedOnPage,
    };
    if (publish) {
      await checkpointOp((client) => writeJobCursor(client, RECONCILE_POINT_ROWS_KEY, buildPointRowReconcileCursor({
        lastUpdatedAt,
        lastApplicationId: lastId,
        scanned: cursor.scanned,
        processed: cursor.processed,
      }), 'in_progress'));
    }
    if (rows.length < fetchLimit) {
      if (publish) {
        await checkpointOp((client) => writeJobCursor(client, RECONCILE_POINT_ROWS_KEY, buildPointRowReconcileCursor({
          lastUpdatedAt: null,
          lastApplicationId: null,
          scanned: cursor.scanned,
          processed: cursor.processed,
          completed: true,
        }), 'completed', null, true));
      }
      totals.reconcile_point_completed = 1;
      return;
    }
  }
}

async function runCoverageGapReconciliation({
  supabase, geometryClient, metadata, staticUnavailable, siteHistoryProvider,
  checkpointOp, publish, datasetVersions, env, log, totals, evaluatedAt, plan, restart,
}) {
  if (totals.processed >= plan.limit) return;
  const existingState = publish && !restart ? await checkpointOp((client) => readJobCursor(client, RECONCILE_GAP_SWEEP_KEY)) : null;
  const gapRestart = restart || /^(?:1|true|yes)$/i.test(String(env.INCREMENTAL_GAP_RESTART || ""));
  const resolved = resolveReconcileCursor(existingState, { restart: gapRestart, key: RECONCILE_GAP_SWEEP_KEY });
  let cursor = { ...(resolved.cursor || {}) };
  if (Number.isFinite(Date.parse(cursor.completed_at || ''))) {
    cursor = { sweepsCompleted: Number(cursor.sweeps_completed || 0), scanned: Number(cursor.scanned_total || 0), processed: Number(cursor.processed_total || 0) };
  }
  const pageSize = Math.max(1, Math.min(250, Number(env.INCREMENTAL_GAP_SWEEP_PAGE || DEFAULT_GAP_SWEEP_PAGE) || DEFAULT_GAP_SWEEP_PAGE));
  const maxPages = Math.max(1, Math.min(100, Number(env.INCREMENTAL_GAP_SWEEP_MAX_PAGES || DEFAULT_MAX_GAP_SCAN_PAGES) || DEFAULT_MAX_GAP_SCAN_PAGES));
  for (let pageIndex = 0; pageIndex < maxPages && totals.processed < plan.limit; pageIndex += 1) {
    const remaining = plan.limit - totals.processed;
    const fetchLimit = Math.max(1, Math.min(pageSize, remaining));
    const targets = await fetchGapApplicationsPage(supabase, {
      cursor: {
        lastRegistrationDate: cursor.lastRegistrationDate || cursor.last_registration_date || null,
        lastId: cursor.lastId || cursor.last_id || null,
      },
      fetchLimit,
    });
    if (!targets.length) {
      const sweeps = Number(cursor.sweepsCompleted || cursor.sweeps_completed || 0) + 1;
      if (publish) {
        await checkpointOp((client) => writeJobCursor(client, RECONCILE_GAP_SWEEP_KEY, buildGapSweepCursor({
          lastRegistrationDate: null,
          lastId: null,
          scanned: Number(cursor.scanned || 0),
          processed: Number(cursor.processed || 0),
          sweepsCompleted: sweeps,
          completed: false,
        }), 'completed', null, true));
      }
      totals.reconcile_gap_sweeps = sweeps;
      totals.reconcile_gap_completed = 1;
      return;
    }
    const page = await resolveTargetPage({ supabase, env, publish, targets, log });
    const existingRows = publish && page.eligible.length
      ? await loadExistingPublishedRows(supabase, page.eligible.map((item) => String(item.target.id)))
      : new Map();
    // In the gap sweep only fill missing rows and re-screen point-only rows
    // that now have a canonical boundary. Existing rows are otherwise skipped
    // so updated-application backlog cannot starve genuine coverage gaps.
    const gapResult = await processResolvedTargets({
      supabase, geometryClient, metadata, staticUnavailable, siteHistoryProvider,
      canonical: page.canonical, eligible: page.eligible, existingRows,
      publish, datasetVersions, env, log, totals, evaluatedAt, mode: 'reconcile-gap',
      maxProcess: plan.limit - totals.processed,
    });
    totals.processed += gapResult.processed;
    const last = targets[targets.length - 1];
    cursor = {
      lastRegistrationDate: String(last.registration_date).slice(0, 10),
      lastId: last.id,
      scanned: Number(cursor.scanned || 0) + targets.length,
      processed: Number(cursor.processed || 0) + gapResult.processed,
      sweepsCompleted: Number(cursor.sweepsCompleted || 0),
    };
    if (publish) {
      await checkpointOp((client) => writeJobCursor(client, RECONCILE_GAP_SWEEP_KEY, buildGapSweepCursor({
        lastRegistrationDate: cursor.lastRegistrationDate,
        lastId: cursor.lastId,
        scanned: cursor.scanned,
        processed: cursor.processed,
        sweepsCompleted: cursor.sweepsCompleted,
      }), 'in_progress'));
    }
    if (targets.length < fetchLimit) {
      if (publish) {
        await checkpointOp((client) => writeJobCursor(client, RECONCILE_GAP_SWEEP_KEY, buildGapSweepCursor({
          lastRegistrationDate: null,
          lastId: null,
          scanned: cursor.scanned,
          processed: cursor.processed,
          sweepsCompleted: cursor.sweepsCompleted + 1,
          completed: false,
        }), 'completed', null, true));
      }
      totals.reconcile_gap_sweeps = cursor.sweepsCompleted + 1;
      totals.reconcile_gap_completed = 1;
      return;
    }
  }
}

async function fetchProvenanceMismatchPage(supabase, { afterApplicationId = null, limit = 50 } = {}) {
  const { data, error } = await supabase.rpc('openlist_site_intelligence_reconciliation_candidates', {
    p_after_application_id: afterApplicationId,
    p_limit: limit,
    p_min_registration_date: MIN_INCREMENTAL_REGISTRATION_DATE,
  });
  if (error) throw new Error(`incremental_provenance_reconcile_read_failed: ${String(error.message || error).slice(0, 200)}`);
  return Array.isArray(data) ? data : [];
}

async function runProvenanceReconciliation({
  supabase, geometryClient, metadata, staticUnavailable, siteHistoryProvider,
  checkpointOp, publish, datasetVersions, env, log, totals, evaluatedAt, plan, restart,
}) {
  if (!publish) {
    totals.reconcile_provenance_skipped_preview = 1;
    return;
  }
  if (totals.processed >= plan.limit) return;
  const existingState = publish && !restart
    ? await checkpointOp((client) => readJobCursor(client, RECONCILE_PROVENANCE_KEY))
    : null;
  const resolved = resolveReconcileCursor(existingState, { restart, key: RECONCILE_PROVENANCE_KEY });
  let cursor = { ...(resolved.cursor || {}) };
  if (Number.isFinite(Date.parse(cursor.completed_at || ''))) {
    cursor = { last_application_id: null, scanned_total: 0, processed_total: 0 };
  }
  const pageSize = Math.max(1, Math.min(200, Number(env.INCREMENTAL_PROVENANCE_PAGE || 50) || 50));
  const maxPages = Math.max(1, Math.min(100, Number(env.INCREMENTAL_PROVENANCE_MAX_PAGES || 20) || 20));
  for (let pageIndex = 0; pageIndex < maxPages && totals.processed < plan.limit; pageIndex += 1) {
    const remaining = plan.limit - totals.processed;
    const fetchLimit = Math.max(1, Math.min(pageSize, remaining));
    const rows = await fetchProvenanceMismatchPage(supabase, {
      afterApplicationId: cursor.last_application_id || null,
      limit: fetchLimit,
    });
    if (!rows.length) {
      await checkpointOp((client) => writeJobCursor(client, RECONCILE_PROVENANCE_KEY, buildProvenanceReconcileCursor({
        lastApplicationId: null,
        scanned: Number(cursor.scanned_total || 0),
        processed: Number(cursor.processed_total || 0),
        completed: true,
      }), 'completed', null, true));
      totals.reconcile_provenance_completed = 1;
      return;
    }
    const ids = rows.map((row) => String(row.application_id));
    const applications = await loadApplicationsByIds(supabase, ids);
    const targets = ids.map((id) => applications.get(id)).filter(Boolean);
    let processedOnPage = 0;
    if (targets.length) {
      const page = await resolveTargetPage({ supabase, env, publish, targets, log });
      const existingRows = page.eligible.length
        ? await loadExistingPublishedRows(supabase, page.eligible.map((item) => String(item.target.id)))
        : new Map();
      if (page.eligible.length) {
        const result = await processResolvedTargets({
          supabase, geometryClient, metadata, staticUnavailable, siteHistoryProvider,
          canonical: page.canonical, eligible: page.eligible, existingRows,
          publish, datasetVersions, env, log, totals, evaluatedAt, mode: 'reconcile-provenance',
          maxProcess: plan.limit - totals.processed, forceRecompute: true, replaceExisting: true,
        });
        processedOnPage = result.processed;
        totals.processed += result.processed;
      }
    }
    const lastId = String(rows[rows.length - 1].application_id);
    const next = {
      last_application_id: lastId,
      scanned_total: Number(cursor.scanned_total || 0) + rows.length,
      processed_total: Number(cursor.processed_total || 0) + processedOnPage,
    };
    cursor = next;
    if (rows.length < fetchLimit) {
      await checkpointOp((client) => writeJobCursor(client, RECONCILE_PROVENANCE_KEY, buildProvenanceReconcileCursor({
        lastApplicationId: null,
        scanned: next.scanned_total,
        processed: next.processed_total,
        completed: true,
      }), 'completed', null, true));
      totals.reconcile_provenance_completed = 1;
      return;
    }
    await checkpointOp((client) => writeJobCursor(client, RECONCILE_PROVENANCE_KEY, buildProvenanceReconcileCursor({
      lastApplicationId: lastId,
      scanned: next.scanned_total,
      processed: next.processed_total,
    }), 'in_progress'));
  }
}

export async function runIncremental({
  publish = false,
  limit = 0,
  since = '',
  restart = false,
  batchSize = 10,
  reconcile = true,
  log = console.log,
  env = process.env,
} = {}) {
  const startedMs = Date.now();
  const plan = normalizeIncrementalPlan({ publish, limit, since, env });
  if (publish && !env.WORKER_DATABASE_URL) throw new Error('incremental_publication_requires_worker_checkpoint');
  const supabase = createProductionClient(env);
  const geometryUrl = env.GEO_GEOMETRY_DATABASE_URL || env.WORKER_DATABASE_URL;
  if (!geometryUrl) throw new Error('GEO_GEOMETRY_DATABASE_URL is required');
  const geometryClient = createWorkerClient(geometryUrl);
  await geometryClient.connect();
  // Publication checkpoints are short-lived connections so an idle pooler
  // connection during long compute batches cannot break the next checkpoint.
  // A pg Client cannot be reconnected after end(), so each checkpoint
  // operation opens and closes its own connection.
  const checkpointOp = async (operation) => {
    if (!publish || !env.WORKER_DATABASE_URL) throw new Error('incremental_publication_requires_worker_checkpoint');
    const client = createWorkerClient(env.WORKER_DATABASE_URL);
    await client.connect();
    try { return await operation(client); } finally { await client.end().catch(() => {}); }
  };
  try {
    await ensureOnDemandWorkspace(geometryClient);
    const metadata = await loadDatasetMetadata(ENABLED_DATASETS);
    let existingCheckpoint = null;
    if (publish && !restart) existingCheckpoint = await checkpointOp((client) => readJobCursor(client, INCREMENTAL_JOB_KEY));
    const cursorState = resolveIncrementalCursor(existingCheckpoint, {
      manifestHash: metadata.manifestHash,
      since: plan.since,
      restart,
      lookbackHours: Number(env.INCREMENTAL_LOOKBACK_HOURS || 24),
    });
    const siteHistoryProvider = await buildSiteHistoryProvider({ supabase, env });
    const staticUnavailable = unavailableDatasetResults();
    const totals = {
      mode: 'incremental',
      scope: INCREMENTAL_SCOPE,
      min_registration_date: MIN_INCREMENTAL_REGISTRATION_DATE,
      publish: plan.publish,
      limit: plan.limit,
      processed: 0,
      scanned: 0,
      eligible_targets: 0,
      skipped_unchanged: 0,
      skipped_no_geometry: 0,
      skipped_invalid_coords: 0,
      preserved_richer_rows: 0,
      batches: 0,
      payload_bytes: 0,
      average_payload_bytes: 0,
      max_payload_bytes: 0,
      boundary_method_rows: 0,
      reconciled_point_rows: 0,
      reconciled_gap_rows: 0,
      reconciled_provenance_rows: 0,
      source_manifest_hash: metadata.manifestHash,
      source_count: metadata.manifest.length,
    };
    let lastUpdatedAt = cursorState.lastUpdatedAt;
    let lastId = cursorState.lastId;
    let processedTotal = cursorState.processedTotal;
    const evalStarted = Date.now();
    const maxScanPages = Math.max(1, Number(env.INCREMENTAL_MAX_SCAN_PAGES || DEFAULT_MAX_SCAN_PAGES) || DEFAULT_MAX_SCAN_PAGES);
    for (let scanPage = 0; scanPage < maxScanPages && totals.processed < plan.limit; scanPage += 1) {
      const remaining = plan.limit - totals.processed;
      const fetchLimit = Math.min(Math.max(1, Math.min(25, Number(batchSize) || 10)), Math.max(1, plan.limit));
      const targets = await fetchChangedApplicationsPage(supabase, {
        cursor: { lastUpdatedAt, lastId, initialSince: cursorState.initialSince },
        fetchLimit,
      });
      if (!targets.length) break;
      totals.batches += 1;
      totals.scanned += targets.length;
      const page = await resolveTargetPage({ supabase, env, publish, targets, log });
      totals.skipped_no_geometry += page.skippedNoGeometry;
      totals.eligible_targets += page.eligible.length;
      const result = await processResolvedTargets({
        supabase, geometryClient, metadata, staticUnavailable, siteHistoryProvider,
        canonical: page.canonical, eligible: page.eligible, existingRows: page.existingRows,
        publish, datasetVersions: metadata.datasetVersions, env, log, totals, evaluatedAt: new Date().toISOString(),
        mode: 'incremental', maxProcess: remaining,
      });
      totals.processed += result.processed;
      totals.skipped_unchanged += result.skippedUnchanged;
      totals.skipped_invalid_coords += result.skippedInvalid;
      totals.preserved_richer_rows += result.preserved;
      const consumedTargets = result.stoppedEarly
        ? (result.consumedIndex >= 0 ? targets.slice(0, result.consumedIndex + 1) : [])
        : targets;
      if (!consumedTargets.length) break;
      const nextCursor = advanceIncrementalCursor({ lastUpdatedAt, lastId, processedTotal }, consumedTargets);
      lastUpdatedAt = nextCursor.lastUpdatedAt;
      lastId = nextCursor.lastId;
      processedTotal = nextCursor.processedTotal;
      if (publish) {
        await checkpointOp((client) => writeJobCursor(client, INCREMENTAL_JOB_KEY, buildIncrementalCursor({
          manifestHash: metadata.manifestHash,
          manifest: metadata.manifest,
          lastUpdatedAt,
          lastId,
          initialSince: cursorState.initialSince,
          processedTotal,
        }), 'in_progress'));
      }
      if (result.stoppedEarly || targets.length < fetchLimit) break;
    }
    if (publish) {
      await checkpointOp((client) => writeJobCursor(client, INCREMENTAL_JOB_KEY, buildIncrementalCursor({
        manifestHash: metadata.manifestHash,
        manifest: metadata.manifest,
        lastUpdatedAt,
        lastId,
        initialSince: cursorState.initialSince,
        processedTotal,
        completed: true,
      }), 'completed', null, true));
    }
    if (reconcile && publish && totals.processed < plan.limit) {
      await runProvenanceReconciliation({
        supabase, geometryClient, metadata, staticUnavailable, siteHistoryProvider,
        checkpointOp, publish, datasetVersions: metadata.datasetVersions, env, log, totals,
        evaluatedAt: new Date().toISOString(), plan, restart,
      });
    }
    if (reconcile && totals.processed < plan.limit) {
      await runPointRowReconciliation({
        supabase, geometryClient, metadata, staticUnavailable, siteHistoryProvider,
        checkpointOp, publish, datasetVersions: metadata.datasetVersions, env, log, totals,
        evaluatedAt: new Date().toISOString(), plan, restart,
      });
    }
    if (reconcile && totals.processed < plan.limit) {
      await runCoverageGapReconciliation({
        supabase, geometryClient, metadata, staticUnavailable, siteHistoryProvider,
        checkpointOp, publish, datasetVersions: metadata.datasetVersions, env, log, totals,
        evaluatedAt: new Date().toISOString(), plan, restart,
      });
    }
    if (totals.processed) totals.average_payload_bytes = Math.round(totals.payload_bytes / totals.processed);
    const summary = {
      ...totals,
      runtime_ms: Date.now() - startedMs,
      processing_runtime_ms: Date.now() - evalStarted,
      ...(publish ? { checkpoint_last_updated_at: lastUpdatedAt, checkpoint_last_id: lastId, processed_total: processedTotal } : {}),
    };
    log(JSON.stringify(summary));
    return summary;
  } finally {
    await geometryClient.end().catch(() => {});
  }
}

export function parseIncrementalArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (const token of argv) {
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq === -1) args[token.slice(2)] = true;
    else args[token.slice(2, eq)] = token.slice(eq + 1);
  }
  return {
    publish: args.publish === true || args.publish === 'true',
    limit: args.limit === undefined ? 0 : Number(args.limit),
    since: args.since !== undefined ? String(args.since) : '',
    restart: args.restart === true || args.restart === 'true',
    reconcile: args.reconcile === undefined ? true : !(args.reconcile === false || args.reconcile === 'false'),
    batchSize: Math.max(1, Math.min(25, Number(args['batch-size'] || 10) || 10)),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseIncrementalArgs();
  runIncremental(options).then((summary) => {
    if (process.env.GITHUB_STEP_SUMMARY) {
      const lines = ['### National geo incremental refresh', '', `Publish: **${summary.publish}** | Limit: **${summary.limit}** | Processed: **${summary.processed}** | Runtime: ${Math.round((summary.runtime_ms || 0) / 1000)}s`, ''];
      if (summary.average_payload_bytes) lines.push(`Average payload: ${summary.average_payload_bytes} bytes; max: ${summary.max_payload_bytes} bytes; preserved richer rows: ${summary.preserved_richer_rows}.`);
      lines.push(`Scope: ${summary.scope}; scanned: ${summary.scanned}; skipped unchanged: ${summary.skipped_unchanged}; skipped no geometry: ${summary.skipped_no_geometry}; reconciled provenance rows: ${summary.reconciled_provenance_rows}; reconciled point rows: ${summary.reconciled_point_rows}; reconciled gaps: ${summary.reconciled_gap_rows}.`);
      lines.push(`Source manifest: ${summary.source_manifest_hash} (${summary.source_count} sources).`);
      import('node:fs').then(({ appendFileSync }) => { try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`); } catch { /* non-fatal */ } });
    }
  }).catch((error) => {
    console.error(`National geo incremental refresh failed: ${redactError(error)}`);
    process.exit(1);
  });
}
