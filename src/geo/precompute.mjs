// Bounded worker-side precompute and publication of compact geographic
// screening results for planning applications. Reads only coordinate fields
// from the production planning table through the server-side API, computes
// enrichment against active geo snapshots in the worker database, and
// optionally upserts compact per-application JSON into the approved
// server-only production table. Logs contain aggregate counts only.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { classifyPlanningGrid } from './geometry.mjs';
import { createWorkerClient, readJobCursor, redactError, writeJobCursor } from './store.mjs';

const DISCLAIMER = 'Geographic screening only. Results show mapped dataset intersections or proximity and are not a formal planning, flood-risk, environmental, legal or property determination. Missing coverage or a missing mapped feature does not confirm that no constraint applies.';
const DEFAULT_RADIUS_M = 300;
const PILOT_DEFAULT_LIMIT = 250;
const PUBLISH_CHUNK_SIZE = 100;

const DATASET_CAVEATS = {
  niah_buildings: ['NIAH inclusion is an inventory record and is not the statutory Record of Protected Structures.'],
  smr_sites: ['SMR inclusion does not itself confer statutory protection.'],
  epa_radon_risk: ['Radon risk areas are predictions. A lower-risk area does not guarantee low radon levels; testing is the only way to know a building\u2019s radon level.'],
};

const UNAVAILABLE_REASONS = {
  opw_flood_maps: 'Not staged: licence does not permit commercial reuse',
  rzlt_final_map: 'Not staged: worker storage capacity limit',
  gzt_current_zoning: 'Not staged: worker storage capacity limit',
  smr_zones: 'Not staged: worker storage capacity limit',
  rps_local_authority: 'Not staged: fragmented local-authority registers',
  aca_local_authority: 'Not staged: fragmented local-authority designations',
  council_development_plan_zoning: 'Not staged: fragmented per-authority layers',
  derelict_sites_registers: 'Not staged: fragmented local-authority registers',
  public_development_land: 'Not staged: no authoritative national dataset',
  gsi_landslide_susceptibility: 'Not staged: official source host unavailable',
};

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function createProductionClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  // Preview runs use the least-privilege publishable/read-only key. Publication
  // and verification still require the service-role key and are refused below.
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_PREVIEW_READ_KEY;
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_PREVIEW_READ_KEY (preview) or SUPABASE_SERVICE_ROLE_KEY (publish/verify) are required');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

export async function loadEnrichmentDatasets(client) {
  const { rows } = await client.query(`
    select d.dataset_id, d.title, d.priority, d.category_group, d.coverage, d.coverage_notes, d.geometry_kind,
           d.enabled, d.status, d.acceptance_reason,
           s.snapshot_id, s.source_version, s.completed_at, s.accepted_count, s.status as snapshot_status
    from geo.datasets d
    left join geo.snapshots s on s.snapshot_id = d.current_snapshot_id
    where (d.enabled and d.status = 'active' and s.status = 'active')
       or (not d.enabled and d.priority in ('P0', 'P1'))
    order by d.refresh_priority asc, d.dataset_id asc
  `);
  const now = Date.now();
  const active = [];
  const unavailable = [];
  for (const row of rows) {
    if (row.enabled && row.status === 'active' && row.snapshot_id) {
      active.push({
        dataset_id: row.dataset_id,
        title: row.title,
        priority: row.priority,
        category_group: row.category_group,
        coverage: row.coverage,
        coverage_notes: row.coverage_notes,
        geometry_kind: row.geometry_kind,
        snapshot_id: row.snapshot_id,
        source_version: row.source_version,
        accepted_count: row.accepted_count,
        completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
        freshness_days: row.completed_at ? Math.max(0, Math.floor((now - new Date(row.completed_at).getTime()) / 86_400_000)) : null,
      });
    } else {
      unavailable.push({
        dataset_id: row.dataset_id,
        title: row.title,
        priority: row.priority,
        category_group: row.category_group,
        reason: UNAVAILABLE_REASONS[row.dataset_id] || (row.enabled ? 'No active snapshot' : 'Dataset not staged'),
      });
    }
  }
  return { active, unavailable };
}

