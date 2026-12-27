function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function rowKey(jobType, workKey) {
  return `${jobType}\u0000${workKey}`;
}

export function createMemoryStore({ now = () => new Date(), rows = [] } = {}) {
  const data = new Map();
  for (const row of rows) {
    data.set(rowKey(row.jobType, row.workKey), {
      jobType: row.jobType,
      workKey: row.workKey,
      status: row.status || 'completed',
      input: clone(row.input || {}),
      result: clone(row.result || {}),
      lastError: row.lastError || null,
      leasedAt: row.leasedAt || null,
      completedAt: row.completedAt || null,
      createdAt: row.createdAt || now().toISOString(),
      updatedAt: row.updatedAt || now().toISOString(),
    });
  }

  return {
    kind: 'memory',
    now,
    async get(jobType, workKey) {
      const row = data.get(rowKey(jobType, workKey));
      return row ? clone(row) : null;
    },
    async put(jobType, workKey, { input, result, status = 'completed', lastError = null, leasedAt = null, completedAt = null } = {}) {
      const existing = data.get(rowKey(jobType, workKey));
      const stamp = now().toISOString();
      const row = {
        jobType,
        workKey,
        status,
        input: input === undefined ? clone(existing?.input || {}) : clone(input || {}),
        result: clone(result || {}),
        lastError,
        leasedAt,
        completedAt: completedAt === undefined ? existing?.completedAt || null : completedAt,
        createdAt: existing?.createdAt || stamp,
        updatedAt: stamp,
      };
      data.set(rowKey(jobType, workKey), row);
      return clone(row);
    },
    async insertIfAbsent(jobType, workKey, { input = {}, result = {}, status = 'completed', lastError = null, leasedAt = null, completedAt = null } = {}) {
      const key = rowKey(jobType, workKey);
      if (data.has(key)) return { inserted: false, row: clone(data.get(key)) };
      const stamp = now().toISOString();
      const row = {
        jobType,
        workKey,
        status,
        input: clone(input),
        result: clone(result),
        lastError,
        leasedAt,
        completedAt,
        createdAt: stamp,
        updatedAt: stamp,
      };
      data.set(key, row);
      return { inserted: true, row: clone(row) };
    },
    async list(jobType, { prefix = '', limit = 500 } = {}) {
      const rows = [...data.values()]
        .filter((row) => row.jobType === jobType && (!prefix || row.workKey.startsWith(prefix)))
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .slice(0, limit)
        .map(clone);
      return rows;
    },
    async delete(jobType, workKey) {
      return data.delete(rowKey(jobType, workKey));
    },
    async claimLock(name, owner, ttlSeconds = 240) {
      const key = rowKey('agent_lock', name);
      const nowMs = now().getTime();
      const existing = data.get(key);
      if (existing?.status === 'running' && existing.leasedAt) {
        const leaseMs = Date.parse(existing.leasedAt);
        if (Number.isFinite(leaseMs) && nowMs - leaseMs < ttlSeconds * 1000) return false;
      }
      const stamp = new Date(nowMs).toISOString();
      data.set(key, {
        jobType: 'agent_lock',
        workKey: name,
        status: 'running',
        input: existing?.input || {},
        result: { owner, acquiredAt: stamp, expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString() },
        lastError: null,
        leasedAt: stamp,
        completedAt: null,
        createdAt: existing?.createdAt || stamp,
        updatedAt: stamp,
      });
      return true;
    },
    async releaseLock(name, owner) {
      const key = rowKey('agent_lock', name);
      const existing = data.get(key);
      if (!existing || (owner && existing.result?.owner !== owner)) return false;
      existing.status = 'completed';
      existing.leasedAt = null;
      existing.completedAt = now().toISOString();
      existing.updatedAt = now().toISOString();
      existing.result = { ...existing.result, releasedAt: existing.completedAt };
      return true;
    },
    async reserveBudget({ dayKey, monthKey, tokens, costUsd = 0, dailyTokenLimit, monthlyTokenLimit, monthlyCostLimitUsd }) {
      const reserve = Math.max(1, Math.ceil(Number(tokens) || 0));
      const cost = Math.max(0, Number(costUsd) || 0);
      const getOrCreate = (key, init) => {
        let row = data.get(rowKey('agent_budget', key));
        if (!row) {
          row = {
            jobType: 'agent_budget',
            workKey: key,
            status: 'completed',
            input: {},
            result: { ...init },
            lastError: null,
            leasedAt: null,
            completedAt: null,
            createdAt: now().toISOString(),
            updatedAt: now().toISOString(),
          };
          data.set(rowKey('agent_budget', key), row);
        }
        return row;
      };
      const day = getOrCreate(`day:${dayKey}`, { limit_tokens: dailyTokenLimit, used_tokens: 0, reserved_tokens: 0, calls: 0, used_cost_usd: 0 });
      const month = getOrCreate(`month:${monthKey}`, { limit_tokens: monthlyTokenLimit, used_tokens: 0, reserved_tokens: 0, calls: 0, used_cost_usd: 0, limit_cost_usd: monthlyCostLimitUsd });
      const dayTotal = Number(day.result.used_tokens || 0) + Number(day.result.reserved_tokens || 0) + reserve;
      const monthTotal = Number(month.result.used_tokens || 0) + Number(month.result.reserved_tokens || 0) + reserve;
      const monthCost = Number(month.result.used_cost_usd || 0) + cost;
      if (dayTotal > dailyTokenLimit) return { ok: false, reason: 'daily_token_limit_exceeded', day: clone(day.result), month: clone(month.result) };
      if (monthTotal > monthlyTokenLimit) return { ok: false, reason: 'monthly_token_limit_exceeded', day: clone(day.result), month: clone(month.result) };
      if (monthCost > monthlyCostLimitUsd) return { ok: false, reason: 'monthly_cost_limit_exceeded', day: clone(day.result), month: clone(month.result) };
      day.result.reserved_tokens = Number(day.result.reserved_tokens || 0) + reserve;
      month.result.reserved_tokens = Number(month.result.reserved_tokens || 0) + reserve;
      day.updatedAt = now().toISOString();
      month.updatedAt = day.updatedAt;
      return { ok: true, dayKey, monthKey, reservedTokens: reserve, reservedCostUsd: cost, day: clone(day.result), month: clone(month.result) };
    },
    async settleBudget({ dayKey, monthKey, reservedTokens, actualTokens, actualCostUsd = 0 }) {
      const actual = Math.max(0, Math.ceil(Number(actualTokens) || 0));
      const reserved = Math.max(0, Math.ceil(Number(reservedTokens) || 0));
      const cost = Math.max(0, Number(actualCostUsd) || 0);
      for (const key of [`day:${dayKey}`, `month:${monthKey}`]) {
        const row = data.get(rowKey('agent_budget', key));
        if (!row) continue;
        row.result.reserved_tokens = Math.max(0, Number(row.result.reserved_tokens || 0) - reserved);
        row.result.used_tokens = Number(row.result.used_tokens || 0) + actual;
        row.result.calls = Number(row.result.calls || 0) + 1;
        row.result.used_cost_usd = Math.round((Number(row.result.used_cost_usd || 0) + cost) * 1_000_000) / 1_000_000;
        row.updatedAt = now().toISOString();
      }
    },
    async releaseBudget({ dayKey, monthKey, reservedTokens }) {
      const reserved = Math.max(0, Math.ceil(Number(reservedTokens) || 0));
      for (const key of [`day:${dayKey}`, `month:${monthKey}`]) {
        const row = data.get(rowKey('agent_budget', key));
        if (!row) continue;
        row.result.reserved_tokens = Math.max(0, Number(row.result.reserved_tokens || 0) - reserved);
        row.updatedAt = now().toISOString();
      }
    },
    async markStaleRuns(staleMinutes) {
      const cutoff = now().getTime() - staleMinutes * 60_000;
      const recovered = [];
      for (const row of data.values()) {
        if (row.jobType !== 'agent_run' || row.status !== 'running') continue;
        const leased = row.leasedAt ? Date.parse(row.leasedAt) : NaN;
        if (Number.isFinite(leased) && leased >= cutoff) continue;
        row.status = 'failed';
        row.lastError = 'stalled_run_recovered';
        row.leasedAt = null;
        row.completedAt = now().toISOString();
        row.updatedAt = row.completedAt;
        row.result = { ...row.result, status: 'aborted', abortedAt: row.completedAt, error: 'stalled_run_recovered' };
        recovered.push(clone(row));
      }
      return recovered;
    },
    async snapshot() {
      return [...data.values()].map(clone);
    },
  };
}

