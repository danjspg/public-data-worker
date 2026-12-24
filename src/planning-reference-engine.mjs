// Deterministic planning-reference extraction and validation.
//
// This module intentionally has no network, database, model or framework
// dependency. It is shared by the national backfill runner, incremental
// ingestion hooks, publication/reconciliation scripts and offline tests.
// A reference is only published after explicit text, authority, chronology,
// location and recorded-decision checks all pass.

export const REFERENCE_ENGINE_VERSION = "explicit_reference_engine_v2"
export const REFERENCE_MANAGED_BY = "explicit_reference_engine_v2"

export const EXPLICIT_RELATION_TYPES = Object.freeze([
  "explicit_prior_permission",
  "amendment",
  "revised_development",
  "resubmission",
  "extension_of_duration",
  "retention",
  "subsequent_phase",
  "condition_compliance",
])

export const STRONG_INFERRED_RELATION_TYPES = Object.freeze([
  "inferred_resubmission",
  "inferred_amendment",
  "inferred_revised_development",
  "inferred_extension_of_duration",
  "inferred_subsequent_phase",
  "inferred_related_application",
  "likely_resubmission",
])

export const RELATIONSHIP_EVIDENCE_CLASSES = Object.freeze({
  explicit: "explicit_relationship",
  strongInferred: "strong_inferred_relationship",
  possible: "possible_relationship",
})

const AUTHORITIES = [
  { code: "CORKCOCO", aliases: ["cork county council", "cork county", "cork coco"] },
  { code: "CORKCITY", aliases: ["cork city council", "cork city", "cork city coco"] },
  { code: "DUBLINCITY", aliases: ["dublin city council", "dublin city", "dublin city coco"] },
  { code: "FINGAL", aliases: ["fingal county council", "fingal"] },
  { code: "SOUTHDUBLIN", aliases: ["south dublin county council", "south dublin", "sdcc"] },
  { code: "DLR", aliases: ["dun laoghaire rathdown county council", "dun laoghaire rathdown", "dlr", "dlrcc"] },
  { code: "KILDARE", aliases: ["kildare county council", "kildare"] },
  { code: "GALWAYCOCO", aliases: ["galway county council", "galway county"] },
  { code: "GALWAYCITY", aliases: ["galway city council", "galway city"] },
  { code: "MEATH", aliases: ["meath county council", "meath"] },
  { code: "WICKLOW", aliases: ["wicklow county council", "wicklow"] },
  { code: "LIMERICK", aliases: ["limerick city and county council", "limerick county council", "limerick city council", "limerick"] },
  { code: "WATERFORD", aliases: ["waterford city and county council", "waterford county council", "waterford city council", "waterford"] },
  { code: "DONEGAL", aliases: ["donegal county council", "donegal"] },
  { code: "WEXFORD", aliases: ["wexford county council", "wexford"] },
  { code: "TIPPERARY", aliases: ["tipperary county council", "tipperary"] },
  { code: "KERRY", aliases: ["kerry county council", "kerry"] },
  { code: "MAYO", aliases: ["mayo county council", "mayo"] },
  { code: "CLARE", aliases: ["clare county council", "clare"] },
  { code: "LOUTH", aliases: ["louth county council", "louth"] },
  { code: "LAOIS", aliases: ["laois county council", "laois"] },
  { code: "KILKENNY", aliases: ["kilkenny county council", "kilkenny"] },
  { code: "OFFALY", aliases: ["offaly county council", "offaly"] },
  { code: "CAVAN", aliases: ["cavan county council", "cavan"] },
  { code: "ROSCOMMON", aliases: ["roscommon county council", "roscommon"] },
  { code: "WESTMEATH", aliases: ["westmeath county council", "westmeath"] },
  { code: "MONAGHAN", aliases: ["monaghan county council", "monaghan"] },
  { code: "SLIGO", aliases: ["sligo county council", "sligo"] },
  { code: "CARLOW", aliases: ["carlow county council", "carlow"] },
  { code: "LONGFORD", aliases: ["longford county council", "longford"] },
  { code: "LEITRIM", aliases: ["leitrim county council", "leitrim"] },
]

export const PLANNING_AUTHORITY_CODES = Object.freeze(AUTHORITIES.map((authority) => authority.code))

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

function aliasPattern(alias) {
  return alias.split(/[\s-]+/).filter(Boolean).map(escapeRegExp).join("[\\s\\-]+")
}

const AUTHORITY_PATTERNS = AUTHORITIES.map((authority) => ({
  code: authority.code,
  regex: new RegExp(
    `\\b(?:${authority.aliases
      .slice()
      .sort((left, right) => right.length - left.length)
      .map(aliasPattern)
      .join("|")})\\b`,
    "gi"
  ),
}))

export function normalisePlanningReference(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "")
}

function splitReferenceSegments(raw) {
  return String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/[–—]/g, "-")
    .split(/[\s/.\-]+/)
    .filter(Boolean)
}

function padApplicationSegment(segment) {
  if (!/^\d+$/.test(segment)) return segment
  if (segment.length >= 4) return segment
  return segment.padStart(4, "0")
}