export async function ensureBatchTempTable(client) {
  await client.query(`
    create temp table if not exists geo_target_batch (
      app_id uuid primary key,
      easting double precision,
      northing double precision,
      geom geometry(Point, 2157)
    )
  `);
}

async function loadBatchPoints(client, targets) {
  if (!targets.length) return 0;
  const payload = targets.map((t) => ({ app_id: t.id, easting: Number(t.grid_easting), northing: Number(t.grid_northing) }));
  await client.query('truncate geo_target_batch');
  await client.query(`
    insert into geo_target_batch (app_id, easting, northing, geom)
    select app_id, easting, northing,
      case
        when easting between 400000 and 800000 and northing between 450000 and 1000000
          then st_setsrid(st_makepoint(easting, northing), 2157)
        when easting between 0 and 400000 and northing between 0 and 500000
          then st_transform(st_setsrid(st_makepoint(easting, northing), 29903), 2157)
        else null
      end
    from jsonb_to_recordset($1::jsonb) as x(app_id uuid, easting double precision, northing double precision)
    on conflict (app_id) do nothing
  `, [JSON.stringify(payload)]);
  await client.query('delete from geo_target_batch where geom is null');
  const { rows } = await client.query('select app_id::text as app_id from geo_target_batch order by app_id');
  return rows.map((row) => row.app_id);
}

function groupByApp(rows) {
  const map = new Map();
  for (const row of rows) {
    const appId = row.app_id;
    if (!map.has(appId)) map.set(appId, []);
    map.get(appId).push(row);
  }
  return map;
}

function compactMatch(row, { includeDistance = false } = {}) {
  const match = { key: row.feature_key, name: row.name, category: row.category };
  if (includeDistance && row.distance_m !== undefined && row.distance_m !== null) match.distance_m = Number(row.distance_m);
  return match;
}

function baseDatasetResult(dataset) {
  const result = {
    dataset_id: dataset.dataset_id,
    title: dataset.title,
    priority: dataset.priority,
    category_group: dataset.category_group,
    coverage: dataset.coverage,
    relation: 'no_match',
    match_count: 0,
  };
  if (dataset.coverage === 'partial' && dataset.coverage_notes) result.coverage_notes = dataset.coverage_notes;
  return result;
}

function snapshotMeta(dataset) {
  return {
    source_version: dataset.source_version,
    completed_at: dataset.completed_at,
    freshness_days: dataset.freshness_days,
  };
}

function applyCaveats(result, dataset) {
  const caveats = DATASET_CAVEATS[dataset.dataset_id];
  if (caveats?.length) result.caveats = [...caveats];
}

