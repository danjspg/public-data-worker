// Shared server-side helpers for public-data-worker planning-history jobs.
// Runs only on standard GitHub-hosted runners with repository secrets mapped
// to environment variables. Never log or persist credentials or raw proposal,
// location, applicant or sample text in public logs/artifacts.

import {
  EXPLICIT_RELATION_TYPES,
  extractPlanningReferences,
  normalisePlanningReference,
  REFERENCE_ENGINE_VERSION,
  REFERENCE_MANAGED_BY,
  referenceLookupNormalisations,
  referenceLookupValues,
  validateExplicitReference,
} from "./planning-reference-engine.mjs"

export const BACKFILL_JOB_KEY = "planning_development_links_backfill_v1"
export const RECONCILE_JOB_KEY = "planning_development_links_reconcile_v1"

export const WORKER_LINK_APPLICATION_FIELDS = [
  "id",
  "local_authority_code",
  "reference",
  "proposal",
  "location",
  "eircode",
  "grid_easting",
  "grid_northing",
  "registration_date",
  "valid_date",
  "normalized_status",
  "status",
  "status_source",
  "decision_text",
  "decision_date",
  "final_grant_date",
  "withdrawal_date",
  "appeal_decision_text",
  "appeal_decision_date",
  "application_type",
  "applicant_name",
]

export const WORKER_LINK_APPLICATION_SELECT = WORKER_LINK_APPLICATION_FIELDS.join(",")
export const WORKER_LINK_FIELDS = "predecessor_id,successor_id,relation_type,proposal_similarity,evidence,reviewed"

export function requireConfiguration(env = process.env) {
  const missing = []
  if (!String(env.WORKER_DATABASE_URL || "").trim()) missing.push("WORKER_DATABASE_URL")
  if (!String(env.NEXT_PUBLIC_SUPABASE_URL || "").trim()) missing.push("NEXT_PUBLIC_SUPABASE_URL")
  if (!String(env.SUPABASE_SERVICE_ROLE_KEY || "").trim()) missing.push("SUPABASE_SERVICE_ROLE_KEY")
  if (missing.length) throw new Error(`Missing required server configuration: ${missing.join(", ")}`)
  return {
    workerUrl: String(env.WORKER_DATABASE_URL).trim(),
    supabaseUrl: String(env.NEXT_PUBLIC_SUPABASE_URL).trim(),
    serviceKey: String(env.SUPABASE_SERVICE_ROLE_KEY).trim(),
  }
}

export async function createProductionSupabase(config) {
  const { createClient } = await import("@supabase/supabase-js")
  return createClient(config.supabaseUrl, config.serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
}

export async function createWorkerClient(workerUrl) {
  const pg = await import("pg")
  const Client = pg.default?.Client ?? pg.Client
  return new Client({
    connectionString: workerUrl,
    ssl: workerUrl.includes("localhost") || workerUrl.includes("127.0.0.1")
      ? undefined
      : { rejectUnauthorized: false },
    connectionTimeoutMillis: 15_000,
    statement_timeout: 15_000,
  })
}

export function sanitizeError(error, secrets = []) {
  let text = error instanceof Error ? error.message : String(error ?? "unknown error")
  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      text = text.split(secret).join("[redacted]")
      try {
        const parsed = new URL(secret)
        if (parsed.hostname && parsed.hostname.length >= 4) {
          text = text.split(parsed.hostname).join("[redacted-host]")
        }
      } catch {}
    }
  }
  text = text
    .replace(/(?:postgres(?:ql)?:\/\/)[^\s'"`]+/gi, "$1[redacted]")
    .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, "Bearer [redacted]")
    .replace(/apikey["':=\s]+[A-Za-z0-9._-]+/gi, "apikey=[redacted]")
    .replace(/eyJ[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}\.[A-Za-z0-9_-]{12,}/g, "[redacted-jwt]")
    .replace(/\b[A-Za-z0-9_-]{32,}\.[A-Za-z0-9_-]{20,}\b/g, "[redacted-token]")
    .replace(/\s+/g, " ")
    .trim()
  return text.slice(0, 500) || "unknown error"
}

export function isTransientProductionError(error) {
  if (!error) return false
  const status = Number(error.status ?? error.statusCode ?? 0)
  if ([408, 425, 429, 500, 502, 503, 504].includes(status)) return true
  const code = String(error.code ?? "")
  if (["57014", "57P01", "08000", "08001", "08003", "08006", "53300", "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED"].includes(code)) {
    return true
  }
  return /fetch failed|timeout|timed out|network|econnreset|econnrefused|rate limit|too many requests|temporarily unavailable|statement timeout/i.test(
    String(error.message ?? "")
  )
}

export async function withBoundedRetry(operation, {
  attempts = 4,
  baseDelayMs = 400,
  maxDelayMs = 4_000,
} = {}) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation()
    } catch (error) {
      lastError = error
      if (!isTransientProductionError(error) || attempt === attempts) throw error
      const delay = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1))
      await new Promise((resolve) => setTimeout(resolve, delay))
    }
  }
  throw lastError
}

