// Read-only Phase 6 evidence audit: quantifies overlapping planning application
// site boundaries from openlist_planning_site_overlap_candidates_compute.
//
// Spatial overlap alone never creates or confirms a relationship. The report is
// aggregate only (no references, application ids, addresses or coordinates) and
// separates pairs that already have an existing relationship from overlap-only
// candidates. No database writes are performed.

import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { PLANNING_BOUNDARY_AUTHORITY_CODES } from "./planning-site-boundary.mjs"
import { createProductionSupabase } from "./planning-development-links-lib.mjs"

function parseArgs(argv) {
  const options = { out: "planning-site-boundary-overlap-audit.json", authorities: [], minRatio: 0.1, limit: 200 }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--out") options.out = argv[++index]
    else if (arg === "--min-ratio") options.minRatio = Math.min(1, Math.max(0.01, Number(argv[++index]) || 0.1))
    else if (arg === "--limit") options.limit = Math.min(1000, Math.max(1, Number(argv[++index]) || 200))
    else if (arg === "--authority") {
      for (const code of String(argv[++index] ?? "").split(",").map((value) => value.trim().toUpperCase()).filter(Boolean)) {
        if (!PLANNING_BOUNDARY_AUTHORITY_CODES.includes(code)) throw new Error(`Unknown planning authority code: ${code}`)
        options.authorities.push(code)
      }
    } else if (arg === "--help" || arg === "-h") options.help = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  return options
}

function quantile(sorted, p) {
  if (!sorted.length) return null
  return sorted[Math.floor((sorted.length - 1) * p)]
}

export function summariseOverlapCandidates(rows) {
  const ratios = rows.map((row) => Number(row.overlap_ratio_smaller)).filter(Number.isFinite).sort((a, b) => a - b)
  const ious = rows.map((row) => Number(row.iou)).filter(Number.isFinite).sort((a, b) => a - b)
  const gaps = rows.map((row) => Number(row.date_gap_days)).filter(Number.isFinite).sort((a, b) => a - b)
  const byClassification = {}
  const byExistingRelation = {}
  for (const row of rows) {
    const classification = row.evidence_classification || "unknown"
    byClassification[classification] = (byClassification[classification] ?? 0) + 1
    if (row.existing_relation_type) {
      byExistingRelation[row.existing_relation_type] = (byExistingRelation[row.existing_relation_type] ?? 0) + 1
    }
  }
  return {
    pairs: rows.length,
    byClassification,
    byExistingRelation,
    overlapRatioSmaller: {
      median: quantile(ratios, 0.5),
      p90: quantile(ratios, 0.9),
      max: ratios.at(-1) ?? null,
    },
    iou: { median: quantile(ious, 0.5), p90: quantile(ious, 0.9) },
    dateGapDays: { median: quantile(gaps, 0.5), p90: quantile(gaps, 0.9) },
    nearIdenticalPairs: rows.filter((row) => Number(row.iou) >= 0.8).length,
    highOverlapPairs: rows.filter((row) => Number(row.overlap_ratio_smaller) >= 0.5).length,
    existingRelationshipSupported: rows.filter((row) => Boolean(row.existing_relation_type)).length,
    overlapOnlyCandidates: rows.filter((row) => !row.existing_relation_type).length,
  }
}

export async function runOverlapAudit({ supabase, authorities, minRatio, limit, onAuthority = null }) {
  const authoritiesReport = {}
  const totals = {
    authorities: 0, authoritiesAvailable: 0, authoritiesUnavailable: 0, pairs: 0,
    existingRelationshipSupported: 0, overlapOnlyCandidates: 0, nearIdenticalPairs: 0, highOverlapPairs: 0,
    byClassification: {}, byExistingRelation: {},
  }
  for (const code of authorities) {
    totals.authorities += 1
    const { data, error } = await supabase.rpc("openlist_planning_site_overlap_candidates_compute", {
      p_authority_code: code,
      p_limit: limit,
      p_min_ratio: minRatio,
    })
    if (error) {
      const missing = ["PGRST202", "42883", "42P01", "PGRST205"].includes(String(error.code ?? "")) || /does not exist|could not find the function/i.test(String(error.message ?? ""))
      authoritiesReport[code] = { available: false, reason: missing ? "schema_not_applied" : "rpc_error" }
      if (missing) totals.authoritiesUnavailable += 1
      else totals.authoritiesUnavailable += 1
      if (onAuthority) onAuthority({ code, available: false })
      if (missing) break
      continue
    }
    totals.authoritiesAvailable += 1
    const rows = Array.isArray(data) ? data : []
    const summary = summariseOverlapCandidates(rows)
    authoritiesReport[code] = { available: true, ...summary }
    totals.pairs += summary.pairs
    totals.existingRelationshipSupported += summary.existingRelationshipSupported
    totals.overlapOnlyCandidates += summary.overlapOnlyCandidates
    totals.nearIdenticalPairs += summary.nearIdenticalPairs
    totals.highOverlapPairs += summary.highOverlapPairs
    for (const [key, value] of Object.entries(summary.byClassification)) totals.byClassification[key] = (totals.byClassification[key] ?? 0) + value
    for (const [key, value] of Object.entries(summary.byExistingRelation)) totals.byExistingRelation[key] = (totals.byExistingRelation[key] ?? 0) + value
    if (onAuthority) onAuthority({ code, available: true, pairs: summary.pairs })
  }
  return { generatedAt: new Date().toISOString(), minRatio, limitPerAuthority: limit, note: "Spatial overlap is candidate evidence only and never confirms a planning relationship.", totals, authorities: authoritiesReport }
}

function requireEnv(name) {
  const value = String(process.env[name] ?? "").trim()
  if (!value) throw new Error(`Missing required environment variable: ${name}`)
  return value
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log("Usage: node src/planning-site-boundaries-overlap-audit.mjs [--authority CODE[,CODE]] [--min-ratio 0.1] [--limit 200] [--out report.json]")
    return
  }
  const supabaseUrl = requireEnv("NEXT_PUBLIC_SUPABASE_URL")
  const serviceKey = String(process.env.SUPABASE_PREVIEW_READ_KEY ?? "").trim() || requireEnv("SUPABASE_SERVICE_ROLE_KEY")
  const supabase = await createProductionSupabase({ supabaseUrl, serviceKey })
  const authorities = options.authorities.length ? [...new Set(options.authorities)] : [...PLANNING_BOUNDARY_AUTHORITY_CODES]
  const report = await runOverlapAudit({
    supabase,
    authorities,
    minRatio: options.minRatio,
    limit: options.limit,
    onAuthority: ({ code, available, pairs }) => {
      if (available) console.log(`[${code}] overlap pairs evaluated: ${pairs}`)
    },
  })
  mkdirSync(dirname(resolve(options.out)), { recursive: true })
  writeFileSync(options.out, JSON.stringify(report, null, 2) + "\n")
  console.log(`Overlap audit complete: availableAuthorities=${report.totals.authoritiesAvailable}/${report.totals.authorities} pairs=${report.totals.pairs} existingRelationshipSupported=${report.totals.existingRelationshipSupported} overlapOnlyCandidates=${report.totals.overlapOnlyCandidates}`)
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(1)
  })
}
