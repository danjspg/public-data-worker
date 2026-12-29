// Read-only validation and coverage report for the hyperlocal Sold Prices read
// models. Emits aggregate counts and representative market labels only.
import { HYPERLOCAL_MIN_ANALYSIS_COMPARABLE, meetsHyperlocalAnalysisThreshold } from "./market-metrics.mjs"

const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/$/, "")
const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "")
if (!url || !key) throw new Error("Missing Supabase service role configuration")
const headers = { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/json" }
const PAGE = 1000
const errors = []
const assert = (condition, message) => { if (!condition) errors.push(message) }

async function get(path, extraHeaders = {}) {
  const response = await fetch(`${url}/rest/v1/${path}`, { headers: { ...headers, ...extraHeaders } })
  if (!response.ok) throw new Error(`Supabase ${response.status}: ${(await response.text()).slice(0, 180)}`)
  return response.json()
}
async function postJson(path, body) {
  const response = await fetch(`${url}/rest/v1/${path}`, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json", Prefer: "return=representation" },
    body: JSON.stringify(body),
  })
  if (!response.ok) throw new Error(`Supabase RPC ${response.status}: ${(await response.text()).slice(0, 180)}`)
  return response.json()
}
async function fetchRange(path, map = rows => rows) {
  const output = []
  for (let offset = 0; offset < 300000; offset += PAGE) {
    const rows = await get(path, { Range: `${offset}-${offset + PAGE - 1}` })
    output.push(...map(rows))
    if (rows.length < PAGE) break
  }
  return output
}
async function count(path) {
  const response = await fetch(`${url}/rest/v1/${path}`, { headers: { ...headers, Prefer: "count=exact", Range: "0-0" } })
  if (!response.ok) return null
  return Number((response.headers.get("content-range") || "").split("/")[1]) || 0
}
async function fetchAllProfiles() {
  const output = []
  for (const scopeType of ["street", "estate", "town", "locality"]) {
    let last = null
    for (let page = 0; page < 200; page += 1) {
      const params = new URLSearchParams()
      params.set("select", "scope_type,scope_key,county,label,canonical_path,parent_slug,parent_label,root_slug,root_label,latitude,longitude,coordinate_basis,coordinate_count,as_of,profile_version,payload,source_signature,generated_at")
      params.set("order", "scope_key.asc")
      params.set("limit", String(PAGE))
      params.append("scope_type", `eq.${scopeType}`)
      if (last !== null) params.append("scope_key", `gt.${last}`)
      const rows = await get(`ppr_hyperlocal_profiles?${params.toString()}`)
      output.push(...rows)
      if (rows.length < PAGE) break
      last = rows[rows.length - 1].scope_key
    }
  }
  return output
}

const profiles = await fetchAllProfiles()
const byRef = new Map(profiles.map(profile => [`${profile.scope_type}:${profile.scope_key}`, profile]))
const types = {}
let payloadBytes = 0
let publishable12 = 0
let publishable36 = 0
let smallSample = 0
let reliable = 0
for (const profile of profiles) {
  types[profile.scope_type] = (types[profile.scope_type] || 0) + 1
  const payload = profile.payload
  payloadBytes += Buffer.byteLength(JSON.stringify(payload))
  assert(payload?.version === 1 && payload?.scopeType === profile.scope_type, `invalid payload header ${profile.scope_type}:${profile.scope_key}`)
  const serialised = JSON.stringify(payload)
  assert(!/"address_raw"|"address_normalised"|"eircode"|"property_key"/.test(serialised), `private sale fields leaked in profile ${profile.scope_type}:${profile.scope_key}`)
  for (const period of [payload?.period12, payload?.period36]) {
    assert(period && (period.months === 12 || period.months === 36), `invalid period ${profile.scope_type}:${profile.scope_key}`)
    const min = period.minComparable
    if (period.publishable) {
      assert(period.comparableCount >= min, `publishable below threshold ${profile.scope_type}:${profile.scope_key}`)
      assert(period.coverage >= 0.95, `publishable below coverage ${profile.scope_type}:${profile.scope_key}`)
      assert(period.medianLow > 0 && period.medianHigh >= period.medianLow, `invalid median bounds ${profile.scope_type}:${profile.scope_key}`)
      assert(period.rangeLow !== null && period.rangeHigh !== null && period.rangeLow <= period.rangeHigh, `invalid range ${profile.scope_type}:${profile.scope_key}`)
    } else {
      assert(period.medianLow === null && period.medianHigh === null, `suppressed median leaked ${profile.scope_type}:${profile.scope_key}`)
    }
    if (period.smallSample) assert(period.comparableCount < 12 || profile.scope_type === "town", `small sample threshold ${profile.scope_type}:${profile.scope_key}`)
  }
  if (payload.period12.publishable) publishable12 += 1
  if (payload.period36.publishable) publishable36 += 1
  if (payload.period12.smallSample || payload.period36.smallSample) smallSample += 1
  if (profile.coordinate_basis === "sale_coordinates_reliable" || profile.coordinate_basis === "independent_geography_reviewed") reliable += 1
  const annual = Array.isArray(payload.annual) ? payload.annual : []
  const minAnnualComparable = HYPERLOCAL_MIN_ANALYSIS_COMPARABLE[profile.scope_type] ?? HYPERLOCAL_MIN_ANALYSIS_COMPARABLE.street
  for (let index = 0; index < annual.length; index += 1) {
    assert(/^20\d{2}$/.test(annual[index].period) && annual[index].sales >= 1, `invalid annual row ${profile.scope_type}:${profile.scope_key}`)
    if (index > 0) assert(annual[index - 1].period < annual[index].period, `unsorted annual rows ${profile.scope_type}:${profile.scope_key}`)
    if (annual[index].low !== null) {
      assert(annual[index].high >= annual[index].low, `invalid annual bounds ${profile.scope_type}:${profile.scope_key}`)
      assert(annual[index].comparable >= minAnnualComparable, `annual adjusted row below analysis threshold ${profile.scope_type}:${profile.scope_key}`)
      assert(annual[index].coverage >= 0.95, `annual adjusted row below coverage ${profile.scope_type}:${profile.scope_key}`)
    }
  }
  const repeat = payload.repeatSale
  if (repeat?.publishable) assert(repeat.pairs >= 8 && repeat.medianAnnualisedPct !== null, `invalid repeat sale ${profile.scope_type}:${profile.scope_key}`)
  else assert(repeat?.medianAnnualisedPct === null, `repeat sale leaked ${profile.scope_type}:${profile.scope_key}`)
}