export async function computeBatch(client, targets, datasets, { radiusM = DEFAULT_RADIUS_M, evaluatedAt = new Date().toISOString(), log = () => {} } = {}) {
  await client.query('begin');
  try {
    // Temporary table is created inside this batch transaction so every query
    // is pinned to the same connection/backend (safe with pooled endpoints) and
    // disappears on commit.
    await client.query(`
      create temp table geo_target_batch (
        app_id uuid primary key,
        easting double precision,
        northing double precision,
        geom geometry(Point, 2157)
      ) on commit drop
    `);
    const validIds = await loadBatchPoints(client, targets);
    const validSet = new Set(validIds);
    const perApp = new Map();
  for (const appId of validIds) {
    perApp.set(appId, {
      version: 1,
      method: 'point',
      evaluated_at: evaluatedAt,
      disclaimer: DISCLAIMER,
      nearby_radius_m: radiusM,
      results: [],
    });
  }
  const stats = { valid: validIds.length, skipped_invalid_coords: targets.length - validIds.length, datasets: {} };

  for (const dataset of datasets.active) {
    const datasetStat = { intersects: 0, nearby: 0, no_match: 0 };
    const resultsById = new Map();
    if (dataset.geometry_kind === 'point') {
      const { rows } = await client.query(`
        select t.app_id::text as app_id, n.feature_key, n.name, n.category, n.distance_m
        from geo_target_batch t
        join lateral (
          select f.feature_key, f.name, f.category,
                 round(st_distance(f.geom, t.geom)::numeric, 1) as distance_m
          from geo.features f
          where f.snapshot_id = $1
            and st_dwithin(f.geom, t.geom, $2)
          order by f.geom <-> t.geom
          limit 5
        ) n on true
      `, [dataset.snapshot_id, radiusM]);
      const grouped = groupByApp(rows);
      for (const appId of validIds) {
        const matches = grouped.get(appId) || [];
        matches.sort((a, b) => Number(a.distance_m) - Number(b.distance_m));
        const result = baseDatasetResult(dataset);
        result.snapshot = snapshotMeta(dataset);
        if (matches.length) {
          result.relation = 'nearby';
          result.match_count = matches.length;
          result.nearest_distance_m = Number(matches[0].distance_m);
          result.matches = matches.map((m) => compactMatch(m, { includeDistance: true }));
          applyCaveats(result, dataset);
          datasetStat.nearby += 1;
        } else {
          result.matches = [];
          datasetStat.no_match += 1;
        }
        resultsById.set(appId, result);
      }
    } else {
      const { rows: hitRows } = await client.query(`
        select t.app_id::text as app_id, f.feature_key, f.name, f.category
        from geo_target_batch t
        join lateral (
          select f.feature_key, f.name, f.category
          from geo.features f
          where f.snapshot_id = $1
            and f.geom && t.geom
            and st_intersects(f.geom, t.geom)
          order by f.name nulls last, f.feature_key
          limit 25
        ) f on true
      `, [dataset.snapshot_id]);
      const hits = groupByApp(hitRows);
      const withoutHits = validIds.filter((appId) => !hits.has(appId));
      let nearest = new Map();
      if (withoutHits.length) {
        const { rows: nearestRows } = await client.query(`
          select t.app_id::text as app_id, n.feature_key, n.name, n.category, n.distance_m
          from geo_target_batch t
          join lateral (
            select f.feature_key, f.name, f.category,
                   round(st_distance(f.geom, t.geom)::numeric, 1) as distance_m
            from geo.features f
            where f.snapshot_id = $2
              and st_dwithin(f.geom, t.geom, $3)
            order by f.geom <-> t.geom
            limit 1
          ) n on true
          where t.app_id = any($1::uuid[])
        `, [withoutHits, dataset.snapshot_id, radiusM]);
        nearest = groupByApp(nearestRows);
      }
      for (const appId of validIds) {
        const result = baseDatasetResult(dataset);
        result.snapshot = snapshotMeta(dataset);
        const hitMatches = hits.get(appId);
        if (hitMatches?.length) {
          result.relation = 'intersects';
          result.match_count = hitMatches.length;
          result.nearest_distance_m = 0;
          result.overlap_percent = null;
          result.matches = hitMatches.map((m) => compactMatch(m));
          applyCaveats(result, dataset);
          datasetStat.intersects += 1;
        } else {
          const near = nearest.get(appId);
          if (near?.length) {
            result.relation = 'nearby';
            result.match_count = near.length;
            result.nearest_distance_m = Number(near[0].distance_m);
            result.matches = near.map((m) => compactMatch(m, { includeDistance: true }));
            applyCaveats(result, dataset);
            datasetStat.nearby += 1;
          } else {
            result.matches = [];
            datasetStat.no_match += 1;
          }
        }
        resultsById.set(appId, result);
      }
    }
    stats.datasets[dataset.dataset_id] = datasetStat;
    for (const [appId, result] of resultsById.entries()) perApp.get(appId).results.push(result);
  }

  for (const item of datasets.unavailable) {
    const result = {
      dataset_id: item.dataset_id,
      title: item.title,
      priority: item.priority,
      category_group: item.category_group,
      relation: 'unavailable',
      reason: item.reason,
      match_count: 0,
      matches: [],
    };
    for (const appId of validIds) perApp.get(appId).results.push({ ...result });
  }
    await client.query('commit');
    return { perApp, stats, validSet };
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  }
}

