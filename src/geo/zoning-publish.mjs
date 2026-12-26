// Precomputed, zoom-aware national zoning publication.
//
// Reads the staged GZT and RZLT source layers from a throwaway ephemeral
// PostGIS workspace (never the shared worker Neon database), produces compact
// simplified display geometry plus authority/locality area summaries, and
// publishes them to the OpenList server-only zoning tables through
// service-role-only snapshot RPCs. Preview is the default and performs no
// production writes.

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { assertEphemeralWorkspace } from './ephemeral-guard.mjs';
import { planningBoundaryAuthorityCode } from '../planning-site-boundary.mjs';

export const ZONING_PUBLICATION_VERSION = 'zoning-display-v1';
export const ZONING_DATASET_IDS = Object.freeze({
  gzt: 'gzt_current_zoning',
  rzlt: 'rzlt_final_map',
});
export const ZONING_LAYERS = Object.freeze(['gzt', 'rzlt']);
export const ZONING_LOCALITY_RADIUS_M = 2500;
export const ZONING_SIMPLIFY_TOLERANCE_M = Object.freeze({ gzt: 8, rzlt: 2, overview: 150 });
export const ZONING_DEFAULT_BATCH_SIZE = 200;
export const ZONING_OVERVIEW_BATCH_SIZE = 10;

export function chunkRows(rows, size = ZONING_OVERVIEW_BATCH_SIZE) {
  const limit = Math.max(1, Math.floor(Number(size) || ZONING_OVERVIEW_BATCH_SIZE));
  const batches = [];
  for (let index = 0; index < rows.length; index += limit) {
    batches.push(rows.slice(index, index + limit));
  }
  return batches;
}

export const ZONING_GROUP_LABELS = Object.freeze({
  residential: 'Residential',
  commercial: 'Commercial',
  industrial_employment: 'Industrial & employment',
  mixed_use: 'Mixed use',
  agricultural: 'Agricultural & rural',
  open_space: 'Open space & green infrastructure',
  community: 'Community & education',
  infrastructure: 'Infrastructure & utilities',
  other: 'Other / unclassified',
});

export const ZONING_SOURCE_METADATA = Object.freeze({
  gzt: {
    source_url: 'https://data.gov.ie/dataset/generalised-zoning-types',
    publisher: 'Department of Housing, Local Government and Heritage / MyPlan.ie',
    licence: 'CC BY 4.0',
    licence_url: 'https://creativecommons.org/licenses/by/4.0/',
    attribution: 'Source: Generalised Zoning Types, Department of Housing, Local Government and Heritage / MyPlan.ie (CC BY 4.0).',
    coverage_notes: 'Harmonised generalised zoning across 30 local-authority areas; Donegal is not present in the published current-plan layer. This layer complements and does not replace statutory development plan zoning maps.',
    scope_note: 'Generalised zoning is a harmonised, non-statutory classification derived from current statutory development and local area plans. Always check the actual council development plan zoning map and written objectives for a site.',
  },
  rzlt: {
    source_url: 'https://data.gov.ie/dataset/residential-zoned-land-tax-final-map-for-20261',
    publisher: 'Department of Housing, Local Government and Heritage',
    licence: 'CC BY 4.0',
    licence_url: 'https://creativecommons.org/licenses/by/4.0/',
    attribution: 'Source: Residential Zoned Land Tax Final Map, Department of Housing, Local Government and Heritage (CC BY 4.0).',
    coverage_notes: 'The published 2026 Final Map includes mapped parcels across all 31 local-authority areas. Absence from the map is not a statement that land is outside scope or not liable.',
    scope_note: 'RZLT status is determined by the statutory final map for the relevant year and administered by Revenue. This layer is mapped-data reference only, not tax, legal or valuation advice.',
  },
});