// Validate neighbor and comparison references in bounded samples/pages.
const neighborCount = await count("ppr_hyperlocal_neighbors?select=*&limit=1")
const neighborRows = await fetchRange(
  "ppr_hyperlocal_neighbors?select=scope_type,scope_key,neighbor_type,neighbor_key,distance_m&order=scope_type.asc,scope_key.asc,neighbor_type.asc,neighbor_key.asc",
)
const rad = value => value * Math.PI / 180
function haversineMetres(lat1, lng1, lat2, lng2) {
  const dLat = rad(lat2 - lat1)
  const dLng = rad(lng2 - lng1)
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2
  return 6371000 * 2 * Math.asin(Math.sqrt(Math.min(1, a)))
}
const reliableBases = new Set(["sale_coordinates_reliable", "independent_geography_reviewed"])
for (const row of neighborRows) {
  const sourceRef = `${row.scope_type}:${row.scope_key}`
  const targetRef = `${row.neighbor_type}:${row.neighbor_key}`
  const source = byRef.get(sourceRef)
  const target = byRef.get(targetRef)
  assert(Boolean(source), `neighbor source missing ${sourceRef}`)
  assert(Boolean(target), `neighbor target missing ${targetRef}`)
  assert(sourceRef !== targetRef, `neighbor self reference ${sourceRef}`)
  assert(row.distance_m > 0 && row.distance_m <= 4000, `neighbor distance ${row.distance_m}`)
  if (source && target) {
    assert(reliableBases.has(source.coordinate_basis) && reliableBases.has(target.coordinate_basis), `neighbor unreliable centre ${sourceRef} -> ${targetRef}`)
    assert(source.latitude !== null && source.longitude !== null && target.latitude !== null && target.longitude !== null, `neighbor missing coordinates ${sourceRef} -> ${targetRef}`)
    const computed = Math.max(1, Math.round(haversineMetres(source.latitude, source.longitude, target.latitude, target.longitude)))
    assert(Math.abs(computed - row.distance_m) <= 1, `neighbor distance mismatch ${sourceRef} -> ${targetRef}: ${row.distance_m} vs ${computed}`)
  }
}

const comparisonRows = await get("ppr_hyperlocal_comparison_snapshots?select=slug,county,parent_slug,label,as_of,payload&limit=1000")
for (const row of comparisonRows) {
  const scopes = Array.isArray(row.payload?.scopes) ? row.payload.scopes : []
  assert(scopes.length >= 2 && scopes.length <= 3, `comparison scope count ${row.slug}`)
  const periods = scopes.map(scope => byRef.get(`${scope.scope_type}:${scope.scope_key}`)).filter(Boolean)
  assert(periods.length === scopes.length, `comparison missing profile ${row.slug}`)
  const monthKey = row.payload?.periodMonths === 36 ? "period36" : "period12"
  const comparisonEligible = profile => meetsHyperlocalAnalysisThreshold(profile.payload[monthKey], profile.scope_type)
  assert(periods.filter(comparisonEligible).length >= 2, `comparison lacks two analysis-eligible markets ${row.slug}`)
}

const samplesCount = await count("ppr_hyperlocal_profile_samples?select=*&limit=1")
const state = await get("ppr_hyperlocal_sync_state?select=id,last_success_at,source_cursor,stats&order=id.asc")
assert(profiles.length >= 20000, `unexpectedly small profile corpus: ${profiles.length}`)
assert(comparisonRows.length >= 100, `unexpectedly small curated comparison corpus: ${comparisonRows.length}`)
const profileState = state.find(item => item.id === "profiles")
assert(Boolean(profileState?.last_success_at), "missing profiles sync state")
if (profileState?.last_success_at) {
  const ageDays = (Date.now() - Date.parse(profileState.last_success_at)) / 86_400_000
  assert(ageDays >= 0 && ageDays <= 40, `profiles sync state stale: ${ageDays.toFixed(1)} days`)
}

