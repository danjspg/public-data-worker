import assert from "node:assert/strict"
import test from "node:test"

import {
  CORKCITY_APAS_BOUNDARY_SOURCE,
  CORKCITY_APAS_LAYER_URL,
  PLANNING_SITE_BOUNDARY_SOURCE,
  boundaryAttributeSignature,
  boundarySourcePriority,
  createApplicationReferenceIndex,
  normaliseCorkCityApasReference,
} from "../src/planning-site-boundary.mjs"
import {
  assessBoundarySnapshot,
  authorityDueForSync,
  boundaryFreshnessKey,
  buildBoundaryRecord,
  diffAuthoritySourceState,
  emptyAuthorityCounters,
  resolveBoundarySource,
  selectGeometryVerificationIds,
} from "../src/planning-site-boundaries-lib.mjs"
import {
  fetchBoundaryAuthorityFreshness,
  fetchBoundaryAuthoritySnapshot,
  fetchBoundaryGeometriesByObjectIds,
} from "../src/planning-site-boundaries-source.mjs"
import { parseBoundarySyncArgs, runBoundarySync } from "../src/planning-site-boundaries-sync.mjs"

const CARLOW_NAME = "Carlow County Council"
const requestParams = (url, init) => (init?.method === "POST" && typeof init.body === "string" ? new URLSearchParams(init.body) : new URL(url).searchParams)
const CARLOW_APP_ID = "00000000-0000-4000-8000-000000000101"
const square = (offset = 0) => ({
  type: "Polygon",
  coordinates: [[[-6.9 - offset, 52.8], [-6.89 - offset, 52.8], [-6.89 - offset, 52.81], [-6.9 - offset, 52.81], [-6.9 - offset, 52.8]]],
})
const bowTie = { type: "Polygon", coordinates: [[[-6.9, 52.8], [-6.89, 52.81], [-6.9, 52.81], [-6.89, 52.8], [-6.9, 52.8]]] }

const npadRow = (objectId, overrides = {}) => ({
  OBJECTID: objectId,
  PlanningAuthority: CARLOW_NAME,
  ApplicationNumber: `24/${String(objectId).padStart(4, "0")}`,
  ReceivedDate: Date.UTC(2024, 4, 1),
  ETL_DATE: Date.UTC(2026, 11, 22),
  AreaofSite: 1.2,
  Shape__Area: 10000 + objectId,
  Shape__Length: 400 + objectId,
  SiteId: `SITE-${objectId}`,
  ApplicationStatus: "Registered",
  ApplicationType: "Permission",
  Decision: "",
  LinkAppDetails: "",
  ...overrides,
})

const pageResult = (offset, returned, exceededTransferLimit = false) => ({ offset, requested: 2, returned, exceededTransferLimit })

