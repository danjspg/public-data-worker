// Keep the bounded official Cork County weekly lifecycle window independent
// from the small per-run registration/decision fetch window. Lifecycle
// observations are needed for every publication inside the official cutoff:
// applications registered weeks ago can still be decided or invalidated by a
// later weekly alert, and older registration rows are required to verify
// currently active applications.
export const CORK_MAPALERTS_LIFECYCLE_DOCUMENT_DEFAULT = 20;
export const CORK_MAPALERTS_LIFECYCLE_DOCUMENT_MAX = 40;

export function selectCorkMapalertsLifecycleDocuments(
  documents,
  rawLimit = process.env.CORK_MAPALERTS_LIFECYCLE_DOCUMENT_LIMIT
) {
  if (!Array.isArray(documents)) return [];
  const parsed = Number(rawLimit);
  const limit = Number.isInteger(parsed) && parsed > 0
    ? Math.min(parsed, CORK_MAPALERTS_LIFECYCLE_DOCUMENT_MAX)
    : CORK_MAPALERTS_LIFECYCLE_DOCUMENT_DEFAULT;
  return documents.slice(0, limit);
}
