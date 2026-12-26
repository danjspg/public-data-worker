// Deterministic helpers for OpenList planning application site boundaries.
//
// No network, browser or framework imports: this module is shared by the
// OpenList server/browser tests and the public-data-worker ingestion job.
// The authoritative source is the National Planning Application Database
// "Planning Application Sites" polygon layer published by the Department of
// Housing, Local Government and Heritage under CC BY 4.0.

import { createHash } from "node:crypto"

export const PLANNING_SITE_BOUNDARY_SOURCE = "npad_planning_application_sites"
export const PLANNING_SITE_BOUNDARY_LAYER_URL =
  "https://services.arcgis.com/NzlPQPKn5QF9v2US/arcgis/rest/services/IrishPlanningApplications/FeatureServer/1"
export const PLANNING_SITE_BOUNDARY_ITEM_URL =
  "https://www.arcgis.com/home/item.html?id=8f69dffe26324ba3acc653cf6cb5cf8b"
export const CORKCITY_APAS_BOUNDARY_SOURCE = "corkcity_apas_arcgis"
export const CORKCITY_APAS_LAYER_URL =
  "https://services-eu1.arcgis.com/f0ZQOHXBIeLonX0V/arcgis/rest/services/PlanningPolygonAPAS_view/FeatureServer/0"
export const CORKCITY_APAS_ITEM_URL =
  "https://services-eu1.arcgis.com/f0ZQOHXBIeLonX0V/arcgis/rest/services/PlanningPolygonAPAS_view/FeatureServer/0"
// Deterministic source precedence for an application that has active matched
// boundaries from more than one official source: lower number wins. Cork City
// Council's own official APAS polygon layer takes precedence over the national
// merged feed for Cork City applications; the national feed remains the
// fallback where APAS has no valid matched boundary.
export const PLANNING_SITE_BOUNDARY_SOURCE_PRIORITY = Object.freeze({
  [CORKCITY_APAS_BOUNDARY_SOURCE]: 1,
  [PLANNING_SITE_BOUNDARY_SOURCE]: 2,
})
export const PLANNING_BOUNDARY_SOURCE_KEYS = Object.freeze([
  PLANNING_SITE_BOUNDARY_SOURCE,
  CORKCITY_APAS_BOUNDARY_SOURCE,
])
export const PLANNING_SITE_BOUNDARY_ATTRIBUTION =
  "Department of Housing, Local Government and Heritage — National Planning Application Database (Planning Application Sites), CC BY 4.0"
export const PLANNING_SITE_BOUNDARY_DISCLAIMER =
  "Mapped planning application site boundary. Indicative only; not a legal property or ownership boundary."

// Display geometry simplification tolerance in WGS84 degrees (~1.5 m north-south).
// The authoritative source geometry is always retained separately.
export const PLANNING_SITE_BOUNDARY_SIMPLIFY_TOLERANCE = 0.000015
// Generous island-of-Ireland envelope used to reject corrupt coordinates.
export const IRELAND_BOUNDARY_ENVELOPE = Object.freeze({
  south: 51.0,
  west: -11.2,
  north: 55.8,
  east: -5.0,
})
// A planning application site above 10,000 ha (100 km²) is treated as corrupt
// for this dataset; the largest real sites are well below this ceiling.
export const MAX_PLAUSIBLE_SITE_AREA_M2 = 100_000_000
export const MAX_BOUNDARY_PARTS = 500

const AUTHORITY_NAME_ALIASES = new Map([
  ["cork county council", "CORKCOCO"],
  ["cork city council", "CORKCITY"],
  ["dublin city council", "DUBLINCITY"],
  ["fingal county council", "FINGAL"],
  ["south dublin county council", "SOUTHDUBLIN"],
  ["dun laoghaire rathdown county council", "DLR"],
  ["dun laoghaire-rathdown county council", "DLR"],
  ["dlr county council", "DLR"],
  ["kildare county council", "KILDARE"],
  ["galway county council", "GALWAYCOCO"],
  ["galway city council", "GALWAYCITY"],
  ["meath county council", "MEATH"],
  ["wicklow county council", "WICKLOW"],
  ["limerick county council", "LIMERICK"],
  ["limerick city and county council", "LIMERICK"],
  ["waterford city and county council", "WATERFORD"],
  ["waterford county council", "WATERFORD"],
  ["donegal county council", "DONEGAL"],
  ["wexford county council", "WEXFORD"],
  ["tipperary county council", "TIPPERARY"],
  ["kerry county council", "KERRY"],
  ["mayo county council", "MAYO"],
  ["clare county council", "CLARE"],
  ["louth county council", "LOUTH"],
  ["laois county council", "LAOIS"],
  ["kilkenny county council", "KILKENNY"],
  ["offaly county council", "OFFALY"],
  ["cavan county council", "CAVAN"],
  ["roscommon county council", "ROSCOMMON"],
  ["westmeath county council", "WESTMEATH"],
  ["monaghan county council", "MONAGHAN"],
  ["sligo county council", "SLIGO"],
  ["carlow county council", "CARLOW"],
  ["longford county council", "LONGFORD"],
  ["leitrim county council", "LEITRIM"],
])

