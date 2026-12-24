import { COMMON_CAVEAT } from './config.mjs';

// Common geographic enrichment interface.
//
// Inputs are a point (WGS84 lon/lat) or an application site boundary (GeoJSON /
// WKT geometry in a stated SRID). Outputs per dataset:
//   - `intersects`: confirmed geometric intersection with mapped features
//   - `nearby`: nearest mapped feature within the requested proximity radius
//   - `no_match`: no mapped feature found within the ingested coverage/radius
//   - `unavailable`: dataset is not staged, disabled, or has no active snapshot
//
// Latest-valid snapshot provenance, licence and freshness are attached to each
// result. Missing coverage or a no-match result is never presented as absence
// of a constraint or risk.

const DEFAULT_NEARBY_RADIUS_M = 300;
const DISCLAIMER = 'Geographic screening only. Results are indicative spatial intersections or proximity to mapped datasets and are not a formal planning, flood-risk, environmental, legal or property determination. Absence of a mapped feature does not confirm absence of a constraint.';

function datasetResultBase(row) {
  return {
    dataset_id: row.dataset_id,
    title: row.title,
    publisher: row.publisher,
    priority: row.priority,
    category_group: row.category_group,
    licence: row.licence,
    licence_url: row.licence_url,
    attribution: row.attribution,
    coverage: row.coverage,
    coverage_notes: row.coverage_notes,
    scope_note: row.scope_note,
  };
}

function snapshotMeta(row) {
  if (!row.snapshot_id) return null;
  const completed = row.completed_at ? new Date(row.completed_at) : null;
  const freshnessDays = completed ? Math.max(0, Math.floor((Date.now() - completed.getTime()) / 86_400_000)) : null;
  return {
    snapshot_id: row.snapshot_id,
    source_version: row.source_version,
    completed_at: completed ? completed.toISOString() : null,
    feature_count: row.feature_count ?? null,
    freshness_days: freshnessDays,
    content_hash: row.content_hash || null,
  };
}

function buildCaveats(row, relation) {
  const caveats = [];
  if (row.caveat) caveats.push(row.caveat);
  if (row.coverage && row.coverage !== 'national' && row.coverage_notes) caveats.push(row.coverage_notes);
  if (relation === 'no_match' && row.coverage !== 'national') {
    caveats.push('No mapped feature was found within the ingested coverage. Coverage is partial, so this is not evidence that no constraint applies.');
  }
  if (relation === 'no_match' && row.coverage === 'national') {
    caveats.push('No mapped feature was found in this dataset within the search radius. This is not a confirmation that no constraint or risk exists.');
  }
  if (row.dataset_id === 'gzt_current_zoning') {
    caveats.push('Generalised zoning types are a harmonised, non-statutory classification; always check the statutory local authority development plan zoning maps.');
  }
  if (row.dataset_id === 'rzlt_final_map') {
    caveats.push('Residential Zoned Land Tax status is determined by the statutory RZLT map and Revenue; this layer is a mapped-data reference only.');
  }
  if (row.dataset_id === 'epa_radon_risk') {
    caveats.push('Radon risk areas are predictions. A lower-risk area does not guarantee low radon levels; testing is the only way to know a building\u2019s radon level.');
  }
  if (row.dataset_id === 'niah_buildings') {
    caveats.push('NIAH inclusion is an inventory record and is not the statutory Record of Protected Structures.');
  }
  return [...new Set(caveats)];
}

async function loadDatasets(client, datasetIds) {
  const { rows } = await client.query(`
    select d.dataset_id, d.title, d.publisher, d.priority, d.category_group, d.licence, d.licence_url,
           d.attribution, d.coverage, d.coverage_notes, d.scope_note, d.caveat, d.geometry_kind, d.enabled, d.status,
           d.licence_status, d.acceptance_reason, s.snapshot_id, s.source_version, s.completed_at, s.content_hash,
           s.accepted_count as feature_count
    from geo.datasets d
    left join geo.snapshots s on s.snapshot_id = d.current_snapshot_id
    where ($1::text[] is null and d.enabled and d.status = 'active')
       or ($1::text[] is not null and d.dataset_id = any($1::text[]))
    order by
      case d.priority when 'P0' then 0 when 'P1' then 1 when 'P2' then 2 else 3 end,
      d.refresh_priority asc, d.dataset_id asc
  `, [datasetIds && datasetIds.length ? datasetIds : null]);
  return rows;
}