test("snapshot assessment accepts only complete, unique, authority-consistent snapshots", () => {
  const rows = [npadRow(1), npadRow(2), npadRow(3)]
  const good = assessBoundarySnapshot({
    source: PLANNING_SITE_BOUNDARY_SOURCE, authorityCode: "CARLOW", sourceName: CARLOW_NAME,
    expectedCount: 3, beforeCount: 3, afterCount: 3, pageSize: 2,
    pageResults: [pageResult(0, 2), pageResult(2, 1)], rows,
  })
  assert.equal(good.complete, true)
  assert.deepEqual(good.issues, [])
  assert.equal(good.uniqueObjectIdCount, 3)

  // Partial final page / missing row.
  const short = assessBoundarySnapshot({
    source: PLANNING_SITE_BOUNDARY_SOURCE, authorityCode: "CARLOW", sourceName: CARLOW_NAME,
    expectedCount: 3, beforeCount: 3, afterCount: 3, pageSize: 2,
    pageResults: [pageResult(0, 2), pageResult(2, 0)], rows: rows.slice(0, 2),
  })
  assert.equal(short.complete, false)
  assert.ok(short.issues.some((issue) => issue.code === "page_size_mismatch"))
  assert.ok(short.issues.some((issue) => issue.code === "row_count_mismatch"))

  // Duplicate OBJECTIDs (e.g. overlapping pages) must never be treated as complete.
  const duplicate = assessBoundarySnapshot({
    source: PLANNING_SITE_BOUNDARY_SOURCE, authorityCode: "CARLOW", sourceName: CARLOW_NAME,
    expectedCount: 3, beforeCount: 3, afterCount: 3, pageSize: 2,
    pageResults: [pageResult(0, 2), pageResult(2, 1)], rows: [npadRow(1), npadRow(2), npadRow(2)],
  })
  assert.equal(duplicate.complete, false)
  assert.ok(duplicate.issues.some((issue) => issue.code === "duplicate_object_id"))

  // Source count changed during pagination.
  const changedDuring = assessBoundarySnapshot({
    source: PLANNING_SITE_BOUNDARY_SOURCE, authorityCode: "CARLOW", sourceName: CARLOW_NAME,
    expectedCount: 3, beforeCount: 3, afterCount: 4, pageSize: 2,
    pageResults: [pageResult(0, 2), pageResult(2, 1)], rows,
  })
  assert.equal(changedDuring.complete, false)
  assert.ok(changedDuring.issues.some((issue) => issue.code === "count_changed_during_sweep"))

  // Rows belonging to another authority contaminate the snapshot.
  const mixed = assessBoundarySnapshot({
    source: PLANNING_SITE_BOUNDARY_SOURCE, authorityCode: "CARLOW", sourceName: CARLOW_NAME,
    expectedCount: 3, beforeCount: 3, afterCount: 3, pageSize: 2,
    pageResults: [pageResult(0, 2), pageResult(2, 1)],
    rows: [npadRow(1), npadRow(2), npadRow(3, { PlanningAuthority: "Kerry County Council" })],
  })
  assert.equal(mixed.complete, false)
  assert.ok(mixed.issues.some((issue) => issue.code === "authority_mismatch"))

  // Empty source response is never accepted as "everything was deleted".
  const empty = assessBoundarySnapshot({
    source: PLANNING_SITE_BOUNDARY_SOURCE, authorityCode: "CARLOW", sourceName: CARLOW_NAME,
    expectedCount: 0, beforeCount: 0, afterCount: 0, pageSize: 2, pageResults: [], rows: [],
  })
  assert.equal(empty.complete, false)
  assert.ok(empty.issues.some((issue) => issue.code === "empty_snapshot"))
})

test("diff never returns rows for deactivation when the snapshot is not complete", () => {
  const stored = [{ source_object_id: 1, source_signature: boundaryAttributeSignature(npadRow(1)), is_active: true }]
  const diff = diffAuthoritySourceState({
    attributeRows: [npadRow(2)],
    storedRows: stored,
    source: PLANNING_SITE_BOUNDARY_SOURCE,
    snapshotComplete: false,
  })
  assert.deepEqual(diff.removedActiveIds, [])
  assert.deepEqual(diff.changedIds, [2])
})

test("snapshot fetch reports incomplete and returns no rows when the source count shifts or a page is short", async () => {
  let countCalls = 0
  let pageOverride = null
  const rows = [npadRow(1), npadRow(2), npadRow(3)]
  const fetchImpl = async (url, init) => {
    const params = requestParams(url, init)
    if (params.get("groupByFieldsForStatistics")) {
      return { ok: true, status: 200, json: async () => ({ features: [] }) }
    }
    if (params.get("returnCountOnly") === "true") {
      countCalls += 1
      return { ok: true, status: 200, json: async () => ({ count: countCalls > 1 ? 4 : rows.length }) }
    }
    return { ok: true, status: 200, json: async () => ({ features: rows.slice(1).map((attributes) => ({ attributes })) }) }
  }
  const result = await fetchBoundaryAuthoritySnapshot({
    source: PLANNING_SITE_BOUNDARY_SOURCE, authorityCode: "CARLOW", sourceName: CARLOW_NAME,
    pageSize: 2, concurrency: 1, fetchImpl, sleepImpl: async () => {},
  })
  assert.equal(result.complete, false)
  assert.deepEqual(result.rows, [])
  assert.ok(result.issues.some((issue) => issue.code === "count_changed_during_sweep"))
  assert.ok(result.issues.some((issue) => issue.code === "duplicate_object_id" || issue.code === "row_count_mismatch"))
  void pageOverride
})