export const PLANNING_BOUNDARY_AUTHORITY_CODES = Object.freeze(
  [...new Set(AUTHORITY_NAME_ALIASES.values())].sort()
)

const AUTHORITY_CODE_SET = new Set(PLANNING_BOUNDARY_AUTHORITY_CODES)

function normaliseAuthorityLookupKey(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
}

/** Maps a planning authority display name (including variants) to an OpenList authority code. */
export function planningBoundaryAuthorityCode(value) {
  if (value == null) return null
  const raw = String(value).normalize("NFKC").trim()
  if (!raw) return null
  const upper = raw.toUpperCase()
  if (AUTHORITY_CODE_SET.has(upper)) return upper
  return AUTHORITY_NAME_ALIASES.get(normaliseAuthorityLookupKey(raw)) ?? null
}

export function cleanBoundaryText(value, maxLength = 500) {
  if (value == null) return ""
  const text = String(value).normalize("NFKC").replace(/\s+/g, " ").trim()
  return text.length > maxLength ? text.slice(0, maxLength) : text
}

// Conservative reference canonicalisation used only when an exact reference
// cannot be matched. Removes whitespace and unifies slash/dash variants but
// never infers or drops leading zeros or numeric characters.
export function planningBoundaryReferenceKey(value) {
  return cleanBoundaryText(value, 120)
    .toUpperCase()
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/\\/g, "/")
    .replace(/\s+/g, "")
}

// Cork City Council's APAS layer stores references with a slash after the
// two-digit year (e.g. "26/45254"), while NPAD and OpenList store the same
// reference without it ("2645254"). Apply only this documented source-specific
// mapping so exact reference matching attaches Cork City applications.
export function normaliseCorkCityApasReference(value) {
  const cleaned = cleanBoundaryText(value, 120).replace(/\s+/g, "")
  const match = /^(\d{2})\/(.+)$/.exec(cleaned)
  return (match ? `${match[1]}${match[2]}` : cleaned).toUpperCase()
}

export function isKnownBoundarySource(source) {
  return typeof source === "string" && Object.prototype.hasOwnProperty.call(PLANNING_SITE_BOUNDARY_SOURCE_PRIORITY, source)
}

export function boundarySourcePriority(source) {
  if (isKnownBoundarySource(source)) return PLANNING_SITE_BOUNDARY_SOURCE_PRIORITY[source]
  return 9
}

export function isValidAuthorityCode(value) {
  return typeof value === "string" && AUTHORITY_CODE_SET.has(value)
}

/**
 * Indexes OpenList applications for deterministic boundary matching.
 * Each entry is `{ id, local_authority_code, reference }`.
 */
export function createApplicationReferenceIndex(applications = []) {
  const index = new Map()
  for (const application of applications) {
    if (!application?.id || !isValidAuthorityCode(application.local_authority_code)) continue
    const authority = application.local_authority_code
    let bucket = index.get(authority)
    if (!bucket) {
      bucket = { exact: new Map(), canonical: new Map() }
      index.set(authority, bucket)
    }
    const exact = cleanBoundaryText(application.reference, 120)
    if (!exact) continue
    const canonical = planningBoundaryReferenceKey(exact)
    addToSetMap(bucket.exact, exact, String(application.id))
    addToSetMap(bucket.canonical, canonical, String(application.id))
    // Cork City APAS source references are normalised to the slashless form
    // (e.g. 26/45088 -> 2645088). OpenList contains both legacy slashless
    // references and current official Council references with a year slash;
    // index the canonical alias so both match deterministically.
    if (authority === "CORKCITY") {
      const corkCanonical = normaliseCorkCityApasReference(exact)
      if (corkCanonical) addToSetMap(bucket.canonical, corkCanonical, String(application.id))
    }
  }
  return index
}