async function upsertPublishedRows(supabase, rows, log) {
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
    if (lastError) throw new Error(`publication_failed: ${String(lastError.message || lastError).slice(0, 240)}`);
  }
}

function mergeStats(total, batch) {
  total.valid += batch.valid;
  total.skipped_invalid_coords += batch.skipped_invalid_coords;
  for (const [datasetId, counts] of Object.entries(batch.datasets)) {
    if (!total.datasets[datasetId]) total.datasets[datasetId] = { intersects: 0, nearby: 0, no_match: 0 };
    for (const key of ['intersects', 'nearby', 'no_match']) total.datasets[datasetId][key] += counts[key];
  }
}

function emptyStats() { return { valid: 0, skipped_invalid_coords: 0, datasets: {} }; }

async function processBatch({ workerClient, supabase, datasetInfo, targets, batchSize, publish, evaluatedAt, log, totals }) {
  let published = 0;
  let payloadBytes = 0;
  let payloadMax = 0;
  for (let offset = 0; offset < targets.length; offset += batchSize) {
    const chunk = targets.slice(offset, offset + batchSize);
    const { perApp, stats } = await computeBatch(workerClient, chunk, datasetInfo, { evaluatedAt, log });
    mergeStats(totals, stats);
    const rows = [];
    for (const target of chunk) {
      const appId = target.id;
      const enrichment = perApp.get(appId);
      if (!enrichment) continue;
      const bytes = Buffer.byteLength(JSON.stringify(enrichment));
      payloadBytes += bytes;
      if (bytes > payloadMax) payloadMax = bytes;
      rows.push({
        planning_application_id: appId,
        enrichment,
        method: 'point',
        computed_at: evaluatedAt,
        updated_at: evaluatedAt,
        source_worker_run: process.env.GITHUB_RUN_ID ? `github-actions:${process.env.GITHUB_RUN_ID}` : null,
      });
      published += 1;
    }
    if (publish && rows.length) await upsertPublishedRows(supabase, rows, log);
    log(`  batch ${offset + chunk.length}/${targets.length}: valid=${stats.valid} published=${publish ? rows.length : 0}`);
  }
  if (published) totals.average_payload_bytes = Math.round(payloadBytes / published);
  totals.max_payload_bytes = Math.max(totals.max_payload_bytes || 0, payloadMax);
  totals.published_or_computed_rows = (totals.published_or_computed_rows || 0) + published;
  return published;
}

