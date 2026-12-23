// Official council-source lifecycle fallback for active Agile planning records
// while the upstream Agile API is blocked. Every observation is explicitly
// labelled with its official source and date; absence from a change-only feed
// or a stale national ETL snapshot is deferred, never recorded as a fresh check.
import { AGILE_AUTHORITIES, NATIONAL_SOURCE_NAMES } from './planning-source-registry.mjs';
import { CORKCITY_APAS_URL } from './council-corkcity-arcgis.mjs';
import { FINGAL_ARCGIS_URL, FINGAL_REF } from './council-fingal-arcgis.mjs';
import { fetchDublinCityMapzonePending } from './council-dublincity-mapzone.mjs';
import { eplanDecisionText, NATIONAL_ARCGIS_QUERY_URL } from './eplan-national-fallback.mjs';
import { sanitizePlanningLifecycleFields } from './planning-integrity.mjs';

export const AGILE_FALLBACK_MAX_AGE_DAYS = 21;
// Keep GET query URLs safely below the ~2 KB official ArcGIS gateway limit.
export const AGILE_FALLBACK_MAX_BATCH = 40;
export const CORK_MAPALERTS_LIFECYCLE_CUTOFF = '2026-08-01';
export const CORK_COUNTY_REF = /^\d{2}\/\d{4,6}$/;

// Canonical labels understood by OpenList's planning-status normaliser.
export const AGILE_STATUS_LABELS = Object.freeze({
  pre_validation: 'Pre-validation',
  registered: 'Application registered',
  under_assessment: 'Under assessment',
  further_information_requested: 'Further information requested',
  further_information_received: 'Further information received',
  decision_made: 'Decision made',
  final_grant: 'Final grant',
  appealed: 'Under appeal',
  appeal_decided: 'Appeal decided',
  withdrawn: 'Withdrawn',
  invalid: 'Invalid Application',
  finalised: 'Application finalised',
});

const ISO_DAY = /^\d{4}-\d\d-\d\d$/;
const compact = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
const normaliseReference = (value) => String(value ?? '').trim().replace(/\s+/g, '').toUpperCase();
const escapeSql = (value) => String(value).replaceAll("'", "''");

function isIsoDay(value) {
  if (typeof value !== 'string' || !ISO_DAY.test(value)) return false;
  const parsed = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value;
}

function isoDayFromMs(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString().slice(0, 10);
}

function hasRawDate(value) {
  return value !== null && value !== undefined && value !== '';
}

function eventDay(ms, today) {
  const day = isoDayFromMs(ms);
  if (!day || !isIsoDay(today) || day > today) return null;
  return day;
}

function decisionText(value) {
  const text = compact(value);
  if (!text || /^n\/?a$/i.test(text) || /^(?:null|none)$/i.test(text)) return null;
  return eplanDecisionText(text);
}

export function officialLifecycleStatus(raw) {
  const key = compact(raw).toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!key) return null;
  if (/\binvalid\b|\bincomplete\b/.test(key)) return 'invalid';
  if (/\bwithdraw/.test(key)) return 'withdrawn';
  if (/\bfinal\s+grant\b/.test(key)) return 'final_grant';
  if (/\bappeal\s+decided\b|\bappeal\s+decision\b|\bdecided\s+on\s+appeal\b/.test(key)) return 'appeal_decided';
  if (/\bappeal/.test(key)) return 'appealed';
  if (/\bdecision\s+made\b|\bdecided\b|\bdecision\s+issued\b|\bdecision\s+notice\b|\bpermission\s+granted\b|\bgrant(?:ed)?\b|\brefus(?:e|ed|al)\b|\bconditional(?:\s+permission)?\b/.test(key)) return 'decision_made';
  if (/\bfurther\s+information\s+received\b|\badditional\s+information\s+received\b|\bai\s+received\b|\bfi\s+received\b/.test(key)) return 'further_information_received';
  if (/\bfurther\s+information\b|\badditional\s+information\b|\bfi\s+requested\b|\bawaiting\s+(?:f\.?i\.?|further|additional|ai)\b/.test(key)) return 'further_information_requested';
  if (/\bvalidation\b/.test(key)) return 'pre_validation';
  if (/\bregistered\b|\bnew\s+application\b|\bvalid\b/.test(key)) return 'registered';
  if (/\bassessment\b|\breview\b|\brecommendation\b|\ballocation\b|\breferral\b/.test(key)) return 'under_assessment';
  if (/\bfinalis|\barchived\b|\bclosed\b/.test(key)) return 'finalised';
  return null;
}

