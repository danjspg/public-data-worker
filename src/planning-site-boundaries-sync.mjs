// Resumable, incremental ingestion of the national Planning Application Sites
// polygon layer into openlist planning_site_boundaries.
//
// Default mode is a read-only preview (no Supabase writes, no worker cursor
// writes). Production writes require explicit --apply and the boundary
// migration to be applied. Only aggregate counts are logged; references,
// application ids, addresses and credentials are never printed.

import { resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  PLANNING_BOUNDARY_AUTHORITY_CODES,
  PLANNING_SITE_BOUNDARY_LAYER_URL,
  PLANNING_SITE_BOUNDARY_SOURCE,
  createApplicationReferenceIndex,
} from "./planning-site-boundary.mjs"
import {
  fetchBoundaryAttributesForAuthority,
  fetchBoundaryAuthorityFreshness,
  fetchBoundaryGeometriesByObjectIds,
} from "./planning-site-boundaries-source.mjs"
import {
  BOUNDARY_APPLY_BATCH_SIZE,
  BOUNDARY_GEOMETRY_CHUNK_SIZE,
  BOUNDARY_SYNC_JOB_KEY,
  authorityDueForSync,
  buildBoundaryRecord,
  chunkArray,
  deduplicateBoundaryRecords,
  diffAuthoritySourceState,
  emptyAuthorityCounters,
  freshnessByAuthority,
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

const APPLICATION_PAGE_SIZE = 1000
const STORED_PAGE_SIZE = 1000
const CHECKPOINT_EVERY_BATCHES = 5

export function normaliseBoundaryCliArgs(argv) {
  const expanded = []
  for (const arg of argv) {
    const match = /^--(limit|max-batches|batch-size|authority)=(.+)$/.exec(String(arg))
    if (match) expanded.push(`--${match[1]}`, match[2])
    else expanded.push(arg)
  }
  return expanded
}

function parseArgs(rawArgv) {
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
    else if (arg === "--authority") {
      const values = String(argv[++index] ?? "").split(",").map((value) => value.trim().toUpperCase()).filter(Boolean)
      for (const value of values) {
        if (!PLANNING_BOUNDARY_AUTHORITY_CODES.includes(value)) throw new Error(`Unknown planning authority code: ${value}`)
        options.authorities.push(value)
      }
    } else if (arg === "--help" || arg === "-h") options.help = true
    else throw new Error(`Unknown argument: ${arg}`)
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
    "  --apply                 Apply validated rows and update the worker checkpoint",
    "  --full                  Ignore the ETL freshness shortcut; sweep every selected authority",
    "  --refetch-geometry      Refetch geometry for all source rows (repair/full rebuild)",
    "  --restart               Ignore previous checkpoint progress and start a new pass",
    "  --limit N               Process at most N changed source rows this run (0 = unlimited)",
    "  --max-batches N         Stop after N apply batches, between authorities (0 = unlimited)",
    "  --batch-size N          Rows per apply RPC batch (1..250, default 100)",
    "  --authority CODE[,CODE] Only sync the listed authority codes (forces a full sweep for them)",
  ].join("\n"))
}

