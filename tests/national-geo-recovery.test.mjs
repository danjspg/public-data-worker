import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DATASETS, ENABLED_DATASETS } from '../src/geo/config.mjs';
import {
  GEO_JOB_PREFIXES,
  RECLAIM_CONFIRMATION,
  assertReclaimConfirmation,
  buildProtectedDigest,
  buildProtectedSummary,
  reclaimDecision,
} from '../src/geo/recovery.mjs';

test('reclaim requires the exact explicit confirmation token', () => {
  assert.equal(RECLAIM_CONFIRMATION, 'RECLAIM_GEO_STAGING_V1');
  assert.doesNotThrow(() => assertReclaimConfirmation(RECLAIM_CONFIRMATION));
  assert.throws(() => assertReclaimConfirmation(''), /reclaim_confirmation_required/);
  assert.throws(() => assertReclaimConfirmation('reclaim'), /reclaim_confirmation_required/);
  assert.throws(() => assertReclaimConfirmation(true), /reclaim_confirmation_required/);
});

test('protected operational digest is order-independent and changes with membership', () => {
  const rows = [
    { schema_name: 'public', relation_name: 'work_items' },
    { schema_name: 'public', relation_name: 'worker_jobs' },
    { schema_name: 'public', relation_name: 'source_state' },
  ];
  const digest = buildProtectedDigest(rows);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(buildProtectedDigest([...rows].reverse()), digest);
  assert.notEqual(buildProtectedDigest(rows.slice(1)), digest);
  const summary = buildProtectedSummary([
    { schema_name: 'public', relation_name: 'work_items', relkind: 'r', total_bytes: '100' },
    { schema_name: 'public', relation_name: 'worker_jobs', relkind: 'r', total_bytes: 200 },
    { schema_name: 'public', relation_name: 'work_items_id_seq', relkind: 'S', total_bytes: 0 },
  ]);
  assert.equal(summary.table_count, 2);
  assert.equal(summary.relation_count, 3);
  assert.equal(summary.total_bytes, 300);
});

test('reclaim refuses when external objects depend on the geo schema', () => {
  const decision = reclaimDecision({
    geo_schema_exists: true,
    postgis_present: true,
    geo_external_dependents: [{ object_class: 'pg_class', object_description: 'view public.example' }],
    postgis_external_dependents: [],
  });
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'geo_external_dependents_present');
  assert.equal(decision.drop_geo, false);
  assert.equal(decision.drop_postgis, false);
});

test('reclaim drops isolated geo schema and unused PostGIS, retaining PostGIS when depended on', () => {
  const clean = reclaimDecision({
    geo_schema_exists: true,
    postgis_present: true,
    geo_external_dependents: [],
    postgis_external_dependents: [],
  });
  assert.deepEqual({ allowed: clean.allowed, drop_geo: clean.drop_geo, drop_postgis: clean.drop_postgis }, {
    allowed: true,
    drop_geo: true,
    drop_postgis: true,
  });
  const postgisInUse = reclaimDecision({
    geo_schema_exists: true,
    postgis_present: true,
    geo_external_dependents: [],
    postgis_external_dependents: [{ object_class: 'pg_class', object_description: 'table public.keep' }],
  });
  assert.equal(postgisInUse.allowed, true);
  assert.equal(postgisInUse.drop_geo, true);
  assert.equal(postgisInUse.drop_postgis, false);
  assert.equal(postgisInUse.postgis_retained_reason, 'postgis_external_dependents_present');
});

test('reclaim removes only geo checkpoint prefixes from worker_jobs', () => {
  assert.deepEqual(GEO_JOB_PREFIXES, ['geo:ingest:%', 'geo:precompute:%']);
  assert.equal(GEO_JOB_PREFIXES.some((prefix) => prefix === '%'), false);
});

test('geo staging registry preserves official reproducible source provenance', () => {
  for (const dataset of ENABLED_DATASETS) {
    assert.ok(dataset.serviceUrl?.startsWith('https://'), dataset.id);
    assert.ok(dataset.homepageUrl?.startsWith('https://'), dataset.id);
    assert.ok(dataset.publisher && dataset.licence && dataset.licenceStatus === 'approved', dataset.id);
    assert.ok(dataset.layerId !== undefined && dataset.layerId !== null, dataset.id);
    assert.ok(Number(dataset.sourceCrs) > 0, dataset.id);
  }
  const heavy = DATASETS.filter((dataset) => ['rzlt_final_map', 'gzt_current_zoning', 'smr_zones'].includes(dataset.id));
  assert.equal(heavy.length, 3);
  for (const dataset of heavy) {
    assert.equal(dataset.enabled, true);
    assert.equal(dataset.ephemeralOnly, true);
    assert.equal(dataset.licenceStatus, 'approved');
    assert.match(dataset.acceptanceReason, /ephemeral/i);
  }
  assert.ok(!ENABLED_DATASETS.some((dataset) => /planning.?site.?boundar|npad/i.test(`${dataset.id} ${dataset.title}`)));
});

test('legacy Neon geo staging workflows are removed and maintenance is read-only', async () => {
  for (const workflow of ['national-geo-ingest.yml', 'national-geo-refresh.yml', 'national-geo-precompute.yml']) {
    await assert.rejects(() => readFile(new URL(`../.github/workflows/${workflow}`, import.meta.url), 'utf8'), { code: 'ENOENT' });
  }
  const refreshCheck = await readFile(new URL('../.github/workflows/national-geo-refresh-check.yml', import.meta.url), 'utf8');
  assert.match(refreshCheck, /source-check\.mjs/);
  assert.doesNotMatch(refreshCheck, /schedule:/);
  const maintenance = await readFile(new URL('../.github/workflows/national-geo-maintenance.yml', import.meta.url), 'utf8');
  assert.match(maintenance, /reclaim/);
  assert.match(maintenance, /confirm/);
  assert.doesNotMatch(maintenance, /options:.*migrate|options:.*reset-geo|options:.*cleanup/);
});