test("Cork City APAS adapter maps source fields, signatures and precedence", () => {
  assert.equal(resolveBoundarySource("corkcity"), CORKCITY_APAS_BOUNDARY_SOURCE)
  assert.equal(resolveBoundarySource("npad"), PLANNING_SITE_BOUNDARY_SOURCE)
  assert.equal(boundarySourcePriority(CORKCITY_APAS_BOUNDARY_SOURCE), 1)
  assert.equal(boundarySourcePriority(PLANNING_SITE_BOUNDARY_SOURCE), 2)
  assert.ok(boundarySourcePriority("other") > 2)

  const attrs = {
    OBJECTID: 42, PlanningRefNo: "26/45254", recievedDate: Date.UTC(2026, 11, 18), FileYear: 2026,
    appStatus: "Registered", appType: "Permission", Decision: "N/A", decisionDate: null, finalgrantdate: null,
    siteArea: 0.4, SHAPE__Area: 4000, SHAPE__Length: 250, Easting: 500000, Northing: 570000,
  }
  assert.equal(normaliseCorkCityApasReference("26/45254"), "2645254")
  assert.equal(normaliseCorkCityApasReference("05/29431"), "0529431")
  assert.equal(normaliseCorkCityApasReference("2645254"), "2645254")
  // NPAD and OpenList hold Cork City references without the slash (e.g. 2645254).
  const index = createApplicationReferenceIndex([{ id: "app-cork-1", local_authority_code: "CORKCITY", reference: "2645254" }])
  const built = buildBoundaryRecord({ attributes: attrs, geometry: square(), applicationIndex: index, source: CORKCITY_APAS_BOUNDARY_SOURCE })
  assert.ok(built.row)
  assert.equal(built.quarantine, null)
  assert.equal(built.row.source, CORKCITY_APAS_BOUNDARY_SOURCE)
  assert.equal(built.row.source_layer_url, CORKCITY_APAS_LAYER_URL)
  assert.equal(built.row.authority_code, "CORKCITY")
  assert.equal(built.row.application_number, "2645254")
  assert.equal(built.row.reference_key, "2645254")
  assert.equal(built.row.matched_application_id, "app-cork-1")
  assert.equal(built.row.match_method, "exact_reference")
  assert.equal(built.row.source_received_date, "2026-12-18")
  assert.equal(built.row.source_etl_date, null)
  assert.equal(built.row.source_area_value, 0.4)
  const signature = boundaryAttributeSignature(attrs, CORKCITY_APAS_BOUNDARY_SOURCE)
  assert.notEqual(signature, boundaryAttributeSignature(attrs, PLANNING_SITE_BOUNDARY_SOURCE))
  assert.equal(signature, boundaryAttributeSignature(attrs, CORKCITY_APAS_BOUNDARY_SOURCE))
  assert.notEqual(signature, boundaryAttributeSignature({ ...attrs, Decision: "Granted" }, CORKCITY_APAS_BOUNDARY_SOURCE))
  assert.notEqual(signature, boundaryAttributeSignature({ ...attrs, SHAPE__Area: 4002 }, CORKCITY_APAS_BOUNDARY_SOURCE))
})

