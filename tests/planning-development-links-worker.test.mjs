import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  loadWorkerCursor,
  sanitizeError,
  verifyPresentationRelease,
} from '../src/planning-development-links-lib.mjs';
import { runBackfill } from '../src/planning-development-links-backfill.mjs';
import { runReconciliation } from '../src/planning-development-links-reconcile.mjs';

const uuid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function application(n, overrides = {}) {
  return {
    id: uuid(n),
    local_authority_code: 'CORKCOCO',
    reference: `26/${1000 + n}`,
    proposal: 'Alterations to an existing dwelling and associated site works.',
    location: 'Kilmoney, Carrigaline, Co. Cork',
    eircode: null,
    grid_easting: 570000,
    grid_northing: 560000,
    registration_date: '2026-03-01',
    valid_date: '2026-03-05',
    normalized_status: 'registered',
    status: 'New Application',
    status_source: 'fixture',
    decision_text: null,
    decision_date: null,
    final_grant_date: null,
    withdrawal_date: null,
    appeal_decision_text: null,
    appeal_decision_date: null,
    application_type: 'Permission',
    applicant_name: null,
    ...overrides,
  };
}

function createFakeSupabase(state) {
  const query = (table) => {
    const ctx = { table, op: 'select', filters: [], orders: [], limit: null, payloads: null, options: null };
    const builder = {
      select() { return builder; },
      upsert(payloads, options) { ctx.op = 'upsert'; ctx.payloads = payloads; ctx.options = options; return builder; },
      order(column, options = {}) { ctx.orders.push({ column, ascending: options.ascending !== false }); return builder; },
      limit(value) { ctx.limit = value; return builder; },
      gt(column, value) { ctx.filters.push({ type: 'gt', column, value }); return builder; },
      eq(column, value) { ctx.filters.push({ type: 'eq', column, value }); return builder; },
      in(column, values) { ctx.filters.push({ type: 'in', column, values }); return builder; },
      or(expression) { ctx.filters.push({ type: 'or', expression }); return builder; },
      then(resolve, reject) {
        try { resolve(execute(ctx)); } catch (error) { reject(error); }
      },
    };
    function clone(value) {
      return JSON.parse(JSON.stringify(value));
    }
    function matches(row, filter) {
      if (filter.type === 'eq') return String(row[filter.column] ?? '') === String(filter.value);
      if (filter.type === 'in') return filter.values.map(String).includes(String(row[filter.column] ?? ''));
      if (filter.type === 'gt') return String(row[filter.column] ?? '') > String(filter.value);
      if (filter.type === 'or') {
        const match = filter.expression.match(
          /^predecessor_id\.gt\.([^,]+),and\(predecessor_id\.eq\.([^,]+),successor_id\.gt\.([^)]+)\)$/
        );
        if (!match) throw new Error(`Unsupported fake or filter: ${filter.expression}`);
        const [, gtPred, eqPred, gtSucc] = match;
        const pred = String(row.predecessor_id);
        const succ = String(row.successor_id);
        return pred > gtPred || (pred === eqPred && succ > gtSucc);
      }
      return true;
    }
    function execute(context) {
      if (context.op === 'upsert') {
        if (context.table === 'planning_development_links') {
          const written = [];
          for (const payload of context.payloads) {
            const index = state.links.findIndex((link) =>
              String(link.predecessor_id) === String(payload.predecessor_id) &&
              String(link.successor_id) === String(payload.successor_id)
            );
            if (context.options?.ignoreDuplicates) {
              if (index < 0) {
                state.links.push(clone(payload));
                written.push({ predecessor_id: payload.predecessor_id });
              }
            } else {
              if (index >= 0) state.links[index] = { ...state.links[index], ...clone(payload) };
              else state.links.push(clone(payload));
              written.push({ predecessor_id: payload.predecessor_id });
            }
          }
          return { data: written, error: null };
        }
        if (context.table === 'planning_revalidation_queue') {
          const written = [];
          for (const payload of context.payloads) {
            const existing = state.revalidationQueue.find((row) => row.application_id === payload.application_id);
            if (existing) existing.requested_at = payload.requested_at;
            else state.revalidationQueue.push(clone(payload));
            written.push({ application_id: payload.application_id });
          }
          return { data: written, error: null };
        }
        throw new Error(`Unsupported fake upsert table: ${context.table}`);
      }
      if (context.table === 'planning_applications') {
        let rows = state.applications.filter((row) => context.filters.every((filter) => matches(row, filter)));
        for (const order of [...context.orders].reverse()) {
          rows = rows.slice().sort((left, right) => {
            const result = String(left[order.column] ?? '').localeCompare(String(right[order.column] ?? ''));
            return order.ascending ? result : -result;
          });
        }
        if (context.limit !== null) rows = rows.slice(0, context.limit);
        return { data: rows.map(clone), error: null };
      }
      if (context.table === 'planning_development_links') {
        let rows = state.links.filter((row) => context.filters.every((filter) => matches(row, filter)));
        for (const order of [...context.orders].reverse()) {
          rows = rows.slice().sort((left, right) => {
            const result = String(left[order.column] ?? '').localeCompare(String(right[order.column] ?? ''));
            return order.ascending ? result : -result;
          });
        }
        if (context.limit !== null) rows = rows.slice(0, context.limit);
        return { data: rows.map(clone), error: null };
      }
      throw new Error(`Unsupported fake table: ${context.table}`);
    }
    return builder;
  };
  return { from: query, state };
}