function chunks(items, size) {
  const result = []
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size))
  return result
}

export async function loadWorkerCursor(workerClient, jobKey) {
  const { rows } = await withBoundedRetry(() =>
    workerClient.query("select cursor from worker_jobs where job_key = $1", [jobKey])
  )
  const cursor = rows?.[0]?.cursor
  return cursor && typeof cursor === "object" && !Array.isArray(cursor) ? cursor : null
}

export async function saveWorkerCursor(workerClient, jobKey, {
  cursor,
  status,
  error = null,
  startedAt = null,
  completedAt = null,
}) {
  const safeError = error ? sanitizeError(error).slice(0, 500) : null
  await withBoundedRetry(() => workerClient.query(
    `insert into worker_jobs
       (job_key, cursor, last_started_at, last_completed_at, last_status, last_error, updated_at)
     values ($1, $2::jsonb, $3, $4, $5, $6, now())
     on conflict (job_key) do update set
       cursor = excluded.cursor,
       last_started_at = coalesce(excluded.last_started_at, worker_jobs.last_started_at),
       last_completed_at = coalesce(excluded.last_completed_at, worker_jobs.last_completed_at),
       last_status = excluded.last_status,
       last_error = excluded.last_error,
       updated_at = now()`,
    [jobKey, JSON.stringify(cursor), startedAt, completedAt, status, safeError]
  ))
}

export async function fetchApplicationPage(supabase, { afterId = null, batchSize }) {
  return withBoundedRetry(async () => {
    let query = supabase
      .from("planning_applications")
      .select(WORKER_LINK_APPLICATION_SELECT)
      .order("id", { ascending: true })
      .limit(batchSize)
    if (afterId) query = query.gt("id", afterId)
    const { data, error } = await query
    if (error) throw error
    return data ?? []
  })
}

export async function fetchApplicationsByIds(supabase, ids) {
  const found = new Map()
  for (const batch of chunks([...new Set(ids.filter(Boolean))], 75)) {
    if (!batch.length) continue
    const data = await withBoundedRetry(async () => {
      const { data: rows, error } = await supabase
        .from("planning_applications")
        .select(WORKER_LINK_APPLICATION_SELECT)
        .in("id", batch)
        .limit(500)
      if (error) throw error
      return rows ?? []
    })
    for (const row of data) found.set(String(row.id), row)
  }
  return found
}

export async function fetchCandidateApplications(supabase, rowsWithMentions) {
  const variantsByAuthority = new Map()
  for (const { row, mentions } of rowsWithMentions) {
    if (!row?.local_authority_code || !Array.isArray(mentions) || !mentions.length) continue
    const values = variantsByAuthority.get(row.local_authority_code) ?? new Set()
    for (const mention of mentions) {
      for (const value of referenceLookupValues(mention.raw)) values.add(value)
    }
    variantsByAuthority.set(row.local_authority_code, values)
  }
  const candidates = []
  for (const [authorityCode, values] of variantsByAuthority) {
    for (const batch of chunks([...values], 90)) {
      if (!batch.length) continue
      const data = await withBoundedRetry(async () => {
        const { data: rows, error } = await supabase
          .from("planning_applications")
          .select(WORKER_LINK_APPLICATION_SELECT)
          .eq("local_authority_code", authorityCode)
          .in("reference", batch)
          .limit(500)
        if (error) throw error
        return rows ?? []
      })
      candidates.push(...data)
    }
  }
  return [...new Map(candidates.map((candidate) => [String(candidate.id), candidate])).values()]
}