test("preview and read-only modes never fall back to the service-role credential", async () => {
  await assert.rejects(
    () => runBoundarySync({
      options: parseBoundarySyncArgs(["--preview"]),
      env: { NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "service-role-must-not-be-used" },
    }),
    /Missing SUPABASE_PREVIEW_READ_KEY for read-only preview/,
  )
  await assert.rejects(
    () => runBoundarySync({
      options: parseBoundarySyncArgs(["--apply"]),
      env: { NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co", SUPABASE_PREVIEW_READ_KEY: "read-key-only" },
    }),
    /Missing WORKER_DATABASE_URL for --apply checkpointing/,
  )
})

test("Cork freshness combines count, latest received and latest edit without an ETL stamp", async () => {
  const fetchImpl = async (url, init) => {
    const params = requestParams(url, init)
    if (params.get("returnCountOnly") === "true") return { ok: true, status: 200, json: async () => ({ count: 29911 }) }
    if (params.get("orderByFields") === "recievedDate DESC") return { ok: true, status: 200, json: async () => ({ features: [{ attributes: { recievedDate: Date.UTC(2026, 11, 18) } }] }) }
    if (params.get("orderByFields") === "EditDate DESC") return { ok: true, status: 200, json: async () => ({ features: [{ attributes: { EditDate: Date.UTC(2026, 11, 22) } }] }) }
    return { ok: true, status: 200, json: async () => ({ features: [] }) }
  }
  const rows = await fetchBoundaryAuthorityFreshness({ source: CORKCITY_APAS_BOUNDARY_SOURCE, fetchImpl, sleepImpl: async () => {} })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].authority_code, "CORKCITY")
  assert.equal(rows[0].feature_count, 29911)
  assert.equal(rows[0].max_etl, null)
  assert.equal(new Date(rows[0].max_received).toISOString().slice(0, 10), "2026-12-18")
  assert.equal(new Date(rows[0].max_updated).toISOString().slice(0, 10), "2026-12-22")
  const key = boundaryFreshnessKey({ featureCount: 29911, maxEtl: null, maxReceived: "2026-12-18", maxUpdated: "2026-12-22" })
  assert.equal(authorityDueForSync({
    cursorAuthority: { freshnessKey: key, lastFullSweepAt: "2026-12-20T00:00:00Z" },
    freshness: { featureCount: 29911, maxEtl: null, maxReceived: "2026-12-18", maxUpdated: "2026-12-22" },
    now: new Date("2026-12-24T00:00:00Z"),
  }).due, false)
  assert.equal(authorityDueForSync({
    cursorAuthority: { freshnessKey: key, lastFullSweepAt: "2026-12-20T00:00:00Z" },
    freshness: { featureCount: 29911, maxEtl: null, maxReceived: "2026-12-18", maxUpdated: "2026-12-23" },
    now: new Date("2026-12-24T00:00:00Z"),
  }).due, true)
})

test("rotating geometry verification sample is deterministic and covers all rows across generations", () => {
  const rows = Array.from({ length: 200 }, (_, index) => npadRow(index + 1))
  const seen = new Set()
  for (let generation = 0; generation < 10; generation += 1) {
    const ids = selectGeometryVerificationIds({ attributeRows: rows, source: PLANNING_SITE_BOUNDARY_SOURCE, authorityCode: "CARLOW", generation, sampleModulo: 10 })
    assert.deepEqual(ids, selectGeometryVerificationIds({ attributeRows: rows, source: PLANNING_SITE_BOUNDARY_SOURCE, authorityCode: "CARLOW", generation, sampleModulo: 10 }))
    assert.ok(ids.length >= 5 && ids.length <= 40, `unexpected sample size ${ids.length}`)
    for (const id of ids) seen.add(id)
  }
  assert.equal(seen.size, 200, "every row should be verified once across a full rotation")
})

test("bulk geometry retrieval uses chunked requests with bounded concurrency", async () => {
  const requestedIds = []
  const fetchImpl = async (url, init) => {
    const params = requestParams(url, init)
    const ids = params.get("where").replace(/^OBJECTID IN \(/, "").replace(/\)$/, "").split(",").map(Number)
    requestedIds.push(ids.length)
    return { ok: true, status: 200, json: async () => ({ features: ids.map((id) => ({ type: "Feature", id, properties: { OBJECTID: id }, geometry: square() })) }) }
  }
  const features = await fetchBoundaryGeometriesByObjectIds(Array.from({ length: 450 }, (_, index) => index + 1), {
    chunkSize: 200, concurrency: 4, fetchImpl, sleepImpl: async () => {},
  })
  assert.equal(features.length, 450)
  assert.deepEqual(requestedIds.sort((a, b) => a - b), [50, 200, 200])
  assert.equal(features.stats.requestCount, 3)
  assert.equal(features[0].properties.OBJECTID, 1)
  assert.equal(features[449].properties.OBJECTID, 450)
})

