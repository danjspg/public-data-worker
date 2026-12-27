import { PLANNING_ARCHIVE } from "./config.mjs"

const KEYS = PLANNING_ARCHIVE.propertyKeys

export function compactPlanningArchiveProperties(row) {
  if (!row || typeof row !== "object") throw new Error("planning_archive_row_missing")
  const applicationId = String(row.application_id || "").trim()
  if (!/^[0-9a-f-]{36}$/i.test(applicationId)) throw new Error("planning_archive_invalid_application_id")
  const geometryHash = String(row.geometry_hash || "").trim().toLowerCase()
  if (!/^[0-9a-f]{16}$/.test(geometryHash)) throw new Error(`planning_archive_invalid_geometry_hash:${applicationId}`)
  const area = Number(row.area_m2)
  if (!Number.isFinite(area) || area <= 0) throw new Error(`planning_archive_invalid_area:${applicationId}`)
  const boundaryCount = Number(row.boundary_count)
  if (!Number.isInteger(boundaryCount) || boundaryCount < 1) throw new Error(`planning_archive_invalid_boundary_count:${applicationId}`)
  const authorityCode = String(row.authority_code || row.local_authority_code || "").trim().toUpperCase()
  if (!authorityCode) throw new Error(`planning_archive_missing_authority:${applicationId}`)
  const properties = {
    [KEYS.applicationId]: applicationId,
    [KEYS.geometryHash]: geometryHash,
    [KEYS.areaM2]: Math.round(area * 100) / 100,
    [KEYS.boundaryCount]: boundaryCount,
    [KEYS.authorityCode]: authorityCode,
    [KEYS.source]: sourceShort(row.source),
  }
  return properties
}

export function sourceShort(source) {
  const value = String(source || "").trim().toLowerCase()
  if (value === "npad_planning_application_sites") return "npad"
  if (value === "corkcity_apas_arcgis") return "apas"
  return value ? value.slice(0, 12) : "unknown"
}

export function toTippecanoeFeature(row) {
  if (!row?.geometry || typeof row.geometry !== "object") throw new Error(`planning_archive_missing_geometry:${row?.application_id || "unknown"}`)
  return {
    type: "Feature",
    properties: compactPlanningArchiveProperties(row),
    geometry: row.geometry,
  }
}

export function featureRowFingerprint(row) {
  const values = [
    row.application_id,
    row.geometry_hash,
    Number(row.area_m2).toFixed(2),
    Number(row.boundary_count),
    String(row.authority_code || row.local_authority_code || "").toUpperCase(),
    String(row.source || ""),
    String(row.registration_date || ""),
  ]
  return values.join("|")
}