function logError(error) {
  const message = error instanceof Error ? error.message : String(error)
  console.error(message.replace(/(?:postgres(?:ql)?:\/\/)[^\s'"`]+/gi, "[redacted-database-url]").slice(0, 500))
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

async function fetchStoredBoundaryRows(supabase, authorityCode) {
  const rows = []
  let cursor = null
  for (let page = 0; page < 500; page += 1) {
    try {
      const data = await withBoundedRetry(async () => {
        let query = supabase
          .from("planning_site_boundaries")
          .select("source_object_id,source_signature,geometry_hash,is_active,match_status,matched_application_id,match_method,application_number")
          .eq("source", PLANNING_SITE_BOUNDARY_SOURCE)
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
        return { rows: [], tableAvailable: false }
      }
      throw error
    }
  }
  return { rows, tableAvailable: true }
}

function ensureApplyError(error, context) {
  const code = String(error?.code ?? "")
  const message = String(error?.message ?? error ?? "")
  if (code === "PGRST202" || code === "42P01" || code === "42883" || /Could not find the function|does not exist/i.test(message)) {
    return new Error(`${context}: boundary schema/RPC is not available. Apply the pending planning_site_boundaries migration before using --apply.`)
  }
  return new Error(`${context}: ${message}`)
}

async function callBoundaryRpc(supabase, name, params, counters) {
  const { data, error } = await withBoundedRetry(async () => {
    const result = await supabase.rpc(name, params)
    if (result.error) throw result.error
    return result
  }, {
    attempts: 4,
    baseDelayMs: 500,
    maxDelayMs: 4000,
  }).catch((error) => {
    // withBoundedRetry rethrows; translate schema availability errors once.
    throw ensureApplyError(error, `RPC ${name}`)
  })
  return data
}

async function applyBoundaryBatches({
  supabase,
  rows,
  quarantines,
  options,
  counters,
  onProgress = null,
}) {
  const rowPayloads = rows.map(toApplyPayloadRow)
  const quarantinePayloads = quarantines.map(toQuarantinePayloadRecord)
  const total = Math.max(rowPayloads.length, quarantinePayloads.length)
  let batchIndex = 0
  for (let offset = 0; offset < total; offset += options.batchSize) {
    const rowChunk = rowPayloads.slice(offset, offset + options.batchSize)
    const quarantineChunk = quarantinePayloads.slice(offset, offset + options.batchSize)
    if (options.apply) {
      const result = await callBoundaryRpc(supabase, "openlist_planning_site_boundaries_apply", {
        p_rows: rowChunk,
        p_quarantine: quarantineChunk,
      }, counters)
      counters.appliedInserted += Number(result?.inserted) || 0
      counters.appliedUpdated += Number(result?.updated) || 0
      counters.appliedUnchanged += Number(result?.unchanged) || 0
      counters.rejectedByDatabase += Number(result?.rejected) || 0
      counters.quarantinedRows += Number(result?.quarantined) || 0
    } else {
      counters.quarantinedRows += quarantineChunk.length
    }
    counters.batches += 1
    batchIndex += 1
    if (onProgress) await onProgress({ batchIndex, totalBatches: Math.ceil(total / options.batchSize) })
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    printHelp()
    return
  }
  const supabaseUrl = String(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").trim()
  const serviceKey = String(process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim()
  const workerUrl = String(process.env.WORKER_DATABASE_URL ?? "").trim()
  if (!supabaseUrl || !serviceKey) throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY")
  if (options.apply && !workerUrl) throw new Error("Missing WORKER_DATABASE_URL for --apply checkpointing")
  if (options.limit > 0 && options.authorities.length === 0 && options.full) {
    console.log("Bounded full sweep requested; only the first authority codes will be touched until the limit is reached.")
  }

  const supabase = await createProductionSupabase({ supabaseUrl, serviceKey })
  const workerClient = workerUrl ? await createWorkerClient(workerUrl) : null
  let workerConnected = false
  if (workerClient) {
    await withBoundedRetry(() => workerClient.connect())
    workerConnected = true
  }

  const counters = emptyAuthorityCounters()
  counters.rematchedRows = 0
  counters.authoritiesCompleted = 0
  let cursor = { version: 1, status: "in_progress", authorities: {} }
  try {
    if (workerClient) {
      const loaded = await loadWorkerCursor(workerClient, BOUNDARY_SYNC_JOB_KEY)
      if (loaded && typeof loaded === "object" && loaded.authorities && typeof loaded.authorities === "object") cursor = loaded
    }
    if (options.restart) cursor = { version: 1, status: "in_progress", authorities: {} }
    const now = new Date()
    const nowIso = now.toISOString()
    cursor.status = "in_progress"
    cursor.startedAt = cursor.startedAt ?? nowIso
    cursor.updatedAt = nowIso
    cursor.authorities = cursor.authorities ?? {}

    const saveCursor = async (extra = {}) => {
      cursor.updatedAt = new Date().toISOString()
      if (options.apply && workerClient) {
        await saveWorkerCursor(workerClient, BOUNDARY_SYNC_JOB_KEY, {
          cursor,
          status: cursor.status,
          startedAt: nowIso,
          completedAt: cursor.status === "completed" ? cursor.updatedAt : null,
        })
      }
      void extra
    }

    console.log(`Planning site boundary sync: mode=${options.apply ? "apply" : "preview"} source=${PLANNING_SITE_BOUNDARY_SOURCE}`)
    const freshnessRows = await fetchBoundaryAuthorityFreshness()
    const { byAuthority } = freshnessByAuthority(freshnessRows)

    const selectedCodes = options.authorities.length
      ? [...new Set(options.authorities)]
      : [...PLANNING_BOUNDARY_AUTHORITY_CODES]
    const explicitAuthority = options.authorities.length > 0
    const limit = options.limit > 0 ? options.limit : Infinity
    let processedChangedThisRun = 0
    let stoppedByLimit = false
    let stoppedByBatchBudget = false
    let authoritiesWithChanges = 0

    for (const code of selectedCodes) {
      if (processedChangedThisRun >= limit) { stoppedByLimit = true; break }
      if (options.maxBatches > 0 && counters.batches >= options.maxBatches) { stoppedByBatchBudget = true; break }
      const freshness = byAuthority.get(code) ?? null
      const state = cursor.authorities[code] ?? null
      const plan = authorityDueForSync({
        cursorAuthority: state,
        freshness,
        forceFull: options.full || explicitAuthority,
        now,
      })
      if (!plan.due) {
        counters.skippedAuthorities += 1
        continue
      }
      if (!freshness || !freshness.sourceName) {
        console.log(`[${code}] no source rows found in national polygon layer; skipping`)
        counters.skippedAuthorities += 1
        continue
      }
      counters.authorities += 1
      const sourceName = state?.sourceName ?? freshness.sourceName
      const attributeSweep = await fetchBoundaryAttributesForAuthority(sourceName, {
        concurrency: 3,
        onPage: ({ pagesDone, pagesTotal }) => {
          if (pagesTotal > 12 && (pagesDone === pagesTotal || pagesDone % 10 === 0)) {
            console.log(`[${code}] source attribute pages ${pagesDone}/${pagesTotal}`)
          }
        },
      })

      const stored = await fetchStoredBoundaryRows(supabase, code)
      if (!stored.tableAvailable) {
        if (options.apply) throw new Error("Boundary tables are not available. Apply the pending planning_site_boundaries migration before using --apply.")
        console.log(`[${code}] preview: planning_site_boundaries table not present; treating stored state as empty`)
      }
      const storedRows = stored.rows
      const applications = await fetchApplicationsForAuthority(supabase, code)
      const applicationIndex = createApplicationReferenceIndex(applications)
      const diff = diffAuthoritySourceState({
        attributeRows: attributeSweep.rows,
        storedRows,
        forceObjectIds: options.refetchGeometry ? attributeSweep.rows.map((row) => Number(row.OBJECTID)) : [],
      })
      counters.sourceRows += diff.sourceRowCount
      counters.unchangedRows += diff.unchangedCount
      counters.newRows += diff.newIds.length
      counters.changedRows += diff.changedAttributeIds.length
      counters.reactivatedRows += diff.reactivatedIds.length
      counters.removedRows += diff.removedActiveIds.length

      const sortedChangedIds = [...diff.changedIds].sort((left, right) => left - right)
      const remaining = limit - processedChangedThisRun
      const targetIds = Number.isFinite(remaining) ? sortedChangedIds.slice(0, Math.max(0, remaining)) : sortedChangedIds
      const partial = targetIds.length < sortedChangedIds.length
      const batchesNeeded = Math.ceil(targetIds.length / options.batchSize)
      const batchBudgetRemaining = options.maxBatches > 0 ? options.maxBatches - counters.batches : Infinity
      const boundedByBatchBudget = options.maxBatches > 0 && batchesNeeded > batchBudgetRemaining
      if (boundedByBatchBudget && batchBudgetRemaining <= 0) {
        stoppedByBatchBudget = true
        break
      }

      if (targetIds.length > 0 || (!partial && diff.removedActiveIds.length > 0)) {
        authoritiesWithChanges += 1
        let features = []
        if (targetIds.length > 0) {
          features = await fetchBoundaryGeometriesByObjectIds(targetIds, {
            chunkSize: BOUNDARY_GEOMETRY_CHUNK_SIZE,
            onChunk: ({ fetched, requested }) => {
              if (requested > 100 && fetched % 250 === 0) console.log(`[${code}] geometry fetched ${fetched}/${requested}`)
            },
          })
        }
        processedChangedThisRun += targetIds.length
        counters.geometryFetched += features.length
        const fetchedById = new Map()
        for (const feature of features) {
          const objectId = Number(feature?.properties?.OBJECTID ?? feature?.id)
          if (Number.isInteger(objectId)) fetchedById.set(objectId, feature)
        }
        const records = []
        for (const objectId of targetIds) {
          const feature = fetchedById.get(objectId)
          if (!feature) continue
          const built = buildBoundaryRecord({
            attributes: { ...feature.properties, OBJECTID: objectId },
            geometry: feature.geometry,
            applicationIndex,
          })
          if (built.row) counters.validRows += 1
          else if (built.quarantine?.reason_code === "invalid_geometry" || (built.issueCodes && built.issueCodes.length > 0)) counters.invalidGeometryRows += 1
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
        await applyBoundaryBatches({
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

        const completeForAuthority = !partial && !boundedByBatchBudget && missingGeometryCount === 0
        if (options.apply && completeForAuthority && !partial) {
          if (diff.removedActiveIds.length > 0) {
            for (const chunk of chunkArray(diff.removedActiveIds, 2500)) {
              await callBoundaryRpc(supabase, "openlist_planning_site_boundaries_set_active", {
                p_source: PLANNING_SITE_BOUNDARY_SOURCE,
                p_object_ids: chunk,
                p_is_active: false,
              }, counters)
            }
          }
          const rematched = await callBoundaryRpc(supabase, "openlist_planning_site_boundaries_rematch", {
            p_authority_code: code,
          }, counters)
          counters.rematchedRows += Number(rematched) || 0
          await callBoundaryRpc(supabase, "openlist_planning_site_boundary_authority_refresh", {
            p_authority_code: code,
            p_source: PLANNING_SITE_BOUNDARY_SOURCE,
            p_source_etl_date: freshness.maxEtl,
            p_source_feature_count: attributeSweep.rows.length,
            p_source_max_received_date: freshness.maxReceived,
            p_full_sweep: plan.fullSweep || options.full || explicitAuthority || !state,
            p_source_changed: true,
          }, counters)
          cursor.authorities[code] = {
            sourceName,
            etlDate: freshness.maxEtl,
            featureCount: attributeSweep.rows.length,
            lastFullSweepAt: (!state || plan.fullSweep || options.full || explicitAuthority) ? new Date().toISOString() : state.lastFullSweepAt ?? null,
            lastIncrementalAt: new Date().toISOString(),
            incomplete: false,
          }
          delete cursor.partial
          counters.authoritiesCompleted += 1
          await saveCursor()
        } else if (options.apply && (!completeForAuthority || partial)) {
          if (state) cursor.authorities[code] = { ...state, incomplete: true }
          else cursor.authorities[code] = { sourceName, incomplete: true, etlDate: null, featureCount: 0, lastFullSweepAt: null, lastIncrementalAt: null }
          await saveCursor()
        }
        console.log(`[${code}] rows=${attributeSweep.rows.length} changed=${sortedChangedIds.length} fetched=${features.length} target=${targetIds.length} complete=${completeForAuthority}${partial ? " partial" : ""}`)
        if (boundedByBatchBudget) { stoppedByBatchBudget = true; break }
      } else if (options.apply && !partial) {
        // No row changes: still refresh unmatched links and authority status.
        if (diff.removedActiveIds.length > 0) {
          for (const chunk of chunkArray(diff.removedActiveIds, 2500)) {
            await callBoundaryRpc(supabase, "openlist_planning_site_boundaries_set_active", {
              p_source: PLANNING_SITE_BOUNDARY_SOURCE, p_object_ids: chunk, p_is_active: false,
            }, counters)
          }
        }
        const rematched = await callBoundaryRpc(supabase, "openlist_planning_site_boundaries_rematch", { p_authority_code: code }, counters)
        counters.rematchedRows += Number(rematched) || 0
        await callBoundaryRpc(supabase, "openlist_planning_site_boundary_authority_refresh", {
          p_authority_code: code,
          p_source: PLANNING_SITE_BOUNDARY_SOURCE,
          p_source_etl_date: freshness.maxEtl,
          p_source_feature_count: attributeSweep.rows.length,
          p_source_max_received_date: freshness.maxReceived,
          p_full_sweep: plan.fullSweep || options.full || explicitAuthority || !state,
          p_source_changed: true,
        }, counters)
        cursor.authorities[code] = {
          sourceName,
          etlDate: freshness.maxEtl,
          featureCount: attributeSweep.rows.length,
          lastFullSweepAt: (!state || plan.fullSweep || options.full || explicitAuthority) ? new Date().toISOString() : state.lastFullSweepAt ?? null,
          lastIncrementalAt: new Date().toISOString(),
          incomplete: false,
        }
        counters.authoritiesCompleted += 1
        await saveCursor()
        console.log(`[${code}] rows=${attributeSweep.rows.length} changed=0 removed=${diff.removedActiveIds.length} refreshed`)
      } else {
        console.log(`[${code}] rows=${attributeSweep.rows.length} changed=0 unchanged=${diff.unchangedCount} removed=${diff.removedActiveIds.length}`)
      }
    }

    cursor.status = stoppedByLimit || stoppedByBatchBudget ? "in_progress" : "completed"
    if (cursor.status === "completed") {
      delete cursor.partial
      cursor.completedAt = new Date().toISOString()
    }
    cursor.lastCounters = summariseCounters(counters)
    if (options.apply) await saveCursor()

    console.log(`Planning site boundary sync finished: status=${cursor.status} authoritiesWithChanges=${authoritiesWithChanges}`)
    console.log(JSON.stringify({ mode: options.apply ? "apply" : "preview", status: cursor.status, counters: summariseCounters(counters) }))
  } finally {
    if (workerClient && workerConnected) await workerClient.end().catch(() => {})
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  main().catch((error) => {
    logError(error)
    process.exit(1)
  })
}