// ---------------------------------------------------------------------------
// End-to-end sync regression harness (mocked ArcGIS + Supabase RPC + worker DB)
// ---------------------------------------------------------------------------

function createFakeWorker(initialCursor = null) {
  const state = { cursor: initialCursor, saves: 0 }
  return {
    state,
    async connect() {},
    async end() {},
    async query(sql, params = []) {
      if (/pg_database_size\(current_database\(\)\)/i.test(sql)) {
        return { rows: [{ used_bytes: String(800 * 1024 * 1024) }] }
      }
      if (/^\s*select cursor from worker_jobs/i.test(sql)) {
        return { rows: state.cursor ? [{ cursor: state.cursor }] : [] }
      }
      if (/insert into worker_jobs/i.test(sql)) {
        state.cursor = JSON.parse(params[1])
        state.saves += 1
        return { rows: [] }
      }
      return { rows: [] }
    },
  }
}

function createFakeSupabase({ applications = {}, stored = [], rpcHandler = async () => ({ data: {}, error: null }) } = {}) {
  const calls = []
  function from(table) {
    const filters = []
    const builder = {
      _limit: 1000,
      _gt: null,
      select() { return builder },
      eq(column, value) { filters.push([column, value]); return builder },
      order() { return builder },
      limit(value) { builder._limit = value; return builder },
      gt(column, value) { builder._gt = [column, value]; return builder },
      then(resolve, reject) {
        try {
          let rows = []
          if (table === "planning_applications") {
            const code = filters.find(([column]) => column === "local_authority_code")?.[1]
            rows = (applications[code] ?? []).slice()
            if (builder._gt) rows = rows.filter((row) => String(row.id) > String(builder._gt[1]))
            rows = rows.slice(0, builder._limit)
          } else if (table === "planning_site_boundaries") {
            const source = filters.find(([column]) => column === "source")?.[1]
            const code = filters.find(([column]) => column === "authority_code")?.[1]
            rows = stored.filter((row) => row.source === source && row.authority_code === code).slice()
            if (builder._gt) rows = rows.filter((row) => Number(row.source_object_id) > Number(builder._gt[1]))
            rows = rows.slice(0, builder._limit)
          }
          return Promise.resolve({ data: rows, error: null }).then(resolve, reject)
        } catch (error) {
          return Promise.reject(error).then(resolve, reject)
        }
      },
    }
    return builder
  }
  return {
    calls,
    from,
    async rpc(name, params) {
      calls.push({ name, params })
      return rpcHandler(name, params)
    },
  }
}

function createArcGisFixture({
  rows,
  applications = { CARLOW: [{ id: CARLOW_APP_ID, local_authority_code: "CARLOW", reference: "24/0001" }] },
  missingGeometryIds = new Set(),
  pageRowsOverride = null,
  countAfterSweep = null,
  geometryFor = null,
  omitFreshness = false,
} = {}) {
  const metrics = { attributePages: 0, geometryRequests: 0, geometryRequestedIds: [] }
  const fetchImpl = async (url, init) => {
    const params = requestParams(url, init)
    const where = params.get("where") ?? ""
    if (params.get("groupByFieldsForStatistics")) {
      return {
        ok: true, status: 200,
        json: async () => ({
          features: omitFreshness ? [] : [{
            attributes: {
              PlanningAuthority: CARLOW_NAME, feature_count: rows.length,
              max_etl: Date.UTC(2026, 11, 22), min_etl: Date.UTC(2026, 11, 22),
              max_received: Date.UTC(2024, 4, 1), min_received: Date.UTC(2024, 4, 1),
            },
          }],
        }),
      }
    }
    if (params.get("returnCountOnly") === "true") {
      const count = countAfterSweep && metrics.attributePages > 0 ? countAfterSweep : rows.length
      return { ok: true, status: 200, json: async () => ({ count }) }
    }
    if (params.get("returnGeometry") === "false" && params.get("resultOffset") !== null) {
      metrics.attributePages += 1
      const offset = Number(params.get("resultOffset"))
      const requested = Number(params.get("resultRecordCount"))
      const pageRows = pageRowsOverride ? pageRowsOverride(offset, requested, rows) : rows.slice(offset, offset + requested)
      return { ok: true, status: 200, json: async () => ({ features: pageRows.map((attributes) => ({ attributes })) }) }
    }
    if (params.get("f") === "geojson") {
      const ids = (where.match(/\d+/g) ?? []).map(Number)
      metrics.geometryRequests += 1
      metrics.geometryRequestedIds.push(...ids)
      const features = ids.filter((id) => !missingGeometryIds.has(id)).map((id) => ({
        type: "Feature", id,
        properties: { ...(rows.find((row) => Number(row.OBJECTID) === id) ?? {}), OBJECTID: id },
        geometry: geometryFor ? geometryFor(id) : square(id * 0.0001),
      }))
      return { ok: true, status: 200, json: async () => ({ features }) }
    }
    return { ok: true, status: 200, json: async () => ({ features: [] }) }
  }
  return { fetchImpl, metrics, applications }
}

