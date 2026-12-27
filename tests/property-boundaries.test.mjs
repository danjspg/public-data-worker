import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { checkPropertyBoundariesSource, verifyPropertyBoundariesLicence } from "../src/property-boundaries/source.mjs"
import { preparePropertyBoundariesPublish } from "../src/property-boundaries/prepare-publish.mjs"
import { PROPERTY_BOUNDARIES, propertyBoundariesGeneration } from "../src/property-boundaries/config.mjs"
import { ARCHIVE_KEY_PATTERN, parseUploadArgs, planArchiveChunks } from "../src/property-boundaries/upload-r2.mjs"

const workflow = readFileSync(new URL("../.github/workflows/property-boundaries.yml", import.meta.url), "utf8")

function response(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function mockFetch({ licence = "https://creativecommons.org/licenses/by/4.0/ Tailte Éireann content published as open data is licenced under a Creative Commons Attribution 4.0 International (CC BY 4.0) licence", freeholdCount = 3086691, leaseholdCount = 131073, myrtlevilleSpIds = [6129859] } = {}) {
  return async (url) => {
    const value = String(url)
    if (value.includes("4ed4c7d8775a4c80a3d4d5c73c9a1185?f=pjson")) {
      return response({ id: "4ed4c7d8775a4c80a3d4d5c73c9a1185", access: "public", modified: Date.parse("2026-07-01T11:17:38Z"), licenseInfo: licence })
    }
    if (value.includes("9811f102cba04a01b0873d7e3bc98e70?f=pjson")) {
      return response({ id: "9811f102cba04a01b0873d7e3bc98e70", access: "public", modified: Date.parse("2026-07-01T11:16:43Z"), licenseInfo: licence })
    }
    if (value.includes("Cadastral_Parcels_Freehold/FeatureServer/12?f=pjson")) {
      return response({ fields: [{ name: "OBJECTID" }, { name: "SP_ID" }, { name: "COUNTY_NAM" }], geometryType: "esriGeometryPolygon", minScale: 10001, editingInfo: { lastEditDate: Date.parse("2026-06-30T08:55:13Z"), dataLastEditDate: Date.parse("2026-06-30T08:50:28Z") } })
    }
    if (value.includes("Cadastral_Parcels_Leasehold/FeatureServer/13?f=pjson")) {
      return response({ fields: [{ name: "OBJECTID" }, { name: "SP_ID" }, { name: "COUNTY_NAM" }], geometryType: "esriGeometryPolygon", minScale: 10001, editingInfo: { lastEditDate: Date.parse("2026-06-30T08:55:13Z"), dataLastEditDate: Date.parse("2026-06-30T08:55:13Z") } })
    }
    if (value.includes("Cadastral_Parcels_Freehold/FeatureServer/12/query") && value.includes("returnCountOnly=true")) return response({ count: freeholdCount })
    if (value.includes("Cadastral_Parcels_Leasehold/FeatureServer/13/query") && value.includes("returnCountOnly=true")) return response({ count: leaseholdCount })
    if (value.includes("Cadastral_Parcels_Freehold/FeatureServer/12/query") && value.includes("geometryType=esriGeometryPoint")) {
      return response({ features: myrtlevilleSpIds.map((spId, index) => ({ attributes: { OBJECTID: 1522600 + index, SP_ID: spId, COUNTY_NAM: "Cork" } })) })
    }
    if (value.includes("Cadastral_Parcels_Leasehold/FeatureServer/13/query") && value.includes("geometryType=esriGeometryPoint")) return response({ features: [] })
    if (value.includes("Cadastral_Parcels_Freehold/FeatureServer/12/query") && value.includes("geometryType=esriGeometryPolygon")) {
      const baselineIds = myrtlevilleSpIds.includes(6129859) ? [2201608, 2201690, 2286817, 6129859, 5937519, 6129844, 6129840] : myrtlevilleSpIds
      return response({ features: baselineIds.map((spId, index) => ({ attributes: { OBJECTID: 1018000 + index, SP_ID: spId, COUNTY_NAM: "Cork" } })) })
    }
    if (value.includes("Cadastral_Parcels_Leasehold/FeatureServer/13/query") && value.includes("geometryType=esriGeometryPolygon")) return response({ features: [] })
    throw new Error(`Unexpected URL ${value}`)
  }
}

test("property boundaries source check verifies counts, licence, fingerprint and Myrtleville baseline", async () => {
  const source = await checkPropertyBoundariesSource({ fetchImpl: mockFetch() })
  assert.equal(source.totalFeatures, 3217764)
  assert.equal(source.datasets.freehold.featureCount, 3086691)
  assert.equal(source.datasets.leasehold.featureCount, 131073)
  assert.equal(source.sourceModifiedAt, "2026-07-01T11:17:38.000Z")
  assert.match(source.sourceFingerprint, /^[0-9a-f]{64}$/)
  assert.equal(source.myrtleville.matchesBaseline, true)
  assert.equal(source.myrtleville.matchesIntersectionBaseline, true)
  assert.deepEqual(source.myrtleville.containingFreeholdSpIds, [6129859])
  assert.deepEqual(source.myrtleville.intersectingFreeholdSpIds, [2201608, 2201690, 2286817, 5937519, 6129840, 6129844, 6129859])
  assert.equal(PROPERTY_BOUNDARIES.disclaimer, "Indicative registered property boundaries from Tailte Éireann. For reference only, not definitive legal boundaries.")
})

test("property boundaries source check detects changed counts and changed Myrtleville parcel identifiers", async () => {
  const baseline = await checkPropertyBoundariesSource({ fetchImpl: mockFetch() })
  const changed = await checkPropertyBoundariesSource({ fetchImpl: mockFetch({ freeholdCount: 3086692, myrtlevilleSpIds: [6129859, 7000001] }) })
  assert.notEqual(changed.sourceFingerprint, baseline.sourceFingerprint)
  assert.deepEqual(changed.myrtleville.containingFreeholdSpIds, [6129859, 7000001])
  assert.equal(changed.myrtleville.matchesBaseline, false)
  assert.equal(changed.myrtleville.matchesContainingBaseline, false)
  assert.notEqual(propertyBoundariesGeneration(changed.sourceFingerprint, changed.sourceModifiedAt), propertyBoundariesGeneration(baseline.sourceFingerprint, baseline.sourceModifiedAt))
})

test("property boundaries source check fails closed on missing CC BY 4.0 licence or non-public item", () => {
  assert.throws(() => verifyPropertyBoundariesLicence({ access: "public", licenseInfo: "All rights reserved" }, { title: "Sample" }), /CC BY 4.0/)
  assert.throws(() => verifyPropertyBoundariesLicence({ access: "private", licenseInfo: "https://creativecommons.org/licenses/by/4.0/ Creative Commons Attribution 4.0" }, { title: "Sample" }), /not public/)
})

test("publish preparation retains only the current and previous generation and returns bounded cleanup keys", () => {
  const current = {
    generation: "pb-20270101-abcdef123456",
    archiveKey: "property-boundaries/generations/pb-20270101-abcdef123456/property-boundaries-ireland.pmtiles",
  }
  const previous = {
    generation: "pb-20260701-111111111111",
    archiveKey: "property-boundaries/generations/pb-20260701-111111111111/property-boundaries-ireland.pmtiles",
    retainedGenerations: [
      { generation: "pb-20260701-111111111111", archiveKey: "property-boundaries/generations/pb-20260701-111111111111/property-boundaries-ireland.pmtiles" },
      { generation: "pb-20260109-000000000000", archiveKey: "property-boundaries/generations/pb-20260109-000000000000/property-boundaries-ireland.pmtiles" },
    ],
  }
  const prepared = preparePropertyBoundariesPublish(current, previous)
  assert.deepEqual(prepared.retainedGenerations.map((item) => item.generation), [current.generation, previous.generation])
  assert.deepEqual(prepared.cleanupKeys, ["property-boundaries/generations/pb-20260109-000000000000/property-boundaries-ireland.pmtiles"])
  assert.throws(() => preparePropertyBoundariesPublish({ ...current, archiveKey: "runtime-cache/foo" }, previous), /outside the dedicated/)
})

test("property boundaries workflow is manual/scheduled, source-only for builds and publish-gated on main", () => {
  assert.match(workflow, /workflow_dispatch:/)
  assert.match(workflow, /schedule:/)
  assert.doesNotMatch(workflow, /^\s+push:/m)
  assert.doesNotMatch(workflow, /^\s+pull_request:/m)
  assert.match(workflow, /environment: property-boundaries-production/)
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/)
  assert.match(workflow, /vars\.PROPERTY_BOUNDARIES_PUBLISH_ENABLED == 'true'/)
  assert.match(workflow, /always\(\) &&\s+!cancelled\(\)/)
  assert.match(workflow, /needs\.build\.result == 'success'/)
  assert.match(workflow, /needs\.check\.outputs\.changed == 'true'/)
  const publishJob = workflow.slice(workflow.indexOf("  publish:"))
  assert.match(publishJob, /environment: property-boundaries-production/)
  assert.match(publishJob, /always\(\)/)
  assert.match(workflow, /node src\/property-boundaries\/refresh\.mjs/)
  assert.match(workflow, /node src\/property-boundaries\/build\.mjs/)
  assert.match(workflow, /prepare-publish\.mjs/)
  assert.match(workflow, /PROPERTY_BOUNDARIES_BUCKET: openlist-property-boundaries/)
  assert.doesNotMatch(workflow, /WORKER_DATABASE_URL|SUPABASE_SERVICE_ROLE_KEY|NEXT_PUBLIC_SUPABASE/)
  const buildJob = workflow.slice(workflow.indexOf("  build:"), workflow.indexOf("  publish:"))
  assert.doesNotMatch(buildJob, /secrets\./)
  assert.match(workflow, /wrangler@4\.177\.0/)
  assert.match(workflow, /2\.79\.0/)
  assert.match(workflow, /Myrtleville intersecting freehold SP_IDs/)
  assert.match(workflow, /Myrtleville subdivision\/baseline change visible/)
  assert.match(workflow, /Subdivision\/baseline change visible/)
  assert.match(workflow, /artifact_run_id/)
  assert.match(workflow, /run-id: \$\{\{ inputs\.artifact_run_id \|\| github\.run_id \}\}/)
  assert.match(workflow, /github-token: \$\{\{ github\.token \}\}/)
  assert.match(workflow, /upload-r2\.mjs/)
  assert.match(workflow, /needs\.build\.result == 'skipped'/)
  assert.doesNotMatch(workflow, /r2 object put "\$PROPERTY_BOUNDARIES_BUCKET\/\$ARCHIVE_KEY"/)
})

