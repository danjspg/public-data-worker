import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const JOB_KEY = 'historical-appeal-reference-catchup';
const SOURCE_KEY_PREFIX = 'appeal:';
const ARC_LAYER = 'https://services-eu1.arcgis.com/o56BSnENmD5mYs3j/ArcGIS/rest/services/Cases_2016_Onwards/FeatureServer/3';
const BATCH_SIZE = Math.max(1, Math.min(Number(process.env.CATCHUP_BATCH_SIZE || 300), 500));
const LOOKUP_DELAY_MS = Math.max(500, Number(process.env.CATCHUP_DELAY_MS || 750));
const MAX_LOOKUP_ATTEMPTS = Math.max(1, Math.min(Number(process.env.CATCHUP_MAX_LOOKUP_ATTEMPTS || 3) || 3, 10));
const RETRY_LIMIT_PER_RUN = Math.max(1, Math.min(Number(process.env.CATCHUP_RETRY_LIMIT || 50) || 50, 500));
const RETRY_QUEUE_LIMIT = Math.max(1, Number(process.env.CATCHUP_RETRY_QUEUE_LIMIT || 1000) || 1000);
const USER_AGENT = 'Public records data worker';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fingerprint = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function cleanText(value) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text || null;
}

function decodeHtml(value) {
  return String(value || '')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, '<').replace(/&gt;/gi, '>');
}

function pageText(html) {
  return decodeHtml(String(html || ''))
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|tr|dt|dd|h[1-6]|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s+/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

function labelledValue(text, labels) {
  const escaped = labels.map((label) => label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  const match = text.match(new RegExp(`(?:${escaped})\\s*:?\\s*(?:\\n\\s*)?([^\\n]{1,180})`, 'i'));
  return cleanText(match?.[1]);
}

function parseCasePage(html) {
  const text = pageText(html);
  return {
    planningAuthorityCaseReference: labelledValue(text, [
      'Planning Authority Case Reference',
      'Planning Authority Reference',
      'PA Case Reference',
    ]),
  };
}

function canonicalCaseUrl(caseNumber, suppliedUrl) {
  const supplied = cleanText(suppliedUrl);
  if (supplied?.startsWith('https://www.pleanala.ie/')) return supplied;
  const numeric = String(caseNumber || '').match(/\d{5,}/)?.[0];
  return numeric ? `https://www.pleanala.ie/en-ie/case/${numeric}` : supplied;
}

async function fetchJson(url, retries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30_000);
    try {
      const response = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: controller.signal });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      lastError = error;
      if (attempt < retries) await sleep(attempt * 1500);
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastError;
}

async function fetchHtml(url, retries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 25_000);
    try {
      const response = await fetch(url, { headers: { 'User-Agent': USER_AGENT }, signal: controller.signal });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.text();
    } catch (error) {
      lastError = error;
      if (attempt < retries) await sleep(attempt * 1500);
    } finally {
      clearTimeout(timeout);
    }
  }
  throw lastError;
}

async function fetchSourceBatch(offset) {
  const params = new URLSearchParams({
    where: "CATEGORY LIKE 'Appeals%' AND DECIDED_ON IS NOT NULL",
    outFields: 'ABPCASEID,LINKABPWEB,DECIDED_ON,UPDATED_ON,CATEGORY',
    returnGeometry: 'false',
    orderByFields: 'DECIDED_ON DESC,OBJECTID DESC',
    resultOffset: String(offset),
    resultRecordCount: String(BATCH_SIZE),
    f: 'json',
  });
  const payload = await fetchJson(`${ARC_LAYER}/query?${params}`);
  if (payload.error) throw new Error(`ArcGIS query failed: ${payload.error.message || JSON.stringify(payload.error)}`);
  return payload.features || [];
}

export async function upsertJob(client, values) {
  await client.query(`
    insert into worker_jobs (job_key, cursor, last_started_at, last_completed_at, last_status, last_error, updated_at)
    values ($1, $2::jsonb, $3, $4, $5, $6, now())
    on conflict (job_key) do update set
      cursor = excluded.cursor,
      last_started_at = coalesce(excluded.last_started_at, worker_jobs.last_started_at),
      last_completed_at = coalesce(excluded.last_completed_at, worker_jobs.last_completed_at),
      last_status = excluded.last_status,
      last_error = excluded.last_error,
      updated_at = now()
  `, [JOB_KEY, JSON.stringify(values.cursor || {}), values.lastStartedAt || null, values.lastCompletedAt || null, values.status || null, values.error || null]);
}

