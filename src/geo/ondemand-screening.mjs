// Bounded official-source on-demand screening for incremental refresh of newly
// added or amended planning applications. Queries only a small envelope around
// one target per official dataset into throwaway PostGIS temp tables; no
// persistent snapshot or production geometry is stored.
import { normaliseGeoJsonFeature } from './geometry.mjs';
import { fetchArcGisJson } from '../planning-site-boundaries-source.mjs';

export const ON_DEMAND_RADIUS_M = 300;

export function geometryBBox(geometry) {
  const coords = [];
  const collect = (value) => {
    if (!Array.isArray(value)) return;
    if (value.length >= 2 && typeof value[0] === 'number' && typeof value[1] === 'number') coords.push(value);
    else value.forEach(collect);
  };
  collect(geometry?.coordinates);
  if (!coords.length) return null;
  let west = Infinity; let south = Infinity; let east = -Infinity; let north = -Infinity;
  for (const [x, y] of coords) {
    if (x < west) west = x; if (x > east) east = x;
    if (y < south) south = y; if (y > north) north = y;
  }
  return { west, south, east, north };
}

export function expandBBox(bbox, radiusM = ON_DEMAND_RADIUS_M) {
  if (!bbox) return null;
  const midLat = (bbox.south + bbox.north) / 2;
  const dLat = radiusM / 111_320;
  const dLon = radiusM / (111_320 * Math.max(0.1, Math.cos((midLat * Math.PI) / 180)));
  return {
    west: Math.max(-180, bbox.west - dLon),
    south: Math.max(-90, bbox.south - dLat),
    east: Math.min(180, bbox.east + dLon),
    north: Math.min(90, bbox.north + dLat),
  };
}

export function datasetOutFields(dataset) {
  const fields = new Set(['OBJECTID', 'FID']);
  for (const field of [
    ...(dataset.keyFields || []),
    ...(dataset.nameFields || []),
    ...(dataset.attributeFields || []),
    ...(dataset.dateFields || []),
    ...(dataset.categoryField ? [dataset.categoryField] : []),
  ]) {
    if (field && !/^(OBJECTID|FID)$/i.test(field)) fields.add(String(field));
  }
  return [...fields].filter((field) => /^[A-Za-z0-9_]+$/.test(field)).join(',') || '*';
}

export function buildDatasetQueryUrl(dataset, bbox, radiusM = ON_DEMAND_RADIUS_M) {
  const service = String(dataset.serviceUrl || '').replace(/\/$/, '');
  if (!service || dataset.sourceType !== 'arcgis') return null;
  const layerUrl = `${service}/${dataset.layerId ?? ''}`.replace(/\/$/, '');
  const expanded = expandBBox(bbox, radiusM);
  const url = new URL(`${layerUrl}/query`);
  url.searchParams.set('where', '1=1');
  url.searchParams.set('geometry', `${expanded.west},${expanded.south},${expanded.east},${expanded.north}`);
  url.searchParams.set('geometryType', 'esriGeometryEnvelope');
  url.searchParams.set('inSR', '4326');
  url.searchParams.set('spatialRel', 'esriSpatialRelIntersects');
  url.searchParams.set('outFields', datasetOutFields(dataset));
  url.searchParams.set('returnGeometry', 'true');
  url.searchParams.set('outSR', '4326');
  url.searchParams.set('resultRecordCount', '1000');
  url.searchParams.set('f', 'geojson');
  return url.toString();
}

export async function ensureOnDemandWorkspace(client) {
  await client.query(`
    create temp table if not exists ondemand_features (
      feature_key text, name text, category text, attributes jsonb, geom geometry(Geometry, 2157)
    )
  `);
  await client.query(`
    create temp table if not exists ondemand_target (
      id integer primary key,
      polygon geometry(Geometry, 2157),
      point geometry(Point, 2157)
    )
  `);
}

export async function loadOnDemandFeatures(client, dataset, features) {
  await client.query('truncate ondemand_features');
  const records = [];
  for (const feature of features || []) {
    const props = feature?.properties && typeof feature.properties === 'object' ? feature.properties : {};
    const normalised = normaliseGeoJsonFeature(
      { type: 'Feature', properties: props, geometry: feature?.geometry },
      { ...dataset, sourceCrs: 4326 },
    );
    if (!normalised.ok) continue;
    const record = normalised.record;
    records.push({
      feature_key: record.featureKey,
      name: record.name,
      category: record.category,
      attributes: record.attributes,
      geom_json: JSON.stringify(record.geometry),
    });
  }
  if (records.length) {
    await client.query(`
      insert into ondemand_features (feature_key, name, category, attributes, geom)
      select feature_key, name, category, coalesce(attributes, '{}'::jsonb),
             case when st_isvalid(g) then g else st_makevalid(g) end
      from (
        select feature_key, name, category, attributes,
               st_transform(st_setsrid(st_geomfromgeojson(geom_json), 4326), 2157) as g
        from jsonb_to_recordset($1::jsonb) as r(
          feature_key text, name text, category text, attributes jsonb, geom_json text
        )
      ) parsed
    `, [JSON.stringify(records)]);
  }
  return records.length;
}

