// Merge freshly computed compact enrichment with an existing published row
// without replacing richer existing dataset results with unavailable/absent
// results from an incomplete run. Pure, version-tolerant and offline-testable.
export function mergeEnrichmentPreservingRicher(existing, computed) {
  if (!computed || typeof computed !== 'object') return existing;
  if (!existing || typeof existing !== 'object') return computed;
  const existingResults = Array.isArray(existing.results) ? existing.results.filter((item) => item && typeof item.dataset_id === 'string') : [];
  const computedResults = Array.isArray(computed.results) ? computed.results.filter((item) => item && typeof item.dataset_id === 'string') : [];
  if (!existingResults.length) return computed;
  const existingById = new Map(existingResults.map((item) => [item.dataset_id, item]));
  const computedById = new Map(computedResults.map((item) => [item.dataset_id, item]));
  const merged = [];
  const seen = new Set();
  let preserved = 0;
  for (const newItem of computedResults) {
    seen.add(newItem.dataset_id);
    const oldItem = existingById.get(newItem.dataset_id);
    if (oldItem && newItem.relation === 'unavailable' && oldItem.relation !== 'unavailable') {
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
  const method = merged.some((item) => item.method === 'boundary') || computed.method === 'boundary'
    ? 'boundary'
    : (existing.method === 'boundary' && preserved > 0 ? 'boundary' : (computed.method || existing.method || 'point'));
  const screeningNote = method === 'boundary' ? (computed.screening_note || null) : (computed.screening_note || existing.screening_note || null);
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