export function zoningGroupFor(layer, zoneCode, zoneOriginal) {
  if (layer === 'rzlt') return 'residential';
  const text = `${zoneOriginal ?? ''} ${zoneCode ?? ''}`.toLowerCase();
  if (/residential|housing|dwelling|apartment/.test(text)) return 'residential';
  if (/mixed|town centre|town center/.test(text)) return 'mixed_use';
  if (/commercial|office|retail|shop|business/.test(text)) return 'commercial';
  if (/industrial|employment|enterprise|logistics|warehouse/.test(text)) return 'industrial_employment';
  if (/green|open space|amenity|recreation|biodiversity|park/.test(text)) return 'open_space';
  if (/agricultur|rural|farm|countryside/.test(text)) return 'agricultural';
  if (/community|education|school|health|institution|civic/.test(text)) return 'community';
  if (/transport|utilit|infrastructure|energy|waste|water/.test(text)) return 'infrastructure';
  const code = String(zoneCode ?? '').trim().toUpperCase();
  if (/^R/.test(code)) return 'residential';
  if (/^G|^OS|^O/.test(code)) return 'open_space';
  if (/^M|^TC|^T/.test(code)) return 'mixed_use';
  if (/^C/.test(code)) return 'commercial';
  if (/^I|^E|^B/.test(code)) return 'industrial_employment';
  if (/^A|^RU/.test(code)) return 'agricultural';
  if (/^CT|^CE|^S/.test(code)) return 'community';
  return 'other';
}

export function zoneGroupSql(layer, alias = 'f') {
  if (layer === 'rzlt') return `'residential'::text`;
  const text = `lower(coalesce(${alias}.attributes->>'ZONE_ORIG','') || ' ' || coalesce(${alias}.attributes->>'ZONE_GZT',''))`;
  const code = `upper(coalesce(${alias}.attributes->>'ZONE_GZT',''))`;
  return `case
    when ${text} ~ 'residential|housing|dwelling|apartment' then 'residential'
    when ${text} ~ 'mixed|town centre|town center' then 'mixed_use'
    when ${text} ~ 'commercial|office|retail|shop|business' then 'commercial'
    when ${text} ~ 'industrial|employment|enterprise|logistics|warehouse' then 'industrial_employment'
    when ${text} ~ 'green|open space|amenity|recreation|biodiversity|park' then 'open_space'
    when ${text} ~ 'agricultur|rural|farm|countryside' then 'agricultural'
    when ${text} ~ 'community|education|school|health|institution|civic' then 'community'
    when ${text} ~ 'transport|utilit|infrastructure|energy|waste|water' then 'infrastructure'
    when ${code} ~ '^R' then 'residential'
    when ${code} ~ '^G|^OS|^O' then 'open_space'
    when ${code} ~ '^M|^TC|^T' then 'mixed_use'
    when ${code} ~ '^C' then 'commercial'
    when ${code} ~ '^I|^E|^B' then 'industrial_employment'
    when ${code} ~ '^A|^RU' then 'agricultural'
    when ${code} ~ '^CT|^CE|^S' then 'community'
    else 'other'
  end`;
}

export function parseJsonValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return null; }
  }
  return value;
}

const ZONING_AUTHORITY_SHORT_CODES = new Map([
  ['cork city', 'CORKCITY'],
  ['cork county', 'CORKCOCO'],
  ['dublin city', 'DUBLINCITY'],
  ['south dublin', 'SOUTHDUBLIN'],
  ['galway city', 'GALWAYCITY'],
  ['galway county', 'GALWAYCOCO'],
  ['dun laoghaire-rathdown', 'DLR'],
  ['dun laoghaire rathdown', 'DLR'],
  ['dlr', 'DLR'],
]);

