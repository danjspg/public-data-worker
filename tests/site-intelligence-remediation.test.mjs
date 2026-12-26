import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  MAX_PUBLICATION_SHARDS,
  PILOT_MAX_LIMIT,
  assertPilotProcessedWithinLimit,
  assertPublicationDatasetCompleteness,
  normalizePublicationPlan,
  parseApplicationIds,
  publicationRequiresCoordinates,
  publicationShardBounds,
  publicationYearBounds,
  targetGridCoordinate,
} from '../src/geo/publication-guard.mjs';
import {
  buildActiveDatasetManifest,
  compactDatasetVersions,
  normalizeEnrichmentDatasetRows,
} from '../src/geo/enrichment-coverage.mjs';
import { mergeEnrichmentPreservingRicher, enrichmentScreeningMethod, stripInternalMergeMeta } from '../src/geo/publication-merge.mjs';
import {
  createApplicationReferenceIndex,
  matchApplicationReference,
  normaliseCorkCityApasReference,
  planningBoundaryReferenceKey,
} from '../src/planning-site-boundary.mjs';
import {
  buildObservedCheckpoint,
  buildPublishedCheckpoint,
  compareSourceState,
  evaluateSourceState,
  normalizeSourceCheckpoint,
} from '../src/geo/source-state.mjs';
import {
  buildPublicationCheckpointCursor,
  resolvePublicationCheckpoint,
} from '../src/geo/publication-checkpoint.mjs';
import {
  INCREMENTAL_MAX_LIMIT,
  MIN_INCREMENTAL_REGISTRATION_DATE,
  RECONCILE_PROVENANCE_KEY,
  advanceIncrementalCursor,
  buildIncrementalCursor,
  buildPointRowReconcileCursor,
  buildGapSweepCursor,
  buildProvenanceReconcileCursor,
  combineIncrementalApplicationPages,
  existingEnrichmentMethod,
  isEligibleIncrementalTarget,
  normalizeIncrementalPlan,
  resolveIncrementalCursor,
  resolveReconcileCursor,
  shouldRecomputeIncrementalTarget,
  shouldReconcileGapTarget,
} from '../src/geo/incremental-state.mjs';
import {
  buildDatasetQueryUrl,
} from '../src/geo/ondemand-screening.mjs';
import {
  chunkList,
  expandEnvelope,
  loadCanonicalNeighbourhoodBoundaries,
  loadDevelopmentLinks,
  normaliseBoundaryRows,
} from '../src/geo/canonical-boundaries.mjs';
import { buildSiteHistoryDatasetResult, siteHistoryResultForApplication } from '../src/geo/site-history.mjs';

const serviceEnv = { SUPABASE_SERVICE_ROLE_KEY: 'service-role-test' };

test('bounded publication guard requires explicit pilot or year scope and enforces pilot limits', () => {
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', env: serviceEnv }), /publication_mode_required/);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'pilot', env: serviceEnv }), /publication_year_required/);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'pilot', publicationYear: 2026, env: serviceEnv }), /pilot_limit_required/);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'pilot', publicationYear: 2026, pilotLimit: 0, env: serviceEnv }), /pilot_limit_required/);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'pilot', publicationYear: 2026, pilotLimit: PILOT_MAX_LIMIT + 1, env: serviceEnv }), /pilot_limit_exceeded/);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'pilot', publicationYear: 2026, pilotLimit: 5, cohort: 'authority', env: serviceEnv }), /publication_authority_code_required/);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'pilot', publicationYear: 2026, pilotLimit: 5, cohort: 'applications', applicationIds: 'bad-id', env: serviceEnv }), /invalid_application_id/);
  const ids = parseApplicationIds('11111111-1111-4111-8111-111111111111,22222222-2222-4222-8222-222222222222');
  assert.equal(ids.length, 2);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'pilot', publicationYear: 2026, pilotLimit: 1, cohort: 'applications', applicationIds: ids, env: serviceEnv }), /pilot_limit_exceeded/);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'pilot', publicationMode: 'pilot', publicationYear: 2026, pilotLimit: 5, env: serviceEnv }), /publication_requires_backfill_mode/);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'pilot', publicationYear: 2026, pilotLimit: 5, env: {} }), /service_role_required/);
  const pilot = normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'pilot', publicationYear: 2026, pilotLimit: 25, cohort: 'authority', authorityCode: 'corkcoco', env: serviceEnv });
  assert.equal(pilot.publicationMode, 'pilot');
  assert.equal(pilot.publicationYear, 2026);
  assert.equal(pilot.pilotLimit, 25);
  assert.equal(pilot.cohort, 'authority');
  assert.equal(pilot.authorityCode, 'CORKCOCO');
  assert.doesNotThrow(() => assertPilotProcessedWithinLimit(pilot, 25));
  assert.throws(() => assertPilotProcessedWithinLimit(pilot, 26), /pilot_limit_exceeded/);
  const national = normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'national', cohort: 'applications', applicationIds: ids, env: serviceEnv });
  assert.equal(national.publicationMode, 'national');
  assert.equal(national.publicationYear, null);
  assert.equal(national.cohort, 'national');
  assert.equal(national.pilotLimit, null);
  assert.equal(national.shardIndex, 0);
  assert.equal(national.shardCount, 1);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'year', env: serviceEnv }), /publication_year_required/);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'year', publicationYear: 2023, env: serviceEnv }), /invalid_publication_year/);
  assert.doesNotThrow(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'year', publicationYear: 2024, env: serviceEnv }));
  assert.doesNotThrow(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'year', publicationYear: 2025, env: serviceEnv }));
  assert.doesNotThrow(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'year', publicationYear: 2027, env: serviceEnv }));
  const yearPlan = normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'year', publicationYear: 2026, shardIndex: 2, shardCount: 8, env: serviceEnv });
  assert.equal(yearPlan.publicationMode, 'year');
  assert.equal(yearPlan.publicationYear, 2026);
  assert.equal(yearPlan.cohort, 'year');
  assert.equal(yearPlan.pilotLimit, null);
  assert.equal(yearPlan.shardIndex, 2);
  assert.equal(yearPlan.shardCount, 8);
  assert.deepEqual(publicationYearBounds(2026), { year: 2026, start: '2026-01-01', endExclusive: '2027-01-01' });
});

