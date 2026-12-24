import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_WORKER_STORAGE_LIMIT_MB,
  DEFAULT_WORKER_STORAGE_RESERVE_MB,
  WorkerStorageAdmissionError,
  assertWorkerStorageAdmission,
  readWorkerStorageUsage,
  workerStoragePolicyFromEnv,
} from '../src/worker-storage-admission.mjs'
import {
  CANONICAL_PLANNING_SITE_GEOMETRY,
  assertNoCanonicalPlanningGeometryDuplication,
  isProhibitedPlanningBoundaryDataset,
} from '../src/planning-site-geometry-contract.mjs'
import { DATASETS } from '../src/geo/config.mjs'

const MiB = 1024 * 1024
const fakeClient = (usedBytes) => ({
  async query(sql) {
    assert.match(sql, /pg_database_size\(current_database\(\)\)/)
    return { rows: usedBytes == null ? [{}] : [{ used_bytes: String(usedBytes) }] }
  },
})

test('worker storage admission defaults to verified 1024 MB project limit with 128 MB reserve', () => {
  const policy = workerStoragePolicyFromEnv({})
  assert.equal(policy.limitMb, DEFAULT_WORKER_STORAGE_LIMIT_MB)
  assert.equal(policy.reserveMb, DEFAULT_WORKER_STORAGE_RESERVE_MB)
  assert.equal(policy.limitBytes, 1024 * MiB)
  assert.equal(policy.reserveBytes, 128 * MiB)
  const custom = workerStoragePolicyFromEnv({ WORKER_STORAGE_LIMIT_MB: '2048', WORKER_STORAGE_RESERVE_MB: '256' })
  assert.equal(custom.limitBytes, 2048 * MiB)
  assert.equal(custom.reserveBytes, 256 * MiB)
})

test('storage admission blocks writes that would cross the reserve ceiling', async () => {
  const client = fakeClient(800 * MiB)
  const usage = await readWorkerStorageUsage(client, workerStoragePolicyFromEnv({}))
  assert.equal(usage.usedMb, 800)
  assert.equal(usage.admissionCeilingBytes, 896 * MiB)
  assert.equal(usage.admissionHeadroomBytes, 96 * MiB)
  assert.equal(usage.headroomBytes, 224 * MiB)
  const allowed = await assertWorkerStorageAdmission(client, { operation: 'test', estimatedBytes: 90 * MiB })
  assert.equal(allowed.operation, 'test')
  assert.equal(allowed.estimatedBytes, 90 * MiB)
  await assert.rejects(
    () => assertWorkerStorageAdmission(client, { operation: 'test_too_large', estimatedBytes: 100 * MiB }),
    (error) => {
      assert.ok(error instanceof WorkerStorageAdmissionError)
      assert.equal(error.code, 'worker_storage_admission_exceeded')
      assert.equal(error.details.operation, 'test_too_large')
      assert.equal(error.details.usedBytes, 800 * MiB)
      return true
    },
  )
  await assert.rejects(
    () => assertWorkerStorageAdmission(fakeClient(900 * MiB), { operation: 'already_over' }),
    /worker_storage_admission_exceeded/,
  )
  await assert.rejects(() => readWorkerStorageUsage(fakeClient(null)), /worker_storage_usage_unavailable/)
})

test('geo ingestion refuses duplicated canonical planning site boundary datasets', async () => {
  assert.equal(CANONICAL_PLANNING_SITE_GEOMETRY.table, 'planning_site_boundaries')
  assert.equal(CANONICAL_PLANNING_SITE_GEOMETRY.owner, 'production_supabase')
  for (const dataset of [
    { id: 'npad_planning_application_sites' },
    { id: 'planning_site_boundaries' },
    { id: 'corkcity_apas_arcgis', sourceUrl: 'https://services-eu1.arcgis.com/x/arcgis/rest/services/PlanningPolygonAPAS_view/FeatureServer/0' },
    { id: 'national-planning-sites', serviceUrl: 'https://services.arcgis.com/x/arcgis/rest/services/IrishPlanningApplications/FeatureServer', layerId: 1 },
  ]) {
    assert.equal(isProhibitedPlanningBoundaryDataset(dataset), true, JSON.stringify(dataset))
    assert.throws(() => assertNoCanonicalPlanningGeometryDuplication(dataset), /canonical_planning_site_geometry_duplicate_ingest_blocked/)
  }
  for (const dataset of DATASETS) {
    assert.doesNotThrow(() => assertNoCanonicalPlanningGeometryDuplication(dataset), dataset.id)
  }
})

test('NPAD grouping URL length triggers form POST while short queries stay GET', async () => {
  // Regression guard for long ArcGIS freshness URLs that returned HTML 404 on GitHub runners.
  const { fetchArcGisJson } = await import('../src/planning-site-boundaries-source.mjs')
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return { ok: true, status: 200, json: async () => ({ features: [] }) }
  }
  await fetchArcGisJson(`https://example.arcgis.com/query?where=1%3D1&pad=${'x'.repeat(1600)}`, { fetchImpl, sleepImpl: async () => {} })
  await fetchArcGisJson('https://example.arcgis.com/query?where=1%3D1', { fetchImpl, sleepImpl: async () => {} })
  assert.equal(calls[0].init.method, 'POST')
  assert.equal(calls[0].url, 'https://example.arcgis.com/query')
  assert.equal(calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded; charset=UTF-8')
  assert.equal(calls[1].init.method, 'GET')
  assert.match(calls[1].url, /query\?where=/)
})
