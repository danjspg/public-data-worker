import { appendFile } from 'node:fs/promises';
import { DATASETS, resolveDataset } from './config.mjs';
import { runIngest } from './ingest.mjs';
import { probeDatasets, runRefresh } from './refresh.mjs';
import { enrichGeometry, enrichPoint } from './enrich.mjs';
import { buildStatusReport, renderStatusMarkdown } from './status.mjs';
import { createWorkerClient, redactError, runMigrations, storageSummary, syncDatasetRegistry } from './store.mjs';

export function parseArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (const token of argv) {
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq === -1) args[token.slice(2)] = true;
    else args[token.slice(2, eq)] = token.slice(eq + 1);
  }
  return args;
}

async function appendStepSummary(markdown) {
  if (!markdown) return;
  const target = process.env.GITHUB_STEP_SUMMARY;
  if (target) {
    try { await appendFile(target, `${markdown}\n`); } catch { /* non-fatal */ }
  }
}

function compactSummary(command, payload) {
  const lines = [`### National geo ${command}`, ''];
  if (Array.isArray(payload.results)) {
    lines.push('| Dataset | Status | Source count | Accepted | Rejected | Repaired | Duplicates | Runtime (s) |');
    lines.push('|---|---|---:|---:|---:|---:|---:|---:|');
    for (const r of payload.results) {
      const cells = [
        r.dataset_id,
        r.status || (r.relation ? r.relation : ''),
        r.source_count ?? r.source_feature_count ?? r.features_downloaded ?? '',
        r.features_accepted ?? r.accepted_count ?? '',
        r.features_rejected ?? r.rejected_count ?? '',
        r.features_repaired ?? r.repaired_count ?? '',
        r.duplicate_features ?? r.duplicate_count ?? '',
        r.runtime_ms != null ? (r.runtime_ms / 1000).toFixed(1) : '',
      ];
      lines.push(`| ${cells.join(' | ')} |`);
      if (r.error) lines.push(`| ${r.dataset_id} | error: ${String(r.error).replace(/\|/g, '/').slice(0, 160)} | | | | | | |`);
    }
  }
  if (payload.failures !== undefined) {
    lines.push('', `Failures: **${payload.failures}**`);
  }
  return `${lines.join('\n')}\n`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const command = args.command || 'status';
  const datasetSelector = args.dataset || 'all';
  const mode = args.mode || 'preview';
  const limit = Number(args.limit || 0) || 0;
  const restart = args.restart === true || args.restart === 'true';
  const force = args.force === true || args.force === 'true';
  const nearbyRadiusM = Number(args['nearby-radius'] || 300);

  if (command === 'preview' || command === 'probe') {
    const datasets = resolveDataset(datasetSelector);
    const payload = command === 'probe'
      ? await probeDatasets({ datasets, log: console.log })
      : await runIngest({ datasets, mode: 'preview', limit: limit || 5, log: console.log });
    console.log(JSON.stringify(payload, null, 2));
    await appendStepSummary(compactSummary(command, payload));
    process.exitCode = payload.failures ? 1 : 0;
    return;
  }

  const client = createWorkerClient();
  await client.connect();
  try {
    if (command === 'migrate') {
      const files = await runMigrations(client, { log: console.log });
      await syncDatasetRegistry(client, DATASETS);
      const storage = await storageSummary(client);
      console.log(JSON.stringify({ command: 'migrate', files, datasets: DATASETS.length, storage }, null, 2));
      await appendStepSummary(`### National geo migration\n\nApplied ${files.length} SQL file(s); registry datasets: ${DATASETS.length}; database size: ${storage.database_size}.\n`);
      return;
    }
    if (command !== 'status' && command !== 'enrich') {
      const schema = await client.query("select to_regclass('geo.datasets') as table_name");
      if (!schema.rows[0]?.table_name) throw new Error('geo_schema_not_initialised: run command=migrate first');
    }
    if (command === 'ingest' || command === 'refresh') {
      const datasets = resolveDataset(datasetSelector);
      const payload = command === 'ingest'
        ? await runIngest({ datasets, mode, limit, restart, log: console.log, client })
        : await runRefresh({ datasets, force, log: console.log, client });
      console.log(JSON.stringify(payload, null, 2));
      await appendStepSummary(compactSummary(command, payload));
      process.exitCode = payload.failures ? 1 : 0;
      return;
    }
    if (command === 'status') {
      const schema = await client.query("select to_regclass('geo.datasets') as table_name");
      if (!schema.rows[0]?.table_name) {
        console.log(JSON.stringify({ command: 'status', initialised: false }, null, 2));
        await appendStepSummary('### National geo status\n\nStaging schema `geo` is not initialised yet.\n');
        return;
      }
      await syncDatasetRegistry(client, DATASETS);
      const report = await buildStatusReport(client);
      const markdown = renderStatusMarkdown(report);
      console.log(markdown);
      await appendStepSummary(markdown);
      if (args.json === 'true') console.log(JSON.stringify(report, null, 2));
      return;
    }
    if (command === 'cleanup') {
      const { rows: removed } = await client.query(`
        with doomed as (
          delete from geo.snapshots
          where status in ('staging', 'failed')
            and snapshot_id not in (select current_snapshot_id from geo.datasets where current_snapshot_id is not null)
          returning snapshot_id, dataset_id
        ) select count(*)::int as removed from doomed
      `);
      const { rowCount: supersededFeatures } = await client.query(`
        delete from geo.features where snapshot_id in (select snapshot_id from geo.snapshots where status = 'superseded')
      `);
      // Storage-pressure compaction for the verified 1 GB Neon project limit:
      // drop the unused simplified-display index/copies, trim non-essential
      // long attribute strings and keep 128-bit per-feature hashes.
      await client.query('drop index if exists geo.geo_features_simple_idx');
      await client.query('update geo.features set geom_simple = null where geom_simple is not null');
      await client.query("update geo.features set attributes = attributes - 'WEBSITE_LINK' - 'SURVEY' - 'CSI' where dataset_id = 'niah_buildings'");
      await client.query("update geo.features set attributes = attributes - 'WEBSITE_LINK' where dataset_id = 'smr_sites'");
      await client.query('update geo.features set geom_hash = left(geom_hash, 32), feature_hash = left(feature_hash, 32) where length(geom_hash) > 32 or length(feature_hash) > 32');
      await client.query('vacuum (analyze) geo.features').catch(() => {});
      await client.query('vacuum (analyze) geo.snapshots').catch(() => {});
      const storage = await storageSummary(client).catch(() => null);
      console.log(JSON.stringify({
        command: 'cleanup',
        removed_snapshots: removed[0]?.removed || 0,
        removed_superseded_features: supersededFeatures || 0,
        storage,
      }, null, 2));
      return;
    }
    if (command === 'enrich') {
      const schema = await client.query("select to_regclass('geo.datasets') as table_name");
      if (!schema.rows[0]?.table_name) throw new Error('geo_schema_not_initialised: run command=migrate first');
      const datasets = args.dataset && args.dataset !== 'all' ? args.dataset.split(',').map((s) => s.trim()).filter(Boolean) : null;
      let payload;
      if (args.geojson) {
        const geometry = JSON.parse(args.geojson);
        payload = await enrichGeometry(client, { geometry, srid: Number(args.srid || 4326), datasets, nearbyRadiusM });
      } else {
        payload = await enrichPoint(client, { latitude: Number(args.lat), longitude: Number(args.lon), datasets, nearbyRadiusM });
      }
      console.log(JSON.stringify(payload, null, 2));
      const summaryLines = ['### National geo enrichment check', '', '| Dataset | Relation | Matches | Nearest (m) | Overlap % | Snapshot |', '|---|---|---:|---:|---:|---|'];
      for (const r of payload.results) {
        summaryLines.push(`| ${r.dataset_id} | ${r.relation} | ${r.match_count} | ${r.nearest_distance_m ?? ''} | ${r.overlap_percent ?? ''} | ${r.snapshot?.source_version || r.reason || ''} |`);
      }
      await appendStepSummary(`${summaryLines.join('\n')}\n`);
      return;
    }
    throw new Error(`Unknown command: ${command}`);
  } catch (error) {
    console.error(`National geo operator failed: ${redactError(error)}`);
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => {});
  }
}

main().catch((error) => {
  console.error(`National geo operator failed: ${redactError(error)}`);
  process.exit(1);
});
