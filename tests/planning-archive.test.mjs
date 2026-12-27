import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import test from "node:test"

import {
  PLANNING_ARCHIVE,
  planningArchiveApasPermitted,
  planningArchiveGeneration,
  planningArchivePolicy,
} from "../src/planning-archive/config.mjs"
import {
  compactPlanningArchiveProperties,
  featureRowFingerprint,
  sourceShort,
  toTippecanoeFeature,
} from "../src/planning-archive/schema.mjs"
import {
  checkPlanningArchiveRefresh,
  countAllowedAuthorities,
  createPlanningArchiveSource,
} from "../src/planning-archive/source.mjs"
import { exportPlanningArchiveNdjson } from "../src/planning-archive/build.mjs"
import { preparePlanningArchivePublish } from "../src/planning-archive/prepare-publish.mjs"

const workflow = await readFile(new URL("../.github/workflows/planning-map-archive.yml", import.meta.url), "utf8")
const docs = await readFile(new URL("../docs/PLANNING_MAP_ARCHIVE.md", import.meta.url), "utf8")

function row(overrides = {}) {
  return {
    application_id: "00000000-0000-4000-8000-000000000001",
    reference: "25/4466",
    location: "Myrtleville",
    registration_date: "2025-10-01",
    order_date: "2025-10-01",
    authority_code: "CORKCOCO",
    source: "npad_planning_application_sites",
    source_priority: 2,
    boundary_count: 1,
    area_m2: 2879.18,
    geometry_hash: "2dfab6f309745685",
    geometry: { type: "MultiPolygon", coordinates: [[[[-8.3, 51.78], [-8.29, 51.78], [-8.29, 51.79], [-8.3, 51.78]]]] },
    source_updated_at: "2026-12-20T10:00:00.000Z",
    match_updated_at: "2026-12-20T10:00:00.000Z",
    ...overrides,
  }
}

function archiveRecord(kind, generation, date = "2026-12-27") {
  const filename = kind === "overlay" ? PLANNING_ARCHIVE.overlayArchiveFilename : PLANNING_ARCHIVE.baseArchiveFilename
  return {
    generation,
    archiveKey: `${PLANNING_ARCHIVE.generationPrefix}${generation}/${filename}`,
    archive: { filename, bytes: kind === "overlay" ? 5000 : 200000, sha256: "a".repeat(64), tileType: 1, featureCount: 10 },
  }
}

test("planning archive policy defaults to licensed NPAD only and gates Cork City APAS", () => {
  assert.equal(planningArchiveApasPermitted({}), false)
  assert.equal(planningArchiveApasPermitted({ PLANNING_ARCHIVE_APAS_PERMITTED: "true" }), false)
  assert.equal(planningArchiveApasPermitted({ PLANNING_ARCHIVE_APAS_PERMITTED: "true", PLANNING_ARCHIVE_APAS_PERMISSION_EVIDENCE: "short" }), false)
  assert.equal(planningArchiveApasPermitted({ PLANNING_ARCHIVE_APAS_PERMITTED: "true", PLANNING_ARCHIVE_APAS_PERMISSION_EVIDENCE: "written-permission-2026-12-27" }), true)
  const gated = planningArchivePolicy({})
  assert.deepEqual(gated.archivedSources, ["npad_planning_application_sites"])
  assert.deepEqual(gated.excludedAuthorities, ["CORKCITY"])
  assert.deepEqual(gated.legacyOnlyAuthorities, ["CORKCITY"])
  assert.deepEqual(gated.legacyOnlyBounds, PLANNING_ARCHIVE.legacyOnlyBoundsWhenGated)
  const permitted = planningArchivePolicy({
    PLANNING_ARCHIVE_APAS_PERMITTED: "true",
    PLANNING_ARCHIVE_APAS_PERMISSION_EVIDENCE: "written-permission-2026-12-27",
  })
  assert.deepEqual(permitted.archivedSources, ["npad_planning_application_sites", "corkcity_apas_arcgis"])
  assert.deepEqual(permitted.excludedAuthorities, [])
  assert.equal(permitted.legacyOnlyBounds, null)
  assert.deepEqual(permitted.legacyOnlyAuthorities, [])
  assert.equal(countAllowedAuthorities({ CORKCITY: 5, CORKCOCO: 4, DUBLINCITY: 6 }, gated), 10)
  assert.equal(countAllowedAuthorities({ CORKCITY: 5, CORKCOCO: 4, DUBLINCITY: 6 }, permitted), 15)
})