/**
 * Matches one polygon reference against OpenList applications. Never guesses:
 * zero candidates is unmatched, more than one distinct application is ambiguous.
 */
export function matchApplicationReference(index, authorityCode, rawReference) {
  const code = planningBoundaryAuthorityCode(authorityCode) ?? (isValidAuthorityCode(authorityCode) ? authorityCode : null)
  const reference = cleanBoundaryText(rawReference, 120)
  if (!code) return { status: "unmatched", reason: "unknown_authority", applicationId: null, method: null }
  if (!reference) return { status: "unmatched", reason: "missing_reference", applicationId: null, method: null }
  const bucket = index?.get?.(code)
  if (!bucket) return { status: "unmatched", reason: "no_application_reference", applicationId: null, method: null }

  const canonical = planningBoundaryReferenceKey(reference)
  const exactIds = bucket.exact.get(reference) ?? new Set()
  const canonicalIds = bucket.canonical.get(canonical) ?? new Set()
  const candidates = new Set([...exactIds, ...canonicalIds])
  if (candidates.size === 1) {
    const [applicationId] = candidates
    return {
      status: "matched",
      reason: null,
      applicationId,
      method: exactIds.has(applicationId) ? "exact_reference" : "normalised_reference",
    }
  }
  if (candidates.size > 1) {
    return { status: "ambiguous", reason: "multiple_applications", applicationId: null, method: null, candidateCount: candidates.size }
  }
  return { status: "unmatched", reason: "no_application_reference", applicationId: null, method: null }
}

function addToSetMap(map, key, value) {
  let set = map.get(key)
  if (!set) {
    set = new Set()
    map.set(key, set)
  }
  set.add(value)
}

function isFinitePoint(point) {
  return Array.isArray(point) && point.length >= 2 && Number.isFinite(point[0]) && Number.isFinite(point[1])
}

function roundCoordinate(value) {
  return Math.round(value * 1e7) / 1e7
}

function samePoint(a, b) {
  return a[0] === b[0] && a[1] === b[1]
}

/** Normalises a GeoJSON ring: finite numbers, duplicates removed, closed. */
export function normaliseBoundaryRing(ring) {
  if (!Array.isArray(ring)) return null
  const points = []
  for (const point of ring) {
    if (!isFinitePoint(point)) return null
    const next = [roundCoordinate(point[0]), roundCoordinate(point[1])]
    if (next[0] < -180 || next[0] > 180 || next[1] < -90 || next[1] > 90) return null
    if (!points.length || !samePoint(points[points.length - 1], next)) points.push(next)
  }
  if (points.length > 1 && samePoint(points[0], points[points.length - 1])) points.pop()
  if (points.length < 3) return null
  points.push([points[0][0], points[0][1]])
  return points
}

/** Signed planar shoelace area in coordinate units squared; positive = counter-clockwise. */
export function signedRingArea(ring) {
  let sum = 0
  for (let index = 0; index < ring.length - 1; index += 1) {
    const [x1, y1] = ring[index]
    const [x2, y2] = ring[index + 1]
    sum += x1 * y2 - x2 * y1
  }
  return sum / 2
}

function orientRing(ring, counterClockwise) {
  const positive = signedRingArea(ring) > 0
  if (positive === counterClockwise) return ring
  return [...ring].reverse()
}

function pointOnSegment(point, a, b) {
  const cross = (point[1] - a[1]) * (b[0] - a[0]) - (point[0] - a[0]) * (b[1] - a[1])
  if (Math.abs(cross) > 1e-14) return false
  return (
    point[0] <= Math.max(a[0], b[0]) + 1e-14 &&
    point[0] >= Math.min(a[0], b[0]) - 1e-14 &&
    point[1] <= Math.max(a[1], b[1]) + 1e-14 &&
    point[1] >= Math.min(a[1], b[1]) - 1e-14
  )
}

function orientation(a, b, c) {
  const value = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
  if (Math.abs(value) <= 1e-14) return 0
  return value > 0 ? 1 : -1
}

