// Read-only ArcGIS REST access for official planning application site polygon
// layers (NPAD national layer and Cork City Council PlanningPolygonAPAS).
// Deterministic paging, completeness checks and bounded retries; no credentials.

import {
  CORKCITY_APAS_BOUNDARY_SOURCE,
  CORKCITY_APAS_LAYER_URL,
  PLANNING_SITE_BOUNDARY_SOURCE,
} from "./planning-site-boundary.mjs"
import { assessBoundarySnapshot } from "./planning-site-boundaries-lib.mjs"

export const NPAD_BOUNDARY_LAYER_URL =
  "https://services.arcgis.com/NzlPQPKn5QF9v2US/arcgis/rest/services/IrishPlanningApplications/FeatureServer/1"
export const NPAD_BOUNDARY_QUERY_URL = `${NPAD_BOUNDARY_LAYER_URL}/query`
export const CORKCITY_BOUNDARY_LAYER_URL = CORKCITY_APAS_LAYER_URL
export const CORKCITY_BOUNDARY_QUERY_URL = `${CORKCITY_APAS_LAYER_URL}/query`

export const BOUNDARY_ATTRIBUTE_FIELDS = Object.freeze([
  "OBJECTID",
  "PlanningAuthority",
  "ApplicationNumber",
  "ReceivedDate",
  "ETL_DATE",
  "AreaofSite",
  "Shape__Area",
  "Shape__Length",
  "ApplicationStatus",
  "ApplicationType",
  "Decision",
  "LinkAppDetails",
  "SiteId",
])

export const CORKCITY_ATTRIBUTE_FIELDS = Object.freeze([
  "OBJECTID",
  "PlanningRefNo",
  "recievedDate",
  "FileYear",
  "appStatus",
  "appType",
  "Decision",
  "decisionDate",
  "finalgrantdate",
  "siteArea",
  "SHAPE__Area",
  "SHAPE__Length",
  "EditDate",
])

export const BOUNDARY_ATTRIBUTE_FIELD_LIST = BOUNDARY_ATTRIBUTE_FIELDS.join(",")
export const CORKCITY_ATTRIBUTE_FIELD_LIST = CORKCITY_ATTRIBUTE_FIELDS.join(",")
export const DEFAULT_BOUNDARY_PAGE_SIZE = 2000
export const CORKCITY_PAGE_SIZE = 1000

export const BOUNDARY_SOURCE_CONFIGS = Object.freeze({
  [PLANNING_SITE_BOUNDARY_SOURCE]: Object.freeze({
    key: PLANNING_SITE_BOUNDARY_SOURCE,
    layerUrl: NPAD_BOUNDARY_LAYER_URL,
    queryUrl: NPAD_BOUNDARY_QUERY_URL,
    authorityField: "PlanningAuthority",
    customAuthority: null,
    attributeFields: BOUNDARY_ATTRIBUTE_FIELDS,
    attributeFieldList: BOUNDARY_ATTRIBUTE_FIELD_LIST,
    maxRecordCount: DEFAULT_BOUNDARY_PAGE_SIZE,
    singleAuthority: false,
  }),
  [CORKCITY_APAS_BOUNDARY_SOURCE]: Object.freeze({
    key: CORKCITY_APAS_BOUNDARY_SOURCE,
    layerUrl: CORKCITY_APAS_LAYER_URL,
    queryUrl: CORKCITY_BOUNDARY_QUERY_URL,
    authorityField: null,
    customAuthority: { authorityCode: "CORKCITY", sourceName: "Cork City Council" },
    attributeFields: CORKCITY_ATTRIBUTE_FIELDS,
    attributeFieldList: CORKCITY_ATTRIBUTE_FIELD_LIST,
    maxRecordCount: CORKCITY_PAGE_SIZE,
    singleAuthority: true,
  }),
})

export function boundarySourceConfig(source = PLANNING_SITE_BOUNDARY_SOURCE) {
  const config = BOUNDARY_SOURCE_CONFIGS[source]
  if (!config) throw new Error(`Unknown boundary source: ${source}`)
  return config
}

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export class ArcGisRequestError extends Error {
  constructor(message, { status = null, retryable = true, body = null } = {}) {
    super(message)
    this.name = "ArcGisRequestError"
    this.status = status
    this.retryable = retryable
    this.body = body
  }
}

