import test from 'node:test';
import assert from 'node:assert/strict';
import {
  retryableReason,
  parseStatusCode,
  readSourcePolicy,
  recordSourceOutcome,
  storeSourceFingerprint,
  deferOrDeadLetter,
  recoverStaleLeases,
  getCampaignCursor,
  saveCampaignCursor,
  stableFingerprint,
} from '../src/worker-platform.mjs';

function fakeClient(responses = []) {
  const calls = [];
  let index = 0;
  return {
    calls,
    async query(sql, args = []) {
      calls.push({ sql, args });
      const next = responses[index++];
      return typeof next === 'function' ? next(sql, args) : (next || { rows: [], rowCount: 0 });
    },
  };
}

test('source outcome reasons distinguish retryable transport failures from terminal results', () => {
  for (const reason of ['fetch_error', 'timeout', 'network_error', 'http_408', 'http_425', 'http_429', 'http_500', 'http_502', 'http_503', 'http_504']) {
    assert.equal(retryableReason(reason), true, reason);
  }
  for (const reason of ['', 'not_found', 'http_400', 'http_403', 'http_404', 'http_422']) {
    assert.equal(retryableReason(reason), false, String(reason));
  }
  assert.equal(parseStatusCode('http_429'), 429);
  assert.equal(parseStatusCode('fetch_error'), null);
});

test('source policy backs off after failures and rate limiting', async () => {
  const client = fakeClient([
    { rows: [{ state: { consecutive_failures: 3, http_429: 4, successes: 1 } }] },
    { rows: [] },
  ]);
  const policy = await readSourcePolicy(client, 'eplan', 'MEATH', 100);
  assert.equal(policy.sourceKey, 'health:eplan:MEATH');
  assert.equal(policy.consecutiveFailures, 3);
  assert.equal(policy.throttleRatio, 4 / 5);
  assert.equal(policy.delayMs, 100 * (1 + 3 + Math.round((4 / 5) * 4)));
  const healthy = await readSourcePolicy(client, 'eplan', 'MEATH', 100);
  assert.equal(healthy.delayMs, 100);
});

test('recordSourceOutcome resets consecutive failures on success and counts rate limits', async () => {
  const existing = { consecutive_failures: 2, successes: 5, failures: 2, http_429: 1, latency_samples: 2, total_latency_ms: 400 };
  const afterFailure = { ...existing, consecutive_failures: 3, failures: 3, http_429: 2, latency_samples: 3, total_latency_ms: 600 };
  const client = fakeClient([
    { rows: [{ state: existing }] },
    { rows: [] },
    { rows: [{ state: afterFailure }] },
    { rows: [] },
  ]);
  const failure = await recordSourceOutcome(client, { sourceFamily: 'arcgis_planning', authority: 'GALWAYCOCE', ok: false, reason: 'http_429', latencyMs: 200 });
  assert.equal(failure.consecutive_failures, 3);
  assert.equal(failure.http_429, 2);
  const ok = await recordSourceOutcome(client, { sourceFamily: 'arcgis_planning', authority: 'GALWAYCOCE', ok: true, latencyMs: 50 });
  assert.equal(ok.consecutive_failures, 0);
  assert.equal(ok.failures, 3);
  assert.equal(ok.successes, 6);
  assert.equal(ok.average_latency_ms, Math.round((400 + 200 + 50) / 4));
  assert.equal(client.calls.filter(({ sql }) => sql.includes("'health-v1'")).length, 2);
});

