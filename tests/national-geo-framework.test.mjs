import test from 'node:test';
import assert from 'node:assert/strict';
import { DATASETS, DATASET_BY_ID, ENABLED_DATASETS, resolveDataset, refreshDueAt } from '../src/geo/config.mjs';
import {
  arcgisGeometryToGeoJson,
  arcgisPolygonToMultiPolygon,
  classifyPlanningGrid,
  normaliseArcgisFeature,
  normaliseGeoJsonFeature,
  sourceFingerprint,
  stableStringify,
  validateGeometryForSource,
} from '../src/geo/geometry.mjs';
import { ArcGisClient, ArcGisError, retryAfterMs } from '../src/geo/arcgis.mjs';
import { createGeojsonSource } from '../src/geo/sources.mjs';
import { enrichGeometry, enrichPoint } from '../src/geo/enrich.mjs';

test('dataset registry has unique ids and explicit licence/coverage metadata for every enabled source', () => {
  const ids = DATASETS.map((dataset) => dataset.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const dataset of ENABLED_DATASETS) {
    assert.ok(dataset.title && dataset.publisher && dataset.attribution, dataset.id);
    assert.ok(dataset.licence && dataset.licenceStatus === 'approved', dataset.id);
    assert.ok(dataset.coverage && dataset.coverageNotes, dataset.id);
    assert.ok(dataset.sourceType === 'arcgis' || dataset.sourceType === 'geojson', dataset.id);
    assert.ok(Number(dataset.refreshCadenceDays) >= 28, dataset.id);
    assert.ok(dataset.categoryGroup, dataset.id);
    assert.ok(dataset.caveat, dataset.id);
  }
  const blocked = DATASETS.filter((dataset) => !dataset.enabled);
  assert.ok(blocked.some((dataset) => dataset.id === 'opw_flood_maps' && /CC BY-NC-ND/.test(dataset.licence)));
  assert.ok(blocked.every((dataset) => dataset.acceptanceReason));
  assert.equal(resolveDataset('all').length, ENABLED_DATASETS.length);
  assert.throws(() => resolveDataset('does_not_exist'));
});

test('refresh cadence uses per-dataset days', () => {
  const now = new Date('2026-12-24T00:00:00Z');
  assert.equal(refreshDueAt({ refreshCadenceDays: 30 }, now).toISOString(), '2027-01-23T00:00:00.000Z');
  assert.equal(refreshDueAt({ refreshCadenceDays: 180 }, now).toISOString(), '2027-06-22T00:00:00.000Z');
  assert.equal(refreshDueAt({ refreshCadenceDays: 0 }, now), null);
});

test('ArcGIS polygon rings are converted to nested GeoJSON multipolygons', () => {
  // Outer ring with a hole; ArcGIS ring orientation is intentionally ignored.
  const outer = [[0, 0], [0, 10], [10, 10], [10, 0], [0, 0]];
  const hole = [[2, 2], [4, 2], [4, 4], [2, 4], [2, 2]];
  const converted = arcgisPolygonToMultiPolygon([outer, hole]);
  assert.equal(converted.type, 'MultiPolygon');
  assert.equal(converted.coordinates.length, 1);
  assert.equal(converted.coordinates[0].length, 2);
  assert.deepEqual(converted.coordinates[0][1], hole);

  // An island inside a hole is a second polygon, not a hole of a hole.
  const island = [[2.5, 2.5], [3, 2.5], [3, 3], [2.5, 3], [2.5, 2.5]];
  const nested = arcgisPolygonToMultiPolygon([outer, hole, island]);
  assert.equal(nested.coordinates.length, 2);
  assert.equal(nested.coordinates[1].length, 1);
  assert.deepEqual(nested.coordinates[1][0], island);

  // Unclosed rings are closed and malformed rings are rejected.
  const unclosed = arcgisPolygonToMultiPolygon([[[0, 0], [1, 0], [1, 1], [0, 1]]]);
  assert.equal(unclosed.coordinates[0][0].length, 5);
  assert.equal(arcgisPolygonToMultiPolygon([[[0, 0], [1, 1]]]), null);
});

