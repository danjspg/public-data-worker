import {
  PLANNING_ARCHIVE,
  planningArchiveManifestUrl,
  planningArchivePolicy,
  planningArchiveSupabaseConfig,
} from "./config.mjs"

export const ARCHIVE_EXPORT_PAGE_SIZE = 500

function safeError(error) {
  return String(error?.message || error || "unknown_error").replace(/\s+/g, " ").slice(0, 240)
}

export function createPlanningArchiveSource({
  supabaseUrl,
  apiKey,
  fetchImpl = fetch,
} = {}) {
  const config = planningArchiveSupabaseConfig({
    NEXT_PUBLIC_SUPABASE_URL: supabaseUrl,
    SUPABASE_SERVICE_ROLE_KEY: apiKey,
  })
  if (!config.url || !config.key) throw new Error("planning_archive_supabase_config_required")

  async function rpc(name, body, { timeoutMs = 30000 } = {}) {
    const response = await fetchImpl(`${config.url}/rest/v1/rpc/${encodeURIComponent(name)}`, {
      method: "POST",
      headers: {
        apikey: config.key,
        authorization: `Bearer ${config.key}`,
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": "OpenListPlanningArchive/1.0 (+https://www.openlist.ie)",
      },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
    let payload = null
    try {
      payload = await response.json()
    } catch {
      payload = null
    }
    if (!response.ok) {
      const detail = payload?.message || payload?.error || `HTTP ${response.status}`
      throw new Error(`planning_archive_rpc_${name}_failed: ${String(detail).slice(0, 200)}`)
    }
    if (payload && typeof payload === "object" && !Array.isArray(payload) && payload.error) {
      throw new Error(`planning_archive_rpc_${name}_error: ${safeError(payload.error)}`)
    }
    return payload
  }

  return {
    exportPage({ afterDate = null, afterId = null, limit = ARCHIVE_EXPORT_PAGE_SIZE, since = null } = {}) {
      return rpc("openlist_planning_boundary_archive_export", {
        p_after_date: afterDate,
        p_after_id: afterId,
        p_limit: Math.min(Math.max(Math.trunc(Number(limit) || ARCHIVE_EXPORT_PAGE_SIZE), 1), 1000),
        p_since: since,
      }, { timeoutMs: 120000 })
    },
    async exportAllRows({ since = null, allowedAuthorities = null, pageSize = ARCHIVE_EXPORT_PAGE_SIZE, onPage = null } = {}) {
      const rows = []
      let afterDate = null
      let afterId = null
      let pages = 0
      const allowed = allowedAuthorities ? new Set(allowedAuthorities.map((value) => String(value).toUpperCase())) : null
      while (true) {
        const page = await this.exportPage({ afterDate, afterId, limit: pageSize, since })
        if (!Array.isArray(page)) throw new Error("planning_archive_export_page_invalid")
        pages += 1
        for (const row of page) {
          if (allowed && !allowed.has(String(row.authority_code || "").toUpperCase())) continue
          rows.push(row)
        }
        if (onPage) await onPage({ page: pages, count: rows.length, last: page[page.length - 1] ?? null })
        if (page.length < pageSize) break
        const last = page[page.length - 1]
        afterDate = last.order_date
        afterId = last.application_id
        if (!afterDate || !afterId) throw new Error("planning_archive_export_cursor_missing")
        if (pages > 20_000) throw new Error("planning_archive_export_page_limit_exceeded")
      }
      return rows
    },
    state({ since = null, includeCounts = false } = {}) {
      return rpc("openlist_planning_boundary_archive_state", {
        p_since: since,
        p_include_counts: Boolean(includeCounts),
      }, { timeoutMs: includeCounts ? 90000 : 30000 })
    },
  }
}

export function createPlanningArchiveSourceFromEnv(env = process.env, fetchImpl = fetch) {
  const config = planningArchiveSupabaseConfig(env)
  return createPlanningArchiveSource({
    supabaseUrl: config.url,
    apiKey: config.key,
    fetchImpl,
  })
}

export function allowedAuthoritySet(policy = planningArchivePolicy()) {
  const excluded = new Set((policy.excludedAuthorities || []).map((value) => String(value).toUpperCase()))
  if (!excluded.size) return null
  return new Set([
    "CARLOW", "CAVAN", "CLARE", "CORKCITY", "CORKCOCO", "DLR", "DONEGAL", "DUBLINCITY",
    "FINGAL", "GALWAYCITY", "GALWAYCOCO", "KERRY", "KILDARE", "KILKENNY", "LAOIS", "LEITRIM",
    "LIMERICK", "LONGFORD", "LOUTH", "MAYO", "MEATH", "MONAGHAN", "OFFALY", "ROSCOMMON",
    "SLIGO", "SOUTHDUBLIN", "TIPPERARY", "WATERFORD", "WESTMEATH", "WEXFORD", "WICKLOW",
  ].filter((code) => !excluded.has(code)))
}

export function countAllowedAuthorities(counts, policy = planningArchivePolicy()) {
  if (!counts || typeof counts !== "object") return 0
  const excluded = new Set((policy.excludedAuthorities || []).map((value) => String(value).toUpperCase()))
  let total = 0
  for (const [authority, count] of Object.entries(counts)) {
    if (excluded.has(String(authority).toUpperCase())) continue
    total += Number(count) || 0
  }
  return total
}

export async function fetchPublishedPlanningArchiveManifest(manifestUrl = planningArchiveManifestUrl(), fetchImpl = fetch) {
  if (!manifestUrl) return { available: false, manifest: null, error: "no_manifest_url" }
  try {
    const response = await fetchImpl(manifestUrl, {
      headers: { accept: "application/json", "user-agent": "OpenListPlanningArchiveRefresh/1.0" },
      signal: AbortSignal.timeout(30000),
    })
    if (!response.ok) return { available: false, manifest: null, error: `HTTP ${response.status}` }
    const manifest = await response.json()
    if (!manifest || typeof manifest !== "object" || !manifest.generation || !manifest.sourceFingerprint || !manifest.sourceCutoffAt) {
      return { available: false, manifest: null, error: "manifest_missing_required_fields" }
    }
    return { available: true, manifest, error: null }
  } catch (error) {
    return { available: false, manifest: null, error: safeError(error) }
  }
}

export async function checkPlanningArchiveRefresh({
  manifestUrl = planningArchiveManifestUrl(),
  fetchImpl = fetch,
  source,
  forceKind = null,
  env = process.env,
} = {}) {
  const policy = planningArchivePolicy(env)
  const published = await fetchPublishedPlanningArchiveManifest(manifestUrl, fetchImpl)
  if (forceKind === "base") {
    return {
      schemaVersion: 1,
      kind: "base",
      reason: "forced-base-build",
      changedCount: null,
      published,
      policy,
      manifestUrl,
      checkedAt: new Date().toISOString(),
    }
  }
  if (!published.available) {
    return {
      schemaVersion: 1,
      kind: "base",
      reason: "no-published-manifest",
      changedCount: null,
      published,
      policy,
      manifestUrl,
      checkedAt: new Date().toISOString(),
    }
  }
  const archiveSource = source ?? createPlanningArchiveSourceFromEnv(env, fetchImpl)
  const state = await archiveSource.state({
    since: published.manifest.sourceCutoffAt,
    includeCounts: false,
  })
  const changedCount = countAllowedAuthorities(state?.changedSinceAuthorityCounts ?? {}, policy)
  const forceOverlay = forceKind === "overlay"
  if (forceOverlay && changedCount === 0) {
    return {
      schemaVersion: 1,
      kind: "none",
      reason: "no-overlay-changes",
      changedCount: 0,
      published,
      state,
      policy,
      manifestUrl,
      checkedAt: new Date().toISOString(),
    }
  }
  if (changedCount > 0 || forceOverlay) {
    return {
      schemaVersion: 1,
      kind: "overlay",
      reason: forceOverlay ? "forced-overlay-build" : "boundary-changes-since-base",
      changedCount,
      published,
      state,
      policy,
      manifestUrl,
      checkedAt: new Date().toISOString(),
    }
  }
  return {
    schemaVersion: 1,
    kind: "none",
    reason: "up-to-date",
    changedCount: 0,
    published,
    state,
    policy,
    manifestUrl,
    checkedAt: new Date().toISOString(),
  }
}

export { PLANNING_ARCHIVE }
