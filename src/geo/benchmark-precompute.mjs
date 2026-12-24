// End-to-end precompute throughput and storage benchmark using real staged
// datasets and real production application coordinates in throwaway PostGIS.
// Uses synthetic site-boundary buffers around sampled coordinates to exercise
// the boundary-method SQL path; never publishes or modifies production rows.
import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { ENABLED_DATASETS } from './config.mjs';
import { classifyPlanningGrid } from './geometry.mjs';
import { loadEnrichmentDatasets } from './precompute.mjs';
import { computeBatch } from './precompute.mjs';
import { createWorkerClient, redactError } from './store.mjs';

const DISCLAIMER = 'Benchmark synthetic boundary buffer around recorded coordinate.';
const POINT_ONLY_NOTE = 'Point-only screening from the recorded application coordinate; no canonical OpenList site boundary was available for this run.';

function createPreviewClient(env = process.env) {
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.SUPABASE_PREVIEW_READ_KEY;
  if (!url || !key) throw new Error('benchmark_requires_NEXT_PUBLIC_SUPABASE_URL_and_SUPABASE_PREVIEW_READ_KEY');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

function stripOverlays(enrichment) {
  const clone = JSON.parse(JSON.stringify(enrichment));
  for (const result of clone.results || []) {
    for (const match of result.matches || []) delete match.overlay;
  }
  return clone;
}

async function syntheticBoundary(client, target) {
  const grid = classifyPlanningGrid(target.grid_easting, target.grid_northing);
  if (!grid) return null;
  const { rows } = await client.query(`
    select st_asgeojson(
      st_transform(
        st_buffer(
          st_transform(st_setsrid(st_makepoint($1::double precision, $2::double precision), $3::int), 2157),
          30
        ), 4326
      ), 8
    ) as geometry
  `, [grid.easting, grid.northing, grid.srid]);
  const text = rows[0]?.geometry;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function measureTable(client, tableName, rows) {
  await client.query(`drop table if exists ${tableName}`);
  await client.query(`
    create table ${tableName} (
      planning_application_id uuid primary key,
      enrichment jsonb not null,
      method text not null,
      dataset_versions jsonb not null default '{}'::jsonb,
      updated_at timestamptz not null default now()
    )
  `);
  await client.query(`create index on ${tableName} (updated_at desc)`);
  for (let offset = 0; offset < rows.length; offset += 50) {
    const chunk = rows.slice(offset, offset + 50).map((row) => ({
      id: row.id,
      enrichment: row.enrichment,
      method: row.method,
    }));
    await client.query(`
      insert into ${tableName} (planning_application_id, enrichment, method)
      select id, enrichment, method from jsonb_to_recordset($1::jsonb) as x(id uuid, enrichment jsonb, method text)
    `, [JSON.stringify(chunk)]);
  }
  await client.query(`analyze ${tableName}`);
  const sizes = await client.query(`
    select
      pg_total_relation_size($1::regclass) as total_bytes,
      pg_relation_size($1::regclass) as main_bytes,
      pg_indexes_size($1::regclass) as index_bytes,
      pg_total_relation_size($1::regclass) - pg_relation_size($1::regclass) - pg_indexes_size($1::regclass) as toast_and_other_bytes,
      (select coalesce(avg(pg_column_size(enrichment)),0) from ${tableName}) as avg_column_bytes,
      (select coalesce(max(pg_column_size(enrichment)),0) from ${tableName}) as max_column_bytes
    from (select 1) x
  `, [tableName]);
  const row = sizes.rows[0];
  return {
    table: tableName,
    rows: rows.length,
    total_bytes: Number(row.total_bytes),
    main_bytes: Number(row.main_bytes),
    index_bytes: Number(row.index_bytes),
    toast_and_other_bytes: Number(row.toast_and_other_bytes),
    avg_column_bytes: Number(row.avg_column_bytes),
    max_column_bytes: Number(row.max_column_bytes),
  };
}

export async function runPrecomputeBenchmark({
  sampleSize = 250,
  batchSize = 50,
  env = process.env,
  log = console.log,
} = {}) {
  const startedMs = Date.now();
  const geometryUrl = env.GEO_GEOMETRY_DATABASE_URL || env.LOCAL_GEO_DATABASE_URL;
  if (!geometryUrl) throw new Error('benchmark_requires_ephemeral_geometry_database');
  const client = createWorkerClient(geometryUrl);
  await client.connect();
  const supabase = createPreviewClient(env);
  try {
    const datasets = await loadEnrichmentDatasets(client);
    const activeIds = new Set(datasets.active.map((item) => item.dataset_id));
    const expectedIds = ENABLED_DATASETS.map((dataset) => dataset.id);
    const missing = expectedIds.filter((id) => !activeIds.has(id));
    if (missing.length) throw new Error(`benchmark_requires_all_enabled_datasets:missing=${missing.join(',')}`);
    let nationalTargetRows = Number(env.NATIONAL_TARGET_ROWS || 0) || null;
    try {
      const { count, error } = await supabase
        .from('planning_applications')
        .select('id', { count: 'exact', head: true })
        .not('grid_easting', 'is', null)
        .not('grid_northing', 'is', null);
      if (!error && Number.isFinite(count)) nationalTargetRows = count;
    } catch { /* use documented fallback */ }
    if (!nationalTargetRows) nationalTargetRows = 518_252;
    const { data, error } = await supabase
      .from('planning_applications')
      .select('id,grid_easting,grid_northing,registration_date')
      .not('grid_easting', 'is', null)
      .not('grid_northing', 'is', null)
      .order('id', { ascending: false })
      .limit(Math.max(10, Math.min(1000, Number(sampleSize) || 250)));
    if (error) throw new Error(`benchmark_target_read_failed: ${String(error.message || error).slice(0, 200)}`);
    const allTargets = data || [];
    const boundaries = [];
    const targets = [];
    for (const target of allTargets) {
      const geometry = await syntheticBoundary(client, target);
      if (!geometry) continue;
      targets.push(target);
      boundaries.push({ application_id: String(target.id), geometry });
    }
    if (!targets.length) throw new Error('benchmark_no_valid_targets');
    const boundaryIds = new Set(boundaries.map((item) => item.application_id));
    const rows = [];
    let computeMs = 0;
    let totalValid = 0;
    let totalBoundary = 0;
    for (let offset = 0; offset < targets.length; offset += Math.max(1, batchSize)) {
      const chunk = targets.slice(offset, offset + Math.max(1, batchSize));
      const chunkIds = new Set(chunk.map((target) => String(target.id)));
      const chunkBoundaries = boundaries.filter((item) => chunkIds.has(item.application_id));
      const started = Date.now();
      const { perApp, stats } = await computeBatch(client, chunk, datasets, {
        evaluatedAt: new Date().toISOString(),
        canonicalBoundaries: { available: true, source: 'benchmark_synthetic_buffer', boundaries: chunkBoundaries },
        siteHistory: {
          enabled: true, available: true,
          boundaryIds: boundaryIds,
          historyMap: new Map(),
          unavailableReason: null,
        },
      });
      computeMs += Date.now() - started;
      totalValid += stats.valid;
      totalBoundary += chunkBoundaries.length;
      for (const target of chunk) {
        const enrichment = perApp.get(String(target.id));
        if (!enrichment) continue;
        rows.push({ id: String(target.id), enrichment, method: enrichment.method || 'point' });
      }
    }
    const payloadBytes = rows.map((row) => Buffer.byteLength(JSON.stringify(row.enrichment), 'utf8'));
    const strippedRows = rows.map((row) => ({ ...row, enrichment: stripOverlays(row.enrichment) }));
    const strippedBytes = strippedRows.map((row) => Buffer.byteLength(JSON.stringify(row.enrichment), 'utf8'));
    let overlayCount = 0;
    for (const row of rows) {
      for (const result of row.enrichment.results || []) {
        for (const match of result.matches || []) if (match.overlay) overlayCount += 1;
      }
    }
    const fullStorage = await measureTable(client, 'geo.benchmark_enrichment_full', rows);
    const strippedStorage = await measureTable(client, 'geo.benchmark_enrichment_no_overlay', strippedRows);
    const totalPayload = payloadBytes.reduce((sum, value) => sum + value, 0);
    const totalStripped = strippedBytes.reduce((sum, value) => sum + value, 0);
    const avgPayload = totalPayload / rows.length;
    const avgStripped = totalStripped / rows.length;
    const rowsPerSecond = computeMs > 0 ? Math.round((rows.length / computeMs) * 1000 * 100) / 100 : null;
    const estimateScale = nationalTargetRows / rows.length;
    const estimate = {
      national_target_rows_assumption: nationalTargetRows,
      projected_runtime_ms: Math.round((computeMs / rows.length) * nationalTargetRows),
      projected_runtime_minutes: Math.round(((computeMs / rows.length) * nationalTargetRows) / 60000 * 10) / 10,
      projected_payload_raw_gb: Math.round((totalPayload * estimateScale / 1_000_000_000) * 1000) / 1000,
      projected_storage_full_gb: Math.round((fullStorage.total_bytes * estimateScale / 1_000_000_000) * 1000) / 1000,
      projected_storage_no_overlay_gb: Math.round((strippedStorage.total_bytes * estimateScale / 1_000_000_000) * 1000) / 1000,
      projected_index_gb: Math.round((fullStorage.index_bytes * estimateScale / 1_000_000_000) * 1000) / 1000,
      projected_main_table_gb: Math.round((fullStorage.main_bytes * estimateScale / 1_000_000_000) * 1000) / 1000,
      projected_toast_other_gb: Math.round((fullStorage.toast_and_other_bytes * estimateScale / 1_000_000_000) * 1000) / 1000,
      projected_write_volume_gb: Math.round((fullStorage.total_bytes * estimateScale / 1_000_000_000) * 1000) / 1000,
      projected_read_volume_gb_per_full_refresh:
        Math.round((((totalPayload * estimateScale) + ((totalPayload * estimateScale))) / 1_000_000_000) * 1000) / 1000,
      storage_amplification_vs_raw_payload: Math.round((fullStorage.total_bytes / Math.max(1, totalPayload)) * 100) / 100,
      overlay_storage_increase_percent: Math.round(((fullStorage.total_bytes - strippedStorage.total_bytes) / Math.max(1, strippedStorage.total_bytes)) * 10000) / 100,
    };
    const summary = {
      generated_at: new Date().toISOString(),
      method: 'boundary',
      synthetic_boundary_buffer_m: 30,
      active_datasets: datasets.active.map((item) => item.dataset_id),
      sample_rows_requested: sampleSize,
      sample_rows_computed: rows.length,
      valid_rows: totalValid,
      boundary_rows: totalBoundary,
      batches: Math.ceil(targets.length / Math.max(1, batchSize)),
      compute_runtime_ms: computeMs,
      total_runtime_ms: Date.now() - startedMs,
      rows_per_second: rowsPerSecond,
      payload_bytes: {
        total: totalPayload,
        average: Math.round(avgPayload),
        p50: percentile(payloadBytes, 50),
        p95: percentile(payloadBytes, 95),
        max: Math.max(0, ...payloadBytes),
        overlay_count: overlayCount,
        average_without_overlay: Math.round(avgStripped),
        overlay_payload_delta_bytes: Math.round(avgPayload - avgStripped),
        overlay_payload_increase_percent: Math.round(((totalPayload - totalStripped) / Math.max(1, totalStripped)) * 10000) / 100,
      },
      postgres_storage: { full: fullStorage, without_overlay: strippedStorage },
      estimate,
      assumptions: [
        'Synthetic 30 m site boundary buffers around real production application coordinates exercise the boundary-method SQL path in this throwaway benchmark; actual canonical boundaries vary in size/shape.',
        'Sample rows are representative of the enrichment SQL and payload structure; exact national mix of intersections/overlays will vary.',
        'Production writes/reads include compact enrichment JSON plus primary-key/updated_at indexes and TOAST compression as measured in local PostGIS.',
        'Publication merge also reads existing enrichment rows when present (conservative read estimate includes one existing payload per target); actual reads depend on existing row coverage.',
      ],
    };
    log(JSON.stringify({ rows: rows.length, rows_per_second: rowsPerSecond, average_payload_bytes: summary.payload_bytes.average, overlay_increase_percent: estimate.overlay_storage_increase_percent }));
    return summary;
  } finally {
    await client.end().catch(() => {});
  }
}

export function parseBenchmarkPrecomputeArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (const token of argv) {
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq === -1) args[token.slice(2)] = true;
    else args[token.slice(2, eq)] = token.slice(eq + 1);
  }
  return {
    sampleSize: Math.max(10, Math.min(1000, Number(args.samples || 250) || 250)),
    batchSize: Math.max(10, Math.min(200, Number(args['batch-size'] || 50) || 50)),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseBenchmarkPrecomputeArgs();
  runPrecomputeBenchmark(options)
    .then((summary) => {
      console.log('GEO_PRECOMPUTE_BENCHMARK_JSON_BEGIN');
      console.log(JSON.stringify(summary, null, 2));
      console.log('GEO_PRECOMPUTE_BENCHMARK_JSON_END');
    })
    .catch((error) => {
      console.error(`National geo precompute benchmark failed: ${redactError(error)}`);
      process.exit(1);
    });
}