export async function setOnDemandTarget(client, { geometry = null, point = null } = {}) {
  await client.query('truncate ondemand_target');
  if (geometry) {
    await client.query(`
      with raw as (
        select st_setsrid(st_geomfromgeojson($1), 4326) as g
      ), valid as (
        select case when st_isvalid(g) then g else st_makevalid(g) end as g from raw
      )
      insert into ondemand_target (id, polygon, point)
      select 1, st_transform(g, 2157), st_transform(st_pointonsurface(g), 2157) from valid
    `, [JSON.stringify(geometry)]);
    const { rows } = await client.query('select st_area(polygon) as area_m2 from ondemand_target where id=1');
    const area = Number(rows[0]?.area_m2 || 0);
    return { area_m2: Number.isFinite(area) ? area : 0 };
  }
  if (point && Number.isFinite(Number(point.longitude)) && Number.isFinite(Number(point.latitude))) {
    await client.query(`
      insert into ondemand_target (id, polygon, point)
      select 1, null, st_transform(st_setsrid(st_makepoint($1::double precision, $2::double precision), 4326), 2157)
    `, [Number(point.longitude), Number(point.latitude)]);
    return { area_m2: 0 };
  }
  throw new Error('ondemand_target_geometry_required');
}

function parseOverlay(text) {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    if (parsed?.type === 'Point' && Array.isArray(parsed.coordinates) && parsed.coordinates.length >= 2) {
      const [lon, lat] = parsed.coordinates.map(Number);
      if (Number.isFinite(lon) && Number.isFinite(lat) && Math.abs(lon) <= 180 && Math.abs(lat) <= 90) {
        return { type: 'Point', coordinates: [lon, lat] };
      }
    }
  } catch { /* ignore */ }
  return null;
}

function mapMatch(row, { withDistance = false, withOverlap = false } = {}) {
  const match = { key: row.feature_key, name: row.name ?? null, category: row.category ?? null };
  if (withDistance && row.distance_m !== undefined && row.distance_m !== null) match.distance_m = Number(row.distance_m);
  if (withOverlap) {
    if (row.intersection_area_m2 !== undefined && row.intersection_area_m2 !== null) match.intersection_area_m2 = Number(row.intersection_area_m2);
    if (row.overlap_percent !== undefined && row.overlap_percent !== null) match.overlap_percent = Number(row.overlap_percent);
  }
  if (row.attributes && typeof row.attributes === 'object' && Object.keys(row.attributes).length) match.attributes = row.attributes;
  const overlay = parseOverlay(row.overlay_json);
  if (overlay) match.overlay = overlay;
  return match;
}

