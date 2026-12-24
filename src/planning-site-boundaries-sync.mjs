// Resumable, incremental ingestion of official planning application site
// polygon layers into openlist planning_site_boundaries.
//
// Sources: NPAD "Planning Application Sites" (all 31 authorities) and Cork City
// Council PlanningPolygonAPAS (CORKCITY). Default mode is a read-only preview
// (no Supabase writes, no checkpoint writes). Production writes require
// explicit --apply, a main-branch manual dispatch and the pending boundary
// migration. Only aggregate counts are logged; references, application ids,
// addresses and credentials are never printed.

import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  CORKCITY_APAS_BOUNDARY_SOURCE,
  PLANNING_BOUNDARY_AUTHORITY_CODES,
  PLANNING_SITE_BOUNDARY_SOURCE,
  createApplicationReferenceIndex,
} from "./planning-site-boundary.mjs"
import {
  fetchBoundaryAuthorityFreshness,
  fetchBoundaryAuthoritySnapshot,
  fetchBoundaryGeometriesByObjectIds,
} from "./planning-site-boundaries-source.mjs"
import {
  BOUNDARY_APPLY_BATCH_SIZE,
  BOUNDARY_GEOMETRY_CHUNK_SIZE,
  BOUNDARY_GEOMETRY_CONCURRENCY,
  DEFAULT_GEOMETRY_VERIFICATION_MODULO,
  authorityDueForSync,
  boundaryFreshnessKey,
  boundarySyncJobKey,
  buildBoundaryRecord,
  chunkArray,
  deduplicateBoundaryRecords,
  diffAuthoritySourceState,
  emptyAuthorityCounters,
  freshnessByAuthority,
  resolveBoundarySource,
  selectGeometryVerificationIds,
  summariseCounters,
  toApplyPayloadRow,
  toQuarantinePayloadRecord,
} from "./planning-site-boundaries-lib.mjs"
import {
  createProductionSupabase,
  createWorkerClient,
  loadWorkerCursor,
  saveWorkerCursor,
  withBoundedRetry,
} from "./planning-development-links-lib.mjs"
import { assertWorkerStorageAdmission } from "./worker-storage-admission.mjs"

const APPLICATION_PAGE_SIZE = 1000
const STORED_PAGE_SIZE = 1000
const CHECKPOINT_EVERY_BATCHES = 5
const FINALIZATION_BATCH_RESERVE = 3

export function normaliseBoundaryCliArgs(argv) {
  const expanded = []
  for (const arg of argv) {
    const match = /^--(limit|max-batches|batch-size|authority|source|geometry-chunk-size|geometry-concurrency)=(.+)$/.exec(String(arg))
    if (match) expanded.push(`--${match[1]}`, match[2])
    else expanded.push(arg)
  }
  return expanded
}