function baseObservation(reference, normalizedStatus, sourceType, sourceUrl, checkedAt) {
  if (!normalizedStatus || !AGILE_STATUS_LABELS[normalizedStatus]) return null;
  return {
    reference,
    normalized_status: normalizedStatus,
    status: AGILE_STATUS_LABELS[normalizedStatus],
    source_type: sourceType,
    source_url: sourceUrl,
    source_observed_at: checkedAt,
  };
}

function mapCorkCityStatus(attributes, today) {
  const app = compact(attributes.appStatus);
  const pub = compact(attributes.publicStatus);
  const combined = `${app} ${pub}`;
  if (attributes.dateAppealDecision != null || decisionText(attributes.appealdecision)) return 'appeal_decided';
  if (decisionText(attributes.Decision) || attributes.decisionDate != null ||
      /decision\s+(?:made|issued)\b|\bdecided\b/i.test(combined)) return 'decision_made';
  if (attributes.dateAppealSubmitted != null || /\bappeal/i.test(combined)) return 'appealed';
  const direct = officialLifecycleStatus(combined);
  if (direct === 'further_information_requested' && attributes.fiRecievedDate != null) {
    return 'further_information_received';
  }
  if (direct) return direct;
  if (/further\s+information|\bfi\b/i.test(combined)) {
    return attributes.fiRecievedDate != null ? 'further_information_received' : 'further_information_requested';
  }
  return null;
}

export function mapCorkCityApasLifecycle(attributes, { checkedAt = new Date().toISOString() } = {}) {
  if (!attributes || typeof attributes !== 'object') return null;
  const reference = compact(attributes.PlanningRefNo).toUpperCase();
  if (!CORK_COUNTY_REF.test(reference)) return null;
  const today = checkedAt.slice(0, 10);
  const normalized = mapCorkCityStatus(attributes, today);
  if (!normalized) return null;
  const received = isoDayFromMs(attributes.recievedDate);
  const observation = baseObservation(reference, normalized, 'corkcity_apas_arcgis', CORKCITY_APAS_URL, checkedAt);
  if (!observation) return null;
  const decision = normalized === 'decision_made' ? decisionText(attributes.Decision) : null;
  const decisionDate = eventDay(attributes.decisionDate, today);
  const finalGrantDate = eventDay(attributes.finalgrantdate, today);
  const fiRequestDate = eventDay(attributes.fiRequestDate, today);
  const fiReceivedDate = eventDay(attributes.fiRecievedDate, today);
  const appealLodgedDate = eventDay(attributes.dateAppealSubmitted, today);
  const appealDecisionDate = eventDay(attributes.dateAppealDecision, today);
  const decisionDueDate = isoDayFromMs(attributes.decisionDueDate);
  for (const [raw, parsed] of [
    [attributes.decisionDate, decisionDate], [attributes.finalgrantdate, finalGrantDate],
    [attributes.fiRequestDate, fiRequestDate], [attributes.fiRecievedDate, fiReceivedDate],
    [attributes.dateAppealSubmitted, appealLodgedDate], [attributes.dateAppealDecision, appealDecisionDate],
  ]) if (hasRawDate(raw) && !parsed) return null;
  if (hasRawDate(attributes.decisionDueDate) && !decisionDueDate) return null;
  if (decisionDate && received && decisionDate < received) return null;
  if (finalGrantDate && decisionDate && finalGrantDate < decisionDate) return null;
  if (fiReceivedDate && fiRequestDate && fiReceivedDate < fiRequestDate) return null;
  if (appealLodgedDate && decisionDate && appealLodgedDate < decisionDate) return null;
  if (appealDecisionDate && appealLodgedDate && appealDecisionDate < appealLodgedDate) return null;
  if (decision) observation.decision_text = decision;
  if (decisionDate) observation.decision_date = decisionDate;
  if (decisionDueDate) observation.decision_due_date = decisionDueDate;
  if (finalGrantDate) observation.final_grant_date = finalGrantDate;
  if (fiRequestDate) observation.further_information_requested_date = fiRequestDate;
  if (fiReceivedDate) observation.further_information_received_date = fiReceivedDate;
  if (appealLodgedDate) observation.appeal_lodged_date = appealLodgedDate;
  if (appealDecisionDate) observation.appeal_decision_date = appealDecisionDate;
  if (received) observation.official_received_date = received;
  return sanitizePlanningLifecycleFields(observation);
}