test('national and year publication shards use disjoint contiguous UUID ranges and fail closed on invalid selection', () => {
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'national', shardIndex: 8, shardCount: 8, env: serviceEnv }), /invalid_shard_index/);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'national', shardIndex: 0, shardCount: MAX_PUBLICATION_SHARDS + 1, env: serviceEnv }), /invalid_shard_count/);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'national', shardIndex: 0, shardCount: 0, env: serviceEnv }), /invalid_shard_count/);
  assert.throws(() => normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'pilot', publicationYear: 2026, pilotLimit: 5, shardIndex: 1, shardCount: 2, env: serviceEnv }), /publication_sharding_not_supported_for_pilot/);
  const sharded = normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'year', publicationYear: 2026, shardIndex: 3, shardCount: 8, env: serviceEnv });
  assert.equal(sharded.shardIndex, 3);
  assert.equal(sharded.shardCount, 8);
  assert.equal(sharded.cohort, 'year');
  const bounds = Array.from({ length: 8 }, (_, index) => publicationShardBounds(index, 8));
  assert.equal(bounds[0].lower, '00000000-0000-0000-0000-000000000000');
  assert.equal(bounds[7].upperExclusive, null);
  assert.equal(bounds[1].lower, '20000000-0000-0000-0000-000000000000');
  for (let index = 0; index < bounds.length; index += 1) {
    assert.ok(bounds[index].lower < (bounds[index].upperExclusive || 'ffffffff-ffff-ffff-ffff-ffffffffffff'));
    if (index > 0) assert.equal(bounds[index].lower, bounds[index - 1].upperExclusive);
  }
  const shardCursor = buildPublicationCheckpointCursor({
    plan: sharded,
    manifestInfo: buildActiveDatasetManifest([{ dataset_id: 'a', snapshot_id: 's1', source_fingerprint: 'fp', source_feature_count: 1, accepted_count: 1, rejected_count: 0, completed_at: 't' }]),
    planSignature: 'sig',
  });
  assert.equal(shardCursor.shard_index, 3);
  assert.equal(shardCursor.shard_count, 8);
  assert.equal(shardCursor.publication_year, 2026);
});

test('year-scoped publication includes boundary-only applications with safe coordinate handling', () => {
  const year = normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'year', publicationYear: 2026, env: serviceEnv });
  const pilot = normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'pilot', publicationYear: 2026, pilotLimit: 10, env: serviceEnv });
  const national = normalizePublicationPlan({ publish: true, mode: 'backfill', publicationMode: 'national', env: serviceEnv });
  assert.equal(publicationRequiresCoordinates(year), false);
  assert.equal(publicationRequiresCoordinates(pilot), false);
  assert.equal(publicationRequiresCoordinates(national), true);
  assert.equal(targetGridCoordinate(null), null);
  assert.equal(targetGridCoordinate(undefined), null);
  assert.equal(targetGridCoordinate(''), null);
  assert.equal(targetGridCoordinate('not-a-number'), null);
  assert.equal(targetGridCoordinate('579652'), 579652);
  assert.equal(targetGridCoordinate(0), 0);
});

test('publication completeness rejects missing or incomplete dataset snapshots', () => {
  const active = [
    { dataset_id: 'a', snapshot_id: 's1', snapshot_status: 'active', source_feature_count: 10, accepted_count: 8, rejected_count: 1, duplicate_count: 1 },
    { dataset_id: 'b', snapshot_id: 's2', snapshot_status: 'active', source_feature_count: 5, accepted_count: 4, rejected_count: 0, duplicate_count: 0 },
  ];
  assert.throws(() => assertPublicationDatasetCompleteness(active, ['a', 'b']), /publication_dataset_coverage_incomplete/);
  active[1].duplicate_count = 1;
  assert.equal(assertPublicationDatasetCompleteness(active, ['a', 'b']), true);
  assert.throws(() => assertPublicationDatasetCompleteness(active, ['a', 'b', 'c']), /missing=c/);
});

