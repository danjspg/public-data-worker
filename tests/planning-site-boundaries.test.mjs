import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"

import {
  arcgisBoundaryAttributeSignature,
  createApplicationReferenceIndex,
  matchApplicationReference,
  planningBoundaryAuthorityCode,
  planningBoundaryReferenceKey,
  validateBoundaryGeometry,
} from "../src/planning-site-boundary.mjs"
import {
  authorityDueForSync,
  buildBoundaryRecord,
  deduplicateBoundaryRecords,
  diffAuthoritySourceState,
  freshnessByAuthority,
  toApplyPayloadRow,
} from "../src/planning-site-boundaries-lib.mjs"
import { buildCoverageReport } from "../src/planning-site-boundaries-audit.mjs"
import {
  ArcGisRequestError,
  boundaryAttributeQueryUrl,
  fetchAllBoundaryAttributes,
  fetchArcGisJson,
  fetchBoundaryGeometriesByObjectIds,
} from "../src/planning-site-boundaries-source.mjs"
import { summariseOverlapCandidates } from "../src/planning-site-boundaries-overlap-audit.mjs"
import { normaliseBoundaryCliArgs } from "../src/planning-site-boundaries-sync.mjs"

const square = (west = -6.3, south = 53.3, size = 0.0015) => ({
  type: "Polygon",
  coordinates: [[
    [west, south],
    [west + size, south],
    [west + size, south + size],
    [west, south + size],
    [west, south],
  ]],
})

const attributes = (overrides = {}) => ({
  OBJECTID: 101,
  PlanningAuthority: "Cork County Council",
  ApplicationNumber: "24/6418",
  ReceivedDate: Date.UTC(2024, 4, 1),
  ETL_DATE: Date.UTC(2026, 11, 22),
  AreaofSite: 1.2,
  Shape__Area: 1234.5,
  Shape__Length: 150.5,
  SiteId: "SITE-1",
  ApplicationStatus: "Registered",
  ApplicationType: "Permission",
  Decision: "",
  LinkAppDetails: "",
  ...overrides,
})

test("shared boundary module stays byte-identical with the OpenList copy", () => {
  const text = readFileSync(new URL("../src/planning-site-boundary.mjs", import.meta.url), "utf8").replace(/\r\n/g, "\n")
  assert.equal(
    createHash("sha256").update(text).digest("hex"),
    "d68913c5a1a50645839f3f33c5008df849400daba2b38aa04a225be6e37a6363"
  )
})

test("shared boundary lib parity: authority mapping, reference keys and validation", () => {
  assert.equal(planningBoundaryAuthorityCode("Dublin City Council"), "DUBLINCITY")
  assert.equal(planningBoundaryReferenceKey(" 12 / 34 "), "12/34")
  const valid = validateBoundaryGeometry(square())
  assert.equal(valid.valid, true)
  assert.equal(validateBoundaryGeometry(square(10, 45, 0.01)).valid, false)
})

test("builds a valid matched apply row with separate source and display geometry", () => {
  const index = createApplicationReferenceIndex([{ id: "app-1", local_authority_code: "CORKCOCO", reference: "24/6418" }])
  const built = buildBoundaryRecord({ attributes: attributes(), geometry: square(), applicationIndex: index })
  assert.equal(built.quarantine, null)
  assert.ok(built.row)
  assert.equal(built.row.authority_code, "CORKCOCO")
  assert.equal(built.row.reference_key, "24/6418")
  assert.equal(built.row.source_geometry.type, "MultiPolygon")
  assert.equal(built.row.display_geometry.type, "MultiPolygon")
  assert.notEqual(built.row.source_geometry, built.row.display_geometry)
  assert.equal(built.row.match_status, "matched")
  assert.equal(built.row.match_method, "exact_reference")
  assert.equal(built.row.matched_application_id, "app-1")
  assert.equal(built.row.source_received_date, "2024-05-01")
  assert.equal(built.row.source_etl_date, "2026-12-22")
  assert.equal(built.row.source_area_value, 1.2)
  assert.equal(built.row.geometry_hash.length, 64)
  assert.equal(built.row.validation_status, "valid")
  const payload = toApplyPayloadRow(built.row)
  assert.equal(payload.source_geometry.type, "MultiPolygon")
  assert.equal(payload.display_geometry.type, "MultiPolygon")
  assert.equal(payload.matched_application_id, "app-1")
})