test("compact archive properties are stable and cover every required feature key", () => {
  const props = compactPlanningArchiveProperties(row())
  assert.deepEqual(props, {
    i: "00000000-0000-4000-8000-000000000001",
    h: "2dfab6f309745685",
    m: 2879.18,
    n: 1,
    a: "CORKCOCO",
    s: "npad",
  })
  assert.equal(sourceShort("npad_planning_application_sites"), "npad")
  assert.equal(sourceShort("corkcity_apas_arcgis"), "apas")
  const feature = toTippecanoeFeature(row())
  assert.equal(feature.type, "Feature")
  assert.equal(feature.properties.i, props.i)
  assert.equal(feature.properties.h, props.h)
  assert.match(featureRowFingerprint(row()), /00000000-0000-4000-8000-000000000001\|2dfab6f309745685\|2879\.18/)
  assert.throws(() => compactPlanningArchiveProperties(row({ geometry_hash: "bad" })), /invalid_geometry_hash/)
  assert.throws(() => compactPlanningArchiveProperties(row({ area_m2: 0 })), /invalid_area/)
  assert.throws(() => compactPlanningArchiveProperties(row({ boundary_count: 0 })), /invalid_boundary_count/)
})

test("deterministic generations distinguish base and overlay archives", () => {
  const fp = "a".repeat(64)
  assert.equal(planningArchiveGeneration("base", fp, "2026-12-27T10:00:00Z"), "pm-20261227-aaaaaaaaaaaa")
  assert.equal(planningArchiveGeneration("overlay", fp, "2026-12-27T10:00:00Z"), "po-20261227-aaaaaaaaaaaa")
})

test("publish retention keeps current and previous base/overlay generations and bounds cleanup", () => {
  const oldBase = archiveRecord("base", "pm-20261220-111111111111", "2026-12-20")
  const oldOverlay = archiveRecord("overlay", "po-20261226-222222222222", "2026-12-26")
  const olderBase = archiveRecord("base", "pm-20261213-333333333333", "2026-12-13")
  const previous = {
    generation: oldBase.generation,
    archiveKey: oldBase.archiveKey,
    archive: oldBase.archive,
    overlay: oldOverlay,
    retainedGenerations: [
      { kind: "base", generation: oldBase.generation, archiveKey: oldBase.archiveKey },
      { kind: "base", generation: olderBase.generation, archiveKey: olderBase.archiveKey },
      { kind: "overlay", generation: oldOverlay.generation, archiveKey: oldOverlay.archiveKey },
      { kind: "base", generation: "pm-20261201-444444444444", archiveKey: "property-boundaries/generations/outside.pmtiles" },
    ],
  }
  const newBase = archiveRecord("base", "pm-20261227-aaaaaaaaaaaa")
  const newOverlay = archiveRecord("overlay", "po-20261227-bbbbbbbbbbbb")
  const newManifest = {
    generation: newBase.generation,
    archiveKey: newBase.archiveKey,
    archive: newBase.archive,
    overlay: newOverlay,
  }
  const result = preparePlanningArchivePublish(newManifest, previous)
  assert.deepEqual(result.retainedGenerations.map((item) => item.generation).sort(), [
    newBase.generation,
    newOverlay.generation,
    oldBase.generation,
    oldOverlay.generation,
  ].sort())
  assert.deepEqual(result.cleanupKeys, [olderBase.archiveKey])
  // Overlay-only publish keeps the same base and previous overlay.
  const nextOverlay = archiveRecord("overlay", "po-20261228-cccccccccccc")
  const overlayOnly = preparePlanningArchivePublish({
    ...result.manifest,
    overlay: nextOverlay,
  }, result.manifest)
  assert.ok(overlayOnly.retainedGenerations.some((item) => item.generation === newBase.generation))
  assert.ok(overlayOnly.retainedGenerations.some((item) => item.generation === newOverlay.generation))
  assert.ok(overlayOnly.retainedGenerations.some((item) => item.generation === nextOverlay.generation))
  assert.ok(!overlayOnly.retainedGenerations.some((item) => item.generation === oldBase.generation))
  assert.deepEqual(overlayOnly.cleanupKeys.sort(), [oldBase.archiveKey, oldOverlay.archiveKey].sort())
  // Base rebuild resets overlay but keeps previous manifest current base/overlay for rollback.
  const rebuiltBase = archiveRecord("base", "pm-20261229-dddddddddddd")
  const rebuild = preparePlanningArchivePublish({
    generation: rebuiltBase.generation,
    archiveKey: rebuiltBase.archiveKey,
    archive: rebuiltBase.archive,
    overlay: null,
  }, { ...result.manifest, overlay: nextOverlay })
  assert.ok(rebuild.retainedGenerations.some((item) => item.generation === rebuiltBase.generation))
  assert.ok(rebuild.retainedGenerations.some((item) => item.generation === newBase.generation))
  assert.ok(rebuild.retainedGenerations.some((item) => item.generation === nextOverlay.generation))
  assert.throws(() => preparePlanningArchivePublish({ ...newManifest, archiveKey: "zoning/generations/x/y.pmtiles" }, null), /outside/)
})