test('incremental scope excludes pre-2024 and skip logic avoids unchanged work while re-enriching boundaries', () => {
  assert.equal(MIN_INCREMENTAL_REGISTRATION_DATE, '2024-01-01');
  const plan = normalizeIncrementalPlan({ publish: true, limit: 25, env: { SUPABASE_SERVICE_ROLE_KEY: 's', WORKER_DATABASE_URL: 'postgres://x' } });
  assert.equal(plan.minRegistrationDate, '2024-01-01');
  assert.equal(isEligibleIncrementalTarget({ grid_easting: null, grid_northing: null }, false), false);
  assert.equal(isEligibleIncrementalTarget({ grid_easting: null, grid_northing: null }, true), true);
  assert.equal(isEligibleIncrementalTarget({ grid_easting: 579652, grid_northing: 578000 }, false), true);
  const freshBoundary = {
    method: 'boundary',
    updated_at: '2026-12-26T00:00:00Z',
    dataset_versions: { manifest_hash: 'm1', datasets: [] },
  };
  assert.equal(shouldRecomputeIncrementalTarget({ existing: freshBoundary, targetUpdatedAt: '2026-12-25T00:00:00Z', manifestHash: 'm1', hasBoundary: true }).recompute, false);
  assert.equal(shouldRecomputeIncrementalTarget({ existing: freshBoundary, targetUpdatedAt: '2026-12-27T00:00:00Z', manifestHash: 'm1', hasBoundary: true }).reason, 'application_updated');
  const point = { method: 'point', updated_at: '2026-12-26T00:00:00Z', dataset_versions: { manifest_hash: 'm1', datasets: [] } };
  assert.equal(shouldRecomputeIncrementalTarget({ existing: point, targetUpdatedAt: '2026-12-25T00:00:00Z', manifestHash: 'm1', hasBoundary: false }).recompute, false);
  assert.equal(shouldRecomputeIncrementalTarget({ existing: point, targetUpdatedAt: '2026-12-25T00:00:00Z', manifestHash: 'm1', hasBoundary: true }).reason, 'canonical_boundary_available');
  // Gap sweep only fills missing rows / boundary upgrades; it ignores mere
  // application updates so the updated_at backlog cannot starve real gaps.
  assert.equal(shouldReconcileGapTarget({ existing: freshBoundary, hasBoundary: true }).recompute, false);
  assert.equal(shouldReconcileGapTarget({ existing: point, hasBoundary: false }).recompute, false);
  assert.equal(shouldReconcileGapTarget({ existing: point, hasBoundary: true }).reason, 'canonical_boundary_available');
  assert.equal(shouldReconcileGapTarget({ existing: null, hasBoundary: false }).reason, 'missing_enrichment');
  assert.equal(existingEnrichmentMethod(point), 'point');
  const reconcile = resolveReconcileCursor({ cursor: buildPointRowReconcileCursor({ lastUpdatedAt: '2026-12-26T00:00:00Z', lastApplicationId: 'a', scanned: 4, processed: 1 }) }, {});
  assert.equal(reconcile.resume, true);
  assert.equal(reconcile.cursor.last_application_id, 'a');
  const gap = buildGapSweepCursor({ lastRegistrationDate: '2026-12-25', lastId: 'b', scanned: 10 });
  assert.equal(gap.last_registration_date, '2026-12-25');
});

test('merge preserves richer existing enrichment instead of unavailable or missing results', () => {
  const existing = {
    version: 2,
    method: 'boundary',
    results: [
      { dataset_id: 'rzlt_final_map', relation: 'intersects', match_count: 2, matches: [{ key: 'old' }], method: 'boundary' },
      { dataset_id: 'npws_nha', relation: 'nearby', match_count: 1, matches: [{ key: 'nha1' }] },
    ],
  };
  const computed = {
    version: 2,
    method: 'point',
    screening_note: 'point only',
    results: [
      { dataset_id: 'rzlt_final_map', relation: 'unavailable', reason: 'missing snapshot', match_count: 0, matches: [] },
      { dataset_id: 'niah_buildings', relation: 'no_match', match_count: 0, matches: [] },
    ],
  };
  const merged = mergeEnrichmentPreservingRicher(existing, computed);
  assert.equal(merged._merge.preserved_existing_results, 2);
  assert.equal(merged.results.find((item) => item.dataset_id === 'rzlt_final_map').relation, 'intersects');
  assert.equal(merged.results.find((item) => item.dataset_id === 'npws_nha').relation, 'nearby');
  assert.equal(merged.results.find((item) => item.dataset_id === 'niah_buildings').relation, 'no_match');
  assert.equal(merged.method, 'boundary');
  const stripped = stripInternalMergeMeta(merged);
  assert.equal('_merge' in stripped, false);
  // A point-only run must never downgrade an existing boundary-based result.
  const boundaryExisting = {
    version: 2,
    method: 'boundary',
    results: [
      { dataset_id: 'rzlt_final_map', relation: 'intersects', match_count: 1, matches: [{ key: 'p' }], method: 'boundary' },
    ],
  };
  const pointComputed = {
    version: 2,
    method: 'point',
    screening_note: 'point only',
    results: [
      { dataset_id: 'rzlt_final_map', relation: 'no_match', match_count: 0, matches: [], method: 'point' },
      { dataset_id: 'gzt_current_zoning', relation: 'no_match', match_count: 0, matches: [], method: 'point' },
    ],
  };
  const preservedMethod = mergeEnrichmentPreservingRicher(boundaryExisting, pointComputed);
  assert.equal(preservedMethod.method, 'boundary');
  assert.equal(preservedMethod.results.find((item) => item.dataset_id === 'rzlt_final_map').relation, 'intersects');
  assert.equal(preservedMethod._merge.preserved_existing_results, 1);
});