function createFakeWorker(initialCursor = null) {
  let cursor = initialCursor ? JSON.parse(JSON.stringify(initialCursor)) : null;
  const calls = [];
  return {
    async query(sql, params = []) {
      calls.push(sql.trim().split(/\s+/).slice(0, 3).join(' '));
      if (/^select cursor from worker_jobs/i.test(sql.trim())) {
        return { rows: cursor ? [{ cursor: JSON.parse(JSON.stringify(cursor)) }] : [] };
      }
      if (/^insert into worker_jobs/i.test(sql.trim())) {
        cursor = JSON.parse(params[1]);
        return { rows: [] };
      }
      throw new Error(`Unexpected fake worker query: ${sql.slice(0, 60)}`);
    },
    getCursor() { return cursor; },
    calls,
  };
}

const predecessor = application(1, {
  reference: '24/6418',
  proposal: 'Construction of 39 residential units and associated access works.',
  registration_date: '2024-05-01',
  valid_date: '2024-05-10',
  normalized_status: 'final_grant',
  decision_text: 'Granted with conditions',
  final_grant_date: '2025-02-01',
  grid_easting: 570100,
  grid_northing: 560050,
});
const successor = application(2, {
  reference: '26/2716',
  proposal: 'Modifications to the access arrangements for the 39-home development permitted under Cork County Council planning reference 24/6418.',
  registration_date: '2026-03-01',
  grid_easting: 570000,
  grid_northing: 560000,
});

