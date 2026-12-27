import { createHash } from "node:crypto"
import { resolveDataset } from "../geo/config.mjs"
import { ArcGisClient } from "../geo/arcgis.mjs"
import { stableStringify } from "../geo/geometry.mjs"
import { ZONING_ARCHIVE, zoningArchiveGeneration } from "./config.mjs"

export const ZONING_ARCHIVE_DATASETS = Object.freeze(
  Object.fromEntries(ZONING_ARCHIVE.layers.map((layer) => [layer, resolveDataset(ZONING_ARCHIVE.datasetIds[layer])[0]])),
)

const REQUIRED_FIELDS = Object.freeze({
  gzt: ["OBJECTID", "LA_NAME", "ZONE_GZT", "ZONE_ORIG", "PLAN_NAME"],
  rzlt: ["PARCEL_ID", "LOCAL_AUTHORITY_NAME", "ZONE_GZT"],
})

function sha256(value) {
  return createHash("sha256").update(String(value)).digest("hex")
}

function htmlToText(value) {
  return String(value ?? "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim()
}

export function verifyZoningArchiveLicence(item, layer) {
  if (String(item?.access ?? "") !== "public") {
    throw new Error(`zoning ${layer}: source item is not public`)
  }
  const text = htmlToText(item?.licenseInfo).toLowerCase()
  const licenceOk = text.includes("creativecommons.org/licenses/by/4.0")
    || (text.includes("creative commons attribution 4.0") && (text.includes("cc-by") || text.includes("cc by")))
  if (!licenceOk) throw new Error(`zoning ${layer}: expected CC BY 4.0 licence text is missing`)
}

export function verifyZoningArchiveLayer(layer, version, dataset) {
  const layerMeta = version?.layerMeta ?? {}
  const fields = new Set((layerMeta.fields ?? []).map((field) => String(field.name)))
  const required = [...new Set([...(dataset.keyFields ?? []), ...(REQUIRED_FIELDS[layer] ?? [])])]
  const missing = required.filter((name) => !fields.has(name))
  if (missing.length) throw new Error(`zoning ${layer}: missing expected fields: ${missing.join(", ")}`)
  if (String(layerMeta.geometryType ?? "") !== "esriGeometryPolygon") {
    throw new Error(`zoning ${layer}: expected polygon geometry`)
  }
  if (!Number.isInteger(version?.count) || version.count <= 0) {
    throw new Error(`zoning ${layer}: source returned an invalid feature count`)
  }
}

function sourceModifiedFromVersion(sourceVersion, fallback) {
  const match = / @ (\d{4}-\d{2}-\d{2}T[0-9:.]+Z)$/.exec(String(sourceVersion ?? "").trim())
  if (match) return match[1]
  return fallback
}

function isoDate(value) {
  if (value === null || value === undefined || value === "") return null
  const parsed = new Date(Number(value) || value)
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null
}

async function fetchItem(itemId, fetchImpl) {
  const response = await fetchImpl(`https://www.arcgis.com/sharing/rest/content/items/${encodeURIComponent(itemId)}?f=json`, {
    headers: { accept: "application/json", "cache-control": "no-cache", "user-agent": "OpenListZoningArchive/1.0 (+https://www.openlist.ie)" },
    signal: AbortSignal.timeout(30000),
  })
  if (!response.ok) throw new Error(`arcgis_item_http_${response.status}`)
  const item = await response.json()
  if (!item || typeof item !== "object" || item.error) throw new Error(`arcgis_item_invalid:${String(item?.error?.message || "unknown").slice(0, 120)}`)
  return item
}

export function combineZoningArchiveFingerprint(layers) {
  const entries = ZONING_ARCHIVE.layers.map((layer) => {
    const item = layers?.[layer] ?? {}
    return {
      layer,
      datasetId: item.datasetId || ZONING_ARCHIVE.datasetIds[layer],
      itemId: item.itemId || null,
      layerId: item.layerId ?? null,
      itemModifiedUtc: item.itemModifiedUtc || null,
      sourceModifiedAt: item.sourceModifiedAt || null,
      featureCount: Number(item.featureCount ?? 0),
      layerFingerprint: item.layerFingerprint || null,
      sourceVersion: item.sourceVersion || null,
    }
  })
  return sha256(stableStringify(entries))
}

export async function checkZoningArchiveSource({
  fetchImpl = fetch,
  arcgisClient = undefined,
} = {}) {
  const client = arcgisClient || new ArcGisClient({ fetchImpl })
  const layers = {}
  for (const layer of ZONING_ARCHIVE.layers) {
    const dataset = ZONING_ARCHIVE_DATASETS[layer]
    const version = await client.sourceVersion(dataset)
    verifyZoningArchiveLayer(layer, version, dataset)
    const itemId = version.serviceMeta?.serviceItemId || null
    if (!itemId) throw new Error(`zoning ${layer}: official source item id unavailable`)
    const item = await fetchItem(itemId, fetchImpl)
    verifyZoningArchiveLicence(item, layer)
    const layerMeta = version.layerMeta ?? {}
    const dataLastEditDate = layerMeta.editingInfo?.dataLastEditDate ?? layerMeta.editingInfo?.lastEditDate ?? null
    const itemModifiedUtc = isoDate(item.modified)
    const editingLastEditUtc = isoDate(layerMeta.editingInfo?.lastEditDate)
    const editingDataLastEditUtc = isoDate(dataLastEditDate)
    const fallbackModified = itemModifiedUtc || editingLastEditUtc || editingDataLastEditUtc
    const sourceModifiedAt = sourceModifiedFromVersion(version.sourceVersion, fallbackModified)
    if (!sourceModifiedAt || !Number.isFinite(Date.parse(sourceModifiedAt))) {
      throw new Error(`zoning ${layer}: source modification date unavailable`)
    }
    if (!/^[0-9a-f]{64}$/.test(String(version.fingerprint || ""))) {
      throw new Error(`zoning ${layer}: source fingerprint invalid`)
    }
    layers[layer] = {
      layer,
      datasetId: dataset.id,
      title: dataset.title,
      publisher: dataset.publisher,
      licence: dataset.licence,
      licenceUrl: dataset.licenceUrl,
      attribution: dataset.attribution,
      homepageUrl: dataset.homepageUrl,
      itemId,
      layerId: version.layerId,
      layerName: layerMeta.name || dataset.title,
      geometryType: layerMeta.geometryType,
      fieldsOk: true,
      licenceOk: true,
      itemModifiedUtc,
      sourceModifiedAt,
      editingLastEditUtc,
      editingDataLastEditUtc,
      featureCount: version.count,
      sourceVersion: version.sourceVersion,
      layerFingerprint: version.fingerprint,
    }
  }
  const totalFeatures = Object.values(layers).reduce((sum, item) => sum + item.featureCount, 0)
  const sourceFingerprint = combineZoningArchiveFingerprint(layers)
  const sourceModifiedAt = Object.values(layers)
    .map((item) => item.sourceModifiedAt)
    .filter(Boolean)
    .sort()
    .at(-1)
  return {
    schemaVersion: 1,
    checkedAt: new Date().toISOString(),
    sourceFingerprint,
    sourceModifiedAt,
    totalFeatures,
    layers,
  }
}

export function validateZoningArchiveSource(source) {
  if (!source || typeof source !== "object") return false
  if (!/^[0-9a-f]{64}$/.test(String(source.sourceFingerprint || ""))) return false
  if (!Number.isFinite(Date.parse(source.sourceModifiedAt || ""))) return false
  for (const layer of ZONING_ARCHIVE.layers) {
    const entry = source.layers?.[layer]
    if (!entry || entry.licenceOk !== true || entry.fieldsOk !== true) return false
    if (!Number.isInteger(entry.featureCount) || entry.featureCount <= 0) return false
    if (!/^[0-9a-f]{64}$/.test(String(entry.layerFingerprint || ""))) return false
  }
  return true
}

export { zoningArchiveGeneration }