/**
 * Fetches and parses one ArcGIS REST URL with bounded exponential backoff.
 * Retries transient HTTP/network errors and ArcGIS rate-limit responses.
 */
export async function fetchArcGisJson(url, {
  attempts = 8,
  baseDelayMs = 1200,
  timeoutMs = 45_000,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  userAgent = "OpenList planning site boundary processor",
} = {}) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      // Long ArcGIS query strings (notably grouped freshness statistics) can be
      // rejected by HTTP front doors (observed as an IIS 404 HTML response on
      // GitHub-hosted runners). ArcGIS query endpoints accept the same
      // parameters as an application/x-www-form-urlencoded POST body.
      let requestUrl = url
      let requestInit = {
        method: "GET",
        headers: { "User-Agent": userAgent, Accept: "application/json" },
      }
      if (url.length > 1500) {
        const parsed = new URL(url)
        const body = parsed.searchParams.toString()
        requestUrl = `${parsed.origin}${parsed.pathname}`
        requestInit = {
          method: "POST",
          headers: {
            "User-Agent": userAgent,
            Accept: "application/json",
            "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
          },
          body,
        }
      }
      const response = await fetchImpl(requestUrl, {
        ...requestInit,
        cache: "no-store",
        signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
      })
      if (!response.ok) {
        let retryable = response.status === 304 || response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500
        let endpoint = "unknown endpoint"
        try {
          const parsed = new URL(url)
          endpoint = `${parsed.hostname}${parsed.pathname}`
        } catch {}
        let responseDetail = ""
        try {
          const bodyText = await response.text()
          const transient400 = /(?:Invalid URL|Cannot perform query\. Invalid query parameters\.|Unable to perform query\. Please check your parameters\.)/i
          if (response.status === 400 && transient400.test(bodyText)) retryable = true
          const title = /<title>([^<]*)<\/title>/i.exec(bodyText)?.[1]?.replace(/\s+/g, " ").trim()
          const text = bodyText.replace(/<script[\s\S]*?<\/script>/gi, " ").replace(/<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim()
          responseDetail = (title ? `${title} — ` : "") + text.slice(0, 220)
          if (response.status === 400 && /^(?:400\s+)?Bad Request\.?$/i.test(responseDetail)) retryable = true
        } catch {}
        console.log(`ArcGIS non-OK response: status=${response.status} urlLength=${url.length} endpoint=${endpoint} detail=${responseDetail.slice(0, 280)}`)
        throw new ArcGisRequestError(`ArcGIS HTTP ${response.status} (${endpoint})${responseDetail ? `: ${responseDetail}` : ""}`, { status: response.status, retryable, body: responseDetail })
      }
      const data = await response.json()
      if (data?.error) {
        const errorDetail = JSON.stringify(data.error).slice(0, 200)
        const retryable = !data.error.code
          || data.error.code === 429
          || data.error.code >= 500
          || (Number(data.error.code) === 400 && /(?:Invalid URL|Cannot perform query\. Invalid query parameters\.|Unable to perform query\. Please check your parameters\.)/i.test(errorDetail))
        throw new ArcGisRequestError(`ArcGIS error: ${data.error.message || data.error.code || "unknown"} [${errorDetail}]`, { retryable, status: Number(data.error.code) || null, body: errorDetail })
      }
      return data
    } catch (error) {
      lastError = error
      const retryable = error instanceof ArcGisRequestError ? error.retryable : true
      if (!retryable || attempt >= attempts) break
      await sleepImpl(baseDelayMs * attempt)
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

function sourceWhereClause(config, { sourceName = null, authorityCode = null } = {}) {
  if (config.singleAuthority) {
    if (authorityCode && authorityCode !== config.customAuthority.authorityCode) {
      throw new Error(`Source ${config.key} only covers ${config.customAuthority.authorityCode}`)
    }
    return "1=1"
  }
  if (!sourceName) throw new Error(`sourceName (PlanningAuthority) is required for ${config.key}`)
  return `PlanningAuthority='${String(sourceName).replaceAll("'", "''")}'`
}

export function boundaryAttributeQueryUrl({
  offset = 0,
  pageSize = DEFAULT_BOUNDARY_PAGE_SIZE,
  where = "1=1",
  orderBy = "OBJECTID",
  source = PLANNING_SITE_BOUNDARY_SOURCE,
  outFields = null,
} = {}) {
  const config = boundarySourceConfig(source)
  const params = new URLSearchParams({
    where,
    outFields: outFields ?? config.attributeFieldList,
    returnGeometry: "false",
    orderByFields: orderBy,
    resultOffset: String(offset),
    resultRecordCount: String(pageSize),
    f: "json",
  })
  return `${config.queryUrl}?${params}`
}

async function fetchCountForWhere(source, where, options) {
  const config = boundarySourceConfig(source)
  const params = new URLSearchParams({ where, returnCountOnly: "true", f: "json" })
  const data = await fetchArcGisJson(`${config.queryUrl}?${params}`, options)
  const count = Number(data?.count)
  if (!Number.isFinite(count) || count < 0) throw new Error("ArcGIS returned an invalid feature count")
  return count
}

export async function fetchBoundaryFeatureCount(options = {}) {
  return fetchCountForWhere(PLANNING_SITE_BOUNDARY_SOURCE, "1=1", options)
}

/**
 * Downloads every attribute row for one source (no geometry). Used by the
 * coverage audit; sync uses fetchBoundaryAuthoritySnapshot which additionally
 * validates completeness and authority consistency.
 */
export async function fetchAllBoundaryAttributes({
  pageSize = DEFAULT_BOUNDARY_PAGE_SIZE,
  concurrency = 4,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  onPage = null,
  maxPages = Infinity,
  source = PLANNING_SITE_BOUNDARY_SOURCE,
} = {}) {
  const config = boundarySourceConfig(source)
  const total = await fetchCountForWhere(source, "1=1", { fetchImpl, sleepImpl })
  const offsets = []
  for (let offset = 0; offset < total && offsets.length < maxPages; offset += pageSize) offsets.push(offset)
  const rows = new Array(total)
  let next = 0
  let pagesDone = 0
  async function worker() {
    while (true) {
      const index = next
      next += 1
      if (index >= offsets.length) return
      const offset = offsets[index]
      const data = await fetchArcGisJson(boundaryAttributeQueryUrl({ offset, pageSize, source }), { fetchImpl, sleepImpl })
      const features = Array.isArray(data?.features) ? data.features : []
      for (let cursor = 0; cursor < features.length; cursor += 1) {
        rows[offset + cursor] = features[cursor].attributes
      }
      pagesDone += 1
      if (onPage) onPage({ pagesDone, pagesTotal: offsets.length, rows: offset + features.length, sourceName: config.customAuthority?.sourceName ?? null })
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker))
  return { total, rows: rows.filter(Boolean) }
}

/**
 * Downloads and validates a complete attribute snapshot for one authority.
 * The returned rows are empty unless the snapshot passed every completeness
 * and consistency check, so callers can never mistake a partial download for
 * source deletions.
 */
export async function fetchBoundaryAuthoritySnapshot({
  source = PLANNING_SITE_BOUNDARY_SOURCE,
  authorityCode,
  sourceName = null,
  pageSize = null,
  concurrency = 3,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  onPage = null,
} = {}) {
  const config = boundarySourceConfig(source)
  const effectiveSourceName = config.singleAuthority ? config.customAuthority.sourceName : sourceName
  if (!authorityCode) throw new Error("authorityCode is required")
  if (config.singleAuthority && authorityCode !== config.customAuthority.authorityCode) {
    throw new Error(`Source ${source} only covers ${config.customAuthority.authorityCode}`)
  }
  const effectivePageSize = Math.min(
    Math.max(1, Math.floor(Number(pageSize) || config.maxRecordCount)),
    config.maxRecordCount,
  )
  const where = sourceWhereClause(config, { sourceName: effectiveSourceName, authorityCode })
  const options = { fetchImpl, sleepImpl }
  const beforeCount = await fetchCountForWhere(source, where, options)
  if (beforeCount === 0) {
    const assessment = assessBoundarySnapshot({
      source, authorityCode, sourceName: effectiveSourceName,
      expectedCount: 0, beforeCount: 0, afterCount: 0, pageSize: effectivePageSize, pageResults: [], rows: [],
    })
    return {
      source, authorityCode, sourceName: effectiveSourceName, complete: false, issues: assessment.issues,
      rows: [], expectedCount: 0, beforeCount: 0, afterCount: 0, pageCount: 0, uniqueObjectIdCount: 0, pageSize: effectivePageSize,
    }
  }
  const offsets = []
  for (let offset = 0; offset < beforeCount; offset += effectivePageSize) offsets.push(offset)
  const pages = new Array(offsets.length)
  let next = 0
  let pagesDone = 0
  async function worker() {
    while (true) {
      const index = next
      next += 1
      if (index >= offsets.length) return
      const offset = offsets[index]
      const url = boundaryAttributeQueryUrl({ offset, pageSize: effectivePageSize, where, source })
      const data = await fetchArcGisJson(url, options)
      const features = Array.isArray(data?.features) ? data.features : []
      pages[index] = {
        offset,
        requested: effectivePageSize,
        returned: features.length,
        exceededTransferLimit: data?.exceededTransferLimit === true,
        features,
      }
      pagesDone += 1
      if (onPage) onPage({ pagesDone, pagesTotal: offsets.length, rows: offset + features.length, sourceName: effectiveSourceName })
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, offsets.length)) }, worker))
  const afterCount = await fetchCountForWhere(source, where, options)
  const rows = []
  for (const page of pages) {
    for (const feature of page?.features ?? []) rows.push(feature?.attributes ?? null)
  }
  const assessment = assessBoundarySnapshot({
    source,
    authorityCode,
    sourceName: effectiveSourceName,
    expectedCount: beforeCount,
    beforeCount,
    afterCount,
    pageSize: effectivePageSize,
    pageResults: pages.map((page) => ({
      offset: page?.offset,
      requested: page?.requested,
      returned: page?.returned,
      exceededTransferLimit: page?.exceededTransferLimit,
    })),
    rows,
  })
  return {
    source,
    authorityCode,
    sourceName: effectiveSourceName,
    complete: assessment.complete,
    issues: assessment.issues,
    rows: assessment.complete ? rows : [],
    expectedCount: beforeCount,
    beforeCount,
    afterCount,
    pageCount: pages.length,
    uniqueObjectIdCount: assessment.uniqueObjectIdCount,
    pageSize: effectivePageSize,
  }
}

