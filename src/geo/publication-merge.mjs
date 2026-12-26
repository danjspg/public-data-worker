// Merge freshly computed compact enrichment with an existing published row
// without replacing richer existing results with unavailable/absent/inferior
// results from an incomplete or coordinate-only run. Pure, version-tolerant
// and offline-testable. Existing boundary-based screening is never downgraded
// to point-only screening.
const RELATION_RANK = Object.freeze({
  unavailable: 0,
  no_match: 1,
  nearby: 2,
  intersects: 3,
});

export function enrichmentRelationRank(result) {
  return RELATION_RANK[result?.relation] ?? 0;
}

export function enrichmentMethodRank(value) {
  return value === 'boundary' ? 2 : value === 'point' ? 1 : 0;
}

function resultMethod(result, fallback) {
  return result?.method === 'boundary' || result?.method === 'point' ? result.method : fallback;
}

export function mergeEnrichmentPreservingRicher(existing, computed) {
  if (!computed || typeof computed !== 'object') return existing;
  if (!existing || typeof existing !== 'object') return computed;
  const existingResults = Array.isArray(existing.results) ? existing.results.filter((item) => item && typeof item.dataset_id === 'string') : [];
  const computedResults = Array.isArray(computed.results) ? computed.results.filter((item) => item && typeof item.dataset_id === 'string') : [];
  if (!existingResults.length) return computed;
  const existingMethod = existing.method === 'boundary' ? 'boundary' : (existing.method === 'point' ? 'point' : null);
  const computedMethod = computed.method === 'boundary' ? 'boundary' : (computed.method === 'point' ? 'point' : null);
  const existingById = new Map(existingResults.map((item) => [item.dataset_id, item]));
  const computedById = new Map(computedResults.map((item) => [item.dataset_id, item]));
  const merged = [];
  const seen = new Set();
  let preserved = 0;
  for (const newItem of computedResults) {
    seen.add(newItem.dataset_id);
    const oldItem = existingById.get(newItem.dataset_id);
    const newRank = enrichmentRelationRank(newItem);
    const oldRank = oldItem ? enrichmentRelationRank(oldItem) : -1;
    const methodDowngrade = existingMethod === 'boundary' && computedMethod === 'point';
    if (oldItem && (methodDowngrade || oldRank > newRank)) {
      merged.push(oldItem);
      preserved += 1;
    } else {
      merged.push(newItem);
    }
  }
  for (const oldItem of existingResults) {
    if (seen.has(oldItem.dataset_id)) continue;
    merged.push(oldItem);
    preserved += 1;
  }
  const method = enrichmentMethodRank(existingMethod) > enrichmentMethodRank(computedMethod)
    ? existingMethod
    : (merged.some((item) => resultMethod(item, null) === 'boundary') || computedMethod === 'boundary'
      ? 'boundary'
      : (computedMethod || existingMethod || 'point'));
  const screeningNote = method === 'boundary' ? (computedMethod === 'boundary' ? (computed.screening_note || null) : null) : (computed.screening_note || existing.screening_note || null);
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