export async function stageResult(client, row, lookupStatus, planningReference = null, errorMessage = null) {
  const caseNumber = cleanText(row.ABPCASEID);
  if (!caseNumber) return false;
  const sourceKey = `${SOURCE_KEY_PREFIX}${caseNumber}`;

  await client.query('begin');
  try {
    // Serialize per case so overlapping runs cannot both emit the same alert.
    await client.query('select pg_advisory_xact_lock(hashtext($1))', [sourceKey]);
    const existing = await client.query('select fingerprint, state from source_state where source_key = $1', [sourceKey]);
    const before = existing.rows[0]?.state || null;
    const previousReference = cleanText(before?.planning_authority_case_reference);
    const incomingReference = cleanText(planningReference);
    const resolvedReference = incomingReference || previousReference || null;
    const state = {
      acp_case_number: caseNumber,
      source_url: canonicalCaseUrl(caseNumber, row.LINKABPWEB),
      decision_date: row.DECIDED_ON ? new Date(row.DECIDED_ON).toISOString().slice(0, 10) : null,
      source_updated_at: row.UPDATED_ON ? new Date(row.UPDATED_ON).toISOString() : null,
      category: cleanText(row.CATEGORY),
      lookup_status: lookupStatus,
      planning_authority_case_reference: resolvedReference,
      lookup_error: errorMessage ? String(errorMessage).slice(0, 500) : null,
    };
    const currentFingerprint = fingerprint(state);

    await client.query(`
      insert into source_state (source_key, fingerprint, state, first_seen_at, last_seen_at, updated_at)
      values ($1, $2, $3::jsonb, now(), now(), now())
      on conflict (source_key) do update set
        fingerprint = excluded.fingerprint,
        state = excluded.state,
        last_seen_at = now(),
        updated_at = now()
    `, [sourceKey, currentFingerprint, JSON.stringify(state)]);

    // Emit only newly discovered or changed planning-authority references. A
    // transient lookup failure must not clear a verified reference and cause a
    // duplicate event when the same reference is recovered on a later run.
    const referenceChanged = Boolean(incomingReference) && incomingReference !== previousReference;
    if (referenceChanged) {
      await client.query(`
        insert into change_events (source_key, event_type, before_state, after_state)
        values ($1, 'historical_appeal_reference', $2::jsonb, $3::jsonb)
      `, [sourceKey, JSON.stringify(before), JSON.stringify(state)]);
    }
    await client.query('commit');
    return referenceChanged;
  } catch (error) {
    await client.query('rollback').catch(() => {});
    throw error;
  }
}

function retryRow(row) {
  return {
    ABPCASEID: cleanText(row?.ABPCASEID),
    LINKABPWEB: cleanText(row?.LINKABPWEB),
    DECIDED_ON: row?.DECIDED_ON ?? null,
    UPDATED_ON: row?.UPDATED_ON ?? null,
    CATEGORY: cleanText(row?.CATEGORY),
  };
}

function compactRetryQueue(entries, maxAttempts) {
  const byCase = new Map();
  if (!Array.isArray(entries)) return [];
  for (const entry of entries) {
    const row = retryRow(entry?.row || {});
    const attempts = Math.max(1, Math.floor(Number(entry?.attempts) || 1));
    if (!row.ABPCASEID || !row.LINKABPWEB || attempts >= maxAttempts) continue;
    const prior = byCase.get(row.ABPCASEID);
    if (!prior || attempts > prior.attempts) byCase.set(row.ABPCASEID, { row, attempts });
  }
  return [...byCase.values()];
}

async function lookupCase(row, url, fetchHtmlImpl) {
  try {
    const html = await fetchHtmlImpl(url);
    if (!html) return { status: 'not_found', reference: null };
    const parsed = parseCasePage(html);
    return parsed.planningAuthorityCaseReference
      ? { status: 'found', reference: parsed.planningAuthorityCaseReference }
      : { status: 'not_found', reference: null };
  } catch (error) {
    return { status: 'failed', error: error instanceof Error ? error.message : String(error) };
  }
}

