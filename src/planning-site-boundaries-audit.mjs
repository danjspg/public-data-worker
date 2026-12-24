// Read-only national coverage audit for the Planning Application Sites polygon
// feed against the production OpenList planning corpus.
//
// Runs only in trusted GitHub Actions or an operator environment with
// NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY. Performs SELECTs
// only. Output contains aggregate counts by authority/year, never references,
// application IDs, addresses or credentials.

import { writeFileSync, mkdirSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  PLANNING_BOUNDARY_AUTHORITY_CODES,
  PLANNING_SITE_BOUNDARY_LAYER_URL,
  arcgisBoundaryAttributeSignature,
  createApplicationReferenceIndex,
  matchApplicationReference,
  planningBoundaryAuthorityCode,
  planningBoundaryReferenceKey,
} from "./planning-site-boundary.mjs"
import { fetchAllBoundaryAttributes } from "./planning-site-boundaries-source.mjs"

const APPLICATION_PAGE_SIZE = 1000
const APPLICATION_FIELDS = "id,local_authority_code,reference,registration_date"

function parseArgs(argv) {
  const options = { out: "planning-site-boundary-coverage.json", markdown: null, maxApplicationPages: 0 }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--out") options.out = argv[++index]
    else if (arg === "--markdown") options.markdown = argv[++index]
    else if (arg === "--max-application-pages") options.maxApplicationPages = Number(argv[++index]) || 0
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

function requireEnv(env, name) {
  const value = String(env[name] ?? "").trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

async function fetchAllApplications(supabase, { pageSize = APPLICATION_PAGE_SIZE, maxPages = 0 } = {}) {
  const rows = []
  let cursor = null
  let pages = 0
  while (true) {
    let query = supabase
      .from("planning_applications")
      .select(APPLICATION_FIELDS)
      .order("id", { ascending: true })
      .limit(pageSize)
    if (cursor) query = query.gt("id", cursor)
    const { data, error } = await query
    if (error) throw new Error(`planning_applications read failed: ${error.message || error.code || "unknown"}`)
    const batch = data ?? []
    rows.push(...batch)
    pages += 1
    if (batch.length < pageSize) break
    cursor = batch[batch.length - 1].id
    if (maxPages && pages >= maxPages) break
  }
  return rows
}

function yearOfDate(value) {
  if (!value) return null
  const text = String(value)
  const match = text.match(/^(\d{4})/)
  return match ? Number(match[1]) : null
}

function yearOfEpoch(value) {
  const number = Number(value)
  return Number.isFinite(number) ? new Date(number).getUTCFullYear() : null
}

function percent(numerator, denominator) {
  if (!denominator) return 0
  return Math.round((numerator / denominator) * 1000) / 10
}

function increment(map, key, amount = 1) {
  map.set(key, (map.get(key) ?? 0) + amount)
}

function isoDateFromEpoch(value) {
  const number = Number(value)
  return Number.isFinite(number) ? new Date(number).toISOString().slice(0, 10) : null
}

export function buildCoverageReport({ polygonRows, applications, sampledAt = new Date().toISOString() }) {
  const authorityStats = new Map()
  for (const code of PLANNING_BOUNDARY_AUTHORITY_CODES) {
    authorityStats.set(code, {
      code,
      openListApplications: 0,
      openListApplicationsByYear: {},
      matchedApplications: new Set(),
      matchedApplicationsByYear: {},
      openListYears: new Set(),
      polygons: 0,
      matchedPolygons: 0,
      unmatchedPolygons: 0,
      ambiguousPolygons: 0,
      unknownAuthorityPolygons: 0,
      exactMatches: 0,
      canonicalMatches: 0,
      distinctSourceReferences: new Set(),
      matchedReferences: new Set(),
      polygonsByReceivedYear: {},
      polygonsPerMatchedApplication: new Map(),
      unmatchedReasons: {},
      etlDates: new Set(),
      minReceived: null,
      maxReceived: null,
      nullReference: 0,
      nullReceived: 0,
      nullAreaField: 0,
      sourceSignatures: new Set(),
    })
  }

  const unknownApplicationAuthorities = new Map()
  const validApplications = []
  for (const application of applications) {
    const code = planningBoundaryAuthorityCode(application.local_authority_code)
    if (!code) {
      increment(unknownApplicationAuthorities, String(application.local_authority_code ?? "null"))
      continue
    }
    validApplications.push(application)
    const stats = authorityStats.get(code)
    stats.openListApplications += 1
    const year = yearOfDate(application.registration_date)
    if (year) {
      stats.openListYears.add(year)
      incrementMapObject(stats.openListApplicationsByYear, year)
    }
  }
  // Build per-authority indices lazily so memory stays proportional to the corpus.
  const indexByAuthority = buildAuthorityIndexes(validApplications)

  let unknownAuthoritySourcePolygons = 0
  let nullSourceReferences = 0
  for (const row of polygonRows) {
    const code = planningBoundaryAuthorityCode(row.PlanningAuthority)
    if (!code) {
      unknownAuthoritySourcePolygons += 1
      continue
    }
    const stats = authorityStats.get(code)
    stats.polygons += 1
    if (row.ETL_DATE != null) stats.etlDates.add(new Date(Number(row.ETL_DATE)).toISOString().slice(0, 10))
    if (Number.isFinite(Number(row.ReceivedDate))) {
      const date = isoDateFromEpoch(row.ReceivedDate)
      if (!stats.maxReceived || date > stats.maxReceived) stats.maxReceived = date
      if (!stats.minReceived || date < stats.minReceived) stats.minReceived = date
    } else stats.nullReceived += 1
    if (row.AreaofSite == null || row.AreaofSite === "") stats.nullAreaField += 1
    if (row.ApplicationNumber == null || String(row.ApplicationNumber).trim() === "") {
      stats.nullReference += 1
      nullSourceReferences += 1
    } else {
      stats.distinctSourceReferences.add(planningBoundaryReferenceKey(row.ApplicationNumber))
    }
    stats.sourceSignatures.add(arcgisBoundaryAttributeSignature(row))

    const receivedYear = yearOfEpoch(row.ReceivedDate) ?? "unknown"
    const yearBucket = stats.polygonsByReceivedYear[receivedYear] ?? { matched: 0, unmatched: 0, ambiguous: 0 }
    const match = matchApplicationReference(indexByAuthority.get(code), code, row.ApplicationNumber)
    if (match.status === "matched") {
      stats.matchedPolygons += 1
      stats.matchedReferences.add(planningBoundaryReferenceKey(row.ApplicationNumber))
      if (match.method === "exact_reference") stats.exactMatches += 1
      else stats.canonicalMatches += 1
      stats.matchedApplications.add(match.applicationId)
      stats.polygonsPerMatchedApplication.set(match.applicationId, (stats.polygonsPerMatchedApplication.get(match.applicationId) ?? 0) + 1)
      yearBucket.matched += 1
    } else if (match.status === "ambiguous") {
      stats.ambiguousPolygons += 1
      incrementMapObject(stats.unmatchedReasons, "ambiguous_match")
      yearBucket.ambiguous += 1
    } else {
      stats.unmatchedPolygons += 1
      incrementMapObject(stats.unmatchedReasons, match.reason || "unmatched")
      yearBucket.unmatched += 1
    }
    stats.polygonsByReceivedYear[receivedYear] = yearBucket
  }

  // Application-level coverage by registration year requires a second pass over
  // each authority's applications and matched IDs.
  for (const application of validApplications) {
    const code = application.local_authority_code
    const stats = authorityStats.get(code)
    if (!stats.matchedApplications.has(String(application.id))) continue
    const year = yearOfDate(application.registration_date)
    if (!year) continue
    incrementMapObject(stats.matchedApplicationsByYear, year)
  }

  const authorities = []
  let totals = {
    polygons: 0, matchedPolygons: 0, unmatchedPolygons: 0, ambiguousPolygons: 0,
    openListApplications: 0, matchedApplications: 0,
    exactMatches: 0, canonicalMatches: 0,
    matchedApplicationPolygons: 0, multipartMatchedApplications: 0,
    duplicateGeometryRiskApplications: 0, unknownAuthoritySourcePolygons,
    unknownApplicationAuthorities: Object.fromEntries(unknownApplicationAuthorities),
    nullSourceReferences,
  }
  for (const code of PLANNING_BOUNDARY_AUTHORITY_CODES) {
    const stats = authorityStats.get(code)
    const matchedApplications = stats.matchedApplications.size
    const multipart = [...stats.polygonsPerMatchedApplication.values()].filter((count) => count > 1).length
    const entry = {
      code,
      openListApplications: stats.openListApplications,
      matchedApplications,
      applicationCoveragePct: percent(matchedApplications, stats.openListApplications),
      unmatchedOpenListApplications: stats.openListApplications - matchedApplications,
      polygons: stats.polygons,
      matchedPolygons: stats.matchedPolygons,
      unmatchedPolygons: stats.unmatchedPolygons,
      ambiguousPolygons: stats.ambiguousPolygons,
      polygonMatchPct: percent(stats.matchedPolygons, stats.polygons),
      exactMatches: stats.exactMatches,
      canonicalMatches: stats.canonicalMatches,
      matchedReferences: stats.matchedReferences.size,
      distinctSourceReferences: stats.distinctSourceReferences.size,
      multipartMatchedApplications: multipart,
      polygonsPerMatchedApplication: {
        one: matchedApplications - multipart,
        multiple: multipart,
        max: Math.max(1, ...stats.polygonsPerMatchedApplication.values()),
      },
      unmatchedReasons: stats.unmatchedReasons,
      etlDates: [...stats.etlDates].sort(),
      minReceived: stats.minReceived,
      maxReceived: stats.maxReceived,
      nullReference: stats.nullReference,
      nullReceived: stats.nullReceived,
      nullAreaField: stats.nullAreaField,
      sourceSignatures: stats.sourceSignatures.size,
      openListApplicationsByYear: stats.openListApplicationsByYear,
      matchedApplicationsByYear: stats.matchedApplicationsByYear,
      polygonsByReceivedYear: stats.polygonsByReceivedYear,
    }
    authorities.push(entry)
    totals.polygons += entry.polygons
    totals.matchedPolygons += entry.matchedPolygons
    totals.unmatchedPolygons += entry.unmatchedPolygons
    totals.ambiguousPolygons += entry.ambiguousPolygons
    totals.openListApplications += entry.openListApplications
    totals.matchedApplications += entry.matchedApplications
    totals.exactMatches += entry.exactMatches
    totals.canonicalMatches += entry.canonicalMatches
    totals.matchedApplicationPolygons += stats.polygonsPerMatchedApplication.size
    totals.multipartMatchedApplications += entry.multipartMatchedApplications
  }
  totals.applicationCoveragePct = percent(totals.matchedApplications, totals.openListApplications)
  totals.polygonMatchPct = percent(totals.matchedPolygons, totals.polygons)
  totals.polygonsPerMatchedApplication = totals.matchedApplications
    ? Math.round((totals.matchedPolygons / totals.matchedApplications) * 100) / 100
    : 0

  // National application coverage by registration year.
  const nationalApplicationsByYear = {}
  const nationalMatchedApplicationsByYear = {}
  for (const authority of authorities) {
    for (const [year, count] of Object.entries(authority.openListApplicationsByYear)) incrementMapObject(nationalApplicationsByYear, year, count)
    for (const [year, count] of Object.entries(authority.matchedApplicationsByYear)) incrementMapObject(nationalMatchedApplicationsByYear, year, count)
  }
  const applicationCoverageByYear = {}
  for (const year of [...new Set([...Object.keys(nationalApplicationsByYear), ...Object.keys(nationalMatchedApplicationsByYear)])].sort()) {
    const total = nationalApplicationsByYear[year] ?? 0
    const matched = nationalMatchedApplicationsByYear[year] ?? 0
    applicationCoverageByYear[year] = { applications: total, matchedApplications: matched, coveragePct: percent(matched, total) }
  }

  return {
    generatedAt: sampledAt,
    source: {
      name: "National Planning Application Database — Planning Application Sites",
      layerUrl: PLANNING_SITE_BOUNDARY_LAYER_URL,
      licence: "CC BY 4.0",
    },
    totals,
    applicationCoverageByYear,
    authorities,
  }
}

function buildAuthorityIndexes(applications) {
  const grouped = new Map()
  for (const application of applications) {
    const code = application.local_authority_code
    if (!grouped.has(code)) grouped.set(code, [])
    grouped.get(code).push(application)
  }
  const indexes = new Map()
  for (const [code, rows] of grouped) indexes.set(code, createApplicationReferenceIndex(rows))
  return indexes
}

function incrementMapObject(object, key, amount = 1) {
  object[key] = (object[key] ?? 0) + amount
}

function renderMarkdown(report) {
  const lines = []
  lines.push("# National planning application site boundary coverage audit", "")
  lines.push(`Generated: ${report.generatedAt}`)
  lines.push(`Source: ${report.source.name} (${report.source.layerUrl}) — licence ${report.source.licence}`, "")
  const t = report.totals
  lines.push("## Headline", "")
  lines.push(`- OpenList planning applications audited: **${t.openListApplications.toLocaleString("en-IN")}** across 31 authorities`)
  lines.push(`- Reliably matched to at least one source polygon: **${t.matchedApplications.toLocaleString("en-IN")}** (${t.applicationCoveragePct}% of OpenList applications)`)
  lines.push(`- Source polygons: **${t.polygons.toLocaleString("en-IN")}**; matched **${t.matchedPolygons.toLocaleString("en-IN")}** (${t.polygonMatchPct}%); unmatched **${t.unmatchedPolygons.toLocaleString("en-IN")}**; ambiguous **${t.ambiguousPolygons.toLocaleString("en-IN")}**`)
  lines.push(`- Match method: exact reference ${t.exactMatches.toLocaleString("en-IN")}, normalised reference ${t.canonicalMatches.toLocaleString("en-IN")}`)
  lines.push(`- Applications with more than one matched polygon (multi-part site): **${t.multipartMatchedApplications.toLocaleString("en-IN")}**; average ${t.polygonsPerMatchedApplication} polygons per matched application`)
  lines.push("")
  lines.push("## Coverage by planning authority", "")
  lines.push("| Authority | OpenList apps | Matched apps | Coverage | Source polygons | Matched polygons | Unmatched polygons | Ambiguous | Latest source ETL |")
  lines.push("|---|---:|---:|---:|---:|---:|---:|---:|---|")
  for (const authority of report.authorities) {
    lines.push(`| ${authority.code} | ${authority.openListApplications.toLocaleString("en-IN")} | ${authority.matchedApplications.toLocaleString("en-IN")} | ${authority.applicationCoveragePct}% | ${authority.polygons.toLocaleString("en-IN")} | ${authority.matchedPolygons.toLocaleString("en-IN")} | ${authority.unmatchedPolygons.toLocaleString("en-IN")} | ${authority.ambiguousPolygons.toLocaleString("en-IN")} | ${authority.etlDates.at(-1) ?? "-"} |`)
  }
  lines.push("")
  lines.push("## Application coverage by registration year", "")
  lines.push("| Registration year | OpenList apps | Matched apps | Coverage |")
  lines.push("|---|---:|---:|---:|")
  for (const [year, entry] of Object.entries(report.applicationCoverageByYear)) {
    lines.push(`| ${year} | ${entry.applications.toLocaleString("en-IN")} | ${entry.matchedApplications.toLocaleString("en-IN")} | ${entry.coveragePct}% |`)
  }
  lines.push("")
  return lines.join("\n")
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  const supabaseUrl = requireEnv(process.env, "NEXT_PUBLIC_SUPABASE_URL")
  // Read-only audit: prefer a least-privilege read key when configured.
  const serviceKey = String(process.env.SUPABASE_PREVIEW_READ_KEY ?? "").trim() || requireEnv(process.env, "SUPABASE_SERVICE_ROLE_KEY")
  const { createClient } = await import("@supabase/supabase-js")
  const supabase = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })

  console.log("Fetching ArcGIS boundary attributes ...")
  const { rows: polygonRows } = await fetchAllBoundaryAttributes({
    onPage: ({ pagesDone, pagesTotal, rows }) => {
      if (pagesDone % 50 === 0 || pagesDone === pagesTotal) console.log(`  attributes ${pagesDone}/${pagesTotal} pages (${rows} rows)`)
    },
  })
  console.log(`Fetched ${polygonRows.length} boundary attribute rows.`)
  console.log("Fetching OpenList planning applications (read-only) ...")
  const applications = await fetchAllApplications(supabase, { maxPages: options.maxApplicationPages })
  console.log(`Fetched ${applications.length} OpenList applications.`)

  const report = buildCoverageReport({ polygonRows, applications })
  mkdirSync(dirname(resolve(options.out)), { recursive: true })
  writeFileSync(options.out, JSON.stringify(report, null, 2) + "\n")
  const markdown = renderMarkdown(report)
  if (options.markdown) {
    mkdirSync(dirname(resolve(options.markdown)), { recursive: true })
    writeFileSync(options.markdown, markdown + "\n")
  }
  console.log(markdown)
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
