import pg from 'pg';
import { isSourceUnavailable, observeSource } from './source-circuit.mjs';

const { Client } = pg;
const connectionString = process.env.WORKER_DATABASE_URL;
if (!connectionString) throw new Error('WORKER_DATABASE_URL is required');

const AUTHORITY = String(process.env.PROFESSIONAL_AUTHORITY || '').toUpperCase();
const LIMIT = Math.max(1, Math.min(Number(process.env.PROFESSIONAL_WORKER_LIMIT || 300), 5000));
const DELAY_MS = Math.max(350, Number(process.env.PROFESSIONAL_WORKER_DELAY_MS || 500));
const MAX_RUNTIME_MS = Math.max(60000, Math.min(Number(process.env.PROFESSIONAL_WORKER_MAX_RUNTIME_MS || 1200000), 2700000));
const STALE_LEASE_MINUTES = Math.max(15, Math.min(Number(process.env.PROFESSIONAL_STALE_LEASE_MINUTES || 60), 240));
const CONCURRENCY = Math.max(1, Math.min(Number(process.env.PROFESSIONAL_WORKER_CONCURRENCY || 4), 8));
const AGILE_CONCURRENCY = Math.max(1, Math.min(Number(process.env.PROFESSIONAL_AGILE_CONCURRENCY || 2), CONCURRENCY));
const EPLAN_CONCURRENCY = Math.max(1, Math.min(Number(process.env.PROFESSIONAL_EPLAN_CONCURRENCY || 3), CONCURRENCY));
const AGILE_TIMEOUT_MS = Math.max(3000, Math.min(Number(process.env.PROFESSIONAL_AGILE_TIMEOUT_MS || 8000), 15000));
const EPLAN_TIMEOUT_MS = Math.max(3000, Math.min(Number(process.env.PROFESSIONAL_EPLAN_TIMEOUT_MS || 10000), 15000));
const EPLAN_BASE_URL = 'https://www.eplanning.ie';
const EPLAN_AUTHORITIES = {
  CARLOW:'CarlowCC', CAVAN:'CavanCC', CLARE:'ClareCC', DONEGAL:'DonegalCC', GALWAYCOCO:'GalwayCC', GALWAYCITY:'GalwayCity',
  KILDARE:'KildareCC', KILKENNY:'KilkennyCC', KERRY:'KerryCC', LAOIS:'LaoisCC', LIMERICK:'LimerickCCC', LEITRIM:'LeitrimCC',
  LONGFORD:'LongfordCC', LOUTH:'LouthCC', MAYO:'MayoCC', MEATH:'MeathCC', MONAGHAN:'MonaghanCC', WATERFORD:'WaterfordCCC',
  OFFALY:'OffalyCC', ROSCOMMON:'RoscommonCC', SLIGO:'SligoCC', TIPPERARY:'TipperaryCC', WESTMEATH:'WestmeathCC', WICKLOW:'WicklowCC',
};
const AGILE_AUTHORITIES = {
  CORKCOCO:{ code:'CORKCOCO', tenant:'corkcoco' }, CORKCITY:{ code:'CORKCITY', tenant:'corkcity' }, WEXFORD:{ code:'WEXFORD', tenant:'wexford' },
  DLR:{ code:'DLR', tenant:'dunlaoghaire' }, FINGAL:{ code:'FG', tenant:'fingal' }, SOUTHDUBLIN:{ code:'SD', tenant:'southdublin' },
  DUBLINCITY:{ code:'DCC', tenant:'dublincity' }, DUBLINCC:{ code:'DCC', tenant:'dublincity' },
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function htmlText(value) {
  return String(value || '').replace(/<br\s*\/?>/gi,' | ').replace(/<[^>]+>/g,' ').replace(/&nbsp;/gi,' ')
    .replace(/&amp;/gi,'&').replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'").replace(/&lt;/gi,'<').replace(/&gt;/gi,'>')
    .replace(/\s+/g,' ').trim();
}
function normalizeName(value) { return htmlText(value).normalize('NFKC').toLowerCase().replace(/[’‘`]/g,"'").replace(/\s+/g,' ').trim(); }
function identityHints(rawName,payload={}) {
  const email=htmlText(payload.email||'');
  const emailDomain=email.includes('@') ? email.split('@').pop().toLowerCase().replace(/[^a-z0-9.-]/g,'') : null;
  const careOfStripped=normalizeName(rawName).replace(/^c\s*\/\s*o\s+/,'').replace(/^care\s+of\s+/,'').trim();
  return {
    care_of_stripped_name:careOfStripped || null,
    email_domain:emailDomain || null
  };
}
function detailFields(html) {
  const fields = new Map();
  for (const row of String(html || '').matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...row[1].matchAll(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi)].map((m) => htmlText(m[1]));
    if (cells.length < 2) continue;
    const label = cells[0].replace(/:$/,'').trim().toLowerCase();
    if (label && !fields.has(label)) fields.set(label, cells.slice(1).join(' | ').trim());
  }
  return fields;
}
function parseEplanAgent(html) {
  const source = String(html || '');
  const markers = [/id=["'][^"']*agent[^"']*["']/i, />\s*Agent Details\s*</i, />\s*Agents\s*</i];
  let start = -1;
  for (const marker of markers) { const m = marker.exec(source); if (m && (start < 0 || m.index < start)) start = m.index; }
  if (start < 0) return [];
  const tail = source.slice(start);
  const endMarkers = [/id=["'][^"']*(submitter|further|company|site|decision|appeal)[^"']*["']/i, />\s*(Submitter Details|Further Information Details|Company Details|Site Location Details|Decision|Appeal)\s*</i];
  let end = tail.length;
  for (const marker of endMarkers) { const m = marker.exec(tail.slice(1)); if (m && m.index + 1 < end) end = m.index + 1; }
  const fields = detailFields(tail.slice(0,end));
  const rawName = fields.get('name') || fields.get('agent name') || null;
  if (!rawName) return [];
  const clean = htmlText(rawName), normalized = normalizeName(clean);
  if (!normalized) return [];
  const payload = {};
  for (const key of ['address','phone','telephone','email','fax']) if (fields.get(key)) payload[key] = fields.get(key);
  payload.identity_hints=identityHints(clean,payload);
  return [{ role:'agent', raw_name:clean, raw_name_normalized:normalized, confidence:100, source_payload:payload }];
}
function retryAfterMs(response) {
  const value = response?.headers?.get?.('retry-after');
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, Math.min(seconds * 1000, 60000));
  const when = Date.parse(value);
  if (!Number.isFinite(when)) return null;
  return Math.max(0, Math.min(when - Date.now(), 60000));
}
async function fetchWithTimeout(url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController(); const timer = setTimeout(() => controller.abort(), timeoutMs);
  try { return await fetch(url, { ...options, signal: controller.signal }); } finally { clearTimeout(timer); }
}
function isTimeoutError(error) {
  return error?.name === 'AbortError' || error?.name === 'TimeoutError' || /aborted|timeout/i.test(String(error || ''));
}
function sourceFamilyForAuthority(authority) {
  if (AGILE_AUTHORITIES[authority]) return 'agile';
  if (EPLAN_AUTHORITIES[authority]) return 'eplan';
  return 'manual';
}
async function fetchProfessional(authority, reference) {
  if (AGILE_AUTHORITIES[authority]) {
    const cfg = AGILE_AUTHORITIES[authority];
    const params = new URLSearchParams({ reference:String(reference).trim() });
    try {
      const response = await fetchWithTimeout(`https://planningapi.agileapplications.ie/api/application/search?${params}`, { headers:{ 'User-Agent':'Public records data worker','x-client':cfg.code,'x-product':'CITIZENPORTAL','x-service':'PA' } }, AGILE_TIMEOUT_MS);
      if (!response.ok) return { ok:false, reason:`http_${response.status}`, source_family:'agile', retry_after_ms:response.status === 429 ? retryAfterMs(response) : null };
      const data = await response.json();
      const wanted = String(reference || '').replace(/\s+/g,'').toUpperCase();
      const row = (Array.isArray(data?.results) ? data.results : []).find((r) => String(r?.reference || '').replace(/\s+/g,'').toUpperCase() === wanted);
      if (!row) return { ok:false, reason:'reference_not_found', source_family:'agile' };
      const raw = htmlText(row.agentName);
      const source_url = `https://planning.agileapplications.ie/${cfg.tenant}/search-applications/`;
      return { ok:true, reason:raw ? null : 'no_agent', source_family:'agile', source_url, professionals:raw ? [{ role:'agent',raw_name:raw,raw_name_normalized:normalizeName(raw),confidence:100,source_payload:{source_application_id:row.id ?? null,identity_hints:identityHints(raw,{})} }] : [] };
    } catch (error) {
      return { ok:false, reason:isTimeoutError(error) ? 'timeout' : 'fetch_error', error:isTimeoutError(error) ? `timeout_${AGILE_TIMEOUT_MS}ms` : String(error), source_family:'agile' };
    }
  }
  const path = EPLAN_AUTHORITIES[authority];
  if (!path) return { ok:false, reason:'unsupported_authority', source_family:'manual' };
  const ref = String(reference || '').trim().replace(/\s+/g,'').toUpperCase();
  const url = `${EPLAN_BASE_URL}/${path}/AppFileRefDetails/${encodeURIComponent(ref)}/0`;
  try {
    const response = await fetchWithTimeout(url, { headers:{ 'User-Agent':'Public records data worker' } }, EPLAN_TIMEOUT_MS);
    if (response.status === 404) return { ok:false, reason:'not_found', source_family:'eplan', source_url:url };
    if (!response.ok) return { ok:false, reason:`http_${response.status}`, source_family:'eplan', source_url:url, retry_after_ms:response.status === 429 ? retryAfterMs(response) : null };
    const professionals = parseEplanAgent(await response.text());
    return { ok:true, reason:professionals.length ? null : 'no_agent', source_family:'eplan', source_url:url, professionals };
  } catch (error) {
    return { ok:false, reason:isTimeoutError(error) ? 'timeout' : 'fetch_error', error:isTimeoutError(error) ? `timeout_${EPLAN_TIMEOUT_MS}ms` : String(error), source_family:'eplan', source_url:url };
  }
}

const client = new Client({ connectionString, ssl:{ rejectUnauthorized:false } });
await client.connect();

async function recoverStaleLeases() {
  const recovered = await client.query(`
    update work_items
    set status='pending', leased_at=null, available_at=now(),
        last_error=coalesce(last_error,'stale worker lease recovered'), updated_at=now()
    where job_type='planning_professional_backfill'
      and status='running'
      and leased_at is not null
      and leased_at < now() - make_interval(mins => $1::int)
    returning id
  `,[STALE_LEASE_MINUTES]);
  return recovered.rowCount;
}

async function promoteCommercialIntelligenceCandidates() {
  const params = [AUTHORITY, Math.min(1000, Math.max(LIMIT * 3, 300))];
  const { rows } = await client.query(`
    select c.input,c.result
    from work_items c
    left join work_items p
      on p.job_type='planning_professional_backfill'
     and p.work_key=c.input->>'application_id'
    where c.job_type='commercial_classifier_active'
      and c.input->>'application_id' is not null
      and coalesce(trim(c.input->>'agent_name'),'')=''
      and ($1='' or c.input->>'local_authority_code'=$1)
      and (
        c.input->>'queue_source'='production-supermarket-corpus-v1'
        or c.result->>'default_alert_eligible'='true'
      )
      and (p.id is null or p.status='pending')
    order by
      case when c.input->>'queue_source'='production-supermarket-corpus-v1' then 0 else 1 end,
      c.completed_at desc nulls last,
      c.id desc
    limit $2
  `, params);

  let inserted = 0, reprioritized = 0;
  for (const row of rows) {
    const source = row.input || {};
    const priority = source.queue_source === 'production-supermarket-corpus-v1' ? 5 : 10;
    const reason = priority === 5 ? 'operator-intelligence-corpus' : 'commercial-intelligence';
    const input = {
      application_id:source.application_id,
      reference:source.reference,
      local_authority_code:source.local_authority_code,
      registration_date:source.registration_date,
      source_url:source.source_url || null,
      professional_priority:priority,
      professional_priority_reason:reason,
    };
    const created = await client.query(`
      insert into work_items(job_type,work_key,input,status,available_at,updated_at)
      values('planning_professional_backfill',$1,$2::jsonb,'pending',now(),now())
      on conflict(job_type,work_key) do nothing
      returning id
    `,[String(source.application_id),JSON.stringify(input)]);
    if (created.rowCount) {
      inserted += 1;
      continue;
    }
    const patch = JSON.stringify({ professional_priority:priority, professional_priority_reason:reason });
    const updated = await client.query(`
      update work_items
      set input=input || $2::jsonb, updated_at=now()
      where job_type='planning_professional_backfill'
        and work_key=$1
        and status='pending'
        and coalesce(nullif(input->>'professional_priority','')::int,1000) > $3
      returning id
    `,[String(source.application_id),patch,priority]);
    reprioritized += updated.rowCount;
  }
  return { candidates:rows.length, inserted, reprioritized };
}

let completed = 0, deferred = 0, attempted = 0, rateLimited = 0, runtimeStopped = false;
const startedAt = Date.now();
const activeAuthorities = new Set();
const activeByFamily = new Map();
const familyCooldownUntil = new Map();
const sourceCircuits = new Map();
const statsByAuthority = {};
const statsByFamily = {};
const statsByReason = {};

function bump(container, key, field) {
  if (!container[key]) container[key] = {};
  container[key][field] = (container[key][field] || 0) + 1;
}
function familyLimit(family) {
  if (family === 'agile') return AGILE_CONCURRENCY;
  if (family === 'eplan') return EPLAN_CONCURRENCY;
  return 1;
}
function claimNext(items) {
  const now = Date.now();
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (!item) continue;
    const authority = String(item.input.local_authority_code || '').toUpperCase();
    const family = sourceFamilyForAuthority(authority);
    if (sourceCircuits.get(family)?.open) continue;
    if (activeAuthorities.has(authority)) continue;
    if ((activeByFamily.get(family) || 0) >= familyLimit(family)) continue;
    if ((familyCooldownUntil.get(family) || 0) > now) continue;
    items[i] = null;
    activeAuthorities.add(authority);
    activeByFamily.set(family, (activeByFamily.get(family) || 0) + 1);
    return { item, authority, family };
  }
  return null;
}
function releaseClaim(authority, family) {
  activeAuthorities.delete(authority);
  activeByFamily.set(family, Math.max(0, (activeByFamily.get(family) || 1) - 1));
}
function remainingCount(items) {
  let count = 0;
  for (const item of items) if (item) count += 1;
  return count;
}