/**
 * Backwards-compatible wrapper for the national layer: returns legacy shape
 * plus completeness metadata. Never returns partial rows as if they were full.
 */
export async function fetchBoundaryAttributesForAuthority(planningAuthority, options = {}) {
  const snapshot = await fetchBoundaryAuthoritySnapshot({
    source: PLANNING_SITE_BOUNDARY_SOURCE,
    authorityCode: options.authorityCode,
    sourceName: planningAuthority,
    pageSize: options.pageSize,
    concurrency: options.concurrency,
    fetchImpl: options.fetchImpl,
    sleepImpl: options.sleepImpl,
    onPage: options.onPage,
  })
  return { total: snapshot.expectedCount, rows: snapshot.rows, sourceName: snapshot.sourceName, complete: snapshot.complete, issues: snapshot.issues }
}

function isChunkSizeError(error) {
  if (!(error instanceof ArcGisRequestError)) return false
  if (error.status === 413 || error.status === 414) return true
  return /too many|too large|too long|maximum.*(?:record|feature|url|length)|payload|414|413/i.test(error.message)
}

/**
 * Fetches geometry for a bounded list of OBJECTIDs as GeoJSON (EPSG:4326).
 * Chunks are requested with bounded concurrency (default 200 features per
 * request, 4 in flight) and automatically split on server size errors. Only
 * changed/new/verification OBJECTIDs are requested during incremental runs.
 */