async function runSyncScenario({ rows, stored = [], rpcHandler, pageRowsOverride, missingGeometryIds, countAfterSweep, geometryFor, args = [], applications, cursor = null, omitFreshness = false }) {
  const options = parseBoundarySyncArgs(["--apply", "--authority", "CARLOW", ...args])
  const supabase = createFakeSupabase({ applications: applications ?? { CARLOW: [{ id: CARLOW_APP_ID, local_authority_code: "CARLOW", reference: "24/0001" }] }, stored, rpcHandler })
  const worker = createFakeWorker(cursor)
  const arcgis = createArcGisFixture({ rows, applications, pageRowsOverride, countAfterSweep, missingGeometryIds, geometryFor, omitFreshness })
  const logs = []
  const result = await runBoundarySync({
    options,
    env: { WORKER_DATABASE_URL: "postgres://fake", NEXT_PUBLIC_SUPABASE_URL: "https://fake.supabase.co" },
    supabase, workerClient: worker, fetchImpl: arcgis.fetchImpl, sleepImpl: async () => {},
    now: new Date("2026-12-24T12:00:00Z"),
    log: (line) => logs.push(String(line)), logWarn: (line) => logs.push(String(line)),
  })
  return { result, supabase, worker, arcgis, logs, rpcCalls: supabase.calls.filter((call) => call.name.startsWith("openlist_")) }
}

const successRpc = async (name) => {
  if (name === "openlist_planning_site_boundaries_apply") {
    return { data: { inserted: 1, updated: 0, unchanged: 0, rejected: 0, quarantined: 0, deactivated: 0, rejectedRows: [] }, error: null }
  }
  if (name === "openlist_planning_site_boundaries_rematch") return { data: 0, error: null }
  return { data: {}, error: null }
}

test("E2E: missing freshness row marks authority incomplete and never reports completed", async () => {
  const rows = [npadRow(1)]
  const stored = [{ source: PLANNING_SITE_BOUNDARY_SOURCE, source_object_id: 1, source_signature: "old", is_active: true, match_status: "matched", matched_application_id: CARLOW_APP_ID, match_method: "exact_reference", application_number: "24/0001" }]
  const scenario = await runSyncScenario({ rows, stored, rpcHandler: successRpc, omitFreshness: true })
  assert.equal(scenario.result.status, "in_progress")
  assert.equal(scenario.result.counters.incompleteAuthorities, 1)
  assert.equal(scenario.result.counters.skippedAuthorities, 0)
  assert.equal(scenario.worker.state.cursor.status, "in_progress")
  assert.equal(scenario.worker.state.cursor.authorities.CARLOW.incomplete, true)
  assert.equal(scenario.worker.state.cursor.authorities.CARLOW.incompleteReason, "missing_freshness")
  assert.match(scenario.worker.state.cursor.authorities.CARLOW.incompleteIssues[0], /^missing_freshness:/)
  assert.equal(scenario.rpcCalls.length, 0, "missing freshness never applies, refreshes status or deactivates rows")
  assert.equal(scenario.worker.state.cursor.partial.stoppedReason, "incomplete_authority")
})