export async function fetchReversePairs(supabase, links) {
  const reverseSuccessorIds = [...new Set(links.map((link) => String(link.successor_id)))]
  const reversePredecessorSet = new Set(links.map((link) => String(link.predecessor_id)))
  const pairs = new Set()
  if (!reverseSuccessorIds.length || !reversePredecessorSet.size) return pairs
  for (const batch of chunks(reverseSuccessorIds, 30)) {
    const data = await withBoundedRetry(async () => {
      const { data: rows, error } = await supabase
        .from("planning_development_links")
        .select("predecessor_id,successor_id")
        .in("predecessor_id", batch)
        .limit(500)
      if (error) throw error
      return rows ?? []
    })
    for (const row of data) {
      if (reversePredecessorSet.has(String(row.successor_id))) {
        pairs.add(`${row.predecessor_id}|${row.successor_id}`)
      }
    }
  }
  return pairs
}

export async function fetchApplicationLinksBySuccessor(supabase, successorIds) {
  const bySuccessor = new Map()
  for (const batch of chunks([...new Set(successorIds)], 50)) {
    if (!batch.length) continue
    const data = await withBoundedRetry(async () => {
      const { data: rows, error } = await supabase
        .from("planning_development_links")
        .select(WORKER_LINK_FIELDS)
        .in("successor_id", batch)
        .limit(500)
      if (error) throw error
      return rows ?? []
    })
    for (const row of data) {
      const key = String(row.successor_id)
      const list = bySuccessor.get(key) ?? []
      list.push(row)
      bySuccessor.set(key, list)
    }
  }
  return bySuccessor
}

export function syntheticMentionFromStoredEvidence(successor, predecessor, relationType) {
  const proposal = String(successor?.proposal ?? "")
  const compact = normalisePlanningReference(proposal)
  const norm = normalisePlanningReference(predecessor?.reference)
  if (!norm || !compact.includes(norm)) return null
  const index = compact.indexOf(norm)
  const raw = String(predecessor.reference ?? "").trim()
  return {
    raw,
    normalized: norm,
    normalizations: referenceLookupNormalisations(raw),
    start: 0,
    end: raw.length,
    labelled: false,
    label: null,
    continuation: false,
    patternPriority: 0,
    relationshipType: EXPLICIT_RELATION_TYPES.includes(relationType) ? relationType : "explicit_prior_permission",
    relationshipPriority: 0,
    priorOutcomeClaim: /\b(?:permitted|approved|granted)\b/i.test(proposal) ? "grant" : "unspecified",
    authorityHint: null,
    authorityHintText: null,
    authorityHintConflict: false,
    context: "",
  }
}