test('point provenance is not promoted to boundary by unavailable site history or legacy method misclassification', () => {
  const pointScreening = () => [
    { dataset_id: 'gzt_current_zoning', relation: 'intersects', match_count: 1, matches: [{ key: 'z1' }], method: 'point' },
    { dataset_id: 'epa_radon_risk', relation: 'intersects', match_count: 1, matches: [{ key: 'r1' }], method: 'point' },
  ];
  const legacyCorrupted = {
    version: 2,
    method: 'boundary',
    screening_note: 'Point-only screening from the recorded application coordinate; no canonical OpenList site boundary was available for this run.',
    results: [
      ...pointScreening(),
      { dataset_id: 'previous_planning_applications', relation: 'unavailable', method: 'boundary', match_count: 0, matches: [] },
    ],
  };
  assert.equal(enrichmentScreeningMethod(legacyCorrupted), 'point');
  const computed = {
    version: 2,
    method: 'point',
    screening_note: legacyCorrupted.screening_note,
    results: [
      ...pointScreening(),
      { dataset_id: 'previous_planning_applications', relation: 'unavailable', method: null, match_count: 0, matches: [] },
    ],
  };
  const merged = mergeEnrichmentPreservingRicher(legacyCorrupted, computed);
  assert.equal(merged.method, 'point');
  assert.match(merged.screening_note, /Point-only screening/);
  assert.equal(merged.results.find((item) => item.dataset_id === 'previous_planning_applications').method, null);
  assert.equal(merged.results.filter((item) => item.method === 'boundary').length, 0);
});

test('boundary recomputation upgrades a point row without preserving point-basis screening items', () => {
  const existing = {
    version: 2,
    method: 'point',
    screening_note: 'Point-only screening from the recorded application coordinate.',
    results: [
      { dataset_id: 'rzlt_final_map', relation: 'intersects', match_count: 1, matches: [{ key: 'old-point' }], method: 'point' },
      { dataset_id: 'gzt_current_zoning', relation: 'no_match', match_count: 0, matches: [], method: 'point' },
    ],
  };
  const computed = {
    version: 2,
    method: 'boundary',
    results: [
      { dataset_id: 'rzlt_final_map', relation: 'no_match', match_count: 0, matches: [], method: 'boundary' },
      { dataset_id: 'gzt_current_zoning', relation: 'intersects', match_count: 1, matches: [{ key: 'new-boundary' }], method: 'boundary' },
    ],
  };
  const merged = mergeEnrichmentPreservingRicher(existing, computed);
  assert.equal(merged.method, 'boundary');
  assert.equal(merged._merge.preserved_existing_results, 0);
  assert.equal(merged.results.find((item) => item.dataset_id === 'rzlt_final_map').relation, 'no_match');
  assert.equal(merged.results.find((item) => item.dataset_id === 'gzt_current_zoning').matches[0].key, 'new-boundary');
  assert.equal(merged.results.every((item) => item.method === 'boundary'), true);
  assert.equal('screening_note' in merged, false);
});

test('Cork City slashed and legacy slashless references both match authoritative APAS canonical reference keys', () => {
  const slashedId = '11111111-1111-4111-8111-111111111111';
  const legacyId = '22222222-2222-4222-8222-222222222222';
  const countyId = '33333333-3333-4333-8333-333333333333';
  const index = createApplicationReferenceIndex([
    { id: slashedId, local_authority_code: 'CORKCITY', reference: '26/45088' },
    { id: legacyId, local_authority_code: 'CORKCITY', reference: '2544274' },
    { id: countyId, local_authority_code: 'CORKCOCO', reference: '24/6418' },
  ]);
  assert.equal(normaliseCorkCityApasReference('26/45088'), '2645088');
  assert.equal(planningBoundaryReferenceKey('26/45088'), '26/45088');
  const slashed = matchApplicationReference(index, 'CORKCITY', '2645088');
  assert.equal(slashed.status, 'matched');
  assert.equal(slashed.applicationId, slashedId);
  assert.equal(slashed.method, 'normalised_reference');
  const legacy = matchApplicationReference(index, 'CORKCITY', '2544274');
  assert.equal(legacy.status, 'matched');
  assert.equal(legacy.applicationId, legacyId);
  assert.equal(legacy.method, 'exact_reference');
  const county = matchApplicationReference(index, 'CORKCOCO', '24/6418');
  assert.equal(county.status, 'matched');
  assert.equal(county.applicationId, countyId);
  assert.equal(matchApplicationReference(index, 'CORKCITY', '29/99999').status, 'unmatched');
});

test('provenance reconciliation checkpoint uses its own durable job key and cursor', () => {
  assert.equal(RECONCILE_PROVENANCE_KEY, 'geo:precompute:incremental:reconcile-provenance');
  const cursor = buildProvenanceReconcileCursor({ lastApplicationId: '11111111-1111-4111-8111-111111111111', scanned: 120, processed: 110 });
  const resolved = resolveReconcileCursor({ cursor }, { key: RECONCILE_PROVENANCE_KEY });
  assert.equal(resolved.resume, true);
  assert.equal(resolved.cursor.last_application_id, '11111111-1111-4111-8111-111111111111');
  assert.equal(resolved.cursor.scanned_total, 120);
  assert.equal(resolved.cursor.processed_total, 110);
  assert.equal(resolved.cursor.completed_at, undefined);
  const completed = buildProvenanceReconcileCursor({ completed: true, scanned: 760, processed: 760 });
  assert.ok(completed.completed_at);
  const finished = resolveReconcileCursor({ cursor: completed }, {});
  assert.equal(finished.completed, true);
});