function segmentsIntersect(a, b, c, d) {
  const o1 = orientation(a, b, c)
  const o2 = orientation(a, b, d)
  const o3 = orientation(c, d, a)
  const o4 = orientation(c, d, b)
  if (o1 !== o2 && o3 !== o4) return true
  if (o1 === 0 && pointOnSegment(c, a, b)) return true
  if (o2 === 0 && pointOnSegment(d, a, b)) return true
  if (o3 === 0 && pointOnSegment(a, c, d)) return true
  if (o4 === 0 && pointOnSegment(b, c, d)) return true
  return false
}

function ringSelfIntersects(ring, { skipAdjacent = true } = {}) {
  const count = ring.length - 1
  if (count < 3) return true
  const boxes = []
  for (let index = 0; index < count; index += 1) {
    const a = ring[index]
    const b = ring[index + 1]
    boxes.push([
      Math.min(a[0], b[0]),
      Math.min(a[1], b[1]),
      Math.max(a[0], b[0]),
      Math.max(a[1], b[1]),
    ])
  }
  for (let i = 0; i < count; i += 1) {
    const a = ring[i]
    const b = ring[i + 1]
    for (let j = i + 1; j < count; j += 1) {
      if (skipAdjacent && (j === i + 1 || (i === 0 && j === count - 1))) continue
      const boxI = boxes[i]
      const boxJ = boxes[j]
      if (boxI[2] < boxJ[0] || boxJ[2] < boxI[0] || boxI[3] < boxJ[1] || boxJ[3] < boxI[1]) continue
      if (segmentsIntersect(a, b, ring[j], ring[j + 1])) return true
    }
  }
  return false
}

function pointInRing(point, ring) {
  let inside = false
  for (let i = 0, j = ring.length - 2; i < ring.length - 1; j = i++) {
    const [xi, yi] = ring[i]
    const [xj, yj] = ring[j]
    const intersects = yi > point[1] !== yj > point[1] &&
      point[0] < ((xj - xi) * (point[1] - yi)) / (yj - yi) + xi
    if (intersects) inside = !inside
  }
  return inside
}

function ringIntersectsRing(a, b) {
  const countA = a.length - 1
  const countB = b.length - 1
  for (let i = 0; i < countA; i += 1) {
    const a1 = a[i]
    const a2 = a[i + 1]
    const aBox = [Math.min(a1[0], a2[0]), Math.min(a1[1], a2[1]), Math.max(a1[0], a2[0]), Math.max(a1[1], a2[1])]
    for (let j = 0; j < countB; j += 1) {
      const b1 = b[j]
      const b2 = b[j + 1]
      if (aBox[2] < Math.min(b1[0], b2[0]) || Math.max(b1[0], b2[0]) < aBox[0] ||
          aBox[3] < Math.min(b1[1], b2[1]) || Math.max(b1[1], b2[1]) < aBox[1]) continue
      if (segmentsIntersect(a1, a2, b1, b2)) return true
    }
  }
  return false
}

/** Spherical polygon area on a sphere of mean Earth radius; used for worker-side sanity checks. */
export function sphericalRingAreaM2(ring) {
  const radius = 6_371_008.8
  let total = 0
  for (let index = 0; index < ring.length - 1; index += 1) {
    const [lon1, lat1] = ring[index]
    const [lon2, lat2] = ring[index + 1]
    const p1 = (lat1 * Math.PI) / 180
    const p2 = (lat2 * Math.PI) / 180
    const dLon = ((lon2 - lon1) * Math.PI) / 180
    total += dLon * (2 + Math.sin(p1) + Math.sin(p2))
  }
  return Math.abs((total * radius * radius) / 2)
}

export function multiPolygonAreaM2(multiPolygon) {
  let total = 0
  for (const polygon of multiPolygon?.coordinates ?? []) {
    for (let ringIndex = 0; ringIndex < polygon.length; ringIndex += 1) {
      const ring = polygon[ringIndex]
      const area = sphericalRingAreaM2(ring)
      if (ringIndex === 0) total += area
      else total -= area
    }
  }
  return Math.max(0, total)
}

