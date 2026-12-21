// Offline isolation preloaded before every regression test file.
// Tests must never inherit production credentials or open network connections.
import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import dgram from 'node:dgram';

const credentialVariable = /^(?:WORKER_)?DATABASE_URL$|^PG[A-Z0-9_]*$|^NEON[A-Z0-9_]*$|^SUPABASE[A-Z0-9_]*$|^NEXT_PUBLIC_SUPABASE|^(?:OPENAI|ANTHROPIC|OPENROUTER|GEMINI|GOOGLE|AZURE|COHERE|MISTRAL)_?(?:API_)?KEY$|^OPENLIST_.*(?:KEY|TOKEN|SECRET|DATABASE|URL)$|(?:API_KEY|SECRET_ACCESS_KEY|ACCESS_TOKEN)$/i;
const removedEnvironment = [];
for (const key of Object.keys(process.env)) {
  if (credentialVariable.test(key)) {
    removedEnvironment.push(key);
    delete process.env[key];
  }
}
process.env.NODE_ENV = 'test';
process.env.TZ = 'UTC';

const offlineError = (operation) => {
  const error = new Error(`Offline test isolation blocked ${operation}`);
  error.code = 'ERR_OFFLINE_TEST_NETWORK';
  return error;
};

// Block the public network APIs before any worker module can use them.
globalThis.fetch = () => Promise.reject(offlineError('fetch'));

for (const [target, names] of [
  [http, ['request', 'get']],
  [https, ['request', 'get']],
  [net, ['connect', 'createConnection']],
  [dgram, ['createSocket']],
]) {
  for (const name of names) {
    target[name] = () => { throw offlineError(name); };
  }
}
net.Socket.prototype.connect = () => { throw offlineError('net.Socket.connect'); };
tls.connect = () => { throw offlineError('tls.connect'); };
if (tls.TLSSocket?.prototype?.connect) {
  tls.TLSSocket.prototype.connect = () => { throw offlineError('tls.TLSSocket.connect'); };
}

globalThis.__offlineTestIsolation = Object.freeze({
  active: true,
  removedEnvironment: Object.freeze(removedEnvironment),
});
