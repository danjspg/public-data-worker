// Pure planning-site-boundary ingestion helpers shared by the sync job and
// offline tests. No network, database or credential access lives here.

import {
  CORKCITY_APAS_BOUNDARY_SOURCE,
  CORKCITY_APAS_LAYER_URL,
  MAX_PLAUSIBLE_SITE_AREA_M2,
  PLANNING_SITE_BOUNDARY_LAYER_URL,
  PLANNING_SITE_BOUNDARY_SOURCE,
  boundaryAttributeSignature,
  boundaryGeometryHash,
  cleanBoundaryText,
  epochMsToIsoDate,
  isValidAuthorityCode,
  matchApplicationReference,
  normaliseCorkCityApasReference,
  planningBoundaryAuthorityCode,
  planningBoundaryReferenceKey,
  simplifyBoundaryGeometry,
  validateBoundaryGeometry,
} from "./planning-site-boundary.mjs"

export const BOUNDARY_SYNC_JOB_KEY = "planning_site_boundaries_sync_v1"
export const BOUNDARY_AUDIT_JOB_KEY = "planning_site_boundaries_audit_v1"
export const BOUNDARY_SOURCE_SLUGS = Object.freeze({
  npad: PLANNING_SITE_BOUNDARY_SOURCE,
  corkcity: CORKCITY_APAS_BOUNDARY_SOURCE,
})
export const DEFAULT_FULL_SWEEP_INTERVAL_DAYS = 14
export const DEFAULT_GEOMETRY_VERIFICATION_MODULO = 10
export const BOUNDARY_APPLY_BATCH_SIZE = 100
export const BOUNDARY_GEOMETRY_CHUNK_SIZE = 200
export const BOUNDARY_GEOMETRY_CONCURRENCY = 4
export const BOUNDARY_STATUS_COLUMNS = Object.freeze([
  "source", "authority_code", "source_etl_date", "source_feature_count",
  "active_boundary_count", "matched_boundary_count", "matched_application_count",
  "unmatched_boundary_count", "ambiguous_boundary_count", "quarantined_count",
  "last_full_sweep_at", "last_incremental_at", "last_source_change_at", "updated_at",
])

export function resolveBoundarySource(value) {
  const cleaned = String(value ?? "").trim().toLowerCase()
  if (!cleaned) return PLANNING_SITE_BOUNDARY_SOURCE
  if (cleaned === "npad" || cleaned === "national" || cleaned === PLANNING_SITE_BOUNDARY_SOURCE) return PLANNING_SITE_BOUNDARY_SOURCE
  if (cleaned === "corkcity" || cleaned === "cork-city" || cleaned === "corkcity-apas" || cleaned === CORKCITY_APAS_BOUNDARY_SOURCE) return CORKCITY_APAS_BOUNDARY_SOURCE
  throw new Error(`Unknown boundary source: ${value}. Use npad or corkcity.`)
}

export function boundarySyncJobKey(source = PLANNING_SITE_BOUNDARY_SOURCE) {
  return source === PLANNING_SITE_BOUNDARY_SOURCE ? BOUNDARY_SYNC_JOB_KEY : `${BOUNDARY_SYNC_JOB_KEY}:${source}`
}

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

const COMPACT_FIELDS = Object.freeze({
  [PLANNING_SITE_BOUNDARY_SOURCE]: [
    "OBJECTID", "PlanningAuthority", "ApplicationNumber", "ReceivedDate", "ETL_DATE", "AreaofSite",
    "Shape__Area", "Shape__Length", "SiteId", "ApplicationStatus", "ApplicationType", "Decision",
  ],
  [CORKCITY_APAS_BOUNDARY_SOURCE]: [
    "OBJECTID", "PlanningRefNo", "recievedDate", "FileYear", "siteArea", "SHAPE__Area", "SHAPE__Length",
    "appStatus", "appType", "Decision", "decisionDate", "finalgrantdate", "publicStatus",
  ],
})

export function compactBoundaryAttributes(attributes = {}, source = PLANNING_SITE_BOUNDARY_SOURCE) {
  const fields = COMPACT_FIELDS[source] ?? COMPACT_FIELDS[PLANNING_SITE_BOUNDARY_SOURCE]
  const compact = {}
  for (const field of fields) {
    const value = attributes?.[field]
    if (value !== undefined) compact[field] = typeof value === "string" ? value.slice(0, 500) : value
  }
  return compact
}

/**
 * Source-specific attribute extraction. The Cork City APAS layer is a
 * single-authority layer without a PlanningAuthority field; the national layer
 * carries the authority display name on every row.
 */
