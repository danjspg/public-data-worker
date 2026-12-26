// Pure publication-plan and dataset-completeness guards for approved
// Site Intelligence enrichment publication. Kept dependency-free so the
// workflow and offline tests both exercise the exact fail-closed rules.
import { assertPublicationEnvironment } from './precompute-guard.mjs';

export const PILOT_MAX_LIMIT = 500;
export const MAX_PUBLICATION_SHARDS = 16;
// Site Intelligence enrichment is authorised for planning applications
// registered on or after 1 January 2024. Pre-2024 applications are explicitly
// out of scope. Future years are accepted so the pipeline carries into 2027
// and beyond without annual code changes (or a paid/new plan).
export const MIN_PUBLICATION_YEAR = 2024;
export const MIN_ENRICHMENT_REGISTRATION_DATE = '2024-01-01';
export const MAX_PUBLICATION_YEAR = 2100;
export const PUBLICATION_MODES = Object.freeze(['pilot', 'national', 'year']);
export const PUBLICATION_COHORTS = Object.freeze(['recent', 'authority', 'applications']);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeShardSelection(shardIndex, shardCount) {
  const count = Number(shardCount ?? 1);
  const index = Number(shardIndex ?? 0);
  if (!Number.isInteger(count) || count < 1 || count > MAX_PUBLICATION_SHARDS) {
    throw new Error(`invalid_shard_count:must_be_integer_1_to_${MAX_PUBLICATION_SHARDS}`);
  }
  if (!Number.isInteger(index) || index < 0 || index >= count) {
    throw new Error('invalid_shard_index:must_be_less_than_shard_count');
  }
  return { shardIndex: index, shardCount: count };
}

