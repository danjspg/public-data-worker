import crypto from 'node:crypto';

// Pure geometry/feature normalisation helpers for the national geographic
// ingestion framework. PostGIS performs authoritative validity checks and
// repair; these functions convert source payloads, build stable keys/hashes
// and quarantine clearly malformed records before they reach the database.

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
}

export function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

// 128-bit truncated hash is used for per-feature change/duplicate detection;
// it is collision-safe for these dataset sizes and halves column storage.
export function shortHash(value) {
  return sha256Hex(value).slice(0, 32);
}

export function textOrNull(value, maxLength = 300) {
  if (value === null || value === undefined) return null;
  const text = String(value).replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}\u2026` : text;
}

function finitePair(pair) {
  if (!Array.isArray(pair) || pair.length < 2) return null;
  const x = Number(pair[0]);
  const y = Number(pair[1]);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return [x, y];
}

function cleanRing(ring) {
  if (!Array.isArray(ring)) return null;
  const cleaned = [];
  for (const point of ring) {
    const pair = finitePair(point);
    if (!pair) return null;
    cleaned.push(pair);
  }
  if (cleaned.length < 3) return null;
  const first = cleaned[0];
  const last = cleaned[cleaned.length - 1];
  if (first[0] !== last[0] || first[1] !== last[1]) cleaned.push([first[0], first[1]]);
  return cleaned.length >= 4 ? cleaned : null;
}

function ringArea(ring) {
  let sum = 0;
  for (let i = 0; i < ring.length - 1; i += 1) {
    sum += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
  }
  return Math.abs(sum) / 2;
}

function ringBbox(ring) {
  let minX = Infinity; let minY = Infinity; let maxX = -Infinity; let maxY = -Infinity;
  for (const [x, y] of ring) {
    if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  return [minX, minY, maxX, maxY];
}

function pointInRing(point, ring) {
  const [x, y] = point;
  let inside = false;
  for (let i = 0, j = ring.length - 2; i < ring.length - 1; j = i, i += 1) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}

// Convert ArcGIS polygon rings (which may contain several exterior rings and
// holes without consistent nesting order) to a valid GeoJSON MultiPolygon.
export function arcgisPolygonToMultiPolygon(rings) {
  if (!Array.isArray(rings) || rings.length === 0) return null;
  const clean = [];
  for (const raw of rings) {
    const ring = cleanRing(raw);
    if (!ring) return null;
    clean.push({ ring, area: ringArea(ring), bbox: ringBbox(ring) });
  }
  // Determine nesting depth for each ring using a vertex of the tested ring.
  for (let i = 0; i < clean.length; i += 1) {
    const ring = clean[i];
    const testPoint = ring.ring[0];
    let depth = 0;
    let parent = -1;
    let parentArea = Infinity;
    for (let j = 0; j < clean.length; j += 1) {
      if (i === j) continue;
      const other = clean[j];
      if (other.area <= ring.area) continue;
      const b = other.bbox;
      if (testPoint[0] < b[0] || testPoint[0] > b[2] || testPoint[1] < b[1] || testPoint[1] > b[3]) continue;
      if (!pointInRing(testPoint, other.ring)) continue;
      depth += 1;
      if (depth % 2 === 1 && other.area < parentArea) { parent = j; parentArea = other.area; }
    }
    ring.depth = depth;
    ring.parent = depth % 2 === 1 ? parent : -1;
  }
  // A hole's nearest containing ring should be an exterior ring; recompute
  // parent as the smallest-area containing ring with even depth.
  for (let i = 0; i < clean.length; i += 1) {
    const ring = clean[i];
    if (ring.depth % 2 === 0) { ring.parent = -1; continue; }
    const testPoint = ring.ring[0];
    let best = -1; let bestArea = Infinity;
    for (let j = 0; j < clean.length; j += 1) {
      if (i === j) continue;
      const other = clean[j];
      if (other.depth % 2 !== 0 || other.area <= ring.area) continue;
      const b = other.bbox;
      if (testPoint[0] < b[0] || testPoint[0] > b[2] || testPoint[1] < b[1] || testPoint[1] > b[3]) continue;
      if (pointInRing(testPoint, other.ring) && other.area < bestArea) { best = j; bestArea = other.area; }
    }
    ring.parent = best;
  }
  const polygons = new Map();
  for (let i = 0; i < clean.length; i += 1) {
    if (clean[i].depth % 2 === 0) polygons.set(i, [clean[i].ring]);
  }
  for (let i = 0; i < clean.length; i += 1) {
    if (clean[i].depth % 2 === 1 && clean[i].parent >= 0 && polygons.has(clean[i].parent)) {
      polygons.get(clean[i].parent).push(clean[i].ring);
    }
  }
  if (!polygons.size) return null;
  return { type: 'MultiPolygon', coordinates: [...polygons.values()].map((ringsList) => ringsList) };
}

export function arcgisGeometryToGeoJson(geometry, geometryKind = 'polygon') {
  if (!geometry || typeof geometry !== 'object') return null;
  if (geometryKind === 'point') {
    if (Number.isFinite(Number(geometry.x)) && Number.isFinite(Number(geometry.y))) {
      return { type: 'Point', coordinates: [Number(geometry.x), Number(geometry.y)] };
    }
    if (geometry.type === 'Point' && Array.isArray(geometry.coordinates)) return geometry;
    return null;
  }
  if (geometryKind === 'line') {
    const paths = geometry.paths || (geometry.type === 'MultiLineString' ? geometry.coordinates : null);
    if (!Array.isArray(paths)) return null;
    const lines = paths.map((path) => path.map(finitePair)).filter((path) => path && path.length >= 2 && path.every(Boolean));
    return lines.length ? { type: 'MultiLineString', coordinates: lines } : null;
  }
  if (Array.isArray(geometry.rings)) return arcgisPolygonToMultiPolygon(geometry.rings);
  if (geometry.type === 'Polygon' || geometry.type === 'MultiPolygon') return geometry;
  return null;
}

function collectCoordinateSamples(geometry, geometryKind) {
  const samples = [];
  if (!geometry || typeof geometry !== 'object') return samples;
  const add = (pair) => { const p = finitePair(pair); if (p) samples.push(p); };
  if (geometry.type === 'Point') add(geometry.coordinates);
  else if (geometry.type === 'MultiPoint' || geometry.type === 'LineString') (geometry.coordinates || []).forEach(add);
  else if (geometry.type === 'MultiLineString' || geometry.type === 'Polygon') (geometry.coordinates || []).forEach((ring) => (ring || []).forEach(add));
  else if (geometry.type === 'MultiPolygon') (geometry.coordinates || []).forEach((poly) => (poly || []).forEach((ring) => (ring || []).forEach(add)));
  return samples;
}

export function classifyPlanningGrid(easting, northing) {
  if (easting === null || easting === undefined || easting === '' || northing === null || northing === undefined || northing === '') return null;
  const e = Number(easting); const n = Number(northing);
  if (!Number.isFinite(e) || !Number.isFinite(n)) return null;
  if (e >= 400_000 && e <= 800_000 && n >= 450_000 && n <= 1_000_000) return { easting: e, northing: n, srid: 2157 };
  if (e >= 0 && e <= 400_000 && n >= 0 && n <= 500_000) return { easting: e, northing: n, srid: 29903 };
  return null;
}

export function validateGeometryForSource(geometry, { geometryKind, sourceCrs }) {
  if (!geometry || typeof geometry !== 'object') return { ok: false, reason: 'missing_geometry' };
  const expectedTypes = geometryKind === 'point' ? new Set(['Point', 'MultiPoint'])
    : geometryKind === 'line' ? new Set(['LineString', 'MultiLineString'])
      : new Set(['Polygon', 'MultiPolygon']);
  if (!expectedTypes.has(geometry.type)) return { ok: false, reason: `unexpected_geometry_type:${geometry.type}` };
  const samples = collectCoordinateSamples(geometry, geometryKind);
  if (samples.length === 0) return { ok: false, reason: 'empty_geometry' };
  // Guard against swapped/absent coordinates for Irish projected systems.
  // ITM northings extend to roughly 950,000 in the north of the island.
  if (sourceCrs === 2157 || sourceCrs === 29902) {
    for (const [x, y] of samples) {
      if (x < 0 || x > 1_000_000 || y < 0 || y > 1_000_000) return { ok: false, reason: 'projected_coordinate_out_of_range' };
    }
  }
  return { ok: true, reason: null };
}

function normaliseAttributeValue(value, isDateField) {
  if (value === null || value === undefined) return undefined;
  if (isDateField && typeof value === 'number' && Number.isFinite(value)) {
    const date = new Date(value);
    if (!Number.isNaN(date.getTime())) return date.toISOString().slice(0, 10);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    return trimmed.length > 500 ? `${trimmed.slice(0, 499)}\u2026` : trimmed;
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'boolean') return value;
  return undefined;
}

export function selectAttributes(properties, dataset) {
  const source = properties && typeof properties === 'object' ? properties : {};
  const dateFields = new Set(dataset.dateFields || []);
  const allow = Array.isArray(dataset.attributeFields) ? dataset.attributeFields : null;
  const fields = allow || Object.keys(source).filter((field) => !/^(OBJECTID|FID|Shape__|SHAPE\.|Shape_|GlobalID)/i.test(field));
  const attributes = {};
  for (const field of fields) {
    if (!(field in source)) continue;
    if (!allow && typeof source[field] === 'string' && source[field].length > 500) continue;
    const value = normaliseAttributeValue(source[field], dateFields.has(field));
    if (value !== undefined) attributes[field] = value;
  }
  return attributes;
}

export function resolveFeatureKey(properties, fallbackObjectId, geometryHash, dataset) {
  const source = properties && typeof properties === 'object' ? properties : {};
  const fields = Array.isArray(dataset.keyFields) ? dataset.keyFields : [];
  const parts = fields.map((field) => source[field]).filter((value) => value !== null && value !== undefined && String(value).trim() !== '');
  if (parts.length === fields.length && parts.length > 0) {
    const key = parts.map((value) => String(value).trim()).join(':');
    if (key.length <= 200) return key;
  }
  if (fallbackObjectId !== null && fallbackObjectId !== undefined) return `oid:${fallbackObjectId}`;
  return `hash:${geometryHash.slice(0, 32)}`;
}

export function resolveName(properties, dataset) {
  const source = properties && typeof properties === 'object' ? properties : {};
  for (const field of dataset.nameFields || []) {
    const value = textOrNull(source[field]);
    if (value) return value;
  }
  return null;
}

export function resolveCategory(properties, dataset) {
  if (dataset.constantCategory) return dataset.constantCategory;
  if (dataset.categoryField) {
    const value = textOrNull(properties?.[dataset.categoryField], 120);
    if (value) return value;
  }
  return null;
}

export function buildRecord({ properties, geometry, fallbackObjectId, dataset }) {
  const geomHash = shortHash(stableStringify(geometry));
  const attributes = selectAttributes(properties, dataset);
  const name = resolveName(properties, dataset);
  const category = resolveCategory(properties, dataset);
  const featureKey = resolveFeatureKey(properties, fallbackObjectId, geomHash, dataset);
  const featureHash = shortHash(stableStringify({ geometry, name, category, attributes }));
  return { featureKey, name, category, attributes, geometry, geomHash, featureHash };
}

export function normaliseArcgisFeature(feature, dataset) {
  const properties = feature?.attributes && typeof feature.attributes === 'object' ? feature.attributes : {};
  const geometry = arcgisGeometryToGeoJson(feature?.geometry, dataset.geometryKind);
  const fallbackObjectId = properties.OBJECTID ?? properties.OBJECTID_1 ?? properties.FID ?? null;
  if (!geometry) {
    const reason = feature?.geometry ? `unsupported_or_malformed_geometry:${dataset.geometryKind}` : 'missing_geometry';
    return { ok: false, reason, featureKey: resolveFeatureKey(properties, fallbackObjectId, 'missing', dataset) };
  }
  const validation = validateGeometryForSource(geometry, { geometryKind: dataset.geometryKind, sourceCrs: dataset.sourceCrs });
  if (!validation.ok) {
    return { ok: false, reason: validation.reason, featureKey: resolveFeatureKey(properties, fallbackObjectId, 'invalid', dataset) };
  }
  const record = buildRecord({ properties, geometry, fallbackObjectId, dataset });
  return { ok: true, record };
}

export function normaliseGeoJsonFeature(feature, dataset) {
  const properties = feature?.properties && typeof feature.properties === 'object' ? feature.properties : {};
  const geometry = feature?.geometry || null;
  const fallbackObjectId = properties.OBJECTID ?? properties.objectid ?? properties.FID ?? properties.id ?? null;
  if (!geometry) {
    return { ok: false, reason: 'missing_geometry', featureKey: resolveFeatureKey(properties, fallbackObjectId, 'missing', dataset) };
  }
  const validation = validateGeometryForSource(geometry, { geometryKind: dataset.geometryKind, sourceCrs: dataset.sourceCrs });
  if (!validation.ok) {
    return { ok: false, reason: validation.reason, featureKey: resolveFeatureKey(properties, fallbackObjectId, 'invalid', dataset) };
  }
  const record = buildRecord({ properties, geometry, fallbackObjectId, dataset });
  return { ok: true, record };
}

export function makeSnapshotRecord(record, extra = {}) {
  return {
    feature_key: record.featureKey,
    name: record.name,
    category: record.category,
    attributes: record.attributes,
    geom_json: JSON.stringify(record.geometry),
    geom_hash: record.geomHash,
    feature_hash: record.featureHash,
    ...extra,
  };
}

// Deterministic source fingerprint used to decide whether a refresh needs to
// download anything. `editingInfo` is present on hosted ArcGIS layers.
export function sourceFingerprint({ layerName, editingInfo, count, maxObjectId = null }) {
  const payload = {
    layerName: layerName || null,
    dataLastEditDate: editingInfo?.dataLastEditDate ?? editingInfo?.lastEditDate ?? null,
    schemaLastEditDate: editingInfo?.schemaLastEditDate ?? null,
    count: Number.isFinite(Number(count)) ? Number(count) : null,
    maxObjectId: maxObjectId === null || maxObjectId === undefined ? null : String(maxObjectId),
  };
  return { payload, fingerprint: sha256Hex(stableStringify(payload)) };
}
