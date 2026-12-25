// Read-only production status and optional pilot audit for the 2026 Site
// Intelligence rollout. Uses the service-role key only for SELECT/RPC reads
// plus the existing capacity snapshot RPC; never modifies planning or
// enrichment rows. Logs and artifacts contain aggregate counts only.
import { createClient } from '@supabase/supabase-js';
import { collectDatabasePressure } from './production-pressure.mjs';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_PREVIEW_READ_KEY;
if (!url || !key) throw new Error('production_status_requires_supabase_credentials');
const supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

const COORDS = (query) => query.not('grid_easting', 'is', null).not('grid_northing', 'is', null);
const YEAR_2026 = (query) => query.gte('registration_date', '2026-01-01').lt('registration_date', '2027-01-01');

async function count(table, select, apply) {
  let query = supabase.from(table).select(select, { count: 'exact', head: true });
  if (apply) query = apply(query);
  const { count: value, error } = await query;
  if (error) return { ok: false, error: String(error.message || error).slice(0, 160) };
  return { ok: true, count: value };
}

async function countEnrichment2026(method = null) {
  return count(
    'planning_application_geo_enrichment',
    'planning_application_id, planning_applications!inner(registration_date)',
    (query) => {
      let next = query
        .gte('planning_applications.registration_date', '2026-01-01')
        .lt('planning_applications.registration_date', '2027-01-01');
      if (method) next = next.eq('method', method);
      return next;
    },
  );
}

async function paginate(buildQuery, pageSize = 1000) {
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await buildQuery().range(from, from + pageSize - 1);
    if (error) throw new Error(`status_query_failed:${String(error.message || error).slice(0, 160)}`);
    rows.push(...(data || []));
    if (!data || data.length < pageSize) break;
  }
  return rows;
}

function percentile(values, p) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))];
}

async function pilotAudit(runId) {
  const keyName = `github-actions:${runId}`;
  const rows = await paginate(() => supabase
    .from('planning_application_geo_enrichment')
    .select('planning_application_id, method, computed_at, updated_at, enrichment, planning_applications!inner(reference, local_authority_code, registration_date, grid_easting, grid_northing)')
    .eq('source_worker_run', keyName));
  const byAuthority = {};
  const byMethod = {};
  const relationCounts = {};
  const coverageStatus = {};
  const datasetRelations = {};
  const datasetReasons = {};
  const payloadBytes = [];
  let quarantinedTotal = 0;
  let pointOnlyRows = 0;
  let boundaryRows = 0;
  let historyRowsAvailable = 0;
  let historyRowsWithOverlap = 0;
  let historyRowsUnavailable = 0;
  let unavailableDatasetResults = 0;
  let missingDatasetRows = 0;
  for (const row of rows) {
    const enrichment = row.enrichment || {};
    byAuthority[row.planning_applications?.local_authority_code || 'unknown'] = (byAuthority[row.planning_applications?.local_authority_code || 'unknown'] || 0) + 1;
    byMethod[row.method || 'unknown'] = (byMethod[row.method || 'unknown'] || 0) + 1;
    if (row.method === 'boundary') boundaryRows += 1;
    if (enrichment.method === 'point') pointOnlyRows += 1;
    payloadBytes.push(Buffer.byteLength(JSON.stringify(enrichment), 'utf8'));
    const results = Array.isArray(enrichment.results) ? enrichment.results : [];
    if (results.length === 0) missingDatasetRows += 1;
    for (const result of results) {
      relationCounts[result.relation || 'unknown'] = (relationCounts[result.relation || 'unknown'] || 0) + 1;
      if (result.coverage_status) coverageStatus[result.coverage_status] = (coverageStatus[result.coverage_status] || 0) + 1;
      if (Number.isFinite(Number(result.quarantined_count))) quarantinedTotal += Number(result.quarantined_count);
      if (result.relation === 'unavailable') {
        unavailableDatasetResults += 1;
        datasetReasons[result.dataset_id] = result.reason || result.caveats?.[0] || 'unavailable';
      }
      if (result.dataset_id) {
        datasetRelations[result.dataset_id] ||= { intersects: 0, nearby: 0, no_match: 0, unavailable: 0 };
        const bucket = result.relation === 'intersects' ? 'intersects' : result.relation === 'nearby' ? 'nearby' : result.relation === 'no_match' ? 'no_match' : 'unavailable';
        datasetRelations[result.dataset_id][bucket] += 1;
      }
      if (result.dataset_id === 'previous_planning_applications') {
        if (result.relation === 'unavailable') historyRowsUnavailable += 1;
        else {
          historyRowsAvailable += 1;
          if (Number(result.match_count || 0) > 0) historyRowsWithOverlap += 1;
        }
      }
    }
  }
  const total = payloadBytes.reduce((sum, value) => sum + value, 0);
  return {
    source_worker_run: keyName,
    rows: rows.length,
    by_method: byMethod,
    by_authority: byAuthority,
    unique_authorities: Object.keys(byAuthority).length,
    boundary_rows: boundaryRows,
    point_only_rows: pointOnlyRows,
    payload_bytes: {
      total,
      average: rows.length ? Math.round(total / rows.length) : 0,
      p50: percentile(payloadBytes, 50),
      p95: percentile(payloadBytes, 95),
      max: payloadBytes.length ? Math.max(...payloadBytes) : 0,
    },
    dataset_result_relations: relationCounts,
    dataset_coverage_status: coverageStatus,
    dataset_relations: datasetRelations,
    dataset_unavailable_reasons: datasetReasons,
    quarantined_count_sum: quarantinedTotal,
    unavailable_dataset_results: unavailableDatasetResults,
    rows_missing_dataset_results: missingDatasetRows,
    site_history: {
      available_rows: historyRowsAvailable,
      overlap_candidate_rows: historyRowsWithOverlap,
      unavailable_rows: historyRowsUnavailable,
    },
  };
}

