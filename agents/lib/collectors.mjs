import { redactString } from './redact.mjs';

const CLOUDFLARE_ACCOUNT_ID = '713f19b9c0db00cc05c625964eb239dc';
const CLOUDFLARE_ZONE_ID = '2b6b2713048e813907384e850f326c21';
const CLOUDFLARE_RATE_RULE_ID = '4d3e070738754a46b64de8ee22c90832';
const USER_AGENT = 'OpenList-Agent-Monitor/1.0 (+https://www.openlist.ie)';

function timeoutSignal(ms) {
  return AbortSignal.timeout(Math.max(1000, Number(ms) || 8000));
}

function safeError(error) {
  return redactString(error instanceof Error ? error.message : String(error)).slice(0, 240);
}

export function isCloudflareChallenge(response, bodyText) {
  const mitigated = String(response.headers?.get?.('cf-mitigated') || '').toLowerCase();
  if (mitigated === 'challenge') return true;
  if (response.status !== 403) return false;
  const body = String(bodyText || '').slice(0, 4000).toLowerCase();
  return body.includes('just a moment') || body.includes('__cf_chl') || body.includes('cf-challenge') || body.includes('checking if the site connection is secure');
}

export function isCloudflare1015(response, bodyText) {
  const body = String(bodyText || '').slice(0, 4000).toLowerCase();
  return (response.status === 429 || response.status === 503 || response.status === 403)
    && (body.includes('error code: 1015') || body.includes('error 1015') || body.includes('error code 1015'));
}

export async function collectHttpProbes({ policies, fetchImpl = globalThis.fetch, now = new Date() } = {}) {
  const probesConfig = policies?.monitoring?.httpProbes || [];
  const timeoutMs = Number(policies?.monitoring?.httpProbeTimeoutMs || 8000);
  const probes = [];
  for (const probe of probesConfig) {
    const start = Date.now();
    try {
      const response = await fetchImpl(probe.url, {
        method: 'GET',
        redirect: 'follow',
        headers: { accept: probe.expectJson ? 'application/json' : 'text/html,application/xhtml+xml', 'user-agent': USER_AGENT, 'cache-control': 'no-cache' },
        signal: timeoutSignal(timeoutMs),
      });
      const text = await response.text().catch(() => '');
      const latencyMs = Date.now() - start;
      const challenged = isCloudflareChallenge(response, text);
      const rateLimited1015 = isCloudflare1015(response, text);
      let marker = null;
      let markerValid = null;
      if (probe.expectJson && response.ok) {
        try {
          const parsed = JSON.parse(text);
          marker = typeof parsed?.commit === 'string' ? parsed.commit.slice(0, 64) : null;
          markerValid = typeof marker === 'string' && /^[0-9a-f]{40}$/i.test(marker);
        } catch {
          markerValid = false;
        }
      }
      const ok = response.ok && !challenged && !rateLimited1015 && (probe.expectJson ? markerValid === true : true);
      probes.push({
        id: probe.id,
        label: probe.label,
        url: probe.url,
        required: probe.required !== false,
        status: response.status,
        ok,
        latencyMs,
        edgeChallenge: challenged,
        rateLimited1015,
        unavailable: challenged,
        markerCommit: marker,
        markerValid,
        error: ok ? null : challenged ? 'edge_challenge' : rateLimited1015 ? 'cloudflare_1015' : (response.ok && probe.expectJson && markerValid === false) ? 'invalid_release_marker' : `http_${response.status}`,
      });
    } catch (error) {
      probes.push({
        id: probe.id,
        label: probe.label,
        url: probe.url,
        required: probe.required !== false,
        status: null,
        ok: false,
        latencyMs: Date.now() - start,
        edgeChallenge: false,
        rateLimited1015: false,
        unavailable: false,
        error: safeError(error),
      });
    }
  }
  return {
    available: true,
    checkedAt: now.toISOString(),
    probes,
    okCount: probes.filter((probe) => probe.ok).length,
    failedCount: probes.filter((probe) => !probe.ok && !probe.unavailable).length,
    challengedCount: probes.filter((probe) => probe.edgeChallenge).length,
  };
}

function supabaseHeaders(serviceRoleKey, extra = {}) {
  return {
    apikey: serviceRoleKey,
    authorization: `Bearer ${serviceRoleKey}`,
    accept: 'application/json',
    ...extra,
  };
}