export async function fetchBoundaryGeometriesByObjectIds(objectIds, {
  source = PLANNING_SITE_BOUNDARY_SOURCE,
  chunkSize = 200,
  concurrency = 4,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  onChunk = null,
  includeProperties = true,
} = {}) {
  const config = boundarySourceConfig(source)
  const unique = [...new Set((objectIds ?? []).map(Number).filter((value) => Number.isInteger(value) && value > 0))].sort((a, b) => a - b)
  const initialChunks = []
  const step = Math.max(1, Math.floor(Number(chunkSize) || 200))
  for (let index = 0; index < unique.length; index += step) initialChunks.push(unique.slice(index, index + step))
  const results = new Array(initialChunks.length)
  let nextChunk = 0
  let requestsDone = 0
  let splitCount = 0

  async function fetchChunk(ids) {
    const params = new URLSearchParams({
      where: `OBJECTID IN (${ids.join(",")})`,
      outFields: includeProperties ? config.attributeFieldList : "OBJECTID",
      returnGeometry: "true",
      outSR: "4326",
      orderByFields: "OBJECTID",
      f: "geojson",
    })
    try {
      const data = await fetchArcGisJson(`${config.queryUrl}?${params}`, { fetchImpl, sleepImpl })
      return Array.isArray(data?.features) ? data.features : []
    } catch (error) {
      if (ids.length > 1 && isChunkSizeError(error)) {
        splitCount += 1
        const half = Math.ceil(ids.length / 2)
        const left = await fetchChunk(ids.slice(0, half))
        const right = await fetchChunk(ids.slice(half))
        return [...left, ...right]
      }
      throw error
    }
  }

  async function worker() {
    while (true) {
      const index = nextChunk
      nextChunk += 1
      if (index >= initialChunks.length) return
      const chunk = initialChunks[index]
      const chunkFeatures = await fetchChunk(chunk)
      requestsDone += 1
      results[index] = chunkFeatures
      if (onChunk) onChunk({ fetched: chunkFeatures.length, requested: chunk.length, chunk: chunk.length, requestsDone, requestsTotal: initialChunks.length })
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, initialChunks.length || 1)) }, worker))
  const features = results.flat().sort((left, right) => {
    const a = Number(left?.properties?.OBJECTID ?? left?.id)
    const b = Number(right?.properties?.OBJECTID ?? right?.id)
    return (Number.isFinite(a) ? a : 0) - (Number.isFinite(b) ? b : 0)
  })
  // Non-enumerable metrics keep the return value an ordinary feature array.
  Object.defineProperty(features, "stats", {
    value: { requestCount: requestsDone, splitCount, chunkSize: step, concurrency: Math.max(1, concurrency) },
    enumerable: false,
  })
  return features
}