test('ArcGIS geometry conversion supports points and validates projected ranges', () => {
  const point = arcgisGeometryToGeoJson({ x: 600000, y: 750000 }, 'point');
  assert.deepEqual(point, { type: 'Point', coordinates: [600000, 750000] });
  assert.equal(validateGeometryForSource(point, { geometryKind: 'point', sourceCrs: 2157 }).ok, true);
  const swapped = { type: 'Point', coordinates: [-6.26, 53.35] };
  assert.equal(validateGeometryForSource(swapped, { geometryKind: 'point', sourceCrs: 2157 }).ok, false);
  // Northern ITM coordinates exceed 800,000 northing and must remain valid.
  const north = { type: 'Point', coordinates: [635000, 823000] };
  assert.equal(validateGeometryForSource(north, { geometryKind: 'point', sourceCrs: 2157 }).ok, true);
  assert.equal(arcgisGeometryToGeoJson(null, 'polygon'), null);
});

test('feature normalisation builds stable keys, names, categories, dates and hashes', () => {
  const dataset = DATASET_BY_ID.get('npws_sac');
  const feature = {
    attributes: { OBJECTID: 7, SITECODE: '000123', SITE_NAME: 'Test SAC', COUNTY: 'cw', HA: 12.5, VERSION: 2.01, EXTRA: 'ignored' },
    geometry: { rings: [[[600000, 700000], [600100, 700000], [600100, 700100], [600000, 700100], [600000, 700000]]] },
  };
  const first = normaliseArcgisFeature(feature, dataset);
  const second = normaliseArcgisFeature(JSON.parse(JSON.stringify(feature)), dataset);
  assert.equal(first.ok, true);
  assert.equal(first.record.featureKey, '000123:7');
  assert.equal(first.record.name, 'Test SAC');
  assert.equal(first.record.category, 'SAC');
  assert.equal(first.record.featureHash, second.record.featureHash);
  assert.equal(first.record.geomHash, second.record.geomHash);
  assert.equal('EXTRA' in first.record.attributes, false);

  const changed = normaliseArcgisFeature({ ...feature, attributes: { ...feature.attributes, HA: 13.5 } }, dataset);
  assert.notEqual(changed.record.featureHash, first.record.featureHash);

  const rzlt = DATASET_BY_ID.get('rzlt_final_map');
  const dated = normaliseArcgisFeature({
    attributes: { OBJECTID: 1, PARCEL_ID: 'X1', LOCAL_AUTHORITY_NAME: 'Test Council', DATE_ADDED: 1656892800000, ZONE_GZT: 'R1', SITE_AREA: 1.2 },
    geometry: { rings: [[[600000, 700000], [600100, 700000], [600100, 700100], [600000, 700100], [600000, 700000]]] },
  }, rzlt);
  assert.equal(dated.ok, true);
  assert.equal(dated.record.featureKey, 'X1');
  assert.equal(dated.record.attributes.DATE_ADDED, '2022-07-04');
  assert.equal(dated.record.category, 'R1');
});

test('malformed and missing geometries are returned as rejected records with reasons', () => {
  const dataset = DATASET_BY_ID.get('npws_sac');
  const missing = normaliseArcgisFeature({ attributes: { OBJECTID: 2, SITECODE: '1' }, geometry: null }, dataset);
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'missing_geometry');
  assert.equal(missing.featureKey, '1:2');
  const bad = normaliseArcgisFeature({ attributes: { OBJECTID: 3, SITECODE: '1' }, geometry: { rings: [[[0, 0], [1, 1]]] } }, dataset);
  assert.equal(bad.ok, false);
  const good = normaliseArcgisFeature({ attributes: { OBJECTID: 5, SITECODE: '3' }, geometry: { rings: [[[600000, 700000], [600100, 700000], [600100, 700100], [600000, 700000]]] } }, dataset);
  assert.equal(good.ok, true);
  assert.equal(good.record.geometry.type, 'MultiPolygon');
});

