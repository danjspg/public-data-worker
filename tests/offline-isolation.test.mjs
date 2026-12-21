import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

test('test preload strips inherited database and API credentials', () => {
  assert.equal(globalThis.__offlineTestIsolation?.active, true);
  for (const key of ['WORKER_DATABASE_URL', 'DATABASE_URL', 'PGHOST', 'PGPASSWORD', 'SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'OPENAI_API_KEY']) {
    assert.equal(process.env[key], undefined, `${key} must not be inherited by offline tests`);
  }
  assert.equal(process.env.NODE_ENV, 'test');
  assert.equal(process.env.TZ, 'UTC');
});

test('test preload blocks fetch, HTTP, TCP and TLS network access', async () => {
  await assert.rejects(() => fetch('https://example.invalid/'), error => error.code === 'ERR_OFFLINE_TEST_NETWORK');
  for (const operation of [
    () => http.request('http://127.0.0.1:1/'),
    () => https.request('https://127.0.0.1:1/'),
    () => net.connect(5432, '127.0.0.1'),
    () => net.createConnection(5432, '127.0.0.1'),
    () => tls.connect(443, '127.0.0.1'),
  ]) {
    assert.throws(operation, error => error.code === 'ERR_OFFLINE_TEST_NETWORK');
  }
});
