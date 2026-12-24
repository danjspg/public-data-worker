// Read-only ArcGIS REST access for the national Planning Application Sites
// polygon layer. Deterministic paging and bounded retries; no credentials.

export const NPAD_BOUNDARY_LAYER_URL =
  "https://services.arcgis.com/NzlPQPKn5QF9v2US/arcgis/rest/services/IrishPlanningApplications/FeatureServer/1"
export const NPAD_BOUNDARY_QUERY_URL = `${NPAD_BOUNDARY_LAYER_URL}/query`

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

export const BOUNDARY_ATTRIBUTE_FIELD_LIST = BOUNDARY_ATTRIBUTE_FIELDS.join(",")
export const DEFAULT_BOUNDARY_PAGE_SIZE = 2000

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
  attempts = 5,
  baseDelayMs = 1200,
  timeoutMs = 45_000,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  userAgent = "OpenList planning site boundary processor",
} = {}) {
  let lastError
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: { "User-Agent": userAgent, Accept: "application/json" },
        signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
      })
      if (!response.ok) {
        const retryable = response.status === 408 || response.status === 425 || response.status === 429 || response.status >= 500
        throw new ArcGisRequestError(`ArcGIS HTTP ${response.status}`, { status: response.status, retryable })
      }
      const data = await response.json()
      if (data?.error) {
        const retryable = !data.error.code || data.error.code === 429 || data.error.code >= 500
        throw new ArcGisRequestError(`ArcGIS error: ${data.error.message || data.error.code || "unknown"}`, { retryable })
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

export function boundaryAttributeQueryUrl({ offset = 0, pageSize = DEFAULT_BOUNDARY_PAGE_SIZE, where = "1=1", orderBy = "OBJECTID" } = {}) {
  const params = new URLSearchParams({
    where,
    outFields: BOUNDARY_ATTRIBUTE_FIELD_LIST,
    returnGeometry: "false",
    orderByFields: orderBy,
    resultOffset: String(offset),
    resultRecordCount: String(pageSize),
    f: "json",
  })
  return `${NPAD_BOUNDARY_QUERY_URL}?${params}`
}

export async function fetchBoundaryFeatureCount(options = {}) {
  const data = await fetchArcGisJson(`${NPAD_BOUNDARY_QUERY_URL}?where=1%3D1&returnCountOnly=true&f=json`, options)
  const count = Number(data?.count)
  if (!Number.isFinite(count) || count < 0) throw new Error("ArcGIS returned an invalid feature count")
  return count
}

/**
 * Downloads every polygon attribute row (no geometry) with keyset-style
 * resultOffset paging. A full national attribute sweep is ~258 requests and
 * is the basis for incremental change detection without geometry downloads.
 */
export async function fetchAllBoundaryAttributes({
  pageSize = DEFAULT_BOUNDARY_PAGE_SIZE,
  concurrency = 4,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  onPage = null,
  maxPages = Infinity,
} = {}) {
  const total = await fetchBoundaryFeatureCount({ fetchImpl, sleepImpl })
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
      const data = await fetchArcGisJson(boundaryAttributeQueryUrl({ offset, pageSize }), { fetchImpl, sleepImpl })
      const features = Array.isArray(data?.features) ? data.features : []
      for (let cursor = 0; cursor < features.length; cursor += 1) {
        rows[offset + cursor] = features[cursor].attributes
      }
      pagesDone += 1
      if (onPage) onPage({ pagesDone, pagesTotal: offsets.length, rows: offset + features.length })
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, worker))
  return { total, rows: rows.filter(Boolean) }
}

/**
 * Fetches geometry for a bounded list of OBJECTIDs as GeoJSON (EPSG:4326).
 * Only changed/new features are requested during incremental refreshes.
 */