test("quarantines invalid geometry and unknown authorities without fabricating rows", () => {
  const index = createApplicationReferenceIndex([])
  const bowTie = { type: "Polygon", coordinates: [[[-6.3, 53.3], [-6.29, 53.31], [-6.3, 53.31], [-6.29, 53.3], [-6.3, 53.3]]] }
  const invalid = buildBoundaryRecord({ attributes: attributes(), geometry: bowTie, applicationIndex: index })
  assert.equal(invalid.row, null)
  assert.equal(invalid.quarantine.reason_code, "self_intersecting_ring")
  assert.equal(invalid.quarantine.source_object_id, 101)
  assert.ok(invalid.quarantine.raw_geometry)

  const outside = buildBoundaryRecord({ attributes: attributes(), geometry: square(10, 45, 0.01), applicationIndex: index })
  assert.equal(outside.row, null)
  assert.equal(outside.quarantine.reason_code, "outside_ireland")

  const unknown = buildBoundaryRecord({ attributes: attributes({ PlanningAuthority: "Atlantis Council" }), geometry: square(), applicationIndex: index })
  assert.equal(unknown.row, null)
  assert.equal(unknown.quarantine.reason_code, "unknown_authority")

  const missingRef = buildBoundaryRecord({ attributes: attributes({ ApplicationNumber: "  " }), geometry: square(), applicationIndex: index })
  assert.equal(missingRef.row, null)
  assert.equal(missingRef.quarantine.reason_code, "missing_reference")
})

test("ambiguous and unmatched references never attach an application", () => {
  const ambiguousIndex = createApplicationReferenceIndex([
    { id: "app-1", local_authority_code: "KERRY", reference: "12-34" },
    { id: "app-2", local_authority_code: "KERRY", reference: "12–34" },
  ])
  const ambiguous = buildBoundaryRecord({
    attributes: attributes({ PlanningAuthority: "Kerry County Council", ApplicationNumber: "12-34" }),
    geometry: square(), applicationIndex: ambiguousIndex,
  })
  assert.ok(ambiguous.row)
  assert.equal(ambiguous.row.match_status, "ambiguous")
  assert.equal(ambiguous.row.matched_application_id, null)
  assert.equal(ambiguous.row.match_method, null)

  const unmatched = buildBoundaryRecord({ attributes: attributes({ ApplicationNumber: "99/9999" }), geometry: square(), applicationIndex: ambiguousIndex })
  assert.equal(unmatched.row.match_status, "unmatched")
  assert.equal(unmatched.row.matched_application_id, null)

  const canonicalIndex = createApplicationReferenceIndex([{ id: "app-3", local_authority_code: "KILDARE", reference: "12 / 34" }])
  const canonical = buildBoundaryRecord({ attributes: attributes({ PlanningAuthority: "Kildare County Council", ApplicationNumber: "12/34" }), geometry: square(), applicationIndex: canonicalIndex })
  assert.equal(canonical.row.match_status, "matched")
  assert.equal(canonical.row.match_method, "normalised_reference")
  assert.equal(matchApplicationReference(canonicalIndex, "KILDARE", "12/34").applicationId, "app-3")
})

test("deduplicates identical geometry per application deterministically", () => {
  const index = createApplicationReferenceIndex([{ id: "app-1", local_authority_code: "CORKCOCO", reference: "24/6418" }])
  const low = buildBoundaryRecord({ attributes: attributes({ OBJECTID: 5 }), geometry: square(), applicationIndex: index })
  const high = buildBoundaryRecord({ attributes: attributes({ OBJECTID: 9 }), geometry: square(), applicationIndex: index })
  const distinct = buildBoundaryRecord({ attributes: attributes({ OBJECTID: 12 }), geometry: square(-6.2, 53.2, 0.001), applicationIndex: index })
  const deduped = deduplicateBoundaryRecords([high, distinct, low])
  assert.equal(deduped.records.filter((record) => record.row).length, 2)
  assert.deepEqual(deduped.records.filter((record) => record.row).map((record) => record.row.source_object_id).sort((a, b) => a - b), [5, 12])
  assert.equal(deduped.duplicates.length, 1)
  assert.equal(deduped.duplicates[0].quarantine.source_object_id, 9)
  assert.equal(deduped.duplicates[0].quarantine.reason_code, "duplicate_geometry")
})

