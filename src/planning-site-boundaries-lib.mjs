// Pure planning-site-boundary ingestion helpers shared by the sync job and
// offline tests. No network, database or credential access lives here.

import {
  MAX_PLAUSIBLE_SITE_AREA_M2,
  PLANNING_SITE_BOUNDARY_LAYER_URL,
  PLANNING_SITE_BOUNDARY_SOURCE,
  arcgisBoundaryAttributeSignature,
  boundaryGeometryHash,
  cleanBoundaryText,
  epochMsToIsoDate,
  matchApplicationReference,
  planningBoundaryAuthorityCode,
  planningBoundaryReferenceKey,
  simplifyBoundaryGeometry,
  validateBoundaryGeometry,
} from "./planning-site-boundary.mjs"

export const BOUNDARY_SYNC_JOB_KEY = "planning_site_boundaries_sync_v1"
export const BOUNDARY_AUDIT_JOB_KEY = "planning_site_boundaries_audit_v1"
export const DEFAULT_FULL_SWEEP_INTERVAL_DAYS = 14
export const BOUNDARY_APPLY_BATCH_SIZE = 100
export const BOUNDARY_GEOMETRY_CHUNK_SIZE = 25
export const BOUNDARY_STATUS_COLUMNS = Object.freeze([
  "authority_code", "source", "source_etl_date", "source_feature_count",
  "active_boundary_count", "matched_boundary_count", "matched_application_count",
  "unmatched_boundary_count", "ambiguous_boundary_count", "quarantined_count",
  "last_full_sweep_at", "last_incremental_at", "last_source_change_at", "updated_at",
])

export function chunkArray(values, size) {
  const list = Array.isArray(values) ? values : []
  const step = Math.max(1, Math.floor(size) || 1)
  const chunks = []
  for (let index = 0; index < list.length; index += step) chunks.push(list.slice(index, index + step))
  return chunks
}

