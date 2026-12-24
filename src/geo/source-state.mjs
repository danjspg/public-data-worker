// Pure source fingerprint comparison helpers for the lightweight refresh
// framework (kept dependency-free for offline tests).
export function compareSourceState(previousFingerprint, version) {
  if (!previousFingerprint) return 'new';
  if (previousFingerprint !== version.fingerprint) return 'changed';
  return 'unchanged';
}
