import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ZONING_SOURCE_METADATA,
  ZONING_OVERVIEW_BATCH_SIZE,
  buildPublicationMetadata,
  chunkRows,
  normaliseFeatureRow,
  publicationGeneration,
  publishFeatureBatches,
  publishLayer,
  runZoningPublish,
  summaryKey,
  withSharePercent,
  zoneGroupSql,
  zoningAuthorityCode,
  zoningGroupFor,
} from '../src/geo/zoning-publish.mjs';

test('zoning classification mirrors OpenList group precedence for GZT and RZLT', () => {
  assert.equal(zoningGroupFor('rzlt', null, null), 'residential');
  assert.equal(zoningGroupFor('gzt', 'R3', 'Existing Residential/Mixed Residential and Other Uses'), 'residential');
  assert.equal(zoningGroupFor('gzt', 'C1', 'Town Centre'), 'mixed_use');
  assert.equal(zoningGroupFor('gzt', 'C2', 'Commercial'), 'commercial');
  assert.equal(zoningGroupFor('gzt', 'I1', 'Industrial and Employment'), 'industrial_employment');
  assert.equal(zoningGroupFor('gzt', 'G3', 'Green Infrastructure'), 'open_space');
  assert.equal(zoningGroupFor('gzt', 'A1', 'Agricultural'), 'agricultural');
  assert.equal(zoningGroupFor('gzt', 'CE', 'Community and Education'), 'community');
  assert.equal(zoningGroupFor('gzt', 'TI', 'Transport Infrastructure'), 'infrastructure');
  assert.equal(zoningGroupFor('gzt', 'X', 'Unclear'), 'other');
  const sql = zoneGroupSql('gzt');
  assert.match(sql, /residential/);
  assert.match(sql, /mixed_use/);
  assert.match(sql, /industrial_employment/);
  assert.equal(zoneGroupSql('rzlt'), `'residential'::text`);
});

test('zoning feature normalisation keeps GZT and RZLT provenance and rejects invalid geometry', () => {
  const gzt = normaliseFeatureRow('gzt', {
    feature_key: 'hash:abc',
    attributes: {
      OBJECTID: 42,
      LA_NAME: 'Cork County Council',
      ZONE_GZT: 'R3',
      ZONE_ORIG: 'Existing Residential/Mixed Residential and Other Uses',
      PLAN_NAME: 'Cork County Development Plan 2022',
      PLAN_LEVEL: 'DP',
      PLAN_FROM: '2022-06-06',
      PLAN_TO: '2028-06-05',
    },
    source_version: 'GZT 2026-09-01',
    geometry: JSON.stringify({ type: 'Polygon', coordinates: [[[-8.5, 51.8], [-8.4, 51.8], [-8.4, 51.9], [-8.5, 51.8]]] }),
  });
  assert.ok(gzt);
  assert.equal(gzt.layer, 'gzt');
  assert.equal(gzt.local_authority_code, 'CORKCOCO');
  assert.equal(gzt.zone_group, 'residential');
  assert.equal(gzt.plan_name, 'Cork County Development Plan 2022');
  assert.equal(gzt.plan_to, '2028-06-05');
  assert.equal(gzt.feature_key, 'gzt:hash:abc');
  assert.equal(gzt.source_version, 'GZT 2026-09-01');

  const rzlt = normaliseFeatureRow('rzlt', {
    feature_key: 'hash:xyz',
    attributes: {
      PARCEL_ID: 'C-001',
      LOCAL_AUTHORITY_NAME: 'Cork County Council',
      ZONE_GZT: 'R1',
      SITE_AREA: 1234.5,
      LIVE_SITE: true,
    },
    geometry: { type: 'MultiPolygon', coordinates: [[[[-8.5, 51.8], [-8.4, 51.8], [-8.4, 51.9], [-8.5, 51.8]]]] },
  });
  assert.ok(rzlt);
  assert.equal(rzlt.layer, 'rzlt');
  assert.equal(rzlt.zone_group, 'residential');
  assert.equal(rzlt.parcel_id, 'C-001');
  assert.equal(rzlt.site_area_m2, 1234.5);
  assert.equal(rzlt.live_site, true);
  assert.equal(rzlt.plan_name, null);
  assert.equal(rzlt.feature_key, 'rzlt:hash:xyz');

  assert.equal(normaliseFeatureRow('gzt', { feature_key: 'x', geometry: { type: 'Point', coordinates: [0, 0] } }), null);
  assert.equal(normaliseFeatureRow('other', { feature_key: 'x', geometry: { type: 'Polygon', coordinates: [] } }), null);
});

