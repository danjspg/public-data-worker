// Canonical OpenList planning site boundary readers for ephemeral Site
// Intelligence enrichment and live same-site history.
//
// The single authoritative national boundary store is production Supabase
// public.planning_site_boundaries (geom_source authoritative, geom_display
// simplified). This worker never imports, copies or re-stages planning site
// boundary datasets. It consumes canonical geometry transiently for the current
// ephemeral enrichment run through approved service-role-only read RPCs.
import { readFile } from 'node:fs/promises';

export const CANONICAL_BOUNDARY_SOURCE_RPC = 'openlist_planning_site_boundaries_source_for_applications';
export const CANONICAL_NEIGHBOURHOOD_RPC = 'openlist_planning_site_boundaries_source_neighbourhood';
export const CANONICAL_LINKS_PAGE_SIZE = 1000;
export const CANONICAL_LINKS_ID_CHUNK = 30;
export const CANONICAL_LINKS_MAX_PAGES = 5;

function missingReadPath(error) {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  return /PGRST202|PGRST205|42883|42501|42P01|does not exist|Could not find the function|permission denied/i.test(`${code} ${message}`)
    || /statement timeout|canceling statement/i.test(message)
    || /invalid_envelopes_count|too_many_application_ids/i.test(message);
}

function normaliseBoundaryRow(row) {
  if (!row || typeof row !== 'object') return null;
  const applicationId = String(row.application_id ?? row.matched_application_id ?? '').trim();
  if (!applicationId) return null;
  let geometry = row.geometry ?? row.geom_source ?? row.geom ?? null;
  if (typeof geometry === 'string') {
    try { geometry = JSON.parse(geometry); } catch { geometry = null; }
  }
  if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type) || !Array.isArray(geometry.coordinates) || !geometry.coordinates.length) return null;
  const area = Number(row.area_m2 ?? row.total_area_m2);
  return {
    application_id: applicationId,
    reference: row.reference ?? row.reference_key ?? null,
    authority_code: row.authority_code ?? row.local_authority_code ?? null,
    normalized_status: row.normalized_status ?? null,
    registration_date: row.registration_date ? String(row.registration_date).slice(0, 10) : null,
    area_m2: Number.isFinite(area) ? area : null,
    geometry,
    source: row.source ?? 'openlist_canonical_planning_site_boundaries',
    source_etl_date: row.source_etl_date ? String(row.source_etl_date).slice(0, 10) : null,
  };
}

export function normaliseBoundaryRows(rows) {
  return (Array.isArray(rows) ? rows : []).map(normaliseBoundaryRow).filter(Boolean);
}

export async function loadBoundaryFixtureFile(filePath) {
  if (!filePath) return null;
  const raw = await readFile(filePath, 'utf8');
  const parsed = JSON.parse(raw);
  const rows = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.boundaries) ? parsed.boundaries : []);
  return normaliseBoundaryRows(rows);
}

function bboxOfGeometry(geometry) {
  const coords = [];
  const collect = (value) => {
    if (!Array.isArray(value)) return;
    if (value.length >= 2 && typeof value[0] === 'number' && typeof value[1] === 'number') coords.push(value);
    else value.forEach(collect);
  };
  collect(geometry?.coordinates);
  if (!coords.length) return null;
  let west = Infinity; let south = Infinity; let east = -Infinity; let north = -Infinity;
  for (const [x, y] of coords) {
    if (x < west) west = x; if (x > east) east = x;
    if (y < south) south = y; if (y > north) north = y;
  }
  return { west, south, east, north };
}

export function expandEnvelope(bbox, meters = 25) {
  if (!bbox) return null;
  const midLat = (bbox.south + bbox.north) / 2;
  const dLat = meters / 111_320;
  const dLon = meters / (111_320 * Math.max(0.1, Math.cos((midLat * Math.PI) / 180)));
  return {
    west: Math.max(-180, Math.min(180, bbox.west - dLon)),
    east: Math.max(-180, Math.min(180, bbox.east + dLon)),
    south: Math.max(-90, Math.min(90, bbox.south - dLat)),
    north: Math.max(-90, Math.min(90, bbox.north + dLat)),
  };
}

export function chunkList(items, size) {
  const step = Math.max(1, Math.floor(Number(size) || 1));
  const chunks = [];
  for (let index = 0; index < items.length; index += step) chunks.push(items.slice(index, index + step));
  return chunks;
}