async function boundaryCoverage2026() {
  const result = {
    total_2026: null,
    with_coordinates: null,
    matched_boundary_applications: null,
    boundary_and_coordinates: null,
    boundary_without_coordinates: null,
    eligible_any_geometry: null,
    existing_2026_enrichment_rows: null,
    existing_eligible_enrichment_rows: null,
  };
  try {
    const pageSize = 1000;
    const listIds = async (withCoordsOnly) => {
      const ids = [];
      let lastId = null;
      while (true) {
        let query = supabase.from('planning_applications').select('id')
          .gte('registration_date', '2026-01-01').lt('registration_date', '2027-01-01')
          .order('id', { ascending: true }).limit(pageSize);
        if (withCoordsOnly) query = query.not('grid_easting', 'is', null).not('grid_northing', 'is', null);
        if (lastId) query = query.gt('id', lastId);
        const { data, error } = await query;
        if (error) throw new Error(`applications:${String(error.message || error).slice(0, 120)}`);
        const rows = data || [];
        for (const row of rows) ids.push(String(row.id));
        if (rows.length < pageSize) break;
        lastId = rows[rows.length - 1].id;
      }
      return ids;
    };
    const ids = await listIds(false);
    const coordIds = await listIds(true);
    const withCoords = new Set(coordIds);
    result.total_2026 = ids.length;
    result.with_coordinates = withCoords.size;
    const matched = new Set();
    const lookup = async (idList) => {
      for (let offset = 0; offset < idList.length; offset += 500) {
        const chunk = idList.slice(offset, offset + 500);
        const { data, error } = await supabase.rpc('openlist_planning_site_boundaries_source_for_applications', {
          p_application_ids: chunk,
        });
        if (error) throw new Error(`boundary_rpc:${String(error.message || error).slice(0, 120)}`);
        for (const row of data || []) matched.add(String(row.application_id));
      }
    };
    await lookup(ids);
    const boundaryWithCoords = new Set([...matched].filter((id) => withCoords.has(id)));
    const eligible = new Set([...withCoords, ...matched]);
    result.matched_boundary_applications = matched.size;
    result.boundary_and_coordinates = boundaryWithCoords.size;
    result.boundary_without_coordinates = matched.size - boundaryWithCoords.size;
    result.eligible_any_geometry = eligible.size;
    const enrichmentRows = await paginate(() => supabase
      .from('planning_application_geo_enrichment')
      .select('planning_application_id')
      .order('planning_application_id', { ascending: true }));
    const enriched = new Set(enrichmentRows.map((row) => String(row.planning_application_id)));
    const idSet = new Set(ids);
    result.existing_2026_enrichment_rows = [...enriched].filter((id) => idSet.has(id)).length;
    result.existing_eligible_enrichment_rows = [...enriched].filter((id) => eligible.has(id)).length;
  } catch (error) {
    result.error = String(error.message || error).slice(0, 200);
  }
  return result;
}