export async function runPrecompute({
  mode = 'pilot',
  limit = 0,
  batchSize = 500,
  publish = false,
  restart = false,
  log = console.log,
} = {}) {
  const startedMs = Date.now();
  if ((publish || mode === 'verify') && !process.env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('service_role_required_for_publication_or_verify');
  }
  const supabase = createProductionClient();
  if (mode === 'count') {
    const { count, error } = await supabase
      .from('planning_applications')
      .select('id', { count: 'exact', head: true })
      .not('grid_easting', 'is', null)
      .not('grid_northing', 'is', null);
    if (error) throw new Error(`planning_count_failed: ${String(error.message || '').slice(0, 200)}`);
    log(`planning applications with non-null grid coordinates: ${count}`);
    return { mode: 'count', total_with_coordinates: count };
  }

  if (mode === 'verify') {
    const { count, error } = await supabase
      .from('planning_application_geo_enrichment')
      .select('planning_application_id', { count: 'exact', head: true });
    if (error) throw new Error(`verify_count_failed: ${String(error.message || '').slice(0, 240)}`);
    const { data, error: readError } = await supabase
      .from('planning_application_geo_enrichment')
      .select('enrichment')
      .order('updated_at', { ascending: false })
      .limit(5);
    if (readError) throw new Error(`verify_read_failed: ${String(readError.message || '').slice(0, 240)}`);
    const relationCounts = {};
    for (const row of data || []) {
      for (const result of row.enrichment?.results || []) {
        relationCounts[result.relation] = (relationCounts[result.relation] || 0) + 1;
      }
    }
    const summary = { mode: 'verify', published_table_rows: count, sample_rows: (data || []).length, sample_relation_counts: relationCounts };
    log(JSON.stringify(summary));
    return summary;
  }

  const geometryUrl = process.env.GEO_GEOMETRY_DATABASE_URL || process.env.WORKER_DATABASE_URL;
  const geometryClient = createWorkerClient(geometryUrl);
  await geometryClient.connect();
  // Preview (publish=false) never reads or writes worker checkpoints and never
  // needs WORKER_DATABASE_URL; only an approved publication advances the
  // resumable backfill checkpoint.
  const checkpointClient = publish
    ? (geometryUrl === process.env.WORKER_DATABASE_URL ? geometryClient : createWorkerClient())
    : null;
  if (checkpointClient && checkpointClient !== geometryClient) await checkpointClient.connect();
  try {
    const datasets = await loadEnrichmentDatasets(geometryClient);
    if (!datasets.active.length) throw new Error('no_active_geo_datasets');
    log(`active geo datasets: ${datasets.active.map((d) => `${d.dataset_id}:${d.accepted_count}`).join(', ')}`);
    log(`unavailable dataset notices: ${datasets.unavailable.length}`);
    const evaluatedAt = new Date().toISOString();
    const totals = { ...emptyStats(), published_or_computed_rows: 0, batches: 0, average_payload_bytes: 0, max_payload_bytes: 0 };

    if (mode === 'pilot') {
      const pilotLimit = Number(limit) > 0 ? Number(limit) : PILOT_DEFAULT_LIMIT;
      const { data, error } = await supabase
        .from('planning_applications')
        .select('id,grid_easting,grid_northing,registration_date')
        .not('grid_easting', 'is', null)
        .not('grid_northing', 'is', null)
        .order('registration_date', { ascending: false, nullsFirst: false })
        .limit(pilotLimit);
      if (error) throw new Error(`pilot_read_failed: ${String(error.message || '').slice(0, 200)}`);
      const targets = data || [];
      totals.batches = 1;
      await processBatch({ workerClient: geometryClient, supabase, datasetInfo: datasets, targets, batchSize: Math.min(batchSize, pilotLimit || batchSize), publish, evaluatedAt, log, totals });
      if (publish) {
        const { count, error: countError } = await supabase
          .from('planning_application_geo_enrichment')
          .select('planning_application_id', { count: 'exact', head: true });
        if (!countError) totals.published_table_rows = count;
      }
      const summary = { ...totals, mode, pilot_limit: pilotLimit, publish, runtime_ms: Date.now() - startedMs };
      log(JSON.stringify(summary));
      return summary;
    }

    if (mode !== 'backfill') throw new Error(`unknown_mode: ${mode}`);
    const jobKey = 'geo:precompute:backfill';
    const checkpoint = !publish || restart ? null : await readJobCursor(checkpointClient, jobKey);
    let lastId = checkpoint?.cursor?.last_id || null;
    let processedFetched = Number(checkpoint?.cursor?.processed_fetched || 0);
    const overallLimit = Number(limit) > 0 ? Number(limit) : 0;
    let fetchedTotal = 0;
    while (true) {
      if (overallLimit && processedFetched >= overallLimit) break;
      const fetchLimit = overallLimit ? Math.min(batchSize, overallLimit - processedFetched) : batchSize;
      let query = supabase
        .from('planning_applications')
        .select('id,grid_easting,grid_northing')
        .not('grid_easting', 'is', null)
        .not('grid_northing', 'is', null)
        .order('id', { ascending: true })
        .limit(fetchLimit);
      if (lastId) query = query.gt('id', lastId);
      const { data, error } = await query;
      if (error) throw new Error(`backfill_read_failed: ${String(error.message || '').slice(0, 200)}`);
      const targets = data || [];
      if (!targets.length) break;
      fetchedTotal += targets.length;
      totals.batches += 1;
      await processBatch({ workerClient: geometryClient, supabase, datasetInfo: datasets, targets, batchSize: fetchLimit, publish, evaluatedAt, log, totals });
      lastId = targets[targets.length - 1].id;
      processedFetched += targets.length;
      if (publish) {
        await writeJobCursor(checkpointClient, jobKey, {
          last_id: lastId,
          processed_fetched: processedFetched,
          publish: true,
          updated_at: new Date().toISOString(),
        }, 'in_progress');
      }
      if (targets.length < fetchLimit) break;
    }
    if (publish) {
      await writeJobCursor(checkpointClient, jobKey, {
        last_id: lastId,
        processed_fetched: processedFetched,
        publish: true,
        completed_at: new Date().toISOString(),
      }, 'completed', null, true);
    }
    if (publish) {
      const { count, error: countError } = await supabase
        .from('planning_application_geo_enrichment')
        .select('planning_application_id', { count: 'exact', head: true });
      if (!countError) totals.published_table_rows = count;
    }
    const summary = { ...totals, mode, publish, fetched_rows: fetchedTotal, runtime_ms: Date.now() - startedMs };
    log(JSON.stringify(summary));
    return summary;
  } finally {
    await geometryClient.end().catch(() => {});
    if (checkpointClient && checkpointClient !== geometryClient) await checkpointClient.end().catch(() => {});
  }
}