export function geometryBoundingBox(multiPolygon) {
  let minLng = Infinity
  let minLat = Infinity
  let maxLng = -Infinity
  let maxLat = -Infinity
  for (const polygon of multiPolygon?.coordinates ?? []) {
    for (const ring of polygon) {
      for (const [lng, lat] of ring) {
        if (lng < minLng) minLng = lng
        if (lat < minLat) minLat = lat
        if (lng > maxLng) maxLng = lng
        if (lat > maxLat) maxLat = lat
      }
    }
  }
  if (!Number.isFinite(minLng)) return null
  return { minLng, minLat, maxLng, maxLat, west: minLng, south: minLat, east: maxLng, north: maxLat }
}

export function multiPolygonCentroid(multiPolygon) {
  let totalArea = 0
  let weightedLng = 0
  let weightedLat = 0
  for (const polygon of multiPolygon?.coordinates ?? []) {
    const ring = polygon?.[0]
    if (!ring || ring.length < 4) continue
    let area = 0
    let cx = 0
    let cy = 0
    for (let index = 0; index < ring.length - 1; index += 1) {
      const [x1, y1] = ring[index]
      const [x2, y2] = ring[index + 1]
      const cross = x1 * y2 - x2 * y1
      area += cross
      cx += (x1 + x2) * cross
      cy += (y1 + y2) * cross
    }
    area /= 2
    if (Math.abs(area) < 1e-18) continue
    cx /= 6 * area
    cy /= 6 * area
    totalArea += Math.abs(area)
    weightedLng += cx * Math.abs(area)
    weightedLat += cy * Math.abs(area)
  }
  if (!(totalArea > 0)) return null
  return { lng: roundCoordinate(weightedLng / totalArea), lat: roundCoordinate(weightedLat / totalArea) }
}

function isInsideIreland(lng, lat, envelope = IRELAND_BOUNDARY_ENVELOPE) {
  return lng >= envelope.west && lng <= envelope.east && lat >= envelope.south && lat <= envelope.north
}

/**
 * Validates and normalises a GeoJSON Polygon or MultiPolygon.
 * Returns `{ valid, issues, geometry }`; `geometry` is null when invalid.
 */
export function validateBoundaryGeometry(input, options = {}) {
  const {
    enforceIreland = true,
    maxParts = MAX_BOUNDARY_PARTS,
    maxAreaM2 = MAX_PLAUSIBLE_SITE_AREA_M2,
  } = options
  const issues = []
  const push = (code, detail) => issues.push({ code, detail })
  if (!input || typeof input !== "object") {
    push("missing_geometry", "Geometry is missing")
    return { valid: false, issues, geometry: null }
  }
  let polygons
  if (input.type === "Polygon") polygons = [input.coordinates]
  else if (input.type === "MultiPolygon") polygons = input.coordinates
  else {
    push("not_polygon", `Unsupported geometry type: ${String(input.type)}`)
    return { valid: false, issues, geometry: null }
  }
  if (!Array.isArray(polygons) || polygons.length === 0) {
    push("empty_geometry", "Geometry has no polygons")
    return { valid: false, issues, geometry: null }
  }

  const normalisedPolygons = []
  let firstRingCount = 0
  for (const polygon of polygons) {
    if (!Array.isArray(polygon) || polygon.length === 0) {
      push("empty_polygon", "Polygon has no rings")
      continue
    }
    const rings = []
    for (let ringIndex = 0; ringIndex < polygon.length; ringIndex += 1) {
      const ring = normaliseBoundaryRing(polygon[ringIndex])
      if (!ring) {
        push("invalid_ring", `Ring ${ringIndex} has fewer than 3 distinct finite coordinates`)
        continue
      }
      if (ringSelfIntersects(ring)) {
        push("self_intersecting_ring", `Ring ${ringIndex} self-intersects`)
        continue
      }
      const area = signedRingArea(ring)
      if (Math.abs(area) < 1e-14) {
        push("zero_area_ring", `Ring ${ringIndex} has zero area`)
        continue
      }
      const ringAreaM2 = sphericalRingAreaM2(ring)
      if (ringAreaM2 < 0.01) {
        push("tiny_ring", `Ring ${ringIndex} is smaller than 0.01 m²`)
        continue
      }
      rings.push(ring)
    }
    if (!rings.length) continue

    const shell = orientRing(rings[0], true)
    if (enforceIreland) {
      const outside = shell.some(([lng, lat]) => !isInsideIreland(lng, lat))
      if (outside) {
        push("outside_ireland", "Polygon shell has coordinates outside the Ireland envelope")
        continue
      }
    }
    const holes = []
    let holesValid = true
    for (let holeIndex = 1; holeIndex < rings.length; holeIndex += 1) {
      const hole = orientRing(rings[holeIndex], false)
      const sample = hole[0]
      if (!pointInRing(sample, shell)) {
        push("hole_outside_shell", `Hole ${holeIndex} is outside its shell`)
        holesValid = false
        break
      }
      if (ringIntersectsRing(shell, hole)) {
        push("hole_intersects_shell", `Hole ${holeIndex} intersects its shell`)
        holesValid = false
        break
      }
      if (holes.some((existing) => ringIntersectsRing(existing, hole))) {
        push("holes_intersect", `Hole ${holeIndex} intersects another hole`)
        holesValid = false
        break
      }
      holes.push(hole)
    }
    if (!holesValid) continue
    firstRingCount += 1
    normalisedPolygons.push([shell, ...holes])
  }

  if (!normalisedPolygons.length) {
    if (!issues.length) push("empty_geometry", "Geometry has no valid polygons")
    return { valid: false, issues, geometry: null }
  }
  if (firstRingCount > maxParts) {
    push("too_many_parts", `Geometry has ${firstRingCount} parts (max ${maxParts})`)
    return { valid: false, issues, geometry: null }
  }

  const geometry = { type: "MultiPolygon", coordinates: normalisedPolygons }
  if (multipartRingsConflict(geometry)) {
    push("overlapping_parts", "MultiPolygon parts overlap or share boundary segments")
    return { valid: false, issues, geometry: null }
  }
  const areaM2 = multiPolygonAreaM2(geometry)
  if (!(areaM2 > 0)) {
    push("zero_area_geometry", "Geometry area is zero")
    return { valid: false, issues, geometry: null }
  }
  if (areaM2 > maxAreaM2) {
    push("implausible_area", `Geometry area ${Math.round(areaM2)} m² exceeds the plausibility ceiling`)
    return { valid: false, issues, geometry: null }
  }
  return { valid: issues.length === 0, issues, geometry: issues.length === 0 ? geometry : null }
}

