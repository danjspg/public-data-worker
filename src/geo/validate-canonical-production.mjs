// Protected, read-only validation of the real canonical boundary read RPCs.
// Must run only from the protected planning-geo-enrichment-production
// environment with SUPABASE_SERVICE_ROLE_KEY (read-only SELECT/RPC use only).
// Never writes production/Neon data and never modifies planning links.
import { pathToFileURL } from 'node:url';
import { createClient } from '@supabase/supabase-js';
import { ENABLED_DATASETS } from './config.mjs';
import {
  loadCanonicalBoundaries,
  loadCanonicalNeighbourhoodBoundaries,
  loadDevelopmentLinks,
} from './canonical-boundaries.mjs';
import {
  ensureOnDemandWorkspace,
  geometryBBox,
  loadOnDemandFeatures,
  queryOfficialDataset,
  screenOnDemandDataset,
  setOnDemandTarget,
  ON_DEMAND_RADIUS_M,
} from './ondemand-screening.mjs';
import { computeSiteHistoryForTargets } from './site-history.mjs';
import { createWorkerClient, redactError } from './store.mjs';
import { fetchBoundaryGeometriesByObjectIds } from '../planning-site-boundaries-source.mjs';

export const MYRTLEVILLE_APPLICATION_ID = 'e58b9b61-1fc3-4a02-8065-c25143cf5a15';
export const MYRTLEVILLE_REFERENCE = '25/4466';

function createReadOnlyClient(env = process.env) {
  const url = env.NEXT_PUBLIC_SUPABASE_URL;
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error('canonical_validation_requires_protected_service_role_environment');
  return createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });
}