export function parsePrecomputeArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (const token of argv) {
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq === -1) args[token.slice(2)] = true;
    else args[token.slice(2, eq)] = token.slice(eq + 1);
  }
  return {
    mode: args.mode || 'pilot',
    limit: Number(args.limit || 0) || 0,
    batchSize: Math.max(50, Math.min(2000, Number(args['batch-size'] || 500) || 500)),
    publish: args.publish === true || args.publish === 'true',
    restart: args.restart === true || args.restart === 'true',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parsePrecomputeArgs();
  runPrecompute(options).then((summary) => {
    if (process.env.GITHUB_STEP_SUMMARY) {
      const lines = ['### National geo precompute', '', `Mode: **${options.mode}** | Publish: **${options.publish}**`, ''];
      lines.push(`Rows computed: ${summary.published_or_computed_rows ?? summary.total_with_coordinates ?? 0}; valid: ${summary.valid ?? ''}; invalid coords: ${summary.skipped_invalid_coords ?? ''}; batches: ${summary.batches ?? ''}; runtime: ${Math.round((summary.runtime_ms || 0) / 1000)}s`);
      if (summary.average_payload_bytes) lines.push(``, `Average payload: ${summary.average_payload_bytes} bytes; max: ${summary.max_payload_bytes} bytes.`);
      if (summary.datasets) {
        lines.push('', '| Dataset | Intersects | Nearby | No match |', '|---|---:|---:|---:|');
        for (const [id, counts] of Object.entries(summary.datasets)) lines.push(`| ${id} | ${counts.intersects} | ${counts.nearby} | ${counts.no_match} |`);
      }
      try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`); } catch { /* non-fatal */ }
    }
  }).catch((error) => {
    console.error(`National geo precompute failed: ${redactError(error)}`);
    process.exit(1);
  });
}