async function supabaseJson({ url, key, path, method = 'GET', body, timeoutMs = 8000, fetchImpl = globalThis.fetch }) {
  const response = await fetchImpl(`${url.replace(/\/+$/, '')}/rest/v1/${path}`, {
    method,
    headers: supabaseHeaders(key, {
      'user-agent': USER_AGENT,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    }),
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    signal: timeoutSignal(timeoutMs),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Supabase REST HTTP ${response.status}: ${text.slice(0, 200)}`);
  }
  if (!text) return null;
  return JSON.parse(text);
}

function supabaseCredentials(env) {
  const url = String(env.NEXT_PUBLIC_SUPABASE_URL || '').trim();
  const key = String(env.SUPABASE_SERVICE_ROLE_KEY || '').trim();
  return { url, key, configured: Boolean(url && key) };
}

export async function collectSupabaseLight({ env = process.env, fetchImpl = globalThis.fetch, now = new Date(), timeoutMs = 7000 } = {}) {
  const { url, key, configured } = supabaseCredentials(env);
  if (!configured) return { available: false, reason: 'supabase_credentials_missing', checkedAt: now.toISOString(), checks: {} };
  const started = Date.now();
  const [io, pressure, ppr] = await Promise.allSettled([
    supabaseJson({ url, key, path: 'openlist_db_io_samples?select=sampled_at,active_connections,waiting_connections,blks_read,blks_hit,temp_bytes,client_relation_reads,client_relation_writes&order=sampled_at.desc&limit=1', timeoutMs, fetchImpl }),
    supabaseJson({ url, key, path: 'openlist_db_pressure_snapshots?select=captured_at,total_connections,active_connections,waiting_connections,max_active_ms&order=captured_at.desc&limit=1', timeoutMs, fetchImpl }),
    supabaseJson({ url, key, path: 'ppr_source_status?select=source_checked_at,latest_sale_date,updated_at&id=eq.1&limit=1', timeoutMs, fetchImpl }),
  ]);
  const result = (settled) => settled.status === 'fulfilled'
    ? { available: true, row: Array.isArray(settled.value) ? settled.value[0] || null : settled.value, error: null }
    : { available: false, row: null, error: safeError(settled.reason) };
  const checks = { io: result(io), pressure: result(pressure), pprStatus: result(ppr) };
  const allFailed = Object.values(checks).every((check) => !check.available);
  return {
    available: !allFailed,
    reason: allFailed ? 'supabase_rest_unavailable' : null,
    latencyMs: Date.now() - started,
    checkedAt: now.toISOString(),
    checks,
  };
}

export async function collectSupabaseDaily({ env = process.env, fetchImpl = globalThis.fetch, now = new Date(), timeoutMs = 25000 } = {}) {
  const { url, key, configured } = supabaseCredentials(env);
  if (!configured) return { available: false, reason: 'supabase_credentials_missing', checkedAt: now.toISOString(), checks: {} };
  const since = new Date(now.getTime() - 24 * 3600_000).toISOString();
  const tasks = {
    integrity: () => supabaseJson({ url, key, path: 'rpc/openlist_planning_integrity_summary', method: 'POST', body: {}, timeoutMs, fetchImpl }),
    contentQueue: () => supabaseJson({ url, key, path: 'rpc/openlist_planning_content_queue_status', method: 'POST', body: {}, timeoutMs: 8000, fetchImpl }),
    construction: () => supabaseJson({ url, key, path: 'rpc/openlist_bcms_construction_health', method: 'POST', body: {}, timeoutMs: 18000, fetchImpl }),
    // Maintained national summary row instead of a recurring full ppr_sales
    // count/max scan. Independent raw-table reconciliation remains in the
    // weekly PPR publication workflow and explicit source-reconciliation audit.
    pprFacts: () => supabaseJson({ url, key, path: 'ppr_national_snapshots?select=sales_count,latest_sale_date,updated_at&range_key=eq.all&limit=1', timeoutMs: 8000, fetchImpl }),
    boundaryCoverage: () => supabaseJson({ url, key, path: 'rpc/openlist_planning_site_boundary_coverage', method: 'POST', body: {}, timeoutMs: 8000, fetchImpl }),
    pressure24h: () => supabaseJson({ url, key, path: `openlist_db_pressure_snapshots?select=captured_at,total_connections,active_connections,waiting_connections,max_active_ms&captured_at=gte.${encodeURIComponent(since)}&order=captured_at.desc&limit=100`, timeoutMs, fetchImpl }),
    io24hLatest: () => supabaseJson({ url, key, path: 'openlist_db_io_samples?select=sampled_at,active_connections,waiting_connections,blks_read,blks_hit,temp_bytes,client_relation_reads,client_relation_writes&order=sampled_at.desc&limit=1', timeoutMs, fetchImpl }),
    io24hOldest: () => supabaseJson({ url, key, path: `openlist_db_io_samples?select=sampled_at,blks_read,blks_hit,temp_bytes&sampled_at=gte.${encodeURIComponent(since)}&order=sampled_at.asc&limit=1`, timeoutMs, fetchImpl }),
  };
  const entries = await Promise.all(Object.entries(tasks).map(async ([name, fn]) => {
    try {
      return [name, { available: true, data: await fn(), error: null }];
    } catch (error) {
      return [name, { available: false, data: null, error: safeError(error) }];
    }
  }));
  return { available: entries.some(([, value]) => value.available), checkedAt: now.toISOString(), checks: Object.fromEntries(entries) };
}

export async function collectWorkerHealth({ client, policies, now = new Date() } = {}) {
  if (!client) return { available: false, reason: 'worker_database_credentials_missing', checkedAt: now.toISOString() };
  const queueTypes = ['active_planning_exact', 'active_planning_recent_range', 'active_planning_agile_detail', 'eplan_active_lifecycle', 'planning_description', 'planning_professional_backfill'];
  try {
    await client.query("set statement_timeout = '6000ms'");
    const db = await client.query('select pg_database_size(current_database())::bigint as bytes, current_database() as database, now() as now');
    const queues = await client.query(
      `select job_type,
              count(*) filter (where status='pending' and applied_at is null)::int as pending,
              count(*) filter (where status='pending' and applied_at is null and coalesce(last_error,'') like 'source_blocked:%')::int as source_blocked,
              count(*) filter (where status='pending' and applied_at is null and coalesce(last_error,'') not like 'source_blocked:%')::int as actionable_pending,
              count(*) filter (where status='running' and applied_at is null)::int as running,
              count(*) filter (where status='completed' and applied_at is null)::int as completed_unapplied,
              min(available_at) filter (where status='pending' and applied_at is null and coalesce(last_error,'') not like 'source_blocked:%') as oldest_pending_at,
              min(updated_at) filter (where status='running' and applied_at is null) as oldest_running_at,
              min(completed_at) filter (where status='completed' and applied_at is null) as oldest_completed_at,
              count(*) filter (where last_error is not null and applied_at is null)::int as with_error
       from work_items where job_type = any($1::text[]) group by job_type`,
      [queueTypes],
    );
    const checkpoints = await client.query(
      `select job_key, last_status, last_error, last_completed_at, updated_at
       from worker_jobs
       where job_key like 'geo:precompute:incremental%' or job_key like '%hyperlocal%' or job_key like '%planning%'
       order by updated_at desc limit 20`,
    );
    let sourceHealth = [];
    try {
      const rows = await client.query(
        `select source_key, state, updated_at from source_state
         where source_key like 'health:%'
           and (coalesce((state->>'consecutive_failures')::int,0) > 0 or coalesce((state->>'http_429')::int,0) > 0)
         order by greatest(coalesce((state->>'consecutive_failures')::int,0), coalesce((state->>'http_429')::int,0)) desc, source_key
         limit 20`,
      );
      sourceHealth = rows.rows.map((row) => ({
        sourceKey: row.source_key,
        consecutiveFailures: Number(row.state?.consecutive_failures || 0),
        http429: Number(row.state?.http_429 || 0),
        lastReason: row.state?.last_reason || null,
        lastFailureAt: row.state?.last_failure_at || null,
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      }));
    } catch (error) {
      sourceHealth = [{ unavailable: true, error: safeError(error) }];
    }
    const bytes = Number(db.rows[0]?.bytes || 0);
    return {
      available: true,
      checkedAt: now.toISOString(),
      database: db.rows[0]?.database || null,
      databaseBytes: bytes,
      databaseMb: Math.round((bytes / (1024 * 1024)) * 10) / 10,
      storage: (() => {
        const policy = policies?.monitoring?.workerStorage || { warningMb: 900, alarmMb: 1024 };
        const mb = bytes / (1024 * 1024);
        return { warningMb: policy.warningMb, alarmMb: policy.alarmMb, status: mb >= policy.alarmMb ? 'alarm' : mb >= policy.warningMb ? 'warning' : 'ok' };
      })(),
      queues: Object.fromEntries(queues.rows.map((row) => [row.job_type, {
        pending: Number(row.pending || 0),
        sourceBlocked: Number(row.source_blocked || 0),
        actionablePending: Number(row.actionable_pending || 0),
        running: Number(row.running || 0),
        completedUnapplied: Number(row.completed_unapplied || 0),
        withError: Number(row.with_error || 0),
        oldestPendingAt: row.oldest_pending_at ? new Date(row.oldest_pending_at).toISOString() : null,
        oldestRunningAt: row.oldest_running_at ? new Date(row.oldest_running_at).toISOString() : null,
        oldestCompletedAt: row.oldest_completed_at ? new Date(row.oldest_completed_at).toISOString() : null,
      }])),
      checkpoints: checkpoints.rows.map((row) => ({
        jobKey: row.job_key,
        lastStatus: row.last_status,
        lastError: row.last_error ? redactString(row.last_error).slice(0, 160) : null,
        lastCompletedAt: row.last_completed_at ? new Date(row.last_completed_at).toISOString() : null,
        updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : null,
      })),
      sourceHealth,
    };
  } catch (error) {
    return { available: false, reason: 'worker_query_failed', error: safeError(error), checkedAt: now.toISOString() };
  }
}

export async function collectGitHubWorkflowFailures({ token, repo, lookbackMinutes = 60, now = new Date(), fetchImpl = globalThis.fetch } = {}) {
  if (!token) return { available: false, reason: 'github_token_missing', checkedAt: now.toISOString(), runs: [] };
  const since = new Date(now.getTime() - Math.max(5, Number(lookbackMinutes) || 60) * 60_000).toISOString();
  try {
    const response = await fetchImpl(`https://api.github.com/repos/${repo}/actions/runs?status=failure&per_page=60`, {
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28', 'user-agent': USER_AGENT },
      signal: timeoutSignal(12000),
    });
    if (!response.ok) throw new Error(`GitHub API HTTP ${response.status}`);
    const body = await response.json();
    const runs = (body.workflow_runs || [])
      .filter((run) => run.conclusion === 'failure' && Date.parse(run.created_at || 0) >= Date.parse(since))
      .map((run) => ({
        id: run.id,
        name: run.name,
        workflowPath: run.path,
        event: run.event,
        headBranch: run.head_branch,
        createdAt: run.created_at,
        updatedAt: run.updated_at,
        htmlUrl: run.html_url,
      }));
    return { available: true, checkedAt: now.toISOString(), runs };
  } catch (error) {
    return { available: false, reason: 'github_api_unavailable', error: safeError(error), checkedAt: now.toISOString(), runs: [] };
  }
}