test('storeSourceFingerprint reports changes only when the payload changes', async () => {
  let stateRow = null;
  const client = fakeClient([
    () => ({ rows: stateRow ? [stateRow] : [] }),
    () => { return { rows: [] }; },
    () => ({ rows: [stateRow] }),
    () => ({ rows: [] }),
    () => ({ rows: [stateRow] }),
    () => ({ rows: [] }),
  ]);
  // Update the in-memory source_state row after each upsert query.
  const originalQuery = client.query;
  client.query = async (sql, args = []) => {
    const result = await originalQuery(sql, args);
    if (sql.includes('insert into source_state')) stateRow = { fingerprint: args[1], state: JSON.parse(args[2]) };
    return result;
  };
  const payload = [{ id: 1, status: 'registered' }];
  const first = await storeSourceFingerprint(client, 'planning-month:X', payload, { month: '2026-01' });
  assert.equal(first.changed, true);
  assert.equal(first.fingerprint, stableFingerprint(payload));
  const same = await storeSourceFingerprint(client, 'planning-month:X', payload, { month: '2026-01' });
  assert.equal(same.changed, false);
  const changed = await storeSourceFingerprint(client, 'planning-month:X', [{ id: 1, status: 'decision_made' }], { month: '2026-01' });
  assert.equal(changed.changed, true);
  assert.deepEqual(changed.previousState, { month: '2026-01' });
});

test('deferOrDeadLetter releases leases and bounds exponential retries', async () => {
  const retryClient = fakeClient();
  const retry = await deferOrDeadLetter(retryClient, { id: 7, attempts: 1 }, new Error('source down'), { maxAttempts: 3, baseMinutes: 5 });
  assert.deepEqual(retry, { deadLettered: false, delayMinutes: 5 });
  assert.match(retryClient.calls[0].sql, /leased_at=null/);
  assert.match(retryClient.calls[0].sql, /status='pending'/);
  assert.equal(retryClient.calls[0].args[1], '5');
  assert.equal(retryClient.calls[0].args[2], 'retryable:source down');

  const secondClient = fakeClient();
  const second = await deferOrDeadLetter(secondClient, { id: 7, attempts: 2 }, new Error('source down'), { maxAttempts: 3, baseMinutes: 5 });
  assert.equal(second.delayMinutes, 10);

  const deadClient = fakeClient();
  const dead = await deferOrDeadLetter(deadClient, { id: 7, attempts: 3 }, new Error('source down'), { maxAttempts: 3, baseMinutes: 5 });
  assert.deepEqual(dead, { deadLettered: true, delayMinutes: null });
  assert.match(deadClient.calls[0].sql, /status='failed'/);
  assert.match(deadClient.calls[0].sql, /leased_at=null/);
  assert.equal(deadClient.calls[0].args[1], 'dead_letter:source down');

  const cappedClient = fakeClient();
  const capped = await deferOrDeadLetter(cappedClient, { id: 8, attempts: 7 }, new Error('retry'), { maxAttempts: 10, baseMinutes: 5 });
  assert.equal(capped.delayMinutes, 320);
});

test('recoverStaleLeases clears leases and repairs missing error prefix', async () => {
  const client = fakeClient([{ rows: [], rowCount: 4 }]);
  assert.equal(await recoverStaleLeases(client, 90), 4);
  assert.match(client.calls[0].sql, /status='pending'/);
  assert.match(client.calls[0].sql, /leased_at=null/);
  assert.match(client.calls[0].sql, /completed_at=null/);
  assert.match(client.calls[0].sql, /coalesce\(last_error,''\) = '' then 'recovered_stale_lease'/);
  assert.deepEqual(client.calls[0].args, ['90']);
});

test('campaign cursor helpers persist cursors and return fallbacks without rows', async () => {
  const client = fakeClient([
    { rows: [] },
    { rows: [{ cursor: { month: '2026-08', complete: false } }] },
    { rows: [] },
  ]);
  assert.deepEqual(await getCampaignCursor(client, 'job', { month: '2026-12' }), { month: '2026-12' });
  assert.deepEqual(await getCampaignCursor(client, 'job', { month: '2026-12' }), { month: '2026-08', complete: false });
  await saveCampaignCursor(client, 'job', { month: '2026-07', complete: true }, 'complete', null);
  const save = client.calls[2];
  assert.match(save.sql, /on conflict\(job_key\) do update set cursor=excluded.cursor/);
  assert.equal(save.args[0], 'job');
  assert.equal(save.args[1], JSON.stringify({ month: '2026-07', complete: true }));
  assert.equal(save.args[2], 'complete');
  assert.equal(save.args[3], null);
});