function perpendicularDistance(point, start, end) {
  const dx = end[0] - start[0]
  const dy = end[1] - start[1]
  if (dx === 0 && dy === 0) return Math.hypot(point[0] - start[0], point[1] - start[1])
  const t = ((point[0] - start[0]) * dx + (point[1] - start[1]) * dy) / (dx * dx + dy * dy)
  const clamped = Math.max(0, Math.min(1, t))
  const projX = start[0] + clamped * dx
  const projY = start[1] + clamped * dy
  return Math.hypot(point[0] - projX, point[1] - projY)
}

function douglasPeucker(points, tolerance) {
  if (points.length <= 2) return points.slice()
  const keep = new Uint8Array(points.length)
  keep[0] = 1
  keep[points.length - 1] = 1
  const stack = [[0, points.length - 1]]
  while (stack.length) {
    const [first, last] = stack.pop()
    let maxDistance = 0
    let index = -1
    for (let cursor = first + 1; cursor < last; cursor += 1) {
      const distance = perpendicularDistance(points[cursor], points[first], points[last])
      if (distance > maxDistance) {
        maxDistance = distance
        index = cursor
      }
    }
    if (maxDistance > tolerance && index !== -1) {
      keep[index] = 1
      stack.push([first, index], [index, last])
    }
  }
  return points.filter((_, index) => keep[index])
}

export function simplifyBoundaryRing(ring, tolerance) {
  if (!Array.isArray(ring) || ring.length <= 4 || !(tolerance > 0)) return ring
  const open = ring.slice(0, -1)
  // Split at the vertex farthest from the first point so simplification is stable.
  let splitIndex = 0
  let maxDistance = -1
  for (let index = 1; index < open.length; index += 1) {
    const distance = Math.hypot(open[index][0] - open[0][0], open[index][1] - open[0][1])
    if (distance > maxDistance) {
      maxDistance = distance
      splitIndex = index
    }
  }
  if (splitIndex === 0) return ring
  const firstHalf = douglasPeucker(open.slice(0, splitIndex + 1), tolerance)
  const secondHalf = douglasPeucker([...open.slice(splitIndex), open[0]], tolerance)
  const combined = [...firstHalf, ...secondHalf.slice(1)]
  if (combined.length < 3) return ring
  const closed = combined[combined.length - 1][0] === combined[0][0] &&
    combined[combined.length - 1][1] === combined[0][1]
    ? combined
    : [...combined, [combined[0][0], combined[0][1]]]
  if (closed.length < 4 || Math.abs(signedRingArea(closed)) < 1e-14) return ring
  return closed
}