test("diff detects new, changed, reactivated, removed and unchanged source rows", () => {
  const rows = [
    attributes({ OBJECTID: 1 }),
    attributes({ OBJECTID: 2, Shape__Area: 2222.5 }),
    attributes({ OBJECTID: 3 }),
    attributes({ OBJECTID: 4, ApplicationNumber: "24/7000" }),
  ]
  const stored = [
    { source_object_id: 2, source_signature: arcgisBoundaryAttributeSignature(attributes({ OBJECTID: 2 })), is_active: true },
    { source_object_id: 3, source_signature: arcgisBoundaryAttributeSignature(attributes({ OBJECTID: 3 })), is_active: false },
    { source_object_id: 4, source_signature: arcgisBoundaryAttributeSignature(attributes({ OBJECTID: 4, ApplicationNumber: "24/7000" })), is_active: true },
    { source_object_id: 5, source_signature: "old", is_active: true },
    { source_object_id: 6, source_signature: "old", is_active: false },
  ]
  const diff = diffAuthoritySourceState({ attributeRows: rows, storedRows: stored })
  assert.equal(diff.sourceRowCount, 4)
  assert.deepEqual(diff.newIds, [1])
  assert.deepEqual(diff.changedAttributeIds, [2])
  assert.deepEqual(diff.reactivatedIds, [3])
  assert.deepEqual(diff.changedIds.sort((a, b) => a - b), [1, 2, 3])
  assert.deepEqual(diff.removedActiveIds, [5])
  assert.equal(diff.unchangedCount, 1)

  // A publication-wide ETL_DATE stamp change must not mark rows changed.
  const republished = diffAuthoritySourceState({
    attributeRows: rows.map((row) => ({ ...row, ETL_DATE: Date.UTC(2027, 0, 1) })),
    storedRows: [
      { source_object_id: 1, source_signature: arcgisBoundaryAttributeSignature(attributes({ OBJECTID: 1 })), is_active: true },
      { source_object_id: 2, source_signature: arcgisBoundaryAttributeSignature(attributes({ OBJECTID: 2, Shape__Area: 2222.5 })), is_active: true },
      { source_object_id: 3, source_signature: arcgisBoundaryAttributeSignature(attributes({ OBJECTID: 3 })), is_active: true },
      { source_object_id: 4, source_signature: arcgisBoundaryAttributeSignature(attributes({ OBJECTID: 4, ApplicationNumber: "24/7000" })), is_active: true },
    ],
  })
  assert.equal(republished.changedIds.length, 0)
  assert.equal(republished.removedActiveIds.length, 0)
  assert.equal(republished.unchangedCount, 4)
})

test("incremental authority scheduling skips unchanged feeds and forces periodic sweeps", () => {
  const now = new Date("2026-12-24T12:00:00Z")
  const freshness = { featureCount: 100, maxEtl: "2026-12-22" }
  const freshState = { etlDate: "2026-12-22", featureCount: 100, lastFullSweepAt: "2026-12-20T12:00:00Z" }
  assert.equal(authorityDueForSync({ cursorAuthority: null, freshness, now }).reason, "never_synced")
  assert.equal(authorityDueForSync({ cursorAuthority: freshState, freshness, now }).due, false)
  assert.equal(authorityDueForSync({ cursorAuthority: freshState, freshness: { ...freshness, maxEtl: "2026-12-23" }, now }).reason, "source_changed")
  assert.equal(authorityDueForSync({ cursorAuthority: freshState, freshness: { ...freshness, featureCount: 101 }, now }).reason, "source_changed")
  assert.equal(authorityDueForSync({ cursorAuthority: freshState, freshness, now, forceFull: true }).reason, "forced_full")
  assert.equal(authorityDueForSync({ cursorAuthority: freshState, freshness, now: new Date("2027-01-10T12:00:00Z") }).reason, "full_sweep_due")
  assert.equal(authorityDueForSync({ cursorAuthority: { ...freshState, incomplete: true }, freshness, now }).reason, "previous_incomplete")
})

test("normalises grouped ArcGIS freshness rows without guessing unknown authorities", () => {
  const { byAuthority, unknown } = freshnessByAuthority([
    { PlanningAuthority: "Cork County Council", feature_count: 10, max_etl: Date.UTC(2026, 11, 22), max_received: Date.UTC(2026, 11, 1) },
    { PlanningAuthority: "Nowhere Council", feature_count: 2, max_etl: Date.UTC(2026, 11, 22) },
  ])
  assert.deepEqual(unknown, ["Nowhere Council"])
  assert.equal(byAuthority.get("CORKCOCO").sourceName, "Cork County Council")
  assert.equal(byAuthority.get("CORKCOCO").maxEtl, "2026-12-22")
})