function normaliseZoningAuthorityKey(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/&/g, ' and ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** Resolves both full council names (RZLT) and short authority names (GZT). */
export function zoningAuthorityCode(value) {
  const key = normaliseZoningAuthorityKey(value);
  if (!key) return null;
  return ZONING_AUTHORITY_SHORT_CODES.get(key) ?? planningBoundaryAuthorityCode(key) ?? null;
}

export function normaliseFeatureRow(layer, row) {
  if (!ZONING_LAYERS.includes(layer) || !row || !row.feature_key) return null;
  const attributes = parseJsonValue(row.attributes) ?? {};
  const geometry = parseJsonValue(row.geometry);
  if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type) || !Array.isArray(geometry.coordinates) || !geometry.coordinates.length) {
    return null;
  }
  const zoneCode = String(attributes.ZONE_GZT ?? attributes.ZONE_CODE ?? '').trim() || null;
  const zoneOriginal = layer === 'rzlt'
    ? 'Residential zoned land (RZLT final map)'
    : String(attributes.ZONE_ORIG ?? '').trim() || null;
  const authorityName = String(attributes.LOCAL_AUTHORITY_NAME ?? attributes.LA_NAME ?? '').trim() || null;
  const authorityCode = zoningAuthorityCode(authorityName) ?? zoningAuthorityCode(attributes.LA_CODE ?? '') ?? null;
  const zoneGroup = zoningGroupFor(layer, zoneCode, zoneOriginal);
  const featureKey = layer === 'rzlt'
    ? `rzlt:${row.feature_key}`
    : `gzt:${row.feature_key}`;
  return {
    feature_key: featureKey,
    layer,
    source_object_id: String(attributes.OBJECTID ?? attributes.FID ?? row.feature_key).slice(0, 120),
    zone_code: zoneCode,
    zone_group: zoneGroup,
    zone_label: null,
    zone_original: zoneOriginal,
    plan_name: layer === 'gzt' ? String(attributes.PLAN_NAME ?? '').trim() || null : null,
    plan_level: layer === 'gzt' ? String(attributes.PLAN_LEVEL ?? '').trim() || null : null,
    plan_from: layer === 'gzt' && /^\d{4}-\d{2}-\d{2}/.test(String(attributes.PLAN_FROM ?? '')) ? String(attributes.PLAN_FROM).slice(0, 10) : null,
    plan_to: layer === 'gzt' && /^\d{4}-\d{2}-\d{2}/.test(String(attributes.PLAN_TO ?? '')) ? String(attributes.PLAN_TO).slice(0, 10) : null,
    local_authority_code: authorityCode,
    local_authority_name: authorityName,
    parcel_id: layer === 'rzlt' ? String(attributes.PARCEL_ID ?? '').trim() || null : null,
    site_area_m2: layer === 'rzlt' ? finiteNumber(attributes.SITE_AREA) : null,
    live_site: layer === 'rzlt' && typeof attributes.LIVE_SITE === 'boolean' ? attributes.LIVE_SITE : null,
    source_url: ZONING_SOURCE_METADATA[layer].source_url,
    attribution: ZONING_SOURCE_METADATA[layer].attribution,
    licence: ZONING_SOURCE_METADATA[layer].licence,
    source_version: row.source_version ? String(row.source_version).slice(0, 200) : null,
    geometry,
  };
}

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function publicationGeneration(layer, snapshot) {
  const identity = snapshot?.source_fingerprint || snapshot?.content_hash || snapshot?.snapshot_id || snapshot?.source_version || `${layer}:${snapshot?.accepted_count ?? 0}`;
  return `${ZONING_PUBLICATION_VERSION}-${layer}-${createHash('sha256').update(`${layer}|${identity}|${snapshot?.accepted_count ?? 0}`).digest('hex').slice(0, 20)}`;
}

export function buildPublicationMetadata(layer, snapshot) {
  return {
    ...ZONING_SOURCE_METADATA[layer],
    source_version: snapshot?.source_version || null,
  };
}

export function summaryKey({ areaKind, authorityCode, localitySlug = null, layer, zoneGroup, planName = null }) {
  return [areaKind, authorityCode, localitySlug || 'all', layer, zoneGroup, planName || 'all'].join(':');
}

export function withSharePercent(rows) {
  const totals = new Map();
  for (const row of rows) {
    const key = `${row.area_kind}:${row.authority_code}:${row.locality_slug ?? ''}:${row.layer}`;
    totals.set(key, (totals.get(key) ?? 0) + (Number(row.area_m2) || 0));
  }
  return rows.map((row) => {
    const key = `${row.area_kind}:${row.authority_code}:${row.locality_slug ?? ''}:${row.layer}`;
    const total = totals.get(key) ?? 0;
    const area = Number(row.area_m2) || 0;
    return {
      ...row,
      summary_key: summaryKey({
        areaKind: row.area_kind,
        authorityCode: row.authority_code,
        localitySlug: row.locality_slug ?? null,
        layer: row.layer,
        zoneGroup: row.zone_group,
        planName: row.plan_name ?? null,
      }),
      area_m2: area,
      share_percent: total > 0 ? Math.round((area / total) * 10000) / 100 : null,
    };
  });
}

function assertPublishEnvironment(options) {
  if (!options.publish) return;
  if (!options.supabase) throw new Error('publish_requires_supabase_service_client');
  if (options.allowAnyBranch === true) return;
}