test('credential-safe errors and release marker verification reject leaks and mismatches', async () => {
  const sanitized = sanitizeError(
    new Error('failed postgres://user:pass@db.internal.example:5432/db at db.internal.example Bearer abc.def eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signaturevalue123 secret-value-123456'),
    ['postgres://user:pass@db.internal.example:5432/db', 'secret-value-123456']
  );
  assert.doesNotMatch(sanitized, /postgres:\/\/user:pass|db\.internal\.example|secret-value|Bearer abc|eyJhbGci/);
  assert.match(sanitized, /\[redacted/);

  const sha = 'a'.repeat(40);
  const ok = await verifyPresentationRelease({
    expectedSha: sha,
    fetchImpl: async () => ({ ok: true, json: async () => ({ commit: sha }) }),
  });
  assert.deepEqual(ok, { ok: true, commit: sha });
  await assert.rejects(
    () => verifyPresentationRelease({
      expectedSha: sha,
      fetchImpl: async () => ({ ok: true, json: async () => ({ commit: 'b'.repeat(40) }) }),
    }),
    /marker mismatch/i
  );
  await assert.rejects(
    () => verifyPresentationRelease({ expectedSha: 'main', fetchImpl: async () => ({ ok: true, json: async () => ({ commit: sha }) }) }),
    /40-character/i
  );
});

test('backfill processes the full dataset, stages hidden candidates idempotently and logs no raw text', async () => {
  const applications = [predecessor, successor];
  for (let n = 3; n <= 5001; n += 1) applications.push(application(n));
  const state = { applications, links: [], revalidationQueue: [] };
  const supabase = createFakeSupabase(state);
  const worker = createFakeWorker();
  const logs = [];
  const stats = await runBackfill({
    supabase,
    workerClient: worker,
    apply: true,
    limit: 0,
    batchSize: 1000,
    log: (event) => logs.push(JSON.stringify(event)),
  });
  assert.equal(stats.scanned, 5001);
  assert.equal(stats.completed, true);
  assert.equal(stats.scanned > 5000, true);
  assert.equal(stats.byAuthority.CORKCOCO.scanned, 5001);
  assert.equal(state.links.length, 1);
  assert.equal(state.links[0].predecessor_id, predecessor.id);
  assert.equal(state.links[0].successor_id, successor.id);
  assert.equal(state.links[0].relation_type, 'amendment');
  assert.equal(state.links[0].reviewed, false);
  assert.equal(state.links[0].evidence.publication_status, 'candidate');
  assert.equal(worker.getCursor().completed, true);

  const logText = logs.join('\n');
  assert.doesNotMatch(logText, /Kilmoney|Carrigaline|Construction of 39|24\/6418|26\/2716/);

  // A completed checkpoint does not trigger another full national scan.
  const skippedLogs = [];
  const skipped = await runBackfill({
    supabase,
    workerClient: worker,
    apply: true,
    limit: 0,
    batchSize: 1000,
    log: (event) => skippedLogs.push(JSON.stringify(event)),
  });
  assert.equal(skipped.skippedCompleted, true);
  assert.equal(skipped.scanned, 0);
  assert.equal(state.links.length, 1);

  // Restart re-scans idempotently: ON CONFLICT DO NOTHING keeps existing rows.
  const restarted = await runBackfill({
    supabase,
    workerClient: worker,
    apply: true,
    limit: 0,
    batchSize: 1000,
    restart: true,
  });
  assert.equal(restarted.scanned, 5001);
  assert.equal(state.links.length, 1);
  assert.equal(restarted.inserted, 0);
});

test('backfill checkpoints resume across bounded runs without duplicates', async () => {
  const applications = [predecessor, successor, application(3), application(4), application(5)];
  const state = { applications, links: [], revalidationQueue: [] };
  const supabase = createFakeSupabase(state);
  const worker = createFakeWorker();

  const first = await runBackfill({ supabase, workerClient: worker, apply: true, limit: 2, batchSize: 2 });
  assert.equal(first.scanned, 2);
  assert.equal(first.completed, false);
  assert.equal(worker.getCursor().completed, false);
  assert.equal(state.links.length, 1);

  const second = await runBackfill({ supabase, workerClient: worker, apply: true, limit: 2, batchSize: 2 });
  assert.equal(second.resumed, true);
  assert.equal(second.scanned, 2);
  assert.equal(worker.getCursor().completed, false);

  const third = await runBackfill({ supabase, workerClient: worker, apply: true, limit: 2, batchSize: 2 });
  assert.equal(third.scanned, 1);
  assert.equal(third.completed, true);
  assert.equal(worker.getCursor().totals.scanned, 5);
  assert.equal(state.links.length, 1);
});

test('reconciliation dry-run, validation apply, publish gate and idempotent rerun', async () => {
  const makeState = () => ({
    applications: [predecessor, successor],
    links: [{
      predecessor_id: predecessor.id,
      successor_id: successor.id,
      relation_type: 'explicit_prior_permission',
      proposal_similarity: 0.5,
      evidence: { method: 'explicit_permission_reference_v1', managed_by: 'explicit_reference_engine_v2' },
      reviewed: false,
    }],
    revalidationQueue: [],
  });
  const sha = 'c'.repeat(40);
  let markerCommit = sha;
  const fetchImpl = async (url) => {
    assert.equal(String(url), 'https://www.openlist.ie/cloudflare-release.json');
    return { ok: true, json: async () => ({ commit: markerCommit }) };
  };

  const dryState = makeState();
  const dry = await runReconciliation({
    supabase: createFakeSupabase(dryState),
    workerClient: createFakeWorker(),
    apply: false,
    publish: false,
  });
  assert.equal(dry.accepted, 1);
  assert.equal(dryState.links[0].reviewed, false);
  assert.equal(dryState.revalidationQueue.length, 0);

  const applyState = makeState();
  const applyWorker = createFakeWorker();
  const applied = await runReconciliation({
    supabase: createFakeSupabase(applyState),
    workerClient: applyWorker,
    apply: true,
    publish: false,
  });
  assert.equal(applied.accepted, 1);
  assert.equal(applyState.links[0].reviewed, false);
  assert.equal(applyState.links[0].relation_type, 'amendment');
  assert.equal(applyState.links[0].evidence.publication_status, 'validated_candidate');
  assert.equal(applyState.revalidationQueue.length, 0);
  const repeated = await runReconciliation({
    supabase: createFakeSupabase(applyState),
    workerClient: applyWorker,
    apply: true,
    publish: false,
  });
  assert.equal(repeated.skippedCompleted, true);

  const publishState = makeState();
  const publishWorker = createFakeWorker();
  const published = await runReconciliation({
    supabase: createFakeSupabase(publishState),
    workerClient: publishWorker,
    apply: true,
    publish: true,
    presentationReleaseSha: sha,
    fetchImpl,
  });
  assert.equal(published.newlyPublished, 1);
  assert.equal(published.revalidatedApplications, 2);
  assert.equal(publishState.links[0].reviewed, true);
  assert.equal(publishState.links[0].relation_type, 'amendment');
  assert.equal(publishState.links[0].evidence.publication_status, 'published');
  assert.equal(publishState.links[0].evidence.publication_release_sha, sha);
  assert.equal(publishState.links[0].evidence.auto_published, true);
  assert.deepEqual(
    publishState.revalidationQueue.map((row) => row.application_id).sort(),
    [predecessor.id, successor.id].sort()
  );

  // Publishing a second time from the completed checkpoint is a no-op.
  const beforeSecond = JSON.stringify(publishState.links);
  const second = await runReconciliation({
    supabase: createFakeSupabase(publishState),
    workerClient: publishWorker,
    apply: true,
    publish: true,
    presentationReleaseSha: sha,
    fetchImpl,
  });
  assert.equal(second.skippedCompleted, true);
  assert.equal(JSON.stringify(publishState.links), beforeSecond);

  // A marker mismatch fails closed before any database write.
  const mismatchState = makeState();
  markerCommit = 'd'.repeat(40);
  await assert.rejects(
    () => runReconciliation({
      supabase: createFakeSupabase(mismatchState),
      workerClient: createFakeWorker(),
      apply: true,
      publish: true,
      presentationReleaseSha: sha,
      fetchImpl,
    }),
    /marker mismatch/i
  );
  assert.equal(mismatchState.links[0].reviewed, false);
  assert.equal(mismatchState.revalidationQueue.length, 0);
});

test('reconciliation leaves manual reviewed links alone and withdraws invalid auto-published links', async () => {
  const manual = {
    predecessor_id: predecessor.id,
    successor_id: successor.id,
    relation_type: 'amendment',
    proposal_similarity: 0.9,
    evidence: { method: 'manual_review' },
    reviewed: true,
  };
  const manualState = { applications: [predecessor, successor], links: [manual], revalidationQueue: [] };
  const manualResult = await runReconciliation({
    supabase: createFakeSupabase(manualState),
    workerClient: createFakeWorker(),
    apply: true,
    publish: true,
    presentationReleaseSha: 'e'.repeat(40),
    fetchImpl: async () => ({ ok: true, json: async () => ({ commit: 'e'.repeat(40) }) }),
  });
  assert.equal(manualResult.considered, 0);
  assert.equal(manualState.links.length, 1);
  assert.equal(manualState.links[0].evidence.method, 'manual_review');
  assert.equal(manualState.links[0].reviewed, true);
  assert.equal(manualState.revalidationQueue.length, 0);

  const refusedPredecessor = {
    ...predecessor,
    normalized_status: 'decision_made',
    decision_text: 'Refused',
    final_grant_date: null,
  };
  const autoState = {
    applications: [refusedPredecessor, successor],
    links: [{
      predecessor_id: predecessor.id,
      successor_id: successor.id,
      relation_type: 'amendment',
      proposal_similarity: 0.8,
      evidence: {
        managed_by: 'explicit_reference_engine_v2',
        publication_status: 'published',
        auto_published: true,
      },
      reviewed: true,
    }],
    revalidationQueue: [],
  };
  const withdrawn = await runReconciliation({
    supabase: createFakeSupabase(autoState),
    workerClient: createFakeWorker(),
    apply: true,
    publish: true,
    presentationReleaseSha: 'f'.repeat(40),
    fetchImpl: async () => ({ ok: true, json: async () => ({ commit: 'f'.repeat(40) }) }),
  });
  assert.equal(withdrawn.rejected, 1);
  assert.equal(withdrawn.withdrawn, 1);
  assert.equal(autoState.links[0].reviewed, false);
  assert.equal(autoState.links[0].evidence.publication_status, 'withdrawn');
  assert.equal(autoState.revalidationQueue.length, 2);
});

test('public worker workflows use free standard runners, secrets only via env, and no artifacts', async () => {
  const [backfill, reconcile] = await Promise.all([
    readFile(new URL('../.github/workflows/planning-development-links-backfill.yml', import.meta.url), 'utf8'),
    readFile(new URL('../.github/workflows/planning-development-links-reconcile.yml', import.meta.url), 'utf8'),
  ]);
  for (const workflow of [backfill, reconcile]) {
    assert.match(workflow, /runs-on: ubuntu-latest/);
    assert.match(workflow, /workflow_dispatch:/);
    assert.match(workflow, /permissions:\s*\n\s*contents: read/);
    assert.match(workflow, /group: planning-development-links/);
    assert.doesNotMatch(workflow, /self-hosted|pull_request|upload-artifact|cloudflare|OPENAI|ANTHROPIC/i);
    assert.match(workflow, /secrets\.WORKER_DATABASE_URL/);
    assert.match(workflow, /secrets\.NEXT_PUBLIC_SUPABASE_URL/);
    assert.match(workflow, /secrets\.SUPABASE_SERVICE_ROLE_KEY/);
    assert.doesNotMatch(workflow, /secrets\.[A-Z0-9_]+\s*\}}?\s*"/);
  }
  assert.match(backfill, /schedule:/);
  assert.match(backfill, /--limit="\$BACKFILL_LIMIT"/);
  assert.match(backfill, /--batch-size="\$BACKFILL_BATCH_SIZE"/);
  assert.match(backfill, /--apply|--dry-run/);
  assert.doesNotMatch(reconcile, /schedule:/);
  assert.match(reconcile, /--publish/);
  assert.match(reconcile, /PRESENTATION_RELEASE_SHA/);
});

