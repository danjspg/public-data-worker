import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DATASET_BY_ID, ENABLED_DATASETS, resolveDataset } from '../src/geo/config.mjs';
import { assertEphemeralWorkspace, isEphemeralWorkspace } from '../src/geo/ephemeral-guard.mjs';
import { compareSourceState } from '../src/geo/source-state.mjs';
import {
  buildSiteHistoryDatasetResult,
  classifySiteOverlapPair,
} from '../src/geo/site-history.mjs';
import { normaliseBoundaryRows } from '../src/geo/canonical-boundaries.mjs';

test('heavy geographic layers are enabled only for throwaway ephemeral PostGIS', async () => {
  for (const id of ['rzlt_final_map', 'gzt_current_zoning', 'smr_zones']) {
    const dataset = DATASET_BY_ID.get(id);
    assert.equal(dataset.enabled, true, id);
    assert.equal(dataset.ephemeralOnly, true, id);
    assert.equal(dataset.simplifyToleranceM, null, id);
  }
  assert.equal(resolveDataset('all').length, ENABLED_DATASETS.length);
  for (const dataset of ENABLED_DATASETS) assert.ok(dataset.priority, dataset.id);
  assert.equal(isEphemeralWorkspace({ GEO_EPHEMERAL_WORKSPACE: '1' }), true);
  assert.equal(isEphemeralWorkspace({ GEO_EPHEMERAL_WORKSPACE: '0' }), false);
  assert.throws(() => assertEphemeralWorkspace({ env: {} }), /ephemeral_postgis_workspace_required/);
  assert.doesNotThrow(() => assertEphemeralWorkspace({ env: { GEO_EPHEMERAL_WORKSPACE: '1' } }));
});

test('geo schema storage admission defaults to the verified Neon limit and supports ephemeral GUC override', async () => {
  const sql = await readFile(new URL('../sql/geo/001_geo_schema.sql', import.meta.url), 'utf8');
  assert.match(sql, /current_setting\('geo\.storage_limit_mb', true\)/);
  assert.match(sql, /current_setting\('geo\.max_vertices', true\)/);
  assert.match(sql, /1024/);
  assert.doesNotMatch(sql, /v_admission_ceiling bigint := 1024::bigint \* 1024 \* 1024 - 128::bigint \* 1024 \* 1024;/);
});

test('source fingerprint comparison drives lightweight unchanged checks', () => {
  const version = { fingerprint: 'abc' };
  assert.equal(compareSourceState(null, version), 'new');
  assert.equal(compareSourceState('abc', version), 'unchanged');
  assert.equal(compareSourceState('old', version), 'changed');
});

test('site overlap candidates are kept distinct from verified relationships', () => {
  const candidate = classifySiteOverlapPair({
    currentApplicationId: 'app-new',
    otherApplication: { application_id: 'app-old', reference: '22/1234', authority_code: 'CORKCOCO', registration_date: '2022-01-01' },
    intersectionAreaM2: 1500,
    currentAreaM2: 3000,
    otherAreaM2: 2000,
  });
  assert.equal(candidate.classification, 'spatial_overlap_only_candidate');
  assert.equal(candidate.relationship_evidence, 'spatial_overlap_only');
  assert.equal(candidate.overlap_percent, 50);
  assert.equal(candidate.overlap_ratio_smaller, 0.75);
  assert.equal(candidate.iou, Math.round((1500 / 3500) * 10000) / 10000);
  const verified = classifySiteOverlapPair({
    currentApplicationId: 'app-new',
    otherApplication: { application_id: 'app-old', reference: '22/1234' },
    intersectionAreaM2: 1500,
    currentAreaM2: 3000,
    otherAreaM2: 2000,
    existingLink: { relation_type: 'amendment' },
  });
  assert.equal(verified.classification, 'existing_relationship_spatial_support');
  assert.equal(verified.existing_relation_type, 'amendment');
  assert.equal(classifySiteOverlapPair({
    currentApplicationId: 'a', otherApplication: { application_id: 'b' }, intersectionAreaM2: 10,
    currentAreaM2: 10000, otherAreaM2: 10000,
  }), null);
});

test('site history result labels unavailable coverage and separates counts', () => {
  const unavailable = buildSiteHistoryDatasetResult({ currentBoundaryAvailable: false });
  assert.equal(unavailable.relation, 'unavailable');
  assert.equal(unavailable.method, null);
  assert.match(unavailable.reason, /No canonical OpenList site boundary/);
  const checked = buildSiteHistoryDatasetResult({
    currentBoundaryAvailable: true,
    currentAreaM2: 3000,
    overlaps: [
      {
        application_id: 'app-old', reference: '22/1234', authority_code: 'CORKCOCO', normalized_status: 'final_grant',
        registration_date: '2022-01-01', intersection_area_m2: 1500, overlap_percent: 50, overlap_ratio_smaller: 0.5,
        iou: 0.33, classification: 'spatial_overlap_only_candidate', relationship_evidence: 'spatial_overlap_only',
        _current_registration_date: '2025-03-18',
      },
      {
        application_id: 'app-linked', reference: '23/9999', authority_code: 'CORKCOCO', normalized_status: 'granted',
        registration_date: '2023-01-01', intersection_area_m2: 2800, overlap_percent: 93.33, overlap_ratio_smaller: 0.93,
        iou: 0.9, classification: 'existing_relationship_spatial_support', relationship_evidence: 'existing_reviewed_relationship',
        existing_relation_type: 'amendment', _current_registration_date: '2025-03-18',
      },
    ],
  });
  assert.equal(checked.relation, 'intersects');
  assert.equal(checked.method, 'boundary');
  assert.equal(checked.match_count, 2);
  assert.equal(checked.verified_relationship_count, 1);
  assert.equal(checked.spatial_overlap_candidate_count, 1);
  assert.equal(checked.matches[0].attributes.timing, 'earlier');
  assert.equal(checked.matches[0].category, 'existing_relationship_spatial_support');
  assert.match(checked.caveats.join(' '), /not a confirmed planning relationship/);
  const none = buildSiteHistoryDatasetResult({ currentBoundaryAvailable: true, currentAreaM2: 3000, overlaps: [] });
  assert.equal(none.relation, 'no_match');
  assert.match(none.caveats.join(' '), /not evidence that no earlier application exists/);
});

test('canonical boundary parser retains authoritative polygon geometry only', () => {
  const rows = normaliseBoundaryRows([
    {
      application_id: 'app-1', reference: '25/4466', authority_code: 'CORKCOCO', area_m2: 2868.26,
      geometry: { type: 'Polygon', coordinates: [[[-8.295, 51.785], [-8.294, 51.785], [-8.294, 51.786], [-8.295, 51.785]]] },
      source: 'npad_planning_application_sites',
    },
    { application_id: 'app-2', geometry: { type: 'Point', coordinates: [0, 0] } },
    { geometry: { type: 'Polygon', coordinates: [] } },
  ]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].geometry.type, 'Polygon');
  assert.equal(rows[0].area_m2, 2868.26);
});