const report = {
  generated_at: new Date().toISOString(),
  credentials: process.env.SUPABASE_SERVICE_ROLE_KEY ? 'service_role_read_only_plus_capacity_snapshot' : 'preview_read_only',
  planning_applications: {
    total: await count('planning_applications', 'id'),
    with_coordinates: await count('planning_applications', 'id', COORDS),
    year_2026_total: await count('planning_applications', 'id', YEAR_2026),
    year_2026_with_coordinates: await count('planning_applications', 'id', (query) => COORDS(YEAR_2026(query))),
    year_2026_without_coordinates: await count('planning_applications', 'id', (query) => YEAR_2026(query).or('grid_easting.is.null,grid_northing.is.null')),
    by_registration_year: Object.fromEntries(await Promise.all([2023, 2024, 2025, 2026].map(async (year) => [
      String(year),
      await count('planning_applications', 'id', (query) => query.gte('registration_date', `${year}-01-01`).lt('registration_date', `${year + 1}-01-01`)),
    ]))),
  },
  enrichment: {
    total_rows: await count('planning_application_geo_enrichment', 'planning_application_id'),
    rows_2026: await countEnrichment2026(),
    rows_2026_boundary: await countEnrichment2026('boundary'),
    rows_2026_point: await countEnrichment2026('point'),
    rows_computed_2026_12_25: await count('planning_application_geo_enrichment', 'planning_application_id', (query) => query.gte('computed_at', '2026-12-25T00:00:00Z')),
    rows_before_2026_12_25: await count('planning_application_geo_enrichment', 'planning_application_id', (query) => query.lt('computed_at', '2026-12-25T00:00:00Z')),
  },
  boundary_coverage_2026: null,
  database_capacity: null,
  database_pressure: null,
};

if (report.credentials.startsWith('service_role')) {
  report.boundary_coverage_2026 = await boundaryCoverage2026();
  try {
    const { data, error } = await supabase.rpc('openlist_planning_site_boundary_coverage');
    if (error) throw error;
    const rows = data || [];
    const sum = (field) => rows.reduce((total, row) => total + Number(row[field] || 0), 0);
    report.boundary_coverage = {
      authority_rows: rows.length,
      distinct_authorities: new Set(rows.map((row) => row.authority_code)).size,
      source_features: sum('source_feature_count'),
      active_boundaries: sum('active_boundary_count'),
      matched_boundaries: sum('matched_boundary_count'),
      matched_applications: sum('matched_application_count'),
      unmatched_boundaries: sum('unmatched_boundary_count'),
      ambiguous_boundaries: sum('ambiguous_boundary_count'),
      quarantined: sum('quarantined_count'),
      sources: [...new Set(rows.map((row) => row.source))].sort(),
    };
  } catch (error) {
    report.boundary_coverage = { error: String(error.message || error).slice(0, 160) };
  }
  try {
    report.database_pressure = await collectDatabasePressure(supabase);
  } catch (error) {
    report.database_pressure = { error: String(error.message || error).slice(0, 160) };
  }
  try {
    const { data, error } = await supabase.rpc('capture_database_size_snapshot');
    if (error) throw error;
    report.database_capacity = {
      snapshot_date: data?.snapshot_date ?? null,
      database_bytes: data?.database_bytes ?? null,
      previous_database_bytes: data?.previous_database_bytes ?? null,
      table_sizes: data?.table_sizes ?? [],
    };
  } catch (error) {
    report.database_capacity = { error: String(error.message || error).slice(0, 160) };
  }
}

if (process.env.PILOT_RUN_ID) {
  try {
    report.pilot_audit = await pilotAudit(String(process.env.PILOT_RUN_ID));
  } catch (error) {
    report.pilot_audit = { error: String(error.message || error).slice(0, 200) };
  }
}

console.log(JSON.stringify(report, null, 2));