/**
 * Produces simplified display geometry from validated authoritative geometry.
 * Falls back to the authoritative geometry if simplification would create an
 * invalid boundary, so a display polygon is never invented.
 */
function pointOnRing(point, ring) {
  for (let i = 0; i < ring.length - 1; i += 1) {
    if (pointOnSegment(point, ring[i], ring[i + 1])) return true
  }
  return false
}

function segmentsConflictProper(a, b, c, d) {
  const o1 = orientation(a, b, c)
  const o2 = orientation(a, b, d)
  const o3 = orientation(c, d, a)
  const o4 = orientation(c, d, b)
  if (o1 * o2 < 0 && o3 * o4 < 0) return true
  if (o1 === 0 && o2 === 0 && o3 === 0 && o4 === 0) {
    const axis = Math.abs(b[0] - a[0]) >= Math.abs(b[1] - a[1]) ? 0 : 1
    const overlap = Math.min(Math.max(a[axis], b[axis]), Math.max(c[axis], d[axis]))
      - Math.max(Math.min(a[axis], b[axis]), Math.min(c[axis], d[axis]))
    return overlap > 1e-12
  }
  return false
}

function pointStrictlyInsidePolygon(point, polygon) {
  if (!pointInRing(point, polygon[0])) return false
  for (let holeIndex = 1; holeIndex < polygon.length; holeIndex += 1) {
    if (pointInRing(point, polygon[holeIndex]) || pointOnRing(point, polygon[holeIndex])) return false
  }
  return !pointOnRing(point, polygon[0])
}

function multipartRingsConflict(multiPolygon) {
  const polygons = multiPolygon?.coordinates
  if (!Array.isArray(polygons) || polygons.length < 2) return false
  for (let i = 0; i < polygons.length; i += 1) {
    for (let j = i + 1; j < polygons.length; j += 1) {
      for (const ringA of polygons[i]) {
        for (const ringB of polygons[j]) {
          for (let a = 0; a < ringA.length - 1; a += 1) {
            for (let b = 0; b < ringB.length - 1; b += 1) {
              if (segmentsConflictProper(ringA[a], ringA[a + 1], ringB[b], ringB[b + 1])) return true
            }
          }
        }
      }
      if (polygons[i][0]?.some((point) => pointStrictlyInsidePolygon(point, polygons[j]))) return true
      if (polygons[j][0]?.some((point) => pointStrictlyInsidePolygon(point, polygons[i]))) return true
    }
  }
  return false
}

export function simplifyBoundaryGeometry(multiPolygon, tolerance = PLANNING_SITE_BOUNDARY_SIMPLIFY_TOLERANCE) {
  if (!multiPolygon || multiPolygon.type !== "MultiPolygon") {
    return { geometry: multiPolygon, simplified: false, issues: [] }
  }
  const coordinates = multiPolygon.coordinates.map((polygon) =>
    polygon.map((ring) => simplifyBoundaryRing(ring, tolerance))
  )
  const candidate = { type: "MultiPolygon", coordinates }
  const checked = validateBoundaryGeometry(candidate)
  if (checked.valid) {
    // Independent simplification can pull separate parts of a MultiPolygon
    // into overlap or edge contact, which PostGIS ST_IsValid rejects. Keep the
    // validated authoritative geometry as the display fallback in that case.
    if (multipartRingsConflict(checked.geometry)) {
      return { geometry: multiPolygon, simplified: false, issues: [{ code: "simplification_multipart_conflict", detail: "Simplified parts overlap or touch" }] }
    }
    const sourceArea = multiPolygonAreaM2(multiPolygon)
    const displayArea = multiPolygonAreaM2(checked.geometry)
    const areaDelta = sourceArea > 0 ? Math.abs(displayArea - sourceArea) / sourceArea : 1
    if (areaDelta <= 0.05) return { geometry: checked.geometry, simplified: true, issues: [] }
    return { geometry: multiPolygon, simplified: false, issues: [{ code: "simplification_area_drift", detail: `Area drift ${(areaDelta * 100).toFixed(1)}%` }] }
  }
  return { geometry: multiPolygon, simplified: false, issues: checked.issues }
}

