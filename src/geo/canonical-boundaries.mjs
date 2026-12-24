// Canonical OpenList planning site boundary reader for geo enrichment.
//
// The single authoritative national boundary store is the production Supabase
// public.planning_site_boundaries table (geom_source authoritative, geom_display
// simplified). This worker never imports, copies or re-stages planning site
// boundary datasets. It consumes canonical geometry for the current ephemeral
// enrichment run only:
//   - an approved service-role-only read RPC when configured, or
//   - an explicit local validation fixture file supplied to the ephemeral job.
// Missing authority/access or missing boundaries degrade to point-only
// screening and are explicitly labelled as unavailable, never as absence.

import { readFile } from 'node:fs/promises';

export const CANONICAL_BOUNDARY_SOURCE_RPC = 'openlist_planning_site_boundaries_source_for_applications';

function normaliseBoundaryRow(row) {
  if (!row || typeof row !== 'object') return null;
  const applicationId = String(row.application_id ?? row.matched_application_id ?? '').trim();
  if (!applicationId) return null;
  let geometry = row.geometry ?? row.geom_source ?? row.geom ?? null;
  if (typeof geometry === 'string') {
    try { geometry = JSON.parse(geometry); } catch { geometry = null; }
  }
  if (!geometry || !['Polygon', 'MultiPolygon'].includes(geometry.type)) return null;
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
    return {
      available: true,
      source: 'validation_fixture',
      reason: null,
      boundaries: boundaries || [],
    };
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
  // Production read RPC is service-role only. Preview runs use the publishable
  // read key, which cannot see boundary tables; they stay point-only and are
  // labelled as such. A missing RPC (pending activation) is not an error.
  if (!env.SUPABASE_SERVICE_ROLE_KEY) {
    return {
      available: false,
      source: 'none',
      reason: 'Canonical planning site boundaries require the service-role read path; point-only screening applied.',
      boundaries: [],
    };
  }
  try {
    const { data, error } = await supabase.rpc(CANONICAL_BOUNDARY_SOURCE_RPC, { p_application_ids: ids });
    if (error) {
      const code = String(error.code || '');
      const message = String(error.message || '');
      if (/PGRST202|42883|42501|does not exist|Could not find the function|permission denied/i.test(`${code} ${message}`)) {
        log('Canonical boundary source read RPC is not available in production yet; using point-only screening.');
        return {
          available: false,
          source: 'none',
          reason: 'Canonical planning site boundary read path is not yet activated; point-only screening applied.',
          boundaries: [],
        };
      }
      throw new Error(`canonical_boundary_read_failed: ${message.slice(0, 200)}`);
    }
    const boundaries = normaliseBoundaryRows(Array.isArray(data) ? data : (data?.boundaries || []));
    log(`Loaded ${boundaries.length} canonical site boundary record(s) for ${ids.length} target application(s).`);
    return { available: true, source: 'openlist_canonical_planning_site_boundaries', reason: null, boundaries };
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

export async function loadDevelopmentLinks({ supabase = null, applicationIds = [], env = process.env } = {}) {
  const ids = [...new Set((applicationIds || []).filter(Boolean).map(String))];
  if (!supabase || !ids.length || !env.SUPABASE_SERVICE_ROLE_KEY) return [];
  try {
    const { data, error } = await supabase
      .from('planning_development_links')
      .select('predecessor_id,successor_id,relation_type,reviewed')
      .eq('reviewed', true)
      .or(ids.map((id) => `predecessor_id.eq.${id},successor_id.eq.${id}`).join(','))
      .limit(5000);
    if (error) return [];
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}