test('GeoJSON feature normalisation uses the same key/attribute rules', () => {
  const dataset = DATASET_BY_ID.get('niah_buildings');
  const feature = {
    type: 'Feature',
    properties: { REG_NO: 12345, NAME: 'Test House', ORIGINAL_TYPE: 'house', RATING: 'Regional', IGNORED: 'x' },
    geometry: { type: 'Point', coordinates: [671000, 679000] },
  };
  const result = normaliseGeoJsonFeature(feature, dataset);
  assert.equal(result.ok, true);
  assert.equal(result.record.featureKey, '12345');
  assert.equal(result.record.name, 'Test House');
  assert.equal(result.record.category, 'house');
  assert.equal(result.record.attributes.RATING, 'Regional');
  assert.equal('IGNORED' in result.record.attributes, false);
});

test('source fingerprint changes on edit metadata, count or schema change', () => {
  const a = sourceFingerprint({ layerName: 'Layer', editingInfo: { dataLastEditDate: 1000, schemaLastEditDate: 900 }, count: 10 });
  const b = sourceFingerprint({ layerName: 'Layer', editingInfo: { dataLastEditDate: 1000, schemaLastEditDate: 900 }, count: 10 });
  const c = sourceFingerprint({ layerName: 'Layer', editingInfo: { dataLastEditDate: 1001, schemaLastEditDate: 900 }, count: 10 });
  const d = sourceFingerprint({ layerName: 'Layer', editingInfo: { dataLastEditDate: 1000, schemaLastEditDate: 900 }, count: 11 });
  assert.equal(a.fingerprint, b.fingerprint);
  assert.notEqual(a.fingerprint, c.fingerprint);
  assert.notEqual(a.fingerprint, d.fingerprint);
  assert.equal(stableStringify({ b: 1, a: 2 }), '{"a":2,"b":1}');
});

function jsonResponse(payload, status = 200, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    async text() { return JSON.stringify(payload); },
    async json() { return payload; },
  };
}

test('ArcGIS client retries 429/5xx with backoff and honours Retry-After', async () => {
  const calls = [];
  const waits = [];
  const client = new ArcGisClient({
    fetchImpl: async (url) => {
      calls.push(url);
      if (calls.length === 1) return jsonResponse({ error: { code: 429, message: 'Too many requests' } }, 200);
      if (calls.length === 2) return jsonResponse({ error: { code: 503, message: 'Service unavailable' } }, 503, { 'retry-after': '2' });
      return jsonResponse({ features: [{ attributes: { OBJECTID: 1 } }] });
    },
    sleep: async (ms) => { waits.push(ms); },
    maxAttempts: 4,
    baseDelayMs: 10,
    pageDelayMs: 0,
  });
  const page = await client.queryPage('https://example.test/FeatureServer/0', { offset: 0, count: 5 });
  assert.equal(page.features.length, 1);
  assert.equal(calls.length, 3);
  assert.equal(waits[1], 2000);
  assert.ok(calls[0].includes('orderByFields=OBJECTID+ASC') || calls[0].includes('orderByFields=OBJECTID%20ASC'));
  assert.equal(retryAfterMs('2'), 2000);
});

test('ArcGIS client fails fast on non-retryable errors and never masks them', async () => {
  let count = 0;
  const client = new ArcGisClient({
    fetchImpl: async () => { count += 1; return jsonResponse({ error: { code: 400, message: 'Invalid query' } }, 200); },
    sleep: async () => {},
    maxAttempts: 4,
  });
  await assert.rejects(() => client.queryPage('https://example.test/FeatureServer/0', { offset: 0, count: 1 }), (error) => {
    assert.ok(error instanceof ArcGisError);
    assert.equal(error.retryable, false);
    assert.match(error.message, /arcgis_error_400/);
    return true;
  });
  assert.equal(count, 1);
});

test('ArcGIS client retries known transient ArcGIS 400 messages only', async () => {
  for (const message of ['Invalid URL', 'Cannot perform query. Invalid query parameters.']) {
    let count = 0;
    const waits = [];
    const client = new ArcGisClient({
      fetchImpl: async () => {
        count += 1;
        if (count === 1) return jsonResponse({ error: { code: 400, message } }, 200);
        return jsonResponse({ features: [] });
      },
      sleep: async (ms) => { waits.push(ms); },
      maxAttempts: 4,
      baseDelayMs: 10,
      pageDelayMs: 0,
    });
    const page = await client.queryPage('https://example.test/FeatureServer/0', { offset: 0, count: 1 });
    assert.equal(page.features.length, 0);
    assert.equal(count, 2);
    assert.equal(waits.length, 1);
  }
});