test('zoning generation is deterministic from snapshot identity and publication metadata is explicit', () => {
  const snapshot = {
    snapshot_id: '00000000-0000-0000-0000-000000000001',
    source_version: 'GZT 2026-09-01',
    source_fingerprint: 'fp-123',
    content_hash: 'hash-123',
    accepted_count: 86686,
  };
  const first = publicationGeneration('gzt', snapshot);
  const second = publicationGeneration('gzt', { ...snapshot, snapshot_id: '00000000-0000-0000-0000-000000000002' });
  assert.equal(first, second);
  assert.notEqual(first, publicationGeneration('rzlt', snapshot));
  assert.match(first, /^zoning-display-v1-gzt-[0-9a-f]{20}$/);
  const meta = buildPublicationMetadata('rzlt', snapshot);
  assert.equal(meta.licence, 'CC BY 4.0');
  assert.equal(meta.source_version, 'GZT 2026-09-01');
  assert.match(meta.attribution, /Residential Zoned Land Tax/);
  assert.match(ZONING_SOURCE_METADATA.gzt.coverage_notes, /Donegal/);
  assert.match(ZONING_SOURCE_METADATA.rzlt.coverage_notes, /all 31 local-authority areas/);
});

test('zoning authority resolver covers full council names and short GZT names across all 31 authorities', () => {
  const fullNames = {
    'Carlow County Council': 'CARLOW',
    'Cavan County Council': 'CAVAN',
    'Clare County Council': 'CLARE',
    'Cork City Council': 'CORKCITY',
    'Cork County Council': 'CORKCOCO',
    'Donegal County Council': 'DONEGAL',
    'Dublin City Council': 'DUBLINCITY',
    'Dún Laoghaire-Rathdown County Council': 'DLR',
    'Fingal County Council': 'FINGAL',
    'Galway City Council': 'GALWAYCITY',
    'Galway County Council': 'GALWAYCOCO',
    'Kerry County Council': 'KERRY',
    'Kildare County Council': 'KILDARE',
    'Kilkenny County Council': 'KILKENNY',
    'Laois County Council': 'LAOIS',
    'Leitrim County Council': 'LEITRIM',
    'Limerick City & County Council': 'LIMERICK',
    'Longford County Council': 'LONGFORD',
    'Louth County Council': 'LOUTH',
    'Mayo County Council': 'MAYO',
    'Meath County Council': 'MEATH',
    'Monaghan County Council': 'MONAGHAN',
    'Offaly County Council': 'OFFALY',
    'Roscommon County Council': 'ROSCOMMON',
    'Sligo County Council': 'SLIGO',
    'South Dublin County Council': 'SOUTHDUBLIN',
    'Tipperary County Council': 'TIPPERARY',
    'Waterford City & County Council': 'WATERFORD',
    'Westmeath County Council': 'WESTMEATH',
    'Wexford County Council': 'WEXFORD',
    'Wicklow County Council': 'WICKLOW',
  };
  const shortNames = {
    Carlow: 'CARLOW', Cavan: 'CAVAN', Clare: 'CLARE', 'Cork City': 'CORKCITY',
    'Cork County': 'CORKCOCO', 'Dublin City': 'DUBLINCITY',
    'Dún Laoghaire–Rathdown': 'DLR', Fingal: 'FINGAL', 'Galway City': 'GALWAYCITY',
    'Galway County': 'GALWAYCOCO', Kerry: 'KERRY', Kildare: 'KILDARE',
    Kilkenny: 'KILKENNY', Laois: 'LAOIS', Leitrim: 'LEITRIM', Limerick: 'LIMERICK',
    Longford: 'LONGFORD', Louth: 'LOUTH', Mayo: 'MAYO', Meath: 'MEATH',
    Monaghan: 'MONAGHAN', Offaly: 'OFFALY', Roscommon: 'ROSCOMMON', Sligo: 'SLIGO',
    'South Dublin': 'SOUTHDUBLIN', Tipperary: 'TIPPERARY', Waterford: 'WATERFORD',
    Westmeath: 'WESTMEATH', Wexford: 'WEXFORD', Wicklow: 'WICKLOW',
  };
  for (const [name, expected] of [...Object.entries(fullNames), ...Object.entries(shortNames), ['not a council', null]]) {
    assert.equal(zoningAuthorityCode(name), expected, name);
  }
});