try {
  const recoveredStale = await recoverStaleLeases();
  const promoted = await promoteCommercialIntelligenceCandidates();
  const params = [LIMIT];
  let authorityClause = '';
  if (AUTHORITY) { params.push(AUTHORITY); authorityClause = `and input->>'local_authority_code'=$2`; }
  const { rows } = await client.query(`
    select id,input from work_items
    where job_type='planning_professional_backfill' and status='pending' and applied_at is null and available_at<=now()
      ${authorityClause}
    order by
      coalesce(nullif(input->>'professional_priority','')::int,100) asc,
      (input->>'registration_date')::date desc,
      id desc
    limit $1
  `, params);
  const items = rows.slice();

  async function processClaim(claimed) {
    const { item, authority, family } = claimed;
    await client.query("update work_items set status='running', leased_at=now(), attempts=attempts+1, updated_at=now() where id=$1",[item.id]);
    attempted += 1;
    bump(statsByAuthority, authority || 'UNKNOWN', 'attempted');
    bump(statsByFamily, family, 'attempted');

    const result = await fetchProfessional(authority, item.input.reference);
    const transient = isSourceUnavailable(result);
    observeSource(sourceCircuits, family, result);
    const reasonKey = result.ok ? ((result.professionals || []).length ? 'found' : 'no_agent') : (result.reason || 'unknown');
    bump(statsByReason, reasonKey, transient ? 'deferred' : 'completed');

    if (transient) {
      await client.query("update work_items set status='pending',leased_at=null,result=null,available_at=now()+interval '30 minutes',last_error=$2,completed_at=null,updated_at=now() where id=$1",[item.id,String(result.error || result.reason).slice(0,500)]);
      deferred += 1;
      bump(statsByAuthority, authority || 'UNKNOWN', 'deferred');
      bump(statsByFamily, family, 'deferred');
    } else {
      await client.query("update work_items set status='completed',leased_at=null,result=$2::jsonb,completed_at=now(),last_error=null,updated_at=now() where id=$1",[item.id,JSON.stringify(result)]);
      completed += 1;
      bump(statsByAuthority, authority || 'UNKNOWN', 'completed');
      bump(statsByFamily, family, 'completed');
    }

    let pauseMs = DELAY_MS;
    if (result.reason === 'http_429') {
      rateLimited += 1;
      pauseMs = Math.max(DELAY_MS, Number(result.retry_after_ms || 5000));
      familyCooldownUntil.set(family, Math.max(familyCooldownUntil.get(family) || 0, Date.now() + Math.min(pauseMs, 60000)));
    }
    await sleep(Math.min(pauseMs, 60000));
  }

  async function worker() {
    while (true) {
      if (Date.now() - startedAt >= MAX_RUNTIME_MS) {
        runtimeStopped = remainingCount(items) > 0;
        return;
      }
      const claimed = claimNext(items);
      if (!claimed) {
        if (!items.some(item => item && !sourceCircuits.get(sourceFamilyForAuthority(String(item.input.local_authority_code || '').toUpperCase()))?.open)) return;
        await sleep(100);
        continue;
      }
      try {
        await processClaim(claimed);
      } finally {
        releaseClaim(claimed.authority, claimed.family);
      }
    }
  }

  await Promise.all(Array.from({ length:CONCURRENCY }, () => worker()));

  const queue = (await client.query(`
    select
      count(*) filter (where status='pending')::int as pending,
      count(*) filter (where status='pending' and available_at<=now())::int as ready,
      count(*) filter (where status='pending' and available_at>now())::int as deferred,
      count(*) filter (where status='running')::int as running,
      count(*) filter (where status='completed' and applied_at is null)::int as completed_waiting
    from work_items
    where job_type='planning_professional_backfill'
      and applied_at is null
  `)).rows[0] || {};

  console.log(JSON.stringify({
    authority:AUTHORITY || null,
    config:{
      limit:LIMIT,
      concurrency:CONCURRENCY,
      agileConcurrency:AGILE_CONCURRENCY,
      eplanConcurrency:EPLAN_CONCURRENCY,
      delayMs:DELAY_MS,
      agileTimeoutMs:AGILE_TIMEOUT_MS,
      eplanTimeoutMs:EPLAN_TIMEOUT_MS,
      maxRuntimeMs:MAX_RUNTIME_MS,
    },
    recoveredStale,
    promoted,
    selected:rows.length,
    attempted,
    completed,
    deferred,
    rateLimited,
      sourceCircuits: Object.fromEntries(sourceCircuits),
    runtimeStopped,
    unattemptedSelected:remainingCount(items),
    runtimeSeconds:Math.round((Date.now()-startedAt)/1000),
    statsByFamily,
    statsByReason,
    statsByAuthority,
    queue,
  }, null, 2));
} finally { await client.end().catch(() => {}); }