function stripLeadingZeros(segment) {
  if (!/^\d+$/.test(segment)) return segment
  const stripped = segment.replace(/^0+(?=\d)/, "")
  return stripped || "0"
}

// Raw reference shapes used only for authority-scoped indexed lookups. The
// resolver always re-normalises and counts matching database candidates; an
// alias never bypasses uniqueness, chronology or location checks.
export function referenceLookupValues(raw) {
  const original = String(raw ?? "").trim().toUpperCase().replace(/[–—]/g, "-")
  const values = new Set([original, normalisePlanningReference(original)])
  if (!original) return []
  const compact = original.replace(/\s+/g, "")
  values.add(compact)
  values.add(compact.replace(/-/g, "/"))
  values.add(compact.replace(/\./g, "/"))
  values.add(compact.replace(/\//g, ""))
  if (/\/WEB$/i.test(compact)) values.add(compact.replace(/\/WEB$/i, ""))
  else if (!/[*%/\\]/i.test(compact)) values.add(`${compact}/WEB`)

  const segments = splitReferenceSegments(compact)
  if (segments.length >= 2) {
    const trimmed = segments.map(stripLeadingZeros)
    const isYearLast = segments.length === 2 && /^\d{1,2}$/.test(segments[1]) && /^\d{3,}$/.test(segments[0])
    const addParts = (parts) => {
      values.add(parts.join("/"))
      values.add(parts.join(""))
      if (/WEB/i.test(parts[parts.length - 1] || "")) {
        values.add(parts.slice(0, -1).join("/"))
      } else if (!/[*%/\\]/i.test(parts.join("/"))) {
        values.add(`${parts.join("/")}/WEB`)
      }
    }
    addParts(trimmed)
    for (const width of [4, 5, 6]) {
      const padded = segments.map((segment, index) => {
        const target = isYearLast ? index === 0 : index === segments.length - 1
        return target && /^\d+$/.test(segment) ? segment.padStart(width, "0") : segment
      })
      addParts(padded)
    }
  }
  if (/^\d{5,8}$/.test(segments[0] || "")) {
    const digits = segments[0]
    // Separated and concatenated forms such as 24/6418 <-> 246418.
    for (const yearLength of [2, 4]) {
      if (digits.length <= yearLength + 1) continue
      const year = digits.slice(0, yearLength)
      const number = digits.slice(yearLength)
      values.add(`${year}/${number}`)
      values.add(`${year}/${padApplicationSegment(number)}`)
    }
  }
  return [...values].map((value) => value.trim()).filter(Boolean)
}

export function referenceLookupNormalisations(raw) {
  const values = new Set()
  for (const value of referenceLookupValues(raw)) {
    const normalised = normalisePlanningReference(value)
    if (normalised) values.add(normalised)
  }
  const rawNormalised = normalisePlanningReference(raw)
  if (rawNormalised) {
    values.add(rawNormalised)
    if (rawNormalised.length > 4 && rawNormalised.endsWith("WEB")) {
      values.add(rawNormalised.slice(0, -3))
    } else if (rawNormalised.length > 4) {
      values.add(`${rawNormalised}WEB`)
    }
  }
  return [...values]
}

const TOKEN_BODY =
  "(?:[A-Z]{1,7}[\\/.\\-]?)?\\d{1,8}[A-Z0-9]{0,3}(?:[ \\t]*[\\/.\\-–—][ \\t]*[A-Z0-9]{1,8}){0,3}"
function hasReferenceTokenBoundary(text, start, end) {
  const before = start > 0 ? text[start - 1] : ""
  const after = end < text.length ? text[end] : ""
  const rejectBefore = /[A-Za-z0-9\/\-–—]/.test(before) || (
    before === "." && start > 1 && /[A-Za-z0-9]/.test(text[start - 2])
  )
  const rejectAfter = /[A-Za-z0-9\/\-–—]/.test(after) || (
    after === "." && end + 1 < text.length && /[A-Za-z0-9]/.test(text[end + 1])
  )
  return !rejectBefore && !rejectAfter
}

const REFERENCE_LABEL = [
  "(?:planning\\s+)?register\\s+(?:references?|refs?|numbers?|nos?)\\.?",
  "plan(?:ning)?\\s+(?:permission\\s+)?(?:references?|refs?)(?:\\s+(?:nos?|numbers?))?\\.?",
  "plan(?:ning)?\\s+code\\.?",
  "pl\\.?\\s+(?:references?|refs?)(?:\\s+(?:nos?|numbers?))?\\.?",
  "reg(?:istration)?\\.?\\s+(?:references?|refs?)(?:\\s+(?:nos?|numbers?))?\\.?",
  "reg(?:istration)?\\.?\\s*(?:nos?|numbers?)\\.?",
  "references?|refs?(?:\\s+(?:nos?|numbers?))?\\.?",
  "p\\.?\\s*a\\.?\\s*(?:references?|refs?|nos?|numbers?)\\.?",
  "file\\s*(?:references?|refs?|nos?|numbers?)\\.?",
  "application\\s*(?:references?|refs?|nos?|numbers?)\\.?",
  "council\\s*(?:references?|refs?|nos?|numbers?)\\.?",
].join("|")

const LABELLED_REFERENCE_RE = new RegExp(
  `\\b(${REFERENCE_LABEL})\\s*[:#.\\-]?\\s*(?:\\(?\\s*(?:nos?\\.?|numbers?|no\\.?)\\s*[:#.)]?\\s*)?(${TOKEN_BODY})`,
  "gi"
)

const CONNECTOR_REFERENCE_RE = new RegExp(
  `\\b(?:permitted|approved|granted|refused|withdrawn|invalidated|revalidated|decided|determined)\\b[^.;]{0,90}?\\b(?:under|by|pursuant\\s+to)\\s+(?:(?:the|a|an)\\s+)?(?:(?:planning|previous|original|existing|said|prior)\\s+){0,3}(?:(?:permission|application|consent|approval)\\s+)?(?:(?:registered\\s+)?(?:ref(?:erence)?|no|number)\\.?\\s*[:#]?\\s*)?(${TOKEN_BODY})`,
  "gi"
)

const DIRECT_REFERENCE_RE = new RegExp(
  `\\b(?:permission|application|consent|approval|development|scheme|resubmission|amendment|revision|extension|retention|phase|condition|grant|decision|permit)\\b(?:\\s+(?:planning|previously|original|existing|said|prior|reference|ref\\.?|no\\.?|number|nos\\.?|under|by|granted|permitted|approved)){0,6}\\s*[:#]?\\s*(${TOKEN_BODY})`,
  "gi"
)

const LIST_CONTINUATION_RE = new RegExp(
  `^\\s*(?:,|;|&|\\+|\\band\\b)\\s*(?:and\\s+)?(?:nos?\\.?\\s*)?(?:(?:(?:planning\\s+)?(?:register\\s+)?(?:references?|refs?)|refs?|nos?|numbers?)\\s*(?:nos?\\.?\\s*)?)?(${TOKEN_BODY})`,
  "i"
)

const APPEAL_REFERENCE_RE = /^(?:ABP|AP|AC|AO)[-_ ]?\d{2,}/i
const PLANNING_APPEAL_REFERENCE_RE = /^PL\d{1,2}[A-Z]?\.\d{5,6}$/i
const DATE_SHAPE_RE = /^\d{1,2}[\/.\-]\d{1,2}[\/.\-](?:19|20)\d{2}$/
const BARE_YEAR_RE = /^(?:19|20)\d{2}$/
const EIRCODE_ROUTING_RE = /^[A-Z]\d{2}[A-Z0-9]{1}$/

export function isAppealReference(raw) {
  const value = String(raw ?? "").trim()
  return APPEAL_REFERENCE_RE.test(value) || PLANNING_APPEAL_REFERENCE_RE.test(value)
}

export function isValidPlanningReference(raw) {
  const value = String(raw ?? "").trim().replace(/\s+/g, "").replace(/[–—]/g, "-")
  if (!value || !/\d/.test(value)) return false
  if (isAppealReference(value)) return false
  if (DATE_SHAPE_RE.test(value) || BARE_YEAR_RE.test(value)) return false
  const normalised = normalisePlanningReference(value)
  if (normalised.length < 3) return false
  const digits = value.replace(/\D/g, "")
  if (digits.length < 2) return false
  const hasSeparator = /[\/.\-]/.test(value)
  const hasLetters = /[A-Z]/i.test(value)
  // A bare routing key or short numeric fragment is not a planning reference.
  if (!hasSeparator && EIRCODE_ROUTING_RE.test(value.toUpperCase())) return false
  if (!hasSeparator && /^[A-Z]+\d+[A-Z]?$/i.test(value) && digits.length < 4) return false
  if (!hasSeparator && !hasLetters && digits.length < 5) return false
  if (!hasSeparator && BARE_YEAR_RE.test(digits)) return false
  if (hasSeparator && !hasLetters && /^\d{1,3}\.\d{1,2}$/.test(value)) return false
  if (hasSeparator && digits.length < 3) return false
  // Slash-separated date fragments such as 12/03/24 are still dates.
  const segments = value.split(/[\/.\-]/)
  if (segments.length === 3) {
    const day = Number(segments[0])
    const month = Number(segments[1])
    const year = Number(segments[2])
    if (
      Number.isInteger(day) && Number.isInteger(month) && Number.isInteger(year) &&
      day >= 1 && day <= 31 && month >= 1 && month <= 12 &&
      (year >= 1900 && year <= 2099 || segments[2].length === 2 && year >= 0 && year <= 99)
    ) {
      return false
    }
  }
  return true
}

function findAuthorityHint(text, start, end) {
  const windowStart = Math.max(0, start - 170)
  const windowEnd = Math.min(text.length, end + 100)
  const windowText = text.slice(windowStart, windowEnd)
  const matches = []
  for (const authority of AUTHORITY_PATTERNS) {
    authority.regex.lastIndex = 0
    let match
    while ((match = authority.regex.exec(windowText))) {
      const globalStart = windowStart + match.index
      const globalEnd = globalStart + match[0].length
      const distance = globalEnd <= start
        ? start - globalEnd
        : globalStart >= end
          ? globalStart - end
          : 0
      // Prefer a named council explicitly adjacent to the reference; do not
      // treat an unrelated county mention later in a long sentence as a hint.
      if (distance <= 90) {
        matches.push({ code: authority.code, text: match[0], distance, length: match[0].length, start: globalStart })
      }
    }
  }
  if (!matches.length) return { code: null, text: null, conflict: false }
  matches.sort((left, right) => left.distance - right.distance || right.length - left.length || left.start - right.start)
  const best = matches[0]
  const conflict = matches.some((item) => item.code !== best.code && item.distance <= best.distance + 5)
  return conflict ? { code: null, text: null, conflict: true } : { code: best.code, text: best.text, conflict: false }
}

function relationshipTypeForContext(context) {
  const lower = context.toLowerCase()
  if (/\bextension\s+of\s+(?:duration|time|permission|validity)\b|\bext(?:end|ending|ension)\s+(?:the\s+|a\s+)?(?:duration|time|validity|life)\b|\brenewal\s+of\s+(?:a\s+)?(?:planning\s+)?permission\b/.test(lower)) {
    return "extension_of_duration"
  }
  if (/\bretention\b|\bretain(?:ing|ed)?\b.{0,60}\b(?:development|dwelling|dwellings|house|houses|structure|building|permission|works)\b/.test(lower)) {
    return "retention"
  }
  if (/(?:compliance|comply|complies|complying|satisf(?:y|ying)|discharge|discharging|accordance).{0,90}\bcondition(?:s)?\b|\bcondition(?:s)?\b.{0,90}(?:compliance|comply|discharge|satisf(?:y|ied|ying)|planning\s+permission|approval|grant)/.test(lower)) {
    return "condition_compliance"
  }
  if (/\bresubmission\b|\bresubmit(?:ted|ting)?\b|\bre-?submission\b|\b(?:following|after|subsequent\s+to)\s+(?:a\s+|the\s+)?(?:refusal|withdrawal|invalidation|invalid\s+application)\b|\bpreviously\s+(?:refused|withdrawn|invalidated|declared\s+invalid)\b|\b(?:application|permission)\b.{0,40}\b(?:was|had\s+been|is)\s+(?:refused|withdrawn|invalidated|declared\s+invalid)\b|\brefused\s+(?:under|by)\b/.test(lower)) {
    return "resubmission"
  }
  if (/\bamend(?:ment|ments|ed|ing)?\b|\balteration(?:s)?\s+to\b|\bmodif(?:ication|ications|ied|y|ying)\b|\bminor\s+(?:material\s+)?(?:change|alteration|amendment)\b|\bchange(?:s)?\s+to\b.{0,40}\b(?:permission|approved|granted|development|proposal|scheme)\b/.test(lower)) {
    return "amendment"
  }
  if (/\brevis(?:ed|ion|ions|e|ing)\b/.test(lower)) {
    return "revised_development"
  }
  if (/\b(?:subsequent|next|later|second|third|final)\s+phase\b|\bphase\s*(?:no\.?\s*)?\d+\b|\bphase\s+(?:two|three|four|five)\b/.test(lower)) {
    return "subsequent_phase"
  }
  return "explicit_prior_permission"
}

function outcomeClaimForContext(context, relationshipType) {
  const lower = context.toLowerCase()
  const nonGrant = /\b(?:refus(?:ed|al|e)|withdraw(?:n|al)?|invalidat(?:ed|ion)|declared\s+invalid|rejected)\b/
  const grant = /\b(?:permit(?:ted)?|approv(?:ed|al)?|grant(?:ed|ing)?|conditional|unconditional|favourab(?:le|ly)|consent(?:ed)?)\b/
  const hasNonGrant = nonGrant.test(lower)
  const hasGrant = grant.test(lower)
  if (relationshipType === "resubmission") {
    return hasGrant && /\b(?:permission|approval)\s+(?:was\s+)?granted\b|\bgranted\s+(?:under|by)\b/.test(lower) && !hasNonGrant
      ? "grant"
      : "non_grant"
  }
  if (hasNonGrant && !hasGrant) return "non_grant"
  if (hasGrant && !hasNonGrant) return "grant"
  if (hasNonGrant && hasGrant) {
    // Prefer the outcome directly tied to the cited decision wording.
    const cited = lower.match(/\b(?:refused|withdrawn|invalidated|granted|approved|permitted)\b.{0,40}\b(?:under|by|ref(?:erence)?|no\.?|number)\b/)
    if (cited) return /refus|withdraw|invalid/.test(cited[0]) ? "non_grant" : "grant"
    return "unspecified"
  }
  return "unspecified"
}

function cleanContextText(value) {
  return String(value ?? "")
    .replace(/&#(x[0-9a-f]+|\d+);/gi, (entity, code) => {
      const point = code[0].toLowerCase() === "x" ? Number.parseInt(code.slice(1), 16) : Number(code)
      return Number.isFinite(point) && point > 0 && point <= 0x10ffff ? String.fromCodePoint(point) : entity
    })
    .replace(/<[^>]*>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function mentionFromToken({ text, token, start, end, label, patternPriority, continuation }) {
  const cleanedToken = token.trim()
  if (!isValidPlanningReference(cleanedToken)) return null
  const windowStart = Math.max(0, start - 180)
  const windowEnd = Math.min(text.length, end + 80)
  const contextRaw = text.slice(windowStart, windowEnd)
  const authorityHint = findAuthorityHint(text, start, end)
  const relationshipType = relationshipTypeForContext(contextRaw)
  const relationshipPriority = EXPLICIT_RELATION_TYPES.indexOf(relationshipType)
  return {
    raw: cleanedToken,
    normalized: normalisePlanningReference(cleanedToken),
    normalizations: referenceLookupNormalisations(cleanedToken),
    start,
    end,
    labelled: Boolean(label),
    label: label ?? null,
    continuation: Boolean(continuation),
    patternPriority,
    relationshipType,
    relationshipPriority,
    priorOutcomeClaim: outcomeClaimForContext(contextRaw, relationshipType),
    authorityHint: authorityHint.code,
    authorityHintText: authorityHint.text,
    authorityHintConflict: authorityHint.conflict,
    context: cleanContextText(contextRaw).slice(0, 320),
  }
}

function collectMatches(regex, text, patternPriority, options = {}) {
  const mentions = []
  regex.lastIndex = 0
  let match
  while ((match = regex.exec(text))) {
    const token = match[match.length - 1]
    if (!token) continue
    const tokenStart = match.index + match[0].length - token.length
    const tokenEnd = tokenStart + token.length
    if (!hasReferenceTokenBoundary(text, tokenStart, tokenEnd)) continue
    const label = options.labelGroup === 1 ? match[1] ?? null : null
    const primary = mentionFromToken({
      text,
      token,
      start: tokenStart,
      end: tokenEnd,
      label,
      patternPriority,
      continuation: false,
    })
    if (!primary) continue
    mentions.push(primary)

    // A labelled reference can be a list ("refs. 21/1234 and 22/5678").
    let cursor = tokenEnd
    const seenInList = new Set([primary.normalized])
    for (let step = 0; step < 8; step += 1) {
      const rest = text.slice(cursor)
      const next = rest.match(LIST_CONTINUATION_RE)
      if (!next) break
      const nextToken = next[1]
      const nextStart = cursor + next[0].length - nextToken.length
      const nextEnd = nextStart + nextToken.length
      if (!hasReferenceTokenBoundary(text, nextStart, nextEnd)) break
      const mention = mentionFromToken({
        text,
        token: nextToken,
        start: nextStart,
        end: nextEnd,
        label,
        patternPriority,
        continuation: true,
      })
      if (!mention) break
      if (!seenInList.has(mention.normalized)) {
        seenInList.add(mention.normalized)
        mentions.push(mention)
      }
      cursor = nextEnd
    }
    regex.lastIndex = Math.max(regex.lastIndex, cursor)
  }
  return mentions
}

function specificityScore(mention) {
  // A more specific relationship (extension/retention/condition/amendment)
  // wins when the same reference is repeated in a longer description.
  const relationshipScore = mention.relationshipType === "explicit_prior_permission"
    ? 0
    : 100 - mention.relationshipPriority
  return relationshipScore + mention.patternPriority * 10 + Number(mention.labelled) * 5
}

export function extractPlanningReferences(proposal) {
  const text = cleanContextText(proposal)
  if (!text || !/\d/.test(text)) return []
  // Reference extraction is gated on a permission/reference vocabulary to
  // avoid scanning arbitrary numbers in ordinary proposal text.
  if (!/\b(?:planning|permission|permit(?:ted)?|approv(?:ed|al)|grant(?:ed)?|refus(?:ed|al)|withdraw(?:n)?|invalidat(?:ed)?|resubmission|resubmit|amend(?:ment)?|revis(?:ed|ion)|alteration|modification|retention|retain|extension|condition|compliance|comply|phase|register|ref(?:erence)?s?\.?|p\.?\s*a\.?\s*ref|file\s*(?:no|number|ref)|reg\.?\s*ref)\b/i.test(text)) {
    return []
  }

  const candidates = [
    ...collectMatches(LABELLED_REFERENCE_RE, text, 3, { labelGroup: 1 }),
    ...collectMatches(CONNECTOR_REFERENCE_RE, text, 2),
    ...collectMatches(DIRECT_REFERENCE_RE, text, 1),
  ]

  // Remove overlapping matches and prefer the higher-priority labelled form.
  candidates.sort((left, right) => left.start - right.start || right.patternPriority - left.patternPriority || right.end - left.end)
  const nonOverlapping = []
  for (const candidate of candidates) {
    const overlap = nonOverlapping.find((existing) => candidate.start < existing.end && candidate.end > existing.start)
    if (overlap) {
      if (specificityScore(candidate) > specificityScore(overlap)) {
        const index = nonOverlapping.indexOf(overlap)
        nonOverlapping[index] = candidate
      }
      continue
    }
    nonOverlapping.push(candidate)
  }

  // The same cited reference repeated in one description is one relationship.
  const byNormalised = new Map()
  for (const candidate of nonOverlapping) {
    const existing = byNormalised.get(candidate.normalized)
    if (!existing) {
      byNormalised.set(candidate.normalized, candidate)
      continue
    }
    const preferred = specificityScore(candidate) > specificityScore(existing) ? candidate : existing
    const other = preferred === candidate ? existing : candidate
    byNormalised.set(candidate.normalized, {
      ...preferred,
      authorityHint: preferred.authorityHint ?? other.authorityHint,
      authorityHintText: preferred.authorityHintText ?? other.authorityHintText,
      authorityHintConflict: preferred.authorityHintConflict || other.authorityHintConflict,
      normalizations: [...new Set([...(preferred.normalizations || []), ...(other.normalizations || [])])],
    })
  }

  return [...byNormalised.values()].sort((left, right) => left.start - right.start)
}

export function normaliseAddress(value) {
  return String(value ?? "")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .replace(/\s+/g, " ")
}

function normaliseEircode(value) {
  const compact = String(value ?? "").toUpperCase().replace(/[^A-Z0-9]/g, "")
  return compact.length >= 5 ? compact : ""
}

function ITMCoordinate(value) {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : null
}

export function itmCoordinates(record) {
  const easting = ITMCoordinate(record?.grid_easting)
  const northing = ITMCoordinate(record?.grid_northing)
  if (
    easting === null || northing === null ||
    easting < 400000 || easting > 800000 ||
    northing < 500000 || northing > 1000000
  ) {
    return null
  }
  return { easting, northing }
}

export function itmDistanceMeters(left, right) {
  const a = itmCoordinates(left)
  const b = itmCoordinates(right)
  if (!a || !b) return null
  return Math.round(Math.hypot(a.easting - b.easting, a.northing - b.northing))
}

function dateOnly(value) {
  const text = String(value ?? "").trim()
  if (!/^\d{4}-\d{2}-\d{2}/.test(text)) return null
  const date = text.slice(0, 10)
  const parsed = Date.parse(`${date}T00:00:00Z`)
  return Number.isFinite(parsed) ? date : null
}

function decisionOutcome(record) {
  const status = String(record?.normalized_status ?? "").toLowerCase()
  const decision = String(record?.decision_text ?? "").toLowerCase()
  const appeal = String(record?.appeal_decision_text ?? "").toLowerCase()
  const appealGrants = Boolean(appeal) && !/\b(?:refus|dismiss|reject|uphold)/.test(appeal) && /\b(?:grant|approv|allow|permission)/.test(appeal)
  if (appealGrants) return "grant"
  if (status === "withdrawn" || status === "invalid") return "non_grant"
  if (/\b(?:refus(?:ed|al|e)|withdraw(?:n|al)?|invalidat(?:ed|ion)|declared\s+invalid)\b/.test(decision)) return "non_grant"
  if (/\b(?:grant(?:ed)?|approv(?:ed|al)?|conditional|unconditional|permission|split\s+decision|exempt)\b/.test(decision)) return "grant"
  if (status === "final_grant") return "grant"
  if (/\b(?:withdrawn|invalid)\b/.test(status)) return "non_grant"
  return "unknown"
}

export function planningDecisionOutcome(record) {
  return decisionOutcome(record)
}

function locationAssessment(successor, predecessor) {
  const successorCoords = itmCoordinates(successor)
  const predecessorCoords = itmCoordinates(predecessor)
  const distanceMeters = successorCoords && predecessorCoords
    ? Math.round(Math.hypot(successorCoords.easting - predecessorCoords.easting, successorCoords.northing - predecessorCoords.northing))
    : null
  const successorAddress = normaliseAddress(successor?.location)
  const predecessorAddress = normaliseAddress(predecessor?.location)
  const addressContainment = successorAddress.length >= 15 && predecessorAddress.length >= 15 && (
    ` ${successorAddress} `.includes(` ${predecessorAddress} `) ||
    ` ${predecessorAddress} `.includes(` ${successorAddress} `)
  )
  const successorEircode = normaliseEircode(successor?.eircode)
  const predecessorEircode = normaliseEircode(predecessor?.eircode)
  const eircodeMatch = Boolean(successorEircode && predecessorEircode && successorEircode === predecessorEircode)

  if (distanceMeters !== null && distanceMeters > 1000) {
    return {
      ok: false,
      conflict: true,
      reason: "geographic_conflict",
      distanceMeters,
      addressContainment,
      eircodeMatch,
      signal: null,
    }
  }
  if (distanceMeters !== null && distanceMeters <= 250) {
    return {
      ok: true,
      conflict: false,
      reason: null,
      distanceMeters,
      addressContainment,
      eircodeMatch,
      signal: "grid_250m",
    }
  }
  if (distanceMeters !== null && distanceMeters <= 1000 && (addressContainment || eircodeMatch)) {
    return {
      ok: true,
      conflict: false,
      reason: null,
      distanceMeters,
      addressContainment,
      eircodeMatch,
      signal: "grid_1000m_withLocationMatch",
    }
  }
  if (addressContainment) {
    return {
      ok: true,
      conflict: false,
      reason: null,
      distanceMeters,
      addressContainment,
      eircodeMatch,
      signal: "address_containment",
    }
  }
  if (eircodeMatch) {
    return {
      ok: true,
      conflict: false,
      reason: null,
      distanceMeters,
      addressContainment,
      eircodeMatch,
      signal: "eircode_match",
    }
  }
  return {
    ok: false,
    conflict: false,
    reason: distanceMeters !== null ? "location_distance_unverified" : "location_unverified",
    distanceMeters,
    addressContainment,
    eircodeMatch,
    signal: null,
  }
}

function candidateMatchesMention(candidate, mention) {
  const normalised = normalisePlanningReference(candidate?.reference)
  if (!normalised) return false
  if (mention.normalizations?.includes(normalised)) return true
  return mention.normalized === normalised
}

function baseEvidence(application, mention, extra = {}) {
  return {
    method: REFERENCE_ENGINE_VERSION,
    managed_by: REFERENCE_MANAGED_BY,
    evidence_class: RELATIONSHIP_EVIDENCE_CLASSES.explicit,
    raw_reference: mention.raw,
    normalized_reference: mention.normalized,
    relationship_type: mention.relationshipType,
    prior_outcome_claim: mention.priorOutcomeClaim,
    labelled: mention.labelled,
    authority_hint: mention.authorityHint,
    authority_hint_text: mention.authorityHintText,
    successor_reference: application?.reference ?? null,
    context_excerpt: mention.context,
    official_cross_reference_confirmed: false,
    ...extra,
  }
}

export function validateExplicitReference({ application, mention, candidates }) {
  const successor = application
  if (!successor || !mention) {
    return { status: "rejected", reasonCodes: ["invalid_input"], predecessorId: null, relationType: "explicit_prior_permission", confidence: "none", evidence: {} }
  }
  const reject = (reason, extra = {}, predecessor = null) => ({
    status: "rejected",
    reasonCodes: [reason],
    predecessorId: predecessor?.id ?? null,
    predecessorReference: predecessor?.reference ?? null,
    relationType: mention.relationshipType,
    confidence: "none",
    evidence: baseEvidence(successor, mention, { validation_outcome: "rejected", reason_codes: [reason], ...extra }),
  })
  const withhold = (reason, extra = {}, predecessor = null) => ({
    status: "withheld",
    reasonCodes: [reason],
    predecessorId: predecessor?.id ?? null,
    predecessorReference: predecessor?.reference ?? null,
    relationType: mention.relationshipType,
    confidence: "low",
    evidence: baseEvidence(successor, mention, { validation_outcome: "withheld", reason_codes: [reason], ...extra }),
  })

  if (mention.authorityHintConflict) return withhold("ambiguous_authority_hint")
  if (mention.authorityHint && mention.authorityHint !== successor.local_authority_code) {
    return reject("foreign_authority_reference", { authority_hint: mention.authorityHint })
  }

  const all = Array.isArray(candidates) ? candidates : []
  const matching = all.filter((candidate) => candidate && candidateMatchesMention(candidate, mention))
  const sameAuthority = matching.filter((candidate) => candidate.local_authority_code === successor.local_authority_code)
  const foreign = matching.filter((candidate) => candidate.local_authority_code !== successor.local_authority_code)
  if (!sameAuthority.length) {
    if (foreign.length) return reject("cross_authority_collision", { foreign_candidates: foreign.length })
    return {
      status: "unresolved",
      reasonCodes: ["predecessor_not_found"],
      predecessorId: null,
      predecessorReference: mention.raw,
      relationType: mention.relationshipType,
      confidence: "none",
      evidence: baseEvidence(successor, mention, { validation_outcome: "unresolved", reason_codes: ["predecessor_not_found"], foreign_candidates: foreign.length }),
    }
  }
  if (sameAuthority.length > 1) {
    return {
      status: "ambiguous",
      reasonCodes: ["multiple_authority_candidates"],
      predecessorId: null,
      predecessorReference: mention.raw,
      relationType: mention.relationshipType,
      confidence: "none",
      evidence: baseEvidence(successor, mention, {
        validation_outcome: "ambiguous",
        reason_codes: ["multiple_authority_candidates"],
        candidate_ids: sameAuthority.map((candidate) => candidate.id).slice(0, 10),
        candidate_count: sameAuthority.length,
      }),
    }
  }

  const predecessor = sameAuthority[0]
  if (predecessor.id === successor.id) return reject("self_reference", {}, predecessor)

  const successorDate = dateOnly(successor.registration_date) ?? dateOnly(successor.valid_date)
  const predecessorDate = dateOnly(predecessor.registration_date) ?? dateOnly(predecessor.valid_date)
  if (!successorDate || !predecessorDate) {
    return withhold("missing_registration_date", {}, predecessor)
  }
  if (predecessorDate >= successorDate) {
    return reject("chronology_conflict", { predecessor_date: predecessorDate, successor_date: successorDate }, predecessor)
  }

  const location = locationAssessment(successor, predecessor)
  if (location.conflict) {
    return reject("geographic_conflict", {
      distance_meters: location.distanceMeters,
      address_containment: location.addressContainment,
      eircode_match: location.eircodeMatch,
    }, predecessor)
  }
  if (!location.ok) {
    return withhold(location.reason || "location_unverified", {
      distance_meters: location.distanceMeters,
      address_containment: location.addressContainment,
      eircode_match: location.eircodeMatch,
    }, predecessor)
  }

  const outcome = decisionOutcome(predecessor)
  if (mention.priorOutcomeClaim === "grant" && outcome === "non_grant") {
    return reject("decision_contradiction", { predecessor_outcome: outcome, prior_outcome_claim: "grant" }, predecessor)
  }
  if (mention.priorOutcomeClaim === "non_grant" && outcome === "grant") {
    return reject("decision_contradiction", { predecessor_outcome: outcome, prior_outcome_claim: "non_grant" }, predecessor)
  }
  if (outcome === "unknown") {
    return withhold("decision_not_corroborated", { predecessor_outcome: outcome, prior_outcome_claim: mention.priorOutcomeClaim }, predecessor)
  }

  const confidence = location.signal === "grid_250m" || location.signal === "address_containment" || location.signal === "eircode_match"
    ? "high"
    : "medium"
  const reasonCodes = ["explicit_reference", "unique_authority_candidate", "earlier_registration", location.signal, "decision_corroborated"]
  return {
    status: "accepted",
    reasonCodes,
    predecessorId: predecessor.id,
    predecessorReference: predecessor.reference,
    relationType: mention.relationshipType,
    confidence,
    evidence: baseEvidence(successor, mention, {
      validation_outcome: "accepted",
      reason_codes: reasonCodes,
      predecessor_reference: predecessor.reference,
      predecessor_status: predecessor.normalized_status ?? null,
      predecessor_decision: predecessor.decision_text ?? null,
      predecessor_outcome: outcome,
      predecessor_registration_date: predecessorDate,
      successor_registration_date: successorDate,
      geographic_signal: location.signal,
      distance_meters: location.distanceMeters,
      address_containment: location.addressContainment,
      eircode_match: location.eircodeMatch,
    }),
  }
}

export function resolveExplicitReferences({ application, mentions, candidates }) {
  if (!application || !Array.isArray(mentions)) return []
  const acceptedByPair = new Map()
  const results = []
  for (const mention of mentions) {
    const result = validateExplicitReference({ application, mention, candidates })
    results.push({ mention, ...result })
    if (result.status === "accepted" && result.predecessorId) {
      const key = `${result.predecessorId}:${result.relationType}`
      const existing = acceptedByPair.get(key)
      if (!existing || result.confidence === "high" && existing.confidence !== "high") {
        acceptedByPair.set(key, { mention, ...result })
      }
    }
  }
  // Collapse repeated mentions of the same predecessor to the strongest
  // relationship type, deterministically ordered by predecessor id.
  const collapsed = new Map()
  for (const item of results.filter((entry) => entry.status === "accepted" && entry.predecessorId)) {
    const existing = collapsed.get(item.predecessorId)
    const itemScore = 100 - EXPLICIT_RELATION_TYPES.indexOf(item.relationType) + (item.confidence === "high" ? 1 : 0)
    const existingScore = existing
      ? 100 - EXPLICIT_RELATION_TYPES.indexOf(existing.relationType) + (existing.confidence === "high" ? 1 : 0)
      : -Infinity
    if (!existing || itemScore > existingScore) collapsed.set(item.predecessorId, item)
  }
  const acceptedIds = new Set(collapsed.keys())
  const orderedAccepted = [...collapsed.values()].sort((left, right) => String(left.predecessorId).localeCompare(String(right.predecessorId)))
  const nonAccepted = results
    .filter((entry) => !(entry.status === "accepted" && acceptedIds.has(entry.predecessorId)))
    .sort((left, right) => (left.mention?.start ?? 0) - (right.mention?.start ?? 0))
  return [...orderedAccepted, ...nonAccepted]
}

export function proposalTokenSet(value) {
  const stop = new Set([
    "the", "and", "for", "with", "of", "to", "a", "an", "at", "in", "on",
    "proposed", "development", "permission", "planning", "consisting",
    "including", "site", "application", "under", "ref", "reference", "number",
    "no", "nos", "same", "this", "that", "from", "by", "as", "is", "be",
  ])
  return new Set(
    String(value ?? "")
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase()
      .match(/[a-z]{3,}/g)
      ?.filter((token) => !stop.has(token)) ?? []
  )
}

export function proposalSimilarity(left, right) {
  const a = proposalTokenSet(left)
  const b = proposalTokenSet(right)
  if (!a.size || !b.size) return 0
  let overlap = 0
  for (const token of a) if (b.has(token)) overlap += 1
  return Number((overlap / Math.max(a.size, b.size)).toFixed(4))
}

export function relationshipEvidenceClass(relationType) {
  if (EXPLICIT_RELATION_TYPES.includes(relationType)) return RELATIONSHIP_EVIDENCE_CLASSES.explicit
  if (STRONG_INFERRED_RELATION_TYPES.includes(relationType)) return RELATIONSHIP_EVIDENCE_CLASSES.strongInferred
  return RELATIONSHIP_EVIDENCE_CLASSES.possible
}