test('zoning summaries compute stable keys and layer-local share percentages', () => {
  assert.equal(summaryKey({
    areaKind: 'locality',
    authorityCode: 'CORKCOCO',
    localitySlug: 'kinsale',
    layer: 'gzt',
    zoneGroup: 'residential',
    planName: 'Cork County Development Plan 2022',
  }), 'locality:CORKCOCO:kinsale:gzt:residential:Cork County Development Plan 2022');
  const rows = withSharePercent([
    { area_kind: 'authority', authority_code: 'CORKCOCO', locality_slug: null, layer: 'gzt', zone_group: 'residential', plan_name: null, feature_count: 10, area_m2: 75 },
    { area_kind: 'authority', authority_code: 'CORKCOCO', locality_slug: null, layer: 'gzt', zone_group: 'commercial', plan_name: null, feature_count: 3, area_m2: 25 },
    { area_kind: 'authority', authority_code: 'CORKCOCO', locality_slug: null, layer: 'rzlt', zone_group: 'residential', plan_name: null, feature_count: 2, area_m2: 50 },
  ]);
  assert.equal(rows[0].share_percent, 75);
  assert.equal(rows[1].share_percent, 25);
  assert.equal(rows[2].share_percent, 100);
  assert.match(rows[0].summary_key, /^authority:CORKCOCO:all:gzt:residential:all$/);
});

test('zoning feature geometry query validates rounded output and rejects zero-area snapped polygons', async () => {
  const queries = [];
  const client = {
    query: async (sql, params) => {
      queries.push({ sql, params });
      return { rows: [] };
    },
  };
  const result = await publishFeatureBatches({
    client,
    layer: 'gzt',
    snapshot: { snapshot_id: 'snapshot-1', source_version: 'GZT 2026-09-01' },
    generation: 'zoning-display-v1-gzt-test',
    publish: false,
  });
  assert.equal(result.processed, 0);
  assert.equal(queries.length, 1);
  const { sql, params } = queries[0];
  assert.match(sql, /st_snaptogrid\(simple_wgs84, 0\.000001\)/);
  assert.match(sql, /st_geomfromgeojson\(st_asgeojson\(snapped_raw, 9\)\)/);
  assert.match(sql, /st_geomfromgeojson\(st_asgeojson\(plain_raw, 9\)\)/);
  assert.match(sql, /st_geomfromgeojson\(st_asgeojson\(raw_wgs84, 9\)\)/);
  assert.match(sql, /st_area\(snapped_geom\) > 0/);
  assert.match(sql, /st_area\(plain_geom\) > 0/);
  assert.deepEqual(params.slice(0, 4), ['snapshot-1', '', 8, 200]);
});