export function extractBoundarySourceFields({ source = PLANNING_SITE_BOUNDARY_SOURCE, attributes = {} } = {}) {
  if (source === CORKCITY_APAS_BOUNDARY_SOURCE) {
    return {
      planningAuthority: "Cork City Council",
      authorityCode: "CORKCITY",
      applicationNumber: normaliseCorkCityApasReference(attributes?.PlanningRefNo),
      receivedDate: epochMsToIsoDate(attributes?.recievedDate),
      etlDate: null,
      sourceAreaValue: finiteNumberOrNull(attributes?.siteArea),
      sourceSiteId: null,
      rawAttributes: compactBoundaryAttributes(attributes, source),
    }
  }
  const planningAuthority = cleanBoundaryText(attributes?.PlanningAuthority, 120)
  return {
    planningAuthority,
    authorityCode: planningBoundaryAuthorityCode(planningAuthority),
    applicationNumber: cleanBoundaryText(attributes?.ApplicationNumber, 120),
    receivedDate: epochMsToIsoDate(attributes?.ReceivedDate),
    etlDate: epochMsToIsoDate(attributes?.ETL_DATE),
    sourceAreaValue: finiteNumberOrNull(attributes?.AreaofSite),
    sourceSiteId: cleanBoundaryText(attributes?.SiteId, 120) || null,
    rawAttributes: compactBoundaryAttributes(attributes, source),
  }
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
  sourceLayerUrl = null,
  fixedAuthorityCode = null,
}) {
  const layerUrl = sourceLayerUrl ?? (source === CORKCITY_APAS_BOUNDARY_SOURCE ? CORKCITY_APAS_LAYER_URL : PLANNING_SITE_BOUNDARY_LAYER_URL)
  const objectId = Number(attributes?.OBJECTID)
  const extracted = extractBoundarySourceFields({ source, attributes })
  const authorityCode = fixedAuthorityCode ?? extracted.authorityCode
  const applicationNumber = extracted.applicationNumber
  const referenceKey = planningBoundaryReferenceKey(applicationNumber)
  const base = {
    source,
    sourceLayerUrl: layerUrl,
    objectId: Number.isInteger(objectId) && objectId > 0 ? objectId : null,
    planningAuthority: extracted.planningAuthority,
    authorityCode,
    applicationNumber,
    referenceKey,
    sourceSignature: boundaryAttributeSignature(attributes, source),
    rawAttributes: extracted.rawAttributes,
  }

  if (!base.objectId) return { row: null, quarantine: quarantineRecord(base, "missing_object_id", "Source OBJECTID is missing or invalid"), match: null }
  if (!authorityCode) return { row: null, quarantine: quarantineRecord(base, "unknown_authority", `Unrecognised PlanningAuthority: ${base.planningAuthority || "(empty)"}`), match: null }
  if (!applicationNumber) return { row: null, quarantine: quarantineRecord(base, "missing_reference", source === CORKCITY_APAS_BOUNDARY_SOURCE ? "PlanningRefNo is empty" : "ApplicationNumber is empty", geometry), match: null }
  if (geometry == null) return { row: null, quarantine: quarantineRecord(base, "missing_geometry", "Source feature has no geometry", null), match: null }

  const validation = validateBoundaryGeometry(geometry)
  if (!validation.valid) {
    return {
      row: null,
      quarantine: quarantineRecord(base, validation.issues[0]?.code || "invalid_geometry", validation.issues.map((issue) => `${issue.code}: ${issue.detail}`).join("; "), geometry),
      match: null,
      issueCodes: [...new Set(validation.issues.map((issue) => issue.code))],
    }
  }

  const simplified = simplifyBoundaryGeometry(validation.geometry)
  const displayGeometry = simplified.geometry
  const match = applicationIndex
    ? matchApplicationReference(applicationIndex, authorityCode, applicationNumber)
    : { status: "unmatched", reason: "no_application_index", applicationId: null, method: null }

  const row = {
    source,
    source_layer_url: layerUrl,
    source_object_id: base.objectId,
    source_site_id: extracted.sourceSiteId,
    planning_authority: extracted.planningAuthority,
    authority_code: authorityCode,
    application_number: applicationNumber,
    reference_key: referenceKey,
    source_geometry: validation.geometry,
    display_geometry: displayGeometry,
    source_area_value: extracted.sourceAreaValue,
    source_received_date: extracted.receivedDate,
    source_etl_date: extracted.etlDate,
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
 * Validates that a source attribute snapshot is complete and self-consistent
 * before it may be used for change detection or deactivation. Any issue makes
 * the snapshot incomplete; callers must not treat missing rows as deletions.
 */
export function assessBoundarySnapshot({
  source = PLANNING_SITE_BOUNDARY_SOURCE,
  authorityCode,
  sourceName = null,
  expectedCount,
  beforeCount,
  afterCount,
  pageSize,
  pageResults = [],
  rows = [],
} = {}) {
  const issues = []
  const push = (code, detail) => issues.push({ code, detail })
  if (!isValidAuthorityCode(authorityCode)) push("invalid_authority", "Unknown planning authority code")
  if (!Number.isInteger(pageSize) || pageSize <= 0) push("invalid_page_size", "Page size must be a positive integer")
  if (!Number.isInteger(expectedCount) || expectedCount < 0) push("invalid_expected_count", "Expected count is not a non-negative integer")
  if (expectedCount === 0) push("empty_snapshot", "Source reported zero rows for the authority")
  if (beforeCount !== expectedCount) push("count_changed_before_sweep", `Count changed before sweep: expected ${expectedCount}, got ${beforeCount}`)
  if (afterCount !== beforeCount) push("count_changed_during_sweep", `Count changed during sweep: before ${beforeCount}, after ${afterCount}`)

  if (Number.isInteger(expectedCount) && expectedCount > 0 && Number.isInteger(pageSize) && pageSize > 0) {
    const expectedPages = Math.ceil(expectedCount / pageSize)
    if (pageResults.length !== expectedPages) {
      push("page_count_mismatch", `Expected ${expectedPages} pages, got ${pageResults.length}`)
    }
    const expectedOffsets = Array.from({ length: expectedPages }, (_, index) => index * pageSize)
    const seenOffsets = new Set()
    for (const page of pageResults) {
      const offset = Number(page?.offset)
      if (!expectedOffsets.includes(offset)) {
        push("unexpected_page_offset", `Unexpected page offset ${page?.offset}`)
        continue
      }
      if (seenOffsets.has(offset)) {
        push("duplicate_page_offset", `Duplicate page offset ${offset}`)
        continue
      }
      seenOffsets.add(offset)
      const expectedReturned = Math.min(pageSize, expectedCount - offset)
      const returned = Number(page?.returned)
      if (returned !== expectedReturned) {
        push("page_size_mismatch", `Page at offset ${offset} returned ${returned} rows, expected ${expectedReturned}`)
      }
      if (page?.exceededTransferLimit === true && returned !== expectedReturned) {
        push("transfer_limit_truncated", `Page at offset ${offset} was truncated by the server`)
      }
    }
    for (const offset of expectedOffsets) {
      if (!seenOffsets.has(offset)) push("missing_page", `Missing page at offset ${offset}`)
    }
  }

  if (rows.length !== expectedCount) push("row_count_mismatch", `Collected ${rows.length} rows, expected ${expectedCount}`)
  const seenIds = new Set()
  let uniqueObjectIdCount = 0
  let invalidObjectIds = 0
  let authorityMismatches = 0
  const expectedSourceName = sourceName ? cleanBoundaryText(sourceName, 120).toLowerCase() : null
  for (const row of rows) {
    const objectId = Number(row?.OBJECTID)
    if (!Number.isInteger(objectId) || objectId <= 0) {
      invalidObjectIds += 1
      continue
    }
    if (seenIds.has(objectId)) {
      push("duplicate_object_id", `Duplicate source OBJECTID ${objectId}`)
      continue
    }
    seenIds.add(objectId)
    uniqueObjectIdCount += 1
    if (source === PLANNING_SITE_BOUNDARY_SOURCE) {
      const rowCode = planningBoundaryAuthorityCode(row?.PlanningAuthority)
      const rowName = cleanBoundaryText(row?.PlanningAuthority, 120).toLowerCase()
      if (rowCode !== authorityCode || (expectedSourceName && rowName !== expectedSourceName)) {
        authorityMismatches += 1
      }
    }
  }
  if (invalidObjectIds > 0) push("invalid_object_id", `${invalidObjectIds} rows have missing/invalid OBJECTID`)
  if (authorityMismatches > 0) push("authority_mismatch", `${authorityMismatches} rows do not belong to ${authorityCode}`)
  if (uniqueObjectIdCount !== expectedCount && expectedCount > 0) {
    push("unique_object_id_mismatch", `Unique valid OBJECTIDs ${uniqueObjectIdCount} do not equal expected count ${expectedCount}`)
  }

  return {
    complete: issues.length === 0,
    issues,
    uniqueObjectIdCount,
    expectedCount,
    rowCount: rows.length,
    pageCount: pageResults.length,
  }
}

/**
 * Diffs a full authority attribute sweep against stored boundary signatures.
 * Unchanged rows are skipped (no geometry download); new, attribute-changed and
 * reactivated rows are returned for geometry fetch. Active stored rows absent
 * from the complete source sweep are returned for soft deactivation only when
 * the snapshot is complete.
 */
export function diffAuthoritySourceState({
  attributeRows = [],
  storedRows = [],
  forceObjectIds = [],
  source = PLANNING_SITE_BOUNDARY_SOURCE,
  snapshotComplete = true,
} = {}) {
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
    const signature = boundaryAttributeSignature(attributes, source)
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
  if (snapshotComplete) {
    for (const stored of storedRows) {
      const objectId = Number(stored.source_object_id)
      if (stored.is_active !== false && Number.isInteger(objectId) && !currentIds.has(objectId)) {
        removedActiveIds.push(objectId)
      }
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
    snapshotComplete,
  }
}

export function fnv1a32(value) {
  let hash = 0x811c9dc5
  const text = String(value)
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * Deterministic rolling geometry verification sample. Each full sweep verifies
 * one modulo slice (default 1/10) of rows, rotating the slice via generation so
 * every row is re-checked over consecutive full sweeps. Detects geometry-only
 * edits whose area/length attributes did not change.
 */
export function selectGeometryVerificationIds({
  attributeRows = [],
  source = PLANNING_SITE_BOUNDARY_SOURCE,
  authorityCode,
  generation = 0,
  sampleModulo = DEFAULT_GEOMETRY_VERIFICATION_MODULO,
} = {}) {
  const modulo = Math.max(1, Math.floor(Number(sampleModulo) || DEFAULT_GEOMETRY_VERIFICATION_MODULO))
  const selected = []
  for (const attributes of attributeRows) {
    const objectId = Number(attributes?.OBJECTID)
    if (!Number.isInteger(objectId) || objectId <= 0) continue
    const hash = fnv1a32(`${source}:${authorityCode}:${objectId}`)
    const offset = Number.isFinite(Number(generation)) ? Math.abs(Math.trunc(Number(generation))) : 0
    if ((hash + offset) % modulo === 0) selected.push(objectId)
  }
  return selected
}

export function boundaryFreshnessKey(freshness) {
  if (!freshness) return null
  const clean = (value) => (value == null ? "" : String(value))
  const featureCount = Number(freshness.featureCount ?? freshness.feature_count) || 0
  const maxEtl = clean(freshness.maxEtl ?? epochMsToIsoDate(freshness.max_etl))
  const maxReceived = clean(freshness.maxReceived ?? epochMsToIsoDate(freshness.max_received))
  const maxUpdated = clean(freshness.maxUpdated ?? epochMsToIsoDate(freshness.max_updated))
  return `${featureCount}|${maxEtl}|${maxReceived}|${maxUpdated}`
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
  const featureCount = Number(freshness.featureCount ?? freshness.feature_count)
  if (cursorAuthority.freshnessKey != null) {
    if (cursorAuthority.freshnessKey !== boundaryFreshnessKey(freshness)) {
      return { due: true, fullSweep: false, reason: "source_changed" }
    }
    return { due: false, fullSweep: false, reason: "unchanged" }
  }
  const etlDate = freshness.maxEtl != null ? String(freshness.maxEtl) : epochMsToIsoDate(freshness.max_etl)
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
    const code = row?.authority_code
      ? planningBoundaryAuthorityCode(row.authority_code) ?? (isValidAuthorityCode(String(row.authority_code).toUpperCase()) ? String(row.authority_code).toUpperCase() : null)
      : planningBoundaryAuthorityCode(row?.PlanningAuthority)
    if (!code) {
      unknown.push(String(row?.PlanningAuthority ?? row?.authority_code ?? "unknown"))
      continue
    }
    result.set(code, {
      authorityCode: code,
      sourceName: cleanBoundaryText(row?.PlanningAuthority ?? row?.source_name, 120),
      featureCount: Number(row?.feature_count) || 0,
      maxEtl: epochMsToIsoDate(row?.max_etl),
      minEtl: epochMsToIsoDate(row?.min_etl),
      maxReceived: epochMsToIsoDate(row?.max_received),
      minReceived: epochMsToIsoDate(row?.min_received),
      maxUpdated: epochMsToIsoDate(row?.max_updated),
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
    incompleteAuthorities: 0,
    incompleteSnapshots: 0,
    sourceRows: 0,
    unchangedRows: 0,
    newRows: 0,
    changedRows: 0,
    reactivatedRows: 0,
    removedRows: 0,
    geometryVerificationFetched: 0,
    geometryFetched: 0,
    geometryRequests: 0,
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
    deactivatedByQuarantineRows: 0,
    batches: 0,
    apiRetries: 0,
    rematchedRows: 0,
    authoritiesCompleted: 0,
  }
}

export function summariseCounters(counters) {
  return Object.fromEntries(Object.entries(counters).map(([key, value]) => [key, typeof value === "number" && Number.isFinite(value) ? value : 0]))
}

export { MAX_PLAUSIBLE_SITE_AREA_M2 }