export async function runHistoricalAppeals({
  client,
  fetchSourceBatchImpl = fetchSourceBatch,
  fetchHtmlImpl = fetchHtml,
  sleepImpl = sleep,
  now = () => new Date(),
  batchSize = BATCH_SIZE,
  lookupDelayMs = LOOKUP_DELAY_MS,
  maxLookupAttempts = MAX_LOOKUP_ATTEMPTS,
  retryLimitPerRun = RETRY_LIMIT_PER_RUN,
  retryQueueLimit = RETRY_QUEUE_LIMIT,
  reset = process.env.RESET_WORKER_CURSOR === 'true',
  logger = console,
} = {}) {
  if (!client) throw new Error('runHistoricalAppeals requires a database client');
  const clock = () => {
    const value = now();
    return value instanceof Date ? value : new Date(value);
  };
  const startedAt = clock().toISOString();
  let savedCursor = {};

  try {
    const jobResult = await client.query('select cursor, last_status from worker_jobs where job_key = $1', [JOB_KEY]);
    const current = jobResult.rows[0];
    const existingCursor = current?.cursor && typeof current.cursor === 'object' && !Array.isArray(current.cursor)
      ? current.cursor
      : {};
    if (!reset && current?.last_status === 'complete') {
      return { status: 'complete', message: 'Historical catch-up already completed. Set RESET_WORKER_CURSOR=true to rescan.' };
    }

    const offset = reset ? 0 : Math.max(0, Math.floor(Number(existingCursor.offset) || 0));
    const initialRetries = reset ? [] : compactRetryQueue(existingCursor.retry, maxLookupAttempts);
    savedCursor = { ...existingCursor, offset, retry: initialRetries };
    await upsertJob(client, { cursor: savedCursor, lastStartedAt: startedAt, status: 'running', error: null });

    let found = 0;
    let notFound = 0;
    let failed = 0;
    let events = 0;
    let retried = 0;
    let retrySucceeded = 0;
    let retryFailed = 0;
    let retryExhausted = 0;

    const queue = initialRetries.slice();
    const deferredRetries = [];
    while (queue.length && retried < retryLimitPerRun) {
      const entry = queue.shift();
      const caseNumber = cleanText(entry.row.ABPCASEID);
      const url = canonicalCaseUrl(caseNumber, entry.row.LINKABPWEB);
      retried += 1;
      if (!caseNumber || !url) continue;
      const lookup = await lookupCase(entry.row, url, fetchHtmlImpl);
      if (lookup.status === 'failed') {
        retryFailed += 1;
        await stageResult(client, entry.row, 'failed', null, lookup.error);
        const attempts = entry.attempts + 1;
        if (attempts < maxLookupAttempts) {
          deferredRetries.push({ row: entry.row, attempts });
        } else {
          retryExhausted += 1;
          logger.warn(`Case ${caseNumber} failed after ${attempts} lookup attempts: ${lookup.error}`);
        }
      } else if (lookup.status === 'found') {
        retrySucceeded += 1;
        const emitted = await stageResult(client, entry.row, 'found', lookup.reference);
        if (emitted) events += 1;
        found += 1;
      } else {
        retrySucceeded += 1;
        await stageResult(client, entry.row, 'not_found');
        notFound += 1;
      }
      if (queue.length && retried < retryLimitPerRun) await sleepImpl(lookupDelayMs);
    }
    let pendingRetries = compactRetryQueue([...queue, ...deferredRetries], maxLookupAttempts);

    let features = [];
    let scanPausedForRetries = false;
    if (pendingRetries.length >= retryQueueLimit) {
      scanPausedForRetries = true;
    } else {
      features = await fetchSourceBatchImpl(offset);
      for (const [index, feature] of features.entries()) {
        const row = feature.attributes || {};
        const caseNumber = cleanText(row.ABPCASEID);
        const url = canonicalCaseUrl(caseNumber, row.LINKABPWEB);
        if (!caseNumber || !url) continue;

        const lookup = await lookupCase(row, url, fetchHtmlImpl);
        if (lookup.status === 'failed') {
          failed += 1;
          // A database staging error must abort the run without advancing the
          // cursor; only a source lookup failure is recorded as a failed lookup.
          await stageResult(client, row, 'failed', null, lookup.error);
          if (maxLookupAttempts > 1) pendingRetries.push({ row: retryRow(row), attempts: 1 });
          logger.warn(`Case ${caseNumber} failed: ${lookup.error}`);
        } else if (lookup.status === 'found') {
          const emitted = await stageResult(client, row, 'found', lookup.reference);
          if (emitted) events += 1;
          found += 1;
        } else {
          await stageResult(client, row, 'not_found');
          notFound += 1;
        }

        if (index < features.length - 1) await sleepImpl(lookupDelayMs);
      }
    }

    pendingRetries = compactRetryQueue(pendingRetries, maxLookupAttempts);
    const completeScan = features.length < batchSize;
    const nextOffset = completeScan ? offset + features.length : offset + batchSize;
    const complete = completeScan && pendingRetries.length === 0;
    const errors = [];
    if (failed) errors.push(`${failed} source lookups failed in latest batch`);
    if (pendingRetries.length) errors.push(`${pendingRetries.length} failed lookups queued for automatic retry`);
    if (retryExhausted) errors.push(`${retryExhausted} failed lookups exhausted ${maxLookupAttempts} attempts`);
    if (scanPausedForRetries) errors.push('historical scan paused while retry queue drains');
    await upsertJob(client, {
      cursor: { ...savedCursor, offset: nextOffset, retry: pendingRetries },
      lastStartedAt: startedAt,
      lastCompletedAt: clock().toISOString(),
      status: complete ? 'complete' : 'ready',
      error: errors.length ? errors.join('; ') : null,
    });

    return {
      status: complete ? 'complete' : 'ready',
      offset,
      attempted: features.length,
      found,
      notFound,
      failed,
      stagedEvents: events,
      nextOffset,
      complete,
      retried,
      retrySucceeded,
      retryFailed,
      retryExhausted,
      pendingRetries: pendingRetries.length,
      scanPausedForRetries,
    };
  } catch (error) {
    await upsertJob(client, {
      cursor: savedCursor,
      lastStartedAt: startedAt,
      status: 'failed',
      error: error instanceof Error ? error.message : String(error),
    }).catch(() => {});
    throw error;
  }
}

export async function main() {
  const connectionString = process.env.WORKER_DATABASE_URL;
  if (!connectionString) throw new Error('WORKER_DATABASE_URL is required');
  const { default: pg } = await import('pg');
  const { Client } = pg;
  const client = new Client({ connectionString, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    const report = await runHistoricalAppeals({ client });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await client.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