export async function loadCanonicalBoundaries({
  supabase = null,
  applicationIds = [],
  log = () => {},
  env = process.env,
} = {}) {
  const fixturePath = env.CANONICAL_BOUNDARIES_FILE || null;
  if (fixturePath) {
    const boundaries = await loadBoundaryFixtureFile(fixturePath);
    log(`Loaded ${boundaries?.length ?? 0} canonical boundary validation fixture record(s).`);
    return { available: true, source: 'validation_fixture', reason: null, boundaries: boundaries || [] };
  }
  const ids = [...new Set((applicationIds || []).filter(Boolean).map(String))];
  if (!supabase || !ids.length) {
    return {
      available: false,
      source: 'none',
      reason: 'Canonical planning site boundary authority was not available for this run; point-only screening applied.',
      boundaries: [],
    };
  }
  if (!env.SUPABASE_SERVICE_ROLE_KEY) {
    return {
      available: false,
      source: 'none',
      reason: 'Canonical planning site boundaries require the service-role read path; point-only screening applied.',
      boundaries: [],
    };
  }
  const boundaries = [];
  const seen = new Set();
  for (const idChunk of chunkList(ids, 500)) {
    try {
      const { data, error } = await supabase.rpc(CANONICAL_BOUNDARY_SOURCE_RPC, { p_application_ids: idChunk });
      if (error) {
        if (missingReadPath(error)) {
          log('Canonical boundary source read RPC is not available in production yet; using point-only screening.');
          return {
            available: false,
            source: 'none',
            reason: /statement timeout|canceling statement/i.test(String(error.message || ''))
              ? 'Canonical planning site boundary read timed out; point-only screening applied.'
              : 'Canonical planning site boundary read path is not yet activated; point-only screening applied.',
            boundaries: [],
          };
        }
        throw new Error(`canonical_boundary_read_failed: ${String(error.message || error).slice(0, 200)}`);
      }
      for (const row of normaliseBoundaryRows(Array.isArray(data) ? data : (data?.boundaries || []))) {
        if (seen.has(row.application_id)) continue;
        seen.add(row.application_id);
        boundaries.push(row);
      }
    } catch (error) {
      if (/canonical_boundary_read_failed/.test(String(error?.message || ''))) {
        log('Canonical boundary source read failed; falling back to labelled point-only screening.');
        return {
          available: false,
          source: 'none',
          reason: 'Canonical planning site boundary read was unavailable; point-only screening applied.',
          boundaries: [],
        };
      }
      throw error;
    }
  }
  log(`Loaded ${boundaries.length} canonical site boundary record(s) for ${ids.length} target application(s).`);
  return { available: true, source: 'openlist_canonical_planning_site_boundaries', reason: null, boundaries };
}