test('ArcGIS client resolves the layer object id field from metadata', async () => {
  const client = new ArcGisClient({
    fetchImpl: async (url) => {
      if (url.includes('/query') && url.includes('returnCountOnly')) return jsonResponse({ count: 2 });
      if (url.includes('/FeatureServer/0?')) return jsonResponse({ name: 'Test layer', objectIdField: 'OBJECTID_1', editingInfo: { dataLastEditDate: 1700000000000 }, fields: [{ name: 'OBJECTID_1', type: 'esriFieldTypeOID' }] });
      if (url.endsWith('/FeatureServer?f=json')) return jsonResponse({ layers: [{ id: 0, name: 'Test layer', geometryType: 'esriGeometryPoint' }] });
      return jsonResponse({ features: [] });
    },
    sleep: async () => {},
  });
  const version = await client.sourceVersion({ title: 'Test', serviceUrl: 'https://example.test/FeatureServer', layerId: 0, geometryKind: 'point' });
  assert.equal(version.oidField, 'OBJECTID_1');
  assert.equal(version.count, 2);
  assert.match(version.sourceVersion, /Test layer @ 2023-11-14T/);
});

test('GeoJSON source adapter counts and pages features without network in tests', async () => {
  const payload = {
    type: 'FeatureCollection',
    features: [{ type: 'Feature', properties: { REG_NO: 1 }, geometry: { type: 'Point', coordinates: [600000, 700000] } }],
  };
  const source = createGeojsonSource({ title: 'Fixture', sourceUrl: 'https://example.test/data.geojson' }, {
    fetchImpl: async () => jsonResponse(payload),
    sleep: async () => {},
  });
  const version = await source.version();
  assert.equal(version.count, 1);
  const page = await source.page(0, 10);
  assert.equal(page.features.length, 1);
  assert.equal(page.exceededTransferLimit, false);
});

test('GeoJSON normalisation builds stable keys and records the 128-bit hash length', () => {
  const dataset = DATASET_BY_ID.get('niah_buildings');
  const result = normaliseGeoJsonFeature({
    type: 'Feature',
    properties: { REG_NO: 99, NAME: 'Fixture', ORIGINAL_TYPE: 'house' },
    geometry: { type: 'Point', coordinates: [671000, 679000] },
  }, dataset);
  assert.equal(result.ok, true);
  assert.equal(result.record.featureKey, '99');
  assert.equal(result.record.geomHash.length, 32);
  assert.equal(result.record.featureHash.length, 32);
});

test('invalid geometry validation catches out-of-range projected coordinates', () => {
  assert.equal(validateGeometryForSource({ type: 'Point', coordinates: [0.0016, -0.0133] }, { geometryKind: 'point', sourceCrs: 2157 }).ok, false);
  assert.equal(validateGeometryForSource({ type: 'Polygon', coordinates: [[[600000, 700000]]] }, { geometryKind: 'polygon', sourceCrs: 2157 }).ok, true);
});

function datasetRow(overrides = {}) {
  return {
    dataset_id: 'npws_sac', title: 'Special Areas of Conservation', publisher: 'NPWS',
    priority: 'P1', category_group: 'environment', licence: 'CC BY 4.0', licence_url: 'https://creativecommons.org/licenses/by/4.0/',
    attribution: 'NPWS (CC BY 4.0)', coverage: 'national', coverage_notes: null,
    scope_note: 'Habitats Directive sites.', caveat: 'Geographic screening only.',
    geometry_kind: 'polygon', enabled: true, status: 'active', licence_status: 'approved',
    acceptance_reason: null, snapshot_id: 'snap-1', source_version: 'SAC @ 2026-07-30',
    completed_at: new Date().toISOString(), content_hash: 'abc', feature_count: 1,
    ...overrides,
  };
}

