// Pure guard/checkpoint helpers for bounded incremental on-demand refresh of
// newly added or amended planning applications, plus bounded reconciliation of
// boundary availability and backlog coverage gaps.
import { assertPublicationEnvironment } from './precompute-guard.mjs';

export const INCREMENTAL_MAX_LIMIT = 500;
export const INCREMENTAL_PREVIEW_DEFAULT_LIMIT = 5;
// Authorised scope: applications registered on or after 1 January 2024.
// Pre-2024 applications are explicitly excluded. No upper year bound is used
// so the daily pipeline continues into 2027+ without annual code changes.
export const MIN_INCREMENTAL_REGISTRATION_DATE = '2024-01-01';
export const INCREMENTAL_SCOPE = 'registration_date>=2024-01-01';
export const RECONCILE_POINT_ROWS_KEY = 'geo:precompute:incremental:reconcile-point-rows';
export const RECONCILE_GAP_SWEEP_KEY = 'geo:precompute:incremental:reconcile-gaps';
export const RECONCILE_PROVENANCE_KEY = 'geo:precompute:incremental:reconcile-provenance';

function isoOrThrow(value, field) {
  if (!value) return null;
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new Error(`invalid_${field}:${String(value).slice(0, 40)}`);
  return new Date(time).toISOString();
}

export function normalizeIncrementalPlan({
  publish = false,
  limit = 0,
  since = '',
  env = process.env,
  now = new Date(),
} = {}) {
  assertPublicationEnvironment({ publish, mode: 'incremental', env });
  const providedSince = isoOrThrow(String(since || '').trim() || null, 'since');
  if (publish) {
    if (!env.WORKER_DATABASE_URL) throw new Error('incremental_publication_requires_worker_checkpoint');
    if (limit === null || limit === undefined || String(limit).trim() === '' || Number(limit) <= 0) {
      throw new Error('incremental_limit_required:explicit_positive_integer_required');
    }
    const numeric = Number(limit);
    if (!Number.isInteger(numeric) || numeric < 1) throw new Error('incremental_limit_required:explicit_positive_integer_required');
    if (numeric > INCREMENTAL_MAX_LIMIT) throw new Error(`incremental_limit_exceeded:max_${INCREMENTAL_MAX_LIMIT}`);
    return { publish: true, limit: numeric, since: providedSince, restart: false, minRegistrationDate: MIN_INCREMENTAL_REGISTRATION_DATE };
  }
  const numeric = Number(limit) > 0 ? Number(limit) : INCREMENTAL_PREVIEW_DEFAULT_LIMIT;
  if (!Number.isInteger(numeric) || numeric < 1) throw new Error('invalid_incremental_preview_limit');
  return { publish: false, limit: Math.min(numeric, INCREMENTAL_MAX_LIMIT), since: providedSince, minRegistrationDate: MIN_INCREMENTAL_REGISTRATION_DATE };
}

export function resolveIncrementalCursor(existing, {
  manifestHash,
  since = null,
  restart = false,
  lookbackHours = 24,
  now = new Date(),
} = {}) {
  if (restart || !existing?.cursor || !existing.cursor.last_updated_at) {
    const startTime = since ? Date.parse(since) : NaN;
    const start = Number.isFinite(startTime)
      ? new Date(startTime).toISOString()
      : new Date(now.getTime() - Math.max(1, Number(lookbackHours) || 24) * 3_600_000).toISOString();
    return {
      resume: false,
      lastUpdatedAt: null,
      lastId: null,
      initialSince: start,
      processedTotal: 0,
      manifestHash,
    };
  }
  const cursor = existing.cursor;
  if (existing.last_status === 'in_progress' && cursor.manifest_hash && cursor.manifest_hash !== manifestHash) {
    throw new Error('incremental_checkpoint_manifest_mismatch:use_restart');
  }
  if (cursor.scope && cursor.scope !== INCREMENTAL_SCOPE) {
    throw new Error('incremental_checkpoint_scope_mismatch:use_restart');
  }
  if (!cursor.last_updated_at || !cursor.last_id) {
    throw new Error('incremental_checkpoint_invalid:use_restart');
  }
  return {
    resume: true,
    lastUpdatedAt: cursor.last_updated_at,
    lastId: cursor.last_id,
    initialSince: cursor.initial_since || since || new Date(now.getTime() - Math.max(1, Number(lookbackHours) || 24) * 3_600_000).toISOString(),
    processedTotal: Number(cursor.processed_total || 0),
    manifestHash,
  };
}

export function combineIncrementalApplicationPages(sameTimestampRows = [], newerRows = [], limit = 10) {
  const max = Math.max(0, Number(limit) || 0);
  return [...sameTimestampRows, ...newerRows].slice(0, max);
}

export function advanceIncrementalCursor(cursor, targets = []) {
  const last = Array.isArray(targets) && targets.length ? targets[targets.length - 1] : null;
  if (!last) return { ...cursor };
  return {
    ...cursor,
    lastUpdatedAt: last.updated_at,
    lastId: last.id,
    processedTotal: Number(cursor.processedTotal || 0) + targets.length,
  };
}

