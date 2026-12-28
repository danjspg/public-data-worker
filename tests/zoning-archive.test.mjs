import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { ZONING_ARCHIVE, zoningArchiveGeneration } from "../src/zoning-archive/config.mjs"
import { checkZoningArchiveSource, validateZoningArchiveSource } from "../src/zoning-archive/source.mjs"
import { checkZoningArchiveRefresh } from "../src/zoning-archive/refresh.mjs"
import { prepareZoningArchivePublish } from "../src/zoning-archive/prepare-publish.mjs"
import { reconcileLayer } from "../src/zoning-archive/build.mjs"
import {
  compactDetailProperties,
  compactOverviewProperties,
  expandArchiveProperties,
  toTippecanoeFeature,
} from "../src/zoning-archive/schema.mjs"
import { readPmtilesHeaderBuffer, assertMvtPmtilesHeader } from "../src/pmtiles-archive/archive-utils.mjs"
import { applyFullSourceKeyPolicy } from "../src/geo/source-keys.mjs"

const workflow = readFileSync(new URL("../.github/workflows/zoning-archive.yml", import.meta.url), "utf8")

function response(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function mockFetch(overrides = {}) {
  const gztCount = overrides.gztCount ?? 86686
  const rzltCount = overrides.rzltCount ?? 296293
  return async (url) => {
    const value = String(url)
    if (value.includes("GZT_Current_Plan/FeatureServer/0/query") && value.includes("returnCountOnly=true")) return response({ count: gztCount })
    if (value.includes("Residential_Zoned_Land_Tax_Final_Map2026_view/FeatureServer/0/query") && value.includes("returnCountOnly=true")) return response({ count: rzltCount })
    if (value.includes("GZT_Current_Plan/FeatureServer/0?")) {
      return response({
        name: "MasterGZTFeatureClass",
        geometryType: "esriGeometryPolygon",
        fields: ["OBJECTID", "LA_NAME", "ZONE_GZT", "ZONE_ORIG", "PLAN_NAME"].map((name) => ({ name })),
        editingInfo: { dataLastEditDate: Date.parse("2026-10-22T14:27:29.010Z"), lastEditDate: Date.parse("2026-12-01T15:44:42.730Z") },
      })
    }
    if (value.includes("Residential_Zoned_Land_Tax_Final_Map2026_view/FeatureServer/0?")) {
      return response({
        name: "Residential Zoned Land Tax - Final Map for 2026 - Publication date: 2026-01-31",
        geometryType: "esriGeometryPolygon",
        fields: ["PARCEL_ID", "LOCAL_AUTHORITY_NAME", "ZONE_GZT"].map((name) => ({ name })),
        editingInfo: { dataLastEditDate: Date.parse("2026-02-06T16:40:22.633Z"), lastEditDate: Date.parse("2026-02-06T16:40:22.633Z") },
      })
    }
    if (value.includes("GZT_Current_Plan/FeatureServer?f=json")) return response({ serviceItemId: "5c2608ebedd84013aaeff8bf669e8596" })
    if (value.includes("Residential_Zoned_Land_Tax_Final_Map2026_view/FeatureServer?f=json")) return response({ serviceItemId: "c2cf4ff0b9ce459dbd91c7b110688441" })
    if (value.includes("content/items/5c2608ebedd84013aaeff8bf669e8596")) {
      return response({ id: "5c2608ebedd84013aaeff8bf669e8596", access: "public", modified: Date.parse("2026-12-09T12:25:53Z"), licenseInfo: "<p>Creative Commons Attribution 4.0 International Licence (CC-BY)</p>" })
    }
    if (value.includes("content/items/c2cf4ff0b9ce459dbd91c7b110688441")) {
      return response({ id: "c2cf4ff0b9ce459dbd91c7b110688441", access: "public", modified: Date.parse("2026-02-13T08:39:48Z"), licenseInfo: "<p>https://creativecommons.org/licenses/by/4.0</p>" })
    }
    if (value.includes("/api/zoning/manifest")) return overrides.manifestResponse ?? response({}, 404)
    throw new Error(`Unexpected URL ${value}`)
  }
}

test("zoning archive config keeps compact schema, national zoom range and shared bucket prefix", () => {
  assert.equal(ZONING_ARCHIVE.bucket, "openlist-property-boundaries")
  assert.equal(ZONING_ARCHIVE.manifestKey, "zoning/manifest.json")
  assert.match(ZONING_ARCHIVE.generationPrefix, /^zoning\/generations\/$/)
  assert.equal(ZONING_ARCHIVE.minZoom, 0)
  assert.equal(ZONING_ARCHIVE.maxZoom, 16)
  assert.equal(ZONING_ARCHIVE.overviewMaxZoom, 10)
  assert.equal(ZONING_ARCHIVE.detailMinZoom, 11)
  assert.deepEqual(ZONING_ARCHIVE.layers, ["gzt", "rzlt"])
  assert.equal(zoningArchiveGeneration("a".repeat(64), "2026-10-22T14:27:29.010Z"), "zn-20261022-aaaaaaaaaaaa")
})

test("zoning archive source check validates official layers, licence and combined fingerprint", async () => {
  const source = await checkZoningArchiveSource({ fetchImpl: mockFetch() })
  assert.equal(validateZoningArchiveSource(source), true)
  assert.equal(source.totalFeatures, 382979)
  assert.equal(source.layers.gzt.featureCount, 86686)
  assert.equal(source.layers.rzlt.featureCount, 296293)
  assert.equal(source.sourceModifiedAt, "2026-10-22T14:27:29.010Z")
  assert.equal(source.layers.gzt.sourceVersion, "MasterGZTFeatureClass @ 2026-10-22T14:27:29.010Z")
  assert.equal(source.layers.rzlt.sourceVersion, "Residential Zoned Land Tax - Final Map for 2026 - Publication date: 2026-01-31 @ 2026-02-06T16:40:22.633Z")
  assert.match(source.sourceFingerprint, /^[0-9a-f]{64}$/)

  const changed = await checkZoningArchiveSource({ fetchImpl: mockFetch({ rzltCount: 296294 }) })
  assert.notEqual(changed.sourceFingerprint, source.sourceFingerprint)

  await assert.rejects(
    () => checkZoningArchiveSource({ fetchImpl: async (url) => {
      const value = String(url)
      if (value.includes("content/items/5c2608ebedd84013aaeff8bf669e8596")) return response({ access: "public", modified: Date.now(), licenseInfo: "All rights reserved" })
      return mockFetch()(url)
    } }),
    /CC BY 4.0/,
  )
})

test("zoning archive refresh compares live source fingerprint with published manifest", async () => {
  const source = await checkZoningArchiveSource({ fetchImpl: mockFetch() })
  const manifest = {
    generation: "zn-20261022-aaaaaaaaaaaa",
    sourceFingerprint: source.sourceFingerprint,
    builtAt: "2026-12-27T00:00:00.000Z",
    sourceModifiedAt: source.sourceModifiedAt,
  }
  const now = Date.parse("2026-12-28T10:00:00.000Z")
  const unchanged = await checkZoningArchiveRefresh({ fetchImpl: mockFetch({ manifestResponse: response(manifest) }), now })
  assert.equal(unchanged.changed, false)
  assert.equal(unchanged.reason, "source-unchanged")
  assert.equal(unchanged.currency.sourceAgeDays, 66)

  const noManifest = await checkZoningArchiveRefresh({ fetchImpl: mockFetch(), now })
  assert.equal(noManifest.changed, true)
  assert.equal(noManifest.reason, "no-published-manifest")
})

test("zoning publish retention keeps only current and previous generation within zoning prefix", () => {
  const current = {
    generation: "zn-20270101-abcdef123456",
    archiveKey: "zoning/generations/zn-20270101-abcdef123456/zoning-ireland.pmtiles",
  }
  const previous = {
    generation: "zn-20261022-111111111111",
    archiveKey: "zoning/generations/zn-20261022-111111111111/zoning-ireland.pmtiles",
    retainedGenerations: [
      { generation: "zn-20261022-111111111111", archiveKey: "zoning/generations/zn-20261022-111111111111/zoning-ireland.pmtiles" },
      { generation: "zn-20260101-000000000000", archiveKey: "zoning/generations/zn-20260101-000000000000/zoning-ireland.pmtiles" },
    ],
  }
  const prepared = prepareZoningArchivePublish(current, previous)
  assert.deepEqual(prepared.retainedGenerations.map((item) => item.generation), [current.generation, previous.generation])
  assert.deepEqual(prepared.cleanupKeys, ["zoning/generations/zn-20260101-000000000000/zoning-ireland.pmtiles"])
  assert.throws(() => prepareZoningArchivePublish({ ...current, archiveKey: "property-boundaries/generations/x/zoning.pmtiles" }, previous), /outside the dedicated/)
})

test("compact MVT schema preserves classifications and overview/detail zoom boundaries", () => {
  const compact = compactDetailProperties({
    layer: "gzt",
    feature_key: "gzt:123",
    zone_code: "R3",
    zone_group: "residential",
    zone_original: "Residential",
    plan_name: "Plan",
    plan_level: "DP",
    local_authority_code: "CORKCITY",
    local_authority_name: "Cork City",
    live_site: false,
    site_area_m2: 0,
  })
  assert.deepEqual(compact, {
    l: "gzt", k: "gzt:123", z: "R3", g: "residential", o: "Residential", p: "Plan", pl: "DP",
    a: "CORKCITY", an: "Cork City", ls: false, sa: 0,
  })
  assert.equal(expandArchiveProperties(compact).featureKey, "gzt:123")
  const overview = compactOverviewProperties({ layer: "rzlt", feature_key: "rzlt:overview:CORKCITY:residential", zone_group: "residential", local_authority_code: "CORKCITY", local_authority_name: "Cork City" })
  assert.deepEqual(overview, { l: "rzlt", k: "rzlt:overview:CORKCITY:residential", g: "residential", a: "CORKCITY", an: "Cork City", ov: 1 })
  const detailFeature = toTippecanoeFeature({ compactProperties: compact, geometry: { type: "Polygon", coordinates: [] }, layer: "gzt", overview: false, config: ZONING_ARCHIVE })
  assert.deepEqual(detailFeature.tippecanoe, { layer: "gzt", minzoom: 11 })
  const overviewFeature = toTippecanoeFeature({ compactProperties: overview, geometry: { type: "Polygon", coordinates: [] }, layer: "rzlt", overview: true, config: ZONING_ARCHIVE })
  assert.deepEqual(overviewFeature.tippecanoe, { layer: "rzlt", maxzoom: 10 })
})

test("zoning reconciliation requires source-minus-exclusions to equal exported and overview sums", () => {
  const snapshot = { dataset_id: "gzt_current_zoning", snapshot_id: "s1", source_version: "v1", source_fingerprint: "f".repeat(64), source_feature_count: 100, accepted_count: 96, rejected_count: 3, duplicate_count: 1, repaired_count: 2 }
  const detail = { exported: 96, databaseFeatureCount: 96, zoneGroups: { residential: 96 }, authorityCount: 1, authorities: ["CORKCITY"] }
  const overview = { exported: 2, featureCountSum: 96, zoomGroups: { residential: 96 }, firstSample: null }
  const reconciled = reconcileLayer({ layer: "gzt", snapshot, sourceLayer: { layerFingerprint: "f".repeat(64), featureCount: 100, sourceModifiedAt: "2026-10-22T14:27:29.010Z" }, detail, overview, quarantineReasons: { tiny_ring: 3, duplicate_geometry: 1 } })
  assert.equal(reconciled.reconciliationPassed, true)
  assert.equal(reconciled.excludedCount, 4)
  assert.equal(reconciled.overviewFeatureCount, 96)
  assert.equal(reconciled.quarantineReasons.duplicate_feature_key, 1, "duplicate feature keys are explicitly documented as an exclusion reason")
  assert.throws(() => reconcileLayer({ layer: "gzt", snapshot, sourceLayer: { layerFingerprint: "f".repeat(64), featureCount: 100, sourceModifiedAt: "2026-10-22T14:27:29.010Z" }, detail: { ...detail, exported: 95 }, overview, quarantineReasons: {} }), /exported detail count/)
  assert.throws(() => reconcileLayer({ layer: "gzt", snapshot, sourceLayer: { layerFingerprint: "e".repeat(64), featureCount: 100, sourceModifiedAt: "2026-10-22T14:27:29.010Z" }, detail, overview, quarantineReasons: {} }), /fingerprint/)
})

test("archive validation passes decoded MVT dependencies into the sample feature finder", () => {
  const source = readFileSync(new URL("../src/zoning-archive/build.mjs", import.meta.url), "utf8")
  assert.match(source, /async function findSampleFeatureInTile\(pmtiles, z, samples, \{ VectorTile, Pbf \}\)/)
  assert.match(source, /findSampleFeatureInTile\(pmtiles, ZONING_ARCHIVE\.maxZoom, layerResults\[layer\]\.detail\.sampleFeatureKeys, \{ VectorTile, Pbf \}\)/)
  assert.match(source, /findSampleFeatureInTile\(pmtiles, 7, overviewSamples, \{ VectorTile, Pbf \}\)/)
})

test("archive full-source key policy preserves duplicate RZLT PARCEL_ID geometries without changing default ingest", () => {
  const rzlt = { id: "rzlt_final_map", keyFields: ["PARCEL_ID"] }
  const gzt = { id: "gzt_current_zoning", keyFields: ["OBJECTID"] }
  assert.deepEqual(applyFullSourceKeyPolicy(rzlt, {}), rzlt)
  assert.deepEqual(applyFullSourceKeyPolicy(rzlt, { ZONING_ARCHIVE_INCLUDE_ALL_SOURCE_ROWS: "1" }).keyFields, ["PARCEL_ID", "OBJECTID"])
  assert.deepEqual(applyFullSourceKeyPolicy(gzt, { ZONING_ARCHIVE_INCLUDE_ALL_SOURCE_ROWS: "1" }), gzt)
  assert.equal(applyFullSourceKeyPolicy(rzlt, { ZONING_ARCHIVE_INCLUDE_ALL_SOURCE_ROWS: "0" }), rzlt)
})

test("PMTiles header validation requires spec v3 MVT and zoom range", () => {
  const buffer = Buffer.alloc(127)
  buffer.write("PMTiles", 0, "ascii")
  buffer[7] = 3
  buffer[96] = 1
  buffer[99] = 1
  buffer[100] = 0
  buffer[101] = 16
  const header = readPmtilesHeaderBuffer(buffer)
  assert.equal(header.specVersion, 3)
  assert.deepEqual(assertMvtPmtilesHeader(header, { minZoom: 0, maxZoom: 16 }), header)
  assert.throws(() => assertMvtPmtilesHeader({ ...header, tileType: 2 }, { minZoom: 0, maxZoom: 16 }), /expected MVT/)
  assert.throws(() => assertMvtPmtilesHeader({ ...header, maxZoom: 14 }, { minZoom: 0, maxZoom: 16 }), /maxZoom/)
})

test("zoning archive workflow is scheduled/manual, publish-gated and pressure-isolated", () => {
  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /schedule:/)
  assert.doesNotMatch(workflow, /^\s+push:/m)
  assert.doesNotMatch(workflow, /^\s+pull_request:/m)
  assert.match(workflow, /node src\/zoning-archive\/refresh\.mjs/)
  assert.match(workflow, /node src\/zoning-archive\/build\.mjs/)
  assert.match(workflow, /prepare-publish\.mjs/)
  assert.match(workflow, /environment: zoning-archive-production/)
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/)
  assert.match(workflow, /vars\.ZONING_ARCHIVE_PUBLISH_ENABLED == 'true'/)
  assert.match(workflow, /ZONING_ARCHIVE_BUCKET: openlist-property-boundaries/)
  assert.match(workflow, /zoning\/manifest\.json/)
  assert.match(workflow, /zoning\/generations\//)
  assert.match(workflow, /2\.79\.0/)
  assert.match(workflow, /wrangler@4\.177\.0/)
  const buildJob = workflow.slice(workflow.indexOf("  build:"), workflow.indexOf("  publish:"))
  assert.match(buildJob, /postgresql:\/\/postgres:postgres@localhost:5432\/geo/)
  assert.doesNotMatch(buildJob, /secrets\./)
  assert.doesNotMatch(buildJob, /SUPABASE_SERVICE_ROLE_KEY|NEXT_PUBLIC_SUPABASE/)
  const publishJob = workflow.slice(workflow.indexOf("  publish:"))
  assert.match(publishJob, /environment: zoning-archive-production/)
  assert.doesNotMatch(publishJob, /SUPABASE_SERVICE_ROLE_KEY|WORKER_DATABASE_URL|NEXT_PUBLIC_SUPABASE/)
  assert.match(publishJob, /zoning\/generations\/\*/)
})