test('zoning overview rows are published in bounded batches to stay within RPC statement budgets', async () => {
  assert.equal(ZONING_OVERVIEW_BATCH_SIZE, 10);
  assert.deepEqual(chunkRows([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  const authorities = [
    'Carlow County Council', 'Cavan County Council', 'Clare County Council',
    'Cork City Council', 'Cork County Council', 'Donegal County Council',
    'Dublin City Council', 'Fingal County Council', 'Galway City Council',
    'Galway County Council', 'Kerry County Council', 'Kildare County Council',
    'Kilkenny County Council',
  ];
  const overviewRows = authorities.flatMap((authority_name) => ['residential', 'commercial'].map((zone_group) => ({
    authority_name,
    zone_group,
    feature_count: 10,
    area_m2: 12345.5,
    geometry: JSON.stringify({ type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] }),
  })));
  const client = {
    query: async (sql) => {
      if (sql.includes('from geo.datasets d')) {
        return { rows: [{
          dataset_id: 'gzt_current_zoning',
          title: 'Generalised Zoning Types',
          publisher: 'DHLGH',
          licence: 'CC BY 4.0',
          licence_url: 'https://creativecommons.org/licenses/by/4.0/',
          attribution: 'DHLGH / MyPlan.ie',
          coverage_notes: '30 of 31 authorities',
          snapshot_id: 'snapshot-1',
          source_version: 'GZT 2026-09-01',
          source_fingerprint: 'fp-1',
          content_hash: 'hash-1',
          accepted_count: 100,
          rejected_count: 0,
          completed_at: '2026-09-01T00:00:00Z',
          status: 'completed',
        }] };
      }
      if (sql.includes('and f.feature_key > $2')) return { rows: [] };
      if (sql.includes('st_simplifypreservetopology(st_union(geom), $2)')) return { rows: overviewRows };
      if (sql.includes('sum(area_m2)::double precision as area_m2')) return { rows: [] };
      throw new Error(`unexpected query ${sql.slice(0, 80)}`);
    },
  };
  const overviewBatches = [];
  const rpcCalls = [];
  const supabase = {
    rpc: async (name, params) => {
      rpcCalls.push(name);
      if (name === 'openlist_planning_zoning_publication') return { data: [], error: null };
      if (name === 'openlist_planning_zoning_locality_targets') return { data: [], error: null };
      if (name === 'openlist_planning_zoning_publish_overview') {
        overviewBatches.push(params.p_rows.length);
        return { data: [{ upserted: params.p_rows.length, rejected: 0 }], error: null };
      }
      if (name === 'openlist_planning_zoning_finalize') return { data: [{ generation: params.p_generation }], error: null };
      throw new Error(`unexpected rpc ${name}`);
    },
  };
  const logs = [];
  const result = await publishLayer({
    client,
    supabase,
    layer: 'gzt',
    publish: true,
    localityTargets: [],
    log: (line) => logs.push(line),
  });
  assert.equal(result.published, true);
  assert.equal(result.overviewRows, 26);
  assert.deepEqual(overviewBatches, [10, 10, 6]);
  assert.ok(logs.some((line) => line.includes('overview batch 1/3 rows=10')));
  assert.ok(rpcCalls.includes('openlist_planning_zoning_finalize'));
});

test('zoning publish runner fails closed before connecting when preview/publish or ephemeral guard is invalid', async () => {
  await assert.rejects(
    () => runZoningPublish({ layers: ['gzt'], publish: true, preview: true, geometryDatabaseUrl: 'postgresql://example', env: { GEO_EPHEMERAL_WORKSPACE: '1' } }),
    /zoning_explicit_preview_or_publish_required/,
  );
  await assert.rejects(
    () => runZoningPublish({ layers: ['gzt'], publish: false, preview: true, geometryDatabaseUrl: 'postgresql://example', env: {} }),
    /ephemeral_postgis_workspace_required/,
  );
});
