// Read-only real-world validation for Site Intelligence enrichment.
// Fetches official NPAD planning application polygons for the Myrtleville
// 25/4466 case and a representative urban/rural sample into the throwaway
// ephemeral PostGIS run, compares boundary vs point-only screening, and tests
// official-source on-demand spatial queries for overlapping applications.
// Writes aggregate JSON only; no production writes.
import { writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { enrichGeometry, enrichPoint } from './enrich.mjs';
import { loadEnrichmentDatasets } from './precompute.mjs';
import {
  NPAD_BOUNDARY_QUERY_URL,
  fetchArcGisJson,
  fetchBoundaryGeometriesByObjectIds,
} from '../planning-site-boundaries-source.mjs';
import { computeSiteHistoryForTargets } from './site-history.mjs';
import { createWorkerClient, redactError } from './store.mjs';

export const VALIDATION_CASES = [
  { objectId: 82204, label: 'Myrtleville 25/4466', reference: '25/4466', authority: 'Cork County Council', kind: 'rural', highlight: true, point: { lat: 51.7856549, lng: -8.2949283 } },
  { objectId: 203493, label: 'Dublin City urban sample', reference: '5190/26', authority: 'Dublin City Council', kind: 'urban' },
  { objectId: 442819, label: 'South Dublin urban sample', reference: 'SD26A/1008W', authority: 'South Dublin County Council', kind: 'urban' },
  { objectId: 27666, label: 'Cork City urban sample', reference: '2544274', authority: 'Cork City Council', kind: 'urban' },
  { objectId: 156706, label: 'Cork County rural sample', reference: '26/2880', authority: 'Cork County Council', kind: 'rural' },
  { objectId: 293754, label: 'Kerry rural sample', reference: '2661243', authority: 'Kerry County Council', kind: 'rural' },
  { objectId: 268880, label: 'Galway County rural sample', reference: '26312', authority: 'Galway County Council', kind: 'rural' },
];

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

function summariseEnrichment(enrichment) {
  return {
    method: enrichment.query?.type === 'geometry' ? 'boundary' : 'point',
    results: (enrichment.results || []).map((item) => ({
      dataset_id: item.dataset_id,
      title: item.title,
      relation: item.relation,
      match_count: item.match_count,
      nearest_distance_m: item.nearest_distance_m ?? null,
      overlap_percent: item.overlap_percent ?? null,
      source_version: item.snapshot?.source_version ?? null,
      freshness_days: item.snapshot?.freshness_days ?? null,
      reason: item.reason ?? null,
      matches: (item.matches || []).slice(0, 5).map((match) => ({
        key: match.key,
        name: match.name,
        category: match.category,
        distance_m: match.distance_m ?? null,
        intersection_area_m2: match.intersection_area_m2 ?? null,
        overlap_percent: match.overlap_percent ?? null,
        attributes: match.attributes ?? null,
      })),
      caveats: item.caveats ?? [],
    })),
  };
}

async function officialIntersectingApplications(geometry, currentObjectId, { maxResults = 50 } = {}) {
  const bbox = geometryBBox(geometry);
  if (!bbox) return { ok: false, reason: 'missing_bbox' };
  const params = new URLSearchParams({
    where: '1=1',
    geometry: `${bbox.west},${bbox.south},${bbox.east},${bbox.north}`,
    geometryType: 'esriGeometryEnvelope',
    inSR: '4326',
    spatialRel: 'esriSpatialRelIntersects',
    outFields: 'OBJECTID,PlanningAuthority,ApplicationNumber,ReceivedDate,ApplicationStatus,ApplicationType,Decision',
    returnGeometry: 'false',
    orderByFields: 'ReceivedDate DESC',
    resultRecordCount: String(maxResults),
    f: 'json',
  });
  const started = Date.now();
  const payload = await fetchArcGisJson(`${NPAD_BOUNDARY_QUERY_URL}?${params}`);
  const features = Array.isArray(payload?.features) ? payload.features : [];
  const rows = features.map((feature) => feature.attributes || {}).filter((row) => Number(row.OBJECTID) !== Number(currentObjectId));
  return {
    ok: true,
    query_runtime_ms: Date.now() - started,
    returned: rows.length,
    exceeded_transfer_limit: Boolean(payload?.exceededTransferLimit),
    rows: rows.map((row) => ({
      object_id: row.OBJECTID,
      authority: row.PlanningAuthority,
      reference: row.ApplicationNumber,
      received_date: row.ReceivedDate ? new Date(Number(row.ReceivedDate)).toISOString().slice(0, 10) : null,
      status: row.ApplicationStatus,
      application_type: row.ApplicationType,
      decision: row.Decision,
    })),
  };
}

export async function runValidation({ outputPath = null, log = console.log } = {}) {
  const client = createWorkerClient(process.env.GEO_GEOMETRY_DATABASE_URL || process.env.WORKER_DATABASE_URL);
  await client.connect();
  try {
    const datasets = await loadEnrichmentDatasets(client);
    const objectIds = VALIDATION_CASES.map((item) => item.objectId);
    const fetchedStart = Date.now();
    const features = await fetchBoundaryGeometriesByObjectIds(objectIds, { chunkSize: 50, concurrency: 1 });
    const fetchRuntimeMs = Date.now() - fetchedStart;
    const byObjectId = new Map();
    for (const feature of features) {
      const objectId = Number(feature?.properties?.OBJECTID ?? feature?.id);
      if (Number.isFinite(objectId)) byObjectId.set(objectId, feature);
    }
    const caseResults = [];
    for (const testCase of VALIDATION_CASES) {
      const feature = byObjectId.get(testCase.objectId);
      if (!feature?.geometry) {
        caseResults.push({ ...testCase, ok: false, reason: 'official_polygon_not_returned' });
        continue;
      }
      const geometry = feature.geometry;
      const boundaryEnrichment = await enrichGeometry(client, { geometry, srid: 4326, nearbyRadiusM: 300 });
      const pointGeometry = testCase.point
        ? { type: 'Point', coordinates: [testCase.point.lng, testCase.point.lat] }
        : JSON.parse((await client.query(
            'select st_asgeojson(st_transform(st_pointonsurface(st_setsrid(st_geomfromgeojson($1), 4326)), 4326)) as g',
            [JSON.stringify(geometry)],
          )).rows[0].g);
      const pointResult = await enrichPoint(client, {
        latitude: pointGeometry.coordinates[1],
        longitude: pointGeometry.coordinates[0],
        nearbyRadiusM: 300,
      });
      const boundarySummary = summariseEnrichment(boundaryEnrichment);
      const pointSummary = summariseEnrichment(pointResult);
      const boundaryIntersections = boundarySummary.results.filter((item) => item.relation === 'intersects').map((item) => item.dataset_id);
      const pointIntersections = pointSummary.results.filter((item) => item.relation === 'intersects').map((item) => item.dataset_id);
      const caseResult = {
        ...testCase,
        ok: true,
        official_attributes: {
          authority: feature.properties?.PlanningAuthority ?? null,
          reference: feature.properties?.ApplicationNumber ?? null,
          received_date: feature.properties?.ReceivedDate ? new Date(Number(feature.properties.ReceivedDate)).toISOString().slice(0, 10) : null,
          status: feature.properties?.ApplicationStatus ?? null,
          application_type: feature.properties?.ApplicationType ?? null,
        },
        boundary: boundarySummary,
        point_screening: pointSummary,
        boundary_only_intersections: boundaryIntersections.filter((id) => !pointIntersections.includes(id)),
        point_only_intersections: pointIntersections.filter((id) => !boundaryIntersections.includes(id)),
      };
      if (testCase.highlight || testCase.kind) {
        try {
          const onDemand = await officialIntersectingApplications(geometry, testCase.objectId, { maxResults: 40 });
          caseResult.official_on_demand_overlap_query = {
            ok: onDemand.ok,
            query_runtime_ms: onDemand.query_runtime_ms,
            returned: onDemand.returned,
            exceeded_transfer_limit: onDemand.exceeded_transfer_limit,
            applications: onDemand.rows?.slice(0, 20) ?? [],
          };
          if (testCase.highlight && onDemand.ok && onDemand.rows.length) {
            const ids = [testCase.objectId, ...onDemand.rows.map((row) => Number(row.object_id)).filter((id) => Number.isFinite(id) && id !== testCase.objectId)].slice(0, 25);
            const geo = await fetchBoundaryGeometriesByObjectIds(ids, { chunkSize: 50, concurrency: 1 });
            const boundaries = geo.map((item) => {
              const objectId = Number(item?.properties?.OBJECTID ?? item?.id);
              const meta = onDemand.rows.find((row) => Number(row.object_id) === objectId);
              return {
                application_id: `npad:${objectId}`,
                reference: meta?.reference ?? item?.properties?.ApplicationNumber ?? String(objectId),
                authority_code: meta?.authority ?? item?.properties?.PlanningAuthority ?? null,
                normalized_status: meta?.status ?? item?.properties?.ApplicationStatus ?? null,
                registration_date: meta?.received_date ?? null,
                geometry: item.geometry,
                source: 'official_npad_validation',
                _object_id: objectId,
              };
            });
            const targetId = `npad:${testCase.objectId}`;
            const history = await computeSiteHistoryForTargets(client, {
              targetApplicationIds: [targetId],
              boundaries,
              links: [],
              minOverlapRatio: 0.01,
            });
            const entry = history.get(targetId);
            const currentReceived = feature.properties?.ReceivedDate
              ? new Date(Number(feature.properties.ReceivedDate)).toISOString().slice(0, 10)
              : null;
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
                timing: currentReceived && overlap.registration_date
                  ? (overlap.registration_date < currentReceived ? 'earlier_or_previous' : overlap.registration_date > currentReceived ? 'later' : 'same_date')
                  : 'undated',
              })),
            };
          }
        } catch (error) {
          caseResult.official_on_demand_overlap_query = { ok: false, error: redactError(error) };
        }
      }
      caseResults.push(caseResult);
      log(`validated ${testCase.label}: boundary intersects=${boundaryIntersections.length}, point intersects=${pointIntersections.length}`);
    }
    const payload = {
      generated_at: new Date().toISOString(),
      staged_datasets: datasets.active.map((dataset) => ({
        dataset_id: dataset.dataset_id,
        accepted_count: dataset.accepted_count,
        source_version: dataset.source_version,
        completed_at: dataset.completed_at,
      })),
      unavailable_datasets: datasets.unavailable.map((dataset) => ({ dataset_id: dataset.dataset_id, reason: dataset.reason })),
      official_polygon_fetch: { requested: objectIds.length, returned: features.length, runtime_ms: fetchRuntimeMs },
      cases: caseResults,
    };
    if (outputPath) await writeFile(outputPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    return payload;
  } finally {
    await client.end().catch(() => {});
  }
}

export function parseValidationArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (const token of argv) {
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq === -1) args[token.slice(2)] = true;
    else args[token.slice(2, eq)] = token.slice(eq + 1);
  }
  return { output: args.output || process.env.GEO_VALIDATION_OUTPUT || null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseValidationArgs();
  runValidation({ outputPath: options.output })
    .then((payload) => {
      console.log('GEO_VALIDATION_JSON_BEGIN');
      console.log(JSON.stringify(payload, null, 2));
      console.log('GEO_VALIDATION_JSON_END');
      process.exitCode = 0;
    })
    .catch((error) => {
      console.error(`National geo validation failed: ${redactError(error)}`);
      process.exit(1);
    });
}
