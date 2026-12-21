import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchEplanApplication, fetchWithRetry } from '../src/eplan-source.mjs';

function withFetchStub(stub, run) {
  const original = globalThis.fetch;
  globalThis.fetch = stub;
  return Promise.resolve()
    .then(run)
    .finally(() => { globalThis.fetch = original; });
}

test('ePlan detail does not retry blocked or rate-limited responses and reports the source cause', async () => {
  for (const status of [403, 429, 404]) {
    let calls = 0;
    await withFetchStub(async () => {
      calls += 1;
      return new Response(null, { status });
    }, async () => {
      const result = await fetchEplanApplication('MEATH', 'ME/26/0001');
      assert.equal(calls, 1, `${status} must not be retried`);
      assert.equal(result.ok, false);
      assert.equal(result.reason, status === 404 ? 'not_found' : `http_${status}`);
    });
  }
});

test('ePlan detail bounds retryable HTTP failures to two attempts and preserves the last status', async () => {
  let calls = 0;
  await withFetchStub(async () => {
    calls += 1;
    return new Response(null, { status: 503 });
  }, async () => {
    const result = await fetchEplanApplication('MEATH', 'ME/26/0001');
    assert.equal(calls, 2);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'http_503');
  });
});

test('ePlan detail preserves network failure cause after bounded retries', async () => {
  let calls = 0;
  await withFetchStub(async () => {
    calls += 1;
    const error = new TypeError('fetch failed');
    error.cause = { code: 'ECONNREFUSED', message: 'connection refused' };
    throw error;
  }, async () => {
    const result = await fetchEplanApplication('MEATH', 'ME/26/0001');
    assert.equal(calls, 2);
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'fetch_error');
    assert.match(result.error, /fetch failed/);
    assert.match(result.error, /ECONNREFUSED/);
    assert.match(result.error, /connection refused/);
  });
});

test('ePlan retry helper returns the final retryable response when attempts are exhausted', async () => {
  let calls = 0;
  const response = await withFetchStub(async () => {
    calls += 1;
    return new Response(null, { status: 502 });
  }, () => fetchWithRetry('https://example.invalid/', {}, 1000, 1));
  assert.equal(calls, 1);
  assert.equal(response.status, 502);
});