test('planning application grid coordinates classify ITM and legacy Irish Grid inputs', () => {
  assert.deepEqual(classifyPlanningGrid(600000, 750000), { easting: 600000, northing: 750000, srid: 2157 });
  assert.deepEqual(classifyPlanningGrid(300000, 300000), { easting: 300000, northing: 300000, srid: 29903 });
  assert.equal(classifyPlanningGrid(null, 10), null);
  assert.equal(classifyPlanningGrid(900000, 100), null);
});

test('enrichPoint distinguishes confirmed intersections, partial no-match and unavailable layers', async () => {
  const rows = [
    datasetRow(),
    datasetRow({
      dataset_id: 'gzt_current_zoning', title: 'Generalised Zoning Types', priority: 'P0', coverage: 'partial',
      coverage_notes: 'Donegal absent from the current-plan layer.', snapshot_id: 'snap-2', scope_note: null,
    }),
    datasetRow({
      dataset_id: 'opw_flood_maps', title: 'OPW Flood Maps', priority: 'P0', enabled: false, status: 'blocked',
      acceptance_reason: 'Licence does not permit commercial reuse.', snapshot_id: null,
    }),
  ];
  const queries = [];
  const fakeClient = {
    async query(sql, args = []) {
      queries.push(sql);
      if (/from geo\.datasets d/.test(sql)) return { rows };
      if (/st_setsrid\(st_makepoint/.test(sql) && /st_intersects/.test(sql)) {
        if (args[0] !== 'snap-1') return { rows: [] };
        return { rows: [{ feature_key: '000014:3', name: 'Ballyallia Lake SAC', category: 'SAC', attributes: { SITECODE: '000014' }, total_matches: 1 }] };
      }
      if (/st_setsrid\(st_makepoint/.test(sql) && /st_dwithin/.test(sql)) return { rows: [] };
      throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
    },
  };
  const result = await enrichPoint(fakeClient, { latitude: 53.35, longitude: -6.26, nearbyRadiusM: 300 });
  assert.match(result.disclaimer, /not a formal planning/);
  const byId = Object.fromEntries(result.results.map((item) => [item.dataset_id, item]));
  assert.equal(byId.npws_sac.relation, 'intersects');
  assert.equal(byId.npws_sac.matches[0].name, 'Ballyallia Lake SAC');
  assert.equal(byId.npws_sac.snapshot.source_version, 'SAC @ 2026-07-30');
  assert.equal(byId.gzt_current_zoning.relation, 'no_match');
  assert.equal(byId.gzt_current_zoning.coverage_status, 'partial');
  assert.ok(byId.gzt_current_zoning.caveats.some((caveat) => /Coverage is partial/.test(caveat)));
  assert.equal(byId.opw_flood_maps.relation, 'unavailable');
  assert.match(byId.opw_flood_maps.reason, /Licence/);
  assert.equal(queries.filter((sql) => /geo\.features/.test(sql)).length, 3);
  await assert.rejects(() => enrichPoint(fakeClient, { latitude: 999, longitude: 0 }), /latitude_out_of_range/);
});

test('enrichGeometry reports site-boundary overlap area and percentage', async () => {
  const fakeClient = {
    async query(sql) {
      if (/from geo\.datasets d/.test(sql)) return { rows: [datasetRow({ scope_note: null })] };
      if (/select st_area\(t\.g\)/.test(sql)) return { rows: [{ area_m2: 10000 }] };
      if (/st_intersection/.test(sql) && /total_matches/.test(sql)) {
        return { rows: [{ feature_key: '000014:3', name: 'Ballyallia Lake SAC', category: 'SAC', attributes: {}, intersection_area_m2: 2500, total_matches: 1 }] };
      }
      throw new Error(`unexpected query: ${sql.slice(0, 80)}`);
    },
  };
  const result = await enrichGeometry(fakeClient, {
    geometry: { type: 'Polygon', coordinates: [[[-6.27, 53.34], [-6.25, 53.34], [-6.25, 53.36], [-6.27, 53.36], [-6.27, 53.34]]] },
    srid: 4326,
  });
  assert.equal(result.results[0].relation, 'intersects');
  assert.equal(result.results[0].overlap_percent, 25);
  assert.equal(result.results[0].matches[0].intersection_area_m2, 2500);
  assert.equal(result.results[0].matches[0].overlap_percent, 25);
});