test("coverage report quantifies matched, unmatched and ambiguous boundaries by authority and year", () => {
  const polygonRows = [
    attributes({ OBJECTID: 1, ApplicationNumber: "24/6418" }),
    attributes({ OBJECTID: 2, ApplicationNumber: "24/6419" }),
    attributes({ OBJECTID: 3, ApplicationNumber: " 24/6418 " }), // duplicate reference -> same application
    attributes({ OBJECTID: 4, ApplicationNumber: "99/0001" }), // not in OpenList
    attributes({ OBJECTID: 5, PlanningAuthority: "Kerry County Council", ApplicationNumber: "12-34" }),
  ]
  const applications = [
    { id: "a1", local_authority_code: "CORKCOCO", reference: "24/6418", registration_date: "2024-05-02" },
    { id: "a2", local_authority_code: "CORKCOCO", reference: "24/6419", registration_date: "2024-06-02" },
    { id: "a3", local_authority_code: "CORKCOCO", reference: "24/9999", registration_date: "2024-07-02" },
    { id: "b1", local_authority_code: "KERRY", reference: "12-34", registration_date: "2025-01-10" },
    { id: "b2", local_authority_code: "KERRY", reference: "12–34", registration_date: "2025-01-11" },
    { id: "legacy", local_authority_code: "DUBLINCC", reference: "1/2", registration_date: "2010-01-01" },
  ]
  const report = buildCoverageReport({ polygonRows, applications })
  assert.equal(report.totals.polygons, 5)
  assert.equal(report.totals.matchedPolygons, 3)
  assert.equal(report.totals.unmatchedPolygons, 1)
  assert.equal(report.totals.ambiguousPolygons, 1)
  assert.equal(report.totals.matchedApplications, 2)
  assert.equal(report.totals.openListApplications, 5)
  assert.equal(report.totals.applicationCoveragePct, 40)
  assert.equal(report.totals.unknownApplicationAuthorities.DUBLINCC, 1)
  const cork = report.authorities.find((row) => row.code === "CORKCOCO")
  assert.equal(cork.openListApplications, 3)
  assert.equal(cork.matchedApplications, 2)
  assert.equal(cork.matchedApplicationsByYear["2024"], 2)
  assert.equal(cork.polygons, 4)
  assert.equal(cork.matchedPolygons, 3)
  assert.equal(cork.unmatchedPolygons, 1)
  assert.equal(cork.multipartMatchedApplications, 1)
  const kerry = report.authorities.find((row) => row.code === "KERRY")
  assert.equal(kerry.ambiguousPolygons, 1)
  assert.equal(kerry.matchedApplications, 0)
})

test("ArcGIS attribute query is bounded, paged and retries transient failures", async () => {
  const urls = []
  let calls = 0
  const fetchImpl = async (url) => {
    calls += 1
    urls.push(String(url))
    if (calls === 1) {
      return { ok: false, status: 503, json: async () => ({}) }
    }
    if (String(url).includes("returnCountOnly=true")) {
      return { ok: true, status: 200, json: async () => ({ count: 3 }) }
    }
    const offset = Number(new URL(url).searchParams.get("resultOffset"))
    const rows = offset === 0 ? [{ OBJECTID: 1 }, { OBJECTID: 2 }] : [{ OBJECTID: 3 }]
    return { ok: true, status: 200, json: async () => ({ features: rows.map((row) => ({ attributes: row })) }) }
  }
  const result = await fetchAllBoundaryAttributes({ fetchImpl, sleepImpl: async () => {}, pageSize: 2, concurrency: 1 })
  assert.equal(result.total, 3)
  assert.deepEqual(result.rows.map((row) => row.OBJECTID), [1, 2, 3])
  assert.ok(urls.some((url) => url.includes("resultOffset=0")))
  assert.ok(urls.some((url) => url.includes("resultOffset=2")))
  assert.ok(urls.some((url) => url.includes("returnGeometry=false")))
  assert.ok(urls.every((url) => url.includes("services.arcgis.com/NzlPQPKn5QF9v2US")))

  const attributeUrl = boundaryAttributeQueryUrl({ offset: 2000, pageSize: 2000 })
  assert.ok(attributeUrl.includes("resultOffset=2000"))
  assert.ok(attributeUrl.includes("PlanningAuthority"))
  assert.ok(attributeUrl.includes("ApplicationNumber"))
})

