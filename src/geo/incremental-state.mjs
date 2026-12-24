// Pure guard/checkpoint helpers for bounded incremental on-demand refresh of
// newly added or amended planning applications.
import { assertPublicationEnvironment } from './precompute-guard.mjs';

export const INCREMENTAL_MAX_LIMIT = 500;
export const INCREMENTAL_PREVIEW_DEFAULT_LIMIT = 5;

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
    return { publish: true, limit: numeric, since: providedSince, restart: false };
  }
  const numeric = Number(limit) > 0 ? Number(limit) : INCREMENTAL_PREVIEW_DEFAULT_LIMIT;
  if (!Number.isInteger(numeric) || numeric < 1) throw new Error('invalid_incremental_preview_limit');
  return { publish: false, limit: Math.min(numeric, INCREMENTAL_MAX_LIMIT), since: providedSince };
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
    version: 1,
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