function finiteNumberOrNull(value) {
  if (value === null || value === undefined || value === "") return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

export function compactBoundaryAttributes(attributes = {}) {
  const fields = [
    "OBJECTID", "PlanningAuthority", "ApplicationNumber", "ReceivedDate", "ETL_DATE", "AreaofSite",
    "Shape__Area", "Shape__Length", "SiteId", "ApplicationStatus", "ApplicationType", "Decision",
  ]
  const compact = {}
  for (const field of fields) {
    const value = attributes?.[field]
    if (value !== undefined) compact[field] = typeof value === "string" ? value.slice(0, 500) : value
  }
  return compact
}

function quarantineRecord(base, reasonCode, reasonDetail, geometry = null) {
  return {
    source: base.source,
    source_layer_url: base.sourceLayerUrl,
    source_object_id: base.objectId,
    planning_authority: base.planningAuthority || null,
    authority_code: base.authorityCode || null,
    application_number: base.applicationNumber || null,
    reference_key: base.referenceKey || null,
    reason_code: reasonCode,
    reason_detail: reasonDetail ? String(reasonDetail).slice(0, 500) : null,
    raw_geometry: geometry ?? null,
    raw_attributes: base.rawAttributes ?? null,
    source_signature: base.sourceSignature ?? null,
  }
}

/**
 * Converts one ArcGIS polygon feature (attributes + GeoJSON geometry) into an
 * apply payload row or a quarantine record. Never fabricates or repairs
 * invalid geometries; simplification only affects the display geometry and
 * falls back to the authoritative geometry when needed.
 */
export function buildBoundaryRecord({
  attributes,
  geometry,
  applicationIndex = null,
  source = PLANNING_SITE_BOUNDARY_SOURCE,
  sourceLayerUrl = PLANNING_SITE_BOUNDARY_LAYER_URL,
}) {
  const objectId = Number(attributes?.OBJECTID)
  const planningAuthority = cleanBoundaryText(attributes?.PlanningAuthority, 120)
  const authorityCode = planningBoundaryAuthorityCode(planningAuthority)
  const applicationNumber = cleanBoundaryText(attributes?.ApplicationNumber, 120)
  const referenceKey = planningBoundaryReferenceKey(applicationNumber)
  const base = {
    source,
    sourceLayerUrl,
    objectId: Number.isInteger(objectId) && objectId > 0 ? objectId : null,
    planningAuthority,
    authorityCode,
    applicationNumber,
    referenceKey,
    sourceSignature: arcgisBoundaryAttributeSignature(attributes),
    rawAttributes: compactBoundaryAttributes(attributes),
  }

  if (!base.objectId) return { row: null, quarantine: quarantineRecord(base, "missing_object_id", "Source OBJECTID is missing or invalid"), match: null }
  if (!authorityCode) return { row: null, quarantine: quarantineRecord(base, "unknown_authority", `Unrecognised PlanningAuthority: ${planningAuthority || "(empty)"}`), match: null }
  if (!applicationNumber) return { row: null, quarantine: quarantineRecord(base, "missing_reference", "ApplicationNumber is empty", geometry), match: null }
  if (geometry == null) return { row: null, quarantine: quarantineRecord(base, "missing_geometry", "Source feature has no geometry", null), match: null }

  const validation = validateBoundaryGeometry(geometry)
  if (!validation.valid) {
    const codes = validation.issues.map((issue) => issue.code).join(",")
    return {
      row: null,
      quarantine: quarantineRecord(base, validation.issues[0]?.code || "invalid_geometry", validation.issues.map((issue) => `${issue.code}: ${issue.detail}`).join("; "), geometry),
      match: null,
      issueCodes: [...new Set(validation.issues.map((issue) => issue.code))],
      codes,
    }
  }

  const simplified = simplifyBoundaryGeometry(validation.geometry)
  const displayGeometry = simplified.geometry
  const match = applicationIndex
    ? matchApplicationReference(applicationIndex, authorityCode, applicationNumber)
    : { status: "unmatched", reason: "no_application_index", applicationId: null, method: null }

  const row = {
    source,
    source_layer_url: sourceLayerUrl,
    source_object_id: base.objectId,
    source_site_id: cleanBoundaryText(attributes?.SiteId, 120) || null,
    planning_authority: planningAuthority,
    authority_code: authorityCode,
    application_number: applicationNumber,
    reference_key: referenceKey,
    source_geometry: validation.geometry,
    display_geometry: displayGeometry,
    source_area_value: finiteNumberOrNull(attributes?.AreaofSite),
    source_received_date: epochMsToIsoDate(attributes?.ReceivedDate),
    source_etl_date: epochMsToIsoDate(attributes?.ETL_DATE),
    source_signature: base.sourceSignature,
    geometry_hash: boundaryGeometryHash(validation.geometry),
    validation_status: simplified.simplified ? "valid" : "simplified_source_fallback",
    matched_application_id: match.status === "matched" ? match.applicationId : null,
    match_status: match.status,
    match_method: match.status === "matched" ? match.method : null,
  }
  return { row, quarantine: null, match, issueCodes: [], simplification: { simplified: simplified.simplified, issues: simplified.issues } }
}

/**
 * Deterministically removes exact duplicate geometries for the same matched
 * application (or same unmatched authority/reference) from a single batch:
 * the lowest source OBJECTID is kept, later identical copies are quarantined.
 */
export function deduplicateBoundaryRecords(records) {
  const kept = []
  const duplicates = []
  const groups = new Map()
  const sorted = [...records].sort((left, right) => (left.row?.source_object_id ?? left.quarantine?.source_object_id ?? 0) - (right.row?.source_object_id ?? right.quarantine?.source_object_id ?? 0))
  for (const record of sorted) {
    if (!record?.row) {
      kept.push(record)
      continue
    }
    const row = record.row
    const key = row.matched_application_id
      ? `app:${row.matched_application_id}:${row.geometry_hash}`
      : `ref:${row.authority_code}:${row.reference_key}:${row.geometry_hash}`
    if (!groups.has(key)) {
      groups.set(key, row.source_object_id)
      kept.push(record)
      continue
    }
    const canonicalObjectId = groups.get(key)
    const duplicate = {
      row: null,
      match: record.match,
      quarantine: quarantineRecord({
        source: row.source,
        sourceLayerUrl: row.source_layer_url,
        objectId: row.source_object_id,
        planningAuthority: row.planning_authority,
        authorityCode: row.authority_code,
        applicationNumber: row.application_number,
        referenceKey: row.reference_key,
        sourceSignature: row.source_signature,
        rawAttributes: record.rawAttributes ?? null,
      }, "duplicate_geometry", `Identical geometry already represented by source OBJECTID ${canonicalObjectId}`),
    }
    duplicates.push(duplicate)
  }
  return { records: kept, duplicates }
}

/**
 * Diffs a full authority attribute sweep against stored boundary signatures.
 * Unchanged rows are skipped (no geometry download); new, attribute-changed and
 * reactivated rows are returned for geometry fetch. Active stored rows absent
 * from the complete source sweep are returned for soft deactivation.
 */
export function diffAuthoritySourceState({ attributeRows = [], storedRows = [], forceObjectIds = [] } = {}) {
  const storedById = new Map()
  for (const row of storedRows) storedById.set(Number(row.source_object_id), row)
  const forced = new Set([...forceObjectIds].map(Number).filter(Number.isFinite))
  const currentIds = new Set()
  const changedIds = []
  const newIds = []
  const changedAttributeIds = []
  const reactivatedIds = []
  let unchangedCount = 0
  let sourceRowCount = 0
  for (const attributes of attributeRows) {
    const objectId = Number(attributes?.OBJECTID)
    if (!Number.isInteger(objectId) || objectId <= 0) continue
    sourceRowCount += 1
    currentIds.add(objectId)
    const signature = arcgisBoundaryAttributeSignature(attributes)
    const stored = storedById.get(objectId)
    if (!stored) {
      newIds.push(objectId)
      changedIds.push(objectId)
    } else if (stored.is_active === false) {
      reactivatedIds.push(objectId)
      changedIds.push(objectId)
    } else if (stored.source_signature !== signature) {
      changedAttributeIds.push(objectId)
      changedIds.push(objectId)
    } else if (forced.has(objectId)) {
      changedAttributeIds.push(objectId)
      changedIds.push(objectId)
    } else {
      unchangedCount += 1
    }
  }
  const uniqueChangedIds = [...new Set(changedIds)]
  const removedActiveIds = []
  for (const stored of storedRows) {
    const objectId = Number(stored.source_object_id)
    if (stored.is_active !== false && Number.isInteger(objectId) && !currentIds.has(objectId)) {
      removedActiveIds.push(objectId)
    }
  }
  return {
    sourceRowCount,
    changedIds: uniqueChangedIds,
    newIds,
    changedAttributeIds,
    reactivatedIds,
    removedActiveIds,
    unchangedCount,
    storedCount: storedRows.length,
  }
}

export function authorityDueForSync({
  cursorAuthority = null,
  freshness = null,
  forceFull = false,
  now = new Date(),
  fullSweepIntervalDays = DEFAULT_FULL_SWEEP_INTERVAL_DAYS,
} = {}) {
  if (!cursorAuthority) return { due: true, fullSweep: true, reason: "never_synced" }
  if (cursorAuthority.incomplete) return { due: true, fullSweep: false, reason: "previous_incomplete" }
  if (forceFull) return { due: true, fullSweep: true, reason: "forced_full" }
  const lastFull = cursorAuthority.lastFullSweepAt ? new Date(cursorAuthority.lastFullSweepAt) : null
  const fullDue = !lastFull || Number.isNaN(lastFull.getTime()) ||
    (now.getTime() - lastFull.getTime()) >= fullSweepIntervalDays * 86_400_000
  if (fullDue) return { due: true, fullSweep: true, reason: "full_sweep_due" }
  if (!freshness) return { due: true, fullSweep: false, reason: "freshness_unknown" }
  const etlDate = freshness.maxEtl != null ? String(freshness.maxEtl) : epochMsToIsoDate(freshness.max_etl)
  const featureCount = Number(freshness.featureCount ?? freshness.feature_count)
  if (cursorAuthority.etlDate !== etlDate || Number(cursorAuthority.featureCount) !== featureCount) {
    return { due: true, fullSweep: false, reason: "source_changed" }
  }
  return { due: false, fullSweep: false, reason: "unchanged" }
}

/**
 * Normalises ArcGIS grouped freshness rows by authority code. Unknown names
 * are reported separately and never guessed into an authority.
 */
export function freshnessByAuthority(rows = []) {
  const result = new Map()
  const unknown = []
  for (const row of rows) {
    const code = planningBoundaryAuthorityCode(row?.PlanningAuthority)
    if (!code) {
      unknown.push(String(row?.PlanningAuthority ?? "unknown"))
      continue
    }
    result.set(code, {
      sourceName: cleanBoundaryText(row?.PlanningAuthority, 120),
      featureCount: Number(row?.feature_count) || 0,
      maxEtl: epochMsToIsoDate(row?.max_etl),
      minEtl: epochMsToIsoDate(row?.min_etl),
      maxReceived: epochMsToIsoDate(row?.max_received),
      minReceived: epochMsToIsoDate(row?.min_received),
    })
  }
  return { byAuthority: result, unknown }
}

/**
 * Builds the JSON payload accepted by openlist_planning_site_boundaries_apply.
 * Geometry is sent as GeoJSON; the database recomputes validity and area.
 */
export function toApplyPayloadRow(row) {
  return {
    source: row.source,
    source_layer_url: row.source_layer_url,
    source_object_id: row.source_object_id,
    source_site_id: row.source_site_id ?? null,
    planning_authority: row.planning_authority,
    authority_code: row.authority_code,
    application_number: row.application_number,
    reference_key: row.reference_key,
    source_geometry: row.source_geometry,
    display_geometry: row.display_geometry,
    source_area_value: row.source_area_value ?? null,
    source_received_date: row.source_received_date ?? null,
    source_etl_date: row.source_etl_date ?? null,
    source_signature: row.source_signature,
    geometry_hash: row.geometry_hash,
    validation_status: row.validation_status ?? "valid",
    matched_application_id: row.matched_application_id ?? null,
    match_status: row.match_status ?? "unmatched",
    match_method: row.match_method ?? null,
  }
}

export function toQuarantinePayloadRecord(record) {
  return {
    source: record.source,
    source_layer_url: record.source_layer_url,
    source_object_id: record.source_object_id,
    planning_authority: record.planning_authority ?? null,
    authority_code: record.authority_code ?? null,
    application_number: record.application_number ?? null,
    reference_key: record.reference_key ?? null,
    reason_code: record.reason_code,
    reason_detail: record.reason_detail ?? null,
    raw_geometry: record.raw_geometry ?? null,
    raw_attributes: record.raw_attributes ?? null,
    source_signature: record.source_signature ?? null,
  }
}

export function emptyAuthorityCounters() {
  return {
    authorities: 0,
    skippedAuthorities: 0,
    sourceRows: 0,
    unchangedRows: 0,
    newRows: 0,
    changedRows: 0,
    reactivatedRows: 0,
    removedRows: 0,
    geometryFetched: 0,
    validRows: 0,
    invalidGeometryRows: 0,
    duplicateGeometryRows: 0,
    matchedRows: 0,
    unmatchedRows: 0,
    ambiguousRows: 0,
    appliedInserted: 0,
    appliedUpdated: 0,
    appliedUnchanged: 0,
    rejectedByDatabase: 0,
    quarantinedRows: 0,
    batches: 0,
    apiRetries: 0,
  }
}

export function summariseCounters(counters) {
  return Object.fromEntries(Object.entries(counters).map(([key, value]) => [key, typeof value === "number" && Number.isFinite(value) ? value : 0]))
}

export { MAX_PLAUSIBLE_SITE_AREA_M2 }
