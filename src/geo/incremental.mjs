// Reliable incremental refresh for newly added or amended planning
// applications even when external geographic datasets are unchanged. Fetches
// bounded official-source subsets on demand into throwaway PostGIS, computes
// compact enrichment (with canonical boundaries/site history when available)
// and optionally publishes bounded, protected results. No production geometry
// or Neon geometry is stored; planning_development_links is never modified.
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
  advanceIncrementalCursor,
  buildIncrementalCursor,
  combineIncrementalApplicationPages,
  normalizeIncrementalPlan,
  resolveIncrementalCursor,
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
    .not('grid_easting', 'is', null)
    .not('grid_northing', 'is', null)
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

export async function runIncremental({
  publish = false,
  limit = 0,
  since = '',
  restart = false,
  batchSize = 10,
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
  const checkpointClient = publish
    ? (geometryUrl === env.WORKER_DATABASE_URL ? geometryClient : createWorkerClient(env.WORKER_DATABASE_URL))
    : null;
  if (checkpointClient && checkpointClient !== geometryClient) await checkpointClient.connect();
  try {
    await ensureOnDemandWorkspace(geometryClient);
    const metadata = await loadDatasetMetadata(ENABLED_DATASETS);
    let existingCheckpoint = null;
    if (publish && !restart) existingCheckpoint = await readJobCursor(checkpointClient, INCREMENTAL_JOB_KEY);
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
      publish: plan.publish,
      limit: plan.limit,
      processed: 0,
      preserved_richer_rows: 0,
      batches: 0,
      payload_bytes: 0,
      average_payload_bytes: 0,
      max_payload_bytes: 0,
      boundary_method_rows: 0,
      source_manifest_hash: metadata.manifestHash,
      source_count: metadata.manifest.length,
    };
    let lastUpdatedAt = cursorState.lastUpdatedAt;
    let lastId = cursorState.lastId;
    let processedTotal = cursorState.processedTotal;
    const evalStarted = Date.now();
    while (totals.processed < plan.limit) {
      const remaining = plan.limit - totals.processed;
      const fetchLimit = Math.min(Math.max(1, Math.min(25, Number(batchSize) || 10)), remaining);
      const targets = await fetchChangedApplicationsPage(supabase, {
        cursor: { lastUpdatedAt, lastId, initialSince: cursorState.initialSince },
        fetchLimit,
      });
      if (!targets.length) break;
      totals.batches += 1;
      const canonical = await loadCanonicalBoundaries({
        supabase,
        applicationIds: targets.map((target) => String(target.id)),
        env,
        log,
      });
      if (publish && !canonical.available) {
        throw new Error(`incremental_canonical_boundary_path_unavailable:${canonical.reason || 'unavailable'}`);
      }
      const boundaryMap = new Map((canonical.boundaries || []).map((boundary) => [String(boundary.application_id), boundary]));
      const siteHistory = await resolveSiteHistoryForChunk({
        supabase, workerClient: geometryClient, canonical, targets,
        siteHistoryProvider, fixtureBoundaries: null, env, log,
      });
      const existingRows = publish ? await loadExistingPublishedRows(supabase, targets.map((target) => target.id)) : new Map();
      const rows = [];
      const now = new Date().toISOString();
      for (const target of targets) {
        const boundary = boundaryMap.get(String(target.id)) || null;
        const lonLat = await gridToLonLat(geometryClient, target);
        if (!boundary && !lonLat) throw new Error(`incremental_target_coordinates_invalid:${target.id}`);
        const method = boundary ? 'boundary' : 'point';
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
          results.push(buildDatasetResult(dataset, meta, method, screen, now));
        }
        for (const item of staticUnavailable) results.push({ ...item });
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
          evaluated_at: now,
          disclaimer: DISCLAIMER,
          nearby_radius_m: ON_DEMAND_RADIUS_M,
          ...(method === 'point' ? { screening_note: POINT_ONLY_NOTE } : {}),
          results,
        };
        const existing = existingRows.get(String(target.id));
        const mergedCandidate = existing ? mergeEnrichmentPreservingRicher(existing.enrichment, computed) : null;
        if (mergedCandidate?._merge?.preserved_existing_results > 0) totals.preserved_richer_rows += 1;
        const merged = mergedCandidate ? stripInternalMergeMeta(mergedCandidate) : computed;
        const bytes = Buffer.byteLength(JSON.stringify(merged));
        totals.payload_bytes += bytes;
        if (bytes > totals.max_payload_bytes) totals.max_payload_bytes = bytes;
        rows.push({
          planning_application_id: target.id,
          enrichment: merged,
          method: merged.method === 'boundary' ? 'boundary' : 'point',
          computed_at: now,
          updated_at: now,
          source_worker_run: process.env.GITHUB_RUN_ID ? `github-actions:${process.env.GITHUB_RUN_ID}` : null,
          ...(publish ? { dataset_versions: metadata.datasetVersions } : {}),
        });
        totals.processed += 1;
        if (method === 'boundary') totals.boundary_method_rows += 1;
        log(`incremental target ${target.id}: method=${method} results=${results.length} bytes=${bytes}`);
      }
      if (publish) await upsertRows(supabase, rows, log);
      const nextCursor = advanceIncrementalCursor({ lastUpdatedAt, lastId, processedTotal }, targets);
      lastUpdatedAt = nextCursor.lastUpdatedAt;
      lastId = nextCursor.lastId;
      processedTotal = nextCursor.processedTotal;
      if (publish) {
        await writeJobCursor(checkpointClient, INCREMENTAL_JOB_KEY, buildIncrementalCursor({
          manifestHash: metadata.manifestHash,
          manifest: metadata.manifest,
          lastUpdatedAt,
          lastId,
          initialSince: cursorState.initialSince,
          processedTotal,
        }), 'in_progress');
      }
      if (targets.length < fetchLimit) break;
    }
    if (publish) {
      await writeJobCursor(checkpointClient, INCREMENTAL_JOB_KEY, buildIncrementalCursor({
        manifestHash: metadata.manifestHash,
        manifest: metadata.manifest,
        lastUpdatedAt,
        lastId,
        initialSince: cursorState.initialSince,
        processedTotal,
        completed: true,
      }), 'completed', null, true);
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
    if (checkpointClient && checkpointClient !== geometryClient) await checkpointClient.end().catch(() => {});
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
    batchSize: Math.max(1, Math.min(25, Number(args['batch-size'] || 10) || 10)),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseIncrementalArgs();
  runIncremental(options).then((summary) => {
    if (process.env.GITHUB_STEP_SUMMARY) {
      const lines = ['### National geo incremental refresh', '', `Publish: **${summary.publish}** | Limit: **${summary.limit}** | Processed: **${summary.processed}** | Runtime: ${Math.round((summary.runtime_ms || 0) / 1000)}s`, ''];
      if (summary.average_payload_bytes) lines.push(`Average payload: ${summary.average_payload_bytes} bytes; max: ${summary.max_payload_bytes} bytes; preserved richer rows: ${summary.preserved_richer_rows}.`);
      lines.push(`Source manifest: ${summary.source_manifest_hash} (${summary.source_count} sources).`);
      import('node:fs').then(({ appendFileSync }) => { try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`); } catch { /* non-fatal */ } });
    }
  }).catch((error) => {
    console.error(`National geo incremental refresh failed: ${redactError(error)}`);
    process.exit(1);
  });
}
