// Canonical planning site geometry contract shared with OpenList.
//
// The single authoritative national planning site boundary store is the
// production Supabase `public.planning_site_boundaries` table populated by the
// OpenList/worker planning site boundaries migration and ingestion pipeline.
// Worker Neon and the geo staging schema must never duplicate NPAD/Cork City
// boundary geometry or re-run its heavy spatial ingestion. Geo enrichment
// consumes canonical geometry supplied from production OpenList / PostGIS.
export const CANONICAL_PLANNING_SITE_GEOMETRY = Object.freeze({
  schema: 'public',
  table: 'planning_site_boundaries',
  sourceColumn: 'geom_source',
  displayColumn: 'geom_display',
  detailRpc: 'openlist_planning_site_boundaries_for_application',
  mapRpc: 'openlist_planning_site_boundaries_map',
  boundaryReportRpc: 'openlist_planning_site_boundary_coverage',
  overlapRpc: 'openlist_planning_site_overlap_candidates_compute',
  sources: Object.freeze(['npad_planning_application_sites', 'corkcity_apas_arcgis']),
  owner: 'production_supabase',
})

const PROHIBITED_DATASET_PATTERNS = [
  /planning[-_ ]?site[-_ ]?boundar/i,
  /npad/i,
  /planningpolygonapas/i,
  /planningapplications\/featureserver\/1/i,
  /irishplanningapplications/i,
]

export function isProhibitedPlanningBoundaryDataset(dataset = {}) {
  const haystack = [
    dataset.id,
    dataset.title,
    dataset.publisher,
    dataset.serviceUrl,
    dataset.sourceUrl,
    dataset.endpoint,
  ].filter(Boolean).join(' ')
  return PROHIBITED_DATASET_PATTERNS.some((pattern) => pattern.test(haystack))
}

export function assertNoCanonicalPlanningGeometryDuplication(dataset = {}) {
  if (isProhibitedPlanningBoundaryDataset(dataset)) {
    throw new Error(
      `canonical_planning_site_geometry_duplicate_ingest_blocked: ${dataset.id || dataset.title || 'dataset'} is owned by ${CANONICAL_PLANNING_SITE_GEOMETRY.owner}.${CANONICAL_PLANNING_SITE_GEOMETRY.table}; consume the canonical planning site geometry instead of re-ingesting or staging it in the worker database`,
    )
  }
}