export async function screenOnDemandDataset(client, {
  dataset,
  method = 'point',
  targetAreaM2 = 0,
  radiusM = ON_DEMAND_RADIUS_M,
} = {}) {
  const targetColumn = method === 'boundary' ? 'polygon' : 'point';
  const isPointDataset = dataset.geometryKind === 'point';
  if (isPointDataset) {
    if (method === 'boundary') {
      const { rows: inside } = await client.query(`
        select f.feature_key, f.name, f.category, f.attributes,
               st_asgeojson(st_transform(f.geom, 4326), 8) as overlay_json
        from ondemand_features f, ondemand_target t
        where t.id = 1 and t.polygon is not null
          and f.geom && t.polygon and st_intersects(f.geom, t.polygon)
        order by f.name nulls last, f.feature_key
        limit 25
      `);
      if (inside.length) {
        return {
          relation: 'intersects',
          match_count: inside.length,
          nearest_distance_m: 0,
          overlap_percent: null,
          matches: inside.map((row) => mapMatch(row)),
        };
      }
    }
    const { rows: nearby } = await client.query(`
      select f.feature_key, f.name, f.category, f.attributes,
             round(st_distance(f.geom, target.g)::numeric, 1) as distance_m,
             st_asgeojson(st_transform(f.geom, 4326), 8) as overlay_json
      from ondemand_features f
      cross join lateral (select coalesce(t.polygon, t.point) as g from ondemand_target t where t.id = 1) target
      where target.g is not null
        and f.geom && target.g
        and st_dwithin(f.geom, target.g, $1)
        ${method === 'boundary' ? 'and not st_intersects(f.geom, target.g)' : ''}
      order by f.geom <-> target.g
      limit 5
    `, [radiusM]);
    if (nearby.length) {
      return {
        relation: 'nearby',
        match_count: nearby.length,
        nearest_distance_m: Number(nearby[0].distance_m),
        overlap_percent: null,
        matches: nearby.map((row) => mapMatch(row, { withDistance: true })),
      };
    }
    return { relation: 'no_match', match_count: 0, nearest_distance_m: null, overlap_percent: null, matches: [] };
  }

  if (method === 'boundary') {
    const { rows: hits } = await client.query(`
      select f.feature_key, f.name, f.category, f.attributes,
             st_area(st_intersection(f.geom, t.polygon)) as intersection_area_m2,
             case when $1::double precision > 0
               then round((st_area(st_intersection(f.geom, t.polygon)) / $1::double precision * 100)::numeric, 2)
               else null end as overlap_percent,
             st_asgeojson(st_transform(st_closestpoint(f.geom, st_centroid(t.polygon)), 4326), 8) as overlay_json
      from ondemand_features f, ondemand_target t
      where t.id = 1 and t.polygon is not null
        and f.geom && t.polygon and st_intersects(f.geom, t.polygon)
      order by f.name nulls last, f.feature_key
      limit 25
    `, [targetAreaM2]);
    if (hits.length) {
      const totalArea = hits.reduce((sum, row) => sum + Number(row.intersection_area_m2 || 0), 0);
      return {
        relation: 'intersects',
        match_count: hits.length,
        nearest_distance_m: 0,
        overlap_percent: targetAreaM2 > 0 ? Math.min(100, Math.round((totalArea / targetAreaM2) * 10000) / 100) : null,
        matches: hits.map((row) => mapMatch(row, { withOverlap: true })),
      };
    }
  } else {
    const { rows: hits } = await client.query(`
      select f.feature_key, f.name, f.category, f.attributes,
             null::double precision as intersection_area_m2,
             null::double precision as overlap_percent,
             st_asgeojson(st_transform(st_closestpoint(f.geom, t.point), 4326), 8) as overlay_json
      from ondemand_features f, ondemand_target t
      where t.id = 1 and t.point is not null
        and f.geom && t.point and st_intersects(f.geom, t.point)
      order by f.name nulls last, f.feature_key
      limit 25
    `);
    if (hits.length) {
      return {
        relation: 'intersects',
        match_count: hits.length,
        nearest_distance_m: 0,
        overlap_percent: null,
        matches: hits.map((row) => mapMatch(row)),
      };
    }
  }
  const { rows: nearby } = await client.query(`
    select f.feature_key, f.name, f.category, f.attributes,
           round(st_distance(f.geom, target.g)::numeric, 1) as distance_m,
           st_asgeojson(st_transform(st_closestpoint(f.geom, target.g), 4326), 8) as overlay_json
    from ondemand_features f
    cross join lateral (select t.${targetColumn} as g from ondemand_target t where t.id = 1) target
    where target.g is not null
      and f.geom && target.g
      and st_dwithin(f.geom, target.g, $1)
    order by f.geom <-> target.g
    limit 1
  `, [radiusM]);
  if (nearby.length) {
    return {
      relation: 'nearby',
      match_count: nearby.length,
      nearest_distance_m: Number(nearby[0].distance_m),
      overlap_percent: null,
      matches: nearby.map((row) => mapMatch(row, { withDistance: true })),
    };
  }
  return { relation: 'no_match', match_count: 0, nearest_distance_m: null, overlap_percent: null, matches: [] };
}

export async function queryOfficialDataset(dataset, bbox, radiusM = ON_DEMAND_RADIUS_M) {
  const url = buildDatasetQueryUrl(dataset, bbox, radiusM);
  if (!url) return { ok: false, features: [], error: 'unsupported_source_type' };
  const started = Date.now();
  try {
    const payload = await fetchArcGisJson(url);
    const features = Array.isArray(payload?.features) ? payload.features : [];
    return {
      ok: true,
      features,
      truncated: Boolean(payload?.exceededTransferLimit),
      metrics: {
        runtime_ms: Date.now() - started,
        response_bytes: Buffer.byteLength(JSON.stringify(payload), 'utf8'),
        returned: features.length,
      },
    };
  } catch (error) {
    return {
      ok: false,
      features: [],
      truncated: false,
      error: String(error?.message || error).slice(0, 200),
      metrics: { runtime_ms: Date.now() - started, response_bytes: 0, returned: 0 },
    };
  }
}