export async function validateCanonicalProduction({
  env = process.env,
  applicationId = MYRTLEVILLE_APPLICATION_ID,
  log = console.log,
} = {}) {
  const geometryUrl = env.GEO_GEOMETRY_DATABASE_URL || env.WORKER_DATABASE_URL;
  if (!geometryUrl) throw new Error('canonical_validation_requires_ephemeral_geometry_database');
  if (/neon\.tech|supabase\.co/i.test(geometryUrl)) {
    throw new Error('canonical_validation_refuses_non_ephemeral_geometry_database');
  }
  const supabase = createReadOnlyClient(env);
  const client = createWorkerClient(geometryUrl);
  await client.connect();
  try {
    const target = await loadCanonicalBoundaries({ supabase, applicationIds: [applicationId], env, log });
    const summary = {
      generated_at: new Date().toISOString(),
      mode: 'protected_read_only_canonical_validation',
      application_id: applicationId,
      reference: MYRTLEVILLE_REFERENCE,
      status: 'pending',
      target_boundary_read: {
        available: target.available,
        reason: target.reason,
        boundary_count: target.boundaries?.length ?? 0,
      },
    };
    if (!target.available) {
      summary.status = 'blocked_rpc_unavailable';
      summary.note = 'Canonical source read RPC is not applied/authorized yet; no fixture is used for normal validation. Apply the reviewed pending migration separately and rerun.';
      log(JSON.stringify({ status: summary.status, reason: target.reason }));
      return summary;
    }
    const boundary = (target.boundaries || []).find((item) => String(item.application_id) === String(applicationId));
    if (!boundary) {
      summary.status = 'boundary_not_available';
      summary.note = 'Canonical boundary RPC responded but no active matched authoritative boundary was returned for this application; no fixture fallback is used.';
      log(JSON.stringify({ status: summary.status }));
      return summary;
    }
    summary.status = 'boundary_loaded';
    summary.target_boundary = {
      reference: boundary.reference,
      authority_code: boundary.authority_code,
      normalized_status: boundary.normalized_status,
      registration_date: boundary.registration_date,
      source: boundary.source,
      source_etl_date: boundary.source_etl_date,
      area_m2: boundary.area_m2,
      geometry_type: boundary.geometry?.type,
      geometry_is_authoritative_source: true,
    };
    const neighbourhood = await loadCanonicalNeighbourhoodBoundaries({ supabase, targetBoundaries: [boundary], env, log });
    summary.neighbourhood_read = {
      available: neighbourhood.available,
      reason: neighbourhood.reason,
      boundaries: neighbourhood.boundaries?.length ?? 0,
      pages: neighbourhood.pages ?? 0,
      requests: neighbourhood.requests ?? 0,
      incomplete_targets: neighbourhood.incompleteApplicationIds?.size ?? 0,
    };
    const allBoundaries = new Map();
    for (const item of neighbourhood.boundaries || []) allBoundaries.set(String(item.application_id), item);
    allBoundaries.set(String(applicationId), boundary);
    const linkResult = await loadDevelopmentLinks({ supabase, applicationIds: [...allBoundaries.keys()], env });
    summary.relationship_lookup = {
      ok: linkResult.ok,
      reviewed_links_found: linkResult.links?.length ?? 0,
      reason: linkResult.reason,
    };
    if (neighbourhood.available && linkResult.ok) {
      const historyMap = await computeSiteHistoryForTargets(client, {
        targetApplicationIds: [applicationId],
        boundaries: [...allBoundaries.values()],
        links: linkResult.links,
      });
      const entry = historyMap.get(String(applicationId));
      summary.site_history = {
        loaded_boundaries: allBoundaries.size,
        overlap_candidates: (entry?.overlaps || []).length,
        verified_relationship_support: (entry?.overlaps || []).filter((item) => item.classification === 'existing_relationship_spatial_support').length,
        spatial_overlap_only_candidates: (entry?.overlaps || []).filter((item) => item.classification === 'spatial_overlap_only_candidate').length,
        overlaps: (entry?.overlaps || []).slice(0, 10).map((item) => ({
          reference: item.reference,
          authority_code: item.authority_code,
          registration_date: item.registration_date,
          overlap_percent: item.overlap_percent,
          overlap_ratio_smaller: item.overlap_ratio_smaller,
          iou: item.iou,
          classification: item.classification,
        })),
        incomplete: neighbourhood.incompleteApplicationIds?.has(String(applicationId)) ?? false,
      };
    }
    // Authoritative official NPAD comparison (read-only).
    try {
      const official = await fetchBoundaryGeometriesByObjectIds([82204], { chunkSize: 1, concurrency: 1 });
      const officialFeature = official[0];
      if (officialFeature?.geometry) {
        const officialArea = await client.query(`
          with raw as (
            select st_setsrid(st_geomfromgeojson($1), 4326) as g
          ), valid as (
            select case when st_isvalid(g) then g else st_makevalid(g) end as g from raw
          )
          select round(st_area(st_transform(g, 2157))::numeric, 2)::double precision as area_m2 from valid
        `, [JSON.stringify(officialFeature.geometry)]);
        summary.official_comparison = {
          available: true,
          official_npad_objectid: 82204,
          official_planar_area_m2: officialArea.rows[0]?.area_m2 ?? null,
          canonical_area_m2: boundary.area_m2,
          geometry_type_match: officialFeature.geometry.type === boundary.geometry.type || (officialFeature.geometry.type === 'Polygon' && boundary.geometry.type === 'MultiPolygon'),
        };
      }
    } catch (error) {
      summary.official_comparison = { available: false, error: redactError(error) };
    }
    // Official-source on-demand screening using the actual canonical geometry.
    await ensureOnDemandWorkspace(client);
    const bbox = geometryBBox(boundary.geometry);
    const targetArea = await setOnDemandTarget(client, { geometry: boundary.geometry });
    const datasetResults = {};
    let officialQueriesOk = 0;
    let officialQueriesFailed = 0;
    for (const dataset of ENABLED_DATASETS) {
      const query = await queryOfficialDataset(dataset, bbox, ON_DEMAND_RADIUS_M);
      if (!query.ok) {
        officialQueriesFailed += 1;
        datasetResults[dataset.id] = { relation: 'unavailable', reason: `official query failed: ${query.error}` };
        continue;
      }
      if (query.truncated) {
        officialQueriesFailed += 1;
        datasetResults[dataset.id] = { relation: 'unavailable', reason: 'official query exceeded bounded result cap' };
        continue;
      }
      officialQueriesOk += 1;
      await loadOnDemandFeatures(client, dataset, query.features);
      const screen = await screenOnDemandDataset(client, { dataset, method: 'boundary', targetAreaM2: targetArea.area_m2, radiusM: ON_DEMAND_RADIUS_M });
      datasetResults[dataset.id] = {
        relation: screen.relation,
        match_count: screen.match_count,
        overlap_percent: screen.overlap_percent,
        nearest_distance_m: screen.nearest_distance_m,
        matches: screen.matches.slice(0, 5).map((match) => ({
          key: match.key,
          name: match.name,
          category: match.category,
          distance_m: match.distance_m ?? null,
          overlap_percent: match.overlap_percent ?? null,
          intersection_area_m2: match.intersection_area_m2 ?? null,
        })),
      };
    }
    summary.official_on_demand_screening = {
      method: 'boundary',
      dataset_queries_ok: officialQueriesOk,
      dataset_queries_failed: officialQueriesFailed,
      datasets: datasetResults,
    };
    summary.status = 'validated';
    log(JSON.stringify({ status: summary.status, area_m2: boundary.area_m2, datasets_ok: officialQueriesOk }));
    return summary;
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  validateCanonicalProduction()
    .then((summary) => {
      console.log('GEO_CANONICAL_PRODUCTION_VALIDATION_JSON_BEGIN');
      console.log(JSON.stringify(summary, null, 2));
      console.log('GEO_CANONICAL_PRODUCTION_VALIDATION_JSON_END');
    })
    .catch((error) => {
      console.error(`Protected canonical boundary validation failed: ${redactError(error)}`);
      process.exit(1);
    });
}