export function buildIncrementalCursor({
  manifestHash,
  manifest,
  lastUpdatedAt,
  lastId,
  initialSince,
  processedTotal,
  completed = false,
  now = new Date().toISOString(),
}) {
  return {
    version: 2,
    scope: INCREMENTAL_SCOPE,
    min_registration_date: MIN_INCREMENTAL_REGISTRATION_DATE,
    manifest_hash: manifestHash,
    dataset_manifest: manifest,
    last_updated_at: lastUpdatedAt,
    last_id: lastId,
    initial_since: initialSince,
    processed_total: processedTotal,
    updated_at: now,
    ...(completed ? { completed_at: now } : {}),
  };
}

export function existingEnrichmentManifestHash(existing) {
  const versions = existing?.dataset_versions;
  if (!versions || typeof versions !== 'object' || Array.isArray(versions)) return null;
  return typeof versions.manifest_hash === 'string' && versions.manifest_hash ? versions.manifest_hash : null;
}

export function existingEnrichmentMethod(existing) {
  if (existing?.method === 'boundary' || existing?.method === 'point') return existing.method;
  const nested = existing?.enrichment?.method;
  return nested === 'boundary' || nested === 'point' ? nested : null;
}

// Avoid repeatedly processing unchanged applications. A target is recomputed
// when there is no existing row, when canonical boundary coverage has become
// available for a previously point-only row, when the source dataset manifest
// changed, or when the application itself was updated after enrichment.
export function shouldRecomputeIncrementalTarget({
  existing = null,
  targetUpdatedAt = null,
  manifestHash = null,
  hasBoundary = false,
  enforceManifest = true,
} = {}) {
  if (!existing) return { recompute: true, reason: 'missing_enrichment' };
  const existingMethod = existingEnrichmentMethod(existing);
  if (hasBoundary && existingMethod !== 'boundary') {
    return { recompute: true, reason: 'canonical_boundary_available' };
  }
  const existingManifest = existingEnrichmentManifestHash(existing);
  if (enforceManifest && existingManifest && manifestHash && existingManifest !== manifestHash) {
    return { recompute: true, reason: 'source_manifest_changed' };
  }
  const existingAt = Date.parse(existing.updated_at || existing.computed_at || '');
  const targetAt = Date.parse(targetUpdatedAt || '');
  if (Number.isFinite(existingAt) && Number.isFinite(targetAt) && targetAt > existingAt) {
    return { recompute: true, reason: 'application_updated' };
  }
  return { recompute: false, reason: 'unchanged' };
}

// Coverage-gap sweep only fills missing rows and upgrades point-only rows
// when a canonical boundary is now available. Existing rows are otherwise left
// to the changed-application cursor so a large updated_at backlog cannot starve
// genuine coverage gaps.
export function shouldReconcileGapTarget({ existing = null, hasBoundary = false } = {}) {
  if (!existing) return { recompute: true, reason: 'missing_enrichment' };
  const existingMethod = existingEnrichmentMethod(existing);
  if (hasBoundary && existingMethod !== 'boundary') {
    return { recompute: true, reason: 'canonical_boundary_available' };
  }
  return { recompute: false, reason: 'gap_sweep_existing' };
}

export function isEligibleIncrementalTarget(target, hasBoundary = false) {
  const hasCoordinates = target?.grid_easting !== null && target?.grid_easting !== undefined
    && target?.grid_northing !== null && target?.grid_northing !== undefined
    && Number.isFinite(Number(target.grid_easting)) && Number.isFinite(Number(target.grid_northing));
  return Boolean(hasBoundary || hasCoordinates);
}

export function resolveReconcileCursor(existing, { restart = false, key = null } = {}) {
  if (restart || !existing?.cursor) return { resume: false, cursor: {}, completed: false, key };
  return { resume: true, cursor: existing.cursor || {}, completed: Boolean(existing.cursor.completed_at), key };
}

export function buildPointRowReconcileCursor({
  lastUpdatedAt = null,
  lastApplicationId = null,
  scanned = 0,
  processed = 0,
  completed = false,
  now = new Date().toISOString(),
}) {
  return {
    version: 1,
    scope: INCREMENTAL_SCOPE,
    last_updated_at: lastUpdatedAt,
    last_application_id: lastApplicationId,
    scanned_total: scanned,
    processed_total: processed,
    updated_at: now,
    ...(completed ? { completed_at: now } : {}),
  };
}

export function buildGapSweepCursor({
  lastRegistrationDate = null,
  lastId = null,
  scanned = 0,
  processed = 0,
  sweepsCompleted = 0,
  completed = false,
  now = new Date().toISOString(),
}) {
  return {
    version: 1,
    scope: INCREMENTAL_SCOPE,
    last_registration_date: lastRegistrationDate,
    last_id: lastId,
    scanned_total: scanned,
    processed_total: processed,
    sweeps_completed: sweepsCompleted,
    updated_at: now,
    ...(completed ? { completed_at: now } : {}),
  };
}

export function buildProvenanceReconcileCursor({
  lastApplicationId = null,
  scanned = 0,
  processed = 0,
  completed = false,
  now = new Date().toISOString(),
}) {
  return {
    version: 1,
    scope: INCREMENTAL_SCOPE,
    last_application_id: lastApplicationId,
    scanned_total: scanned,
    processed_total: processed,
    updated_at: now,
    ...(completed ? { completed_at: now } : {}),
  };
}
