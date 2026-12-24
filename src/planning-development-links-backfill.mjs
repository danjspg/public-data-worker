// Bounded, resumable national explicit-reference backfill staged from the
// public-data-worker repository on free standard GitHub-hosted runners.
//
// State is stored in the existing worker database worker_jobs table. Only
// aggregate counts are logged; proposal text, addresses, references, IDs and
// credentials are never written to public logs or artifacts.

import { pathToFileURL } from "node:url"
import { resolve } from "node:path"
import {
  extractPlanningReferences,
  proposalSimilarity,
  REFERENCE_MANAGED_BY,
  resolveExplicitReferences,
} from "./planning-reference-engine.mjs"
import {
  BACKFILL_JOB_KEY,
  boundedBatchSize,
  boundedLimit,
  createCliLog,
  createProductionSupabase,
  createWorkerClient,
  fetchApplicationPage,
  fetchCandidateApplications,
  loadWorkerCursor,
  parseCliArgs,
  requireConfiguration,
  sanitizeError,
  saveWorkerCursor,
  withBoundedRetry,
} from "./planning-development-links-lib.mjs"

export { BACKFILL_JOB_KEY }

function emptyOutcomeCounts() {
  return {
    scanned: 0,
    withMentions: 0,
    mentions: 0,
    accepted: 0,
    withheld: 0,
    ambiguous: 0,
    rejected: 0,
    unresolved: 0,
    inserted: 0,
    batches: 0,
  }
}

function addOutcome(target, key) {
  if (key in target) target[key] += 1
}

function priorTotals(cursor) {
  const totals = emptyOutcomeCounts()
  const source = cursor?.totals && typeof cursor.totals === "object" ? cursor.totals : {}
  for (const key of Object.keys(totals)) {
    const value = Number(source[key] ?? 0)
    if (Number.isFinite(value) && value >= 0) totals[key] = Math.floor(value)
  }
  return totals
}

async function insertCandidatePayloads(supabase, payloads) {
  let inserted = 0
  for (let index = 0; index < payloads.length; index += 100) {
    const batch = payloads.slice(index, index + 100)
    if (!batch.length) continue
    const data = await withBoundedRetry(async () => {
      const { data: rows, error } = await supabase
        .from("planning_development_links")
        .upsert(batch, {
          onConflict: "predecessor_id,successor_id",
          ignoreDuplicates: true,
        })
        .select("predecessor_id")
      if (error) throw error
      return rows ?? []
    })
    inserted += data.length
  }
  return inserted
}