test("E2E: incomplete snapshot never deactivates stored rows and never marks the job completed", async () => {
  const rows = [npadRow(1), npadRow(2), npadRow(3)]
  const stored = [{ source: PLANNING_SITE_BOUNDARY_SOURCE, authority_code: "CARLOW", source_object_id: 1, source_signature: "old", is_active: true }]
  // Page 1 returns only 1 row (short) and the count shifts after the sweep.
  const scenario = await runSyncScenario({
    rows, stored, args: ["--full"], countAfterSweep: 4,
    pageRowsOverride: () => rows.slice(0, 1),
    rpcHandler: successRpc,
  })
  assert.equal(scenario.result.status, "in_progress")
  assert.equal(scenario.result.counters.incompleteSnapshots, 1)
  assert.equal(scenario.worker.state.cursor.status, "in_progress")
  assert.equal(scenario.worker.state.cursor.authorities.CARLOW.incomplete, true)
  assert.equal(scenario.worker.state.cursor.authorities.CARLOW.incompleteReason, "snapshot_incomplete")
  assert.equal(scenario.rpcCalls.length, 0, "no apply/deactivate/refresh RPC may run for an incomplete snapshot")
})

test("E2E: database-rejected rows do not advance the checkpoint or deactivate other rows", async () => {
  const rows = [npadRow(1)]
  const stored = [
    { source: PLANNING_SITE_BOUNDARY_SOURCE, authority_code: "CARLOW", source_object_id: 1, source_signature: "old", is_active: true },
    { source: PLANNING_SITE_BOUNDARY_SOURCE, authority_code: "CARLOW", source_object_id: 99, source_signature: "old", is_active: true },
  ]
  const rpcHandler = async (name) => {
    if (name === "openlist_planning_site_boundaries_apply") {
      return { data: { inserted: 0, updated: 0, unchanged: 0, rejected: 1, quarantined: 0, deactivated: 1, rejectedRows: [{ sourceObjectId: 1, reason: "invalid_source_geometry" }] }, error: null }
    }
    return successRpc(name)
  }
  const scenario = await runSyncScenario({ rows, stored, args: ["--full"], rpcHandler })
  assert.equal(scenario.result.status, "in_progress")
  assert.equal(scenario.result.counters.rejectedByDatabase, 1)
  assert.equal(scenario.worker.state.cursor.status, "in_progress")
  assert.equal(scenario.worker.state.cursor.authorities.CARLOW.incomplete, true)
  assert.equal(scenario.worker.state.cursor.authorities.CARLOW.incompleteReason, "database_rejected")
  assert.deepEqual(scenario.rpcCalls.map((call) => call.name), ["openlist_planning_site_boundaries_apply"])
  assert.equal(scenario.worker.state.cursor.authorities.CARLOW.etlDate, undefined, "previous freshness checkpoint must not be advanced")
})

test("E2E: max-batches is a hard limit and stops mid-authority without completing the authority", async () => {
  const rows = [npadRow(1), npadRow(2), npadRow(3), npadRow(4), npadRow(5)]
  // batchSize 2, maxBatches 4 => 3 reserved for finalization, only 1 apply batch (2 rows) may run.
  const scenario = await runSyncScenario({
    rows, stored: [], args: ["--full", "--batch-size", "2", "--max-batches", "4"],
    rpcHandler: async (name, params) => {
      if (name === "openlist_planning_site_boundaries_apply") {
        return { data: { inserted: params.p_rows.length, updated: 0, unchanged: 0, rejected: 0, quarantined: 0, deactivated: 0, rejectedRows: [] }, error: null }
      }
      return successRpc(name)
    },
  })
  const applyCalls = scenario.rpcCalls.filter((call) => call.name === "openlist_planning_site_boundaries_apply")
  assert.equal(applyCalls.length, 1)
  assert.equal(applyCalls[0].params.p_rows.length, 2)
  assert.equal(scenario.result.counters.batches, 1)
  assert.equal(scenario.result.status, "in_progress")
  assert.equal(scenario.worker.state.cursor.status, "in_progress")
  assert.equal(scenario.worker.state.cursor.authorities.CARLOW.incompleteReason, "batch_budget")
  assert.ok(scenario.result.counters.geometryFetched <= 2, "geometry must not be fetched for rows beyond the hard processing budget")
})

