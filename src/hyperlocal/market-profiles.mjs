// Public-data-worker hyperlocal Sold Prices profile pipeline.
// Modes:
//   full        - national rebuild of eligible street/estate markets, audited towns/localities,
//                 precomputed neighbours and curated comparison snapshots.
//   incremental - bounded delta update after the weekly PPR refresh, using compact samples
//                 stored for towns/localities and full member reads for affected streets/estates.
//   audit       - read-only coverage counts against the published profile tables.
// Logs contain aggregate counts only: never addresses, Eircodes, sale IDs or credentials.
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import {
  HYPERLOCAL_BASIS_VERSION,
  buildAnnualRows,
  buildHyperlocalProfilePayload,
  buildRepeatSalePairTokens,
  meetsHyperlocalAnalysisThreshold,
  monthsBeforeDate,
  summarizePeriod,
  summarizeRepeatSalePairTokens,
} from "./market-metrics.mjs"

const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/$/, "")
const key = String(process.env.SUPABASE_SERVICE_ROLE_KEY || "")
if (!url || !key) throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY")
const headers = { apikey: key, Authorization: `Bearer ${key}`, Accept: "application/json" }
const PAGE_SIZE = 1000
const WRITE_BATCH = 60
const mode = String(process.env.HYPERLOCAL_MODE || process.argv[2] || "incremental").toLowerCase()
const countiesFilter = String(process.env.HYPERLOCAL_COUNTIES || "").split(",").map(v => v.trim()).filter(Boolean)
const countiesFilterSet = new Set(countiesFilter.map(value => value.toLowerCase()))
const partialBuild = countiesFilterSet.size > 0
const scopes = JSON.parse(readFileSync(new URL("./market-scopes.json", import.meta.url), "utf8"))
const scopesByCounty = new Map()
for (const scope of scopes) {
  if (partialBuild && !countiesFilterSet.has(String(scope.county).toLowerCase())) continue
  const list = scopesByCounty.get(scope.county) || []
  list.push(scope)
  scopesByCounty.set(scope.county, list)
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = value => createHash("sha256").update(value).digest("hex")
const roundCoord = value => Math.round(value * 1000) / 1000
const refOf = (type, key) => `${type}:${key}`

async function rest(path, options = {}) {
  const { method = "GET", body, extraHeaders = {}, retries = 4 } = options
  let lastError = null
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const response = await fetch(`${url}/rest/v1/${path}`, {
        method,
        headers: {
          ...headers,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
          ...extraHeaders,
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      if (response.ok) return response
      const text = (await response.text()).slice(0, 240)
      if (response.status === 429 || response.status >= 500) {
        lastError = new Error(`Supabase REST ${response.status}: ${text}`)
      } else {
        throw new Error(`Supabase REST ${response.status}: ${text}`)
      }
    } catch (error) {
      lastError = error
      if (attempt === retries) break
    }
    await sleep(400 * 2 ** attempt)
  }
  throw lastError || new Error("Supabase REST request failed")
}

async function restJson(path, options) {
  const response = await rest(path, options)
  return response.json()
}

async function upsert(table, rows, onConflict, extraHeaders = {}) {
  for (let index = 0; index < rows.length; index += WRITE_BATCH) {
    const batch = rows.slice(index, index + WRITE_BATCH)
    await rest(`${table}?on_conflict=${encodeURIComponent(onConflict)}`, {
      method: "POST",
      body: batch,
      extraHeaders: { Prefer: "resolution=merge-duplicates,return=minimal", ...extraHeaders },
    })
  }
}

async function deleteRows(table, filter) {
  await rest(`${table}?${filter}`, { method: "DELETE", extraHeaders: { Prefer: "return=minimal" } })
}

function filterQuery(filters) {
  const params = new URLSearchParams()
  for (const [name, value] of filters) params.append(name, value)
  return params
}

async function fetchPaged({ table, select, filters = [], order, keyset, limit = PAGE_SIZE, onPage }) {
  let last = null
  let total = 0
  for (let page = 0; page < 4000; page += 1) {
    const params = new URLSearchParams()
    params.set("select", select)
    params.set("order", order)
    params.set("limit", String(limit))
    for (const [name, value] of filters) params.append(name, value)
    if (last !== null) params.append(keyset, `gt.${last}`)
    const rows = await restJson(`${table}?${params.toString()}`)
    if (!Array.isArray(rows)) throw new Error(`Expected array from ${table}`)
    total += rows.length
    if (rows.length) await onPage(rows, total)
    if (rows.length < limit) return total
    last = rows[rows.length - 1][keyset]
    if (last === null || last === undefined) throw new Error(`Missing keyset value on ${table}`)
  }
  throw new Error(`Excessive pages on ${table}`)
}

function addDays(dateText, days) {
  const date = new Date(`${dateText}T00:00:00Z`)
  date.setUTCDate(date.getUTCDate() + days)
  return date.toISOString().slice(0, 10)
}
function addMonths(dateText, months) {
  const date = new Date(`${dateText}T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + months)
  return date.toISOString().slice(0, 10)
}
async function fetchDeltaSales(since) {
  const select = "id,county,area_slug,address_raw,verified_parent_slug,date_of_sale,price_eur,not_full_market_price,vat_exclusive,is_new_dwelling,property_key,property_sale_count,ingested_at"
  const rows = []
  for (let offset = 0; offset <= 15000; offset += PAGE_SIZE) {
    const params = new URLSearchParams()
    params.set("select", select)
    params.set("order", "ingested_at.asc,id.asc")
    params.append("ingested_at", `gte.${since}`)
    const page = await restJson(`ppr_sales?${params.toString()}`, {
      extraHeaders: { Range: `${offset}-${offset + PAGE_SIZE - 1}` },
    })
    if (!Array.isArray(page)) throw new Error("Expected ppr_sales array")
    rows.push(...page)
    if (page.length < PAGE_SIZE) break
    if (rows.length > 15000) break
  }
  return rows
}

async function fetchCountySales(county, asOf, onRows) {
  // Scan in independent six-month windows. Earlier approaches that ordered a
  // whole county (or a single boundary date by random UUID id) could exceed the
  // REST statement timeout on large counties. Each window is small enough for
  // an in-window (date_of_sale, id) sort, and Range paging reads every row once.
  const select = "id,county,area_slug,address_raw,verified_parent_slug,date_of_sale,price_eur,not_full_market_price,vat_exclusive,is_new_dwelling,property_key,property_sale_count"
  let total = 0
  let windowStart = "2010-01-01"
  let pages = 0
  while (windowStart <= asOf) {
    const nextStart = addMonths(windowStart, 6)
    const windowEnd = nextStart > asOf ? asOf : addDays(nextStart, -1)
    let windowRows = 0
    for (let offset = 0; offset < 50000; offset += PAGE_SIZE) {
      const params = new URLSearchParams()
      params.set("select", select)
      params.set("order", "date_of_sale.asc,id.asc")
      params.append("county", `eq.${county}`)
      params.append("date_of_sale", `gte.${windowStart}`)
      params.append("date_of_sale", `lte.${windowEnd}`)
      const rows = await restJson(`ppr_sales?${params.toString()}`, {
        extraHeaders: { Range: `${offset}-${offset + PAGE_SIZE - 1}` },
      })
      if (!Array.isArray(rows)) throw new Error("Expected ppr_sales array")
      pages += 1
      if (pages > 8000) throw new Error("Excessive pages on ppr_sales")
      if (!rows.length) break
      total += rows.length
      windowRows += rows.length
      await onRows(rows, total)
      if (rows.length < PAGE_SIZE) break
    }
    if (windowRows > 0 && windowRows % 10000 < PAGE_SIZE) {
      console.log(JSON.stringify({ event: "county_scan_progress", county, through: windowEnd, sales: total }))
    }
    windowStart = nextStart
  }
  return total
}

async function fetchInChunks(table, select, column, values, extraFilters = []) {
  const rows = []
  for (let index = 0; index < values.length; index += 25) {
    const chunk = values.slice(index, index + 25)
    const params = new URLSearchParams()
    params.set("select", select)
    params.append(column, `in.(${chunk.map(value => `"${value}"`).join(",")})`)
    for (const [name, value] of extraFilters) params.append(name, value)
    const page = await restJson(`${table}?${params.toString()}`)
    if (Array.isArray(page)) rows.push(...page)
  }
  return rows
}

async function sourceStatus() {
  const rows = await restJson("ppr_source_status?id=eq.1&select=latest_sale_date,source_checked_at&limit=1")
  return Array.isArray(rows) && rows[0] ? rows[0] : { latest_sale_date: null, source_checked_at: null }
}

function compactSale(row) {
  return {
    id: String(row.id),
    date_of_sale: String(row.date_of_sale),
    price_eur: Number(row.price_eur),
    not_full_market_price: row.not_full_market_price ?? null,
    vat_exclusive: row.vat_exclusive ?? null,
    is_new_dwelling: row.is_new_dwelling ?? null,
    property_key: row.property_key || null,
    property_sale_count: row.property_sale_count == null ? null : Number(row.property_sale_count),
  }
}

function equivalentMarketKey(value) {
  return String(value ?? "").trim().toLowerCase().replace(/[\s'’-]+/g, "")
}

function buildScopeMatcher(county) {
  const list = scopesByCounty.get(county) || []
  const directMap = new Map()
  const keyMap = new Map()
  const slugMap = new Map()
  list.forEach((scope, index) => {
    slugMap.set(scope.canonical, index)
    for (const direct of scope.directSlugs || []) {
      if (!directMap.has(direct)) directMap.set(direct, [])
      directMap.get(direct).push(index)
    }
    for (const key of scope.keys || []) {
      if (!keyMap.has(key)) keyMap.set(key, [])
      keyMap.get(key).push(index)
    }
  })
  return {
    list,
    match(row) {
      const matched = new Set()
      if (row.area_slug && directMap.has(String(row.area_slug).toLowerCase())) {
        for (const index of directMap.get(String(row.area_slug).toLowerCase())) matched.add(index)
      }
      if (row.verified_parent_slug && slugMap.has(String(row.verified_parent_slug).toLowerCase())) {
        matched.add(slugMap.get(String(row.verified_parent_slug).toLowerCase()))
      }
      for (const part of String(row.address_raw || "").split(",")) {
        const key = equivalentMarketKey(part)
        if (!key) continue
        for (const index of keyMap.get(key) || []) matched.add(index)
      }
      return matched
    },
  }
}

function coordinateForMarket(market, independentCentre) {
  const directLat = Number(market.map_lat)
  const directLng = Number(market.map_lng)
  const directCount = Number(market.map_coordinate_count || 0)
  if (Number.isFinite(directLat) && Number.isFinite(directLng) && directCount >= 3 &&
      directLat >= 51 && directLat <= 56 && directLng >= -11.5 && directLng <= -5) {
    return { latitude: roundCoord(directLat), longitude: roundCoord(directLng), coordinate_basis: "sale_coordinates_reliable", coordinate_count: directCount }
  }
  const centreLat = Number(independentCentre?.latitude)
  const centreLng = Number(independentCentre?.longitude)
  if (Number.isFinite(centreLat) && Number.isFinite(centreLng) && centreLat >= 51 && centreLat <= 56 && centreLng >= -11.5 && centreLng <= -5) {
    return { latitude: roundCoord(centreLat), longitude: roundCoord(centreLng), coordinate_basis: "independent_geography_reviewed", coordinate_count: 1 }
  }
  return { latitude: null, longitude: null, coordinate_basis: "unavailable", coordinate_count: 0 }
}

function profileRowFrom({ scopeType, scopeKey, county, label, canonicalPath, parentSlug = null, parentLabel = null, rootSlug = null, rootLabel = null, coords, payload, asOf, signature, generatedAt }) {
  return {
    scope_type: scopeType,
    scope_key: scopeKey,
    county,
    label,
    canonical_path: canonicalPath || null,
    parent_slug: parentSlug || null,
    parent_label: parentLabel || null,
    root_slug: rootSlug || null,
    root_label: rootLabel || null,
    latitude: coords.latitude,
    longitude: coords.longitude,
    coordinate_basis: coords.coordinate_basis,
    coordinate_count: coords.coordinate_count,
    as_of: asOf,
    profile_version: 1,
    payload,
    source_signature: signature,
    generated_at: generatedAt,
  }
}

function comparisonMeta(profile) {
  const span = period => ({
    publishable: Boolean(period.publishable),
    registeredCount: period.registeredCount,
    comparableCount: period.comparableCount,
    coverage: Number(period.coverage),
    medianLow: period.medianLow ?? null,
    medianHigh: period.medianHigh ?? null,
    smallSample: Boolean(period.smallSample),
  })
  return {
    scope_type: profile.scope_type,
    scope_key: profile.scope_key,
    county: profile.county,
    label: profile.label,
    canonical_path: profile.canonical_path,
    parent_slug: profile.parent_slug,
    root_slug: profile.root_slug,
    period12: span(profile.payload.period12),
    period36: span(profile.payload.period36),
  }
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const rad = value => value * Math.PI / 180
  const dLat = rad(lat2 - lat1)
  const dLng = rad(lng2 - lng1)
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dLng / 2) ** 2
  return 6371.0088 * 2 * Math.asin(Math.sqrt(Math.min(1, a)))
}

function buildNeighborRows(profiles) {
  const reliable = profiles.filter(profile =>
    (profile.coordinate_basis === "sale_coordinates_reliable" || profile.coordinate_basis === "independent_geography_reviewed") &&
    profile.latitude !== null && profile.longitude !== null)
  const cell = 0.05
  const buckets = new Map()
  for (const profile of reliable) {
    const x = Math.floor(profile.longitude / cell)
    const y = Math.floor(profile.latitude / cell)
    const key = `${x}:${y}`
    const list = buckets.get(key) || []
    list.push(profile)
    buckets.set(key, list)
  }
  const rows = []
  for (const profile of reliable) {
    const x = Math.floor(profile.longitude / cell)
    const y = Math.floor(profile.latitude / cell)
    const candidates = []
    // A 0.05 degree longitude cell is only ~3.1-3.5 km wide in Ireland, so a
    // 4 km radius can reach two cells away. Search a 5x5 neighbourhood.
    for (let dx = -2; dx <= 2; dx += 1) {
      for (let dy = -2; dy <= 2; dy += 1) {
        for (const other of buckets.get(`${x + dx}:${y + dy}`) || []) {
          if (other.scope_type === profile.scope_type && other.scope_key === profile.scope_key) continue
          const distance = haversineKm(profile.latitude, profile.longitude, other.latitude, other.longitude)
          if (distance > 4 || distance < 0.01) continue
          candidates.push({ other, distance })
        }
      }
    }
    candidates.sort((a, b) => a.distance - b.distance || a.other.label.localeCompare(b.other.label, "en-IE"))
    for (const { other, distance } of candidates.slice(0, 8)) {
      rows.push({
        scope_type: profile.scope_type,
        scope_key: profile.scope_key,
        neighbor_type: other.scope_type,
        neighbor_key: other.scope_key,
        distance_m: Math.max(1, Math.round(distance * 1000)),
        basis: profile.coordinate_basis,
        generated_at: profiles.generatedAt || new Date().toISOString(),
      })
    }
  }
  return rows
}

function profileSlug(profile) {
  if (profile.canonical_path) return profile.canonical_path.split("/").filter(Boolean).at(-1)
  const index = profile.scope_key.indexOf(":")
  return index >= 0 ? profile.scope_key.slice(index + 1) : profile.scope_key
}

function buildComparisonSnapshots(metas, townProfiles, generatedAt, asOf) {
  const byRoot = new Map()
  for (const meta of metas) {
    if (!meta.canonical_path) continue
    const town = townProfiles.find(town => town.county === meta.county && town.slug === (meta.root_slug || meta.parent_slug))
    if (!town) continue
    const eligible = (meta.scope_type === "street" || meta.scope_type === "estate")
      ? meta.parent_slug === town.slug
      : meta.scope_type === "locality" && meta.root_slug === town.slug && meta.parent_slug !== town.slug
    if (!eligible) continue
    const list = byRoot.get(`${meta.county}:${town.slug}`) || []
    list.push(meta)
    byRoot.set(`${meta.county}:${town.slug}`, list)
  }
  const snapshots = []
  for (const [rootKey, candidates] of byRoot) {
    const [county, townSlug] = rootKey.split(":")
    const town = townProfiles.find(item => item.county === county && item.slug === townSlug)
    if (!town) continue
    const analysisEligible = (meta, key) => meetsHyperlocalAnalysisThreshold(meta[key], meta.scope_type)
    let periodMonths = 12
    let eligible = candidates.filter(meta => analysisEligible(meta, "period12"))
    if (eligible.length < 2) {
      periodMonths = 36
      eligible = candidates.filter(meta => analysisEligible(meta, "period36"))
    }
    if (eligible.length < 2) continue
    const key = periodMonths === 12 ? "period12" : "period36"
    const selected = [...eligible].sort((a, b) =>
      b[key].registeredCount - a[key].registeredCount || b[key].comparableCount - a[key].comparableCount ||
      a.label.localeCompare(b.label, "en-IE")).slice(0, 3)
    if (selected.length < 2) continue
    const slugs = selected.map(meta => `${meta.scope_type}-${profileSlug(meta)}`)
    let slug = `${county.toLowerCase()}-${townSlug}-${slugs.join("-vs-")}`.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "")
    if (slug.length > 170) slug = slug.slice(0, 155) + "-" + sha256(slug).slice(0, 8)
    snapshots.push({
      slug,
      county,
      parent_slug: townSlug,
      label: `${town.label}: ${selected.map(meta => meta.label).join(" vs ")}`,
      as_of: asOf,
      payload: {
        version: 1,
        scopes: selected.map(meta => ({ scope_type: meta.scope_type, scope_key: meta.scope_key })),
        periodMonths,
      },
      generated_at: generatedAt,
    })
  }
  return snapshots
}

function encodeSaleToken(sale) {
  return [String(sale.id).slice(0, 12), sale.date_of_sale, sale.price_eur, sale.not_full_market_price, sale.vat_exclusive, sale.is_new_dwelling]
}

function decodeSaleToken(token) {
  if (!Array.isArray(token) || token.length < 6) return null
  return {
    id: String(token[0]),
    date_of_sale: String(token[1]),
    price_eur: Number(token[2]),
    not_full_market_price: token[3] ?? null,
    vat_exclusive: token[4] ?? null,
    is_new_dwelling: token[5] ?? null,
    property_key: null,
  }
}

function samplesFor(sales, asOf) {
  const cutoff = monthsBeforeDate(asOf, 72)
  const tokens = []
  const seen = new Set()
  for (const sale of sales) {
    if (!sale.date_of_sale || sale.date_of_sale <= cutoff || sale.date_of_sale > asOf) continue
    const token = encodeSaleToken(sale)
    const id = token[0] + "|" + token[1]
    if (seen.has(id)) continue
    seen.add(id)
    tokens.push(token)
  }
  return {
    version: 1,
    sales: tokens,
    repeatPairs: buildRepeatSalePairTokens(sales, { asOf }),
  }
}

function mergeAnnual(existingAnnual, computedAnnual, asOf) {
  const cutoffYear = Number(monthsBeforeDate(asOf, 72).slice(0, 4))
  const existing = Array.isArray(existingAnnual) ? existingAnnual : []
  const older = existing.filter(row => Number(row.period) < cutoffYear)
  const boundary = existing.find(row => Number(row.period) === cutoffYear)
  const computedRecent = computedAnnual.filter(row => Number(row.period) > cutoffYear)
  return [...older, ...(boundary ? [boundary] : computedAnnual.filter(row => Number(row.period) === cutoffYear)), ...computedRecent]
    .sort((a, b) => Number(a.period) - Number(b.period))
}

async function updateSyncState(id, sourceCursor, stats, at = new Date().toISOString()) {
  await rest("ppr_hyperlocal_sync_state?on_conflict=id", {
    method: "POST",
    body: [{ id, last_success_at: at, source_cursor: sourceCursor, stats, updated_at: at }],
    extraHeaders: { Prefer: "resolution=merge-duplicates,return=minimal" },
  })
}

async function fullBuild() {
  const generatedAt = new Date().toISOString()
  const status = await sourceStatus()
  const asOf = status.latest_sale_date || generatedAt.slice(0, 10)
  console.log(JSON.stringify({ event: "hyperlocal_full_start", asOf, counties: scopesByCounty.size }))

  const markets = []
  await fetchPaged({
    table: "ppr_street_markets",
    select: "id,county,parent_place_slug,parent_place_label,parent_place_kind,root_place_slug,root_place_label,street_name,street_slug,canonical_path,street_kind,eligibility_status,sales_count,recent_12m_sales_count,last_sale_date,map_lat,map_lng,map_coordinate_count,sitemap_member_since",
    filters: [["eligibility_status", "eq.eligible"], ["sitemap_member_since", "not.is.null"]],
    order: "id.asc",
    keyset: "id",
    onPage: rows => {
      for (const row of rows) {
        if (partialBuild && !countiesFilterSet.has(String(row.county || "").toLowerCase())) continue
        markets.push(row)
      }
    },
  })
  const independent = []
  await fetchPaged({
    table: "ppr_independent_street_centres_v1",
    select: "canonical_path,county,latitude,longitude",
    order: "canonical_path.asc",
    keyset: "canonical_path",
    onPage: rows => independent.push(...rows),
  })
  const independentByPath = new Map(independent.map(row => [row.canonical_path, row]))

  const nested = []
  {
    const rows = await restJson("ppr_nested_estate_snapshots?select=county,estate_slug,root_slug,label,root_label,sale_ids&order=county.asc,estate_slug.asc&limit=1000")
    if (Array.isArray(rows)) nested.push(...rows)
  }
  const nestedByCounty = new Map()
  for (const row of nested) {
    if (partialBuild && !countiesFilterSet.has(String(row.county || "").toLowerCase())) continue
    const list = nestedByCounty.get(row.county) || []
    list.push(row)
    nestedByCounty.set(row.county, list)
  }

  const eligibleMarketIds = new Set(markets.map(market => String(market.id)))
  const marketSales = new Map()
  let membershipRows = 0
  await fetchPaged({
    table: "ppr_street_sale_memberships",
    select: "street_market_id,sale_id,sale:ppr_sales(id,date_of_sale,price_eur,not_full_market_price,vat_exclusive,is_new_dwelling,property_key,property_sale_count)",
    order: "sale_id.asc",
    keyset: "sale_id",
    onPage: rows => {
      membershipRows += rows.length
      for (const row of rows) {
        const marketId = String(row.street_market_id || "")
        if (!eligibleMarketIds.has(marketId) || !row.sale) continue
        const list = marketSales.get(marketId) || []
        list.push(compactSale(row.sale))
        marketSales.set(marketId, list)
      }
      if (membershipRows % 50000 < PAGE_SIZE) console.log(JSON.stringify({ event: "membership_progress", rows: membershipRows, markets: marketSales.size }))
    },
  })

  const profileRows = []
  const comparisonMetas = []
  const reliableMeta = []
  const streetCoordsByScope = new Map()
  const townProfilesForComparisons = []

  for (const market of markets) {
    const scopeType = market.street_kind === "estate" ? "estate" : "street"
    const sales = marketSales.get(String(market.id)) || []
    const payload = buildHyperlocalProfilePayload(sales, { asOf, scopeType })
    const coords = coordinateForMarket(market, independentByPath.get(String(market.canonical_path || "")))
    const signature = sha256(JSON.stringify([scopeType, market.id, asOf, sales.length, payload.period12.comparableCount, payload.period36.comparableCount]))
    const row = profileRowFrom({
      scopeType,
      scopeKey: String(market.id),
      county: market.county,
      label: market.street_name,
      canonicalPath: market.canonical_path,
      parentSlug: market.parent_place_slug,
      parentLabel: market.parent_place_label,
      rootSlug: market.root_place_slug,
      rootLabel: market.root_place_label,
      coords,
      payload,
      asOf,
      signature,
      generatedAt,
    })
    profileRows.push(row)
    comparisonMetas.push(comparisonMeta(row))
    if (coords.latitude !== null && coords.longitude !== null && (coords.coordinate_basis === "sale_coordinates_reliable" || coords.coordinate_basis === "independent_geography_reviewed")) {
      reliableMeta.push({ ...comparisonMeta(row), latitude: coords.latitude, longitude: coords.longitude, coordinate_basis: coords.coordinate_basis })
    }
    if (coords.latitude !== null && coords.longitude !== null && (coords.coordinate_basis === "sale_coordinates_reliable" || coords.coordinate_basis === "independent_geography_reviewed")) {
      for (const slug of new Set([market.parent_place_slug, market.root_place_slug].filter(Boolean))) {
        const key = `${market.county}:${slug}`
        const list = streetCoordsByScope.get(key) || []
        list.push({ lat: coords.latitude, lng: coords.longitude })
        streetCoordsByScope.set(key, list)
      }
    }
  }
  console.log(JSON.stringify({ event: "street_profiles_computed", profiles: profileRows.length, reliable: reliableMeta.length }))
  await upsert("ppr_hyperlocal_profiles", profileRows.splice(0, profileRows.length), "scope_type,scope_key")

  // Process audited town/localities and reconciled estates one county at a time.
  for (const [county] of scopesByCounty) {
    const matcher = buildScopeMatcher(county)
    if (!matcher.list.length) continue
    const countyNested = nestedByCounty.get(county) || []
    const nestedBySaleId = new Map()
    countyNested.forEach((estate, index) => {
      for (const saleId of estate.sale_ids || []) {
        if (!nestedBySaleId.has(saleId)) nestedBySaleId.set(saleId, [])
        nestedBySaleId.get(saleId).push(index)
      }
    })
    const scopeSales = Array.from({ length: matcher.list.length }, () => [])
    const nestedSales = Array.from({ length: countyNested.length }, () => [])
    let countySales = 0
    await fetchCountySales(county, asOf, (rows, total) => {
      countySales = total
      for (const row of rows) {
        const matched = matcher.match(row)
        if (!matched.size && !nestedBySaleId.has(row.id)) continue
        const sale = compactSale(row)
        for (const index of matched) scopeSales[index].push(sale)
        for (const index of nestedBySaleId.get(row.id) || []) nestedSales[index].push(sale)
      }
    })
    let produced = 0
    const samplesRows = []
    const addTownProfile = ({ scopeType, slug, label, parentSlug, parentLabel, rootSlug, rootLabel, sales, canonicalPath }) => {
      if (!sales.length) return
      const payload = buildHyperlocalProfilePayload(sales, { asOf, scopeType })
      const coordList = streetCoordsByScope.get(`${county}:${slug}`) ||
        (parentSlug && parentSlug !== slug ? streetCoordsByScope.get(`${county}:${parentSlug}`) : null) || []
      let coords = { latitude: null, longitude: null, coordinate_basis: "unavailable", coordinate_count: 0 }
      if (coordList.length) {
        const median = values => {
          const sorted = [...values].sort((a, b) => a - b)
          const mid = Math.floor(sorted.length / 2)
          return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
        }
        coords = {
          latitude: Math.round(median(coordList.map(item => item.lat)) * 100) / 100,
          longitude: Math.round(median(coordList.map(item => item.lng)) * 100) / 100,
          coordinate_basis: "recent_sales_centres",
          coordinate_count: coordList.length,
        }
      }
      const signature = sha256(JSON.stringify([scopeType, slug, asOf, sales.length, payload.period12.comparableCount, payload.period36.comparableCount]))
      const row = profileRowFrom({
        scopeType,
        scopeKey: `${county}:${slug}`,
        county,
        label,
        canonicalPath,
        parentSlug,
        parentLabel,
        rootSlug,
        rootLabel,
        coords,
        payload,
        asOf,
        signature,
        generatedAt,
      })
      profileRows.push(row)
      comparisonMetas.push(comparisonMeta(row))
      if (scopeType === "town") {
        townProfilesForComparisons.push({ county, slug, label, meta: comparisonMeta(row) })
      }
      samplesRows.push({
        scope_type: scopeType,
        scope_key: `${county}:${slug}`,
        samples: samplesFor(sales, asOf),
        updated_at: generatedAt,
      })
      produced += 1
    }
    matcher.list.forEach((scope, index) => {
      const canonicalPath = `/sold-prices/${county.toLowerCase()}/${scope.canonical}`
      addTownProfile({
        scopeType: "town",
        slug: scope.canonical,
        label: scope.label,
        parentSlug: scope.canonical,
        parentLabel: scope.label,
        rootSlug: scope.canonical,
        rootLabel: scope.label,
        sales: scopeSales[index],
        canonicalPath,
      })
    })
    countyNested.forEach((estate, index) => {
      const sales = nestedSales[index]
      if (!sales.length) return
      addTownProfile({
        scopeType: "locality",
        slug: estate.estate_slug,
        label: estate.label,
        parentSlug: estate.estate_slug,
        parentLabel: estate.label,
        rootSlug: estate.root_slug,
        rootLabel: estate.root_label,
        sales,
        canonicalPath: `/sold-prices/${county.toLowerCase()}/${estate.estate_slug}`,
      })
    })
    console.log(JSON.stringify({ event: "county_profiles_computed", county, sales: countySales, profiles: produced, nested: countyNested.length }))
    // Write county results early to bound memory; stale rows are pruned after all writes.
    if (samplesRows.length) await upsert("ppr_hyperlocal_profile_samples", samplesRows, "scope_type,scope_key")
    if (profileRows.length) await upsert("ppr_hyperlocal_profiles", profileRows.splice(0, profileRows.length), "scope_type,scope_key")
  }

  if (profileRows.length) await upsert("ppr_hyperlocal_profiles", profileRows, "scope_type,scope_key")
  if (!partialBuild) {
    // Prune any profile/sample rows not regenerated by this national full run.
    await deleteRows("ppr_hyperlocal_profiles", `generated_at=lt.${encodeURIComponent(generatedAt)}`)
    await deleteRows("ppr_hyperlocal_profile_samples", `updated_at=lt.${encodeURIComponent(generatedAt)}`)
  }

  // Precomputed neighbours from reliable market centres. Partial county runs
  // skip neighbours so a subset can never replace the national neighbour graph.
  reliableMeta.generatedAt = generatedAt
  let neighborRows = []
  if (!partialBuild) {
    neighborRows = buildNeighborRows(reliableMeta)
    await upsert("ppr_hyperlocal_neighbors", neighborRows, "scope_type,scope_key,neighbor_type,neighbor_key")
    await deleteRows("ppr_hyperlocal_neighbors", `generated_at=lt.${encodeURIComponent(generatedAt)}`)
  }

  // Curated comparison snapshots: one per town with at least two substantive markets.
  const townMetas = townProfilesForComparisons.map(item => item.meta)
  const comparisons = buildComparisonSnapshots(comparisonMetas, townProfilesForComparisons.map(item => ({ county: item.county, slug: item.slug, label: item.label })), generatedAt, asOf)
  await upsert("ppr_hyperlocal_comparison_snapshots", comparisons, "slug")
  if (!partialBuild) {
    await deleteRows("ppr_hyperlocal_comparison_snapshots", `generated_at=lt.${encodeURIComponent(generatedAt)}`)
  } else {
    const selected = [...new Set(comparisonMetas.map(meta => meta.county).filter(Boolean))]
    if (selected.length) {
      const countyFilter = `county=in.(${selected.map(county => `"${String(county).replace(/"/g, "")}"`).join(",")})`
      await deleteRows("ppr_hyperlocal_comparison_snapshots", `generated_at=lt.${encodeURIComponent(generatedAt)}&${countyFilter}`)
    }
  }

  const coverage = {
    mode: partialBuild ? "partial" : "full",
    streetEstateProfiles: comparisonMetas.filter(meta => meta.scope_type === "street" || meta.scope_type === "estate").length,
    profiles: comparisonMetas.length,
    reliableCentres: reliableMeta.length,
    neighbors: neighborRows.length,
    comparisons: comparisons.length,
    membershipsScanned: membershipRows,
    townScopes: townMetas.length,
    nestedEstates: nested.length,
    basisVersion: HYPERLOCAL_BASIS_VERSION,
  }
  if (partialBuild) {
    console.log(JSON.stringify({ event: "hyperlocal_partial_complete", ...coverage, counties: [...countiesFilterSet] }))
    return coverage
  }
  await updateSyncState("profiles", asOf, { mode: "full", ...coverage, completedAt: generatedAt }, generatedAt)
  await updateSyncState("comparisons", asOf, { mode: "full", comparisons: comparisons.length, completedAt: generatedAt }, generatedAt)
  console.log(JSON.stringify({ event: "hyperlocal_full_complete", ...coverage }))
  return coverage
}

async function incrementalBuild() {
  const stateRows = await restJson("ppr_hyperlocal_sync_state?id=eq.profiles&limit=1")
  const state = Array.isArray(stateRows) && stateRows[0] ? stateRows[0] : null
  if (!state || Date.now() - Date.parse(state.last_success_at) > 45 * 86_400_000) {
    console.log(JSON.stringify({ event: "hyperlocal_incremental_fallback_full", reason: state ? "state_stale" : "missing_state" }))
    return fullBuild()
  }
  const status = await sourceStatus()
  const asOf = status.latest_sale_date || new Date().toISOString().slice(0, 10)
  const since = new Date(Date.parse(state.last_success_at) - 2 * 86_400_000).toISOString()
  const delta = await fetchDeltaSales(since)
  if (delta.length > 15000) {
    console.log(JSON.stringify({ event: "hyperlocal_incremental_fallback_full", reason: "large_delta", delta: delta.length }))
    return fullBuild()
  }
  if (!delta.length) {
    await updateSyncState("profiles", asOf, { ...(state.stats || {}), mode: "incremental", delta: 0, checkedAt: new Date().toISOString() })
    console.log(JSON.stringify({ event: "hyperlocal_incremental_no_changes", asOf }))
    return { delta: 0 }
  }
  const cutoff72 = monthsBeforeDate(asOf, 72)
  if (delta.some(row => row.date_of_sale <= cutoff72 && countyOrScopeMatch(row))) {
    console.log(JSON.stringify({ event: "hyperlocal_incremental_fallback_full", reason: "old_sale_amendment_possible", delta: delta.length }))
    return fullBuild()
  }
  const generatedAt = new Date().toISOString()
  const runStart = generatedAt

  // Affected street/estate markets from memberships.
  const deltaIds = delta.map(row => String(row.id))
  const memberships = []
  for (let index = 0; index < deltaIds.length; index += 30) {
    const chunk = deltaIds.slice(index, index + 30)
    const params = new URLSearchParams()
    params.set("select", "sale_id,street_market_id")
    params.set("sale_id", `in.(${chunk.map(id => `"${id}"`).join(",")})`)
    const rows = await restJson(`ppr_street_sale_memberships?${params.toString()}`)
    if (Array.isArray(rows)) memberships.push(...rows)
  }
  const unaffectedDelta = delta.filter(row => !memberships.some(item => item.sale_id === row.id))
  if (unaffectedDelta.length > Math.max(25, delta.length * 0.05)) {
    // Local-market classification has not yet caught up with this PPR delta; retry the overlapping window next run.
    console.log(JSON.stringify({ event: "hyperlocal_incremental_waiting_classification", delta: delta.length, unclassified: unaffectedDelta.length }))
    await updateSyncState("profiles", asOf, { ...(state.stats || {}), mode: "incremental", waitingClassification: unaffectedDelta.length, checkedAt: generatedAt }, generatedAt)
    return { delta: delta.length, waitingClassification: unaffectedDelta.length }
  }
  const affectedMarkets = [...new Set(memberships.map(item => String(item.street_market_id)))]
  const marketRows = affectedMarkets.length ? await fetchInChunks(
    "ppr_street_markets",
    "id,county,parent_place_slug,parent_place_label,parent_place_kind,root_place_slug,root_place_label,street_name,canonical_path,street_kind,eligibility_status,sitemap_member_since,map_lat,map_lng,map_coordinate_count",
    "id",
    affectedMarkets,
    [["eligibility_status", "eq.eligible"], ["sitemap_member_since", "not.is.null"]],
  ) : []
  const independentByPath = new Map()
  if (marketRows.length) {
    const centres = await restJson("ppr_independent_street_centres_v1?select=canonical_path,county,latitude,longitude&limit=2000")
    if (Array.isArray(centres)) for (const centre of centres) independentByPath.set(centre.canonical_path, centre)
  }
  const salesByMarket = new Map()
  for (const marketIdsChunk of chunkArray(marketRows.map(row => String(row.id)), 12)) {
    await fetchPaged({
      table: "ppr_street_sale_memberships",
      select: "street_market_id,sale_id,sale:ppr_sales(id,date_of_sale,price_eur,not_full_market_price,vat_exclusive,is_new_dwelling,property_key,property_sale_count)",
      filters: [["street_market_id", `in.(${marketIdsChunk.map(id => `"${id}"`).join(",")})`]],
      order: "sale_id.asc",
      keyset: "sale_id",
      onPage: rows => {
        for (const row of rows) {
          if (!row.sale) continue
          const marketId = String(row.street_market_id)
          const list = salesByMarket.get(marketId) || []
          list.push(compactSale(row.sale))
          salesByMarket.set(marketId, list)
        }
      },
    })
  }
  const updatedProfiles = []
  for (const market of marketRows) {
    const scopeType = market.street_kind === "estate" ? "estate" : "street"
    const sales = salesByMarket.get(String(market.id)) || []
    const payload = buildHyperlocalProfilePayload(sales, { asOf, scopeType })
    const coords = coordinateForMarket(market, independentByPath.get(String(market.canonical_path || "")))
    const signature = sha256(JSON.stringify([scopeType, market.id, asOf, sales.length, payload.period12.comparableCount, payload.period36.comparableCount]))
    updatedProfiles.push(profileRowFrom({
      scopeType,
      scopeKey: String(market.id),
      county: market.county,
      label: market.street_name,
      canonicalPath: market.canonical_path,
      parentSlug: market.parent_place_slug,
      parentLabel: market.parent_place_label,
      rootSlug: market.root_place_slug,
      rootLabel: market.root_place_label,
      coords,
      payload,
      asOf,
      signature,
      generatedAt,
    }))
  }
  if (updatedProfiles.length) await upsert("ppr_hyperlocal_profiles", updatedProfiles, "scope_type,scope_key")

  // Affected towns/localities using stored compact samples (72 months) plus delta transactions.
  const deltaByScope = new Map()
  for (const row of delta) {
    if (!row.county || !scopesByCounty.has(row.county)) continue
    const matcher = buildScopeMatcher(row.county)
    for (const index of matcher.match(row)) {
      const scope = matcher.list[index]
      const key = `${row.county}:${scope.canonical}`
      const list = deltaByScope.get(key) || []
      list.push(compactSale(row))
      deltaByScope.set(key, list)
    }
  }
  // Prior sale lookups for repeat-sale pairs from the delta.
  const propertyKeys = [...new Set(delta.filter(row => row.property_key && Number(row.property_sale_count || 1) > 1).map(row => String(row.property_key)))]
  const repeatSalesByProperty = new Map()
  for (const keyChunk of chunkArray(propertyKeys, 30)) {
    const params = new URLSearchParams()
    params.set("select", "id,county,area_slug,address_raw,verified_parent_slug,date_of_sale,price_eur,not_full_market_price,vat_exclusive,is_new_dwelling,property_key,property_sale_count")
    params.set("property_key", `in.(${keyChunk.map(value => `"${value}"`).join(",")})`)
    const rows = await restJson(`ppr_sales?${params.toString()}`)
    for (const row of Array.isArray(rows) ? rows : []) {
      const list = repeatSalesByProperty.get(String(row.property_key)) || []
      list.push(compactSale(row))
      repeatSalesByProperty.set(String(row.property_key), list)
    }
  }
  const updatedTownRefs = []
  for (const [scopeKey, deltaSales] of deltaByScope) {
    const separator = scopeKey.indexOf(":")
    const county = scopeKey.slice(0, separator)
    const slug = scopeKey.slice(separator + 1)
    const params = new URLSearchParams()
    params.set("select", "scope_type,scope_key,county,label,canonical_path,parent_slug,parent_label,root_slug,root_label,latitude,longitude,coordinate_basis,coordinate_count,as_of,profile_version,payload,source_signature,generated_at")
    params.set("scope_type", "eq.town")
    params.set("scope_key", `eq.${scopeKey}`)
    params.set("limit", "1")
    const profiles = await restJson(`ppr_hyperlocal_profiles?${params.toString()}`)
    const profile = Array.isArray(profiles) && profiles[0] ? profiles[0] : null
    if (!profile) continue
    const sampleParams = new URLSearchParams()
    sampleParams.set("select", "scope_type,scope_key,samples")
    sampleParams.set("scope_type", "eq.town")
    sampleParams.set("scope_key", `eq.${scopeKey}`)
    sampleParams.set("limit", "1")
    const sampleRows = await restJson(`ppr_hyperlocal_profile_samples?${sampleParams.toString()}`)
    const stored = Array.isArray(sampleRows) && sampleRows[0] && sampleRows[0].samples && typeof sampleRows[0].samples === "object"
      ? sampleRows[0].samples
      : { version: 1, sales: [], repeatPairs: [] }
    const cutoff = monthsBeforeDate(asOf, 72)
    const tokenMap = new Map()
    for (const token of Array.isArray(stored.sales) ? stored.sales : []) {
      const decoded = decodeSaleToken(token)
      if (!decoded || decoded.date_of_sale <= cutoff || decoded.date_of_sale > asOf) continue
      tokenMap.set(`${decoded.id}|${decoded.date_of_sale}`, token)
    }
    for (const sale of deltaSales) {
      if (sale.date_of_sale <= cutoff || sale.date_of_sale > asOf) continue
      const token = encodeSaleToken(sale)
      tokenMap.set(`${token[0]}|${token[1]}`, token)
    }
    const tokens = [...tokenMap.values()]
    const decodedSales = tokens.map(decodeSaleToken).filter(Boolean)
    const repeatPairMap = new Map()
    for (const token of Array.isArray(stored.repeatPairs) ? stored.repeatPairs : []) {
      if (!Array.isArray(token) || token.length < 4) continue
      if (token[1] <= monthsBeforeDate(asOf, 120) || token[1] > asOf) continue
      repeatPairMap.set(`${token[0]}|${token[1]}|${token[4] || ""}`, token)
    }
    const matcher = buildScopeMatcher(county)
    for (const sale of deltaSales) {
      if (!sale.property_key || Number(sale.property_sale_count || 1) <= 1) continue
      const related = repeatSalesByProperty.get(String(sale.property_key)) || []
      const scopedRelated = related.filter(row => {
        if (row.county !== county) return false
        const matched = matcher.match(row)
        return matched.has(matcher.list.findIndex(scope => scope.canonical === slug))
      })
      for (const token of buildRepeatSalePairTokens(scopedRelated, { asOf })) {
        repeatPairMap.set(`${token[0]}|${token[1]}|${token[4] || ""}`, token)
      }
    }
    const scopeType = profile.payload.scopeType === "locality" ? "locality" : "town"
    const period12 = summarizePeriod(decodedSales, { asOf, months: 12, scopeType })
    const period36 = summarizePeriod(decodedSales, { asOf, months: 36, scopeType })
    const annual = mergeAnnual(profile.payload.annual, buildAnnualRows(decodedSales, { asOf, scopeType }), asOf)
    const repeatSale = summarizeRepeatSalePairTokens([...repeatPairMap.values()], { asOf })
    const payload = { version: 1, basisVersion: HYPERLOCAL_BASIS_VERSION, asOf, scopeType, period12, period36, annual, repeatSale }
    const signature = sha256(JSON.stringify([scopeType, slug, asOf, decodedSales.length, period12.comparableCount, period36.comparableCount]))
    await upsert("ppr_hyperlocal_profiles", [{
      scope_type: "town",
      scope_key: scopeKey,
      county: profile.county,
      label: profile.label,
      canonical_path: profile.canonical_path,
      parent_slug: profile.parent_slug,
      parent_label: profile.parent_label,
      root_slug: profile.root_slug,
      root_label: profile.root_label,
      latitude: profile.latitude,
      longitude: profile.longitude,
      coordinate_basis: profile.coordinate_basis,
      coordinate_count: profile.coordinate_count,
      as_of: asOf,
      profile_version: 1,
      payload,
      source_signature: signature,
      generated_at: generatedAt,
    }], "scope_type,scope_key")
    await upsert("ppr_hyperlocal_profile_samples", [{
      scope_type: "town",
      scope_key: scopeKey,
      samples: { version: 1, sales: tokens, repeatPairs: [...repeatPairMap.values()] },
      updated_at: generatedAt,
    }], "scope_type,scope_key")
    updatedTownRefs.push({ scope_type: "town", scope_key: scopeKey, county, slug })
  }

  // Refresh neighbours for updated reliable profiles using minimal current metadata.
  const affectedRefs = new Set([...updatedProfiles.map(row => refOf(row.scope_type, row.scope_key))])
  const allMetaRows = []
  for (const scopeType of ["street", "estate", "town", "locality"]) {
    await fetchPaged({
      table: "ppr_hyperlocal_profiles",
      select: "scope_type,scope_key,county,label,canonical_path,parent_slug,parent_label,root_slug,root_label,latitude,longitude,coordinate_basis,coordinate_count",
      filters: [["scope_type", `eq.${scopeType}`]],
      order: "scope_key.asc",
      keyset: "scope_key",
      onPage: rows => allMetaRows.push(...rows),
    })
  }
  const reliableAll = allMetaRows.filter(row =>
    (row.coordinate_basis === "sale_coordinates_reliable" || row.coordinate_basis === "independent_geography_reviewed") &&
    row.latitude !== null && row.longitude !== null)
  const affectedReliable = reliableAll.filter(row => affectedRefs.has(refOf(row.scope_type, row.scope_key)))
  // Delete old neighbour rows for every updated source scope, including any
  // market that is no longer reliably centred, so no stale distances survive.
  const sourceRefs = [...new Set(updatedProfiles.map(row => refOf(row.scope_type, row.scope_key)))]
  for (const ref of sourceRefs) {
    const i = ref.indexOf(":")
    const type = ref.slice(0, i)
    const scopeKey = ref.slice(i + 1)
    await deleteRows("ppr_hyperlocal_neighbors", `scope_type=eq.${encodeURIComponent(type)}&scope_key=eq.${encodeURIComponent(scopeKey)}`)
  }
  if (affectedReliable.length) {
    // Recompute against the full reliable cohort for accurate nearest neighbours.
    const fullNeighbors = buildNeighborRows(reliableAll.map(row => ({ ...row, generatedAt })))
    const affectedKeys = new Set(affectedReliable.map(row => refOf(row.scope_type, row.scope_key)))
    const rowsToWrite = fullNeighbors.filter(row => affectedKeys.has(refOf(row.scope_type, row.scope_key)))
    if (rowsToWrite.length) await upsert("ppr_hyperlocal_neighbors", rowsToWrite, "scope_type,scope_key,neighbor_type,neighbor_key")
    console.log(JSON.stringify({ event: "hyperlocal_neighbors_refreshed", scopes: sourceRefs.length, rows: rowsToWrite.length }))
  }

  // Refresh comparison snapshots for affected town roots.
  const affectedRoots = new Set()
  for (const row of updatedProfiles) if (row.root_slug || row.parent_slug) affectedRoots.add(`${row.county}:${row.root_slug || row.parent_slug}`)
  for (const row of updatedTownRefs) affectedRoots.add(`${row.county}:${row.slug}`)
  let comparisonsUpdated = 0
  for (const rootKey of affectedRoots) {
    const separator = rootKey.indexOf(":")
    const county = rootKey.slice(0, separator)
    const rootSlug = rootKey.slice(separator + 1)
    const params = new URLSearchParams()
    params.set("select", "scope_type,scope_key,county,label,canonical_path,parent_slug,root_slug,payload")
    params.append("county", `eq.${county}`)
    params.append("root_slug", `eq.${rootSlug}`)
    const profiles = await restJson(`ppr_hyperlocal_profiles?${params.toString()}`)
    if (!Array.isArray(profiles) || profiles.length < 2) continue
    const metas = profiles.map(row => comparisonMeta({
      ...row,
      payload: { period12: row.payload.period12, period36: row.payload.period36 },
    }))
    const townProfile = await restJson(`ppr_hyperlocal_profiles?select=label&scope_type=eq.town&scope_key=eq.${encodeURIComponent(`${county}:${rootSlug}`)}&limit=1`)
    const townLabel = Array.isArray(townProfile) && townProfile[0] ? townProfile[0].label : rootSlug.replace(/-/g, " ").replace(/\b\w/g, c => c.toUpperCase())
    const snapshot = buildComparisonSnapshots(metas, [{ county, slug: rootSlug, label: townLabel }], generatedAt, asOf)
    const snapshotFilter = `county=eq.${encodeURIComponent(county)}&parent_slug=eq.${encodeURIComponent(rootSlug)}`
    await deleteRows("ppr_hyperlocal_comparison_snapshots", snapshotFilter)
    if (snapshot.length) {
      await upsert("ppr_hyperlocal_comparison_snapshots", snapshot, "slug")
      comparisonsUpdated += snapshot.length
    }
  }

  const stats = {
    mode: "incremental",
    delta: delta.length,
    updatedStreetEstateProfiles: updatedProfiles.length,
    updatedTownProfiles: updatedTownRefs.length,
    comparisonsUpdated,
    waitingClassification: unaffectedDelta.length,
    completedAt: generatedAt,
    basisVersion: HYPERLOCAL_BASIS_VERSION,
  }
  const keepPreviousCursor = unaffectedDelta.length > 0
  await updateSyncState("profiles", asOf, stats, keepPreviousCursor ? state.last_success_at : generatedAt)
  await updateSyncState("comparisons", asOf, { mode: "incremental", comparisonsUpdated, completedAt: generatedAt }, generatedAt)
  console.log(JSON.stringify({ event: "hyperlocal_incremental_complete", ...stats }))
  return stats
}

async function refreshNeighbors() {
  // Surgical neighbour refresh from published reliable market centres. Used
  // after a distance-algorithm correction or manual repair without rerunning
  // the national county/profile backfill.
  const generatedAt = new Date().toISOString()
  const allRows = []
  for (const scopeType of ["street", "estate", "town", "locality"]) {
    await fetchPaged({
      table: "ppr_hyperlocal_profiles",
      select: "scope_type,scope_key,county,label,canonical_path,parent_slug,parent_label,root_slug,root_label,latitude,longitude,coordinate_basis,coordinate_count",
      filters: [["scope_type", `eq.${scopeType}`]],
      order: "scope_key.asc",
      keyset: "scope_key",
      onPage: rows => allRows.push(...rows),
    })
  }
  const reliable = allRows.filter(row =>
    (row.coordinate_basis === "sale_coordinates_reliable" || row.coordinate_basis === "independent_geography_reviewed") &&
    row.latitude !== null && row.longitude !== null)
  const rows = buildNeighborRows(reliable.map(row => ({ ...row, generatedAt })))
  if (!rows.length) throw new Error("Neighbour refresh produced no rows")
  await upsert("ppr_hyperlocal_neighbors", rows, "scope_type,scope_key,neighbor_type,neighbor_key")
  await deleteRows("ppr_hyperlocal_neighbors", `generated_at=lt.${encodeURIComponent(generatedAt)}`)
  const stats = { mode: "neighbors", profiles: allRows.length, reliableCentres: reliable.length, rows: rows.length, completedAt: generatedAt }
  console.log(JSON.stringify({ event: "hyperlocal_neighbors_complete", ...stats }))
  return stats
}

function chunkArray(values, size) {
  const chunks = []
  for (let index = 0; index < values.length; index += size) chunks.push(values.slice(index, index + size))
  return chunks
}

function countyOrScopeMatch(row) {
  return row.county && scopesByCounty.has(row.county) && row.date_of_sale
}

async function audit() {
  const tables = [
    ["ppr_hyperlocal_profiles", "select=scope_type,scope_key,county,label,canonical_path,parent_slug,payload,coordinate_basis&limit=1000"],
    ["ppr_hyperlocal_neighbors", "select=scope_type,scope_key,neighbor_type,neighbor_key&limit=1000"],
    ["ppr_hyperlocal_comparison_snapshots", "select=slug,county,payload&limit=1000"],
  ]
  for (const [table, query] of tables) {
    const response = await rest(`${table}?${query}`, { extraHeaders: { Prefer: "count=exact", Range: "0-0" } })
    const range = response.headers.get("content-range") || ""
    console.log(JSON.stringify({ table, count: Number(range.split("/")[1]) || 0 }))
  }
  const state = await restJson("ppr_hyperlocal_sync_state?select=id,last_success_at,source_cursor,stats")
  console.log(JSON.stringify({ syncState: state }))
}

const main = mode === "full" ? fullBuild : mode === "neighbors" ? refreshNeighbors : mode === "audit" ? audit : incrementalBuild
main().catch(error => {
  console.error(JSON.stringify({ event: "hyperlocal_profiles_failed", mode, error: error instanceof Error ? error.message : String(error) }))
  process.exitCode = 1
})