export async function runBackfill({
  supabase,
  workerClient,
  apply = false,
  limit = 0,
  batchSize = 500,
  restart = false,
  afterId = null,
  log = () => {},
  now = () => new Date(),
}) {
  const startedAt = now().toISOString()
  const stats = {
    event: "planning_development_links_backfill",
    mode: apply ? "apply" : "dry-run",
    skippedCompleted: false,
    completed: false,
    resumed: false,
    ...emptyOutcomeCounts(),
    byAuthority: {},
    byRelationship: {},
    byOutcome: {},
  }
  const existing = apply ? await loadWorkerCursor(workerClient, BACKFILL_JOB_KEY) : null
  if (apply && existing?.completed === true && !restart) {
    stats.skippedCompleted = true
    stats.completed = true
    stats.reason = "completed_checkpoint_present"
    log(stats)
    return stats
  }

  const baseTotals = apply && !restart ? priorTotals(existing) : emptyOutcomeCounts()
  let cursorAfterId = restart ? null : (afterId || existing?.afterId || null)
  stats.resumed = Boolean(cursorAfterId && existing && !restart)
  let processedThisRun = 0
  let batchIndex = 0

  const persist = async ({ completed, status, completedAt = null, error = null }) => {
    if (!apply) return
    const totals = {
      ...baseTotals,
      scanned: baseTotals.scanned + stats.scanned,
      withMentions: baseTotals.withMentions + stats.withMentions,
      mentions: baseTotals.mentions + stats.mentions,
      accepted: baseTotals.accepted + stats.accepted,
      withheld: baseTotals.withheld + stats.withheld,
      ambiguous: baseTotals.ambiguous + stats.ambiguous,
      rejected: baseTotals.rejected + stats.rejected,
      unresolved: baseTotals.unresolved + stats.unresolved,
      inserted: baseTotals.inserted + stats.inserted,
      batches: baseTotals.batches + stats.batches,
    }
    await saveWorkerCursor(workerClient, BACKFILL_JOB_KEY, {
      cursor: {
        version: 1,
        mode: "apply",
        afterId: cursorAfterId,
        completed,
        totals,
        updatedAt: now().toISOString(),
      },
      status,
      error,
      startedAt,
      completedAt,
    })
  }

  try {
    while (limit === 0 || processedThisRun < limit) {
      const remaining = limit === 0 ? batchSize : Math.max(1, Math.min(batchSize, limit - processedThisRun))
      const rows = await fetchApplicationPage(supabase, { afterId: cursorAfterId, batchSize: remaining })
      if (!rows.length) {
        stats.completed = true
        await persist({ completed: true, status: "completed", completedAt: now().toISOString() })
        break
      }

      batchIndex += 1
      stats.batches += 1
      stats.scanned += rows.length
      for (const row of rows) {
        const authority = String(row.local_authority_code || "UNKNOWN")
        const authorityStats = stats.byAuthority[authority] ?? emptyOutcomeCounts()
        authorityStats.scanned += 1
        stats.byAuthority[authority] = authorityStats
      }

      const rowsWithMentions = rows.map((row) => ({
        row,
        mentions: extractPlanningReferences(row.proposal),
      }))
      const mentioned = rowsWithMentions.filter((entry) => entry.mentions.length > 0)
      stats.withMentions += mentioned.length
      stats.mentions += mentioned.reduce((total, entry) => total + entry.mentions.length, 0)

      const payloads = []
      if (mentioned.length) {
        const candidates = await fetchCandidateApplications(supabase, mentioned)
        const candidatesById = new Map(candidates.map((candidate) => [String(candidate.id), candidate]))
        const seenPairs = new Set()
        for (const { row, mentions } of mentioned) {
          const resolutions = resolveExplicitReferences({ application: row, mentions, candidates })
          for (const resolution of resolutions) {
            const outcome = resolution.status
            stats.byOutcome[outcome] = (stats.byOutcome[outcome] ?? 0) + 1
            addOutcome(stats, outcome)
            const authority = String(row.local_authority_code || "UNKNOWN")
            const authorityStats = stats.byAuthority[authority] ?? emptyOutcomeCounts()
            addOutcome(authorityStats, outcome)
            stats.byAuthority[authority] = authorityStats
            const relationship = resolution.relationType || "explicit_prior_permission"
            const relationshipStats = stats.byRelationship[relationship] ?? emptyOutcomeCounts()
            addOutcome(relationshipStats, outcome)
            stats.byRelationship[relationship] = relationshipStats
            if (outcome !== "accepted" || !resolution.predecessorId) continue
            const pairKey = `${resolution.predecessorId}|${row.id}`
            if (seenPairs.has(pairKey)) continue
            seenPairs.add(pairKey)
            const predecessor = candidatesById.get(String(resolution.predecessorId))
            payloads.push({
              predecessor_id: resolution.predecessorId,
              successor_id: row.id,
              proposal_similarity: predecessor ? proposalSimilarity(predecessor.proposal, row.proposal) : 0,
              relation_type: resolution.relationType,
              evidence: {
                ...resolution.evidence,
                managed_by: REFERENCE_MANAGED_BY,
                publication_status: "candidate",
                auto_published: false,
                staged_at: now().toISOString(),
              },
              reviewed: false,
            })
          }
        }
      }

      if (apply && payloads.length) {
        stats.inserted += await insertCandidatePayloads(supabase, payloads)
      }

      processedThisRun += rows.length
      cursorAfterId = String(rows[rows.length - 1].id)
      const reachedEnd = rows.length < remaining
      const reachedLimit = limit > 0 && processedThisRun >= limit
      stats.completed = reachedEnd
      await persist({
        completed: reachedEnd,
        status: reachedEnd ? "completed" : "running",
        completedAt: reachedEnd ? now().toISOString() : null,
      })
      if (batchIndex % 10 === 0) {
        log({
          event: "planning_development_links_backfill_progress",
          mode: stats.mode,
          batches: stats.batches,
          scanned: stats.scanned,
          withMentions: stats.withMentions,
          accepted: stats.accepted,
          inserted: stats.inserted,
          unresolved: stats.unresolved,
          rejected: stats.rejected,
          ambiguous: stats.ambiguous,
          withheld: stats.withheld,
        })
      }
      if (reachedEnd || reachedLimit) break
    }
  } catch (error) {
    if (apply) {
      await persist({
        completed: false,
        status: "failed",
        completedAt: null,
        error: sanitizeError(error),
      }).catch(() => {})
    }
    throw error
  }

  log({
    event: stats.event,
    mode: stats.mode,
    skippedCompleted: stats.skippedCompleted,
    resumed: stats.resumed,
    completed: stats.completed,
    scanned: stats.scanned,
    withMentions: stats.withMentions,
    mentions: stats.mentions,
    accepted: stats.accepted,
    withheld: stats.withheld,
    ambiguous: stats.ambiguous,
    rejected: stats.rejected,
    unresolved: stats.unresolved,
    inserted: stats.inserted,
    batches: stats.batches,
    byAuthority: stats.byAuthority,
    byRelationship: stats.byRelationship,
    byOutcome: stats.byOutcome,
  })
  return stats
}

function usage() {
  return [
    "Usage: node src/planning-development-links-backfill.mjs [--apply] [--limit=0] [--batch-size=500] [--restart]",
    "Environment: WORKER_DATABASE_URL, NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY",
    "Dry-run is the default. --limit=0 processes the entire dataset; apply state is resumable in worker_jobs.",
  ].join("\n")
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseCliArgs(argv)
  if (options.help) {
    console.log(usage())
    return null
  }
  const config = requireConfiguration(env)
  const apply = options.apply === true && options["dry-run"] !== true
  const limit = boundedLimit(options.limit ?? env.PLANNING_LINKS_BACKFILL_LIMIT, 0)
  const batchSize = boundedBatchSize(options["batch-size"] ?? env.PLANNING_LINKS_BACKFILL_BATCH_SIZE, 500, 1000)
  const restart = options.restart === true
  const afterId = typeof options["after-id"] === "string" ? options["after-id"] : null
  const supabase = await createProductionSupabase(config)
  const workerClient = await createWorkerClient(config.workerUrl)
  const log = createCliLog((line) => console.log(line))
  await workerClient.connect()
  try {
    return await runBackfill({
      supabase,
      workerClient,
      apply,
      limit,
      batchSize,
      restart,
      afterId,
      log,
    })
  } finally {
    await workerClient.end().catch(() => {})
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  main().catch((error) => {
    const secrets = [process.env.WORKER_DATABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, process.env.NEXT_PUBLIC_SUPABASE_URL]
    console.error(`Planning development links backfill failed: ${sanitizeError(error, secrets)}`)
    process.exitCode = 1
  })
}
