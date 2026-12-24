// Pure source fingerprint state helpers for the lightweight refresh framework.
// Observed source fingerprints are tracked separately from successfully
// published fingerprints so failed/partial refreshes remain outstanding.
export function normalizeSourceCheckpoint(cursor) {
  if (!cursor || typeof cursor !== 'object') return { observed: null, published: null };
  const observed = cursor.observed && typeof cursor.observed === 'object'
    ? cursor.observed
    : (typeof cursor.fingerprint === 'string'
      ? {
          fingerprint: cursor.fingerprint,
          source_count: cursor.source_count ?? null,
          source_version: cursor.source_version ?? null,
          checked_at: cursor.checked_at ?? null,
          last_changed_at: cursor.last_changed_at ?? null,
        }
      : null);
  const published = cursor.published && typeof cursor.published === 'object' ? cursor.published : null;
  return { observed, published };
}

export function evaluateSourceState(previousCursor, version) {
  const { observed, published } = normalizeSourceCheckpoint(previousCursor);
  const matchesPublished = Boolean(published?.fingerprint && published.fingerprint === version.fingerprint);
  const observedMatchesCurrent = Boolean(observed?.fingerprint && observed.fingerprint === version.fingerprint);
  let status;
  if (!published) status = 'new';
  else if (!matchesPublished) status = observedMatchesCurrent ? 'pending_publication' : 'changed';
  else status = 'unchanged';
  return {
    status,
    matches_published: matchesPublished,
    observed_matches_current: observedMatchesCurrent,
    pending_publication: !matchesPublished,
  };
}

export function buildObservedCheckpoint(previousCursor, version, now = new Date().toISOString()) {
  const { observed, published } = normalizeSourceCheckpoint(previousCursor);
  const { observed_matches_current: sameObserved } = evaluateSourceState(previousCursor, version);
  return {
    observed: {
      fingerprint: version.fingerprint,
      source_count: Number(version.count ?? 0),
      source_version: version.sourceVersion || null,
      first_seen_at: sameObserved && observed?.first_seen_at ? observed.first_seen_at : now,
      checked_at: now,
      last_changed_at: sameObserved && observed?.last_changed_at ? observed.last_changed_at : now,
    },
    published: published || null,
    pending_publication: published?.fingerprint !== version.fingerprint,
    updated_at: now,
  };
}

export function buildPublishedCheckpoint(previousCursor, snapshot, now = new Date().toISOString(), extra = {}) {
  const { observed, published } = normalizeSourceCheckpoint(previousCursor);
  const fingerprint = snapshot?.source_fingerprint || snapshot?.sourceFingerprint || null;
  if (!fingerprint) throw new Error('published_checkpoint_requires_source_fingerprint');
  const nextPublished = {
    fingerprint,
    source_version: snapshot?.source_version || snapshot?.sourceVersion || null,
    snapshot_id: snapshot?.snapshot_id || snapshot?.snapshotId || null,
    content_hash: snapshot?.content_hash || snapshot?.contentHash || null,
    source_count: Number(snapshot?.source_feature_count ?? snapshot?.source_count ?? 0),
    published_at: now,
    ...extra,
  };
  return {
    observed: observed || {
      fingerprint,
      source_count: nextPublished.source_count,
      source_version: nextPublished.source_version,
      first_seen_at: now,
      checked_at: now,
      last_changed_at: now,
    },
    published: nextPublished,
    pending_publication: Boolean(observed?.fingerprint && observed.fingerprint !== fingerprint),
    updated_at: now,
  };
}

// Backwards-compatible helper used by existing callers/tests.
export function compareSourceState(previousFingerprintOrCursor, version) {
  if (typeof previousFingerprintOrCursor === 'string') {
    if (!previousFingerprintOrCursor) return 'new';
    return previousFingerprintOrCursor === version.fingerprint ? 'unchanged' : 'changed';
  }
  return evaluateSourceState(previousFingerprintOrCursor, version).status;
}