test("E2E: missing geometry leaves the authority incomplete and never triggers source deactivation", async () => {
  const rows = [npadRow(1), npadRow(2)]
  const stored = [
    { source: PLANNING_SITE_BOUNDARY_SOURCE, authority_code: "CARLOW", source_object_id: 1, source_signature: "old", is_active: true },
    { source: PLANNING_SITE_BOUNDARY_SOURCE, authority_code: "CARLOW", source_object_id: 99, source_signature: "old", is_active: true },
  ]
  const scenario = await runSyncScenario({ rows, stored, args: ["--full"], missingGeometryIds: new Set([2]), rpcHandler: successRpc })
  assert.equal(scenario.result.status, "in_progress")
  assert.equal(scenario.worker.state.cursor.authorities.CARLOW.incomplete, true)
  assert.equal(scenario.worker.state.cursor.authorities.CARLOW.incompleteReason, "missing_geometry")
  assert.equal(scenario.rpcCalls.some((call) => call.name === "openlist_planning_site_boundaries_set_active"), false)
  assert.equal(scenario.rpcCalls.some((call) => call.name === "openlist_planning_site_boundary_authority_refresh"), false)
  // The returned valid row may still be applied, but the checkpoint does not advance.
  assert.equal(scenario.rpcCalls.filter((call) => call.name === "openlist_planning_site_boundaries_apply").length, 1)
})

test("E2E: a previously valid boundary that becomes invalid is applied as quarantine and deactivated by the RPC", async () => {
  const rows = [npadRow(1)]
  const stored = [{ source: PLANNING_SITE_BOUNDARY_SOURCE, authority_code: "CARLOW", source_object_id: 1, source_signature: "old", is_active: true }]
  const scenario = await runSyncScenario({
    rows, stored, args: ["--full"], geometryFor: () => bowTie,
    rpcHandler: async (name, params) => {
      if (name === "openlist_planning_site_boundaries_apply") {
        assert.deepEqual(params.p_rows, [])
        assert.equal(params.p_quarantine.length, 1)
        assert.equal(params.p_quarantine[0].source_object_id, 1)
        assert.equal(params.p_quarantine[0].reason_code, "self_intersecting_ring")
        return { data: { inserted: 0, updated: 0, unchanged: 0, rejected: 0, quarantined: 1, deactivated: 1, rejectedRows: [] }, error: null }
      }
      return successRpc(name)
    },
  })
  assert.equal(scenario.result.counters.invalidGeometryRows, 1)
  assert.equal(scenario.result.counters.quarantinedRows, 1)
  assert.equal(scenario.result.counters.deactivatedByQuarantineRows, 1)
  assert.equal(scenario.result.status, "completed")
  assert.equal(scenario.worker.state.cursor.authorities.CARLOW.incomplete, false)
  assert.ok(scenario.worker.state.cursor.authorities.CARLOW.freshnessKey)
})

test("E2E: successful full sync completes and rotates the geometry verification generation", async () => {
  const rows = [npadRow(1), npadRow(2)]
  const scenario = await runSyncScenario({ rows, stored: [], args: ["--full"], rpcHandler: successRpc })
  assert.equal(scenario.result.status, "completed")
  assert.equal(scenario.result.counters.authoritiesCompleted, 1)
  assert.equal(scenario.worker.state.cursor.status, "completed")
  assert.equal(scenario.worker.state.cursor.authorities.CARLOW.incomplete, false)
  assert.equal(scenario.worker.state.cursor.authorities.CARLOW.geometryVerificationGeneration, 1)
  assert.ok(scenario.worker.state.cursor.authorities.CARLOW.freshnessKey.includes("2|"))
  assert.ok(scenario.result.counters.geometryFetched === 2)
})
