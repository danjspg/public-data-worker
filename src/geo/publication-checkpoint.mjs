// Pure dataset-version-aware publication checkpoint helpers.
import { sha256Hex, stableStringify } from './geometry.mjs';

export function publicationPlanSignature(plan, manifestHash) {
  const payload = {
    publication_mode: plan.publicationMode,
    cohort: plan.cohort,
    authority_code: plan.authorityCode || null,
    application_ids: plan.applicationIds || [],
    pilot_limit: plan.pilotLimit ?? null,
    publication_year: plan.publicationYear ?? null,
    shard_index: plan.shardIndex ?? 0,
    shard_count: plan.shardCount ?? 1,
    manifest_hash: manifestHash,
  };
  return sha256Hex(stableStringify(payload));
}

export function resolvePublicationCheckpoint(existing, { plan, manifestHash, restart = false } = {}) {
  const signature = publicationPlanSignature(plan, manifestHash);
  if (restart || !existing) {
    return { resume: false, lastId: null, lastRegistrationDate: null, processedFetched: 0, planSignature: signature };
  }
  if (existing.last_status !== 'in_progress') {
    throw new Error(`publication_checkpoint_not_in_progress:${existing.last_status || 'unknown'}:use_restart`);
  }
  const cursor = existing.cursor || {};
  if (cursor.plan_signature !== signature) throw new Error('publication_checkpoint_plan_mismatch:use_restart');
  if (cursor.manifest_hash !== manifestHash) throw new Error('publication_checkpoint_manifest_mismatch:use_restart');
  return {
    resume: true,
    lastId: cursor.last_id || null,
    lastRegistrationDate: cursor.last_registration_date || null,
    processedFetched: Number(cursor.processed_fetched || 0),
    planSignature: signature,
  };
}

export function buildPublicationCheckpointCursor({
  plan,
  manifestInfo,
  planSignature,
  lastId = null,
  lastRegistrationDate = null,
  processedFetched = 0,
  completed = false,
  now = new Date().toISOString(),
}) {
  return {
    version: 2,
    publication_mode: plan.publicationMode,
    cohort: plan.cohort,
    authority_code: plan.authorityCode || null,
    pilot_limit: plan.pilotLimit ?? null,
    publication_year: plan.publicationYear ?? null,
    shard_index: plan.shardIndex ?? 0,
    shard_count: plan.shardCount ?? 1,
    plan_signature: planSignature,
    manifest_hash: manifestInfo.manifest_hash,
    dataset_manifest: manifestInfo.manifest,
    last_id: lastId,
    last_registration_date: lastRegistrationDate,
    processed_fetched: processedFetched,
    updated_at: now,
    ...(completed ? { completed_at: now } : {}),
  };
}
