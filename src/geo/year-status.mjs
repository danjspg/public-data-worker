// Read-only aggregate status for the 2026 Site Intelligence rollout.
// Uses only the least-privilege preview read key; never writes production or
// worker Neon. Prints aggregate counts only (no application references).
const url = String(process.env.NEXT_PUBLIC_SUPABASE_URL || '').replace(/\/$/, '');
const key = process.env.SUPABASE_PREVIEW_READ_KEY;
if (!url || !key) throw new Error('year_status_requires_NEXT_PUBLIC_SUPABASE_URL_and_SUPABASE_PREVIEW_READ_KEY');

const headers = {
  apikey: key,
  Authorization: `Bearer ${key}`,
  Prefer: 'count=exact',
  Accept: 'application/json',
};

async function count(table, query = '', select = 'id') {
  const params = new URLSearchParams();
  params.set('select', select);
  params.set('limit', '1');
  const extra = new URLSearchParams(query.startsWith('&') ? query.slice(1) : query);
  for (const [name, value] of extra.entries()) params.append(name, value);
  const response = await fetch(`${url}/rest/v1/${table}?${params.toString()}`, { headers });
  const range = response.headers.get('content-range') || '';
  const total = range.includes('/') ? Number(range.split('/').pop()) : NaN;
  if (!response.ok) {
    let detail = '';
    try { detail = (await response.json()).message || ''; } catch { /* non-fatal */ }
    return { ok: false, status: response.status, error: detail.slice(0, 160) };
  }
  if (!Number.isFinite(total)) return { ok: false, status: response.status, error: 'missing_content_range' };
  return { ok: true, count: total };
}

async function value(query) {
  const response = await fetch(`${url}/rest/v1/planning_applications?${query}`, { headers });
  if (!response.ok) return { ok: false, status: response.status };
  const rows = await response.json();
  return { ok: true, value: rows[0]?.registration_date ?? rows[0]?.updated_at ?? null };
}

const COORDS = '&grid_easting=not.is.null&grid_northing=not.is.null';
const YEAR_2026 = '&registration_date=gte.2026-01-01&registration_date=lt.2027-01-01';
const years = {};
for (const year of [2023, 2024, 2025, 2026]) {
  years[String(year)] = await count('planning_applications', `&registration_date=gte.${year}-01-01&registration_date=lt.${year + 1}-01-01`);
}

const summary = {
  generated_at: new Date().toISOString(),
  source: 'read_only_preview_key',
  planning_applications: {
    total: await count('planning_applications'),
    with_coordinates: await count('planning_applications', COORDS),
    registration_date_bounds: {
      earliest: await value('select=registration_date&order=registration_date.asc.nullslast&limit=1'),
      latest: await value('select=registration_date&order=registration_date.desc.nullslast&limit=1'),
    },
    null_registration_date: await count('planning_applications', '&registration_date=is.null'),
    by_registration_year: years,
    year_2026_total: await count('planning_applications', YEAR_2026),
    year_2026_with_coordinates: await count('planning_applications', `${YEAR_2026}${COORDS}`),
    year_2026_without_coordinates: await count('planning_applications', `${YEAR_2026}&or=(grid_easting.is.null,grid_northing.is.null)`),
  },
  enrichment_table: {
    total_rows: await count('planning_application_geo_enrichment', '', 'planning_application_id'),
  },
};
console.log(JSON.stringify(summary, null, 2));