function uuidFromBigInt(value) {
  const hex = value.toString(16).padStart(32, '0');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Disjoint half-open UUID ranges covering the full UUID space. Ordering matches
// PostgreSQL uuid comparison, so every application belongs to exactly one shard.
export function publicationShardBounds(shardIndex, shardCount) {
  const { shardIndex: index, shardCount: count } = normalizeShardSelection(shardIndex, shardCount);
  const space = 1n << 128n;
  const lower = (space * BigInt(index)) / BigInt(count);
  const upper = (space * BigInt(index + 1)) / BigInt(count);
  return {
    lower: uuidFromBigInt(lower),
    upperExclusive: upper >= space ? null : uuidFromBigInt(upper),
  };
}

export function normalizePublicationYear(value) {
  if (value === null || value === undefined || String(value).trim() === '') {
    throw new Error('publication_year_required:explicit_four_digit_year_required');
  }
  const year = Number(value);
  if (!Number.isInteger(year) || year < MIN_PUBLICATION_YEAR || year > MAX_PUBLICATION_YEAR) {
    throw new Error(`invalid_publication_year:must_be_integer_${MIN_PUBLICATION_YEAR}_${MAX_PUBLICATION_YEAR}`);
  }
  return year;
}

export function publicationYearBounds(value) {
  const year = normalizePublicationYear(value);
  return { year, start: `${year}-01-01`, endExclusive: `${year + 1}-01-01` };
}

export function isAuthorisedPublicationYear(value) {
  try {
    normalizePublicationYear(value);
    return true;
  } catch {
    return false;
  }
}

export function publicationRequiresCoordinates(plan) {
  return !plan?.publicationYear || plan.publicationMode === 'national';
}

export function targetGridCoordinate(value) {
  if (value === null || value === undefined || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function parseApplicationIds(value) {
  const raw = Array.isArray(value) ? value : String(value || '').split(/[\s,]+/);
  const ids = raw.map((item) => String(item || '').trim()).filter(Boolean);
  for (const id of ids) {
    if (!UUID_PATTERN.test(id)) throw new Error(`invalid_application_id:${id.slice(0, 40)}`);
  }
  return [...new Set(ids.map((id) => id.toLowerCase()))];
}

export function normalizePublicationPlan({
  publish = false,
  mode = 'backfill',
  publicationMode = null,
  publicationYear = null,
  pilotLimit = null,
  cohort = null,
  authorityCode = null,
  applicationIds = [],
  shardIndex = 0,
  shardCount = 1,
  env = process.env,
} = {}) {
  assertPublicationEnvironment({ publish, mode, env });
  if (!publish) {
    return {
      publish: false,
      publicationMode: 'preview',
      mode,
      cohort: null,
      publicationYear: null,
      authorityCode: null,
      applicationIds: [],
      pilotLimit: null,
      shardIndex: 0,
      shardCount: 1,
    };
  }
  if (mode !== 'backfill') throw new Error('publication_requires_backfill_mode');
  if (!PUBLICATION_MODES.includes(publicationMode)) {
    throw new Error('publication_mode_required:explicit_pilot_or_national_required');
  }
  const shard = normalizeShardSelection(shardIndex, shardCount);
  if (publicationMode === 'national') {
    return {
      publish: true,
      publicationMode: 'national',
      mode,
      cohort: 'national',
      publicationYear: null,
      authorityCode: null,
      applicationIds: [],
      pilotLimit: null,
      ...shard,
    };
  }
  if (publicationMode === 'year') {
    const year = normalizePublicationYear(publicationYear);
    return {
      publish: true,
      publicationMode: 'year',
      mode,
      cohort: 'year',
      publicationYear: year,
      authorityCode: null,
      applicationIds: [],
      pilotLimit: null,
      ...shard,
    };
  }
  if (shard.shardCount !== 1 || shard.shardIndex !== 0) {
    throw new Error('publication_sharding_not_supported_for_pilot');
  }
  const normalizedYear = normalizePublicationYear(publicationYear);
  const selectedCohort = cohort || 'recent';
  if (!PUBLICATION_COHORTS.includes(selectedCohort)) {
    throw new Error(`invalid_publication_cohort:${selectedCohort}`);
  }
  const normalizedAuthority = authorityCode ? String(authorityCode).trim().toUpperCase() : null;
  if (selectedCohort === 'authority' && !normalizedAuthority) {
    throw new Error('publication_authority_code_required');
  }
  if (selectedCohort === 'authority' && !/^[A-Z0-9_]{2,32}$/.test(normalizedAuthority)) {
    throw new Error('invalid_publication_authority_code');
  }
  const ids = selectedCohort === 'applications' ? parseApplicationIds(applicationIds) : [];
  if (selectedCohort === 'applications' && ids.length === 0) {
    throw new Error('publication_application_ids_required');
  }
  if (pilotLimit === null || pilotLimit === undefined || String(pilotLimit).trim() === '') {
    throw new Error('pilot_limit_required:explicit_positive_integer_required');
  }
  const value = Number(pilotLimit);
  if (!Number.isInteger(value) || value < 1) throw new Error('pilot_limit_required:explicit_positive_integer_required');
  if (value > PILOT_MAX_LIMIT) throw new Error(`pilot_limit_exceeded:max_${PILOT_MAX_LIMIT}`);
  if (selectedCohort === 'applications' && ids.length > value) {
    throw new Error(`pilot_limit_exceeded:application_ids_${ids.length}_exceeds_${value}`);
  }
  return {
    publish: true,
    publicationMode: 'pilot',
    mode,
    cohort: selectedCohort,
    publicationYear: normalizedYear,
    authorityCode: selectedCohort === 'authority' ? normalizedAuthority : null,
    applicationIds: ids,
    pilotLimit: value,
    shardIndex: 0,
    shardCount: 1,
  };
}

export function assertPilotProcessedWithinLimit(plan, processedFetched) {
  if (!plan?.publish || plan.publicationMode !== 'pilot') return;
  if (!Number.isInteger(plan.pilotLimit) || plan.pilotLimit < 1) throw new Error('pilot_limit_required');
  if (Number(processedFetched) > plan.pilotLimit) {
    throw new Error(`pilot_limit_exceeded:processed_${processedFetched}_exceeds_${plan.pilotLimit}`);
  }
}

export function assertPublicationDatasetCompleteness(activeDatasets, expectedDatasetIds) {
  const activeById = new Map((activeDatasets || []).map((dataset) => [dataset.dataset_id, dataset]));
  const missing = [];
  const incomplete = [];
  for (const id of expectedDatasetIds || []) {
    const dataset = activeById.get(id);
    if (!dataset) { missing.push(id); continue; }
    if (dataset.snapshot_status !== 'active' || !dataset.snapshot_id) incomplete.push(`${id}:no_active_snapshot`);
    const source = Number(dataset.source_feature_count ?? 0);
    const accepted = Number(dataset.accepted_count ?? 0);
    const rejected = Number(dataset.rejected_count ?? 0);
    const duplicates = Number(dataset.duplicate_count ?? 0);
    if (source <= 0 || accepted + rejected + duplicates !== source) {
      incomplete.push(`${id}:accounting_${accepted}+${rejected}+${duplicates}!=${source}`);
    }
  }
  if (missing.length || incomplete.length) {
    const details = [
      missing.length ? `missing=${missing.join(',')}` : null,
      incomplete.length ? `incomplete=${incomplete.join(',')}` : null,
    ].filter(Boolean).join(';');
    throw new Error(`publication_dataset_coverage_incomplete:${details}`);
  }
  return true;
}

export function assertSnapshotAccounting(dataset) {
  if (!dataset || dataset.snapshot_status !== 'active' || !dataset.snapshot_id) throw new Error('publication_snapshot_inactive');
  const source = Number(dataset.source_feature_count ?? 0);
  const accepted = Number(dataset.accepted_count ?? 0);
  const rejected = Number(dataset.rejected_count ?? 0);
  const duplicates = Number(dataset.duplicate_count ?? 0);
  if (source <= 0 || accepted + rejected + duplicates !== source) {
    throw new Error(`publication_snapshot_accounting_mismatch:${dataset.dataset_id}`);
  }
  return true;
}