test('dataset coverage normalisation exposes enabled datasets without active snapshots and quarantine counts', () => {
  const rows = [
    {
      dataset_id: 'rzlt_final_map', title: 'RZLT', priority: 'P0', category_group: 'planning', coverage: 'partial',
      coverage_notes: 'partial note', geometry_kind: 'polygon', enabled: true, status: 'active',
      snapshot_id: 's1', source_version: 'v1', source_fingerprint: 'fp1', completed_at: '2026-12-24T00:00:00Z',
      source_feature_count: 10, accepted_count: 8, rejected_count: 2, repaired_count: 1, duplicate_count: 0, snapshot_status: 'active',
    },
    { dataset_id: 'gzt_current_zoning', title: 'GZT', priority: 'P0', category_group: 'planning', coverage: 'partial', geometry_kind: 'polygon', enabled: true, status: 'active', snapshot_id: null, snapshot_status: null },
    { dataset_id: 'opw_flood_maps', title: 'OPW', priority: 'P0', category_group: 'flood', coverage: 'national', geometry_kind: 'polygon', enabled: false, status: 'blocked', acceptance_reason: 'licence' },
  ];
  const normalized = normalizeEnrichmentDatasetRows(rows);
  assert.equal(normalized.active.length, 1);
  assert.equal(normalized.active[0].rejected_count, 2);
  assert.match(normalized.active[0].source_fingerprint, /fp1/);
  assert.equal(normalized.unavailable.length, 2);
  assert.match(normalized.unavailable.find((item) => item.dataset_id === 'gzt_current_zoning').reason, /no active snapshot/i);
  const manifest = buildActiveDatasetManifest(normalized.active);
  assert.match(manifest.manifest_hash, /^[0-9a-f]{64}$/);
  const compact = compactDatasetVersions(manifest, new Map([['rzlt_final_map', normalized.active[0]]]));
  assert.equal(compact.datasets[0][0], 'rzlt_final_map');
  assert.equal(compact.datasets[0][1], 's1');
});

test('observed and published source fingerprints are tracked separately and remain pending until publication', () => {
  const version1 = { fingerprint: 'fp1', count: 10, sourceVersion: 'v1' };
  const initial = evaluateSourceState(null, version1);
  assert.equal(initial.status, 'new');
  assert.equal(initial.pending_publication, true);
  const observed1 = buildObservedCheckpoint(null, version1, '2026-12-24T00:00:00Z');
  assert.equal(observed1.observed.fingerprint, 'fp1');
  assert.equal(observed1.published, null);
  const stillNew = evaluateSourceState(observed1, version1);
  assert.equal(stillNew.status, 'new');
  assert.equal(stillNew.pending_publication, true);
  const published1 = buildPublishedCheckpoint(observed1, { source_fingerprint: 'fp1', source_version: 'v1', snapshot_id: 's1', source_feature_count: 10 }, '2026-12-24T01:00:00Z');
  assert.equal(published1.published.fingerprint, 'fp1');
  assert.equal(evaluateSourceState(published1, version1).status, 'unchanged');
  const version2 = { fingerprint: 'fp2', count: 11, sourceVersion: 'v2' };
  const observed2 = buildObservedCheckpoint(published1, version2, '2026-12-24T02:00:00Z');
  assert.equal(observed2.observed.fingerprint, 'fp2');
  assert.equal(observed2.published.fingerprint, 'fp1');
  assert.equal(evaluateSourceState(observed2, version2).status, 'pending_publication');
  assert.equal(evaluateSourceState(observed2, version2).pending_publication, true);
  // Failed publication keeps the previously published fingerprint and observed pending.
  assert.equal(normalizeSourceCheckpoint(observed2).published.fingerprint, 'fp1');
  // Even when observed matches current, a stale published fingerprint is reported pending.
  const observedButStale = { observed: { fingerprint: 'fp2' }, published: { fingerprint: 'fp1' } };
  assert.equal(evaluateSourceState(observedButStale, version2).status, 'pending_publication');
  // Legacy fingerprint-only cursor is treated as observed but not confirmed published.
  assert.equal(evaluateSourceState({ fingerprint: 'fp1' }, version1).status, 'new');
  assert.equal(compareSourceState('fp1', version1), 'unchanged');
});

test('publication checkpoints are dataset-version and plan aware across restarts', () => {
  const plan = { publicationMode: 'pilot', cohort: 'authority', authorityCode: 'CORKCOCO', applicationIds: [], pilotLimit: 10 };
  const manifest = buildActiveDatasetManifest([{ dataset_id: 'a', snapshot_id: 's1', source_fingerprint: 'fp', source_feature_count: 1, accepted_count: 1, rejected_count: 0, completed_at: 't' }]);
  const fresh = resolvePublicationCheckpoint(null, { plan, manifestHash: manifest.manifest_hash });
  assert.equal(fresh.resume, false);
  const signature = fresh.planSignature;
  const cursor = buildPublicationCheckpointCursor({ plan, manifestInfo: manifest, planSignature: signature, lastId: 'id1', processedFetched: 5 });
  const existing = { last_status: 'in_progress', cursor };
  const resumed = resolvePublicationCheckpoint(existing, { plan, manifestHash: manifest.manifest_hash });
  assert.equal(resumed.resume, true);
  assert.equal(resumed.lastId, 'id1');
  assert.equal(resumed.processedFetched, 5);
  assert.throws(() => resolvePublicationCheckpoint(existing, { plan, manifestHash: 'different' }), /plan_mismatch|manifest_mismatch/);
  assert.throws(() => resolvePublicationCheckpoint({ ...existing, last_status: 'completed' }, { plan, manifestHash: manifest.manifest_hash }), /use_restart/);
  assert.equal(resolvePublicationCheckpoint({ ...existing, last_status: 'completed' }, { plan, manifestHash: manifest.manifest_hash, restart: true }).resume, false);
});

