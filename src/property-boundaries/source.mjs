import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { PROPERTY_BOUNDARIES } from "./config.mjs"

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex")
}

async function fetchJson(url, { fetchImpl = fetch, attempts = 3 } = {}) {
  let lastError = null
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 60000)
    try {
      const response = await fetchImpl(url, {
        headers: { accept: "application/json", "user-agent": "OpenListPropertyBoundaries/1.0 (+https://www.openlist.ie)" },
        signal: controller.signal,
      })
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`)
      return await response.json()
    } catch (error) {
      lastError = error
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, 250 * attempt))
    } finally {
      clearTimeout(timer)
    }
  }
  throw lastError ?? new Error(`Unable to fetch ${url}`)
}

export function verifyPropertyBoundariesLicence(item, dataset) {
  const licenceText = String(item?.licenseInfo ?? "")
  const lower = licenceText.toLowerCase()
  if (!lower.includes("creativecommons.org/licenses/by/4.0/") || !lower.includes("creative commons attribution 4.0")) {
    throw new Error(`${dataset.title}: expected CC BY 4.0 licence text is missing; refusing to refresh.`)
  }
  if (String(item?.access ?? "") !== "public") {
    throw new Error(`${dataset.title}: source item is not public; refusing to refresh.`)
  }
}

export function verifyPropertyBoundariesLayer(layer, dataset) {
  const fields = new Set((layer?.fields ?? []).map((field) => field.name))
  if (!fields.has("SP_ID") || !fields.has("COUNTY_NAM")) {
    throw new Error(`${dataset.title}: expected SP_ID and COUNTY_NAM fields are missing; refusing to refresh.`)
  }
  if (String(layer?.geometryType ?? "") !== "esriGeometryPolygon") {
    throw new Error(`${dataset.title}: expected polygon geometry; refusing to refresh.`)
  }
}

async function fetchDatasetState(key, dataset, fetchImpl) {
  const item = await fetchJson(`${dataset.itemUrl}?f=pjson`, { fetchImpl })
  const layer = await fetchJson(`${dataset.serviceUrl}/${dataset.layerId}?f=pjson`, { fetchImpl })
  const count = await fetchJson(`${dataset.serviceUrl}/${dataset.layerId}/query?where=1%3D1&returnCountOnly=true&f=json`, { fetchImpl })
  verifyPropertyBoundariesLicence(item, dataset)
  verifyPropertyBoundariesLayer(layer, dataset)
  const itemModified = new Date(item.modified).toISOString()
  const layerLastEdit = layer.editingInfo?.lastEditDate ? new Date(layer.editingInfo.lastEditDate).toISOString() : null
  const layerDataLastEdit = layer.editingInfo?.dataLastEditDate ? new Date(layer.editingInfo.dataLastEditDate).toISOString() : null
  if (!Number.isInteger(count?.count) || count.count <= 0) {
    throw new Error(`${dataset.title}: source returned an invalid or empty feature count.`)
  }
  return {
    key,
    title: dataset.title,
    itemId: dataset.itemId,
    layerId: dataset.layerId,
    itemUrl: dataset.itemUrl,
    serviceUrl: dataset.serviceUrl,
    downloadUrl: dataset.downloadUrl,
    dataGovieUrl: dataset.dataGovieUrl,
    licenseUrl: "https://creativecommons.org/licenses/by/4.0/",
    license: "CC BY 4.0",
    attribution: "© Tailte Éireann",
    itemModifiedUtc: itemModified,
    layerLastEditUtc: layerLastEdit,
    layerDataLastEditUtc: layerDataLastEdit,
    featureCount: count.count,
    fields: (layer.fields ?? []).map((field) => ({ name: field.name, type: field.type })),
    geometryType: layer.geometryType,
    minScale: layer.minScale ?? null,
    sourceFingerprint: sha256(JSON.stringify([
      dataset.itemId,
      dataset.layerId,
      itemModified,
      layerLastEdit,
      layerDataLastEdit,
      count.count,
      "CC BY 4.0",
    ])),
  }
}

function readMyrtlevillePlanningBoundary() {
  const source = JSON.parse(readFileSync(new URL("./myrtleville-25-4466-planning-boundary.geojson", import.meta.url), "utf8"))
  const ring = source?.geometry?.coordinates?.[0]
  if (!Array.isArray(ring) || ring.length < 4) throw new Error("Myrtleville planning boundary fixture is invalid.")
  return JSON.stringify({ rings: [ring], spatialReference: { wkid: 4326 } })
}

async function fetchMyrtlevilleState(fetchImpl) {
  const {
    application,
    applicationPoint,
    baselineContainingSpIds,
    baselineIntersectingFreeholdSpIds,
    baselineIntersectingLeaseholdSpIds,
    baselineSourceModified,
  } = PROPERTY_BOUNDARIES.myrtleville
  const hits = {}
  const intersections = {}
  const polygon = readMyrtlevillePlanningBoundary()
  for (const [key, dataset] of Object.entries(PROPERTY_BOUNDARIES.datasets)) {
    const pointParams = new URLSearchParams({
      where: "1=1",
      geometry: `${applicationPoint.lng},${applicationPoint.lat}`,
      geometryType: "esriGeometryPoint",
      inSR: "4326",
      spatialRel: "esriSpatialRelIntersects",
      outFields: "OBJECTID,SP_ID,COUNTY_NAM",
      returnGeometry: "false",
      f: "json",
    })
    const pointPayload = await fetchJson(`${dataset.serviceUrl}/${dataset.layerId}/query?${pointParams}`, { fetchImpl })
    hits[key] = (pointPayload?.features ?? []).map((feature) => ({
      objectId: feature.attributes?.OBJECTID ?? null,
      spId: feature.attributes?.SP_ID ?? null,
      county: feature.attributes?.COUNTY_NAM ?? null,
    }))
    const polygonParams = new URLSearchParams({
      where: "1=1",
      geometry: polygon,
      geometryType: "esriGeometryPolygon",
      inSR: "4326",
      spatialRel: "esriSpatialRelIntersects",
      outFields: "OBJECTID,SP_ID,COUNTY_NAM",
      returnGeometry: "false",
      f: "json",
    })
    const polygonPayload = await fetchJson(`${dataset.serviceUrl}/${dataset.layerId}/query?${polygonParams}`, { fetchImpl })
    intersections[key] = (polygonPayload?.features ?? []).map((feature) => ({
      objectId: feature.attributes?.OBJECTID ?? null,
      spId: feature.attributes?.SP_ID ?? null,
      county: feature.attributes?.COUNTY_NAM ?? null,
    }))
  }
  const sortedIds = (rows) => rows.map((row) => row.spId).filter(Number.isFinite).sort((a, b) => a - b)
  const freeholdSpIds = sortedIds(hits.freehold)
  const leaseholdSpIds = sortedIds(hits.leasehold)
  const intersectingFreeholdSpIds = sortedIds(intersections.freehold)
  const intersectingLeaseholdSpIds = sortedIds(intersections.leasehold)
  const same = (left, right) => JSON.stringify([...left].sort((a, b) => a - b)) === JSON.stringify([...right].sort((a, b) => a - b))
  return {
    application,
    applicationPoint,
    baselineSourceModified,
    baselineContainingSpIds: [...baselineContainingSpIds],
    baselineIntersectingFreeholdSpIds: [...baselineIntersectingFreeholdSpIds],
    baselineIntersectingLeaseholdSpIds: [...baselineIntersectingLeaseholdSpIds],
    containingFreeholdSpIds: freeholdSpIds,
    containingLeaseholdSpIds: leaseholdSpIds,
    intersectingFreeholdSpIds,
    intersectingLeaseholdSpIds,
    hits,
    intersections,
    matchesContainingBaseline: same(freeholdSpIds, baselineContainingSpIds) && leaseholdSpIds.length === 0,
    matchesIntersectionBaseline: same(intersectingFreeholdSpIds, baselineIntersectingFreeholdSpIds) && same(intersectingLeaseholdSpIds, baselineIntersectingLeaseholdSpIds),
    matchesBaseline: same(freeholdSpIds, baselineContainingSpIds) && leaseholdSpIds.length === 0 && same(intersectingFreeholdSpIds, baselineIntersectingFreeholdSpIds) && same(intersectingLeaseholdSpIds, baselineIntersectingLeaseholdSpIds),
    note: "Point-in-polygon and planning-boundary intersection checks against the official Tailte Éireann source. Used to verify Myrtleville 25/4466 representation and whether a new source generation introduces a subdivided/new parcel at the site; baseline recorded from the 2026-07-01 source publication.",
  }
}

export async function checkPropertyBoundariesSource({ fetchImpl = fetch, includeMyrtleville = true } = {}) {
  const datasets = {}
  for (const [key, dataset] of Object.entries(PROPERTY_BOUNDARIES.datasets)) {
    datasets[key] = await fetchDatasetState(key, dataset, fetchImpl)
  }
  const sourceFingerprint = sha256(JSON.stringify(Object.values(datasets).map((dataset) => ({
    key: dataset.key,
    itemId: dataset.itemId,
    sourceFingerprint: dataset.sourceFingerprint,
  }))))
  const sourceModifiedAt = Object.values(datasets).map((dataset) => dataset.itemModifiedUtc).sort().at(-1)
  const totalFeatures = Object.values(datasets).reduce((total, dataset) => total + dataset.featureCount, 0)
  const myrtleville = includeMyrtleville ? await fetchMyrtlevilleState(fetchImpl) : null
  return {
    schemaVersion: 1,
    checkedAt: new Date().toISOString(),
    sourceFingerprint,
    sourceModifiedAt,
    totalFeatures,
    datasets,
    myrtleville,
  }
}
