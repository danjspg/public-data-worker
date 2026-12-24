// Bounded, idempotent reconciliation and optional release-gated publication of
// staged explicit planning development relationships, running from the
// public-data-worker repository on free standard GitHub-hosted runners.
//
// Durable checkpoints live in the existing worker_jobs table. Public logs carry
// aggregate counts only; no proposal text, addresses, references, IDs, sample
// rows or credentials are emitted. Manual/reviewed links are never selected or
// rewritten. Inferred relationships are never published by this job.

import { pathToFileURL } from "node:url"
import { resolve } from "node:path"
import {
  EXPLICIT_RELATION_TYPES,
  extractPlanningReferences,
  normalisePlanningReference,
  REFERENCE_ENGINE_VERSION,
  REFERENCE_MANAGED_BY,
  referenceLookupValues,
  validateExplicitReference,
} from "./planning-reference-engine.mjs"
import {
  boundedBatchSize,
  boundedLimit,
  classifyStoredLink,
  createCliLog,
  createProductionSupabase,
  createWorkerClient,
  fetchApplicationsByIds,
  fetchReversePairs,
  loadWorkerCursor,
  normaliseReleaseSha,
  parseCliArgs,
  requireConfiguration,
  sanitizeError,
  saveWorkerCursor,
  syntheticMentionFromStoredEvidence,
  verifyPresentationRelease,
  WORKER_LINK_FIELDS,
  withBoundedRetry,
} from "./planning-development-links-lib.mjs"

export const RECONCILE_JOB_PREFIX = "planning_development_links_reconcile_v1"

function emptyStats() {
  return {
    considered: 0,
    accepted: 0,
    rejected: 0,
    ambiguous: 0,
    unresolved: 0,
    withheld: 0,
    published: 0,
    withdrawn: 0,
    changed: 0,
    batches: 0,
  }
}

function addOutcome(target, key) {
  if (key in target) target[key] += 1
}

function priorTotals(cursor) {
  const totals = emptyStats()
  const source = cursor?.totals && typeof cursor.totals === "object" ? cursor.totals : {}
  for (const key of Object.keys(totals)) {
    const value = Number(source[key] ?? 0)
    if (Number.isFinite(value) && value >= 0) totals[key] = Math.floor(value)
  }
  return totals
}

function asEvidenceObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {}
}

function isManagedLink(link) {
  const evidence = asEvidenceObject(link?.evidence)
  return evidence.managed_by === REFERENCE_MANAGED_BY
}

function isEligibleLink(link) {
  if (!link) return false
  if (link.reviewed === false) return true
  return isManagedLink(link)
}

function isPublishedAuto(link) {
  const evidence = asEvidenceObject(link?.evidence)
  return link?.reviewed === true && (evidence.managed_by === REFERENCE_MANAGED_BY || evidence.auto_published === true)
}

async function fetchLinkPage(supabase, { after = null, batchSize }) {
  return withBoundedRetry(async () => {
    let query = supabase
      .from("planning_development_links")
      .select(WORKER_LINK_FIELDS)
      .in("relation_type", EXPLICIT_RELATION_TYPES)
      .order("predecessor_id", { ascending: true })
      .order("successor_id", { ascending: true })
      .limit(batchSize)
    if (after) {
      query = query.or(
        `predecessor_id.gt.${after.predecessorId},and(predecessor_id.eq.${after.predecessorId},successor_id.gt.${after.successorId})`
      )
    }
    const { data, error } = await query
    if (error) throw error
    return data ?? []
  })
}

async function applyLinkUpdates(supabase, updates) {
  let changed = 0
  for (let index = 0; index < updates.length; index += 100) {
    const batch = updates.slice(index, index + 100)
    if (!batch.length) continue
    await withBoundedRetry(async () => {
      const { error } = await supabase
        .from("planning_development_links")
        .upsert(batch, { onConflict: "predecessor_id,successor_id" })
      if (error) throw error
    })
    changed += batch.length
  }
  return changed
}