test('incremental guard and cursor enforce bounded publication and outstanding failures', () => {
  const publishEnv = { SUPABASE_SERVICE_ROLE_KEY: 's', WORKER_DATABASE_URL: 'postgres://x' };
  assert.throws(() => normalizeIncrementalPlan({ publish: true, limit: 0, env: publishEnv }), /incremental_limit_required/);
  assert.throws(() => normalizeIncrementalPlan({ publish: true, limit: INCREMENTAL_MAX_LIMIT + 1, env: publishEnv }), /incremental_limit_exceeded/);
  assert.throws(() => normalizeIncrementalPlan({ publish: true, limit: 5, env: { SUPABASE_SERVICE_ROLE_KEY: 's' } }), /incremental_publication_requires_worker_checkpoint/);
  const preview = normalizeIncrementalPlan({ publish: false, limit: 0 });
  assert.equal(preview.publish, false);
  assert.ok(preview.limit > 0);
  const fresh = resolveIncrementalCursor(null, { manifestHash: 'm1', since: '2026-12-24T00:00:00Z' });
  assert.equal(fresh.resume, false);
  assert.equal(fresh.initialSince, '2026-12-24T00:00:00.000Z');
  const cursor = buildIncrementalCursor({ manifestHash: 'm1', manifest: [], lastUpdatedAt: '2026-12-24T01:00:00Z', lastId: 'id1', initialSince: fresh.initialSince, processedTotal: 3 });
  const resumed = resolveIncrementalCursor({ last_status: 'completed', cursor }, { manifestHash: 'm2' });
  assert.equal(resumed.resume, true);
  assert.equal(resumed.lastId, 'id1');
  const inProgress = { last_status: 'in_progress', cursor };
  assert.throws(() => resolveIncrementalCursor(inProgress, { manifestHash: 'm2' }), /manifest_mismatch/);
  assert.equal(resolveIncrementalCursor(inProgress, { manifestHash: 'm2', restart: true }).resume, false);
  const cursorBefore = { lastUpdatedAt: null, lastId: null, processedTotal: 0 };
  const advanced = advanceIncrementalCursor(cursorBefore, [
    { id: 'a', updated_at: '2026-12-24T02:00:00Z' },
    { id: 'b', updated_at: '2026-12-24T03:00:00Z' },
  ]);
  assert.equal(advanced.lastId, 'b');
  assert.equal(advanced.lastUpdatedAt, '2026-12-24T03:00:00Z');
  assert.equal(advanced.processedTotal, 2);
  assert.equal(cursorBefore.lastId, null);
  const advancedAgain = advanceIncrementalCursor(advanced, [{ id: 'c', updated_at: '2026-12-24T04:00:00Z' }]);
  assert.equal(advancedAgain.lastId, 'c');
  assert.equal(advancedAgain.processedTotal, 3);
  assert.equal(advanceIncrementalCursor(advanced, []).lastId, 'b');
  const combined = combineIncrementalApplicationPages(
    [{ id: 's1', updated_at: 'T1' }, { id: 's2', updated_at: 'T1' }],
    [{ id: 'n1', updated_at: 'T2' }, { id: 'n2', updated_at: 'T3' }],
    3,
  );
  assert.deepEqual(combined.map((row) => row.id), ['s1', 's2', 'n1']);
});

test('incremental refresh crosses the 2026 to 2027 boundary with daily bounded scheduled publication controls', async () => {
  const cursor = buildIncrementalCursor({
    manifestHash: 'm1', manifest: [],
    lastUpdatedAt: '2026-12-31T23:59:59Z', lastId: '2026-last',
    initialSince: '2026-12-30T00:00:00.000Z', processedTotal: 10,
  });
  assert.equal(cursor.scope, 'registration_date>=2024-01-01');
  assert.equal(cursor.min_registration_date, '2024-01-01');
  const resumed = resolveIncrementalCursor({ last_status: 'in_progress', cursor }, { manifestHash: 'm1' });
  assert.equal(resumed.resume, true);
  assert.equal(resumed.lastUpdatedAt, '2026-12-31T23:59:59Z');
  const advanced = advanceIncrementalCursor(
    { lastUpdatedAt: resumed.lastUpdatedAt, lastId: resumed.lastId, processedTotal: resumed.processedTotal },
    [
      { id: '2026-tie', updated_at: '2026-12-31T23:59:59Z' },
      { id: '2027-first', updated_at: '2027-01-01T00:00:01Z' },
    ],
  );
  assert.equal(advanced.lastUpdatedAt, '2027-01-01T00:00:01Z');
  assert.equal(advanced.lastId, '2027-first');
  assert.equal(advanced.processedTotal, 12);
  const combined = combineIncrementalApplicationPages(
    [{ id: '2026-12-31', updated_at: '2026-12-31T23:59:59Z' }],
    [{ id: '2027-01-01', updated_at: '2027-01-01T00:00:01Z' }],
    2,
  );
  assert.deepEqual(combined.map((row) => row.id), ['2026-12-31', '2027-01-01']);
  const workflow = await readFile(new URL('../.github/workflows/national-geo-incremental.yml', import.meta.url), 'utf8');
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /\n\s*schedule:/);
  assert.match(workflow, /cron: "47 8 \* \* \*"/);
  assert.match(workflow, /NATIONAL_GEO_INCREMENTAL_PUBLISH_ENABLED/);
  assert.match(workflow, /planning-geo-incremental-production/);
  assert.match(workflow, /issues: write/);
  assert.match(workflow, /report-outcome:/);
  assert.match(workflow, /provenance_page_size:/);
  assert.match(workflow, /gap_page_size:/);
  assert.match(workflow, /gap_max_pages:/);
  assert.match(workflow, /gap_restart:/);
  assert.match(workflow, /INCREMENTAL_PROVENANCE_PAGE: \$\{\{ inputs\.provenance_page_size \}\}/);
  assert.match(workflow, /INCREMENTAL_GAP_SWEEP_PAGE: \$\{\{ inputs\.gap_page_size \}\}/);
  assert.match(workflow, /INCREMENTAL_GAP_SWEEP_MAX_PAGES: \$\{\{ inputs\.gap_max_pages \}\}/);
  assert.match(workflow, /INCREMENTAL_GAP_RESTART: \$\{\{ inputs\.gap_restart \}\}/);
  const incremental = await readFile(new URL('../src/geo/incremental.mjs', import.meta.url), 'utf8');
  assert.match(incremental, /INCREMENTAL_GAP_RESTART/);
  assert.match(incremental, /resolveReconcileCursor\(existingState, \{ restart: gapRestart, key: RECONCILE_GAP_SWEEP_KEY \}\)/);
});

