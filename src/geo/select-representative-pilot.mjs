// Deterministic read-only representative pilot selector for 2026 Site
// Intelligence validation. Selects up to 500 applications spread across every
// authority represented in 2026, with a deterministic mix of coordinate-bearing
// applications and matched-boundary-only applications. Writes an artifact with
// application ids; logs aggregate counts only.
import { writeFileSync } from 'node:fs';
import { createClient } from '@supabase/supabase-js';

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_PREVIEW_READ_KEY;
if (!url || !key) throw new Error('pilot_selection_requires_supabase_credentials');
const supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

const PAGE = 1000;
const TARGET_TOTAL = 500;

async function listApps() {
  const rows = [];
  let lastId = null;
  while (true) {
    let query = supabase
      .from('planning_applications')
      .select('id, local_authority_code, grid_easting, grid_northing, registration_date, application_type')
      .gte('registration_date', '2026-01-01')
      .lt('registration_date', '2027-01-01')
      .order('id', { ascending: true })
      .limit(PAGE);
    if (lastId) query = query.gt('id', lastId);
    const { data, error } = await query;
    if (error) throw new Error(`pilot_selection_apps_failed:${String(error.message || error).slice(0, 160)}`);
    const batch = data || [];
    rows.push(...batch);
    if (batch.length < PAGE) break;
    lastId = batch[batch.length - 1].id;
  }
  return rows;
}

async function matchedBoundaryIds(ids) {
  const matched = new Set();
  for (let offset = 0; offset < ids.length; offset += 100) {
    const chunk = ids.slice(offset, offset + 100);
    const { data, error } = await supabase
      .from('planning_site_boundaries')
      .select('matched_application_id')
      .eq('is_active', true)
      .eq('match_status', 'matched')
      .in('matched_application_id', chunk);
    if (error) throw new Error(`pilot_selection_boundary_failed:${String(error.message || error).slice(0, 160)}`);
    for (const row of data || []) matched.add(String(row.matched_application_id));
  }
  return matched;
}

function spread(list, count) {
  if (count <= 0 || !list.length) return [];
  if (list.length <= count) return [...list];
  const sorted = [...list].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const picked = [];
  const used = new Set();
  for (let i = 0; i < count; i += 1) {
    const index = Math.round((i * (sorted.length - 1)) / Math.max(1, count - 1));
    let cursor = index;
    while (used.has(cursor)) cursor = (cursor + 1) % sorted.length;
    used.add(cursor);
    picked.push(sorted[cursor]);
  }
  return picked;
}

const apps = await listApps();
const byAuthority = new Map();
for (const app of apps) {
  const code = app.local_authority_code || 'UNKNOWN';
  if (!byAuthority.has(code)) byAuthority.set(code, []);
  byAuthority.get(code).push(app);
}
const authorities = [...byAuthority.keys()].sort();
const withCoordsByAuthority = new Map();
const noCoordsByAuthority = new Map();
for (const code of authorities) {
  const list = byAuthority.get(code) || [];
  withCoordsByAuthority.set(code, list.filter((a) => a.grid_easting != null && a.grid_northing != null));
  noCoordsByAuthority.set(code, list.filter((a) => !(a.grid_easting != null && a.grid_northing != null)));
}

// Check a bounded spread of no-coordinate candidates per authority for matched
// canonical boundaries.
const noCoordCandidates = [];
const noCoordCandidateMap = new Map();
for (const code of authorities) {
  const candidates = spread(noCoordsByAuthority.get(code) || [], 30);
  noCoordCandidateMap.set(code, candidates);
  for (const app of candidates) noCoordCandidates.push(String(app.id));
}
const matchedSet = await matchedBoundaryIds(noCoordCandidates);

const selected = new Map();
const selectedMeta = [];
const authorityQuota = 16;
for (const code of authorities) {
  const quota = authorityQuota;
  const coords = withCoordsByAuthority.get(code) || [];
  const matchedNoCoords = (noCoordCandidateMap.get(code) || []).filter((app) => matchedSet.has(String(app.id)));
  const picked = [];
  const pickedIds = new Set();
  const add = (app, reason) => {
    if (!app || pickedIds.has(String(app.id))) return;
    pickedIds.add(String(app.id));
    picked.push({ app, reason });
  };
  // 8 coordinate-bearing applications spread across the authority list; prefer
  // varied application types where available.
  for (const app of spread(coords, 8)) add(app, 'coordinates');
  // Up to 8 matched-boundary-only applications spread across candidates.
  for (const app of spread(matchedNoCoords, 8)) add(app, 'boundary_only');
  // Fill remaining authority quota from remaining coordinate-bearing apps.
  if (picked.length < quota) {
    const remaining = spread(coords.filter((app) => !pickedIds.has(String(app.id))), quota - picked.length);
    for (const app of remaining) add(app, 'coordinates');
  }
  const finalPicked = picked.slice(0, quota);
  for (const item of finalPicked) {
    selected.set(String(item.app.id), item.app);
    selectedMeta.push({
      id: String(item.app.id),
      authority_code: code,
      selection_reason: item.reason,
      has_coordinates: item.app.grid_easting != null && item.app.grid_northing != null,
      application_type: item.app.application_type || null,
      registration_date: item.app.registration_date || null,
    });
  }
}

// Fill up to 500 from remaining eligible candidates across authorities.
if (selected.size < TARGET_TOTAL) {
  for (const code of authorities) {
    if (selected.size >= TARGET_TOTAL) break;
    const candidates = [
      ...(withCoordsByAuthority.get(code) || []),
      ...(noCoordCandidateMap.get(code) || []).filter((app) => matchedSet.has(String(app.id))),
    ];
    for (const app of spread(candidates, TARGET_TOTAL - selected.size)) {
      if (selected.size >= TARGET_TOTAL) break;
      if (selected.has(String(app.id))) continue;
      selected.set(String(app.id), app);
      selectedMeta.push({
        id: String(app.id),
        authority_code: code,
        selection_reason: matchedSet.has(String(app.id)) && !(app.grid_easting != null && app.grid_northing != null)
          ? 'boundary_only' : 'coordinates',
        has_coordinates: app.grid_easting != null && app.grid_northing != null,
        application_type: app.application_type || null,
        registration_date: app.registration_date || null,
      });
    }
  }
}

const authorityCounts = {};
const reasonCounts = {};
const typeCounts = {};
const monthCounts = {};
for (const item of selectedMeta) {
  authorityCounts[item.authority_code] = (authorityCounts[item.authority_code] || 0) + 1;
  reasonCounts[item.selection_reason] = (reasonCounts[item.selection_reason] || 0) + 1;
  const type = item.application_type || 'unknown';
  typeCounts[type] = (typeCounts[type] || 0) + 1;
  const month = String(item.registration_date || '').slice(0, 7) || 'unknown';
  monthCounts[month] = (monthCounts[month] || 0) + 1;
}
const summary = {
  generated_at: new Date().toISOString(),
  source: 'read_only_2026_representative_pilot_selection',
  total_2026_applications: apps.length,
  selected_rows: selectedMeta.length,
  unique_authorities: Object.keys(authorityCounts).length,
  authority_counts: authorityCounts,
  selection_reason_counts: reasonCounts,
  application_type_counts: typeCounts,
  registration_month_counts: monthCounts,
  selected_ids: selectedMeta.map((item) => item.id),
};
writeFileSync('pilot-selection.json', `${JSON.stringify(summary, null, 2)}\n`);
const { selected_ids: _ids, ...publicSummary } = summary;
console.log(JSON.stringify(publicSummary, null, 2));