export async function collectGitHubAgentUsage({ token, repo, now = new Date(), fetchImpl = globalThis.fetch } = {}) {
  if (!token) return { available: false, reason: 'github_token_missing', checkedAt: now.toISOString() };
  const cutoffMs = now.getTime() - 24 * 3600_000;
  const cutoff = new Date(cutoffMs);
  const since = cutoff.toISOString().slice(0, 10);
  const today = now.toISOString().slice(0, 10);
  const createdRange = `${since}..${today}`;
  try {
    const headers = { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`, 'x-github-api-version': '2022-11-28', 'user-agent': USER_AGENT };
    const runs = [];
    for (let page = 1; page <= 5; page += 1) {
      const response = await fetchImpl(`https://api.github.com/repos/${repo}/actions/runs?created=${createdRange}&per_page=100&page=${page}`, {
        headers,
        signal: timeoutSignal(15000),
      });
      if (!response.ok) throw new Error(`GitHub API HTTP ${response.status}`);
      const body = await response.json();
      const pageRuns = (body.workflow_runs || []).filter((run) => Date.parse(run.created_at || 0) >= cutoffMs);
      runs.push(...pageRuns);
      if (!Array.isArray(body.workflow_runs) || body.workflow_runs.length < 100 || pageRuns.length === 0) break;
    }
    const totalRuns = runs.length;
    const durationMinutes = (run) => {
      const duration = (Date.parse(run.updated_at || 0) - Date.parse(run.created_at || 0)) / 60000;
      return Number.isFinite(duration) && duration > 0 ? duration : 0;
    };
    const totalMinutes = (items) => Math.round(items.reduce((sum, run) => sum + durationMinutes(run), 0) * 10) / 10;
    const byWorkflow = {};
    for (const run of runs) {
      const key = run.path || run.name || 'unknown';
      byWorkflow[key] = byWorkflow[key] || { runs: 0, minutes: 0 };
      byWorkflow[key].runs += 1;
      byWorkflow[key].minutes += durationMinutes(run);
    }
    for (const entry of Object.values(byWorkflow)) entry.minutes = Math.round(entry.minutes * 10) / 10;
    // Query agent workflows specifically so agent consumption is never under-counted
    // when a busy day fills the general first-100-run page.
    const workflowsResponse = await fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows?per_page=100`, { headers, signal: timeoutSignal(15000) });
    let agentRuns = [];
    if (workflowsResponse.ok) {
      const workflows = (await workflowsResponse.json()).workflows || [];
      const agentWorkflows = workflows.filter((workflow) => /\/agent-/i.test(workflow.path || '') || /^OpenList agent/i.test(workflow.name || '')).slice(0, 20);
      for (const workflow of agentWorkflows) {
        const runResponse = await fetchImpl(`https://api.github.com/repos/${repo}/actions/workflows/${workflow.id}/runs?created=${createdRange}&per_page=100`, { headers, signal: timeoutSignal(15000) });
        if (!runResponse.ok) continue;
        const runBody = await runResponse.json();
        agentRuns.push(...(runBody.workflow_runs || []).filter((run) => Date.parse(run.created_at || 0) >= cutoffMs));
      }
    }
    return {
      available: true,
      checkedAt: now.toISOString(),
      repo,
      windowStart: cutoff.toISOString(),
      windowEnd: now.toISOString(),
      totalRuns,
      totalRunDurationMinutes: totalMinutes(runs),
      durationSampledRuns: runs.length,
      agentRuns: agentRuns.length,
      agentRunDurationMinutes: totalMinutes(agentRuns),
      agentWorkflowCount: agentRuns.length ? new Set(agentRuns.map((run) => run.path)).size : 0,
      byWorkflow,
      note: 'Last 24h UTC runs (up to 500 fetched); run duration is elapsed workflow time, not billable runner minutes. Agent workflow runs are queried specifically. Standard GitHub-hosted runners on the public repository are free within public allowances.',
    };
  } catch (error) {
    return { available: false, reason: 'github_api_unavailable', error: safeError(error), checkedAt: now.toISOString() };
  }
}

