// Merge freshly computed compact enrichment with an existing published row
// without replacing richer existing results with unavailable/absent/inferior
// results from an incomplete or coordinate-only run. Pure, version-tolerant
// and offline-testable. Existing legitimate boundary-based screening is never
// downgraded to point-only screening, while an upgrade from point to boundary
// replaces the point-basis screening items with freshly computed boundary items.
const RELATION_RANK = Object.freeze({
  unavailable: 0,
  no_match: 1,
  nearby: 2,
  intersects: 3,
});

// previous_planning_applications is a cross-reference/history dataset rather
// than a geometric constraint layer. Its own method must never decide the
// top-level screening basis of the enrichment record.
const NON_SCREENING_METHOD_DATASETS = new Set(['previous_planning_applications']);

export function enrichmentRelationRank(result) {
  return RELATION_RANK[result?.relation] ?? 0;
}

export function enrichmentMethodRank(value) {
  return value === 'boundary' ? 2 : value === 'point' ? 1 : 0;
}

function normalizedMethod(value) {
  return value === 'boundary' || value === 'point' ? value : null;
}

/**
 * Derives the actual screening basis from per-dataset result methods. This is
 * deliberately independent of the stored top-level method, which may lag a
 * deactivated boundary or have been misclassified by an earlier merge.
 */
export function enrichmentScreeningMethod(enrichment) {
  if (!enrichment || typeof enrichment !== 'object') return null;
  const results = Array.isArray(enrichment.results) ? enrichment.results : [];
  let hasBoundary = false;
  let hasPoint = false;
  for (const item of results) {
    if (!item || typeof item !== 'object') continue;
    if (NON_SCREENING_METHOD_DATASETS.has(item.dataset_id)) continue;
    const method = normalizedMethod(item.method);
    if (!method) continue;
    if (item.relation === 'unavailable') continue;
    if (method === 'boundary') hasBoundary = true;
    else hasPoint = true;
  }
  if (hasBoundary && !hasPoint) return 'boundary';
  if (hasPoint) return 'point';
  return normalizedMethod(enrichment.method);
}

export function mergeEnrichmentPreservingRicher(existing, computed) {
  if (!computed || typeof computed !== 'object') return existing;
  if (!existing || typeof existing !== 'object') return computed;
  const existingResults = Array.isArray(existing.results) ? existing.results.filter((item) => item && typeof item.dataset_id === 'string') : [];
  const computedResults = Array.isArray(computed.results) ? computed.results.filter((item) => item && typeof item.dataset_id === 'string') : [];
  if (!existingResults.length) return computed;
  const existingMethod = enrichmentScreeningMethod(existing) ?? normalizedMethod(existing.method);
  const computedMethod = enrichmentScreeningMethod(computed) ?? normalizedMethod(computed.method);
  const existingById = new Map(existingResults.map((item) => [item.dataset_id, item]));
  const computedById = new Map(computedResults.map((item) => [item.dataset_id, item]));
  const merged = [];
  const seen = new Set();
  let preserved = 0;
  const methodDowngrade = existingMethod === 'boundary' && computedMethod === 'point';
  const methodUpgrade = existingMethod === 'point' && computedMethod === 'boundary';
  for (const newItem of computedResults) {
    seen.add(newItem.dataset_id);
    const oldItem = existingById.get(newItem.dataset_id);
    const newRank = enrichmentRelationRank(newItem);
    const oldRank = oldItem ? enrichmentRelationRank(oldItem) : -1;
    if (oldItem && (methodDowngrade || (!methodUpgrade && oldRank > newRank))) {
      merged.push(oldItem);
      preserved += 1;
    } else {
      merged.push(newItem);
    }
  }
  for (const oldItem of existingResults) {
    if (seen.has(oldItem.dataset_id)) continue;
    if (methodUpgrade) continue;
    merged.push(oldItem);
    preserved += 1;
  }
  const inferredMethod = enrichmentScreeningMethod({ results: merged });
  const method = (methodDowngrade || methodUpgrade)
    ? 'boundary'
    : (inferredMethod || computedMethod || existingMethod || 'point');
  const screeningNote = method === 'boundary'
    ? (computedMethod === 'boundary' ? (computed.screening_note || null) : null)
    : (computed.screening_note || existing.screening_note || null);
  return {
    ...computed,
    method,
    ...(screeningNote ? { screening_note: screeningNote } : {}),
    results: merged,
    _merge: { preserved_existing_results: preserved },
  };
}

export function stripInternalMergeMeta(enrichment) {
  if (!enrichment || typeof enrichment !== 'object' || !('_merge' in enrichment)) return enrichment;
  const { _merge, ...rest } = enrichment;
  return rest;
}