test('bulk relationship scripts keep durable state in worker_jobs and log only aggregates', async () => {
  const [backfill, reconcile, lib] = await Promise.all([
    readFile(new URL('../src/planning-development-links-backfill.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/planning-development-links-reconcile.mjs', import.meta.url), 'utf8'),
    readFile(new URL('../src/planning-development-links-lib.mjs', import.meta.url), 'utf8'),
  ]);
  for (const source of [backfill, reconcile]) {
    assert.doesNotMatch(source, /upload-artifact|writeFileSync|appendFileSync/);
    assert.doesNotMatch(source, /sample_excerpt|proposal_excerpt|location_excerpt/);
    assert.doesNotMatch(source, /console\.(log|error)\([^)]*(proposal|location|applicant|reference)/);
  }
  assert.match(lib, /insert into worker_jobs/);
  assert.match(lib, /select cursor from worker_jobs/);
  assert.match(lib, /worker_jobs/);
  assert.match(backfill, /ignoreDuplicates:\s*true/);
  assert.match(backfill, /--limit=0 processes the entire dataset/);
  assert.match(reconcile, /verifyPresentationRelease/);
  assert.match(reconcile, /publication_release_sha/);
  assert.match(reconcile, /planning_revalidation_queue/);
  assert.doesNotMatch(reconcile, /option.*include-strong-inferred/);
});

test('worker job cursor helpers use existing worker_jobs table', async () => {
  const worker = createFakeWorker();
  assert.equal(await loadWorkerCursor(worker, 'job-key'), null);
  const lib = await import('../src/planning-development-links-lib.mjs');
  await lib.saveWorkerCursor(worker, 'job-key', {
    cursor: { version: 1, completed: false, afterId: uuid(1) },
    status: 'running',
    startedAt: '2026-12-24T00:00:00.000Z',
  });
  const loaded = await loadWorkerCursor(worker, 'job-key');
  assert.equal(loaded.version, 1);
  assert.equal(loaded.completed, false);
  assert.equal(worker.calls.some((call) => call.startsWith('insert into')), true);
});
