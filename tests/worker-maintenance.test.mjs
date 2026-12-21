import test from 'node:test';
import assert from 'node:assert/strict';
import { collectMaintenance } from '../src/worker-maintenance.mjs';

test('maintenance recovers stale leases and reports actionable pending backlog fields', async () => {
  const calls = [];
  const queues = [{ job_type: 'eplan_active_lifecycle', status: 'pending', count: 20, unapplied: 20, due_now: 8, deferred: 12, never_attempted: 5, retrying: 7, completed_last_24h: 4, oldest_pending_created: '2026-12-19T00:00:00Z', oldest_available: '2026-12-21T00:00:00Z' }];
  const dead = [{ job_type: 'planning_historical_exact', count: 2, oldest: '2026-12-18T00:00:00Z', newest: '2026-12-20T00:00:00Z' }];
  const health = [{ source_key: 'health:eplan:MEATH', state: { consecutive_failures: 12 } }];
  const client = {
    async query(sql, args = []) {
      calls.push({ sql, args });
      if (sql.includes("set status='pending',leased_at=null")) return { rows: [], rowCount: 3 };
      if (sql.includes('group by job_type,status')) return { rows: queues };
      if (sql.includes("like 'dead_letter:%'")) return { rows: dead };
      if (sql.includes("source_key like 'health:%'")) return { rows: health };
      return { rows: [], rowCount: 0 };
    },
  };
  const report = await collectMaintenance(client, 90);
  assert.equal(report.recoveredStaleLeases, 3);
  assert.deepEqual(report.queues, queues);
  assert.deepEqual(report.deadLetters, dead);
  assert.deepEqual(report.sourceHealth, health);
  assert.deepEqual(calls[0].args, ['90']);
  assert.match(calls[0].sql, /leased_at=null/);
  const queueSql = calls.find(({ sql }) => sql.includes('group by job_type,status')).sql;
  for (const field of ['due_now', 'deferred', 'never_attempted', 'retrying', 'completed_last_24h', 'oldest_pending_created', 'oldest_available']) {
    assert.match(queueSql, new RegExp(`as ${field}\\b`));
  }
  assert.match(calls.find(({ sql }) => sql.includes("source_key like 'health:%'")).sql, /consecutive_failures/);
});