export function createPgStore(client) {
  return {
    kind: 'postgres',
    async get(jobType, workKey) {
      const { rows } = await client.query(
        `select job_type, work_key, status, input, result, last_error, leased_at, completed_at, created_at, updated_at
         from work_items where job_type = $1 and work_key = $2 limit 1`,
        [jobType, workKey],
      );
      return mapRow(rows[0]);
    },
    async put(jobType, workKey, { input, result, status = 'completed', lastError = null, leasedAt = null, completedAt = null } = {}) {
      const { rows } = await client.query(
        `insert into work_items(job_type, work_key, input, result, status, attempts, available_at, leased_at, completed_at, last_error, updated_at)
         values($1, $2, coalesce($3::jsonb, '{}'::jsonb), coalesce($4::jsonb, '{}'::jsonb), $5, 0, now(), $6, $7, $8, now())
         on conflict(job_type, work_key) do update set
           input = case when $3::jsonb is null then work_items.input else excluded.input end,
           result = excluded.result,
           status = excluded.status,
           leased_at = excluded.leased_at,
           completed_at = excluded.completed_at,
           last_error = excluded.last_error,
           updated_at = now()
         returning job_type, work_key, status, input, result, last_error, leased_at, completed_at, created_at, updated_at`,
        [jobType, workKey, input === undefined ? null : JSON.stringify(input), JSON.stringify(result || {}), status, leasedAt, completedAt, lastError],
      );
      return mapRow(rows[0]);
    },
    async insertIfAbsent(jobType, workKey, { input = {}, result = {}, status = 'completed', lastError = null, leasedAt = null, completedAt = null } = {}) {
      const { rows } = await client.query(
        `insert into work_items(job_type, work_key, input, result, status, attempts, available_at, leased_at, completed_at, last_error, created_at, updated_at)
         values($1, $2, $3::jsonb, $4::jsonb, $5, 0, now(), $6, $7, $8, now(), now())
         on conflict(job_type, work_key) do nothing
         returning job_type, work_key, status, input, result, last_error, leased_at, completed_at, created_at, updated_at`,
        [jobType, workKey, JSON.stringify(input || {}), JSON.stringify(result || {}), status, leasedAt, completedAt, lastError],
      );
      if (rows[0]) return { inserted: true, row: mapRow(rows[0]) };
      return { inserted: false, row: await this.get(jobType, workKey) };
    },
    async list(jobType, { prefix = '', limit = 500 } = {}) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 500, 2000));
      const { rows } = await client.query(
        `select job_type, work_key, status, input, result, last_error, leased_at, completed_at, created_at, updated_at
         from work_items
         where job_type = $1 and ($2 = '' or left(work_key, length($2)) = $2)
         order by updated_at desc limit $3`,
        [jobType, prefix, safeLimit],
      );
      return rows.map(mapRow);
    },
    async delete(jobType, workKey) {
      const { rowCount } = await client.query('delete from work_items where job_type = $1 and work_key = $2', [jobType, workKey]);
      return rowCount > 0;
    },
    async claimLock(name, owner, ttlSeconds = 240) {
      const inserted = await client.query(
        `insert into work_items(job_type, work_key, input, result, status, attempts, available_at, leased_at, updated_at)
         values('agent_lock', $1, '{}'::jsonb, $2::jsonb, 'running', 0, now(), now(), now())
         on conflict(job_type, work_key) do nothing
         returning work_key`,
        [name, JSON.stringify({ owner, acquiredAt: new Date().toISOString(), ttlSeconds })],
      );
      if (inserted.rowCount > 0) return true;
      const updated = await client.query(
        `update work_items
         set status = 'running', leased_at = now(), completed_at = null,
             result = $2::jsonb, last_error = null, updated_at = now()
         where job_type = 'agent_lock' and work_key = $1
           and (status <> 'running' or leased_at is null or leased_at < now() - ($3 || ' seconds')::interval)
         returning work_key`,
        [name, JSON.stringify({ owner, acquiredAt: new Date().toISOString(), ttlSeconds }), String(Math.max(30, Number(ttlSeconds) || 240))],
      );
      return updated.rowCount > 0;
    },
    async releaseLock(name, owner) {
      const params = [name];
      let ownerClause = '';
      if (owner) {
        params.push(owner);
        ownerClause = ` and result->>'owner' = $2`;
      }
      const { rowCount } = await client.query(
        `update work_items
         set status = 'completed', leased_at = null, completed_at = now(), updated_at = now(),
             result = result || jsonb_build_object('releasedAt', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'))
         where job_type = 'agent_lock' and work_key = $1${ownerClause}`,
        params,
      );
      return rowCount > 0;
    },
    async reserveBudget({ dayKey, monthKey, tokens, costUsd = 0, dailyTokenLimit, monthlyTokenLimit, monthlyCostLimitUsd }) {
      const reserve = Math.max(1, Math.ceil(Number(tokens) || 0));
      const cost = Math.max(0, Number(costUsd) || 0);
      await client.query('begin');
      try {
        for (const [key, init] of [
          [`day:${dayKey}`, { limit_tokens: dailyTokenLimit, used_tokens: 0, reserved_tokens: 0, calls: 0, used_cost_usd: 0 }],
          [`month:${monthKey}`, { limit_tokens: monthlyTokenLimit, reserved_tokens: 0, used_tokens: 0, calls: 0, used_cost_usd: 0, limit_cost_usd: monthlyCostLimitUsd }],
        ]) {
          await client.query(
            `insert into work_items(job_type, work_key, input, result, status, attempts, available_at, completed_at, created_at, updated_at)
             values('agent_budget', $1, '{}'::jsonb, $2::jsonb, 'completed', 0, now(), now(), now(), now())
             on conflict(job_type, work_key) do nothing`,
            [key, JSON.stringify(init)],
          );
        }
        const dayUpdate = await client.query(
          `update work_items
           set result = result || jsonb_build_object(
                 'reserved_tokens', coalesce((result->>'reserved_tokens')::bigint, 0) + $2::bigint),
               updated_at = now()
           where job_type = 'agent_budget' and work_key = $1
             and coalesce((result->>'used_tokens')::bigint, 0) + coalesce((result->>'reserved_tokens')::bigint, 0) + $2::bigint <= $3::bigint
           returning result`,
          [`day:${dayKey}`, reserve, Math.floor(Number(dailyTokenLimit))],
        );
        if (!dayUpdate.rowCount) {
          await client.query('rollback');
          return { ok: false, reason: 'daily_token_limit_exceeded' };
        }
        const monthUpdate = await client.query(
          `update work_items
           set result = result || jsonb_build_object(
                 'reserved_tokens', coalesce((result->>'reserved_tokens')::bigint, 0) + $2::bigint),
               updated_at = now()
           where job_type = 'agent_budget' and work_key = $1
             and coalesce((result->>'used_tokens')::bigint, 0) + coalesce((result->>'reserved_tokens')::bigint, 0) + $2::bigint <= $3::bigint
             and coalesce((result->>'used_cost_usd')::numeric, 0) + $4::numeric <= $5::numeric
           returning result`,
          [`month:${monthKey}`, reserve, Math.floor(Number(monthlyTokenLimit)), cost, Number(monthlyCostLimitUsd)],
        );
        if (!monthUpdate.rowCount) {
          await client.query('rollback');
          return { ok: false, reason: 'monthly_limit_exceeded' };
        }
        await client.query('commit');
        return { ok: true, dayKey, monthKey, reservedTokens: reserve, reservedCostUsd: cost };
      } catch (error) {
        await client.query('rollback').catch(() => {});
        throw error;
      }
    },
    async settleBudget({ dayKey, monthKey, reservedTokens, actualTokens, actualCostUsd = 0 }) {
      const actual = Math.max(0, Math.ceil(Number(actualTokens) || 0));
      const reserved = Math.max(0, Math.ceil(Number(reservedTokens) || 0));
      const cost = Math.max(0, Number(actualCostUsd) || 0);
      for (const key of [`day:${dayKey}`, `month:${monthKey}`]) {
        await client.query(
          `update work_items
           set result = result || jsonb_build_object(
                 'reserved_tokens', greatest(0, coalesce((result->>'reserved_tokens')::bigint, 0) - $2::bigint),
                 'used_tokens', coalesce((result->>'used_tokens')::bigint, 0) + $3::bigint,
                 'calls', coalesce((result->>'calls')::bigint, 0) + 1,
                 'used_cost_usd', round((coalesce((result->>'used_cost_usd')::numeric, 0) + $4::numeric)::numeric, 6)),
               updated_at = now()
           where job_type = 'agent_budget' and work_key = $1`,
          [key, reserved, actual, cost],
        );
      }
    },
    async releaseBudget({ dayKey, monthKey, reservedTokens }) {
      const reserved = Math.max(0, Math.ceil(Number(reservedTokens) || 0));
      for (const key of [`day:${dayKey}`, `month:${monthKey}`]) {
        await client.query(
          `update work_items
           set result = result || jsonb_build_object(
                 'reserved_tokens', greatest(0, coalesce((result->>'reserved_tokens')::bigint, 0) - $2::bigint)),
               updated_at = now()
           where job_type = 'agent_budget' and work_key = $1`,
          [key, reserved],
        );
      }
    },
    async markStaleRuns(staleMinutes) {
      const { rows } = await client.query(
        `update work_items
         set status = 'failed', last_error = 'stalled_run_recovered', leased_at = null, completed_at = now(), updated_at = now(),
             result = coalesce(result, '{}'::jsonb) || jsonb_build_object(
               'status', 'aborted',
               'abortedAt', to_char(now() at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
               'error', 'stalled_run_recovered')
         where job_type = 'agent_run' and status = 'running'
           and (leased_at is null or leased_at < now() - ($1 || ' minutes')::interval)
         returning job_type, work_key, status, input, result, last_error, leased_at, completed_at, created_at, updated_at`,
        [String(Math.max(1, Number(staleMinutes) || 20))],
      );
      return rows.map(mapRow);
    },
  };
}

function mapRow(row) {
  if (!row) return null;
  return {
    jobType: row.job_type,
    workKey: row.work_key,
    status: row.status,
    input: row.input || {},
    result: row.result || {},
    lastError: row.last_error || null,
    leasedAt: row.leased_at,
    completedAt: row.completed_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function connectPgClient(connectionString) {
  const { default: pg } = await import('pg');
  const client = new pg.Client({ connectionString, ssl: { rejectUnauthorized: false }, statement_timeout: 8000, query_timeout: 10000, application_name: 'openlist-agent-runtime' });
  await client.connect();
  return client;
}