test("ArcGIS geometry fetch requests only the supplied OBJECTIDs and raw GeoJSON", async () => {
  const requests = []
  const fetchImpl = async (url) => {
    requests.push(new URL(url))
    return { ok: true, status: 200, json: async () => ({ features: [{ type: "Feature", id: 7, properties: { OBJECTID: 7 }, geometry: square() }] }) }
  }
  const features = await fetchBoundaryGeometriesByObjectIds([7, 8, 7, 0, -1], { fetchImpl, sleepImpl: async () => {}, chunkSize: 25 })
  assert.equal(features.length, 1)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].searchParams.get("where"), "OBJECTID IN (7,8)")
  assert.equal(requests[0].searchParams.get("f"), "geojson")
  assert.equal(requests[0].searchParams.get("outSR"), "4326")
  assert.equal(requests[0].searchParams.get("returnGeometry"), "true")
})

test("sync CLI accepts both --key=value and --key value forms", () => {
  assert.deepEqual(
    normaliseBoundaryCliArgs(["--limit=250", "--authority=CORKCOCO,KILDARE", "--apply", "--full", "--batch-size", "50"]),
    ["--limit", "250", "--authority", "CORKCOCO,KILDARE", "--apply", "--full", "--batch-size", "50"]
  )
})

test("overlap evidence summary classifies candidates separately from existing relationships", () => {
  const summary = summariseOverlapCandidates([
    { overlap_ratio_smaller: 0.92, iou: 0.85, date_gap_days: 30, evidence_classification: "spatial_overlap_only_candidate", existing_relation_type: null },
    { overlap_ratio_smaller: 0.55, iou: 0.4, date_gap_days: 400, evidence_classification: "existing_relationship_spatial_support", existing_relation_type: "amendment" },
    { overlap_ratio_smaller: 0.2, iou: 0.1, date_gap_days: 1500, evidence_classification: "spatial_overlap_only_candidate", existing_relation_type: null },
  ])
  assert.equal(summary.pairs, 3)
  assert.equal(summary.existingRelationshipSupported, 1)
  assert.equal(summary.overlapOnlyCandidates, 2)
  assert.equal(summary.nearIdenticalPairs, 1)
  assert.equal(summary.highOverlapPairs, 2)
  assert.equal(summary.byClassification.spatial_overlap_only_candidate, 2)
  assert.equal(summary.byExistingRelation.amendment, 1)
  assert.equal(summary.overlapRatioSmaller.max, 0.92)
})

test("ArcGIS client fails closed on non-retryable API errors and redacts nothing sensitive", async () => {
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ error: { code: 400, message: "Invalid query" } }) })
  await assert.rejects(
    fetchArcGisJson("https://example.test/query", { fetchImpl, sleepImpl: async () => {}, attempts: 3 }),
    (error) => error instanceof ArcGisRequestError && /Invalid query/.test(error.message) && error.retryable === false
  )
})

test("ArcGIS client retries known transient ArcGIS 400 responses before succeeding", async () => {
  const transientResponses = [
    {
      ok: true,
      status: 200,
      json: async () => ({ error: { code: 400, message: "", details: ["Unable to perform query. Please check your parameters."] } }),
    },
    {
      ok: false,
      status: 400,
      text: async () => '[{"code":400,"message":"","details":["Unable to perform query. Please check your parameters."]}]',
    },
    {
      ok: false,
      status: 400,
      text: async () => 'Bad Request',
    },
  ]
  for (const transient of transientResponses) {
    let calls = 0
    const waits = []
    const fetchImpl = async () => {
      calls += 1
      if (calls === 1) return transient
      return { ok: true, status: 200, json: async () => ({ features: [{ attributes: { OBJECTID: 1 } }] }) }
    }
    const data = await fetchArcGisJson("https://example.test/query", { fetchImpl, sleepImpl: async (ms) => { waits.push(ms) }, attempts: 3, baseDelayMs: 10 })
    assert.equal(data.features.length, 1)
    assert.equal(calls, 2)
    assert.equal(waits.length, 1)
  }
})