export async function collectCloudflareOptional({ env = process.env, now = new Date(), fetchImpl = globalThis.fetch } = {}) {
  const token = String(env.CLOUDFLARE_OPS_READ_TOKEN || env.CLOUDFLARE_RATE_LIMIT_READ_TOKEN || env.CLOUDFLARE_INCIDENT_TOKEN || '').trim();
  if (!token) {
    return {
      available: false,
      reason: 'credential_missing',
      detail: 'No read-only Cloudflare token is configured in public-data-worker. Deploy frequency, R2 operations, Workers CPU/errors and rate limiting are reported unavailable, not zero. Existing OpenList Cloudflare monitoring remains authoritative until a scoped token is added.',
      checkedAt: now.toISOString(),
    };
  }
  const end = new Date(Math.floor(now.getTime() / 3600_000) * 3600_000);
  const start = new Date(end.getTime() - 24 * 3600_000);
  const query = `query($account:String!,$zone:String!,$from:Time!,$to:Time!,$ruleId:string!){
    viewer {
      accounts(filter:{accountTag:$account}) {
        workersInvocationsAdaptive(limit:100, filter:{datetime_geq:$from, datetime_leq:$to}) {
          dimensions { scriptName }
          sum { requests errors }
          quantiles { cpuTimeP50 cpuTimeP99 }
        }
        r2OperationsAdaptiveGroups(limit:200, filter:{datetime_geq:$from, datetime_leq:$to}) {
          dimensions { actionType responseStatusCode }
          sum { requests }
        }
        r2StorageAdaptiveGroups(limit:20, filter:{datetime_geq:$from, datetime_leq:$to}) {
          max { payloadSize metadataSize objectCount }
        }
      }
      zones(filter:{zoneTag:$zone}) {
        httpRequestsAdaptiveGroups(limit:100, filter:{datetime_geq:$from, datetime_leq:$to}) {
          dimensions { edgeResponseStatus }
          sum { requests }
        }
        firewallEventsAdaptive(limit:1000, filter:{datetime_geq:$from, datetime_leq:$to, source:"ratelimit", ruleId:$ruleId}) {
          action rayName ruleId edgeResponseStatus datetime sampleInterval
        }
      }
    }
  }`;
  try {
    const response = await fetchImpl('https://api.cloudflare.com/client/v4/graphql', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': USER_AGENT },
      body: JSON.stringify({ query, variables: { account: CLOUDFLARE_ACCOUNT_ID, zone: CLOUDFLARE_ZONE_ID, from: start.toISOString(), to: end.toISOString(), ruleId: CLOUDFLARE_RATE_RULE_ID } }),
      signal: timeoutSignal(30000),
    });
    if (!response.ok) throw new Error(`Cloudflare GraphQL HTTP ${response.status}`);
    const body = await response.json();
    if (body?.errors?.length) throw new Error(body.errors.map((error) => error.message).join('; ').slice(0, 300));
    const account = body?.data?.viewer?.accounts?.[0] || {};
    const zone = body?.data?.viewer?.zones?.[0] || {};
    const workers = (account.workersInvocationsAdaptive || []).map((row) => ({
      scriptName: row.dimensions?.scriptName || 'unknown',
      requests: Number(row.sum?.requests || 0),
      errors: Number(row.sum?.errors || 0),
      cpuTimeP50: row.quantiles?.cpuTimeP50 ?? null,
      cpuTimeP99: row.quantiles?.cpuTimeP99 ?? null,
    }));
    const r2Ops = (account.r2OperationsAdaptiveGroups || []).reduce((sum, row) => sum + Number(row.sum?.requests || 0), 0);
    const storage = account.r2StorageAdaptiveGroups?.[0]?.max || {};
    const httpStatuses = {};
    for (const row of zone.httpRequestsAdaptiveGroups || []) {
      httpStatuses[String(row.dimensions?.edgeResponseStatus)] = (httpStatuses[String(row.dimensions?.edgeResponseStatus)] || 0) + Number(row.sum?.requests || 0);
    }
    const firewall = zone.firewallEventsAdaptive || [];
    const weightedBlocks = firewall.reduce((sum, row) => sum + (Number(row.sampleInterval) || 1), 0);
    return {
      available: true,
      checkedAt: now.toISOString(),
      window: { from: start.toISOString(), to: end.toISOString() },
      workers: { byScript: workers, requests: workers.reduce((sum, row) => sum + row.requests, 0), errors: workers.reduce((sum, row) => sum + row.errors, 0) },
      r2: { operations: r2Ops, objectCount: Number(storage.objectCount || 0), payloadBytes: Number(storage.payloadSize || 0), metadataBytes: Number(storage.metadataSize || 0) },
      http: { byStatus: httpStatuses, totalRequests: Object.values(httpStatuses).reduce((sum, value) => sum + value, 0) },
      rateLimit: {
        boundedSampleRows: firewall.length,
        sampled: firewall.length >= 1000,
        weightedBlockedRequests: weightedBlocks,
        error1015SampleRows: firewall.filter((row) => Number(row.edgeResponseStatus) === 429).length,
        note: 'Bounded sample of firewallEventsAdaptive rows; existing OpenList rate-limit report remains authoritative for full-window counts.',
      },
    };
  } catch (error) {
    return { available: false, reason: 'cloudflare_query_failed', error: safeError(error), checkedAt: now.toISOString() };
  }
}

export async function collectPublicSitemapSignals({ fetchImpl = globalThis.fetch, now = new Date() } = {}) {
  const urls = [
    'https://www.openlist.ie/sitemap.xml',
    'https://www.openlist.ie/sitemaps/sold-prices-comparisons.xml',
  ];
  const results = [];
  for (const url of urls) {
    try {
      const response = await fetchImpl(url, { headers: { 'user-agent': USER_AGENT }, signal: timeoutSignal(10000), redirect: 'follow' });
      const text = await response.text().catch(() => '');
      const locCount = (text.match(/<loc>/g) || []).length;
      results.push({ url, status: response.status, ok: response.ok, locCount, edgeChallenge: isCloudflareChallenge(response, text) });
    } catch (error) {
      results.push({ url, status: null, ok: false, error: safeError(error) });
    }
  }
  return { available: results.some((item) => item.ok), checkedAt: now.toISOString(), sitemaps: results };
}
