// Official-source on-demand validation for Site Intelligence accuracy and
// efficiency benchmarking. Queries each enabled national dataset around a
// bounded envelope for Myrtleville 25/4466 and representative urban/rural
// official NPAD polygons, stores only that bounded subset transiently in the
// throwaway PostGIS container and computes the same screening distinctions as
// the national precompute pipeline (intersection/overlap area/percent, nearby
// distance, point-only screening). No production or Neon writes.
import { pathToFileURL } from 'node:url';
import { DATASETS, ENABLED_DATASETS } from './config.mjs';
import { normaliseGeoJsonFeature, stableStringify } from './geometry.mjs';
import { fetchArcGisJson, fetchBoundaryGeometriesByObjectIds, NPAD_BOUNDARY_QUERY_URL } from '../planning-site-boundaries-source.mjs';
import { computeSiteHistoryForTargets } from './site-history.mjs';
import { createWorkerClient, redactError } from './store.mjs';
import { VALIDATION_CASES } from './validate.mjs';

const RADIUS_M = 300;

function geometryBBox(geometry) {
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

function expandBBox(bbox, radiusM = RADIUS_M) {
  const midLat = (bbox.south + bbox.north) / 2;
  const dLat = radiusM / 111_320;
  const dLon = radiusM / (111_320 * Math.max(0.1, Math.cos((midLat * Math.PI) / 180)));
  return { west: bbox.west - dLon, south: bbox.south - dLat, east: bbox.east + dLon, north: bbox.north + dLat };
}

function datasetQueryUrl(dataset, bbox) {
  const service = String(dataset.serviceUrl || '').replace(/\/$/, '');
  if (!service || dataset.sourceType !== 'arcgis') return null;
  const layerUrl = `${service}/${dataset.layerId ?? ''}`.replace(/\/$/, '');
  const url = new URL(`${layerUrl}/query`);
  url.searchParams.set('where', '1=1');
  url.searchParams.set('geometry', `${bbox.west},${bbox.south},${bbox.east},${bbox.north}`);
  url.searchParams.set('geometryType', 'esriGeometryEnvelope');
  url.searchParams.set('inSR', '4326');
  url.searchParams.set('spatialRel', 'esriSpatialRelIntersects');
  url.searchParams.set('outFields', Array.isArray(dataset.attributeFields) && dataset.attributeFields.length ? dataset.attributeFields.join(',') : '*');
  url.searchParams.set('returnGeometry', 'true');
  url.searchParams.set('outSR', '4326');
  url.searchParams.set('resultRecordCount', '1000');
  url.searchParams.set('f', 'geojson');
  return url.toString();
}

function buildTargetQuery(casePoint) {
  if (casePoint) {
    return {
      sql: `select st_setsrid(st_geomfromgeojson($1), 4326) as raw_polygon,
                   st_transform(st_setsrid(st_geomfromgeojson($1), 4326), 2157) as polygon,
                   st_transform(st_setsrid(st_makepoint($2::double precision, $3::double precision), 4326), 2157) as point`,
      params: (geometry) => [JSON.stringify(geometry), Number(casePoint.lng), Number(casePoint.lat)],
    };
  }
  return {
    sql: `select st_setsrid(st_geomfromgeojson($1), 4326) as raw_polygon,
                 st_transform(st_setsrid(st_geomfromgeojson($1), 4326), 2157) as polygon,
                 st_transform(st_pointonsurface(st_setsrid(st_geomfromgeojson($1), 4326)), 2157) as point`,
    params: (geometry) => [JSON.stringify(geometry)],
  };
}

function relationResult(row, total, { pointOnly, targetArea }) {
  const matches = row.features.map((feature) => ({
    key: feature.feature_key,
    name: feature.name,
    category: feature.category,
    distance_m: feature.distance_m === null || feature.distance_m === undefined ? null : Number(feature.distance_m),
    intersection_area_m2: feature.intersection_area_m2 === null || feature.intersection_area_m2 === undefined ? null : Number(feature.intersection_area_m2),
    overlap_percent: feature.overlap_percent === null || feature.overlap_percent === undefined ? null : Number(feature.overlap_percent),
    attributes: feature.attributes || undefined,
  }));
  return {
    relation: row.relation,
    match_count: row.features.length,
    nearest_distance_m: row.relation === 'intersects' ? 0 : (matches[0]?.distance_m ?? null),
    overlap_percent: row.relation === 'intersects' && !pointOnly && targetArea > 0 ? total.overlapPercent : null,
    matches,
  };
}

async function screenDatasetForTarget(client, { dataset, targetPolygonGeometry, targetPointCoordinates, casePoint, features, queryMetrics }) {
  await client.query('truncate ondemand_features');
  if (features.length) {
    const records = [];
    for (const feature of features) {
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
  }
  const targetQuery = buildTargetQuery(casePoint);
  const { rows: targetRows } = await client.query(`
    with raw as (select * from (${targetQuery.sql.replace(/^select /, 'select ')}) q)
    select raw.raw_polygon,
           case when st_isvalid(raw.polygon) then raw.polygon else st_makevalid(raw.polygon) end as polygon,
           case when st_isvalid(raw.polygon) then raw.point else st_transform(st_pointonsurface(st_setsrid(st_geomfromgeojson($1), 4326)), 2157) end as point
    from raw
  `, targetQuery.params(targetPolygonGeometry));
  const target = targetRows[0];
  const targetAreaRes = await client.query('select st_area($1::geometry) as area', [target.polygon]);
  const targetArea = Number(targetAreaRes.rows[0]?.area || 0);
  const pointOnly = false;
  const base = { dataset_id: dataset.id, title: dataset.title, coverage: dataset.coverage, official_fetch: queryMetrics };

  const queryIntersections = async (methodColumn, pointMethod) => {
    const kind = dataset.geometryKind === 'point' ? 'point' : 'polygon';
    if (kind === 'point') {
      const { rows } = await client.query(`
        select f.feature_key, f.name, f.category, f.attributes,
               st_asgeojson(st_transform(f.geom, 4326), 8) as overlay_json
        from ondemand_features f, (select $1::geometry as g) t
        where ${pointMethod ? 'false' : 'st_intersects(f.geom, t.g)'}
        order by f.feature_key limit 25
      `, [target[methodColumn]]);
      if (rows.length) return { relation: 'intersects', features: rows, pointOnly: pointMethod };
      const { rows: near } = await client.query(`
        select f.feature_key, f.name, f.category, f.attributes,
               round(st_distance(f.geom, t.g)::numeric, 1) as distance_m
        from ondemand_features f, (select $1::geometry as g) t
        where st_dwithin(f.geom, t.g, $2)
        order by f.geom <-> t.g limit 5
      `, [target[methodColumn], RADIUS_M]);
      if (near.length) return { relation: 'nearby', features: near, pointOnly: pointMethod };
      return { relation: 'no_match', features: [], pointOnly: pointMethod };
    }
    const { rows: hits } = await client.query(`
      select f.feature_key, f.name, f.category, f.attributes,
             case when $3::boolean then st_area(st_intersection(f.geom, t.g)) else null end as intersection_area_m2,
             case when $3::boolean and $2::double precision > 0
               then round((st_area(st_intersection(f.geom, t.g)) / $2::double precision * 100)::numeric, 2)
               else null end as overlap_percent
      from ondemand_features f, (select $1::geometry as g) t
      where st_intersects(f.geom, t.g)
      order by f.feature_key limit 25
    `, [target[methodColumn], targetArea, !pointMethod]);
    if (hits.length) {
      let overlapPercent = null;
      if (!pointMethod && targetArea > 0) {
        const totalArea = hits.reduce((sum, row) => sum + Number(row.intersection_area_m2 || 0), 0);
        overlapPercent = Math.min(100, Math.round((totalArea / targetArea) * 10000) / 100);
      }
      return { relation: 'intersects', features: hits, pointOnly: pointMethod, overlapPercent };
    }
    const { rows: near } = await client.query(`
      select f.feature_key, f.name, f.category, f.attributes,
             round(st_distance(f.geom, t.g)::numeric, 1) as distance_m
      from ondemand_features f, (select $1::geometry as g) t
      where st_dwithin(f.geom, t.g, $2)
      order by f.geom <-> t.g limit 1
    `, [target[methodColumn], RADIUS_M]);
    if (near.length) return { relation: 'nearby', features: near, pointOnly: pointMethod };
    return { relation: 'no_match', features: [], pointOnly: pointMethod };
  };

  const boundaryResult = await queryIntersections('polygon', false);
  const pointResult = await queryIntersections('point', true);
  return {
    boundary: {
      ...base,
      relation: boundaryResult.relation,
      match_count: boundaryResult.features.length,
      nearest_distance_m: boundaryResult.relation === 'intersects' ? 0 : (boundaryResult.features[0]?.distance_m ?? null),
      overlap_percent: boundaryResult.overlapPercent ?? null,
      matches: boundaryResult.features.slice(0, 10),
    },
    point: {
      ...base,
      relation: pointResult.relation,
      match_count: pointResult.features.length,
      nearest_distance_m: pointResult.relation === 'intersects' ? 0 : (pointResult.features[0]?.distance_m ?? null),
      overlap_percent: null,
      matches: pointResult.features.slice(0, 10),
    },
  };
}

export async function runOnDemandValidation({ log = console.log } = {}) {
  const client = createWorkerClient(process.env.GEO_GEOMETRY_DATABASE_URL || process.env.WORKER_DATABASE_URL);
  await client.connect();
  try {
    await client.query(`
      create temp table if not exists ondemand_features (
        feature_key text, name text, category text, attributes jsonb, geom geometry(Geometry, 2157)
      )
    `);
    const objectIds = VALIDATION_CASES.map((item) => item.objectId);
    const polygonFeatures = await fetchBoundaryGeometriesByObjectIds(objectIds, { chunkSize: 50, concurrency: 1 });
    const byObjectId = new Map();
    for (const feature of polygonFeatures) {
      const id = Number(feature?.properties?.OBJECTID ?? feature?.id);
      if (Number.isFinite(id)) byObjectId.set(id, feature);
    }
    const cases = [];
    const datasetQueryMetrics = new Map();
    for (const testCase of VALIDATION_CASES) {
      const feature = byObjectId.get(testCase.objectId);
      if (!feature?.geometry) { cases.push({ ...testCase, ok: false, reason: 'official_polygon_not_returned' }); continue; }
      const bbox = expandBBox(geometryBBox(feature.geometry), RADIUS_M);
      const results = { boundary: {}, point: {} };
      for (const dataset of ENABLED_DATASETS) {
        const url = datasetQueryUrl(dataset, bbox);
        if (!url) continue;
        const started = Date.now();
        let features = [];
        let bytes = 0;
        let ok = true;
        let errorMessage = null;
        try {
          const payload = await fetchArcGisJson(url);
          features = Array.isArray(payload?.features) ? payload.features : [];
          bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
        } catch (error) {
          ok = false;
          errorMessage = redactError(error);
        }
        const metrics = { ok, runtime_ms: Date.now() - started, response_bytes: bytes, features_returned: features.length, error: errorMessage };
        if (!datasetQueryMetrics.has(dataset.id)) datasetQueryMetrics.set(dataset.id, []);
        datasetQueryMetrics.get(dataset.id).push(metrics);
        if (!ok) {
          results.boundary[dataset.id] = { dataset_id: dataset.id, title: dataset.title, relation: 'unavailable', reason: `official query failed: ${errorMessage}`, match_count: 0, matches: [] };
          results.point[dataset.id] = { ...results.boundary[dataset.id] };
          continue;
        }
        const screened = await screenDatasetForTarget(client, {
          dataset, targetPolygonGeometry: feature.geometry, targetPointCoordinates: null,
          casePoint: testCase.point || null, features, queryMetrics: metrics,
        });
        results.boundary[dataset.id] = screened.boundary;
        results.point[dataset.id] = screened.point;
      }
      const boundaryIntersections = Object.values(results.boundary).filter((item) => item.relation === 'intersects').map((item) => item.dataset_id);
      const pointIntersections = Object.values(results.point).filter((item) => item.relation === 'intersects').map((item) => item.dataset_id);
      const caseResult = {
        ...testCase,
        ok: true,
        official_attributes: {
          authority: feature.properties?.PlanningAuthority ?? null,
          reference: feature.properties?.ApplicationNumber ?? null,
          received_date: feature.properties?.ReceivedDate ? new Date(Number(feature.properties.ReceivedDate)).toISOString().slice(0, 10) : null,
          status: feature.properties?.ApplicationStatus ?? null,
        },
        boundary: results.boundary,
        point: results.point,
        boundary_only_intersections: boundaryIntersections.filter((id) => !pointIntersections.includes(id)),
        point_only_intersections: pointIntersections.filter((id) => !boundaryIntersections.includes(id)),
      };
      if (testCase.highlight || testCase.kind) {
        try {
          const queryParams = new URLSearchParams({
            where: '1=1',
            geometry: `${bbox.west},${bbox.south},${bbox.east},${bbox.north}`,
            geometryType: 'esriGeometryEnvelope',
            inSR: '4326',
            spatialRel: 'esriSpatialRelIntersects',
            outFields: 'OBJECTID,PlanningAuthority,ApplicationNumber,ReceivedDate,ApplicationStatus,ApplicationType,Decision',
            returnGeometry: 'false',
            orderByFields: 'ReceivedDate DESC',
            resultRecordCount: '40',
            f: 'json',
          });
          const qStart = Date.now();
          const payload = await fetchArcGisJson(`${NPAD_BOUNDARY_QUERY_URL}?${queryParams}`);
          const rows = (payload?.features || []).map((item) => item.attributes || {}).filter((row) => Number(row.OBJECTID) !== Number(testCase.objectId));
          caseResult.official_on_demand_overlap_query = {
            ok: true,
            query_runtime_ms: Date.now() - qStart,
            returned: rows.length,
            applications: rows.slice(0, 20).map((row) => ({
              object_id: row.OBJECTID,
              authority: row.PlanningAuthority,
              reference: row.ApplicationNumber,
              received_date: row.ReceivedDate ? new Date(Number(row.ReceivedDate)).toISOString().slice(0, 10) : null,
              status: row.ApplicationStatus,
            })),
          };
          if (testCase.highlight && rows.length) {
            const ids = [testCase.objectId, ...rows.map((row) => Number(row.OBJECTID)).filter((id) => Number.isFinite(id) && id !== testCase.objectId)].slice(0, 25);
            const geo = await fetchBoundaryGeometriesByObjectIds(ids, { chunkSize: 50, concurrency: 1 });
            const boundaries = geo.map((item) => {
              const objectId = Number(item?.properties?.OBJECTID ?? item?.id);
              const meta = rows.find((row) => Number(row.OBJECTID) === objectId);
              return {
                application_id: `npad:${objectId}`,
                reference: meta?.ApplicationNumber ?? String(objectId),
                authority_code: meta?.PlanningAuthority ?? null,
                normalized_status: meta?.ApplicationStatus ?? null,
                registration_date: meta?.ReceivedDate ? new Date(Number(meta.ReceivedDate)).toISOString().slice(0, 10) : null,
                geometry: item.geometry,
                source: 'official_npad_validation',
              };
            });
            const targetId = `npad:${testCase.objectId}`;
            const history = await computeSiteHistoryForTargets(client, { targetApplicationIds: [targetId], boundaries, links: [], minOverlapRatio: 0.01 });
            const entry = history.get(targetId);
            const currentReceived = feature.properties?.ReceivedDate ? new Date(Number(feature.properties.ReceivedDate)).toISOString().slice(0, 10) : null;
            caseResult.spatial_overlap_candidates = {
              loaded_boundary_candidates: boundaries.length - 1,
              overlapping_applications: (entry?.overlaps || []).map((overlap) => ({
                reference: overlap.reference,
                authority_code: overlap.authority_code,
                registration_date: overlap.registration_date,
                overlap_area_m2: overlap.intersection_area_m2,
                overlap_percent: overlap.overlap_percent,
                overlap_ratio_smaller: overlap.overlap_ratio_smaller,
                iou: overlap.iou,
                classification: overlap.classification,
                timing: currentReceived && overlap.registration_date ? (overlap.registration_date < currentReceived ? 'earlier_or_previous' : overlap.registration_date > currentReceived ? 'later' : 'same_date') : 'undated',
              })),
            };
          }
        } catch (error) {
          caseResult.official_on_demand_overlap_query = { ok: false, error: redactError(error) };
        }
      }
      cases.push(caseResult);
      log(`on-demand validated ${testCase.label}: boundary intersects=${boundaryIntersections.length}, point intersects=${pointIntersections.length}`);
    }
    const querySummary = [...datasetQueryMetrics.entries()].map(([dataset_id, entries]) => {
      const runtimes = entries.map((item) => item.runtime_ms).sort((a, b) => a - b);
      const totalBytes = entries.reduce((sum, item) => sum + item.response_bytes, 0);
      const totalFeatures = entries.reduce((sum, item) => sum + item.features_returned, 0);
      const okCount = entries.filter((item) => item.ok).length;
      return {
        dataset_id,
        queries: entries.length,
        ok: okCount,
        mean_runtime_ms: Math.round(runtimes.reduce((sum, value) => sum + value, 0) / Math.max(1, runtimes.length)),
        p95_runtime_ms: runtimes[Math.min(runtimes.length - 1, Math.floor(runtimes.length * 0.95))] ?? null,
        mean_response_bytes: Math.round(totalBytes / Math.max(1, entries.length)),
        mean_features_returned: Math.round((totalFeatures / Math.max(1, entries.length)) * 10) / 10,
      };
    });
    return {
      generated_at: new Date().toISOString(),
      mode: 'official_source_on_demand',
      radius_m: RADIUS_M,
      enabled_datasets: ENABLED_DATASETS.map((dataset) => ({ dataset_id: dataset.id, title: dataset.title, priority: dataset.priority, licence: dataset.licence })),
      excluded_datasets: DATASETS.filter((dataset) => !dataset.enabled).map((dataset) => ({ dataset_id: dataset.id, title: dataset.title, reason: dataset.acceptanceReason || dataset.licenceStatus })),
      official_polygon_fetch: { requested: objectIds.length, returned: polygonFeatures.length },
      query_summary: querySummary,
      cases,
    };
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runOnDemandValidation()
    .then((payload) => {
      console.log('GEO_ONDEMAND_VALIDATION_JSON_BEGIN');
      console.log(JSON.stringify(payload, null, 2));
      console.log('GEO_ONDEMAND_VALIDATION_JSON_END');
    })
    .catch((error) => {
      console.error(`National geo on-demand validation failed: ${redactError(error)}`);
      process.exit(1);
    });
}