export function parseBoundarySyncArgs(rawArgv) {
  const argv = normaliseBoundaryCliArgs(rawArgv)
  const options = {
    apply: false,
    full: false,
    refetchGeometry: false,
    restart: false,
    limit: 0,
    maxBatches: 0,
    batchSize: BOUNDARY_APPLY_BATCH_SIZE,
    authorities: [],
    source: PLANNING_SITE_BOUNDARY_SOURCE,
    geometryChunkSize: BOUNDARY_GEOMETRY_CHUNK_SIZE,
    geometryConcurrency: BOUNDARY_GEOMETRY_CONCURRENCY,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--apply") options.apply = true
    else if (arg === "--dry-run" || arg === "--preview") options.apply = false
    else if (arg === "--full") options.full = true
    else if (arg === "--refetch-geometry") options.refetchGeometry = true
    else if (arg === "--restart") options.restart = true
    else if (arg === "--limit") options.limit = Math.max(0, Math.floor(Number(argv[++index]) || 0))
    else if (arg === "--max-batches") options.maxBatches = Math.max(0, Math.floor(Number(argv[++index]) || 0))
    else if (arg === "--batch-size") options.batchSize = Math.min(250, Math.max(1, Math.floor(Number(argv[++index]) || BOUNDARY_APPLY_BATCH_SIZE)))
    else if (arg === "--geometry-chunk-size") options.geometryChunkSize = Math.min(500, Math.max(1, Math.floor(Number(argv[++index]) || BOUNDARY_GEOMETRY_CHUNK_SIZE)))
    else if (arg === "--geometry-concurrency") options.geometryConcurrency = Math.min(8, Math.max(1, Math.floor(Number(argv[++index]) || BOUNDARY_GEOMETRY_CONCURRENCY)))
    else if (arg === "--source") options.source = resolveBoundarySource(argv[++index])
    else if (arg === "--authority") {
      const values = String(argv[++index] ?? "").split(",").map((value) => value.trim().toUpperCase()).filter(Boolean)
      for (const value of values) options.authorities.push(value)
    } else if (arg === "--help" || arg === "-h") options.help = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (options.source === CORKCITY_APAS_BOUNDARY_SOURCE) {
    if (options.authorities.some((code) => code !== "CORKCITY")) {
      throw new Error("The corkcity source only covers the CORKCITY authority; omit other --authority values.")
    }
    options.authorities = ["CORKCITY"]
  } else {
    for (const value of options.authorities) {
      if (!PLANNING_BOUNDARY_AUTHORITY_CODES.includes(value)) throw new Error(`Unknown planning authority code: ${value}`)
    }
  }
  return options
}

function printHelp() {
  console.log([
    "Usage: node src/planning-site-boundaries-sync.mjs [options]",
    "",
    "Read-only preview is the default. --apply writes to production Supabase and requires the",
    "pending planning_site_boundaries migration to be applied first.",
    "",
    "  --source npad|corkcity   Source layer (default npad national layer; corkcity = CORKCITY APAS)",
    "  --apply                  Apply validated rows and update the worker checkpoint",
    "  --full                   Ignore the freshness shortcut; full attribute sweep for selected authorities",
    "  --refetch-geometry       Refetch geometry for all source rows (repair/full rebuild)",
    "  --restart                Ignore previous checkpoint progress and start a new pass",
    "  --limit N                Process at most N changed source rows this run (0 = unlimited)",
    "  --max-batches N          Hard limit on write/apply batches across the whole run (0 = unlimited)",
    "  --batch-size N           Rows per apply RPC batch (1..250, default 100)",
    "  --geometry-chunk-size N  OBJECTIDs per geometry request (1..500, default 200)",
    "  --geometry-concurrency N Concurrent geometry requests (1..8, default 4)",
    "  --authority CODE[,CODE]  Only sync the listed authority codes (forces a full sweep for them)",
  ].join("\n"))
}

function sanitiseLogText(value) {
  return String(value).replace(/(?:postgres(?:ql)?:\/\/)[^\s'"`]+/gi, "[redacted-database-url]").replace(/Bearer\s+\S+/gi, "Bearer [redacted]").slice(0, 500)
}

function ensureApplyError(error, context) {
  const code = String(error?.code ?? "")
  const message = String(error?.message ?? error ?? "")
  if (code === "PGRST202" || code === "42P01" || code === "42883" || /Could not find the function|does not exist/i.test(message)) {
    return new Error(`${context}: boundary schema/RPC is not available. Apply the pending planning_site_boundaries migration before using --apply.`)
  }
  return new Error(`${context}: ${message}`)
}

async function callBoundaryRpc(supabase, name, params) {
  const { data, error } = await withBoundedRetry(async () => {
    const result = await supabase.rpc(name, params)
    if (result.error) throw result.error
    return result
  }, { attempts: 4, baseDelayMs: 500, maxDelayMs: 4000 }).catch((error) => {
    throw ensureApplyError(error, `RPC ${name}`)
  })
  return data
}

function remainingBatchBudget(options, counters) {
  if (!(options.maxBatches > 0)) return Infinity
  return Math.max(0, options.maxBatches - counters.batches)
}

async function fetchApplicationsForAuthority(supabase, authorityCode) {
  const rows = []
  let cursor = null
  for (let page = 0; page < 500; page += 1) {
    const data = await withBoundedRetry(async () => {
      let query = supabase
        .from("planning_applications")
        .select("id,local_authority_code,reference,registration_date")
        .eq("local_authority_code", authorityCode)
        .order("id", { ascending: true })
        .limit(APPLICATION_PAGE_SIZE)
      if (cursor) query = query.gt("id", cursor)
      const result = await query
      if (result.error) throw result.error
      return result.data ?? []
    })
    rows.push(...data)
    if (data.length < APPLICATION_PAGE_SIZE) break
    cursor = data[data.length - 1].id
  }
  return rows
}

async function fetchStoredBoundaryRows(supabase, source, authorityCode, { allowMissingTable = false } = {}) {
  const rows = []
  let cursor = null
  for (let page = 0; page < 500; page += 1) {
    try {
      const data = await withBoundedRetry(async () => {
        let query = supabase
          .from("planning_site_boundaries")
          .select("source_object_id,source_signature,geometry_hash,is_active,match_status,matched_application_id,match_method,application_number,source")
          .eq("source", source)
          .eq("authority_code", authorityCode)
          .order("source_object_id", { ascending: true })
          .limit(STORED_PAGE_SIZE)
        if (cursor !== null) query = query.gt("source_object_id", cursor)
        const result = await query
        if (result.error) throw result.error
        return result.data ?? []
      })
      rows.push(...data)
      if (data.length < STORED_PAGE_SIZE) break
      cursor = data[data.length - 1].source_object_id
    } catch (error) {
      const code = String(error?.code ?? "")
      if (code === "42P01" || code === "PGRST205" || /Could not find the table.*planning_site_boundaries/i.test(String(error?.message ?? ""))) {
        if (allowMissingTable) return { rows: [], tableAvailable: false }
        throw new Error("Boundary tables are not available. Apply the pending planning_site_boundaries migration before using --apply.")
      }
      throw error
    }
  }
  return { rows, tableAvailable: true }
}

async function applyBoundaryBatches({ supabase, rows, quarantines, options, counters, onProgress = null }) {
  const rowPayloads = rows.map(toApplyPayloadRow)
  const quarantinePayloads = quarantines.map(toQuarantinePayloadRecord)
  const total = Math.max(rowPayloads.length, quarantinePayloads.length)
  let batchIndex = 0
  const rejectedBefore = counters.rejectedByDatabase
  for (let offset = 0; offset < total; offset += options.batchSize) {
    if (remainingBatchBudget(options, counters) <= 0) {
      return { budgetExhausted: true, batchesApplied: batchIndex, rejectedCount: counters.rejectedByDatabase - rejectedBefore }
    }
    const rowChunk = rowPayloads.slice(offset, offset + options.batchSize)
    const quarantineChunk = quarantinePayloads.slice(offset, offset + options.batchSize)
    if (options.apply) {
      const result = await callBoundaryRpc(supabase, "openlist_planning_site_boundaries_apply", { p_rows: rowChunk, p_quarantine: quarantineChunk })
      counters.appliedInserted += Number(result?.inserted) || 0
      counters.appliedUpdated += Number(result?.updated) || 0
      counters.appliedUnchanged += Number(result?.unchanged) || 0
      counters.rejectedByDatabase += Number(result?.rejected) || 0
      counters.quarantinedRows += Number(result?.quarantined) || 0
      counters.deactivatedByQuarantineRows += Number(result?.deactivated) || 0
    } else {
      counters.quarantinedRows += quarantineChunk.length
    }
    counters.batches += 1
    batchIndex += 1
    if (onProgress) await onProgress({ batchIndex, totalBatches: Math.ceil(total / options.batchSize) })
  }
  return { budgetExhausted: false, batchesApplied: batchIndex, rejectedCount: counters.rejectedByDatabase - rejectedBefore }
}

function boundarySupabaseCredential(env, options) {
  const service = String(env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim()
  if (options.apply) {
    if (!service) throw new Error("Missing SUPABASE_SERVICE_ROLE_KEY for --apply")
    return { key: service, readOnlyKey: false }
  }
  // Preview is strictly least-privilege: never fall back to the service-role key.
  // Configure the dedicated read-only key (publishable/anon or scoped read key)
  // as SUPABASE_PREVIEW_READ_KEY in the worker repository.
  const readKey = String(env.SUPABASE_PREVIEW_READ_KEY ?? "").trim()
  if (!readKey) throw new Error("Missing SUPABASE_PREVIEW_READ_KEY for read-only preview")
  return { key: readKey, readOnlyKey: true }
}

/**
 * Runs one resumable sync pass. Exported with injectable dependencies so the
 * failure scenarios (incomplete snapshots, database rejections, hard batch
 * budget, missing geometry) can be regression-tested end to end offline.
 */
export async function runBoundarySync({
  options,
  env = process.env,
  supabase = null,
  workerClient = null,
  fetchImpl = fetch,
  sleepImpl = undefined,
  now = new Date(),
  log = console.log,
  logWarn = console.warn,
} = {}) {
  const source = options.source ?? PLANNING_SITE_BOUNDARY_SOURCE
  const supabaseUrl = String(env.NEXT_PUBLIC_SUPABASE_URL ?? "").trim()
  const workerUrl = String(env.WORKER_DATABASE_URL ?? "").trim()
  if (options.apply && !workerUrl && !workerClient) throw new Error("Missing WORKER_DATABASE_URL for --apply checkpointing")
  if (!supabase) {
    if (!supabaseUrl) throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL")
    const credential = boundarySupabaseCredential(env, options)
    supabase = await createProductionSupabase({ supabaseUrl, serviceKey: credential.key })
    options = { ...options, readOnlyKey: credential.readOnlyKey }
  }
  let ownedWorkerClient = null
  if (!workerClient && workerUrl) {
    workerClient = await createWorkerClient(workerUrl)
    await withBoundedRetry(() => workerClient.connect())
    ownedWorkerClient = workerClient
  }
  const jobKey = boundarySyncJobKey(source)
  const counters = emptyAuthorityCounters()
  let cursor = { version: 2, source, status: "in_progress", authorities: {} }
  const nowIso = now.toISOString()
  let incompleteRun = false

  try {
    if (workerClient) {
      // Bound boundary checkpoint writes by worker storage admission so sync
      // can never contribute to exhausting protected Neon infrastructure.
      await assertWorkerStorageAdmission(workerClient, {
        operation: `planning_site_boundaries_checkpoint:${source}`,
        estimatedBytes: 64 * 1024,
      })
      const loaded = await loadWorkerCursor(workerClient, jobKey).catch(() => null)
      if (loaded && typeof loaded === "object" && loaded.authorities && typeof loaded.authorities === "object") cursor = loaded
    }
    if (options.restart) cursor = { version: 2, source, status: "in_progress", authorities: {} }
    cursor.source = source
    cursor.status = "in_progress"
    cursor.startedAt = cursor.startedAt ?? nowIso
    cursor.updatedAt = nowIso
    cursor.authorities = cursor.authorities ?? {}

    const saveCursor = async () => {
      cursor.updatedAt = new Date().toISOString()
      if (options.apply && workerClient) {
        await saveWorkerCursor(workerClient, jobKey, {
          cursor,
          status: cursor.status,
          startedAt: cursor.startedAt,
          completedAt: cursor.status === "completed" ? cursor.updatedAt : null,
        })
      }
    }
    const markIncomplete = async (code, state, freshness, reason, issues = []) => {
      const existing = state ?? { sourceName: freshness?.sourceName ?? null }
      cursor.authorities[code] = {
        ...existing,
        sourceName: existing.sourceName ?? freshness?.sourceName ?? null,
        incomplete: true,
        incompleteReason: reason,
        incompleteIssues: issues.slice(0, 5).map((issue) => `${issue.code}: ${issue.detail}`.slice(0, 300)),
        incompleteAt: new Date().toISOString(),
      }
      incompleteRun = true
      await saveCursor()
    }

    log(`Planning site boundary sync: source=${source} mode=${options.apply ? "apply" : "preview"}${options.readOnlyKey ? " credential=read-only" : ""}`)
    const freshnessRows = await fetchBoundaryAuthorityFreshness({ source, fetchImpl, sleepImpl })
    const { byAuthority } = freshnessByAuthority(freshnessRows)
    const selectedCodes = source === CORKCITY_APAS_BOUNDARY_SOURCE
      ? ["CORKCITY"]
      : (options.authorities.length ? [...new Set(options.authorities)] : [...PLANNING_BOUNDARY_AUTHORITY_CODES])
    const explicitAuthority = options.authorities.length > 0
    const limit = options.limit > 0 ? options.limit : Infinity
    let processedChangedThisRun = 0
    let stoppedByLimit = false
    let stoppedByBatchBudget = false

    for (const code of selectedCodes) {
      if (processedChangedThisRun >= limit) { stoppedByLimit = true; break }
      if (remainingBatchBudget(options, counters) <= 0) { stoppedByBatchBudget = true; break }
      const freshness = byAuthority.get(code) ?? null
      const state = cursor.authorities[code] ?? null
      const plan = authorityDueForSync({ cursorAuthority: state, freshness, forceFull: options.full || explicitAuthority, now })
      if (!plan.due) {
        counters.skippedAuthorities += 1
        continue
      }
      if (!freshness) {
        // A missing freshness row for a selected authority is not "no work":
        // it must surface as incomplete so the job cannot report success and
        // the authority can be retried on the next run.
        counters.incompleteAuthorities += 1
        logWarn(`[${code}] no freshness rows found for source ${source}; marking incomplete`)
        await markIncomplete(code, state, null, "missing_freshness", [{ code: "missing_freshness", detail: `Freshness response contained no row for ${code} (${source})` }])
        continue
      }
      counters.authorities += 1

      // 1. Complete attribute snapshot. Any completeness/consistency issue
      // stops this authority without deactivation or checkpoint advancement.
      let snapshot
      try {
        snapshot = await fetchBoundaryAuthoritySnapshot({
          source,
          authorityCode: code,
          sourceName: freshness.sourceName,
          concurrency: 3,
          fetchImpl,
          sleepImpl,
          onPage: ({ pagesDone, pagesTotal }) => {
            if (pagesTotal > 12 && (pagesDone === pagesTotal || pagesDone % 10 === 0)) log(`[${code}] source attribute pages ${pagesDone}/${pagesTotal}`)
          },
        })
      } catch (error) {
        counters.incompleteAuthorities += 1
        counters.incompleteSnapshots += 1
        logWarn(`[${code}] snapshot failed (${sanitiseLogText(error?.message ?? error).slice(0, 160)}); no changes applied and no rows deactivated`)
        await markIncomplete(code, state, freshness, "snapshot_error", [{ code: "snapshot_error", detail: sanitiseLogText(error?.message ?? error) }])
        continue
      }
      if (!snapshot.complete) {
        counters.incompleteAuthorities += 1
        counters.incompleteSnapshots += 1
        logWarn(`[${code}] incomplete source snapshot (${snapshot.issues.map((issue) => issue.code).join(",") || "unknown"}); no changes applied and no rows deactivated`)
        await markIncomplete(code, state, freshness, "snapshot_incomplete", snapshot.issues)
        continue
      }

      // 2. Read-only application index and stored state.
      const applications = await fetchApplicationsForAuthority(supabase, code)
      const applicationIndex = createApplicationReferenceIndex(applications)
      let storedRows = []
      if (options.readOnlyKey) {
        log(`[${code}] preview with read-only credential: stored boundary state is not readable; reporting all source rows as new`)
      } else {
        const stored = await fetchStoredBoundaryRows(supabase, source, code, { allowMissingTable: !options.apply })
        if (!stored.tableAvailable) log(`[${code}] preview: planning_site_boundaries table not present; treating stored state as empty`)
        storedRows = stored.rows
      }

      // 3. Diff against stored signatures; on full sweeps also verify a
      // deterministic rotating geometry slice to catch geometry-only edits.
      const fullSweep = plan.fullSweep || !state
      const verificationGeneration = Number.isInteger(state?.geometryVerificationGeneration) ? state.geometryVerificationGeneration : 0
      const verificationIds = fullSweep && !options.refetchGeometry
        ? selectGeometryVerificationIds({ attributeRows: snapshot.rows, source, authorityCode: code, generation: verificationGeneration, sampleModulo: DEFAULT_GEOMETRY_VERIFICATION_MODULO })
        : []
      const forceObjectIds = options.refetchGeometry ? snapshot.rows.map((row) => Number(row.OBJECTID)) : verificationIds
      const diff = diffAuthoritySourceState({ attributeRows: snapshot.rows, storedRows, forceObjectIds, source, snapshotComplete: true })
      const verificationSet = new Set(verificationIds.map(Number))

      counters.sourceRows += diff.sourceRowCount
      counters.unchangedRows += diff.unchangedCount
      counters.newRows += diff.newIds.length
      counters.changedRows += diff.changedAttributeIds.length
      counters.reactivatedRows += diff.reactivatedIds.length
      counters.removedRows += options.apply ? diff.removedActiveIds.length : 0

      const sortedChangedIds = [...diff.changedIds].sort((left, right) => left - right)
      const remainingLimit = limit - processedChangedThisRun
      let targetIds = Number.isFinite(remainingLimit) ? sortedChangedIds.slice(0, Math.max(0, remainingLimit)) : sortedChangedIds
      const partialByLimit = targetIds.length < sortedChangedIds.length

      // 4. Hard batch budget. Reserve space for finalization writes in apply
      // mode; never start more apply batches than the remaining budget allows.
      const budgetBefore = remainingBatchBudget(options, counters)
      const reserve = options.apply ? FINALIZATION_BATCH_RESERVE : 0
      const processingBatchBudget = Math.max(0, budgetBefore - reserve)
      const maxRowsByBudget = Number.isFinite(processingBatchBudget) ? processingBatchBudget * options.batchSize : Infinity
      const truncatedByBudget = targetIds.length > maxRowsByBudget
      if (truncatedByBudget) targetIds = targetIds.slice(0, Math.max(0, maxRowsByBudget))
      const partial = partialByLimit || truncatedByBudget
      if (partialByLimit) stoppedByLimit = true
      if (truncatedByBudget) stoppedByBatchBudget = true
      if (targetIds.length === 0 && partial) {
        incompleteRun = true
        await markIncomplete(code, state, freshness, truncatedByBudget ? "batch_budget" : "limit", [])
        if (stoppedByBatchBudget) break
        continue
      }

      let features = []
      if (targetIds.length > 0) {
        features = await fetchBoundaryGeometriesByObjectIds(targetIds, {
          source,
          chunkSize: options.geometryChunkSize,
          concurrency: options.geometryConcurrency,
          fetchImpl,
          sleepImpl,
          onChunk: ({ fetched, requested, requestsDone, requestsTotal }) => {
            if (requested > 250 && fetched > 0 && fetched % 1000 === 0) log(`[${code}] geometry fetched ${fetched}/${requested}`)
            if (requestsTotal > 25 && requestsDone === requestsTotal) log(`[${code}] geometry requests ${requestsDone}/${requestsTotal}`)
          },
        })
        processedChangedThisRun += targetIds.length
        counters.geometryFetched += features.length
        counters.geometryRequests += features.stats?.requestCount ?? 0
      }

      const fetchedById = new Map()
      for (const feature of features) {
        const objectId = Number(feature?.properties?.OBJECTID ?? feature?.id)
        if (Number.isInteger(objectId)) fetchedById.set(objectId, feature)
      }
      const records = []
      for (const objectId of targetIds) {
        const feature = fetchedById.get(objectId)
        if (!feature) continue
        if (verificationSet.has(objectId)) counters.geometryVerificationFetched += 1
        const built = buildBoundaryRecord({
          attributes: { ...feature.properties, OBJECTID: objectId },
          geometry: feature.geometry,
          applicationIndex,
          source,
          fixedAuthorityCode: code,
        })
        if (built.row) counters.validRows += 1
        else if (built.quarantine && built.quarantine.reason_code !== "missing_geometry") counters.invalidGeometryRows += 1
        if (built.match?.status === "matched") counters.matchedRows += 1
        else if (built.match?.status === "ambiguous") counters.ambiguousRows += 1
        else if (built.row) counters.unmatchedRows += 1
        records.push(built)
      }
      const deduped = deduplicateBoundaryRecords(records)
      counters.duplicateGeometryRows += deduped.duplicates.length
      const rows = deduped.records.flatMap((record) => (record.row ? [record.row] : []))
      const quarantines = [...deduped.records, ...deduped.duplicates].flatMap((record) => (record.quarantine ? [record.quarantine] : []))
      const missingGeometryCount = targetIds.length - fetchedById.size

      const applyOutcome = await applyBoundaryBatches({
        supabase,
        rows,
        quarantines,
        options,
        counters,
        onProgress: async ({ batchIndex }) => {
          if (options.apply && batchIndex % CHECKPOINT_EVERY_BATCHES === 0) {
            cursor.partial = { authorityCode: code, batchesDone: counters.batches, updatedAt: new Date().toISOString() }
            await saveCursor()
          }
        },
      })
      if (applyOutcome.budgetExhausted) {
        stoppedByBatchBudget = true
        incompleteRun = true
      }

      // 5. A checkpoint may only advance when the whole authority is safely
      // complete: full snapshot, all changed geometry present, no database
      // rejections and finalization writes all succeeded within budget.
      let incompleteReason = null
      let incompleteIssues = []
      if (partialByLimit) incompleteReason = "limit"
      else if (truncatedByBudget || applyOutcome.budgetExhausted) incompleteReason = "batch_budget"
      else if (missingGeometryCount > 0) {
        incompleteReason = "missing_geometry"
        incompleteIssues = [{ code: "missing_geometry", detail: `${missingGeometryCount} requested source rows were not returned` }]
      } else if (applyOutcome.rejectedCount > 0) {
        incompleteReason = "database_rejected"
        incompleteIssues = [{ code: "database_rejected", detail: `${applyOutcome.rejectedCount} rows rejected by database validation; see quarantine` }]
      }

      let finalizationIncomplete = false
      if (options.apply && !incompleteReason) {
        const consumeFinalizationBatch = async () => {
          if (remainingBatchBudget(options, counters) <= 0) return false
          counters.batches += 1
          return true
        }
        if (diff.removedActiveIds.length > 0) {
          for (const chunk of chunkArray(diff.removedActiveIds, 2500)) {
            if (!(await consumeFinalizationBatch())) { finalizationIncomplete = true; break }
            await callBoundaryRpc(supabase, "openlist_planning_site_boundaries_set_active", {
              p_source: source, p_object_ids: chunk, p_is_active: false,
            })
          }
          if (finalizationIncomplete) incompleteReason = "batch_budget"
        }
        if (!incompleteReason) {
          if (!(await consumeFinalizationBatch())) {
            finalizationIncomplete = true
            incompleteReason = "batch_budget"
          } else {
            // Rematch is a best-effort reconciliation for previously unmatched
            // rows. Large authorities (for example Cork City APAS or Cork
            // County) can exceed the RPC statement timeout even though every
            // row was already matched and verified during apply; do not mark
            // the completed authority incomplete solely because this optional
            // reconciliation timed out.
            try {
              const rematched = await callBoundaryRpc(supabase, "openlist_planning_site_boundaries_rematch", { p_authority_code: code })
              counters.rematchedRows += Number(rematched) || 0
            } catch (error) {
              logWarn(`[${code}] rematch skipped (${sanitiseLogText(error?.message ?? error).slice(0, 160)})`)
            }
          }
        }
        if (!incompleteReason) {
          if (!(await consumeFinalizationBatch())) {
            finalizationIncomplete = true
            incompleteReason = "batch_budget"
          } else {
            await callBoundaryRpc(supabase, "openlist_planning_site_boundary_authority_refresh", {
              p_authority_code: code,
              p_source: source,
              p_source_etl_date: freshness.maxEtl ?? null,
              p_source_feature_count: snapshot.expectedCount,
              p_source_max_received_date: freshness.maxReceived ?? null,
              p_full_sweep: fullSweep,
              p_source_changed: true,
            })
          }
        }
      }

      if (options.apply && incompleteReason) {
        counters.incompleteAuthorities += 1
        logWarn(`[${code}] incomplete: ${incompleteReason}; checkpoint not advanced${finalizationIncomplete ? " (finalization budget exhausted)" : ""}`)
        await markIncomplete(code, state, freshness, incompleteReason, incompleteIssues)
      } else if (options.apply) {
        cursor.authorities[code] = {
          sourceName: freshness.sourceName,
          source,
          etlDate: freshness.maxEtl ?? null,
          freshnessKey: boundaryFreshnessKey(freshness),
          featureCount: snapshot.expectedCount,
          lastFullSweepAt: fullSweep ? new Date().toISOString() : state?.lastFullSweepAt ?? null,
          lastIncrementalAt: new Date().toISOString(),
          geometryVerificationGeneration: fullSweep ? (verificationGeneration + 1) % DEFAULT_GEOMETRY_VERIFICATION_MODULO : verificationGeneration,
          lastGeometryVerificationAt: fullSweep ? new Date().toISOString() : state?.lastGeometryVerificationAt ?? null,
          incomplete: false,
        }
        delete cursor.partial
        counters.authoritiesCompleted += 1
        await saveCursor()
      } else if (incompleteReason) {
        counters.incompleteAuthorities += 1
        incompleteRun = true
      }

      log(`[${code}] rows=${snapshot.expectedCount} changed=${sortedChangedIds.length} fetched=${features.length} target=${targetIds.length} geometryRequests=${features.stats?.requestCount ?? 0} verifySample=${verificationIds.length} complete=${!incompleteReason}${partial ? " partial" : ""}${incompleteReason ? ` reason=${incompleteReason}` : ""}`)
      if (stoppedByBatchBudget || (partialByLimit && processedChangedThisRun >= limit)) break
    }

    if (stoppedByLimit || stoppedByBatchBudget) incompleteRun = true
    cursor.status = incompleteRun ? "in_progress" : "completed"
    if (cursor.status === "completed") {
      delete cursor.partial
      cursor.completedAt = new Date().toISOString()
    } else {
      cursor.partial = { ...(cursor.partial ?? {}), stoppedReason: stoppedByBatchBudget ? "batch_budget" : stoppedByLimit ? "limit" : "incomplete_authority", updatedAt: new Date().toISOString() }
    }
    cursor.lastCounters = summariseCounters(counters)
    await saveCursor()
    log(`Planning site boundary sync finished: status=${cursor.status}`)
    log(JSON.stringify({ mode: options.apply ? "apply" : "preview", source, status: cursor.status, counters: summariseCounters(counters) }))
    return { status: cursor.status, counters: summariseCounters(counters), cursor }
  } finally {
    if (ownedWorkerClient) await ownedWorkerClient.end().catch(() => {})
  }
}

export async function main(argv = process.argv.slice(2)) {
  const options = parseBoundarySyncArgs(argv)
  if (options.help) {
    printHelp()
    return 0
  }
  if (options.limit > 0 && options.authorities.length === 0 && options.full) {
    console.log("Bounded full sweep requested; only the first authority codes will be touched until the limit is reached.")
  }
  await runBoundarySync({ options })
  return 0
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  main().catch((error) => {
    console.error(sanitiseLogText(error instanceof Error ? error.message : String(error)))
    process.exit(1)
  })
}