function unavailableResult(row, reason) {
  return {
    ...datasetResultBase(row),
    relation: 'unavailable',
    reason,
    coverage_status: 'unavailable',
    match_count: 0,
    matches: [],
    caveats: buildCaveats(row, 'unavailable'),
  };
}

async function enrichPointForDataset(client, row, { lon, lat, nearbyRadiusM }) {
  if (!row.enabled || row.status !== 'active') return unavailableResult(row, row.acceptance_reason || `dataset_status_${row.status || row.licence_status || 'disabled'}`);
  if (!row.snapshot_id) return unavailableResult(row, 'no_active_snapshot');
  const base = {
    ...datasetResultBase(row),
    snapshot: snapshotMeta(row),
    coverage_status: row.coverage === 'national' ? 'complete' : 'partial',
  };
  if (row.geometry_kind === 'point') {
    const { rows } = await client.query(`
      with pt as (select st_transform(st_setsrid(st_makepoint($2, $3), 4326), 2157) as g)
      select f.feature_key, f.name, f.category, f.attributes,
             round(st_distance(f.geom, pt.g)::numeric, 2) as distance_m
      from geo.features f, pt
      where f.snapshot_id = $1 and st_dwithin(f.geom, pt.g, $4)
      order by f.geom <-> pt.g
      limit 5
    `, [row.snapshot_id, lon, lat, nearbyRadiusM]);
    if (!rows.length) {
      return { ...base, relation: 'no_match', match_count: 0, nearest_distance_m: null, matches: [], caveats: buildCaveats(row, 'no_match') };
    }
    const matches = rows.map((m) => ({ key: m.feature_key, name: m.name, category: m.category, attributes: m.attributes, distance_m: Number(m.distance_m) }));
    return {
      ...base,
      relation: 'nearby',
      match_count: matches.length,
      nearest_distance_m: Number(rows[0].distance_m),
      matches,
      caveats: buildCaveats(row, 'nearby'),
    };
  }
  const { rows: hits } = await client.query(`
    with pt as (select st_transform(st_setsrid(st_makepoint($2, $3), 4326), 2157) as g)
    select f.feature_key, f.name, f.category, f.attributes, count(*) over()::int as total_matches
    from geo.features f, pt
    where f.snapshot_id = $1 and f.geom && pt.g and st_intersects(f.geom, pt.g)
    order by f.name nulls last, f.feature_key
    limit 25
  `, [row.snapshot_id, lon, lat]);
  if (hits.length) {
    const matches = hits.map((m) => ({ key: m.feature_key, name: m.name, category: m.category, attributes: m.attributes }));
    return {
      ...base,
      relation: 'intersects',
      match_count: Number(hits[0].total_matches),
      nearest_distance_m: 0,
      overlap_percent: null,
      matches,
      caveats: buildCaveats(row, 'intersects'),
    };
  }
  const { rows: nearest } = await client.query(`
    with pt as (select st_transform(st_setsrid(st_makepoint($2, $3), 4326), 2157) as g)
    select f.feature_key, f.name, f.category, f.attributes,
           round(st_distance(f.geom, pt.g)::numeric, 2) as distance_m
    from geo.features f, pt
    where f.snapshot_id = $1 and st_dwithin(f.geom, pt.g, $4)
    order by f.geom <-> pt.g
    limit 1
  `, [row.snapshot_id, lon, lat, nearbyRadiusM]);
  if (nearest.length) {
    const m = nearest[0];
    return {
      ...base,
      relation: 'nearby',
      match_count: 1,
      nearest_distance_m: Number(m.distance_m),
      matches: [{ key: m.feature_key, name: m.name, category: m.category, attributes: m.attributes, distance_m: Number(m.distance_m) }],
      caveats: buildCaveats(row, 'nearby'),
    };
  }
  return { ...base, relation: 'no_match', match_count: 0, nearest_distance_m: null, matches: [], caveats: buildCaveats(row, 'no_match') };
}