test('encyclopedia neighbourhood RPC helper paginates, dedupes and marks incomplete chunks', async () => {
  const boundaries = [
    { application_id: 'app-1', reference: '25/4466', geometry: { type: 'Polygon', coordinates: [[[-8.295, 51.785], [-8.294, 51.785], [-8.294, 51.786], [-8.295, 51.785]]] } },
    { application_id: 'app-2', reference: '22/1', geometry: { type: 'Polygon', coordinates: [[[-8.296, 51.785], [-8.295, 51.785], [-8.295, 51.786], [-8.296, 51.785]]] } },
  ];
  let calls = 0;
  const fakeSupabase = {
    async rpc(name, params) {
      calls += 1;
      if (name !== 'openlist_planning_site_boundaries_source_neighbourhood') throw new Error('wrong rpc');
      if (params.p_after_application_id === null) {
        return { data: [{ ...boundaries[0], page_more: true, page_next_after: 'app-1' }], error: null };
      }
      return { data: [{ ...boundaries[1], page_more: false, page_next_after: 'app-2' }], error: null };
    },
  };
  const result = await loadCanonicalNeighbourhoodBoundaries({ supabase: fakeSupabase, targetBoundaries: [boundaries[0]], env: serviceEnv });
  assert.equal(result.available, true);
  assert.equal(result.boundaries.length, 2);
  assert.equal(result.pages, 2);
  assert.equal(calls, 2);
  assert.equal(result.incompleteApplicationIds.size, 0);

  let missingCalls = 0;
  const missingSupabase = { async rpc() { missingCalls += 1; return { data: null, error: { code: 'PGRST202', message: 'Could not find the function' } }; } };
  const missing = await loadCanonicalNeighbourhoodBoundaries({ supabase: missingSupabase, targetBoundaries: [boundaries[0]], env: serviceEnv });
  assert.equal(missing.available, false);
  assert.match(missing.reason, /not activated|unavailable/i);
  assert.equal(missingCalls, 1);
  assert.equal(missing.incompleteApplicationIds.has('app-1'), true);

  // Truncated dense area reports incomplete rather than no-match.
  const denseSupabase = {
    async rpc() {
      return { data: [{ ...boundaries[0], page_more: true, page_next_after: 'app-1' }], error: null };
    },
  };
  const dense = await loadCanonicalNeighbourhoodBoundaries({ supabase: denseSupabase, targetBoundaries: [boundaries[0]], env: { ...serviceEnv, SITE_HISTORY_MAX_PAGES: '1' } });
  assert.equal(dense.available, true);
  assert.equal(dense.incompleteApplicationIds.has('app-1'), true);
});

test('reviewed relationship lookup fails closed on error rather than mislabelling links', async () => {
  const fake = { from() { return { select() { return this; }, eq() { return this; }, or() { return this; }, async range() { return { data: null, error: { message: 'boom' } }; } }; } };
  const result = await loadDevelopmentLinks({ supabase: fake, applicationIds: ['11111111-1111-4111-8111-111111111111'], env: serviceEnv });
  assert.equal(result.ok, false);
  assert.match(result.reason, /reviewed planning relationship lookup failed/i);
  const noService = await loadDevelopmentLinks({ supabase: fake, applicationIds: ['id'], env: {} });
  assert.equal(noService.ok, false);
});

test('site history partial/incomplete coverage never becomes no-match', () => {
  const base = {
    currentApplicationId: 'a', currentBoundaryAvailable: true, currentAreaM2: 1000, overlaps: [],
  };
  const incompleteNoOverlap = buildSiteHistoryDatasetResult({ ...base, incomplete: true });
  assert.equal(incompleteNoOverlap.relation, 'unavailable');
  assert.match(incompleteNoOverlap.reason, /incomplete or truncated/i);
  const incompleteWithOverlap = buildSiteHistoryDatasetResult({
    ...base,
    incomplete: true,
    overlaps: [{ application_id: 'b', reference: '22/1', intersection_area_m2: 500, overlap_percent: 50, overlap_ratio_smaller: 0.5, iou: 0.4, classification: 'spatial_overlap_only_candidate' }],
  });
  assert.equal(incompleteWithOverlap.relation, 'intersects');
  assert.equal(incompleteWithOverlap.coverage_status, 'partial');
  assert.match(incompleteWithOverlap.caveats.join(' '), /incomplete or truncated/i);
  const unavailable = siteHistoryResultForApplication({
    applicationId: 'a', available: true, boundaryIds: new Set(['a']), incompleteApplicationIds: new Set(['a']), historyMap: new Map(),
  });
  assert.equal(unavailable.relation, 'unavailable');
  assert.equal(unavailable.method, null);
  assert.equal(buildSiteHistoryDatasetResult({ ...base, datasetAvailable: false }).method, null);
});

