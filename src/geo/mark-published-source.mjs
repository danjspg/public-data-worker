// Record successfully published dataset source fingerprints in lightweight
// worker_jobs checkpoints after an approved publication run verifies. Reads
// the freshly staged throwaway PostGIS snapshots and updates only the
// `published` half of each source-state checkpoint (observed fingerprints are
// preserved). Never touches production Supabase or geometry.
import { pathToFileURL } from 'node:url';
import { buildPublishedCheckpoint } from './source-state.mjs';
import { createWorkerClient, redactError, writeJobCursor } from './store.mjs';

export const SOURCE_STATE_PREFIX = 'geo:source_state:';

export async function markPublishedSourceFingerprints({
  geometryClient = null,
  workerClient = null,
  geometryUrl = process.env.GEO_GEOMETRY_DATABASE_URL || process.env.LOCAL_GEO_DATABASE_URL,
  workerUrl = process.env.WORKER_DATABASE_URL,
  runId = process.env.GITHUB_RUN_ID || null,
  log = console.log,
} = {}) {
  const ownsGeometry = !geometryClient;
  const ownsWorker = !workerClient;
  const geo = geometryClient || createWorkerClient(geometryUrl);
  if (ownsGeometry) await geo.connect();
  // Avoid connecting twice if both secrets point at the same database (not
  // expected in publication, but safe for local invocation).
  const sameDatabase = Boolean(geometryUrl && workerUrl && geometryUrl === workerUrl);
  const worker = workerClient || (sameDatabase ? geo : createWorkerClient(workerUrl));
  if (ownsWorker && !sameDatabase) await worker.connect();
  try {
    const { rows } = await geo.query(`
      select d.dataset_id, d.current_snapshot_id as snapshot_id, s.source_fingerprint, s.source_version,
             s.content_hash, s.completed_at, s.accepted_count, s.rejected_count, s.duplicate_count,
             s.source_feature_count, s.status as snapshot_status
      from geo.datasets d
      left join geo.snapshots s on s.snapshot_id = d.current_snapshot_id
      where d.enabled
      order by d.dataset_id
    `);
    const missing = rows.filter((row) => !row.snapshot_id || row.snapshot_status !== 'active' || !row.source_fingerprint);
    if (missing.length) {
      throw new Error(`published_marker_incomplete_datasets:${missing.map((row) => row.dataset_id).join(',')}`);
    }
    const now = new Date().toISOString();
    const marked = [];
    for (const snapshot of rows) {
      const key = `${SOURCE_STATE_PREFIX}${snapshot.dataset_id}`;
      const { rows: existingRows } = await worker.query('select cursor, last_status from worker_jobs where job_key=$1', [key]);
      const existing = existingRows[0] || null;
      const cursor = buildPublishedCheckpoint(existing?.cursor, snapshot, now, {
        publication_run: runId ? `github-actions:${runId}` : null,
      });
      await writeJobCursor(worker, key, cursor, 'published', null, false);
      marked.push({
        dataset_id: snapshot.dataset_id,
        snapshot_id: snapshot.snapshot_id,
        source_fingerprint: snapshot.source_fingerprint,
        source_version: snapshot.source_version || null,
        pending_after_publication: cursor.pending_publication,
      });
    }
    log(`marked published source fingerprints: ${marked.map((item) => item.dataset_id).join(', ')}`);
    return { marked_at: now, datasets: marked };
  } finally {
    if (ownsGeometry) await geo.end().catch(() => {});
    if (ownsWorker && !sameDatabase) await worker.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  markPublishedSourceFingerprints()
    .then((summary) => {
      console.log('GEO_PUBLISHED_MARKER_JSON_BEGIN');
      console.log(JSON.stringify(summary, null, 2));
      console.log('GEO_PUBLISHED_MARKER_JSON_END');
    })
    .catch((error) => {
      console.error(`National geo published marker failed: ${redactError(error)}`);
      process.exit(1);
    });
}