async function fetchTopRow(queryUrl, { where, orderBy, outField, fetchImpl, sleepImpl }) {
  const params = new URLSearchParams({
    where,
    outFields: outField,
    returnGeometry: "false",
    orderByFields: `${orderBy} DESC`,
    resultRecordCount: "1",
    f: "json",
  })
  const data = await fetchArcGisJson(`${queryUrl}?${params}`, { fetchImpl, sleepImpl })
  return data?.features?.[0]?.attributes ?? null
}

/**
 * Per-authority freshness summary. The national layer uses grouped statistics
 * (one publication-wide ETL date per authority). The Cork City layer has no
 * ETL field, so its single-authority freshness uses count plus the latest
 * received and edit timestamps. Either way the scheduler compares a composite
 * freshness key; no geometry is downloaded to check freshness.
 */
export async function fetchBoundaryAuthorityFreshness({
  source = PLANNING_SITE_BOUNDARY_SOURCE,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
} = {}) {
  const config = boundarySourceConfig(source)
  if (config.singleAuthority) {
    const options = { fetchImpl, sleepImpl }
    const where = "1=1"
    const [featureCount, latestReceived, latestEdited] = await Promise.all([
      fetchCountForWhere(source, where, options),
      fetchTopRow(config.queryUrl, { where, orderBy: "recievedDate", outField: "recievedDate", ...options }),
      fetchTopRow(config.queryUrl, { where, orderBy: "EditDate", outField: "EditDate", ...options }),
    ])
    return [{
      PlanningAuthority: config.customAuthority.sourceName,
      authority_code: config.customAuthority.authorityCode,
      feature_count: featureCount,
      max_etl: null,
      min_etl: null,
      max_received: latestReceived?.recievedDate ?? null,
      min_received: null,
      max_updated: latestEdited?.EditDate ?? null,
    }]
  }
  const statistics = encodeURIComponent(JSON.stringify([
    { statisticType: "count", onStatisticField: "OBJECTID", outStatisticFieldName: "feature_count" },
    { statisticType: "max", onStatisticField: "ETL_DATE", outStatisticFieldName: "max_etl" },
    { statisticType: "min", onStatisticField: "ETL_DATE", outStatisticFieldName: "min_etl" },
    { statisticType: "max", onStatisticField: "ReceivedDate", outStatisticFieldName: "max_received" },
    { statisticType: "min", onStatisticField: "ReceivedDate", outStatisticFieldName: "min_received" },
  ]))
  const url = `${config.queryUrl}?where=1%3D1&groupByFieldsForStatistics=PlanningAuthority&outStatistics=${statistics}&returnGeometry=false&f=json`
  const data = await fetchArcGisJson(url, { fetchImpl, sleepImpl })
  return (data?.features ?? []).map((feature) => feature.attributes)
}
