// Bounded worker-side precompute and publication of compact geographic
// screening results for planning applications. Reads only coordinate fields
// from the production planning table through the server-side API, loads
// canonical OpenList planning site boundaries only when an approved read path
// is available, computes enrichment in ephemeral PostGIS against active geo
// snapshots, and optionally upserts compact per-application JSON into the
// approved server-only production table. Logs contain aggregate counts only.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { ENABLED_DATASETS } from './config.mjs';
import { assertPublicationEnvironment } from './precompute-guard.mjs';
import {
  buildActiveDatasetManifest,
  compactDatasetVersions,
  normalizeEnrichmentDatasetRows,
} from './enrichment-coverage.mjs';
import {
  assertPilotProcessedWithinLimit,
  assertPublicationDatasetCompleteness,
  normalizePublicationPlan,
  publicationRequiresCoordinates,
  publicationShardBounds,
  publicationYearBounds,
  targetGridCoordinate,
} from './publication-guard.mjs';
import { mergeEnrichmentPreservingRicher, stripInternalMergeMeta } from './publication-merge.mjs';
import {
  buildPublicationCheckpointCursor,
  resolvePublicationCheckpoint,
} from './publication-checkpoint.mjs';
import {
  loadBoundaryFixtureFile,
  loadCanonicalBoundaries,
  loadCanonicalNeighbourhoodBoundaries,
  loadDevelopmentLinks,
} from './canonical-boundaries.mjs';
import {
  computeSiteHistoryForTargets,
  SITE_HISTORY_DATASET_ID,
  siteHistoryResultForApplication,
} from './site-history.mjs';
import { createWorkerClient, readJobCursor, redactError, writeJobCursor } from './store.mjs';

const DISCLAIMER = 'Geographic screening only. Results show mapped dataset intersections or proximity and are not a formal planning, flood-risk, environmental, legal or property determination. Missing coverage or a missing mapped feature does not confirm that no constraint applies.';
const POINT_ONLY_NOTE = 'Point-only screening from the recorded application coordinate; no canonical OpenList site boundary was available for this run. Overlap percentages and boundary intersections are not reported.';
const DEFAULT_RADIUS_M = 300;
const PILOT_DEFAULT_LIMIT = 250;
const PUBLISH_CHUNK_SIZE = 100;
const MAX_OVERLAY_BYTES = 1800;

const DATASET_CAVEATS = {
  niah_buildings: ['NIAH inclusion is an inventory record and is not the statutory Record of Protected Structures.'],
  smr_sites: ['SMR inclusion does not itself confer statutory protection.'],
  smr_zones: ['SMR notification zone geometry is generalised in places; consult the National Monuments Service for statutory advice.'],
  epa_radon_risk: ['Radon risk areas are predictions. A lower-risk area does not guarantee low radon levels; testing is the only way to know a building\u2019s radon level.'],
  gzt_current_zoning: ['Generalised zoning types are a harmonised, non-statutory classification; always check the statutory local authority development plan zoning maps.'],
  rzlt_final_map: ['Residential Zoned Land Tax status is determined by the statutory RZLT map and Revenue; this layer is a mapped-data reference only.'],
};

const DISPLAY_ATTRIBUTES = {
  rzlt_final_map: ['PARCEL_ID', 'ZONE_GZT', 'LOCAL_AUTHORITY_NAME', 'DATE_ADDED', 'SITE_AREA', 'LIVE_SITE'],
  gzt_current_zoning: ['LA_NAME', 'ZONE_GZT', 'ZONE_ORIG', 'PLAN_NAME', 'PLAN_LEVEL', 'PLAN_FROM', 'PLAN_TO'],
  npws_sac: ['SITECODE', 'COUNTY', 'HA', 'VERSION'],
  npws_spa: ['SITECODE', 'COUNTY', 'HA', 'VERSION'],
  npws_nha: ['SITECODE', 'COUNTY', 'HA', 'VERSION'],
  npws_pnha: ['SITECODE', 'COUNTY', 'HA', 'VERSION'],
  niah_buildings: ['REG_NO', 'ORIGINAL_TYPE', 'TOWN', 'COUNTY', 'RATING'],
  smr_sites: ['ENTITY_ID', 'SMRS', 'COUNTY', 'TOWNLAND', 'MONUMENT_CLASS'],
  smr_zones: ['ZONE_ID'],
  epa_radon_risk: ['category', 'hra', 'category_1'],
};