export async function fetchBoundaryGeometriesByObjectIds(objectIds, {
  chunkSize = 25,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  onChunk = null,
  includeProperties = true,
} = {}) {
  const unique = [...new Set((objectIds ?? []).map(Number).filter((value) => Number.isInteger(value) && value > 0))]
  const features = []
  for (let index = 0; index < unique.length; index += chunkSize) {
    const chunk = unique.slice(index, index + chunkSize)
    const params = new URLSearchParams({
      where: `OBJECTID IN (${chunk.join(",")})`,
      outFields: includeProperties ? BOUNDARY_ATTRIBUTE_FIELD_LIST : "OBJECTID",
      returnGeometry: "true",
      outSR: "4326",
      orderByFields: "OBJECTID",
      f: "geojson",
    })
    const data = await fetchArcGisJson(`${NPAD_BOUNDARY_QUERY_URL}?${params}`, { fetchImpl, sleepImpl })
    const chunkFeatures = Array.isArray(data?.features) ? data.features : []
    for (const feature of chunkFeatures) features.push(feature)
    if (onChunk) onChunk({ fetched: features.length, requested: unique.length, chunk: chunk.length })
  }
  return features
}

/**
 * Per-authority freshness summary from ArcGIS grouped statistics. The phase 1
 * dataset returns one ETL date per authority, so an unchanged ETL date plus
 * unchanged count allows skipping an authority during incremental refreshes
 * (with periodic full verification still recommended).
 */
async function fetchBoundaryAuthorityFeatureCount(planningAuthority, options) {
  const where = `PlanningAuthority='${String(planningAuthority).replaceAll("'", "''")}'`
  const params = new URLSearchParams({ where, returnCountOnly: "true", f: "json" })
  const data = await fetchArcGisJson(`${NPAD_BOUNDARY_QUERY_URL}?${params}`, options)
  const count = Number(data?.count)
  if (!Number.isFinite(count) || count < 0) throw new Error("ArcGIS returned an invalid authority feature count")
  return count
}

/**
 * Downloads every attribute row for one planning authority (no geometry).
 * Used by incremental refreshes so an unchanged ETL date never triggers a
 * national attribute download or geometry refetch.
 */
export async function fetchBoundaryAttributesForAuthority(planningAuthority, {
  pageSize = DEFAULT_BOUNDARY_PAGE_SIZE,
  concurrency = 3,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  onPage = null,
} = {}) {
  if (!planningAuthority) throw new Error("planningAuthority is required")
  const where = `PlanningAuthority='${String(planningAuthority).replaceAll("'", "''")}'`
  const total = await fetchBoundaryAuthorityFeatureCount(planningAuthority, { fetchImpl, sleepImpl })
  const rows = new Array(total)
  const offsets = []
  for (let offset = 0; offset < total; offset += pageSize) offsets.push(offset)
  let next = 0
  let pagesDone = 0
  async function worker() {
    while (true) {
      const index = next
      next += 1
      if (index >= offsets.length) return
      const offset = offsets[index]
      const data = await fetchArcGisJson(boundaryAttributeQueryUrl({ offset, pageSize, where }), { fetchImpl, sleepImpl })
      const features = Array.isArray(data?.features) ? data.features : []
      for (let cursor = 0; cursor < features.length; cursor += 1) {
        rows[offset + cursor] = features[cursor].attributes
      }
      pagesDone += 1
      if (onPage) onPage({ pagesDone, pagesTotal: offsets.length, rows: offset + features.length })
    }
  }
  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, offsets.length || 1)) }, worker))
  return { total, rows: rows.filter(Boolean), sourceName: planningAuthority }
}

export async function fetchBoundaryAuthorityFreshness({ fetchImpl = fetch, sleepImpl = defaultSleep } = {}) {
  const statistics = encodeURIComponent(JSON.stringify([
    { statisticType: "count", onStatisticField: "OBJECTID", outStatisticFieldName: "feature_count" },
    { statisticType: "max", onStatisticField: "ETL_DATE", outStatisticFieldName: "max_etl" },
    { statisticType: "min", onStatisticField: "ETL_DATE", outStatisticFieldName: "min_etl" },
    { statisticType: "max", onStatisticField: "ReceivedDate", outStatisticFieldName: "max_received" },
    { statisticType: "min", onStatisticField: "ReceivedDate", outStatisticFieldName: "min_received" },
  ]))
  const url = `${NPAD_BOUNDARY_QUERY_URL}?where=1%3D1&groupByFieldsForStatistics=PlanningAuthority&outStatistics=${statistics}&returnGeometry=false&f=json`
  const data = await fetchArcGisJson(url, { fetchImpl, sleepImpl })
  return (data?.features ?? []).map((feature) => feature.attributes)
}