export function mapFingalArcGisLifecycle(attributes, { checkedAt = new Date().toISOString() } = {}) {
  if (!attributes || typeof attributes !== 'object') return null;
  const reference = compact(attributes.PLANNING_REFERENCE).toUpperCase();
  if (!FINGAL_REF.test(reference)) return null;
  const statusKey = compact(attributes.CURRENT_STATUS).toLowerCase();
  // Only unambiguous terminal/appeal states are lifecycle evidence. "Pending"
  // adds no verified change, and "Invalid or Withdrawn" cannot distinguish the two.
  const normalized = statusKey === 'decided' ? 'decision_made'
    : statusKey === 'on appeal' ? 'appealed' : null;
  if (!normalized) return null;
  const today = checkedAt.slice(0, 10);
  const observation = baseObservation(reference, normalized, 'fingal_arcgis', FINGAL_ARCGIS_URL, checkedAt);
  if (!observation) return null;
  const decisionDate = normalized === 'decision_made' ? eventDay(attributes.DECISION_DATE, today) : null;
  if (normalized === 'decision_made' && hasRawDate(attributes.DECISION_DATE) && !decisionDate) return null;
  if (decisionDate) observation.decision_date = decisionDate;
  observation.official_status_label = compact(attributes.CURRENT_STATUS) || null;
  // Fingal's open layer does not publish a grant/refusal outcome; never infer one.
  return observation;
}