test("refresh check builds base when no manifest exists and overlay only when allowed authority changes exist", async () => {
  const published = {
    generation: "pm-20261227-aaaaaaaaaaaa",
    sourceFingerprint: "a".repeat(64),
    sourceCutoffAt: "2026-12-27T10:00:00.000Z",
    overlay: null,
  }
  const manifestResponse = (manifest) => async () => new Response(JSON.stringify(manifest), { status: 200 })
  const missing = await checkPlanningArchiveRefresh({
    manifestUrl: "https://example.test/manifest",
    fetchImpl: async () => new Response("{}", { status: 503 }),
  })
  assert.equal(missing.kind, "base")
  assert.equal(missing.reason, "no-published-manifest")

  const gated = planningArchivePolicy({})
  const source = {
    async state() {
      return { changedSinceAuthorityCounts: { CORKCITY: 9, CORKCOCO: 2 }, changedSinceCount: 11 }
    },
  }
  const overlay = await checkPlanningArchiveRefresh({
    manifestUrl: "https://example.test/manifest",
    fetchImpl: manifestResponse(published),
    source,
    env: {},
  })
  assert.equal(overlay.kind, "overlay")
  assert.equal(overlay.changedCount, 2)
  assert.equal(overlay.reason, "boundary-changes-since-base")

  const corkOnly = await checkPlanningArchiveRefresh({
    manifestUrl: "https://example.test/manifest",
    fetchImpl: manifestResponse(published),
    source: { async state() { return { changedSinceAuthorityCounts: { CORKCITY: 9 }, changedSinceCount: 9 } } },
    env: {},
  })
  assert.equal(corkOnly.kind, "none")
  assert.equal(corkOnly.changedCount, 0)
  const permitted = await checkPlanningArchiveRefresh({
    manifestUrl: "https://example.test/manifest",
    fetchImpl: manifestResponse(published),
    source: { async state() { return { changedSinceAuthorityCounts: { CORKCITY: 9 }, changedSinceCount: 9 } } },
    env: { PLANNING_ARCHIVE_APAS_PERMITTED: "true", PLANNING_ARCHIVE_APAS_PERMISSION_EVIDENCE: "written-permission-2026-12-27" },
  })
  assert.equal(permitted.kind, "overlay")
  assert.equal(permitted.changedCount, 9)
})

test("source RPC client sends read-only archive state/export requests and paginates", async () => {
  const calls = []
  const pages = [
    [row({ application_id: "00000000-0000-4000-8000-000000000001", order_date: "2025-01-01" }), row({ application_id: "00000000-0000-4000-8000-000000000002", order_date: "2025-01-02" })],
    [row({ application_id: "00000000-0000-4000-8000-000000000003", order_date: "2025-01-03" })],
  ]
  const source = createPlanningArchiveSource({
    supabaseUrl: "https://example.supabase.co",
    apiKey: "read-key",
    fetchImpl: async (url, init) => {
      calls.push({ url, method: init.method, body: JSON.parse(init.body), headers: init.headers })
      const name = String(url).split("/rpc/")[1]
      if (name === "openlist_planning_boundary_archive_state") {
        return new Response(JSON.stringify({ changedSinceCount: 2, changedSinceAuthorityCounts: { CORKCOCO: 2 } }), { status: 200 })
      }
      const index = calls.filter((call) => call.url.includes("archive_export")).length - 1
      return new Response(JSON.stringify(pages[index] || []), { status: 200 })
    },
  })
  const state = await source.state({ since: "2026-12-27T10:00:00.000Z", includeCounts: false })
  assert.equal(state.changedSinceCount, 2)
  const rows = await source.exportAllRows({ since: "2026-12-27T10:00:00.000Z", allowedAuthorities: ["CORKCOCO", "CORKCITY"], pageSize: 2 })
  assert.equal(rows.length, 3)
  assert.equal(calls[0].url, "https://example.supabase.co/rest/v1/rpc/openlist_planning_boundary_archive_state")
  assert.equal(calls[0].method, "POST")
  assert.equal(calls[0].headers.apikey, "read-key")
  assert.deepEqual(calls[0].body, { p_since: "2026-12-27T10:00:00.000Z", p_include_counts: false })
  const exportCalls = calls.filter((call) => call.url.includes("archive_export"))
  assert.equal(exportCalls.length, 2)
  assert.equal(exportCalls[1].body.p_after_date, "2025-01-02")
  assert.equal(exportCalls[1].body.p_after_id, "00000000-0000-4000-8000-000000000002")
})

