// Lightweight source fingerprint check for the shared config-driven refresh
// framework. Performs only metadata/count requests against each enabled
// official source and stores a tiny checkpoint row in worker_jobs (never
// geometry or geo schema objects). Unchanged datasets require no download.
import { pathToFileURL } from 'node:url';
import { createSource } from './sources.mjs';
import { DATASETS, resolveDataset } from './config.mjs';
import { createWorkerClient, redactError, writeJobCursor } from './store.mjs';

export const SOURCE_STATE_PREFIX = 'geo:source_state:';

export function compareSourceState(previousFingerprint, version) {
  if (!previousFingerprint) return 'new';
  if (previousFingerprint !== version.fingerprint) return 'changed';
  return 'unchanged';
}

export async function readSourceState(client, datasetId) {
  const { rows } = await client.query(
    'select cursor, last_status, updated_at from worker_jobs where job_key=$1',
    [`${SOURCE_STATE_PREFIX}${datasetId}`],
  );
  return rows[0] || null;
}

export async function checkSourceFingerprints({
  datasets,
  client = null,
  record = false,
  env = process.env,
  log = console.log,
} = {}) {
  const list = datasets?.length ? datasets : DATASETS.filter((dataset) => dataset.enabled);
  const ownsClient = !client && env.WORKER_DATABASE_URL;
  const db = client || (ownsClient ? createWorkerClient(env.WORKER_DATABASE_URL) : null);
  if (db) await db.connect();
  const summary = { mode: 'source-check', checked: 0, changed: 0, unchanged: 0, failed: 0, recorded: Boolean(record), results: [] };
  try {
    for (const dataset of list) {
      const started = Date.now();
      try {
        if (!dataset.enabled) {
          summary.results.push({ dataset_id: dataset.id, status: 'disabled' });
          continue;
        }
        let previous = null;
        if (db) {
          const row = await readSourceState(db, dataset.id);
          previous = row?.cursor?.fingerprint || null;
        }
        const source = createSource(dataset);
        const version = await source.version();
        const state = compareSourceState(previous, version);
        summary.checked += 1;
        if (state === 'unchanged') summary.unchanged += 1;
        else summary.changed += 1;
        const result = {
          dataset_id: dataset.id,
          status: state,
          source_count: version.count,
          source_version: version.sourceVersion || null,
          fingerprint: version.fingerprint,
          runtime_ms: Date.now() - started,
        };
        summary.results.push(result);
        if (db && record) {
          const existing = await readSourceState(db, dataset.id);
          const cursor = {
            fingerprint: version.fingerprint,
            source_count: version.count,
            source_version: version.sourceVersion || null,
            checked_at: new Date().toISOString(),
            last_changed_at: state === 'unchanged' ? (existing?.cursor?.last_changed_at || null) : new Date().toISOString(),
          };
          await writeJobCursor(db, `${SOURCE_STATE_PREFIX}${dataset.id}`, cursor, state === 'unchanged' ? 'unchanged' : state, null, false);
        }
        log(`${state} ${dataset.id}: count=${version.count} source_version=${version.sourceVersion || ''}`);
      } catch (error) {
        summary.failed += 1;
        const message = redactError(error);
        summary.results.push({ dataset_id: dataset.id, status: 'failed', error: message });
        log(`FAILED source check ${dataset.id}: ${message}`);
      }
    }
  } finally {
    if (ownsClient && db) await db.end().catch(() => {});
  }
  return summary;
}

export function parseSourceCheckArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (const token of argv) {
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq === -1) args[token.slice(2)] = true;
    else args[token.slice(2, eq)] = token.slice(eq + 1);
  }
  return {
    dataset: args.dataset || 'all',
    record: args.record === true || args.record === 'true' || args.record === '1',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseSourceCheckArgs();
  const datasets = resolveDataset(options.dataset);
  checkSourceFingerprints({ datasets, record: options.record })
    .then((summary) => {
      console.log('GEO_SOURCE_CHECK_JSON_BEGIN');
      console.log(JSON.stringify(summary, null, 2));
      console.log('GEO_SOURCE_CHECK_JSON_END');
      process.exitCode = summary.failed ? 1 : 0;
    })
    .catch((error) => {
      console.error(`National geo source check failed: ${redactError(error)}`);
      process.exit(1);
    });
}