export async function enrichPoint(client, { latitude, longitude, datasets = null, nearbyRadiusM = DEFAULT_NEARBY_RADIUS_M }) {
  const lat = Number(latitude); const lon = Number(longitude);
  if (!Number.isFinite(lat) || lat < -90 || lat > 90) throw new Error('latitude_out_of_range');
  if (!Number.isFinite(lon) || lon < -180 || lon > 180) throw new Error('longitude_out_of_range');
  const radius = Math.max(0, Math.min(10_000, Number(nearbyRadiusM) || DEFAULT_NEARBY_RADIUS_M));
  const rows = await loadDatasets(client, datasets);
  const results = [];
  for (const row of rows) {
    results.push(await enrichPointForDataset(client, row, { lon, lat, nearbyRadiusM: radius }));
  }
  return {
    query: { type: 'point', latitude: lat, longitude: lon, crs: 'EPSG:4326', nearby_radius_m: radius },
    evaluated_at: new Date().toISOString(),
    disclaimer: DISCLAIMER,
    results,
  };
}

async function enrichGeometryForDataset(client, row, { geometryJson, srid, nearbyRadiusM }) {
  if (!row.enabled || row.status !== 'active') return unavailableResult(row, row.acceptance_reason || `dataset_status_${row.status || row.licence_status || 'disabled'}`);
  if (!row.snapshot_id) return unavailableResult(row, 'no_active_snapshot');
  const base = {
    ...datasetResultBase(row),
    snapshot: snapshotMeta(row),
    coverage_status: row.coverage === 'national' ? 'complete' : 'partial',
  };
  const { rows: areaRows } = await client.query(`
    with target as (select st_transform(st_setsrid(st_geomfromgeojson($1), $2), 2157) as g)
    select st_area(t.g)::double precision as area_m2 from target t
  `, [geometryJson, srid]);
  const targetArea = Number(areaRows[0]?.area_m2 || 0);

  if (row.geometry_kind === 'polygon' || row.geometry_kind === 'line') {
    const { rows: hits } = await client.query(`
      with target as (select st_transform(st_setsrid(st_geomfromgeojson($2), $3), 2157) as g)
      select f.feature_key, f.name, f.category, f.attributes,
             case when $4::double precision > 0 then
               round(st_area(st_intersection(st_makevalid(f.geom), st_makevalid(t.g)))::numeric, 2)
             else null end as intersection_area_m2,
             count(*) over()::int as total_matches
      from geo.features f, target t
      where f.snapshot_id = $1 and f.geom && t.g and st_intersects(f.geom, t.g)
      order by f.name nulls last, f.feature_key
      limit 25
    `, [row.snapshot_id, geometryJson, srid, targetArea]);
    if (hits.length) {
      let totalArea = 0;
      const matches = hits.map((m) => {
        const area = m.intersection_area_m2 === null ? null : Number(m.intersection_area_m2);
        if (area !== null) totalArea += area;
        return {
          key: m.feature_key, name: m.name, category: m.category, attributes: m.attributes,
          intersection_area_m2: area,
          overlap_percent: area !== null && targetArea > 0 ? Math.min(100, Math.round((area / targetArea) * 10000) / 100) : null,
        };
      });
      const overlapPercent = targetArea > 0 ? Math.min(100, Math.round((totalArea / targetArea) * 10000) / 100) : null;
      return {
        ...base,
        relation: 'intersects',
        match_count: Number(hits[0].total_matches),
        nearest_distance_m: 0,
        overlap_percent: overlapPercent,
        matches,
        caveats: buildCaveats(row, 'intersects'),
      };
    }
    const { rows: nearest } = await client.query(`
      with target as (select st_transform(st_setsrid(st_geomfromgeojson($2), $3), 2157) as g)
      select f.feature_key, f.name, f.category, f.attributes,
             round(st_distance(f.geom, t.g)::numeric, 2) as distance_m
      from geo.features f, target t
      where f.snapshot_id = $1 and st_dwithin(f.geom, t.g, $4)
      order by f.geom <-> t.g
      limit 1
    `, [row.snapshot_id, geometryJson, srid, nearbyRadiusM]);
    if (nearest.length) {
      const m = nearest[0];
      return {
        ...base,
        relation: 'nearby',
        match_count: 1,
        nearest_distance_m: Number(m.distance_m),
        overlap_percent: 0,
        matches: [{ key: m.feature_key, name: m.name, category: m.category, attributes: m.attributes, distance_m: Number(m.distance_m) }],
        caveats: buildCaveats(row, 'nearby'),
      };
    }
    return { ...base, relation: 'no_match', match_count: 0, nearest_distance_m: null, overlap_percent: null, matches: [], caveats: buildCaveats(row, 'no_match') };
  }

  // Point dataset queried with a site boundary: report points inside the
  // boundary as intersections, otherwise nearest points within the radius.
  const { rows: inside } = await client.query(`
    with target as (select st_transform(st_setsrid(st_geomfromgeojson($2), $3), 2157) as g)
    select f.feature_key, f.name, f.category, f.attributes, count(*) over()::int as total_matches
    from geo.features f, target t
    where f.snapshot_id = $1 and f.geom && t.g and st_intersects(f.geom, t.g)
    order by f.name nulls last, f.feature_key
    limit 25
  `, [row.snapshot_id, geometryJson, srid]);
  if (inside.length) {
    return {
      ...base,
      relation: 'intersects',
      match_count: Number(inside[0].total_matches),
      nearest_distance_m: 0,
      overlap_percent: null,
      matches: inside.map((m) => ({ key: m.feature_key, name: m.name, category: m.category, attributes: m.attributes })),
      caveats: buildCaveats(row, 'intersects'),
    };
  }
  const { rows: nearby } = await client.query(`
    with target as (select st_transform(st_setsrid(st_geomfromgeojson($2), $3), 2157) as g)
    select f.feature_key, f.name, f.category, f.attributes,
           round(st_distance(f.geom, t.g)::numeric, 2) as distance_m
    from geo.features f, target t
    where f.snapshot_id = $1 and st_dwithin(f.geom, t.g, $4)
    order by f.geom <-> t.g
    limit 5
  `, [row.snapshot_id, geometryJson, srid, nearbyRadiusM]);
  if (nearby.length) {
    return {
      ...base,
      relation: 'nearby',
      match_count: nearby.length,
      nearest_distance_m: Number(nearby[0].distance_m),
      overlap_percent: null,
      matches: nearby.map((m) => ({ key: m.feature_key, name: m.name, category: m.category, attributes: m.attributes, distance_m: Number(m.distance_m) })),
      caveats: buildCaveats(row, 'nearby'),
    };
  }
  return { ...base, relation: 'no_match', match_count: 0, nearest_distance_m: null, overlap_percent: null, matches: [], caveats: buildCaveats(row, 'no_match') };
}

export async function enrichGeometry(client, { geometry, srid = 4326, datasets = null, nearbyRadiusM = DEFAULT_NEARBY_RADIUS_M }) {
  if (!geometry || typeof geometry !== 'object' || !geometry.type) throw new Error('geometry_required');
  const numericSrid = Number(srid);
  if (!Number.isInteger(numericSrid) || numericSrid <= 0) throw new Error('invalid_srid');
  const radius = Math.max(0, Math.min(10_000, Number(nearbyRadiusM) || DEFAULT_NEARBY_RADIUS_M));
  const geometryJson = JSON.stringify(geometry);
  const rows = await loadDatasets(client, datasets);
  const results = [];
  for (const row of rows) {
    results.push(await enrichGeometryForDataset(client, row, { geometryJson, srid: numericSrid, nearbyRadiusM: radius }));
  }
  return {
    query: { type: 'geometry', geometry_type: geometry.type, srid: numericSrid, nearby_radius_m: radius },
    evaluated_at: new Date().toISOString(),
    disclaimer: DISCLAIMER,
    results,
  };
}

export { DISCLAIMER };