test("NDJSON export filters excluded authorities, reconciles counts and produces deterministic fingerprints", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "planning-archive-test-"))
  try {
    const rows = [
      row({ application_id: "00000000-0000-4000-8000-000000000001", order_date: "2025-01-01", registration_date: "2025-01-01" }),
      row({ application_id: "00000000-0000-4000-8000-000000000002", order_date: "2025-01-02", registration_date: "2025-01-02", authority_code: "CORKCITY", source: "corkcity_apas_arcgis" }),
      row({ application_id: "00000000-0000-4000-8000-000000000003", order_date: "2025-01-03", registration_date: "2025-01-03", authority_code: "DUBLINCITY" }),
    ]
    const source = {
      async exportPage({ afterDate, afterId, limit }) {
        return rows.filter((entry) => !afterDate || entry.order_date > afterDate || (entry.order_date === afterDate && entry.application_id > afterId)).slice(0, limit)
      },
    }
    const firstPath = path.join(dir, "first.ndjson")
    const secondPath = path.join(dir, "second.ndjson")
    const first = await exportPlanningArchiveNdjson({ source, ndjsonPath: firstPath, kind: "base", pageSize: 2, expectedCount: 2 })
    const second = await exportPlanningArchiveNdjson({ source, ndjsonPath: secondPath, kind: "base", pageSize: 1, expectedCount: 2 })
    assert.equal(first.count, 2)
    assert.equal(first.pages, 2)
    assert.equal(first.fingerprint, second.fingerprint)
    assert.deepEqual(first.sourceCounts, { npad: 2 })
    assert.deepEqual(first.authorityCounts, { CORKCOCO: 1, DUBLINCITY: 1 })
    const lines = (await readFile(firstPath, "utf8")).trim().split(/\r?\n/).map((line) => JSON.parse(line))
    assert.equal(lines.length, 2)
    assert.equal(lines[0].properties.i, "00000000-0000-4000-8000-000000000001")
    assert.equal(lines[1].properties.i, "00000000-0000-4000-8000-000000000003")
    await assert.rejects(
      exportPlanningArchiveNdjson({ source, ndjsonPath: path.join(dir, "bad.ndjson"), kind: "base", expectedCount: 3 }),
      /expected 3/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test("archive workflow is protected, main-only publish, schedules overlay checks and writes to shared planning prefix", () => {
  assert.match(workflow, /cron: "\*\/15 \* \* \* \*"/)
  assert.match(workflow, /workflow_run:/)
  assert.match(workflow, /Planning site boundary ingestion/)
  assert.match(workflow, /node src\/planning-archive\/refresh\.mjs/)
  assert.match(workflow, /node src\/planning-archive\/build\.mjs/)
  assert.match(workflow, /vars\.PLANNING_MAP_ARCHIVE_PUBLISH_ENABLED == 'true'/)
  assert.match(workflow, /environment: planning-map-archive-production/)
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/)
  assert.match(workflow, /planning-boundaries\/generations\//)
  assert.match(workflow, /planning-boundaries\/manifest\.json/)
  assert.match(workflow, /prepare-publish\.mjs/)
  assert.match(workflow, /planning-archive-\$\{\{ github\.run_id \}\}/)
  assert.match(docs, /Cork City/)
  assert.match(docs, /PlanningPolygonAPAS/)
  assert.match(docs, /PLANNING_MAP_ARCHIVE_PUBLISH_ENABLED/)
})