const UNAVAILABLE_REASONS = {
  opw_flood_maps: 'Not ingested: licence does not permit commercial reuse',
  rps_local_authority: 'Not staged: fragmented local-authority registers',
  aca_local_authority: 'Not staged: fragmented local-authority designations',
  council_development_plan_zoning: 'Not staged: fragmented per-authority layers',
  derelict_sites_registers: 'Not staged: fragmented local-authority registers',
  public_development_land: 'Not staged: no authoritative national dataset',
  gsi_landslide_susceptibility: 'Not staged: official source host unavailable from GitHub-hosted runners',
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
           s.snapshot_id, s.source_version, s.source_fingerprint, s.completed_at,
           s.source_feature_count, s.accepted_count, s.rejected_count, s.repaired_count, s.duplicate_count,
           s.status as snapshot_status
    from geo.datasets d
    left join geo.snapshots s on s.snapshot_id = d.current_snapshot_id
    where d.enabled or d.priority in ('P0', 'P1')
    order by d.refresh_priority asc, d.dataset_id asc
  `);
  const normalized = normalizeEnrichmentDatasetRows(rows);
  for (const item of normalized.unavailable) {
    if (!item.enabled && UNAVAILABLE_REASONS[item.dataset_id]) item.reason = UNAVAILABLE_REASONS[item.dataset_id];
  }
  return normalized;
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

export function compactAttributes(datasetId, attributes) {
  if (!attributes || typeof attributes !== 'object') return undefined;
  const allow = DISPLAY_ATTRIBUTES[datasetId];
  if (!allow) return undefined;
  const result = {};
  for (const field of allow) {
    const value = attributes[field];
    if (value === null || value === undefined || value === '') continue;
    if (typeof value === 'number') { if (Number.isFinite(value)) result[field] = value; continue; }
    if (typeof value === 'boolean') { result[field] = value; continue; }
    const text = String(value).replace(/\s+/g, ' ').trim();
    if (text) result[field] = text.length > 160 ? `${text.slice(0, 159)}\u2026` : text;
  }
  return Object.keys(result).length ? result : undefined;
}

function safeOverlay(primary, fallback) {
  for (const candidate of [primary, fallback]) {
    if (!candidate) continue;
    const text = typeof candidate === 'string' ? candidate : JSON.stringify(candidate);
    if (!text || text.length > MAX_OVERLAY_BYTES) continue;
    try {
      const parsed = typeof candidate === 'string' ? JSON.parse(candidate) : candidate;
      if (parsed && ['Point', 'Polygon', 'MultiPolygon'].includes(parsed.type) && Array.isArray(parsed.coordinates)) return parsed;
    } catch { /* ignore malformed */ }
  }
  return null;
}

function compactMatch(row, datasetId, { includeDistance = false, includeOverlap = false } = {}) {
  const match = { key: row.feature_key, name: row.name, category: row.category };
  if (includeDistance && row.distance_m !== undefined && row.distance_m !== null) match.distance_m = Number(row.distance_m);
  if (includeOverlap) {
    if (row.intersection_area_m2 !== undefined && row.intersection_area_m2 !== null) match.intersection_area_m2 = Number(row.intersection_area_m2);
    if (row.overlap_percent !== undefined && row.overlap_percent !== null) match.overlap_percent = Number(row.overlap_percent);
  }
  const attributes = compactAttributes(datasetId, row.attributes);
  if (attributes) match.attributes = attributes;
  const overlay = safeOverlay(row.overlay_json, row.fallback_json);
  if (overlay) match.overlay = overlay;
  return match;
}

function baseDatasetResult(dataset) {
  const result = {
    dataset_id: dataset.dataset_id,
    title: dataset.title,
    priority: dataset.priority,
    category_group: dataset.category_group,
    coverage: dataset.coverage,
    coverage_status: dataset.coverage === 'national' ? 'complete' : 'partial',
    relation: 'no_match',
    match_count: 0,
  };
  if (dataset.coverage === 'partial' && dataset.coverage_notes) result.coverage_notes = dataset.coverage_notes;
  if (Number(dataset.rejected_count || 0) > 0) result.quarantined_count = Number(dataset.rejected_count);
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
  const caveats = [...(DATASET_CAVEATS[dataset.dataset_id] || [])];
  const quarantined = Number(dataset.rejected_count || 0);
  if (quarantined > 0) {
    caveats.push(`${quarantined.toLocaleString('en-IE')} source feature${quarantined === 1 ? '' : 's'} were quarantined during ingestion and are not represented in this snapshot; coverage is incomplete for those features.`);
  }
  if (dataset.coverage === 'partial') {
    caveats.push('Coverage is partial; no mapped feature in ingested coverage is not evidence that no constraint applies.');
  }
  if (caveats.length) result.caveats = [...new Set(caveats)];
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

export async function computeBatch(client, targets, datasets, {
  radiusM = DEFAULT_RADIUS_M,
  evaluatedAt = new Date().toISOString(),
  log = () => {},
  canonicalBoundaries = null,
  siteHistory = null,
} = {}) {
  await client.query('begin');
  try {
    await client.query(`
      create temp table geo_target_batch (
        app_id uuid primary key,
        easting double precision,
        northing double precision,
        point_geom geometry(Point, 2157),
        boundary_geom geometry(Geometry, 2157),
        area_m2 double precision,
        method text not null default 'point'
      ) on commit drop
    `);
    const boundaryById = new Map();
    for (const boundary of canonicalBoundaries?.boundaries || canonicalBoundaries || []) {
      if (boundary?.application_id && boundary?.geometry) boundaryById.set(String(boundary.application_id), boundary);
    }
    const payload = targets.map((target) => ({
      app_id: target.id,
      easting: targetGridCoordinate(target.grid_easting),
      northing: targetGridCoordinate(target.grid_northing),
      boundary_geometry: boundaryById.get(String(target.id))?.geometry || null,
    }));
    if (payload.length) {
      await client.query(`
        insert into geo_target_batch (app_id, easting, northing, point_geom, boundary_geom, area_m2, method)
        select
          x.app_id, x.easting, x.northing,
          p.g,
          b.g,
          case when b.g is not null then st_area(b.g) else null end,
          case when b.g is not null then 'boundary' else 'point' end
        from jsonb_to_recordset($1::jsonb) as x(
          app_id uuid, easting double precision, northing double precision, boundary_geometry jsonb
        )
        left join lateral (
          select case
            when x.easting between 400000 and 800000 and x.northing between 450000 and 1000000
              then st_setsrid(st_makepoint(x.easting, x.northing), 2157)
            when x.easting between 0 and 400000 and x.northing between 0 and 500000
              then st_transform(st_setsrid(st_makepoint(x.easting, x.northing), 29903), 2157)
            else null
          end as g
        ) p on true
        left join lateral (
          select case
            when x.boundary_geometry is not null and jsonb_typeof(x.boundary_geometry) = 'object'
              then st_transform(st_setsrid(st_geomfromgeojson(x.boundary_geometry::text), 4326), 2157)
            else null
          end as g
        ) b on true
        where (p.g is not null or b.g is not null)
          and (b.g is null or (geometrytype(b.g) in ('POLYGON', 'MULTIPOLYGON') and st_area(b.g) > 0.01))
        on conflict (app_id) do nothing
      `, [JSON.stringify(payload)]);
    }
    const { rows: targetRows } = await client.query(`
      select app_id::text as app_id, method, area_m2
      from geo_target_batch order by app_id
    `);
    const validIds = targetRows.map((row) => row.app_id);
    const methodByApp = new Map(targetRows.map((row) => [row.app_id, row.method]));
    const areaByApp = new Map(targetRows.map((row) => [row.app_id, row.area_m2 === null ? null : Number(row.area_m2)]));
    const validSet = new Set(validIds);
    const perApp = new Map();
    for (const appId of validIds) {
      const method = methodByApp.get(appId) || 'point';
      perApp.set(appId, {
        version: 2,
        method,
        evaluated_at: evaluatedAt,
        disclaimer: DISCLAIMER,
        nearby_radius_m: radiusM,
        ...(method === 'point' ? { screening_note: POINT_ONLY_NOTE } : {}),
        results: [],
      });
    }
    const stats = { valid: validIds.length, skipped_invalid_coords: targets.length - validIds.length, datasets: {} };

    for (const dataset of datasets.active) {
      const datasetStat = { intersects: 0, nearby: 0, no_match: 0 };
      const resultsById = new Map();
      if (dataset.geometry_kind === 'point') {
        const { rows: insideRows } = await client.query(`
          select t.app_id::text as app_id, f.feature_key, f.name, f.category, f.attributes,
                 st_asgeojson(st_transform(f.geom, 4326), 7) as overlay_json
          from geo_target_batch t
          join lateral (
            select f.feature_key, f.name, f.category, f.attributes, f.geom
            from geo.features f
            where f.snapshot_id = $1
              and t.method = 'boundary'
              and f.geom && t.boundary_geom
              and st_intersects(f.geom, t.boundary_geom)
            order by f.name nulls last, f.feature_key
            limit 25
          ) f on true
        `, [dataset.snapshot_id]);
        const inside = groupByApp(insideRows);
        const { rows: nearbyRows } = await client.query(`
          select t.app_id::text as app_id, m.feature_key, m.name, m.category, m.attributes, m.distance_m, m.overlay_json
          from geo_target_batch t
          join lateral (
            select f.feature_key, f.name, f.category, f.attributes,
                   round(st_distance(f.geom, target.g)::numeric, 1) as distance_m,
                   st_asgeojson(st_transform(f.geom, 4326), 7) as overlay_json
            from geo.features f
            cross join lateral (
              select case when t.method = 'boundary' then t.boundary_geom else t.point_geom end as g
            ) target
            where f.snapshot_id = $1
              and target.g is not null
              and f.geom && target.g
              and st_dwithin(f.geom, target.g, $2)
              and not (t.method = 'boundary' and st_intersects(f.geom, t.boundary_geom))
            order by f.geom <-> target.g
            limit 5
          ) m on true
        `, [dataset.snapshot_id, radiusM]);
        const nearby = groupByApp(nearbyRows);
        for (const appId of validIds) {
          const method = methodByApp.get(appId);
          const result = baseDatasetResult(dataset);
          result.snapshot = snapshotMeta(dataset);
          result.method = method;
          const insideMatches = method === 'boundary' ? (inside.get(appId) || []) : [];
          if (insideMatches.length) {
            result.relation = 'intersects';
            result.match_count = insideMatches.length;
            result.nearest_distance_m = 0;
            result.matches = insideMatches.map((m) => compactMatch(m, dataset.dataset_id));
            applyCaveats(result, dataset);
            datasetStat.intersects += 1;
          } else {
            const near = nearby.get(appId) || [];
            if (near.length) {
              result.relation = 'nearby';
              result.match_count = near.length;
              result.nearest_distance_m = Number(near[0].distance_m);
              result.matches = near.map((m) => compactMatch(m, dataset.dataset_id, { includeDistance: true }));
              applyCaveats(result, dataset);
              datasetStat.nearby += 1;
            } else {
              result.matches = [];
              applyCaveats(result, dataset);
              datasetStat.no_match += 1;
            }
          }
          resultsById.set(appId, result);
        }
      } else {
        const { rows: hitRows } = await client.query(`
          select t.app_id::text as app_id, f.feature_key, f.name, f.category, f.attributes,
                 case when t.method = 'boundary'
                   then round(st_area(st_intersection(f.geom, t.boundary_geom))::numeric, 2)
                   else null end as intersection_area_m2,
                 case
                   when f.geom is null then null
                   when t.method = 'boundary' and st_npoints(f.geom) <= 5000 then
                     st_asgeojson(
                       st_collectionextract(
                         st_transform(
                           st_simplifypreservetopology(
                             st_intersection(f.geom, st_buffer(t.boundary_geom, 200)), 2
                           ), 4326
                         ), 3
                       ), 6
                     )
                   when t.method = 'point' and st_npoints(f.geom) <= 5000 then
                     st_asgeojson(
                       st_collectionextract(
                         st_transform(
                           st_simplifypreservetopology(
                             st_intersection(f.geom, st_buffer(t.point_geom, 200)), 2
                           ), 4326
                         ), 3
                       ), 6
                     )
                   else null
                 end as overlay_json,
                 st_asgeojson(
                   st_transform(
                     case when t.method = 'boundary'
                       then st_closestpoint(f.geom, st_centroid(t.boundary_geom))
                       else st_closestpoint(f.geom, t.point_geom) end,
                     4326
                   ), 7
                 ) as fallback_json
          from geo_target_batch t
          join lateral (
            select f.feature_key, f.name, f.category, f.attributes, f.geom
            from geo.features f
            where f.snapshot_id = $1
              and (
                (t.method = 'boundary' and f.geom && t.boundary_geom and st_intersects(f.geom, t.boundary_geom))
                or (t.method = 'point' and f.geom && t.point_geom and st_intersects(f.geom, t.point_geom))
              )
            order by f.name nulls last, f.feature_key
            limit 25
          ) f on true
        `, [dataset.snapshot_id]);
        const hits = groupByApp(hitRows);
        const withoutHitIds = validIds.filter((appId) => !hits.has(appId));
        let nearest = new Map();
        if (withoutHitIds.length) {
          const { rows: nearestRows } = await client.query(`
            select t.app_id::text as app_id, m.feature_key, m.name, m.category, m.attributes,
                   m.distance_m, m.overlay_json, m.fallback_json
            from geo_target_batch t
            join lateral (
              select f.feature_key, f.name, f.category, f.attributes,
                     round(st_distance(f.geom, target.g)::numeric, 1) as distance_m,
                     case when st_npoints(f.geom) <= 10000
                       then st_asgeojson(st_transform(st_closestpoint(f.geom, target.g), 4326), 8)
                       else null end as overlay_json,
                     st_asgeojson(st_transform(st_closestpoint(f.geom, target.g), 4326), 8) as fallback_json
              from geo.features f
              cross join lateral (
                select case when t.method = 'boundary' then t.boundary_geom else t.point_geom end as g
              ) target
              where f.snapshot_id = $2
                and target.g is not null
                and f.geom && target.g
                and st_dwithin(f.geom, target.g, $3)
              order by f.geom <-> target.g
              limit 1
            ) m on true
            where t.app_id = any($1::uuid[])
          `, [withoutHitIds, dataset.snapshot_id, radiusM]);
          nearest = groupByApp(nearestRows);
        }
        for (const appId of validIds) {
          const method = methodByApp.get(appId);
          const result = baseDatasetResult(dataset);
          result.snapshot = snapshotMeta(dataset);
          result.method = method;
          const hitMatches = hits.get(appId);
          if (hitMatches?.length) {
            const targetArea = areaByApp.get(appId);
            let totalArea = 0;
            const matches = hitMatches.map((row) => {
              const area = row.intersection_area_m2 === null || row.intersection_area_m2 === undefined ? null : Number(row.intersection_area_m2);
              const overlap = method === 'boundary' && area !== null && targetArea > 0
                ? Math.min(100, Math.round((area / targetArea) * 10000) / 100)
                : null;
              if (area !== null && method === 'boundary') totalArea += area;
              return compactMatch({
                ...row,
                intersection_area_m2: area,
                overlap_percent: overlap,
              }, dataset.dataset_id, { includeOverlap: method === 'boundary' });
            });
            result.relation = 'intersects';
            result.match_count = matches.length;
            result.nearest_distance_m = 0;
            result.overlap_percent = method === 'boundary' && targetArea > 0
              ? Math.min(100, Math.round((totalArea / targetArea) * 10000) / 100)
              : null;
            result.matches = matches;
            applyCaveats(result, dataset);
            datasetStat.intersects += 1;
          } else {
            const near = nearest.get(appId) || [];
            if (near.length) {
              result.relation = 'nearby';
              result.match_count = near.length;
              result.nearest_distance_m = Number(near[0].distance_m);
              result.matches = near.map((m) => compactMatch(m, dataset.dataset_id, { includeDistance: true }));
              applyCaveats(result, dataset);
              datasetStat.nearby += 1;
            } else {
              result.matches = [];
              applyCaveats(result, dataset);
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
        coverage_status: 'unavailable',
        reason: item.reason,
        match_count: 0,
        matches: [],
      };
      for (const appId of validIds) perApp.get(appId).results.push({ ...result });
    }

    if (siteHistory?.enabled) {
      for (const appId of validIds) {
        const item = siteHistoryResultForApplication({
          applicationId: appId,
          available: siteHistory.available,
          boundaryIds: siteHistory.boundaryIds || new Set(),
          incompleteApplicationIds: siteHistory.incompleteApplicationIds || new Set(),
          historyMap: siteHistory.historyMap || new Map(),
          unavailableReason: siteHistory.unavailableReason || null,
        });
        perApp.get(appId).results.push(item);
      }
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

export async function buildSiteHistoryProvider({ supabase, env = process.env } = {}) {
  const boundaryFile = env.SITE_HISTORY_BOUNDARIES_FILE || env.CANONICAL_BOUNDARIES_FILE || null;
  if (!boundaryFile) {
    return {
      enabled: Boolean(env.ENABLE_SITE_HISTORY !== 'false'),
      mode: 'rpc',
      available: false,
      reason: null,
      boundaries: [],
      links: [],
    };
  }
  const boundaries = await loadBoundaryFixtureFile(boundaryFile);
  const linksResult = await loadDevelopmentLinks({ supabase, applicationIds: boundaries.map((b) => b.application_id), env });
  return {
    enabled: true,
    mode: 'fixture',
    available: true,
    reason: null,
    boundaries: boundaries || [],
    links: linksResult.ok ? linksResult.links : [],
    links_ok: linksResult.ok,
    links_reason: linksResult.reason,
  };
}

async function loadBatchBoundaries({ supabase, targets, fixtureBoundaries, env }) {
  if (fixtureBoundaries) {
    const wanted = new Set(targets.map((t) => String(t.id)));
    return {
      available: true,
      source: 'validation_fixture',
      reason: null,
      boundaries: fixtureBoundaries.filter((b) => wanted.has(String(b.application_id))),
    };
  }
  return loadCanonicalBoundaries({
    supabase,
    applicationIds: targets.map((t) => String(t.id)),
    env,
  });
}

export async function loadExistingPublishedRows(supabase, applicationIds) {
  const ids = [...new Set((applicationIds || []).map(String))];
  const map = new Map();
  for (let offset = 0; offset < ids.length; offset += 40) {
    const chunk = ids.slice(offset, offset + 40);
    const { data, error } = await supabase
      .from('planning_application_geo_enrichment')
      .select('planning_application_id,enrichment,method,computed_at,updated_at,dataset_versions')
      .in('planning_application_id', chunk);
    if (error) {
      if (/42P01|does not exist|schema cache|PGRST205/i.test(`${error.code || ''} ${error.message || ''}`)) return map;
      throw new Error(`existing_enrichment_read_failed: ${String(error.message || error).slice(0, 200)}`);
    }
    for (const row of data || []) map.set(String(row.planning_application_id), row);
  }
  return map;
}

export async function resolveSiteHistoryForChunk({
  supabase, workerClient, canonical, targets, siteHistoryProvider, fixtureBoundaries, env, log,
}) {
  if (!siteHistoryProvider?.enabled) return null;
  const chunkTargetIds = targets.map((target) => String(target.id));
  if (siteHistoryProvider.mode === 'fixture') {
    if (!siteHistoryProvider.available) {
      return {
        enabled: true,
        available: false,
        boundaryIds: new Set(),
        incompleteApplicationIds: new Set(),
        historyMap: new Map(),
        unavailableReason: siteHistoryProvider.reason || 'Canonical boundary history fixture is unavailable.',
      };
    }
    if (siteHistoryProvider.links_ok === false) {
      return {
        enabled: true,
        available: false,
        boundaryIds: new Set(),
        incompleteApplicationIds: new Set(),
        historyMap: new Map(),
        unavailableReason: siteHistoryProvider.links_reason || 'Reviewed planning relationship lookup unavailable; same-site history not checked.',
      };
    }
    try {
      const historyMap = await computeSiteHistoryForTargets(workerClient, {
        targetApplicationIds: chunkTargetIds,
        boundaries: siteHistoryProvider.boundaries,
        links: siteHistoryProvider.links,
      });
      return {
        enabled: true,
        available: true,
        boundaryIds: new Set(siteHistoryProvider.boundaries.map((boundary) => String(boundary.application_id))),
        incompleteApplicationIds: new Set(),
        historyMap,
        unavailableReason: null,
      };
    } catch (error) {
      log(`site history fixture computation unavailable: ${redactError(error)}`);
      return {
        enabled: true,
        available: false,
        boundaryIds: new Set(),
        incompleteApplicationIds: new Set(chunkTargetIds),
        historyMap: new Map(),
        unavailableReason: 'Site-history computation failed; previous-application overlap was not checked.',
      };
    }
  }
  if (!canonical?.available || !canonical.boundaries?.length) {
    return {
      enabled: true,
      available: false,
      boundaryIds: new Set(),
      incompleteApplicationIds: new Set(chunkTargetIds),
      historyMap: new Map(),
      unavailableReason: canonical?.reason || 'No canonical OpenList site boundary available for this batch; previous-application overlap was not screened.',
    };
  }
  const neighbourhood = await loadCanonicalNeighbourhoodBoundaries({
    supabase,
    targetBoundaries: canonical.boundaries,
    env,
    log,
  });
  if (!neighbourhood.available) {
    return {
      enabled: true,
      available: false,
      boundaryIds: new Set(canonical.boundaries.map((boundary) => String(boundary.application_id))),
      incompleteApplicationIds: new Set(chunkTargetIds),
      historyMap: new Map(),
      unavailableReason: neighbourhood.reason || 'Canonical neighbourhood boundary read unavailable; previous-application overlap was not screened.',
    };
  }
  const combinedBoundaries = new Map();
  for (const boundary of neighbourhood.boundaries || []) combinedBoundaries.set(String(boundary.application_id), boundary);
  for (const boundary of canonical.boundaries || []) {
    if (!combinedBoundaries.has(String(boundary.application_id))) combinedBoundaries.set(String(boundary.application_id), boundary);
  }
  const linkResult = await loadDevelopmentLinks({
    supabase,
    applicationIds: [...combinedBoundaries.keys()],
    env,
  });
  if (!linkResult.ok) {
    return {
      enabled: true,
      available: false,
      boundaryIds: new Set(combinedBoundaries.keys()),
      incompleteApplicationIds: new Set(chunkTargetIds),
      historyMap: new Map(),
      unavailableReason: linkResult.reason || 'Reviewed planning relationship lookup unavailable; same-site history not checked.',
    };
  }
  try {
    const historyMap = await computeSiteHistoryForTargets(workerClient, {
      targetApplicationIds: chunkTargetIds,
      boundaries: [...combinedBoundaries.values()],
      links: linkResult.links,
    });
    return {
      enabled: true,
      available: true,
      boundaryIds: new Set(combinedBoundaries.keys()),
      incompleteApplicationIds: new Set(neighbourhood.incompleteApplicationIds || []),
      historyMap,
      unavailableReason: neighbourhood.reason || null,
    };
  } catch (error) {
    log(`live site history computation unavailable: ${redactError(error)}`);
    return {
      enabled: true,
      available: false,
      boundaryIds: new Set(combinedBoundaries.keys()),
      incompleteApplicationIds: new Set(chunkTargetIds),
      historyMap: new Map(),
      unavailableReason: 'Site-history computation failed; previous-application overlap was not checked.',
    };
  }
}

async function processBatch({
  workerClient, supabase, datasetInfo, targets, batchSize, publish, evaluatedAt, log, totals,
  fixtureBoundaries = null, siteHistoryProvider = null, env = process.env,
  datasetVersions = null,
}) {
  let published = 0;
  let payloadBytes = 0;
  let payloadMax = 0;
  let boundaryTargets = 0;
  for (let offset = 0; offset < targets.length; offset += batchSize) {
    const chunk = targets.slice(offset, offset + batchSize);
    const canonical = await loadBatchBoundaries({ supabase, targets: chunk, fixtureBoundaries, env });
    if (publish && !canonical.available) {
      throw new Error(`publication_canonical_boundary_path_unavailable:${canonical.reason || 'unavailable'}`);
    }
    const boundaryIds = new Set((canonical.boundaries || []).map((b) => String(b.application_id)));
    const siteHistory = await resolveSiteHistoryForChunk({
      supabase, workerClient, canonical, targets: chunk, siteHistoryProvider, fixtureBoundaries, env, log,
    });
    const { perApp, stats } = await computeBatch(workerClient, chunk, datasetInfo, {
      evaluatedAt, log, canonicalBoundaries: canonical, siteHistory,
    });
    mergeStats(totals, stats);
    boundaryTargets += boundaryIds.size;
    const existingRows = publish && chunk.length ? await loadExistingPublishedRows(supabase, chunk.map((target) => target.id)) : new Map();
    const rows = [];
    let preservedRowsInBatch = 0;
    for (const target of chunk) {
      const appId = target.id;
      const computed = perApp.get(appId);
      if (!computed) continue;
      const existing = existingRows.get(String(appId));
      const mergedCandidate = existing
        ? mergeEnrichmentPreservingRicher(existing.enrichment, computed)
        : null;
      if (mergedCandidate?._merge?.preserved_existing_results > 0) preservedRowsInBatch += 1;
      const merged = mergedCandidate ? stripInternalMergeMeta(mergedCandidate) : computed;
      const bytes = Buffer.byteLength(JSON.stringify(merged));
      payloadBytes += bytes;
      if (bytes > payloadMax) payloadMax = bytes;
      rows.push({
        planning_application_id: appId,
        enrichment: merged,
        method: merged.method === 'boundary' ? 'boundary' : 'point',
        computed_at: evaluatedAt,
        updated_at: evaluatedAt,
        source_worker_run: process.env.GITHUB_RUN_ID ? `github-actions:${process.env.GITHUB_RUN_ID}` : null,
        ...(datasetVersions ? { dataset_versions: datasetVersions } : {}),
      });
      published += 1;
    }
    if (publish && rows.length) await upsertPublishedRows(supabase, rows, log);
    totals.preserved_richer_rows = (totals.preserved_richer_rows || 0) + preservedRowsInBatch;
    log(`  batch ${offset + chunk.length}/${targets.length}: valid=${stats.valid} boundary=${boundaryIds.size} preserved_richer=${preservedRowsInBatch} published=${publish ? rows.length : 0}`);
  }
  if (published) totals.average_payload_bytes = Math.round(payloadBytes / published);
  totals.boundary_method_rows = (totals.boundary_method_rows || 0) + boundaryTargets;
  totals.max_payload_bytes = Math.max(totals.max_payload_bytes || 0, payloadMax);
  totals.published_or_computed_rows = (totals.published_or_computed_rows || 0) + published;
  return published;
}

async function fetchPublicationTargetsPage({ supabase, plan, cursor, fetchLimit }) {
  const yearBounds = plan.publicationYear ? publicationYearBounds(plan.publicationYear) : null;
  const baseQuery = () => {
    let query = supabase
      .from('planning_applications')
      .select('id,grid_easting,grid_northing,registration_date,updated_at');
    if (publicationRequiresCoordinates(plan)) {
      query = query.not('grid_easting', 'is', null).not('grid_northing', 'is', null);
    }
    if (yearBounds) {
      query = query
        .gte('registration_date', yearBounds.start)
        .lt('registration_date', yearBounds.endExclusive)
        .not('registration_date', 'is', null);
    }
    return query;
  };
  if (plan.cohort === 'national') {
    let query = baseQuery().order('id', { ascending: true }).limit(fetchLimit);
    if (plan.shardCount > 1) {
      const bounds = publicationShardBounds(plan.shardIndex, plan.shardCount);
      query = query.gte('id', bounds.lower);
      if (bounds.upperExclusive) query = query.lt('id', bounds.upperExclusive);
    }
    if (cursor.lastId) query = query.gt('id', cursor.lastId);
    const { data, error } = await query;
    if (error) throw new Error(`publication_cohort_read_failed: ${String(error.message || error).slice(0, 200)}`);
    return data || [];
  }
  if (plan.cohort === 'year') {
    // Newest registration_date first within each disjoint shard, with
    // deterministic id tiebreak and split keyset queries to stay index-friendly.
    const shardQuery = () => {
      let query = baseQuery();
      if (plan.shardCount > 1) {
        const bounds = publicationShardBounds(plan.shardIndex, plan.shardCount);
        query = query.gte('id', bounds.lower);
        if (bounds.upperExclusive) query = query.lt('id', bounds.upperExclusive);
      }
      return query;
    };
    const dateCursor = cursor.lastRegistrationDate ? String(cursor.lastRegistrationDate).slice(0, 10) : null;
    if (dateCursor && cursor.lastId) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(dateCursor)) throw new Error('invalid_checkpoint_registration_date');
      const sameDate = await shardQuery()
        .eq('registration_date', dateCursor)
        .lt('id', cursor.lastId)
        .order('id', { ascending: false })
        .limit(fetchLimit);
      if (sameDate.error) throw new Error(`publication_cohort_read_failed: ${String(sameDate.error.message || sameDate.error).slice(0, 200)}`);
      const sameRows = sameDate.data || [];
      if (sameRows.length >= fetchLimit) return sameRows;
      const older = await shardQuery()
        .lt('registration_date', dateCursor)
        .order('registration_date', { ascending: false })
        .order('id', { ascending: false })
        .limit(fetchLimit - sameRows.length);
      if (older.error) throw new Error(`publication_cohort_read_failed: ${String(older.error.message || older.error).slice(0, 200)}`);
      return [...sameRows, ...(older.data || [])].slice(0, fetchLimit);
    }
    const { data, error } = await shardQuery()
      .order('registration_date', { ascending: false })
      .order('id', { ascending: false })
      .limit(fetchLimit);
    if (error) throw new Error(`publication_cohort_read_failed: ${String(error.message || error).slice(0, 200)}`);
    return data || [];
  }
  if (plan.cohort === 'authority') {
    let query = baseQuery().eq('local_authority_code', plan.authorityCode).order('id', { ascending: true }).limit(fetchLimit);
    if (cursor.lastId) query = query.gt('id', cursor.lastId);
    const { data, error } = await query;
    if (error) throw new Error(`publication_cohort_read_failed: ${String(error.message || error).slice(0, 200)}`);
    return data || [];
  }
  if (plan.cohort === 'applications') {
    const ids = [...plan.applicationIds].sort();
    const remaining = cursor.lastId ? ids.filter((id) => id > cursor.lastId) : ids;
    const pageIds = remaining.slice(0, Math.max(1, Math.min(40, fetchLimit)));
    if (!pageIds.length) return [];
    const { data, error } = await baseQuery()
      .in('id', pageIds)
      .order('id', { ascending: true })
      .limit(pageIds.length);
    if (error) throw new Error(`publication_cohort_read_failed: ${String(error.message || error).slice(0, 200)}`);
    return data || [];
  }
  // recent cohort: newest registration_date first, deterministic id tiebreak
  const dateCursor = cursor.lastRegistrationDate ? String(cursor.lastRegistrationDate) : null;
  if (dateCursor && !/^\d{4}-\d{2}-\d{2}/.test(dateCursor)) throw new Error('invalid_checkpoint_registration_date');
  if (cursor.lastId && !dateCursor) throw new Error('invalid_checkpoint_recent_cursor');
  let query = baseQuery()
    .not('registration_date', 'is', null)
    .order('registration_date', { ascending: false })
    .order('id', { ascending: false })
    .limit(fetchLimit);
  if (dateCursor && cursor.lastId) {
    const date = dateCursor.slice(0, 10);
    query = query.or(`registration_date.lt.${date},and(registration_date.eq.${date},id.lt.${cursor.lastId})`);
  }
  const { data, error } = await query;
  if (error) throw new Error(`publication_cohort_read_failed: ${String(error.message || error).slice(0, 200)}`);
  return data || [];
}

function cursorFromTargets(plan, targets, previous = {}) {
  const last = targets[targets.length - 1];
  return {
    lastId: last?.id || previous.lastId || null,
    lastRegistrationDate: (plan.cohort === 'recent' || plan.cohort === 'year') && last?.registration_date
      ? String(last.registration_date).slice(0, 10)
      : (previous.lastRegistrationDate || null),
  };
}

export async function runPrecompute({
  mode = 'pilot',
  limit = 0,
  batchSize = 500,
  publish = false,
  restart = false,
  publicationMode = null,
  publicationYear = null,
  pilotLimit = null,
  cohort = null,
  authorityCode = null,
  applicationIds = '',
  shardIndex = 0,
  shardCount = 1,
  log = console.log,
} = {}) {
  const startedMs = Date.now();
  const publicationPlan = normalizePublicationPlan({
    publish,
    mode,
    publicationMode,
    publicationYear,
    pilotLimit,
    cohort,
    authorityCode,
    applicationIds,
    shardIndex,
    shardCount,
    env: process.env,
  });
  const supabase = createProductionClient();
  if (mode === 'count') {
    let query = supabase
      .from('planning_applications')
      .select('id', { count: 'exact', head: true })
      .not('grid_easting', 'is', null)
      .not('grid_northing', 'is', null);
    let bounds = null;
    if (publicationYear !== null && publicationYear !== undefined && String(publicationYear).trim() !== '') {
      bounds = publicationYearBounds(publicationYear);
      query = query.gte('registration_date', bounds.start).lt('registration_date', bounds.endExclusive).not('registration_date', 'is', null);
    }
    const { count, error } = await query;
    if (error) throw new Error(`planning_count_failed: ${String(error.message || '').slice(0, 200)}`);
    log(`planning applications with non-null grid coordinates${bounds ? ` for ${bounds.year}` : ''}: ${count}`);
    return { mode: 'count', publication_year: bounds?.year ?? null, total_with_coordinates: count };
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
  const checkpointUsesGeometryDatabase = publish && geometryUrl === process.env.WORKER_DATABASE_URL;
  // Remote worker checkpoints use a short-lived connection per operation: the
  // worker Postgres pooler closes connections left idle during a long compute
  // batch, which would otherwise crash publication at the next checkpoint write.
  const withCheckpointClient = async (operation) => {
    if (!checkpointUsesGeometryDatabase) {
      const client = createWorkerClient();
      await client.connect();
      try { return await operation(client); } finally { await client.end().catch(() => {}); }
    }
    return operation(geometryClient);
  };
  try {
    const datasets = await loadEnrichmentDatasets(geometryClient);
    if (!datasets.active.length) throw new Error('no_active_geo_datasets');
    log(`active geo datasets: ${datasets.active.map((d) => `${d.dataset_id}:${d.accepted_count}`).join(', ')}`);
    log(`unavailable dataset notices: ${datasets.unavailable.length}`);
    const evaluatedAt = new Date().toISOString();
    const fixturePath = process.env.CANONICAL_BOUNDARIES_FILE || null;
    const fixtureBoundaries = fixturePath ? await loadBoundaryFixtureFile(fixturePath) : null;
    const siteHistoryProvider = await buildSiteHistoryProvider({ supabase, env: process.env });
    const totals = {
      ...emptyStats(), published_or_computed_rows: 0, boundary_method_rows: 0, batches: 0,
      average_payload_bytes: 0, max_payload_bytes: 0, preserved_richer_rows: 0,
    };

    if (publish) {
      if (publicationPlan.publicationMode === 'national') {
        assertPublicationDatasetCompleteness(datasets.active, ENABLED_DATASETS.map((dataset) => dataset.id));
      } else {
        assertPublicationDatasetCompleteness(datasets.active, ENABLED_DATASETS.map((dataset) => dataset.id));
      }
      const manifestInfo = buildActiveDatasetManifest(datasets.active);
      const activeById = new Map(datasets.active.map((dataset) => [dataset.dataset_id, dataset]));
      const datasetVersions = compactDatasetVersions(manifestInfo, activeById);
      const jobKey = `geo:precompute:${publicationPlan.publicationMode}${publicationPlan.publicationYear ? `:${publicationPlan.publicationYear}` : ''}${publicationPlan.shardCount > 1 ? `:shard-${publicationPlan.shardIndex}-of-${publicationPlan.shardCount}` : ''}`;
      const existingCheckpoint = restart ? null : await withCheckpointClient((client) => readJobCursor(client, jobKey));
      const resolved = resolvePublicationCheckpoint(existingCheckpoint, {
        plan: publicationPlan,
        manifestHash: manifestInfo.manifest_hash,
        restart,
      });
      let cursor = { lastId: resolved.lastId, lastRegistrationDate: resolved.lastRegistrationDate };
      let processedFetched = resolved.processedFetched;
      let fetchedTotal = 0;
      while (true) {
        if (publicationPlan.publicationMode === 'pilot' && processedFetched >= publicationPlan.pilotLimit) break;
        const remaining = publicationPlan.publicationMode === 'pilot'
          ? publicationPlan.pilotLimit - processedFetched
          : 0;
        const fetchLimit = publicationPlan.publicationMode === 'pilot'
          ? Math.min(batchSize, remaining)
          : batchSize;
        const targets = await fetchPublicationTargetsPage({ supabase, plan: publicationPlan, cursor, fetchLimit });
        if (!targets.length) break;
        if (targets.length > fetchLimit) throw new Error('publication_cohort_page_exceeded_limit');
        fetchedTotal += targets.length;
        totals.batches += 1;
        await processBatch({
          workerClient: geometryClient, supabase, datasetInfo: datasets, targets,
          batchSize: Math.min(batchSize, Math.max(1, targets.length)), publish: true, evaluatedAt, log, totals,
          fixtureBoundaries, siteHistoryProvider, datasetVersions,
        });
        processedFetched += targets.length;
        assertPilotProcessedWithinLimit(publicationPlan, processedFetched);
        const nextCursor = cursorFromTargets(publicationPlan, targets, cursor);
        cursor = nextCursor;
        await withCheckpointClient((client) => writeJobCursor(client, jobKey, buildPublicationCheckpointCursor({
          plan: publicationPlan,
          manifestInfo,
          planSignature: resolved.planSignature,
          lastId: cursor.lastId,
          lastRegistrationDate: cursor.lastRegistrationDate,
          processedFetched,
          now: new Date().toISOString(),
        }), 'in_progress'));
        if (publicationPlan.cohort !== 'applications' && targets.length < fetchLimit) break;
      }
      await withCheckpointClient((client) => writeJobCursor(client, jobKey, buildPublicationCheckpointCursor({
        plan: publicationPlan,
        manifestInfo,
        planSignature: resolved.planSignature,
        lastId: cursor.lastId,
        lastRegistrationDate: cursor.lastRegistrationDate,
        processedFetched,
        completed: true,
        now: new Date().toISOString(),
      }), 'completed', null, true));
      const { count, error: countError } = await supabase
        .from('planning_application_geo_enrichment')
        .select('planning_application_id', { count: 'exact', head: true });
      if (!countError) totals.published_table_rows = count;
      const summary = {
        ...totals,
        mode,
        publish: true,
        publication_mode: publicationPlan.publicationMode,
        cohort: publicationPlan.cohort,
        publication_year: publicationPlan.publicationYear,
        pilot_limit: publicationPlan.pilotLimit,
        shard_index: publicationPlan.shardIndex,
        shard_count: publicationPlan.shardCount,
        manifest_hash: manifestInfo.manifest_hash,
        dataset_count: manifestInfo.manifest.length,
        fetched_rows: fetchedTotal,
        processed_fetched: processedFetched,
        runtime_ms: Date.now() - startedMs,
      };
      log(JSON.stringify(summary));
      return summary;
    }

    if (mode === 'pilot') {
      const pilotLimit = Number(limit) > 0 ? Number(limit) : PILOT_DEFAULT_LIMIT;
      const { data, error } = await supabase
        .from('planning_applications')
        .select('id,grid_easting,grid_northing,registration_date')
        .not('grid_easting', 'is', null)
        .not('grid_northing', 'is', null)
        .order('id', { ascending: false })
        .limit(pilotLimit);
      if (error) throw new Error(`pilot_read_failed: ${String(error.message || '').slice(0, 200)}`);
      const targets = data || [];
      totals.batches = 1;
      await processBatch({
        workerClient: geometryClient, supabase, datasetInfo: datasets, targets,
        batchSize: Math.min(batchSize, pilotLimit || batchSize), publish: false, evaluatedAt, log, totals,
        fixtureBoundaries, siteHistoryProvider,
      });
      const summary = { ...totals, mode, pilot_limit: pilotLimit, publish: false, runtime_ms: Date.now() - startedMs };
      log(JSON.stringify(summary));
      return summary;
    }

    if (mode !== 'backfill') throw new Error(`unknown_mode: ${mode}`);
    const overallLimit = Number(limit) > 0 ? Number(limit) : 0;
    let lastId = null;
    let processedFetched = 0;
    let fetchedTotal = 0;
    while (true) {
      if (overallLimit && processedFetched >= overallLimit) break;
      const fetchLimit = overallLimit ? Math.min(batchSize, overallLimit - processedFetched) : batchSize;
      const targets = await fetchPublicationTargetsPage({
        supabase,
        plan: { cohort: 'national', applicationIds: [], authorityCode: null },
        cursor: { lastId, lastRegistrationDate: null },
        fetchLimit,
      });
      if (!targets.length) break;
      fetchedTotal += targets.length;
      totals.batches += 1;
      await processBatch({
        workerClient: geometryClient, supabase, datasetInfo: datasets, targets,
        batchSize: fetchLimit, publish: false, evaluatedAt, log, totals,
        fixtureBoundaries, siteHistoryProvider,
      });
      lastId = targets[targets.length - 1].id;
      processedFetched += targets.length;
      if (targets.length < fetchLimit) break;
    }
    const summary = { ...totals, mode, publish: false, fetched_rows: fetchedTotal, runtime_ms: Date.now() - startedMs };
    log(JSON.stringify(summary));
    return summary;
  } finally {
    await geometryClient.end().catch(() => {});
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
  const rawPilotLimit = args['pilot-limit'];
  return {
    mode: args.mode || 'pilot',
    limit: Number(args.limit || 0) || 0,
    batchSize: Math.max(50, Math.min(2000, Number(args['batch-size'] || 500) || 500)),
    publish: args.publish === true || args.publish === 'true',
    restart: args.restart === true || args.restart === 'true',
    publicationMode: args['publication-mode'] !== undefined ? String(args['publication-mode']) : null,
    publicationYear: args['publication-year'] !== undefined && String(args['publication-year']).trim() !== ''
      ? Number(args['publication-year']) : null,
    pilotLimit: rawPilotLimit === undefined || rawPilotLimit === '' ? null : Number(rawPilotLimit),
    cohort: args.cohort !== undefined ? String(args.cohort) : null,
    authorityCode: args['authority-code'] !== undefined ? String(args['authority-code']) : null,
    applicationIds: args['application-ids'] !== undefined ? String(args['application-ids']) : '',
    shardIndex: args['shard-index'] !== undefined ? Number(args['shard-index']) : 0,
    shardCount: args['shard-count'] !== undefined ? Number(args['shard-count']) : 1,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parsePrecomputeArgs();
  runPrecompute(options).then((summary) => {
    if (process.env.GITHUB_STEP_SUMMARY) {
      const lines = ['### National geo precompute', '', `Mode: **${options.mode}** | Publish: **${options.publish}**${summary.publication_mode ? ` | Publication: **${summary.publication_mode}** (${summary.cohort || 'national'})` : ''}`, ''];
      lines.push(`Rows computed: ${summary.published_or_computed_rows ?? summary.total_with_coordinates ?? 0}; valid: ${summary.valid ?? ''}; boundary-method rows: ${summary.boundary_method_rows ?? 0}; preserved richer rows: ${summary.preserved_richer_rows ?? 0}; invalid coords: ${summary.skipped_invalid_coords ?? ''}; batches: ${summary.batches ?? ''}; runtime: ${Math.round((summary.runtime_ms || 0) / 1000)}s`);
      if (summary.average_payload_bytes) lines.push(``, `Average payload: ${summary.average_payload_bytes} bytes; max: ${summary.max_payload_bytes} bytes.`);
      if (summary.manifest_hash) lines.push(``, `Dataset manifest: ${summary.manifest_hash} (${summary.dataset_count} active dataset snapshots).`);
      if (summary.datasets) {
        lines.push('', '| Dataset | Intersects | Nearby | No match |', '|---|---:|---:|---:|');
        for (const [id, counts] of Object.entries(summary.datasets)) lines.push(`| ${id} | ${counts.intersects} | ${counts.nearby} | ${counts.no_match} |`);
      }
      try { appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`); } catch { /* non-fatal */ }
    }
    process.exitCode = process.exitCode || 0;
  }).catch((error) => {
    console.error(`National geo precompute failed: ${redactError(error)}`);
    process.exit(1);
  });
}

