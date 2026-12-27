// Shared source-access policy for planning description repairs.
// Agile API access is explicitly blocked at the provider. Park affected work as
// recoverable source_blocked rows; never retry futile requests or mark them
// completed/abandoned. Council-list sources (for example Wexford PDFs) remain
// independent and continue to run while Agile is blocked.
export const AGILE_SOURCE_BLOCKED_ERROR = 'source_blocked:agile_http_403';
export const AGILE_DESCRIPTION_AUTHORITIES = Object.freeze(['CORKCOCO', 'CORKCITY', 'DLR', 'FINGAL']);
export const SPECIAL_DESCRIPTION_AUTHORITIES = Object.freeze(['DLR', 'FINGAL', 'WEXFORD']);
export const AGILE_SPECIAL_AUTHORITIES = Object.freeze(['DLR', 'FINGAL']);

export function isSourceBlockedMessage(message) {
  return /^source_blocked:/.test(String(message || ''));
}

export function agileAccessBlocked(env = process.env) {
  return env.AGILE_ACCESS_BLOCKED === 'true';
}

export function descriptionClaimableSql(alias = '') {
  const prefix = alias ? `${alias}.` : '';
  return `coalesce(${prefix}last_error,'') not like 'source_blocked:%'`;
}