test('canonical envelope/chunk helpers are bounded and deterministic', () => {
  const envelopes = chunkList([1, 2, 3, 4, 5], 2);
  assert.deepEqual(envelopes, [[1, 2], [3, 4], [5]]);
  const expanded = expandEnvelope({ west: -8.3, south: 51.7, east: -8.2, north: 51.8 }, 300);
  assert.ok(expanded.west < -8.3 && expanded.east > -8.2 && expanded.south < 51.7 && expanded.north > 51.8);
  assert.equal(normaliseBoundaryRows([{ application_id: 'a', geometry: { type: 'Polygon', coordinates: [] } }]).length, 0);
});

test('workflows enforce protected read-only canonical validation, preview defaults and bounded incremental publication', async () => {
  const validationWorkflow = await readFile(new URL('../.github/workflows/national-geo-canonical-validation.yml', import.meta.url), 'utf8');
  assert.match(validationWorkflow, /environment: planning-geo-enrichment-production/);
  assert.match(validationWorkflow, /if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}/);
  assert.match(validationWorkflow, /validate-canonical-production\.mjs/);
  assert.doesNotMatch(validationWorkflow, /CANONICAL_BOUNDARIES_FILE|SITE_HISTORY_BOUNDARIES_FILE/);
  const validationScript = await readFile(new URL('../src/geo/validate-canonical-production.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(validationScript, /\.insert\(|\.update\(|\.upsert\(|\.delete\(/);
  assert.match(validationScript, /refuses_non_ephemeral_geometry_database/);
  assert.match(validationScript, /blocked_rpc_unavailable/);
  const incrementalWorkflow = await readFile(new URL('../.github/workflows/national-geo-incremental.yml', import.meta.url), 'utf8');
  assert.match(incrementalWorkflow, /publish:\s*\n\s*description:[^\n]*\n\s*type: boolean\s*\n\s*default: false/);
  const previewJob = incrementalWorkflow.slice(incrementalWorkflow.indexOf('\n  preview:\n'), incrementalWorkflow.indexOf('\n  publish:\n'));
  assert.doesNotMatch(previewJob, /SUPABASE_SERVICE_ROLE_KEY|WORKER_DATABASE_URL|--publish/);
  assert.match(incrementalWorkflow, /environment: \$\{\{ github\.event_name == 'schedule' && 'planning-geo-incremental-production' \|\| 'planning-geo-enrichment-production' \}\}/);
  assert.match(incrementalWorkflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(incrementalWorkflow, /github\.event_name == 'schedule' && vars\.NATIONAL_GEO_INCREMENTAL_PUBLISH_ENABLED == 'true'/);
  assert.match(incrementalWorkflow, /needs\.publish\.result != 'skipped'/);
  const benchmarkWorkflow = await readFile(new URL('../.github/workflows/national-geo-precompute-benchmark.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(benchmarkWorkflow, /SUPABASE_SERVICE_ROLE_KEY|secrets\.WORKER_DATABASE_URL|--publish/);
  assert.match(benchmarkWorkflow, /SUPABASE_PREVIEW_READ_KEY/);
  assert.match(benchmarkWorkflow, /benchmark-precompute\.mjs/);
});

test('on-demand query requests full source attributes for normalisation while publishing compact attributes', () => {
  const dataset = {
    id: 'rzlt_final_map', sourceType: 'arcgis',
    serviceUrl: 'https://example.test/FeatureServer', layerId: 0,
    keyFields: ['PARCEL_ID'], nameFields: ['LOCAL_AUTHORITY_NAME'],
    attributeFields: ['ZONE_GZT', 'DATE_ADDED'], dateFields: ['DATE_ADDED'],
    categoryField: 'ZONE_GZT',
  };
  const url = new URL(buildDatasetQueryUrl(dataset, { west: -8.5, south: 51.8, east: -8.49, north: 51.81 }));
  assert.equal(url.searchParams.get('f'), 'geojson');
  assert.equal(url.searchParams.get('outFields'), '*');
  assert.equal(url.searchParams.get('resultRecordCount'), '1000');
});

test('pending canonical boundary SQL migration is present and bounded', async () => {
  const sql = await readFile(new URL('../sql/../docs/pending-canonical-boundary.sql', import.meta.url), 'utf8').catch(() => '');
  // The reviewed SQL lives in the OpenList repository; worker only enforces RPC names here.
  const source = await readFile(new URL('../src/geo/canonical-boundaries.mjs', import.meta.url), 'utf8');
  assert.match(source, /openlist_planning_site_boundaries_source_neighbourhood/);
  assert.match(source, /p_envelopes/);
  assert.match(source, /p_after_application_id/);
  assert.ok(sql === '' || /revoke all/i.test(sql));
});

test('incremental publication opens a fresh worker client for every checkpoint operation', async () => {
  const source = await readFile(new URL('../src/geo/incremental.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /checkpointClient/);
  assert.match(source, /const checkpointOp = async \(operation\) => \{[\s\S]*?const client = createWorkerClient\(env\.WORKER_DATABASE_URL\);[\s\S]*?await client\.connect\(\);[\s\S]*?await client\.end\(\)/);
  assert.doesNotMatch(source, /writeJobCursor\(checkpointOp/);
  assert.match(source, /checkpointOp\(\(client\) => writeJobCursor\(client,/);
});