test("large archive uploader plans safe multipart parts and guards the dedicated archive key", () => {
  const chunks = planArchiveChunks(1348144028)
  assert.equal(chunks.length, 21)
  assert.equal(chunks.reduce((sum, chunk) => sum + chunk.length, 0), 1348144028)
  assert.equal(chunks[0].offset, 0)
  assert.equal(chunks[0].length, 64 * 1024 * 1024)
  assert.equal(chunks.at(-1).offset, 20 * 64 * 1024 * 1024)
  assert.equal(chunks.at(-1).length, 5966748)
  assert.equal(ARCHIVE_KEY_PATTERN.test("property-boundaries/generations/pb-20260701-eecf94270d1e/property-boundaries-ireland.pmtiles"), true)
  assert.equal(ARCHIVE_KEY_PATTERN.test("runtime-cache/generations/pb-20260701-eecf94270d1e/property-boundaries-ireland.pmtiles"), false)
  assert.equal(ARCHIVE_KEY_PATTERN.test("property-boundaries/generations/../escape.pmtiles"), false)
  assert.deepEqual(parseUploadArgs(["--file", "archive.pmtiles", "--key=property-boundaries/generations/pb-20260701-eecf94270d1e/property-boundaries-ireland.pmtiles", "--bytes", "1348144028"]), {
    file: "archive.pmtiles",
    key: "property-boundaries/generations/pb-20260701-eecf94270d1e/property-boundaries-ireland.pmtiles",
    bytes: "1348144028",
  })
  const workerSource = readFileSync(new URL("../src/property-boundaries/uploader-worker.mjs", import.meta.url), "utf8")
  assert.match(workerSource, /createMultipartUpload/)
  assert.match(workerSource, /uploadPart/)
  assert.match(workerSource, /authorized\(request\)/)
  assert.match(workerSource, /UPLOAD_TOKEN/)
})