// Representative geographic/statistical cohort selected from real profiles.
const topBy = (scopeTypes, predicate, keyFn) => profiles
  .filter(profile => scopeTypes.includes(profile.scope_type) && predicate(profile))
  .sort((a, b) => keyFn(b) - keyFn(a) || a.label.localeCompare(b.label, "en-IE"))
  .slice(0, 3)
  .map(profile => ({
    scope: `${profile.scope_type}:${profile.label}`,
    county: profile.county,
    period12: { sales: profile.payload.period12.registeredCount, comparable: profile.payload.period12.comparableCount, coverage: Number(profile.payload.period12.coverage.toFixed(3)), publishable: profile.payload.period12.publishable },
    period36: { sales: profile.payload.period36.registeredCount, comparable: profile.payload.period36.comparableCount, publishable: profile.payload.period36.publishable },
    coordinateBasis: profile.coordinate_basis,
  }))
const cohort = {
  urban: topBy(["town"], profile => ["Dublin", "Cork", "Galway", "Limerick", "Waterford"].includes(profile.county) && profile.payload.period12.registeredCount >= 100, profile => profile.payload.period12.registeredCount),
  suburban: topBy(["street", "estate"], profile => ["Cork", "Dublin", "Kildare", "Meath", "Wicklow"].includes(profile.county) && profile.payload.period12.registeredCount >= 8, profile => profile.payload.period12.registeredCount),
  ruralOrLowTransaction: topBy(["town", "locality"], profile => !["Dublin", "Cork", "Galway", "Limerick", "Waterford"].includes(profile.county) && profile.payload.period36.registeredCount >= 1 && profile.payload.period36.registeredCount <= 12, profile => profile.payload.period36.registeredCount),
  denseUrbanTowns: topBy(["town"], profile => ["Ballymun", "Cabra", "Coolock", "Crumlin", "Rathmines", "Ringsend", "Phibsborough", "Stoneybatter"].includes(profile.label), profile => profile.payload.period12.registeredCount),
  newBuildHeavy: topBy(["town", "estate"], profile => profile.payload.period36.newBuildShare !== null && profile.payload.period36.newBuildShare >= 0.4 && (profile.payload.period36.newBuild.registeredCount + profile.payload.period36.secondHand.registeredCount) >= 24, profile => profile.payload.period36.newBuildShare ?? 0),
}

// Exercise the two bounded service-role RPCs with representative stored keys/coordinates.
const recentRpcProfile = profiles.find(profile => (profile.scope_type === "street" || profile.scope_type === "estate") && profile.payload.period36.registeredCount >= 2)
let recentRpcRows = 0
if (recentRpcProfile) {
  const rows = await postJson("rpc/openlist_ppr_hyperlocal_recent_sales", {
    p_market_ids: [recentRpcProfile.scope_key],
    p_limit: 12,
  })
  assert(Array.isArray(rows) && rows.length > 0 && rows.length <= 12, "recent sales RPC bounds")
  recentRpcRows = Array.isArray(rows) ? rows.length : 0
}
const nearbyRpcProfile = profiles.find(profile => profile.coordinate_basis === "sale_coordinates_reliable" && profile.latitude !== null && profile.longitude !== null)
let nearbyRpcRows = 0
if (nearbyRpcProfile) {
  const rows = await postJson("rpc/openlist_ppr_hyperlocal_nearby_profiles", {
    p_lat: nearbyRpcProfile.latitude,
    p_lng: nearbyRpcProfile.longitude,
    p_radius_km: 2,
    p_limit: 8,
  })
  assert(Array.isArray(rows) && rows.length >= 1 && rows.length <= 8, "nearby profiles RPC bounds")
  nearbyRpcRows = Array.isArray(rows) ? rows.length : 0
}

const summary = {
  profiles: profiles.length,
  scopeTypes: types,
  publishable12,
  publishable36,
  smallSampleProfiles: smallSample,
  reliableCoordinateProfiles: reliable,
  approximatePayloadBytes: payloadBytes,
  averagePayloadBytes: profiles.length ? Math.round(payloadBytes / profiles.length) : 0,
  neighbors: neighborCount,
  comparisonSnapshots: comparisonRows.length,
  comparisonPeriods: comparisonRows.reduce((acc, row) => {
    const key = row.payload?.periodMonths === 36 ? "36" : "12"
    acc[key] = (acc[key] || 0) + 1
    return acc
  }, {}),
  sampleContainers: samplesCount,
  states: state,
  rpcChecks: { recentSalesRows: recentRpcRows, nearbyProfileRows: nearbyRpcRows },
  cohort,
  errors,
  passed: errors.length === 0,
}
console.log("HYPERLOCAL_VALIDATION_RESULT " + JSON.stringify(summary))
if (errors.length) process.exitCode = 1
