// Dublin City Council's official MapZone planning-application layers are
// published on a public OGC WFS endpoint independent of the council DOCX
// pages that return HTTP 403 to GitHub-hosted runners. Only the current
// Pending layer is used as a bounded lifecycle aid; it is not a complete
// replacement for received lists or decided-application history.
export const DUBLINCITY_MAPZONE_PENDING_URL = 'https://mapzone.dublincity.ie/api/v1/geoservices/wfs/MAPZONE/Pending'
export const DUBLINCITY_MAPZONE_PENDING_API_KEY = 'dec1f473-4c6a-4f0b-9bbe-42bb0d76028a'
export const DUBLINCITY_MAPZONE_PAGE_URL = 'https://mapzone.dublincity.ie/MapZonePlanning/MapZone.aspx?map=PlanningApplication&search=Plan_Ref&tooltip=Plan_Ref'
export const DUBLINCITY_MAPZONE_BBOX = '-729992,7029948,-664103,7065838'
export const DUBLINCITY_MAPZONE_MAX_FEATURES = 1000

const NORMALISED_STATUS_BY_DESCRIPTION = new Map([
  ['registered application', 'registered'],
  ['planners report', 'under_assessment'],
])

const compact = (value) => String(value ?? '').replace(/\s+/g, ' ').trim()
const normaliseReference = (value) => compact(value).replace(/\s+/g, '').toUpperCase()

function parseRegdate(value) {
  const match = compact(value).match(/^(\d{4})(\d{2})(\d{2})$/)
  if (!match) return null
  const iso = `${match[1]}-${match[2]}-${match[3]}`
  const date = new Date(`${iso}T00:00:00Z`)
  return Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== iso ? null : iso
}

export function mapDublinCityMapzonePending(feature, { checkedAt = new Date().toISOString() } = {}) {
  const properties = feature?.properties
  if (!properties || typeof properties !== 'object') return null
  const reference = compact(properties.Plan_Ref).toUpperCase()
  if (!reference || reference.length > 60 || !/^[A-Z0-9][A-Z0-9/_-]*$/.test(reference)) return null
  const officialStatusLabel = compact(properties.Status_Desc)
  const normalizedStatus = NORMALISED_STATUS_BY_DESCRIPTION.get(officialStatusLabel.toLowerCase())
  if (!normalizedStatus) return null
  const registrationDate = parseRegdate(properties.Regdate)
  return {
    reference,
    normalized_status: normalizedStatus,
    // Preserve the official layer status text so OpenList SQL normalization
    // resolves both Registered Application and Planners Report correctly.
    status: officialStatusLabel,
    official_status_label: officialStatusLabel,
    ...(registrationDate ? { registration_date: registrationDate } : {}),
    source_type: 'dublincity_mapzone_pending',
    source_url: DUBLINCITY_MAPZONE_PAGE_URL,
    source_observed_at: checkedAt,
  }
}

export function parseDublinCityMapzonePending(payload, { checkedAt = new Date().toISOString() } = {}) {
  if (!payload || typeof payload !== 'object' || payload.type !== 'FeatureCollection' || !Array.isArray(payload.features)) {
    throw new Error('dublincity_mapzone_invalid_response')
  }
  if (payload.features.length > DUBLINCITY_MAPZONE_MAX_FEATURES) {
    throw new Error('dublincity_mapzone_unexpected_feature_count')
  }
  const observations = new Map()
  for (const feature of payload.features) {
    const observation = mapDublinCityMapzonePending(feature, { checkedAt })
    if (!observation || observations.has(observation.reference)) continue
    observations.set(observation.reference, observation)
  }
  return observations
}

export async function fetchDublinCityMapzonePending({
  fetcher = fetch,
  now = new Date(),
  timeoutMs = 25_000,
} = {}) {
  const params = new URLSearchParams({
    service: 'wfs',
    typename: 'Pending',
    outputformat: 'geojson',
    request: 'GetFeature',
    srsName: 'EPSG:3857',
    apiKey: DUBLINCITY_MAPZONE_PENDING_API_KEY,
    BBOX: DUBLINCITY_MAPZONE_BBOX,
  })
  const url = `${DUBLINCITY_MAPZONE_PENDING_URL}?${params}`
  const response = await fetcher(url, {
    headers: { 'User-Agent': 'Public records data worker' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!response.ok) throw new Error(`dublincity_mapzone_http_${response.status}`)
  const payload = await response.json()
  return parseDublinCityMapzonePending(payload, { checkedAt: now.toISOString() })
}