async function enqueueRevalidation(supabase, applicationIds) {
  const ids = [...new Set(applicationIds.filter(Boolean))]
  for (let index = 0; index < ids.length; index += 200) {
    const batch = ids.slice(index, index + 200)
    if (!batch.length) continue
    const requestedAt = new Date().toISOString()
    await withBoundedRetry(async () => {
      const { error } = await supabase
        .from("planning_revalidation_queue")
        .upsert(batch.map((id) => ({ application_id: id, requested_at: requestedAt })), {
          onConflict: "application_id",
        })
      if (error) throw error
    })
  }
  return ids.length
}

function findMatchingMention(mentions, predNorm) {
  return mentions.find((mention) =>
    mention.normalized === predNorm || mention.normalizations?.includes(predNorm)
  ) ?? null
}

export async function runReconciliation({
  supabase,
  workerClient,
  apply = false,
  publish = false,
  presentationReleaseSha = null,
  limit = 0,
  batchSize = 100,
  restart = false,
  enqueueRevalidationPages = publish,
  releaseOrigin = "https://www.openlist.ie",
  fetchImpl = fetch,
  log = () => {},
  now = () => new Date(),
}) {
  if (publish && !apply) throw new Error("Publishing requires apply mode.")
  const mode = publish ? "publish" : apply ? "apply" : "dry-run"
  const jobKey = `${RECONCILE_JOB_PREFIX}:${mode}`
  const startedAt = now().toISOString()
  const stats = {
    event: "planning_development_links_reconcile",
    mode,
    skippedCompleted: false,
    completed: false,
    resumed: false,
    newlyPublished: 0,
    revalidatedApplications: 0,
    ...emptyStats(),
    byAuthority: {},
    byRelationship: {},
    byOutcome: {},
  }
  const publicationSha = publish ? normaliseReleaseSha(presentationReleaseSha) : null
  if (publish) {
    if (!publicationSha) {
      throw new Error("A full 40-character presentation release SHA is required for publish mode.")
    }
    await verifyPresentationRelease({
      expectedSha: publicationSha,
      origin: releaseOrigin,
      fetchImpl,
    })
  }

  const existing = apply ? await loadWorkerCursor(workerClient, jobKey) : null
  if (apply && existing?.completed === true && !restart) {
    stats.skippedCompleted = true
    stats.completed = true
    stats.reason = "completed_checkpoint_present"
    log(stats)
    return stats
  }
  const baseTotals = apply && !restart ? priorTotals(existing) : emptyStats()
  let cursorKey = restart
    ? null
    : existing?.lastKey && typeof existing.lastKey === "object"
      ? { predecessorId: String(existing.lastKey.predecessorId), successorId: String(existing.lastKey.successorId) }
      : null
  stats.resumed = Boolean(cursorKey && existing && !restart)
  let processedThisRun = 0
  let batchIndex = 0

  const persist = async ({ completed, status, completedAt = null, error = null }) => {
    if (!apply) return
    const totals = {
      considered: baseTotals.considered + stats.considered,
      accepted: baseTotals.accepted + stats.accepted,
      rejected: baseTotals.rejected + stats.rejected,
      ambiguous: baseTotals.ambiguous + stats.ambiguous,
      unresolved: baseTotals.unresolved + stats.unresolved,
      withheld: baseTotals.withheld + stats.withheld,
      published: baseTotals.published + stats.published,
      withdrawn: baseTotals.withdrawn + stats.withdrawn,
      changed: baseTotals.changed + stats.changed,
      batches: baseTotals.batches + stats.batches,
    }
    await saveWorkerCursor(workerClient, jobKey, {
      cursor: {
        version: 1,
        mode,
        lastKey: cursorKey,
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
      const links = await fetchLinkPage(supabase, { after: cursorKey, batchSize: remaining })
      if (!links.length) {
        stats.completed = true
        await persist({ completed: true, status: "completed", completedAt: now().toISOString() })
        break
      }
      batchIndex += 1
      stats.batches += 1
      const eligible = links.filter(isEligibleLink)
      if (eligible.length) {
        const ids = eligible.flatMap((link) => [link.predecessor_id, link.successor_id])
        const applications = await fetchApplicationsByIds(supabase, ids)
        const mentionsBySuccessor = new Map()
        const fallbackByPair = new Map()
        const lookupVariantsByAuthority = new Map()

        for (const link of eligible) {
          const successor = applications.get(String(link.successor_id))
          const predecessor = applications.get(String(link.predecessor_id))
          if (!successor) continue
          let mentions = mentionsBySuccessor.get(String(successor.id))
          if (!mentions) {
            mentions = extractPlanningReferences(successor.proposal)
            mentionsBySuccessor.set(String(successor.id), mentions)
          }
          const authority = successor.local_authority_code
          if (!authority) continue
          const variants = lookupVariantsByAuthority.get(authority) ?? new Set()
          for (const mention of mentions) {
            for (const value of referenceLookupValues(mention.raw)) variants.add(value)
          }
          if (predecessor) {
            const predNorm = normalisePlanningReference(predecessor.reference)
            if (predNorm && !findMatchingMention(mentions, predNorm)) {
              const fallback = syntheticMentionFromStoredEvidence(successor, predecessor, link.relation_type)
              if (fallback) {
                const pairKey = `${link.predecessor_id}|${link.successor_id}`
                fallbackByPair.set(pairKey, fallback)
                for (const value of referenceLookupValues(fallback.raw)) variants.add(value)
              }
            }
          }
          lookupVariantsByAuthority.set(authority, variants)
        }

        // Query authority-scoped raw reference variants through the production
        // REST index; candidates are bounded per chunk.
        const directCandidates = []
        for (const [authorityCode, variants] of lookupVariantsByAuthority) {
          const values = [...variants]
          for (let index = 0; index < values.length; index += 40) {
            const batch = values.slice(index, index + 40)
            if (!batch.length) continue
            const data = await withBoundedRetry(async () => {
              const { data: rows, error } = await supabase
                .from("planning_applications")
                .select("id,local_authority_code,reference,proposal,location,eircode,grid_easting,grid_northing,registration_date,valid_date,normalized_status,decision_text,decision_date,final_grant_date,withdrawal_date,appeal_decision_text,appeal_decision_date,application_type,applicant_name")
                .eq("local_authority_code", authorityCode)
                .in("reference", batch)
                .limit(500)
              if (error) throw error
              return rows ?? []
            })
            directCandidates.push(...data)
          }
        }
        const candidatePool = [...new Map(
          directCandidates.map((candidate) => [String(candidate.id), candidate])
        ).values()]
        const reversePairs = await fetchReversePairs(supabase, eligible)

        const updates = []
        const affected = new Set()
        for (const link of eligible) {
          const successor = applications.get(String(link.successor_id))
          const predecessor = applications.get(String(link.predecessor_id))
          const pairKey = `${link.predecessor_id}|${link.successor_id}`
          let result
          const storedLink = { ...link, evidence: asEvidenceObject(link.evidence) }
          if (successor && predecessor && reversePairs.has(`${successor.id}|${predecessor.id}`)) {
            result = {
              status: "rejected",
              reasonCodes: ["circular_relationship"],
              predecessorId: predecessor.id,
              relationType: link.relation_type,
              evidence: {
                validation_outcome: "rejected",
                reason_codes: ["circular_relationship"],
                validated_by: REFERENCE_ENGINE_VERSION,
                evidence_class: "explicit_relationship",
              },
            }
          } else if (successor && predecessor && fallbackByPair.has(pairKey)) {
            const fallback = fallbackByPair.get(pairKey)
            const validation = validateExplicitReference({
              application: successor,
              mention: fallback,
              candidates: candidatePool,
            })
            result = validation.status === "accepted" && validation.predecessorId !== predecessor.id
              ? {
                  status: "rejected",
                  reasonCodes: ["reference_resolves_to_other_record"],
                  predecessorId: predecessor.id,
                  relationType: fallback.relationshipType,
                  evidence: {
                    ...validation.evidence,
                    validation_outcome: "rejected",
                    reason_codes: ["reference_resolves_to_other_record"],
                    resolved_predecessor_id: validation.predecessorId,
                  },
                }
              : validation
          } else {
            result = classifyStoredLink({
              link: storedLink,
              successor,
              predecessor,
              candidates: candidatePool,
              reversePairs,
            })
          }

          const outcome = result.status
          const evidenceClass = result.evidence?.evidence_class ?? "explicit_relationship"
          stats.considered += 1
          addOutcome(stats, outcome)
          stats.byOutcome[outcome] = (stats.byOutcome[outcome] ?? 0) + 1
          const authority = String(successor?.local_authority_code ?? predecessor?.local_authority_code ?? "UNKNOWN")
          const authorityStats = stats.byAuthority[authority] ?? emptyStats()
          addOutcome(authorityStats, outcome)
          stats.byAuthority[authority] = authorityStats
          const relationship = result.relationType || link.relation_type || "unknown"
          const relationshipStats = stats.byRelationship[relationship] ?? emptyStats()
          addOutcome(relationshipStats, outcome)
          stats.byRelationship[relationship] = relationshipStats

          const publishable =
            outcome === "accepted" &&
            evidenceClass === "explicit_relationship" &&
            EXPLICIT_RELATION_TYPES.includes(relationship)
          const wasPublishedAuto = isPublishedAuto(link)
          const alreadyWithdrawn =
            link.reviewed === false && storedLink.evidence.publication_status === "withdrawn"
          const evidence = {
            ...storedLink.evidence,
            ...(result.evidence && typeof result.evidence === "object" ? result.evidence : {}),
            staged_relation_type: link.relation_type,
            validation_outcome: outcome,
            validation_version: REFERENCE_ENGINE_VERSION,
            validated_at: now().toISOString(),
            evidence_class: evidenceClass,
          }
          let reviewed = link.reviewed
          let relationType = link.relation_type
          let shouldUpdate = false

          if (publishable && publish) {
            reviewed = true
            if (!link.reviewed) relationType = result.relationType || link.relation_type
            evidence.publication_status = "published"
            evidence.auto_published = true
            if (!wasPublishedAuto) {
              evidence.published_at = now().toISOString()
              evidence.publication_release_sha = publicationSha
              evidence.publication_method = REFERENCE_MANAGED_BY
              stats.published += 1
              stats.newlyPublished += 1
            }
            shouldUpdate = true
          } else if (publishable && !link.reviewed) {
            evidence.publication_status = "validated_candidate"
            evidence.auto_published = false
            reviewed = false
            relationType = result.relationType || link.relation_type
            shouldUpdate = apply
          } else if (!publishable) {
            if (wasPublishedAuto) {
              reviewed = false
              evidence.publication_status = "withdrawn"
              evidence.auto_published = false
              evidence.withdrawn_at = now().toISOString()
              evidence.withdrawn_reason = `validation_${outcome}`
              stats.withdrawn += 1
              shouldUpdate = apply
            } else if (alreadyWithdrawn) {
              reviewed = false
              evidence.publication_status = "withdrawn"
              evidence.auto_published = false
              evidence.withdrawn_at = storedLink.evidence.withdrawn_at ?? null
              evidence.withdrawn_reason = storedLink.evidence.withdrawn_reason ?? `validation_${outcome}`
              shouldUpdate = false
            } else {
              reviewed = false
              evidence.publication_status = outcome === "withheld" ? "withheld" : outcome
              evidence.auto_published = false
              shouldUpdate = apply
            }
          } else if (outcome === "accepted" && link.reviewed && !publish) {
            shouldUpdate = apply
          }

          const earlier = storedLink.evidence
          const substantiveUnchanged =
            link.reviewed === reviewed &&
            link.relation_type === relationType &&
            earlier.validation_version === evidence.validation_version &&
            earlier.validation_outcome === evidence.validation_outcome &&
            earlier.publication_status === evidence.publication_status &&
            earlier.auto_published === evidence.auto_published &&
            earlier.evidence_class === evidence.evidence_class &&
            JSON.stringify(earlier.reason_codes ?? []) === JSON.stringify(evidence.reason_codes ?? []) &&
            earlier.geographic_signal === evidence.geographic_signal &&
            earlier.distance_meters === evidence.distance_meters &&
            earlier.predecessor_decision === evidence.predecessor_decision &&
            earlier.predecessor_outcome === evidence.predecessor_outcome
          if (substantiveUnchanged) shouldUpdate = false
          const publicStateChanged =
            link.reviewed !== reviewed || (reviewed === true && link.relation_type !== relationType)

          if (shouldUpdate) {
            updates.push({
              predecessor_id: link.predecessor_id,
              successor_id: link.successor_id,
              proposal_similarity: Number(link.proposal_similarity ?? 0) || 0,
              relation_type: relationType,
              evidence,
              reviewed,
            })
            if (publicStateChanged) {
              affected.add(String(link.predecessor_id))
              affected.add(String(link.successor_id))
            }
          }
        }

        if (apply && updates.length) {
          stats.changed += await applyLinkUpdates(supabase, updates)
        }
        if (apply && enqueueRevalidationPages && affected.size) {
          stats.revalidatedApplications += await enqueueRevalidation(supabase, [...affected])
        }
      }

      processedThisRun += links.length
      const last = links[links.length - 1]
      cursorKey = {
        predecessorId: String(last.predecessor_id),
        successorId: String(last.successor_id),
      }
      const reachedEnd = links.length < remaining
      stats.completed = reachedEnd
      await persist({
        completed: reachedEnd,
        status: reachedEnd ? "completed" : "running",
        completedAt: reachedEnd ? now().toISOString() : null,
      })
      if (batchIndex % 5 === 0) {
        log({
          event: "planning_development_links_reconcile_progress",
          mode,
          batches: stats.batches,
          considered: stats.considered,
          accepted: stats.accepted,
          rejected: stats.rejected,
          ambiguous: stats.ambiguous,
          unresolved: stats.unresolved,
          withheld: stats.withheld,
          published: stats.published,
          withdrawn: stats.withdrawn,
        })
      }
      if (reachedEnd || (limit > 0 && processedThisRun >= limit)) break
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
    mode,
    skippedCompleted: stats.skippedCompleted,
    resumed: stats.resumed,
    completed: stats.completed,
    considered: stats.considered,
    accepted: stats.accepted,
    rejected: stats.rejected,
    ambiguous: stats.ambiguous,
    unresolved: stats.unresolved,
    withheld: stats.withheld,
    published: stats.published,
    newlyPublished: stats.newlyPublished,
    withdrawn: stats.withdrawn,
    changed: stats.changed,
    revalidatedApplications: stats.revalidatedApplications,
    batches: stats.batches,
    byAuthority: stats.byAuthority,
    byRelationship: stats.byRelationship,
    byOutcome: stats.byOutcome,
  })
  return stats
}

function usage() {
  return [
    "Usage: node src/planning-development-links-reconcile.mjs [--apply] [--publish --presentation-release-sha=<40-hex>] [--limit=0] [--batch-size=100] [--restart]",
    "Environment: WORKER_DATABASE_URL, NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY",
    "Dry-run is the default. Publish verifies the exact live Cloudflare release marker first and publishes only explicit accepted links.",
  ].join("\n")
}

export async function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseCliArgs(argv)
  if (options.help) {
    console.log(usage())
    return null
  }
  const config = requireConfiguration(env)
  const publish = options.publish === true
  const apply = options.apply === true || publish
  const limit = boundedLimit(options.limit ?? env.PLANNING_LINKS_RECONCILE_LIMIT, 0)
  const batchSize = boundedBatchSize(options["batch-size"] ?? env.PLANNING_LINKS_RECONCILE_BATCH_SIZE, 100, 200)
  const restart = options.restart === true
  const presentationReleaseSha = typeof options["presentation-release-sha"] === "string"
    ? options["presentation-release-sha"]
    : null
  const releaseOrigin = typeof options["release-origin"] === "string"
    ? options["release-origin"]
    : "https://www.openlist.ie"
  const supabase = await createProductionSupabase(config)
  const workerClient = await createWorkerClient(config.workerUrl)
  const log = createCliLog((line) => console.log(line))
  await workerClient.connect()
  try {
    return await runReconciliation({
      supabase,
      workerClient,
      apply,
      publish,
      presentationReleaseSha,
      limit,
      batchSize,
      restart,
      releaseOrigin,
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
    console.error(`Planning development links reconcile failed: ${sanitizeError(error, secrets)}`)
    process.exitCode = 1
  })
}
