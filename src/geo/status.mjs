import { storageSummary } from './store.mjs';

export async function buildStatusReport(client) {
  const { rows: datasets } = await client.query(`
    select dataset_id, title, publisher, priority, category_group, licence, licence_status, coverage, coverage_notes,
           enabled, status, refresh_cadence_days, refresh_policy, last_checked_at, last_check_status, last_changed_at,
           last_success_at, next_check_at, snapshot_id, source_version, snapshot_completed_at, accepted_count,
           rejected_count, repaired_count, duplicate_count, storage_bytes, freshness_days
    from geo.dataset_status
    order by
      case priority when 'P0' then 0 when 'P1' then 1 when 'P2' then 2 else 3 end,
      enabled desc, category_group, dataset_id
  `);
  const { rows: runs } = await client.query(`
    select run_id, dataset_id, run_type, status, snapshot_id, started_at, completed_at, runtime_ms, summary, error
    from geo.runs order by run_id desc limit 20
  `);
  const { rows: geoRelations } = await client.query(`
    select n.nspname as schema_name, c.relname as relation_name,
           pg_size_pretty(pg_total_relation_size(c.oid)) as total_size,
           pg_total_relation_size(c.oid) as total_bytes
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='geo' and c.relkind in ('r','m','p')
    order by pg_total_relation_size(c.oid) desc
  `);
  const { rows: quarantine } = await client.query(`
    select dataset_id, reason, count(*)::int as quarantined, max(created_at) as latest_at
    from geo.quarantine group by dataset_id, reason order by dataset_id, quarantined desc
  `);
  const { rows: featureSizes } = await client.query(`
    select dataset_id,
      count(*)::int as features,
      sum(pg_column_size(geom))::bigint as geom_bytes,
      coalesce(sum(pg_column_size(geom_simple)),0)::bigint as geom_simple_bytes,
      coalesce(sum(pg_column_size(attributes)),0)::bigint as attributes_bytes,
      coalesce(sum(pg_column_size(feature_key) + coalesce(pg_column_size(name),0) + coalesce(pg_column_size(category),0) + pg_column_size(geom_hash) + pg_column_size(feature_hash)),0)::bigint as other_bytes
    from geo.features group by dataset_id order by pg_total_relation_size('geo.features') desc, dataset_id
  `);
  const storage = await storageSummary(client);
  return { generatedAt: new Date().toISOString(), storage, geoRelations, datasets, runs, quarantine, featureSizes };
}

export function renderStatusMarkdown(report) {
  const lines = [];
  lines.push('## National geographic staging status');
  lines.push('');
  lines.push(`Generated: ${report.generatedAt}`);
  lines.push(`Worker database size: ${report.storage.database_size}; geo.features total: ${report.storage.features_total_size}; staged features: ${report.storage.staged_features}.`);
  lines.push('');
  lines.push('| Dataset | Priority | Status | Licence | Coverage | Features | Rejected | Repaired | Duplicates | Freshness (days) | Source version |');
  lines.push('|---|---|---|---|---|---:|---:|---:|---:|---:|---|');
  for (const d of report.datasets) {
    const cells = [
      d.dataset_id, d.priority, d.enabled ? (d.status || 'active') : (d.status || 'disabled'),
      d.licence, d.coverage,
      d.accepted_count ?? '', d.rejected_count ?? '', d.repaired_count ?? '', d.duplicate_count ?? '', d.freshness_days ?? '',
      d.source_version || '',
    ].map((value) => String(value ?? '').replace(/\|/g, '/').replace(/\n/g, ' '));
    lines.push(`| ${cells.join(' | ')} |`);
  }
  lines.push('');
  if (report.featureSizes?.length) {
    lines.push('### Feature column sizes (logical bytes)');
    lines.push('');
    lines.push('| Dataset | Features | Geometry | Simplified display | Attributes | Other |');
    lines.push('|---|---:|---:|---:|---:|---:|');
    for (const f of report.featureSizes) {
      const mb = (value) => `${(Number(value || 0) / 1048576).toFixed(1)} MB`;
      lines.push(`| ${f.dataset_id} | ${f.features} | ${mb(f.geom_bytes)} | ${mb(f.geom_simple_bytes)} | ${mb(f.attributes_bytes)} | ${mb(f.other_bytes)} |`);
    }
    lines.push('');
  }
  if (report.quarantine?.length) {
    lines.push('### Quarantined records (current snapshots)');
    lines.push('');
    lines.push('| Dataset | Reason | Records |');
    lines.push('|---|---|---:|');
    for (const q of report.quarantine) lines.push(`| ${q.dataset_id} | ${String(q.reason).replace(/\|/g, '/')} | ${q.quarantined} |`);
    lines.push('');
  }
  lines.push('### Recent runs');
  lines.push('');
  lines.push('| Run | Dataset | Type | Status | Started | Runtime (s) | Summary |');
  lines.push('|---:|---|---|---|---|---:|---|');
  for (const run of report.runs) {
    const summary = JSON.stringify(run.summary || {}).slice(0, 220).replace(/\|/g, '/');
    lines.push(`| ${run.run_id} | ${run.dataset_id || ''} | ${run.run_type} | ${run.status} | ${run.started_at?.toISOString?.() || run.started_at || ''} | ${run.runtime_ms != null ? Math.round(run.runtime_ms / 1000) : ''} | ${summary} |`);
  }
  return `${lines.join('\n')}\n`;
}