export async function loadCanonicalNeighbourhoodBoundaries({
  supabase = null,
  targetBoundaries = [],
  env = process.env,
  log = () => {},
} = {}) {
  const targets = Array.isArray(targetBoundaries) ? targetBoundaries : [];
  const allTargetIds = new Set(targets.map((item) => String(item.application_id)));
  const emptyFailure = (reason, incomplete = allTargetIds) => ({
    available: false,
    reason,
    boundaries: [],
    incompleteApplicationIds: new Set(incomplete),
    pages: 0,
    requests: 0,
    chunks: 0,
  });
  if (!targets.length) return { available: true, reason: null, boundaries: [], incompleteApplicationIds: new Set(), pages: 0, requests: 0, chunks: 0 };
  if (!supabase || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return emptyFailure('Canonical neighbourhood boundary read requires the service-role read path; same-site history could not be checked.');
  }
  const envelopeChunkSize = Math.max(1, Math.min(500, Number(env.SITE_HISTORY_ENVELOPE_CHUNK || 100) || 100));
  const pageLimit = Math.max(1, Math.min(2000, Number(env.SITE_HISTORY_PAGE_LIMIT || 2000) || 2000));
  const maxPages = Math.max(1, Math.min(10, Number(env.SITE_HISTORY_MAX_PAGES || 5) || 5));
  const envelopes = [];
  const incompleteApplicationIds = new Set();
  for (const boundary of targets) {
    const bbox = bboxOfGeometry(boundary.geometry);
    if (!bbox) { incompleteApplicationIds.add(String(boundary.application_id)); continue; }
    envelopes.push({ ...expandEnvelope(bbox, 25), application_id: String(boundary.application_id) });
  }
  const chunks = chunkList(envelopes, envelopeChunkSize);
  const byApplication = new Map();
  let pagesFetched = 0;
  let requests = 0;
  for (const chunk of chunks) {
    const chunkTargetIds = chunk.map((item) => item.application_id);
    let after = null;
    let chunkPages = 0;
    let truncated = false;
    let failedReason = null;
    const chunkBoundaryIds = new Set();
    while (true) {
      const { data, error } = await supabase.rpc(CANONICAL_NEIGHBOURHOOD_RPC, {
        p_envelopes: chunk.map(({ west, south, east, north }) => ({ west, south, east, north })),
        p_after_application_id: after,
        p_limit: pageLimit,
      });
      requests += 1;
      if (error) {
        if (missingReadPath(error)) {
          return emptyFailure(/statement timeout|canceling statement/i.test(String(error.message || ''))
            ? 'Canonical neighbourhood boundary read timed out; same-site history is incomplete.'
            : 'Canonical neighbourhood boundary read path is not activated or unavailable; same-site history could not be checked.');
        }
        failedReason = `Canonical neighbourhood boundary read failed: ${String(error.message || error).slice(0, 160)}`;
        break;
      }
      const rows = Array.isArray(data) ? data : [];
      for (const row of rows) {
        const boundary = normaliseBoundaryRow(row);
        if (!boundary) continue;
        chunkBoundaryIds.add(boundary.application_id);
        if (!byApplication.has(boundary.application_id)) byApplication.set(boundary.application_id, boundary);
      }
      pagesFetched += 1;
      chunkPages += 1;
      const pageMore = rows.some((row) => row?.page_more === true);
      if (!pageMore) break;
      const nextAfter = rows[0]?.page_next_after || rows[rows.length - 1]?.application_id || null;
      if (!nextAfter) { truncated = true; break; }
      if (chunkPages >= maxPages) { truncated = true; break; }
      if (after === nextAfter) { truncated = true; break; }
      after = nextAfter;
    }
    if (failedReason || truncated) {
      for (const id of chunkTargetIds) incompleteApplicationIds.add(id);
      if (failedReason) log(failedReason);
    } else {
      for (const id of chunkTargetIds) {
        if (!chunkBoundaryIds.has(id)) incompleteApplicationIds.add(id);
      }
    }
  }
  log(`Loaded ${byApplication.size} canonical neighbourhood boundary record(s) in ${pagesFetched} page(s) across ${chunks.length} envelope chunk(s); incomplete targets: ${incompleteApplicationIds.size}.`);
  if (!byApplication.size && incompleteApplicationIds.size) {
    return emptyFailure('Canonical neighbourhood boundary query returned no usable rows; same-site history could not be checked.', incompleteApplicationIds);
  }
  return {
    available: true,
    reason: incompleteApplicationIds.size ? `${incompleteApplicationIds.size} target(s) had incomplete neighbourhood boundary coverage.` : null,
    boundaries: [...byApplication.values()],
    incompleteApplicationIds,
    pages: pagesFetched,
    requests,
    chunks: chunks.length,
  };
}

export async function loadDevelopmentLinks({ supabase = null, applicationIds = [], env = process.env } = {}) {
  const ids = [...new Set((applicationIds || []).filter(Boolean).map(String))];
  if (!ids.length) return { ok: true, links: [], reason: null, truncated: false };
  if (!supabase || !env.SUPABASE_SERVICE_ROLE_KEY) {
    return { ok: false, links: [], reason: 'Reviewed planning relationship lookup requires the service-role read path.', truncated: false };
  }
  const links = [];
  const seen = new Set();
  for (const chunk of chunkList(ids, CANONICAL_LINKS_ID_CHUNK)) {
    let offset = 0;
    for (let page = 0; page < CANONICAL_LINKS_MAX_PAGES; page += 1) {
      const filter = `predecessor_id.in.(${chunk.join(',')}),successor_id.in.(${chunk.join(',')})`;
      const { data, error } = await supabase
        .from('planning_development_links')
        .select('predecessor_id,successor_id,relation_type,reviewed')
        .eq('reviewed', true)
        .or(filter)
        .range(offset, offset + CANONICAL_LINKS_PAGE_SIZE - 1);
      if (error) {
        return { ok: false, links: [], reason: `Reviewed planning relationship lookup failed: ${String(error.message || error).slice(0, 160)}`, truncated: false };
      }
      const rows = Array.isArray(data) ? data : [];
      for (const link of rows) {
        if (!link || !link.reviewed) continue;
        const key = `${link.predecessor_id}|${link.successor_id}|${link.relation_type}`;
        if (seen.has(key)) continue;
        seen.add(key);
        links.push(link);
      }
      if (rows.length < CANONICAL_LINKS_PAGE_SIZE) break;
      offset += CANONICAL_LINKS_PAGE_SIZE;
      if (page === CANONICAL_LINKS_MAX_PAGES - 1) {
        return { ok: false, links: [], reason: 'Reviewed planning relationship lookup exceeded the bounded page cap.', truncated: true };
      }
    }
  }
  return { ok: true, links, reason: null, truncated: false };
}