export function mapNationalAgileLifecycle(
  attributes,
  authorityCode,
  { checkedAt = new Date().toISOString(), now = new Date(), maxAgeDays = AGILE_FALLBACK_MAX_AGE_DAYS } = {},
) {
  if (!attributes || typeof attributes !== 'object') return null;
  const expectedAuthority = NATIONAL_SOURCE_NAMES[authorityCode];
  if (!AGILE_AUTHORITIES[authorityCode] || !expectedAuthority) return null;
  if (compact(attributes.PlanningAuthority) !== expectedAuthority) return null;
  const reference = normaliseReference(attributes.ApplicationNumber);
  if (!reference) return null;
  const etlDate = isoDayFromMs(attributes.ETL_DATE);
  if (!etlDate) return null;
  const today = checkedAt.slice(0, 10) || now.toISOString().slice(0, 10);
  const ageDays = (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${etlDate}T00:00:00Z`)) / 86400000;
  if (!Number.isFinite(ageDays) || ageDays < 0 || ageDays > maxAgeDays) return null;
  const normalized = officialLifecycleStatus(attributes.ApplicationStatus);
  if (!normalized) return null;
  const observation = baseObservation(reference, normalized, 'national_arcgis', NATIONAL_ARCGIS_QUERY_URL, checkedAt);
  if (!observation) return null;
  const received = isoDayFromMs(attributes.ReceivedDate);
  const decisionDate = eventDay(attributes.DecisionDate, today);
  const finalGrantDate = eventDay(attributes.GrantDate, today);
  const fiRequestDate = eventDay(attributes.FIRequestDate, today);
  const fiReceivedDate = eventDay(attributes.FIRecDate, today);
  const withdrawalDate = eventDay(attributes.WithdrawnDate, today);
  const appealLodgedDate = eventDay(attributes.AppealSubmittedDate, today);
  const appealDecisionDate = eventDay(attributes.AppealDecisionDate, today);
  const decisionDueDate = isoDayFromMs(attributes.DecisionDueDate);
  for (const [raw, parsed] of [
    [attributes.DecisionDate, decisionDate], [attributes.GrantDate, finalGrantDate],
    [attributes.FIRequestDate, fiRequestDate], [attributes.FIRecDate, fiReceivedDate],
    [attributes.WithdrawnDate, withdrawalDate], [attributes.AppealSubmittedDate, appealLodgedDate],
    [attributes.AppealDecisionDate, appealDecisionDate],
  ]) if (hasRawDate(raw) && !parsed) return null;
  if (hasRawDate(attributes.DecisionDueDate) && !decisionDueDate) return null;
  if (decisionDate && received && decisionDate < received) return null;
  if (finalGrantDate && decisionDate && finalGrantDate < decisionDate) return null;
  if (fiReceivedDate && fiRequestDate && fiReceivedDate < fiRequestDate) return null;
  if (appealLodgedDate && decisionDate && appealLodgedDate < decisionDate) return null;
  if (appealDecisionDate && appealLodgedDate && appealDecisionDate < appealLodgedDate) return null;
  const decision = ['decision_made', 'appealed', 'appeal_decided', 'final_grant'].includes(normalized)
    ? decisionText(attributes.Decision) : null;
  if (decision) observation.decision_text = decision;
  if (decisionDate) observation.decision_date = decisionDate;
  if (decisionDueDate) observation.decision_due_date = decisionDueDate;
  if (finalGrantDate) observation.final_grant_date = finalGrantDate;
  if (fiRequestDate) observation.further_information_requested_date = fiRequestDate;
  if (fiReceivedDate) observation.further_information_received_date = fiReceivedDate;
  if (withdrawalDate) observation.withdrawal_date = withdrawalDate;
  if (appealLodgedDate) observation.appeal_lodged_date = appealLodgedDate;
  if (appealDecisionDate) observation.appeal_decision_date = appealDecisionDate;
  if (received) observation.official_received_date = received;
  observation.national_etl_date = etlDate;
  return sanitizePlanningLifecycleFields(observation);
}

export function mapCorkMapalertsLifecycleObservation(observation, { checkedAt = new Date().toISOString() } = {}) {
  if (!observation || typeof observation !== 'object') return null;
  const reference = compact(observation.reference).toUpperCase();
  if (!CORK_COUNTY_REF.test(reference)) return null;
  const normalized = compact(observation.normalized_status).toLowerCase();
  if (!AGILE_STATUS_LABELS[normalized]) return null;
  const today = checkedAt.slice(0, 10);
  const mapped = baseObservation(
    reference, normalized, 'cork_county_mapalerts_lifecycle', compact(observation.source_url) || null, checkedAt,
  );
  if (!mapped) return null;
  if (observation.decision_date && !isIsoDay(observation.decision_date)) return null;
  const decisionDate = normalized === 'decision_made' && isIsoDay(observation.decision_date) &&
    observation.decision_date <= today ? observation.decision_date : null;
  if (normalized === 'decision_made' && observation.decision_date && !decisionDate) return null;
  if (decisionDate) mapped.decision_date = decisionDate;
  const decision = normalized === 'decision_made' ? decisionText(observation.decision_text) : null;
  if (decision) mapped.decision_text = decision;
  if (isIsoDay(observation.observed_week)) mapped.observed_week = observation.observed_week;
  // The weekly publication date is provenance only, never an event date.
  return mapped;
}

async function fetchArcGisJson(url, { fetcher = fetch, timeoutMs = 25000 } = {}) {
  const response = await fetcher(url, {
    headers: { 'User-Agent': 'Public records data worker' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error(`official_arcgis_http_${response.status}`);
  const body = await response.json();
  if (body?.error) throw new Error(`official_arcgis_error:${String(body.error.message || 'query_failed').slice(0, 180)}`);
  if (!Array.isArray(body?.features)) throw new Error('official_arcgis_invalid_response');
  return body;
}

export async function fetchCorkCityApasBatch({
  references, fetcher = fetch, now = new Date(), timeoutMs = 25000,
} = {}) {
  if (!Array.isArray(references)) throw new Error('references must be an array');
  const unique = [...new Set(references.map(normaliseReference).filter(Boolean))];
  if (!unique.length) return new Map();
  if (unique.length > AGILE_FALLBACK_MAX_BATCH) throw new Error('corkcity_arcgis_batch_too_large');
  const checkedAt = now.toISOString();
  const params = new URLSearchParams({
    where: `PlanningRefNo IN (${unique.map((ref) => `'${escapeSql(ref)}'`).join(',')})`,
    outFields: [
      'PlanningRefNo', 'recievedDate', 'appStatus', 'publicStatus', 'Decision', 'decisionDate',
      'finalgrantdate', 'fiRequestDate', 'fiRecievedDate', 'decisionDueDate', 'dateAppealSubmitted',
      'appealdecision', 'dateAppealDecision',
    ].join(','),
    returnGeometry: 'false',
    f: 'json',
    resultRecordCount: String(AGILE_FALLBACK_MAX_BATCH),
  });
  const body = await fetchArcGisJson(`${CORKCITY_APAS_URL}/query?${params}`, { fetcher, timeoutMs });
  const mapped = new Map();
  for (const feature of body.features) {
    const attributes = feature?.attributes;
    const reference = normaliseReference(attributes?.PlanningRefNo);
    if (!reference || !unique.includes(reference) || mapped.has(reference)) continue;
    const observation = mapCorkCityApasLifecycle(attributes, { checkedAt });
    if (observation) mapped.set(reference, observation);
  }
  return mapped;
}

export async function fetchFingalArcGisBatch({
  references, fetcher = fetch, now = new Date(), timeoutMs = 25000,
} = {}) {
  if (!Array.isArray(references)) throw new Error('references must be an array');
  const unique = [...new Set(references.map(normaliseReference).filter(Boolean))];
  if (!unique.length) return new Map();
  if (unique.length > AGILE_FALLBACK_MAX_BATCH) throw new Error('fingal_arcgis_batch_too_large');
  const checkedAt = now.toISOString();
  const params = new URLSearchParams({
    where: `PLANNING_REFERENCE IN (${unique.map((ref) => `'${escapeSql(ref)}'`).join(',')})`,
    outFields: 'PLANNING_REFERENCE,CURRENT_STATUS,DECISION_DATE,REGISTRATION_DATE',
    returnGeometry: 'false',
    f: 'json',
    resultRecordCount: String(AGILE_FALLBACK_MAX_BATCH),
  });
  const body = await fetchArcGisJson(`${FINGAL_ARCGIS_URL}/query?${params}`, { fetcher, timeoutMs });
  const mapped = new Map();
  for (const feature of body.features) {
    const attributes = feature?.attributes;
    const reference = normaliseReference(attributes?.PLANNING_REFERENCE);
    if (!reference || !unique.includes(reference) || mapped.has(reference)) continue;
    const observation = mapFingalArcGisLifecycle(attributes, { checkedAt });
    if (observation) mapped.set(reference, observation);
  }
  return mapped;
}

export async function fetchNationalAgileBatch({
  authorityCode, references, fetcher = fetch, now = new Date(), timeoutMs = 25000,
  maxAgeDays = AGILE_FALLBACK_MAX_AGE_DAYS,
} = {}) {
  const expectedAuthority = NATIONAL_SOURCE_NAMES[authorityCode];
  if (!AGILE_AUTHORITIES[authorityCode] || !expectedAuthority) throw new Error(`unsupported_agile_fallback_authority:${authorityCode}`);
  if (!Array.isArray(references)) throw new Error('references must be an array');
  const unique = [...new Set(references.map(normaliseReference).filter(Boolean))];
  if (!unique.length) return new Map();
  if (unique.length > AGILE_FALLBACK_MAX_BATCH) throw new Error('national_agile_batch_too_large');
  const constrained = unique.filter((reference) => /^[A-Z0-9/.-]{2,40}$/.test(reference));
  if (!constrained.length) return new Map();
  const checkedAt = now.toISOString();
  const params = new URLSearchParams({
    where: `PlanningAuthority = '${escapeSql(expectedAuthority)}' AND ApplicationNumber IN (${constrained.map((ref) => `'${escapeSql(ref)}'`).join(',')})`,
    outFields: [
      'ApplicationNumber', 'PlanningAuthority', 'ApplicationStatus', 'Decision', 'DecisionDate',
      'DecisionDueDate', 'GrantDate', 'FIRequestDate', 'FIRecDate', 'WithdrawnDate',
      'AppealSubmittedDate', 'AppealDecisionDate', 'ExpiryDate', 'ReceivedDate', 'ETL_DATE', 'LinkAppDetails',
    ].join(','),
    returnGeometry: 'false',
    f: 'json',
    resultRecordCount: String(AGILE_FALLBACK_MAX_BATCH),
  });
  const body = await fetchArcGisJson(`${NATIONAL_ARCGIS_QUERY_URL}?${params}`, { fetcher, timeoutMs });
  const mapped = new Map();
  for (const feature of body.features) {
    const attributes = feature?.attributes;
    const reference = normaliseReference(attributes?.ApplicationNumber);
    if (!reference || !constrained.includes(reference) || mapped.has(reference)) continue;
    const observation = mapNationalAgileLifecycle(attributes, authorityCode, { checkedAt, now, maxAgeDays });
    if (observation) mapped.set(reference, observation);
  }
  return mapped;
}

export async function loadCorkMapalertsLifecycle(client, {
  cutoff = CORK_MAPALERTS_LIFECYCLE_CUTOFF,
  windowDays = 45,
} = {}) {
  if (!client) throw new Error('loadCorkMapalertsLifecycle requires a database client');
  const { rows } = await client.query(`
    select result->'observations' as observations,
           coalesce(result->>'week_ending', input->>'week_ending') as week_ending
    from work_items
    where job_type='council_mapalerts_lifecycle'
      and status='completed'
      and completed_at >= now() - ($1::int * interval '1 day')
    order by completed_at desc
  `, [Math.max(1, Math.min(180, Number(windowDays) || 45))]);
  const byReference = new Map();
  for (const row of rows) {
    for (const raw of Array.isArray(row.observations) ? row.observations : []) {
      const reference = compact(raw?.reference).toUpperCase();
      const week = isIsoDay(raw?.observed_week) ? raw.observed_week
        : isIsoDay(row.week_ending) ? row.week_ending : null;
      if (!CORK_COUNTY_REF.test(reference) || !week || week < cutoff) continue;
      const existing = byReference.get(reference);
      if (existing && String(existing.observed_week || '') > week) continue;
      byReference.set(reference, { ...raw, reference, observed_week: week });
    }
  }
  const mapped = new Map();
  const checkedAt = new Date().toISOString();
  for (const [reference, raw] of byReference) {
    const observation = mapCorkMapalertsLifecycleObservation(raw, { checkedAt });
    if (observation) mapped.set(reference, observation);
  }
  return mapped;
}

const chunk = (items, size) => {
  const output = [];
  for (let index = 0; index < items.length; index += size) output.push(items.slice(index, index + size));
  return output;
};

async function deferItems(client, ids, reason, delayMs) {
  if (!ids.length) return 0;
  const result = await client.query(`
    update work_items
    set status='pending', applied_at=null, completed_at=null,
        attempts=attempts+1, last_error=$2,
        available_at=now()+($3::bigint * interval '1 millisecond'), updated_at=now()
    where id=any($1::bigint[]) and status='pending' and applied_at is null
  `, [ids, String(reason).slice(0, 500), Math.max(1, Math.floor(delayMs))]);
  return result.rowCount || 0;
}

function observationResult(item, observation) {
  const checkedAt = observation.source_observed_at || new Date().toISOString();
  return {
    ok: true,
    found: true,
    authority: item.input.local_authority_code,
    reference: item.input.reference,
    fallback_used: true,
    fallback_reason: 'agile_source_unavailable',
    source_type: observation.source_type,
    source_url: observation.source_url || null,
    checked_at: checkedAt,
    change_detected: true,
    lifecycle_change_detected: true,
    pending_production_comparison: true,
    baseline_missing: false,
    observation,
  };
}

async function completeObservationBatch(client, entries) {
  if (!entries.length) return 0;
  const payload = entries.map(({ item, observation }) => ({
    id: item.id,
    result: observationResult(item, observation),
  }));
  const { rows } = await client.query(`
    with batch as (
      select (entry->>'id')::bigint as id, entry->'result' as result
      from jsonb_array_elements($1::jsonb) entry
    ),
    updated as (
      update work_items w
      set status='completed', result=b.result, applied_at=null, completed_at=now(),
          last_error=null, attempts=w.attempts+1, updated_at=now()
      from batch b
      where w.id=b.id and w.status='pending' and w.applied_at is null
      returning w.id, w.input, w.result
    ),
    state as (
      insert into source_sync_state(job_family,application_key,last_checked_at,last_seen_change_at,metadata,updated_at)
      select 'active_planning_agile_detail',
             u.input->>'application_id',
             (u.result->>'checked_at')::timestamptz,
             null,
             jsonb_build_object(
               'source_type',u.result->>'source_type',
               'fallback_used',true,
               'fallback_reason','agile_source_unavailable',
               'last_source_status','found',
               'last_source_error',null,
               'reference',u.input->>'reference',
               'authority',u.input->>'local_authority_code',
               'pending_prod_change',true,
               'lifecycle_change_detected',true,
               'checked_against','official_fallback',
               'official_source_url',u.result->'observation'->>'source_url',
               'source_observed_week',u.result->'observation'->>'observed_week',
               'national_etl_date',u.result->'observation'->>'national_etl_date'
             ),
             now()
      from updated u
      on conflict(job_family,application_key) do update
      set last_checked_at=excluded.last_checked_at,
          metadata=coalesce(source_sync_state.metadata,'{}'::jsonb)||excluded.metadata,
          updated_at=now()
      returning 1
    )
    select (select count(*)::int from updated) as completed,
           (select count(*)::int from state) as state_written
  `, [JSON.stringify(payload)]);
  return Number(rows[0]?.completed || 0);
}

async function observationsForAuthority({
  client, authority, references, fetcher, now, loadMapalerts, loadDublinCityMapzone,
}) {
  const errors = [];
  const byReference = new Map();
  const groups = chunk(references, AGILE_FALLBACK_MAX_BATCH);
  if (authority === 'CORKCOCO') {
    try {
      const lifecycle = typeof loadMapalerts === 'function'
        ? await loadMapalerts(client)
        : await loadCorkMapalertsLifecycle(client);
      const checkedAt = now.toISOString();
      for (const [reference, raw] of lifecycle) {
        const mapped = mapCorkMapalertsLifecycleObservation(raw, { checkedAt }) || raw;
        if (mapped?.source_type) byReference.set(normaliseReference(reference), mapped);
      }
    } catch (error) {
      errors.push(error);
    }
    return { byReference, errors };
  }
  if (authority === 'DUBLINCITY') {
    try {
      const pending = typeof loadDublinCityMapzone === 'function'
        ? await loadDublinCityMapzone({ fetcher, now })
        : await fetchDublinCityMapzonePending({ fetcher, now });
      const requested = new Set(references.map(normaliseReference));
      for (const [reference, observation] of pending) {
        if (requested.has(reference)) byReference.set(reference, observation);
      }
    } catch (error) {
      errors.push(error);
    }
    return { byReference, errors };
  }
  for (const slice of groups) {
    try {
      let found;
      if (authority === 'CORKCITY') {
        found = await fetchCorkCityApasBatch({ references: slice, fetcher, now });
      } else if (authority === 'FINGAL') {
        found = await fetchFingalArcGisBatch({ references: slice, fetcher, now });
      } else if (['DLR', 'SOUTHDUBLIN', 'WEXFORD'].includes(authority)) {
        found = await fetchNationalAgileBatch({ authorityCode: authority, references: slice, fetcher, now });
      } else {
        found = new Map();
      }
      for (const [reference, observation] of found) byReference.set(normaliseReference(reference), observation);
    } catch (error) {
      errors.push(error);
    }
  }
  return { byReference, errors };
}

const AUTHORITY_BLOCKED_REASON = {
  CORKCOCO: 'source_blocked:mapalerts_change_feed_no_verified_observation',
  CORKCITY: 'source_blocked:corkcity_apas_record_missing',
  DUBLINCITY: 'source_blocked:dublincity_mapzone_record_missing',
  FINGAL: 'source_blocked:fingal_official_record_not_verified',
  DLR: 'source_blocked:national_arcgis_stale_or_missing',
  SOUTHDUBLIN: 'source_blocked:national_arcgis_stale_or_missing',
  WEXFORD: 'source_blocked:national_arcgis_stale_or_missing',
};

export async function runAgileOfficialFallbackLifecycle({
  client,
  fetcher = fetch,
  loadMapalerts = null,
  loadDublinCityMapzone = null,
  limit = Math.max(1, Math.min(Number(process.env.ACTIVE_AGILE_FALLBACK_LIMIT || process.env.ACTIVE_AGILE_WORKER_LIMIT || 5000), 5000)),
  timeBudgetMs = Math.max(60_000, Number(process.env.ACTIVE_AGILE_FALLBACK_TIME_BUDGET_MS || 25 * 60 * 1000)),
  now = () => new Date(),
  sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (!client) throw new Error('runAgileOfficialFallbackLifecycle requires a database client');
  const startedAt = Date.now();
  const clock = () => (typeof now === 'function' ? now() : new Date());
  let selected = 0, completed = 0, deferred = 0, failed = 0, stoppedForTimeBudget = false;
  const byAuthority = {};
  const errors = [];
  const { rows } = await client.query(`
    select id, input, attempts, last_error
    from work_items
    where job_type='active_planning_agile_detail'
      and status='pending'
      and applied_at is null
      and available_at <= now()
    order by coalesce((input->>'priority')::numeric, 0) desc, id
    limit $1
  `, [limit]);
  selected = rows.length;
  const groups = new Map();
  for (const item of rows) {
    const authority = compact(item.input?.local_authority_code).toUpperCase();
    const reference = normaliseReference(item.input?.reference);
    if (!AGILE_AUTHORITIES[authority] || !reference || !item.input?.application_id) {
      failed += 1;
      await client.query(`
        update work_items
        set status='pending', attempts=attempts+1, last_error='source_blocked:unsupported_agile_identity',
            available_at=now()+interval '24 hours', updated_at=now()
        where id=$1 and status='pending' and applied_at is null
      `, [item.id]).catch(() => {});
      continue;
    }
    const list = groups.get(authority) || [];
    list.push({ ...item, reference });
    groups.set(authority, list);
  }

  for (const [authority, items] of groups) {
    if (Date.now() - startedAt >= timeBudgetMs) { stoppedForTimeBudget = true; break; }
    const references = items.map((item) => item.reference);
    const { byReference, errors: authorityErrors } =
      await observationsForAuthority({ client, authority, references, fetcher, now: clock(), loadMapalerts, loadDublinCityMapzone });
    const fetchFailed = authorityErrors.length > 0;
    if (fetchFailed) {
      const message = authorityErrors.map((error) => error instanceof Error ? error.message : String(error)).join('; ');
      errors.push({ authority, error: message.slice(0, 300) });
    }
    const stats = byAuthority[authority] || { selected: items.length, completed: 0, deferred: 0, failed: 0 };
    const observationEntries = [];
    const deferredGroups = new Map();
    const deferGroup = (reason, delayMs) => {
      const key = `${reason}|${delayMs}`;
      if (!deferredGroups.has(key)) deferredGroups.set(key, { reason, delayMs, ids: [] });
      return deferredGroups.get(key).ids;
    };
    for (const item of items) {
      if (Date.now() - startedAt >= timeBudgetMs) { stoppedForTimeBudget = true; break; }
      if (fetchFailed && authority !== 'CORKCOCO') {
        deferGroup(`source_unavailable:${authority.toLowerCase()}_official_fetch_failed`, 6 * 3600 * 1000).push(item.id);
        continue;
      }
      const observation = byReference.get(item.reference);
      if (!observation) {
        const reason = fetchFailed && authority === 'CORKCOCO'
          ? 'source_unavailable:cork_mapalerts_lifecycle_fetch_failed'
          : AUTHORITY_BLOCKED_REASON[authority] || 'source_blocked:no_verified_official_observation';
        deferGroup(reason, reason.startsWith('source_unavailable:') ? 6 * 3600 * 1000 : 24 * 3600 * 1000).push(item.id);
        continue;
      }
      observationEntries.push({ item, observation });
    }

    for (const batch of chunk(observationEntries, 25)) {
      try {
        const written = await completeObservationBatch(client, batch);
        completed += written; stats.completed += written;
        const unwritten = batch.length - written;
        if (unwritten > 0) { deferred += unwritten; stats.deferred += unwritten; }
      } catch (error) {
        failed += batch.length; stats.failed += batch.length;
        const ids = batch.map(({ item }) => item.id);
        await deferItems(client, ids, `write_error:${error instanceof Error ? error.message : String(error)}`, 30 * 60 * 1000).catch(() => {});
      }
    }
    for (const group of deferredGroups.values()) {
      for (const ids of chunk(group.ids, 500)) {
        try {
          const deferredRows = await deferItems(client, ids, group.reason, group.delayMs);
          deferred += deferredRows; stats.deferred += deferredRows;
        } catch {
          stats.failed += ids.length; failed += ids.length;
        }
      }
    }
    byAuthority[authority] = stats;
    await sleepImpl(0);
  }
  return { selected, completed, deferred, failed, stoppedForTimeBudget, byAuthority, errors };
}

export const agileOfficialFallbackInternals = { isIsoDay, isoDayFromMs };