export function classifyStoredLink({ link, successor, predecessor, candidates, reversePairs = new Set() }) {
  const existingEvidence = link?.evidence && typeof link.evidence === "object" ? link.evidence : {}
  if (!successor || !predecessor) {
    return {
      status: "unresolved",
      reasonCodes: ["predecessor_or_successor_missing"],
      predecessorId: predecessor?.id ?? null,
      relationType: link.relation_type,
      evidence: {
        validation_outcome: "unresolved",
        reason_codes: ["predecessor_or_successor_missing"],
        validated_by: REFERENCE_ENGINE_VERSION,
      },
    }
  }
  if (reversePairs.has(`${successor.id}|${predecessor.id}`)) {
    return {
      status: "rejected",
      reasonCodes: ["circular_relationship"],
      predecessorId: predecessor.id,
      relationType: link.relation_type,
      evidence: {
        validation_outcome: "rejected",
        reason_codes: ["circular_relationship"],
        validated_by: REFERENCE_ENGINE_VERSION,
      },
    }
  }
  const predecessorNorm = normalisePlanningReference(predecessor.reference)
  const mentions = extractPlanningReferences(successor.proposal)
  let mention = mentions.find((candidate) =>
    candidate.normalized === predecessorNorm || candidate.normalizations?.includes(predecessorNorm)
  )
  if (!mention) mention = syntheticMentionFromStoredEvidence(successor, predecessor, link.relation_type)
  if (!mention) {
    return {
      status: "rejected",
      reasonCodes: ["reference_not_found_in_current_proposal"],
      predecessorId: predecessor.id,
      relationType: link.relation_type,
      evidence: {
        validation_outcome: "rejected",
        reason_codes: ["reference_not_found_in_current_proposal"],
        validated_by: REFERENCE_ENGINE_VERSION,
        original_method: existingEvidence.method ?? null,
      },
    }
  }
  const validation = validateExplicitReference({ application: successor, mention, candidates })
  if (validation.status === "accepted" && validation.predecessorId !== predecessor.id) {
    return {
      status: "rejected",
      reasonCodes: ["reference_resolves_to_other_record"],
      predecessorId: predecessor.id,
      relationType: mention.relationshipType,
      evidence: {
        ...validation.evidence,
        validation_outcome: "rejected",
        reason_codes: ["reference_resolves_to_other_record"],
        resolved_predecessor_id: validation.predecessorId,
      },
    }
  }
  return validation
}

export function normaliseReleaseSha(value) {
  const sha = String(value ?? "").trim().toLowerCase()
  return /^[0-9a-f]{40}$/.test(sha) ? sha : null
}

export async function verifyPresentationRelease({
  expectedSha,
  origin = "https://www.openlist.ie",
  fetchImpl = fetch,
}) {
  const sha = normaliseReleaseSha(expectedSha)
  if (!sha) throw new Error("A full 40-character presentation release SHA is required before publication.")
  const response = await fetchImpl(new URL("/cloudflare-release.json", origin), {
    headers: { accept: "application/json", "cache-control": "no-cache" },
    signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`Presentation release marker unavailable (${response.status}).`)
  const marker = await response.json()
  const markerSha = normaliseReleaseSha(marker?.commit)
  if (!markerSha || markerSha !== sha) {
    throw new Error(`Presentation release marker mismatch: live ${markerSha ?? "unknown"}, expected ${sha}.`)
  }
  return { ok: true, commit: markerSha }
}

export function parseCliArgs(args) {
  const options = {}
  const valueFlags = new Set(["limit", "batch-size", "presentation-release-sha", "after-id", "release-origin"])
  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index]
    if (!raw.startsWith("--")) continue
    const equals = raw.indexOf("=")
    if (equals > 0) {
      options[raw.slice(2, equals)] = raw.slice(equals + 1)
      continue
    }
    const name = raw.slice(2)
    if (valueFlags.has(name) && args[index + 1] && !args[index + 1].startsWith("--")) {
      options[name] = args[index + 1]
      index += 1
    } else {
      options[name] = true
    }
  }
  return options
}

export function boundedLimit(value, fallback = 0, max = 1_000_000) {
  const parsed = Number(value ?? fallback)
  if (parsed === 0) return 0
  if (!Number.isFinite(parsed) || parsed < 0) return fallback
  return Math.max(1, Math.min(max, Math.floor(parsed)))
}

export function boundedBatchSize(value, fallback = 500, max = 1000) {
  const parsed = Number(value ?? fallback)
  if (!Number.isFinite(parsed) || parsed < 1) return fallback
  return Math.max(1, Math.min(max, Math.floor(parsed)))
}

export function createCliLog(log = console.log) {
  // Aggregate-only structured output. Callers must never pass raw proposals,
  // addresses, applicants, reference lists, IDs or credentials.
  return (event) => {
    if (typeof event === "string") log(event)
    else log(JSON.stringify(event))
  }
}

export async function verifyCredentialsConfigured(env = process.env) {
  const config = requireConfiguration(env)
  const worker = await createWorkerClient(config.workerUrl)
  await worker.connect()
  try {
    const { rows } = await worker.query("select 1 as ok")
    if (Number(rows?.[0]?.ok) !== 1) throw new Error("Worker database health check failed.")
  } finally {
    await worker.end().catch(() => {})
  }
  return { ok: true }
}
