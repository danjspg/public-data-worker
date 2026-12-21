// Source-wide failures must not consume the entire daily queue.
export function isSourceUnavailable(result) {
  return !result?.ok && (['fetch_error','timeout'].includes(result?.reason) || /^http_(403|408|425|429|500|502|503|504)$/.test(result?.reason || ''));
}
export function observeSource(circuits, key, result, threshold = 12) {
  const old = circuits.get(key) || { consecutive: 0, open: false };
  if (old.open) return old;
  const consecutive = isSourceUnavailable(result) ? old.consecutive + 1 : 0;
  const open = consecutive >= threshold || (!result?.ok && ['http_403','http_429'].includes(result?.reason));
  const next = { consecutive, open };
  circuits.set(key, next);
  return next;
}
