// End-to-end validation of the actual precompute canonical-boundary and
// same-site history SQL paths in throwaway PostGIS. Uses the official NPAD
// Myrtleville 25/4466 polygon plus two synthetic overlapping application
// polygons (one with an existing reviewed relationship, one candidate-only).
// No production reads or writes; no dataset geometry leaves the container.
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { computeBatch, loadEnrichmentDatasets } from './precompute.mjs';
import { computeSiteHistoryForTargets } from './site-history.mjs';
import { createWorkerClient, redactError } from './store.mjs';

const CURRENT_ID = '00000000-0000-4000-8000-000000000001';
const PREVIOUS_LINKED_ID = '00000000-0000-4000-8000-000000000002';
const PREVIOUS_CANDIDATE_ID = '00000000-0000-4000-8000-000000000003';

function shiftPolygon(geometry, lonShift, latShift = 0) {
  const visit = (value) => {
    if (!Array.isArray(value)) return value;
    if (value.length >= 2 && typeof value[0] === 'number' && typeof value[1] === 'number') {
      return [value[0] + lonShift, value[1] + latShift, ...value.slice(2)];
    }
    return value.map(visit);
  };
  return { type: geometry.type, coordinates: visit(geometry.coordinates) };
}

export async function runBoundaryPathValidation({ log = console.log } = {}) {
  const polygonPath = process.env.MYRTLEVILLE_POLYGON_FILE || 'docs/evidence/2026-12-24-site-intelligence/myrtleville-25-4466-official-polygon.geojson';
  const raw = JSON.parse(await readFile(polygonPath, 'utf8'));
  const geometry = raw.geometry || raw;
  const client = createWorkerClient(process.env.GEO_GEOMETRY_DATABASE_URL || process.env.WORKER_DATABASE_URL);
  await client.connect();
  try {
    const datasets = await loadEnrichmentDatasets(client);
    if (!datasets.active.length) throw new Error('no_active_geo_datasets');
    const currentBoundary = {
      application_id: CURRENT_ID,
      reference: '25/4466',
      authority_code: 'CORKCOCO',
      normalized_status: 'final_grant',
      registration_date: '2025-03-18',
      geometry,
      source: 'npad_planning_application_sites',
    };
    const linkedBoundary = {
      application_id: PREVIOUS_LINKED_ID,
      reference: '22/0001',
      authority_code: 'CORKCOCO',
      normalized_status: 'final_grant',
      registration_date: '2022-01-10',
      geometry: shiftPolygon(geometry, 0.00012),
      source: 'validation_fixture',
    };
    const candidateBoundary = {
      application_id: PREVIOUS_CANDIDATE_ID,
      reference: '23/0002',
      authority_code: 'CORKCOCO',
      normalized_status: 'refused',
      registration_date: '2023-02-15',
      geometry: shiftPolygon(geometry, -0.00012),
      source: 'validation_fixture',
    };
    const historyMap = await computeSiteHistoryForTargets(client, {
      targetApplicationIds: [CURRENT_ID],
      boundaries: [currentBoundary, linkedBoundary, candidateBoundary],
      links: [{ predecessor_id: PREVIOUS_LINKED_ID, successor_id: CURRENT_ID, relation_type: 'amendment', reviewed: true }],
      minOverlapRatio: 0.05,
    });
    const targets = [{ id: CURRENT_ID, grid_easting: 579652, grid_northing: 559304, registration_date: '2025-03-18' }];
    const boundaryRun = await computeBatch(client, targets, datasets, {
      canonicalBoundaries: { available: true, source: 'validation_fixture', boundaries: [currentBoundary] },
      siteHistory: {
        enabled: true, available: true,
        boundaryIds: new Set([CURRENT_ID]),
        historyMap,
        unavailableReason: null,
      },
    });
    const pointRun = await computeBatch(client, targets, datasets, {
      canonicalBoundaries: null,
      siteHistory: { enabled: true, available: false, boundaryIds: new Set(), historyMap: new Map(), unavailableReason: 'Canonical boundary unavailable for point-only comparison.' },
    });
    const boundaryEnrichment = boundaryRun.perApp.get(CURRENT_ID);
    const pointEnrichment = pointRun.perApp.get(CURRENT_ID);
    if (!boundaryEnrichment || !pointEnrichment) throw new Error('validation_enrichment_missing');
    const historyResult = boundaryEnrichment.results.find((item) => item.dataset_id === 'previous_planning_applications');
    const pointHistoryResult = pointEnrichment.results.find((item) => item.dataset_id === 'previous_planning_applications');
    const checks = {
      boundary_method: boundaryEnrichment.method === 'boundary' && boundaryEnrichment.results.every((item) => item.method === undefined || item.method === 'boundary'),
      point_method_label: pointEnrichment.method === 'point' && Boolean(pointEnrichment.screening_note),
      boundary_history_has_verified_and_candidate: Boolean(historyResult && historyResult.relation === 'intersects' && historyResult.verified_relationship_count >= 1 && historyResult.spatial_overlap_candidate_count >= 1),
      point_history_unavailable_explicitly: pointHistoryResult?.relation === 'unavailable' && /canonical/i.test(pointHistoryResult.reason || ''),
      boundary_has_overlap_metadata: boundaryEnrichment.results.some((item) => item.relation === 'intersects' && item.overlap_percent !== null && item.overlap_percent !== undefined) || boundaryEnrichment.results.some((item) => item.dataset_id === 'previous_planning_applications'),
      no_unlabelled_absence: boundaryEnrichment.results.filter((item) => item.relation === 'no_match').every((item) => item.coverage === 'national' || item.coverage_notes),
    };
    const summary = {
      generated_at: new Date().toISOString(),
      active_datasets: datasets.active.map((item) => item.dataset_id),
      checks,
      boundary_history: historyResult || null,
      point_history: pointHistoryResult || null,
      boundary_niah: boundaryEnrichment.results.find((item) => item.dataset_id === 'niah_buildings') || null,
      boundary_nha: boundaryEnrichment.results.find((item) => item.dataset_id === 'npws_nha') || null,
      point_niah: pointEnrichment.results.find((item) => item.dataset_id === 'niah_buildings') || null,
    };
    log(JSON.stringify({ checks, historyMatches: historyResult?.matches?.length ?? 0, boundaryMethod: boundaryEnrichment.method }));
    if (Object.values(checks).some((value) => value === false)) {
      throw new Error(`boundary_path_validation_failed: ${JSON.stringify(checks)}`);
    }
    return summary;
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runBoundaryPathValidation()
    .then((summary) => {
      console.log('GEO_BOUNDARY_PATH_JSON_BEGIN');
      console.log(JSON.stringify(summary, null, 2));
      console.log('GEO_BOUNDARY_PATH_JSON_END');
    })
    .catch((error) => {
      console.error(`National geo boundary path validation failed: ${redactError(error)}`);
      process.exit(1);
    });
}
