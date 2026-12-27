const SECRET_KEY = /(?:token|secret|password|passwd|pwd|authorization|cookie|api[_-]?key|private[_-]?key|service[_-]?role|connection[_-]?string)$/i;
const PRIVATE_KEY = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const TOKEN_PATTERNS = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{12,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\boc_sk_[A-Za-z0-9_-]{12,}\b/g,
  /\bst_[A-Za-z0-9_-]{20,}\b/g,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  /\b(?:postgres(?:ql)?|mysql|redis):\/\/[^\s/@]+:[^\s/@]+@/gi,
];
const EMAIL_PATTERN = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const IPV4_PATTERN = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
const SENSITIVE_QUERY = /([?&](?:token|key|apikey|api_key|secret|password|sig|signature|auth)=)[^&#\s]+/gi;
const PLACEHOLDER_EMAIL = /^(?:example|test|user|noreply)@/i;

export function redactString(input) {
  if (input === null || input === undefined) return input;
  let text = String(input);
  text = text.replace(PRIVATE_KEY, '[redacted-private-key]');
  text = text.replace(/(postgres(?:ql)?:\/\/)[^\s/@]+:[^\s/@]+@/gi, '$1[redacted]@');
  for (const pattern of TOKEN_PATTERNS) {
    if (pattern.source.includes('postgres')) continue;
    text = text.replace(pattern, '[redacted-token]');
  }
  text = text.replace(SENSITIVE_QUERY, '$1[redacted]');
  text = text.replace(EMAIL_PATTERN, (match) => (PLACEHOLDER_EMAIL.test(match) ? match : '[redacted-email]'));
  text = text.replace(IPV4_PATTERN, '[redacted-ip]');
  return text;
}

export function redactObject(value, { depth = 0, maxDepth = 8, maxString = 4000, maxArray = 50 } = {}) {
  if (value === null || value === undefined) return value;
  if (depth > maxDepth) return '[truncated]';
  if (typeof value === 'string') return redactString(value).slice(0, maxString);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) {
    const items = value.slice(0, maxArray).map((item) => redactObject(item, { depth: depth + 1, maxDepth, maxString, maxArray }));
    if (value.length > maxArray) items.push(`[truncated ${value.length - maxArray} items]`);
    return items;
  }
  if (typeof value === 'object') {
    const output = {};
    for (const [key, child] of Object.entries(value)) {
      if (SECRET_KEY.test(key)) {
        output[key] = child === null || child === undefined || child === '' ? child : '[redacted]';
      } else {
        output[key] = redactObject(child, { depth: depth + 1, maxDepth, maxString, maxArray });
      }
    }
    return output;
  }
  return String(value);
}

export function findSensitive(value, path = '$', findings = []) {
  if (findings.length > 20) return findings;
  if (value === null || value === undefined) return findings;
  if (typeof value === 'string') {
    const checks = [
      ['private_key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
      ['bearer_token', /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i],
      ['known_token_prefix', /\b(?:sk-|gh[pousr]_|github_pat_|oc_sk_|xox[baprs]-|AIza)[A-Za-z0-9_-]{10,}\b/],
      ['jwt', /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/],
      ['database_credential', /\b(?:postgres(?:ql)?|mysql|redis):\/\/[^\s/@]+:[^\s/@]+@/i],
      ['email', /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i],
      ['raw_ipv4', /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/],
    ];
    for (const [kind, pattern] of checks) {
      if (pattern.test(value)) {
        if (kind === 'email' && PLACEHOLDER_EMAIL.test(value)) continue;
        if (kind === 'raw_ipv4') {
          const matches = value.match(/\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g) || [];
          const placeholder = matches.length > 0 && matches.every((ip) => {
            const [a, b] = ip.split('.').map(Number);
            return (a === 127) || (a === 192 && b === 0 && ip.startsWith('192.0.2.')) || (a === 198 && b === 51 && ip.startsWith('198.51.100.')) || (a === 203 && b === 0 && ip.startsWith('203.0.113.'));
          });
          if (placeholder) continue;
        }
        findings.push({ path, kind });
      }
    }
    return findings;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => findSensitive(item, `${path}[${index}]`, findings));
    return findings;
  }
  if (typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      if (SECRET_KEY.test(key) && typeof child === 'string' && child.length > 0) {
        findings.push({ path: `${path}.${key}`, kind: 'secret_named_field' });
      }
      findSensitive(child, `${path}.${key}`, findings);
    }
  }
  return findings;
}

export function assertPublicSafe(value) {
  const findings = findSensitive(value);
  if (findings.length) {
    const error = new Error(`Public output failed redaction guard: ${findings.slice(0, 5).map((item) => `${item.path}:${item.kind}`).join(', ')}`);
    error.code = 'PUBLIC_EXPOSURE_GUARD';
    throw error;
  }
  return value;
}