export function stableGeometryJson(multiPolygon) {
  return JSON.stringify(multiPolygon?.coordinates ?? [])
}

export function boundaryGeometryHash(multiPolygon) {
  return createHash("sha256").update(stableGeometryJson(multiPolygon)).digest("hex")
}

/**
 * Lightweight source change signature built from the fields that can change
 * for a polygon feature. Shape__Area/Shape__Length change when the outline is
 * edited, enabling incremental geometry refetches without national downloads.
 */
export function boundaryAttributeSignature(attributes = {}, source = PLANNING_SITE_BOUNDARY_SOURCE) {
  const round = (value, digits = 0) => {
    const number = Number(value)
    if (!Number.isFinite(number)) return ""
    const factor = 10 ** digits
    return String(Math.round(number * factor) / factor)
  }
  if (source === CORKCITY_APAS_BOUNDARY_SOURCE) {
    const payload = [
      String(attributes.OBJECTID ?? ""),
      cleanBoundaryText(attributes.PlanningRefNo, 120),
      String(attributes.recievedDate ?? ""),
      String(attributes.FileYear ?? ""),
      cleanBoundaryText(attributes.appStatus, 200),
      cleanBoundaryText(attributes.appType, 200),
      cleanBoundaryText(attributes.Decision, 200),
      String(attributes.decisionDate ?? ""),
      String(attributes.finalgrantdate ?? ""),
      round(attributes.siteArea, 4),
      round(attributes.SHAPE__Area, 2),
      round(attributes.SHAPE__Length, 2),
    ].join("|")
    return createHash("sha256").update(payload).digest("hex")
  }
  // Published dates in the national layer are authority-wide stamps and are
  // deliberately excluded from the change signature.
  const payload = [
    String(attributes.OBJECTID ?? ""),
    cleanBoundaryText(attributes.PlanningAuthority, 120),
    cleanBoundaryText(attributes.ApplicationNumber, 120),
    String(attributes.ReceivedDate ?? ""),
    round(attributes.AreaofSite, 4),
    round(attributes.Shape__Area, 2),
    round(attributes.Shape__Length, 2),
    cleanBoundaryText(attributes.SiteId, 120),
    cleanBoundaryText(attributes.ApplicationStatus, 200),
    cleanBoundaryText(attributes.ApplicationType, 200),
    cleanBoundaryText(attributes.Decision, 200),
    cleanBoundaryText(attributes.LinkAppDetails, 500),
  ].join("|")
  return createHash("sha256").update(payload).digest("hex")
}

export function arcgisBoundaryAttributeSignature(attributes = {}) {
  return boundaryAttributeSignature(attributes, PLANNING_SITE_BOUNDARY_SOURCE)
}

export function epochMsToIsoDate(value) {
  const ms = Number(value)
  if (!Number.isFinite(ms)) return null
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return null
  return date.toISOString().slice(0, 10)
}

export function formatSiteArea(areaM2) {
  const value = Number(areaM2)
  if (!Number.isFinite(value) || value <= 0) return null
  const hectares = value / 10_000
  const acres = value / 4046.8564224
  return {
    squareMetres: Math.round(value),
    hectares: Math.round(hectares * 100) / 100,
    acres: Math.round(acres * 100) / 100,
    hectaresText: `${hectares.toLocaleString("en-IE", { maximumFractionDigits: hectares >= 10 ? 1 : 2 })} ha`,
    squareMetresText: `${Math.round(value).toLocaleString("en-IE")} m²`,
    acresText: `${acres.toLocaleString("en-IE", { maximumFractionDigits: acres >= 10 ? 1 : 2 })} acres`,
  }
}

/**
 * Computes grouped polygon coverage for an authority/reference pair from
 * already-validated boundary rows. Used by tests and audit reporting.
 */
export function summariseBoundaryMatch(rows) {
  const counts = { matched: 0, unmatched: 0, ambiguous: 0, rejected: 0 }
  for (const row of rows) {
    const key = row.matchStatus ?? row.match_status ?? "unmatched"
    if (key in counts) counts[key] += 1
  }
  return counts
}