async function supabaseClientFromEnv({ publish }) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  const key = publish
    ? process.env.SUPABASE_SERVICE_ROLE_KEY?.trim()
    : (process.env.SUPABASE_PREVIEW_READ_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  if (!url || !key) return null;
  const { createClient } = await import('@supabase/supabase-js');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

export async function loadLocalityTargets(supabase, limit = 250) {
  if (!supabase) return [];
  const { data, error } = await supabase.rpc('openlist_planning_zoning_locality_targets', { p_limit: limit });
  if (error) throw new Error(`zoning_locality_targets_unavailable:${error.code || 'unknown'}`);
  return (data || []).map((row) => ({
    authority_code: String(row.authority_code || '').toUpperCase(),
    locality_slug: String(row.locality_slug || ''),
    locality_label: String(row.locality_label || ''),
    latitude: Number(row.latitude),
    longitude: Number(row.longitude),
    application_count: Number(row.application_count || 0),
  })).filter((row) => row.authority_code && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(row.locality_slug) && Number.isFinite(row.latitude) && Number.isFinite(row.longitude));
}

export async function loadZoningSnapshot(client, layer) {
  const datasetId = ZONING_DATASET_IDS[layer];
  const { rows } = await client.query(`
    select d.dataset_id, d.title, d.publisher, d.licence, d.licence_url, d.attribution, d.coverage_notes,
           s.snapshot_id, s.source_version, s.source_fingerprint, s.content_hash,
           s.accepted_count, s.rejected_count, s.completed_at, s.status
    from geo.datasets d
    join geo.snapshots s on s.snapshot_id = d.current_snapshot_id
    where d.dataset_id = $1
    limit 1
  `, [datasetId]);
  if (!rows.length) return null;
  return rows[0];
}

export async function publishFeatureBatches({
  client,
  supabase,
  layer,
  snapshot,
  generation,
  batchSize = ZONING_DEFAULT_BATCH_SIZE,
  publish = false,
  maxRows = null,
  log = () => {},
}) {
  const tolerance = ZONING_SIMPLIFY_TOLERANCE_M[layer] ?? 5;
  let lastKey = '';
  let processed = 0;
  let upserted = 0;
  let rejected = 0;
  let batches = 0;
  let bytes = 0;
  while (true) {
    const limit = Math.max(1, Math.min(Number(batchSize) || ZONING_DEFAULT_BATCH_SIZE, 250));
    const remaining = maxRows === null ? limit : Math.min(limit, maxRows - processed);
    if (remaining <= 0) break;
    const { rows } = await client.query(`
      with base as (
        select f.feature_key, f.attributes, f.feature_hash,
               st_transform(f.geom, 4326) as raw_wgs84,
               st_transform(st_simplifypreservetopology(f.geom, $3), 4326) as simple_wgs84
        from geo.features f
        where f.snapshot_id = $1
          and f.feature_key > $2
        order by f.feature_key
        limit $4
      ),
      prepared as (
        select base.*,
               st_multi(st_collectionextract(st_makevalid(st_snaptogrid(simple_wgs84, 0.000001)), 3)) as snapped_raw,
               st_multi(st_collectionextract(st_makevalid(simple_wgs84), 3)) as plain_raw
        from base
      ),
      repaired as (
        select base.*,
               st_multi(st_collectionextract(st_makevalid(st_geomfromgeojson(st_asgeojson(snapped_raw, 9))), 3)) as snapped_geom,
               st_multi(st_collectionextract(st_makevalid(st_geomfromgeojson(st_asgeojson(plain_raw, 9))), 3)) as plain_geom,
               st_multi(st_collectionextract(st_makevalid(st_geomfromgeojson(st_asgeojson(raw_wgs84, 9))), 3)) as raw_geom
        from prepared base
      )
      select feature_key, attributes, feature_hash,
             st_asgeojson(
               case
                 when not coalesce(st_isempty(snapped_geom), true)
                   and st_isvalid(snapped_geom)
                   and st_area(snapped_geom) > 0 then snapped_geom
                 when not coalesce(st_isempty(plain_geom), true)
                   and st_isvalid(plain_geom)
                   and st_area(plain_geom) > 0 then plain_geom
                 else raw_geom
               end,
               9
             )::jsonb as geometry
      from repaired
      order by feature_key
    `, [snapshot.snapshot_id, lastKey, tolerance, remaining]);
    if (!rows.length) break;
    const normalised = [];
    for (const row of rows) {
      const feature = normaliseFeatureRow(layer, { ...row, source_version: snapshot.source_version });
      if (!feature) { rejected += 1; continue; }
      normalised.push(feature);
    }
    const payload = JSON.stringify(normalised);
    bytes += Buffer.byteLength(payload);
    let batchRejected = 0;
    if (publish && normalised.length) {
      const { data, error } = await supabase.rpc('openlist_planning_zoning_publish_features', {
        p_layer: layer,
        p_generation: generation,
        p_rows: normalised,
      });
      if (error) throw new Error(`zoning_publish_features_failed:${error.code || 'unknown'}:${String(error.message || '').slice(0, 160)}`);
      const result = Array.isArray(data) ? data[0] : data;
      batchRejected = Number(result?.rejected || 0);
      upserted += Number(result?.upserted || 0);
      rejected += batchRejected;
    } else {
      upserted += normalised.length;
    }
    processed += rows.length;
    lastKey = String(rows[rows.length - 1].feature_key);
    batches += 1;
    log(`zoning ${layer}: feature batch ${batches} rows=${rows.length} prepared=${normalised.length} rejected=${batchRejected}`);
    if (batchRejected > 0) {
      const rejectedKeys = [];
      if (publish && supabase) {
        for (const row of normalised) {
          const { data: singleData, error: singleError } = await supabase.rpc('openlist_planning_zoning_publish_features', {
            p_layer: layer,
            p_generation: generation,
            p_rows: [row],
          });
          const single = Array.isArray(singleData) ? singleData[0] : singleData;
          if (singleError || Number(single?.rejected || 0) > 0) rejectedKeys.push(row.feature_key);
        }
      }
      log(`zoning ${layer}: rejected feature keys ${rejectedKeys.slice(0, 10).join(',')}`);
      throw new Error(`zoning_${layer}_feature_batch_rejected:${batches}:${batchRejected}`);
    }
    if (rows.length < remaining) break;
    if (maxRows !== null && processed >= maxRows) break;
  }
  if (rejected > 0) throw new Error(`zoning_${layer}_feature_rows_rejected:${rejected}`);
  return { processed, upserted, rejected, batches, bytes };
}

export async function buildOverviewRows(client, layer, snapshot) {
  const groupSql = zoneGroupSql(layer);
  const { rows } = await client.query(`
    with grouped as (
      select
        coalesce(nullif(coalesce(f.attributes->>'LA_NAME', f.attributes->>'LOCAL_AUTHORITY_NAME', ''), ''), 'UNKNOWN') as authority_name,
        ${groupSql} as zone_group,
        f.geom
      from geo.features f
      where f.snapshot_id = $1
    ),
    merged as (
      select
        authority_name,
        zone_group,
        count(*)::integer as feature_count,
        st_multi(st_collectionextract(
          st_makevalid(st_transform(st_simplifypreservetopology(st_union(geom), $2), 4326)),
          3
        )) as raw_geom
      from grouped
      group by authority_name, zone_group
    ),
    repaired as (
      select
        authority_name,
        zone_group,
        feature_count,
        st_multi(st_collectionextract(
          st_makevalid(st_geomfromgeojson(st_asgeojson(raw_geom, 6))),
          3
        )) as geom
      from merged
    )
    select
      authority_name,
      zone_group,
      feature_count,
      st_asgeojson(geom, 6)::jsonb as geometry,
      st_area(geom::geography)::double precision as area_m2
    from repaired
  `, [snapshot.snapshot_id, ZONING_SIMPLIFY_TOLERANCE_M.overview]);
  const merged = new Map();
  for (const row of rows) {
    const authorityCode = zoningAuthorityCode(row.authority_name) || String(row.authority_name || 'UNKNOWN').toUpperCase();
    const key = `${authorityCode}:${row.zone_group}`;
    if (merged.has(key)) continue;
    const geometry = parseJsonValue(row.geometry);
    if (!geometry || !["Polygon", "MultiPolygon"].includes(geometry.type) || !Array.isArray(geometry.coordinates) || !geometry.coordinates.length) continue;
    const area = Number(row.area_m2);
    merged.set(key, {
      feature_key: `${layer}:overview:${authorityCode}:${row.zone_group}`,
      layer,
      local_authority_code: authorityCode,
      local_authority_name: row.authority_name === 'UNKNOWN' ? null : row.authority_name,
      zone_group: row.zone_group,
      feature_count: Number(row.feature_count) || 0,
      area_m2: Number.isFinite(area) && area > 0 ? area : null,
      geometry,
    });
  }
  return [...merged.values()];
}

export async function buildAuthoritySummaryRows(client, layer, snapshot) {
  const groupSql = zoneGroupSql(layer);
  const authorityNameExpr = `coalesce(f.attributes->>'LA_NAME', f.attributes->>'LOCAL_AUTHORITY_NAME')`;
  const planExpr = layer === 'gzt' ? `nullif(f.attributes->>'PLAN_NAME','')` : `null::text`;
  const { rows } = await client.query(`
    with grouped as (
      select
        ${authorityNameExpr} as authority_name,
        ${groupSql} as zone_group,
        ${planExpr} as plan_name,
        st_area(st_transform(f.geom, 4326)::geography)::double precision as area_m2
      from geo.features f
      where f.snapshot_id = $1
    )
    select
      authority_name,
      zone_group,
      plan_name,
      count(*)::integer as feature_count,
      sum(area_m2)::double precision as area_m2
    from grouped
    where authority_name is not null and area_m2 > 0
    group by authority_name, zone_group, plan_name
  `, [snapshot.snapshot_id]);
  const rowsOut = [];
  for (const row of rows) {
    const authorityCode = zoningAuthorityCode(row.authority_name);
    if (!authorityCode) continue;
    rowsOut.push({
      area_kind: 'authority',
      layer,
      authority_code: authorityCode,
      locality_slug: null,
      locality_label: null,
      zone_group: row.zone_group,
      zone_label: null,
      feature_count: Number(row.feature_count) || 0,
      area_m2: Number(row.area_m2) || 0,
      plan_name: row.plan_name || null,
      source_version: snapshot.source_version || null,
    });
  }
  return withSharePercent(rowsOut);
}

export async function buildLocalitySummaryRows(client, layer, snapshot, targets, { radiusM = ZONING_LOCALITY_RADIUS_M, timeoutMs = 180_000 } = {}) {
  if (!targets.length) return [];
  const groupSql = zoneGroupSql(layer, 'f');
  const planExpr = layer === 'gzt' ? `nullif(f.attributes->>'PLAN_NAME','')` : `null::text`;
  await client.query('begin');
  try {
    await client.query(`set local statement_timeout = '${Math.max(1000, Math.min(Number(timeoutMs) || 180000, 300000))}ms'`);
    await client.query(`
      create temp table if not exists zoning_targets (
        authority_code text not null,
        locality_slug text not null,
        locality_label text,
        buffer_geom geometry(Polygon, 2157) not null,
        primary key (authority_code, locality_slug)
      ) on commit drop
    `);
    await client.query(`
      insert into zoning_targets(authority_code, locality_slug, locality_label, buffer_geom)
      select x.authority_code, x.locality_slug, x.locality_label,
             st_buffer(st_transform(st_setsrid(st_makepoint(x.longitude, x.latitude), 4326), 2157), $2)
      from jsonb_to_recordset($1::jsonb) as x(
        authority_code text, locality_slug text, locality_label text, latitude double precision, longitude double precision
      )
      on conflict (authority_code, locality_slug) do nothing
    `, [JSON.stringify(targets), radiusM]);
    const { rows } = await client.query(`
      with clipped as (
        select
          t.authority_code,
          t.locality_slug,
          t.locality_label,
          ${groupSql} as zone_group,
          ${planExpr} as plan_name,
          f.feature_key,
          st_area(st_transform(st_intersection(f.geom, t.buffer_geom), 4326)::geography)::double precision as clipped_area_m2
        from zoning_targets t
        join geo.features f
          on f.snapshot_id = $1
         and f.geom && t.buffer_geom
         and st_intersects(f.geom, t.buffer_geom)
      )
      select
        authority_code,
        locality_slug,
        locality_label,
        zone_group,
        plan_name,
        count(distinct feature_key)::integer as feature_count,
        sum(clipped_area_m2)::double precision as area_m2
      from clipped
      where clipped_area_m2 > 0
      group by authority_code, locality_slug, locality_label, zone_group, plan_name
    `, [snapshot.snapshot_id]);
    const rowsOut = rows.map((row) => ({
      area_kind: 'locality',
      layer,
      authority_code: String(row.authority_code).toUpperCase(),
      locality_slug: row.locality_slug,
      locality_label: row.locality_label || null,
      zone_group: row.zone_group,
      zone_label: null,
      feature_count: Number(row.feature_count) || 0,
      area_m2: Number(row.area_m2) || 0,
      plan_name: row.plan_name || null,
      source_version: snapshot.source_version || null,
    }));
    await client.query('commit');
    return withSharePercent(rowsOut);
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  }
}

async function publishBatchRpc(supabase, rpc, params, expectedKey = 'upserted') {
  const { data, error } = await supabase.rpc(rpc, params);
  if (error) throw new Error(`${rpc}_failed:${error.code || 'unknown'}:${String(error.message || '').slice(0, 160)}`);
  const result = Array.isArray(data) ? data[0] : data;
  const rejected = Number(result?.rejected || 0);
  if (rejected > 0) throw new Error(`${rpc}_rejected:${rejected}`);
  return result;
}

export async function publishLayer({
  client,
  supabase,
  layer,
  publish = false,
  batchSize = ZONING_DEFAULT_BATCH_SIZE,
  localityTargets = [],
  localityLimit = 250,
  maxRows = null,
  log = () => {},
}) {
  if (!ZONING_LAYERS.includes(layer)) throw new Error('invalid_zoning_layer');
  const snapshot = await loadZoningSnapshot(client, layer);
  if (!snapshot) return { layer, skipped: true, reason: 'no_active_snapshot', published: false };
  if (!snapshot.accepted_count || Number(snapshot.accepted_count) <= 0) {
    return { layer, skipped: true, reason: 'empty_snapshot', published: false };
  }
  const generation = publicationGeneration(layer, snapshot);
  if (publish) {
    const { data, error } = await supabase.rpc('openlist_planning_zoning_publication');
    if (!error && Array.isArray(data)) {
      const current = data.find((row) => row.layer === layer);
      if (current?.generation === generation) {
        return { layer, skipped: true, reason: 'already_current', generation, published: false };
      }
    }
  }

  let targets = localityTargets;
  if (!targets.length && publish) {
    try {
      targets = await loadLocalityTargets(supabase, localityLimit);
    } catch (error) {
      log(`zoning ${layer}: locality targets unavailable (${String(error.message || error).slice(0, 120)}); authority summaries will still publish`);
      targets = [];
    }
  }
  targets = targets.slice(0, Math.max(0, Math.min(Number(localityLimit) || 250, 500)));

  try {
    const features = await publishFeatureBatches({
      client,
      supabase,
      layer,
      snapshot,
      generation,
      batchSize,
      publish,
      maxRows,
      log,
    });
    const overviewRows = await buildOverviewRows(client, layer, snapshot);
    if (publish) {
      const overviewBatches = chunkRows(overviewRows);
      for (let index = 0; index < overviewBatches.length; index += 1) {
        const batch = overviewBatches[index];
        await publishBatchRpc(supabase, 'openlist_planning_zoning_publish_overview', {
          p_layer: layer,
          p_generation: generation,
          p_rows: batch,
        });
        log(`zoning ${layer}: overview batch ${index + 1}/${overviewBatches.length} rows=${batch.length}`);
      }
    }
    const authorityRows = await buildAuthoritySummaryRows(client, layer, snapshot);
    const localityRows = targets.length
      ? await buildLocalitySummaryRows(client, layer, snapshot, targets)
      : [];
    const summaryRows = [...authorityRows, ...localityRows];
    if (publish) {
      for (let index = 0; index < summaryRows.length; index += 250) {
        const batch = summaryRows.slice(index, index + 250);
        await publishBatchRpc(supabase, 'openlist_planning_zoning_publish_summaries', {
          p_layer: layer,
          p_generation: generation,
          p_rows: batch,
        });
      }
      const finalized = await publishBatchRpc(supabase, 'openlist_planning_zoning_finalize', {
        p_layer: layer,
        p_generation: generation,
        p_metadata: buildPublicationMetadata(layer, snapshot),
      });
      return {
        layer,
        skipped: false,
        published: true,
        generation,
        sourceVersion: snapshot.source_version || null,
        features: features.upserted,
        overviewRows: overviewRows.length,
        authoritySummaryRows: authorityRows.length,
        localitySummaryRows: localityRows.length,
        depth: finalized,
      };
    }
    return {
      layer,
      skipped: false,
      published: false,
      preview: true,
      generation,
      sourceVersion: snapshot.source_version || null,
      features: features.upserted,
      featureRowsRead: features.processed,
      featurePayloadBytes: features.bytes,
      overviewRows: overviewRows.length,
      authoritySummaryRows: authorityRows.length,
      localitySummaryRows: localityRows.length,
    };
  } catch (error) {
    if (publish && supabase) {
      try {
        await supabase.rpc('openlist_planning_zoning_discard', { p_layer: layer, p_generation: generation });
      } catch (discardError) {
        log(`zoning ${layer}: discard failed after publish error (${String(discardError?.message || discardError).slice(0, 120)})`);
      }
    }
    throw error;
  }
}

export async function runZoningPublish({
  layers = [...ZONING_LAYERS],
  publish = false,
  preview = !publish,
  geometryDatabaseUrl = process.env.GEO_GEOMETRY_DATABASE_URL || process.env.LOCAL_GEO_DATABASE_URL || process.env.WORKER_DATABASE_URL,
  supabase = null,
  localityTargetFile = process.env.ZONING_LOCALITY_TARGETS_FILE || null,
  localityLimit = Number(process.env.ZONING_LOCALITY_TARGET_LIMIT || 250),
  batchSize = Number(process.env.ZONING_BATCH_SIZE || ZONING_DEFAULT_BATCH_SIZE),
  maxRows = process.env.ZONING_PREVIEW_LIMIT ? Number(process.env.ZONING_PREVIEW_LIMIT) : null,
  env = process.env,
  log = () => {},
} = {}) {
  if (publish === preview) throw new Error('zoning_explicit_preview_or_publish_required');
  assertEphemeralWorkspace({ operation: 'national zoning publication', env });
  if (!geometryDatabaseUrl) throw new Error('geometry_database_url_required');
  const clean = layers.filter((layer) => ZONING_LAYERS.includes(layer));
  if (!clean.length) throw new Error('zoning_layers_required');
  let supabaseClient = supabase;
  if (!supabaseClient && (publish || !localityTargetFile)) {
    supabaseClient = await supabaseClientFromEnv({ publish });
  }
  assertPublishEnvironment({ publish, supabase: supabaseClient });
  const { default: pg } = await import('pg');
  const { Client } = pg;
  const client = new Client({
    connectionString: geometryDatabaseUrl,
    ...(/localhost|127\.0\.0\.1/.test(geometryDatabaseUrl) ? {} : { ssl: { rejectUnauthorized: false } }),
    connectionTimeoutMillis: 15_000,
  });
  let localityTargets = [];
  if (localityTargetFile && existsSync(localityTargetFile)) {
    const loaded = JSON.parse(await readFile(localityTargetFile, 'utf8'));
    if (Array.isArray(loaded)) localityTargets = loaded;
  }
  await client.connect();
  try {
    const reports = [];
    for (const layer of clean) {
      const report = await publishLayer({
        client,
        supabase: supabaseClient,
        layer,
        publish,
        batchSize,
        localityTargets,
        localityLimit,
        maxRows: publish ? null : maxRows,
        log,
      });
      reports.push(report);
    }
    return { mode: publish ? 'publish' : 'preview', layers: reports };
  } finally {
    await client.end().catch(() => {});
  }
}

function parseCli(argv) {
  const args = new Set(argv);
  const value = (prefix) => {
    const hit = argv.find((arg) => arg.startsWith(prefix));
    return hit ? hit.slice(prefix.length) : null;
  };
  const publish = args.has('--publish');
  if (publish && args.has('--preview')) throw new Error('choose_preview_or_publish');
  const layerArg = value('--layer=') || 'all';
  const layers = layerArg === 'all' || layerArg === 'both'
    ? [...ZONING_LAYERS]
    : layerArg.split(',').filter((layer) => ZONING_LAYERS.includes(layer));
  return {
    publish,
    layers,
    batchSize: value('--batch-size=') ? Number(value('--batch-size=')) : undefined,
    localityLimit: value('--locality-limit=') ? Number(value('--locality-limit=')) : undefined,
    maxRows: value('--limit=') ? Number(value('--limit=')) : undefined,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const cli = parseCli(process.argv.slice(2));
    const report = await runZoningPublish({
      layers: cli.layers,
      publish: cli.publish,
      preview: !cli.publish,
      batchSize: cli.batchSize,
      localityLimit: cli.localityLimit,
      maxRows: cli.maxRows,
      log: (line) => console.log(line),
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(String(error?.message || error).slice(0, 400));
    process.exitCode = 1;
  }
}
