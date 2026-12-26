// Site history intelligence: previous planning applications that intersect
// the same canonical OpenList site boundary.
//
// Spatial overlap is evidence only. It never creates, confirms, modifies or
// withdraws a planning_development_links row. Existing reviewed explicit
// relationships are joined read-only and labelled as spatial support; pairs
// without an explicit relationship remain visible only as review candidates.

export const SITE_HISTORY_DATASET_ID = 'previous_planning_applications';
export const SITE_HISTORY_TITLE = 'Previous planning applications at this site';
export const SITE_HISTORY_CAVEATS = [
  'Spatial overlap is a screening candidate only and is not a confirmed planning relationship or permission history.',
  'Overlap calculations use canonical OpenList site boundaries where supplied; missing or incomplete boundary coverage is not evidence that no earlier application exists.',
];

function finite(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

export function classifySiteOverlapPair({
  currentApplicationId,
  otherApplication,
  intersectionAreaM2,
  currentAreaM2,
  otherAreaM2,
  existingLink = null,
  minOverlapRatio = 0.05,
} = {}) {
  const intersection = Math.max(0, finite(intersectionAreaM2));
  const currentArea = Math.max(0, finite(currentAreaM2));
  const otherArea = Math.max(0, finite(otherAreaM2));
  if (!currentApplicationId || !otherApplication?.application_id || intersection <= 0) return null;
  if (currentApplicationId === otherApplication.application_id) return null;
  const ratioCurrent = currentArea > 0 ? intersection / currentArea : null;
  const ratioSmaller = Math.min(currentArea, otherArea) > 0 ? intersection / Math.min(currentArea, otherArea) : null;
  const unionArea = Math.max(0, currentArea + otherArea - intersection);
  const iou = unionArea > 0 ? intersection / unionArea : null;
  if (ratioSmaller !== null && ratioSmaller < minOverlapRatio) return null;
  return {
    application_id: otherApplication.application_id,
    reference: otherApplication.reference || null,
    authority_code: otherApplication.authority_code || null,
    normalized_status: otherApplication.normalized_status || null,
    registration_date: otherApplication.registration_date || null,
    intersection_area_m2: Math.round(intersection * 100) / 100,
    overlap_percent: ratioCurrent === null ? null : Math.min(100, Math.round(ratioCurrent * 10000) / 100),
    overlap_ratio_smaller: ratioSmaller === null ? null : Math.round(ratioSmaller * 10000) / 10000,
    iou: iou === null ? null : Math.round(iou * 10000) / 10000,
    classification: existingLink
      ? 'existing_relationship_spatial_support'
      : 'spatial_overlap_only_candidate',
    relationship_evidence: existingLink ? 'existing_reviewed_relationship' : 'spatial_overlap_only',
    existing_relation_type: existingLink?.relation_type || null,
  };
}

function formatDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

export function buildSiteHistoryDatasetResult({
  currentApplicationId,
  currentBoundaryAvailable,
  currentAreaM2,
  overlaps = [],
  datasetAvailable = true,
  incomplete = false,
  unavailableReason = null,
} = {}) {
  const base = {
    dataset_id: SITE_HISTORY_DATASET_ID,
    title: SITE_HISTORY_TITLE,
    priority: 'P0',
    category_group: 'planning',
    coverage: 'partial',
    coverage_notes: 'Depends on canonical OpenList planning site boundary coverage and bounded loaded neighbourhood boundaries for this run.',
    scope_note: 'Earlier or later planning applications whose canonical site boundary materially overlaps this site.',
    method: null,
    match_count: 0,
    matches: [],
    caveats: [...SITE_HISTORY_CAVEATS],
  };
  if (!datasetAvailable) {
    return {
      ...base,
      relation: 'unavailable',
      coverage_status: 'unavailable',
      reason: unavailableReason || 'Canonical planning site boundary history is not available for this run.',
    };
  }
  if (!currentBoundaryAvailable) {
    return {
      ...base,
      relation: 'unavailable',
      coverage_status: 'unavailable',
      reason: 'No canonical OpenList site boundary is available for this application; previous-application overlap was not screened.',
    };
  }
  const matches = [...overlaps].sort((left, right) => {
    const leftDate = String(left.registration_date || '');
    const rightDate = String(right.registration_date || '');
    if (leftDate !== rightDate) return rightDate.localeCompare(leftDate);
    return String(left.reference || '').localeCompare(String(right.reference || ''));
  }).slice(0, 10).map((overlap) => {
    const currentDate = overlap._current_registration_date || null;
    const otherDate = overlap.registration_date || null;
    let timing = 'undated';
    if (currentDate && otherDate) timing = otherDate < currentDate ? 'earlier' : otherDate > currentDate ? 'later' : 'same';
    const radius = overlap._relation_radius_m ?? null;
    const attributes = {
      application_id: overlap.application_id,
      reference: overlap.reference,
      authority_code: overlap.authority_code,
      normalized_status: overlap.normalized_status,
      registration_date: overlap.registration_date,
      overlap_area_m2: overlap.intersection_area_m2,
      overlap_percent: overlap.overlap_percent,
      overlap_ratio_smaller: overlap.overlap_ratio_smaller,
      iou: overlap.iou,
      classification: overlap.classification,
      relationship_evidence: overlap.relationship_evidence,
      existing_relation_type: overlap.existing_relation_type,
      timing,
      ...(radius !== null ? { nearest_boundary_m: radius } : {}),
    };
    return {
      key: overlap.application_id,
      name: overlap.reference || overlap.application_id,
      category: overlap.classification,
      distance_m: 0,
      intersection_area_m2: overlap.intersection_area_m2,
      overlap_percent: overlap.overlap_percent,
      attributes,
    };
  });
  const verified = matches.filter((match) => match.category === 'existing_relationship_spatial_support').length;
  const candidates = matches.filter((match) => match.category === 'spatial_overlap_only_candidate').length;
  if (incomplete && !matches.length) {
    return {
      ...base,
      relation: 'unavailable',
      coverage_status: 'unavailable',
      reason: 'Canonical neighbourhood boundary coverage was incomplete or truncated for this application; previous-application overlap could not be fully checked.',
      caveats: [...base.caveats, 'Incomplete neighbourhood boundary coverage is reported as unavailable history rather than a no-match result.'],
    };
  }
  return {
    ...base,
    method: 'boundary',
    relation: matches.length ? 'intersects' : 'no_match',
    coverage_status: incomplete ? 'partial' : 'complete',
    match_count: matches.length,
    nearest_distance_m: matches.length ? 0 : null,
    overlap_percent: currentAreaM2 && overlaps.length
      ? Math.min(100, Math.round((Math.max(...overlaps.map((item) => finite(item.intersection_area_m2))) / finite(currentAreaM2)) * 10000) / 100)
      : null,
    matches,
    verified_relationship_count: verified,
    spatial_overlap_candidate_count: candidates,
    caveats: [
      ...SITE_HISTORY_CAVEATS,
      ...(incomplete ? ['Neighbourhood boundary coverage was incomplete or truncated; other overlapping applications may be missing.'] : []),
      ...(verified ? ['Existing reviewed planning relationships are labelled separately from spatial overlap candidates.'] : []),
    ],
  };
}

export async function computeSiteHistoryForTargets(client, {
  targetApplicationIds = [],
  boundaries = [],
  links = [],
  minOverlapRatio = 0.05,
} = {}) {
  const targetIds = [...new Set((targetApplicationIds || []).filter(Boolean).map(String))];
  const results = new Map();
  if (!targetIds.length) return results;
  if (!Array.isArray(boundaries) || !boundaries.length) return results;
  const linkMap = new Map();
  for (const link of links || []) {
    if (!link || link.reviewed === false) continue;
    const keyA = `${link.predecessor_id}|${link.successor_id}`;
    const keyB = `${link.successor_id}|${link.predecessor_id}`;
    linkMap.set(keyA, link);
    linkMap.set(keyB, link);
  }
  await client.query('begin');
  try {
    await client.query(`
      create temp table if not exists geo_site_history_boundaries (
        application_id text primary key,
        reference text,
        authority_code text,
        normalized_status text,
        registration_date date,
        area_m2 double precision,
        geom geometry(Geometry, 2157),
        source text,
        is_target boolean not null default false
      ) on commit drop
    `);
    await client.query('truncate geo_site_history_boundaries');
    const rows = (boundaries || []).filter((item) => item?.application_id && item?.geometry).map((item) => ({
      application_id: String(item.application_id),
      reference: item.reference || null,
      authority_code: item.authority_code || null,
      normalized_status: item.normalized_status || null,
      registration_date: formatDate(item.registration_date),
      area_m2: item.area_m2 ?? null,
      geometry: item.geometry,
      source: item.source || null,
      is_target: targetIds.includes(String(item.application_id)),
    }));
    if (rows.length) {
      await client.query(`
        insert into geo_site_history_boundaries (
          application_id, reference, authority_code, normalized_status, registration_date, area_m2, geom, source, is_target
        )
        select
          x.application_id, x.reference, x.authority_code, x.normalized_status, x.registration_date,
          coalesce(x.area_m2, nullif(st_area(x.g), 0)), x.g, x.source, x.is_target
        from (
          select
            r.application_id, r.reference, r.authority_code, r.normalized_status, r.registration_date,
            r.area_m2,
            case when r.geometry is not null
              then st_transform(st_setsrid(st_geomfromgeojson(r.geometry::text), 4326), 2157)
              else null end as g,
            r.source, r.is_target
          from jsonb_to_recordset($1::jsonb) as r(
            application_id text, reference text, authority_code text, normalized_status text,
            registration_date date, area_m2 double precision, geometry jsonb, source text, is_target boolean
          )
        ) x
        where x.application_id is not null and x.g is not null
        on conflict (application_id) do update set
          reference = excluded.reference,
          authority_code = excluded.authority_code,
          normalized_status = excluded.normalized_status,
          registration_date = excluded.registration_date,
          area_m2 = excluded.area_m2,
          geom = excluded.geom,
          source = excluded.source,
          is_target = excluded.is_target
      `, [JSON.stringify(rows)]);
    }
    await client.query('create index if not exists geo_site_history_boundaries_geom_idx on geo_site_history_boundaries using gist (geom)');
    // Compute per-target overlap candidates from the bounded boundary set.
    const { rows: overlaps } = await client.query(`
      with candidates as (
        select
          t.application_id as current_application_id,
          t.registration_date::text as current_registration_date,
          t.area_m2 as current_area_m2,
          o.application_id as other_application_id,
          o.reference as other_reference,
          o.authority_code as other_authority_code,
          o.normalized_status as other_normalized_status,
          o.registration_date::text as other_registration_date,
          o.area_m2 as other_area_m2,
          case when st_isvalid(t.geom) then t.geom else st_makevalid(t.geom) end as t_geom,
          case when st_isvalid(o.geom) then o.geom else st_makevalid(o.geom) end as o_geom
        from geo_site_history_boundaries t
        join geo_site_history_boundaries o
          on t.application_id <> o.application_id
        where t.is_target
          and t.geom && o.geom
          and st_intersects(t.geom, o.geom)
      )
      select
        current_application_id, current_registration_date, current_area_m2,
        other_application_id, other_reference, other_authority_code, other_normalized_status,
        other_registration_date, other_area_m2,
        case when st_intersects(t_geom, o_geom) then st_area(st_intersection(t_geom, o_geom)) else 0 end as intersection_area_planar
      from candidates
      order by current_application_id, other_registration_date desc nulls last, other_application_id
    `);
    // Area from canonical rows is geodesic; planar intersection fallback if null.
    for (const row of overlaps) {
      const currentId = row.current_application_id;
      if (!results.has(currentId)) results.set(currentId, { overlaps: [], currentAreaM2: finite(row.current_area_m2) });
      const currentArea = finite(row.current_area_m2);
      const otherArea = finite(row.other_area_m2, 0);
      // Prefer geodesic-style area: when both areas are present scale the ITM
      // planar intersection by the ratio of authoritative area to planar source
      // area is unnecessary at national scale; use ITM square metres directly.
      const intersection = finite(row.intersection_area_planar);
      const existingLink = linkMap.get(`${row.current_application_id}|${row.other_application_id}`) || null;
      const overlap = classifySiteOverlapPair({
        currentApplicationId: currentId,
        otherApplication: {
          application_id: row.other_application_id,
          reference: row.other_reference,
          authority_code: row.other_authority_code,
          normalized_status: row.other_normalized_status,
          registration_date: row.other_registration_date,
        },
        intersectionAreaM2: intersection,
        currentAreaM2: currentArea,
        otherAreaM2: otherArea,
        existingLink,
        minOverlapRatio,
      });
      if (!overlap) continue;
      const targetArea = results.get(currentId).currentAreaM2;
      overlap._current_registration_date = row.current_registration_date || null;
      overlap._relation_radius_m = null;
      results.get(currentId).overlaps.push(overlap);
      if (targetArea) results.get(currentId).currentAreaM2 = targetArea;
    }
    await client.query('commit');
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  }
  return results;
}

export function siteHistoryResultForApplication({
  applicationId,
  available,
  boundaryIds = new Set(),
  incompleteApplicationIds = new Set(),
  historyMap = new Map(),
  unavailableReason = null,
}) {
  const key = String(applicationId);
  const hasBoundary = boundaryIds.has(key);
  const entry = historyMap.get(key);
  return buildSiteHistoryDatasetResult({
    currentApplicationId: applicationId,
    currentBoundaryAvailable: hasBoundary,
    currentAreaM2: entry?.currentAreaM2 ?? null,
    overlaps: entry?.overlaps ?? [],
    datasetAvailable: available,
    incomplete: Boolean(incompleteApplicationIds?.has(key)),
    unavailableReason,
  });
}
