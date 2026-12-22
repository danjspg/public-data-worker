// Official national ArcGIS mirror of the ePlan dataset. Used only as a bounded
// fallback when direct ePlan detail pages are unreachable from the worker host.
// Every fallback result is explicitly labelled with its provenance; it is never
// reported as a direct ePlan fetch.
import { EPLAN_AUTHORITIES, NATIONAL_SOURCE_NAMES } from './planning-source-registry.mjs';
import { canonicalEplanApplicationUrl, sanitizePlanningLifecycleFields } from './planning-integrity.mjs';

export const NATIONAL_ARCGIS_QUERY_URL='https://services.arcgis.com/NzlPQPKn5QF9v2US/ArcGIS/rest/services/IrishPlanningApplications/FeatureServer/0/query';
export const NATIONAL_FALLBACK_MAX_AGE_DAYS=21;
export const NATIONAL_FALLBACK_MAX_BATCH=200;
const OUT_FIELDS=[
  'ApplicationNumber','PlanningAuthority','ApplicationStatus','Decision','DecisionDate','DecisionDueDate',
  'GrantDate','FIRequestDate','FIRecDate','WithdrawnDate','AppealSubmittedDate','AppealDecisionDate',
  'ExpiryDate','ReceivedDate','ETL_DATE','LinkAppDetails'
].join(',');

const compact=(value)=>String(value??'').replace(/\s+/g,' ').trim();
const normaliseReference=(value)=>String(value??'').trim().replace(/\s+/g,'').toUpperCase();
const escapeSql=(value)=>String(value).replaceAll("'","''");

export function eplanDecisionText(value){
  const raw=compact(value);
  if(!raw||/^n\/?a$/i.test(raw))return null;
  // ePlan detail pages present simple council decision labels in title case
  // ("Conditional", "Refused", "Grant Permission"). Preserve labels that
  // already carry deliberate mixed case such as "Granted (Conditional)".
  if(raw===raw.toUpperCase()&&/[A-Z]/.test(raw)){
    return raw.toLowerCase().replace(/\b[a-z]/g,(character)=>character.toUpperCase());
  }
  return raw;
}

function isoDate(value){
  if(typeof value!=='number'||!Number.isFinite(value))return null;
  const date=new Date(value);
  return Number.isNaN(date.getTime())?null:date.toISOString().slice(0,10);
}

export function mapNationalEplanApplication(attributes, authorityCode, {checkedAt=new Date().toISOString()}={}){
  const config=EPLAN_AUTHORITIES[authorityCode];
  const expectedAuthority=NATIONAL_SOURCE_NAMES[authorityCode];
  if(!config||!expectedAuthority||!attributes||typeof attributes!=='object')return null;
  if(compact(attributes.PlanningAuthority)!==expectedAuthority)return null;
  const reference=compact(attributes.ApplicationNumber);
  if(!reference)return null;
  return sanitizePlanningLifecycleFields({
    ok:true,
    found:true,
    local_authority:config.name,
    local_authority_code:authorityCode,
    reference,
    web_reference:reference,
    status:compact(attributes.ApplicationStatus)||null,
    decision_text:eplanDecisionText(attributes.Decision),
    registration_date:isoDate(attributes.ReceivedDate),
    // The national mirror does not publish ePlan's validated date; never infer it.
    valid_date:null,
    decision_due_date:isoDate(attributes.DecisionDueDate),
    decision_date:isoDate(attributes.DecisionDate),
    final_grant_date:isoDate(attributes.GrantDate),
    further_information_requested_date:isoDate(attributes.FIRequestDate),
    further_information_received_date:isoDate(attributes.FIRecDate),
    withdrawal_date:isoDate(attributes.WithdrawnDate),
    appeal_lodged_date:isoDate(attributes.AppealSubmittedDate),
    appeal_decision_date:isoDate(attributes.AppealDecisionDate),
    expiry_date:isoDate(attributes.ExpiryDate),
    source_url:canonicalEplanApplicationUrl(authorityCode, reference)||compact(attributes.LinkAppDetails)||null,
    source_type:'national_arcgis',
    source_preferred:'eplan',
    fallback_used:true,
    fallback_reason:'eplan_source_unavailable',
    national_etl_date:isoDate(attributes.ETL_DATE),
    checked_at:checkedAt,
  });
}

export async function fetchEplanNationalFallbackBatch({
  authorityCode,
  references,
  fetcher=fetch,
  now=new Date(),
  timeoutMs=25000,
  maxAgeDays=NATIONAL_FALLBACK_MAX_AGE_DAYS,
}={}){
  const config=EPLAN_AUTHORITIES[authorityCode];
  const expectedAuthority=NATIONAL_SOURCE_NAMES[authorityCode];
  if(!config||!expectedAuthority)throw new Error(`unsupported_eplan_fallback_authority:${authorityCode}`);
  if(!Array.isArray(references))throw new Error('references must be an array');
  const unique=[...new Set(references.map(normaliseReference).filter(Boolean))];
  if(!unique.length)return new Map();
  if(unique.length>NATIONAL_FALLBACK_MAX_BATCH)throw new Error('national_fallback_batch_too_large');

  const params=new URLSearchParams({
    where:`PlanningAuthority = '${escapeSql(expectedAuthority)}' AND ApplicationNumber IN (${unique.map((reference)=>`'${escapeSql(reference)}'`).join(',')})`,
    outFields:OUT_FIELDS,
    returnGeometry:'false',
    f:'json',
    resultRecordCount:String(NATIONAL_FALLBACK_MAX_BATCH),
  });
  const response=await fetcher(`${NATIONAL_ARCGIS_QUERY_URL}?${params}`,{
    headers:{'User-Agent':'Public records data worker'},
    signal:AbortSignal.timeout(timeoutMs),
  });
  if(!response.ok)throw new Error(`national_arcgis_http_${response.status}`);
  const body=await response.json();
  if(body?.error)throw new Error(`national_arcgis_error:${String(body.error.message||'query_failed').slice(0,180)}`);
  if(!Array.isArray(body?.features))throw new Error('national_arcgis_invalid_response');

  const nowMs=now.getTime();
  const byReference=new Map();
  for(const feature of body.features){
    const attributes=feature?.attributes;
    if(!attributes)continue;
    if(compact(attributes.PlanningAuthority)!==expectedAuthority)continue;
    const reference=normaliseReference(attributes.ApplicationNumber);
    if(!reference||!unique.includes(reference)||byReference.has(reference))continue;
    const etlDate=isoDate(attributes.ETL_DATE);
    if(!etlDate)continue;
    const ageDays=(nowMs-Date.parse(`${etlDate}T00:00:00Z`))/86400000;
    if(!Number.isFinite(ageDays)||ageDays<0||ageDays>maxAgeDays)continue;
    const mapped=mapNationalEplanApplication(attributes, authorityCode, {checkedAt:now.toISOString()});
    if(mapped)byReference.set(reference,mapped);
  }
  return byReference;
}
