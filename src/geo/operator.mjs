import { appendFile } from 'node:fs/promises';
import { DATASETS, resolveDataset } from './config.mjs';
import { runIngest } from './ingest.mjs';
import { probeDatasets, runRefresh } from './refresh.mjs';
import { enrichGeometry, enrichPoint } from './enrich.mjs';
import { buildStatusReport, renderStatusMarkdown } from './status.mjs';
import {
  RECLAIM_CONFIRMATION,
  collectGeoManifest,
  collectStorageReport,
  reclaimDecision,
  reclaimGeoSchema,
} from './recovery.mjs';
import { assertEphemeralWorkspace } from './ephemeral-guard.mjs';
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
  if (command === 'reclaim' && !(args.confirm || process.env.GEO_RECLAIM_CONFIRMATION)) {
    // Validate confirmation locally before opening a database connection.
    throw new Error(`reclaim_confirmation_required: pass confirmation exactly "${RECLAIM_CONFIRMATION}"`);
  }

  const client = createWorkerClient();
  await client.connect();
  try {
    if (command === 'migrate') {
      assertEphemeralWorkspace({ operation: 'geo schema migration' });
      const files = await runMigrations(client, { log: console.log });
      await syncDatasetRegistry(client, DATASETS);
      const storage = await storageSummary(client);
      console.log(JSON.stringify({ command: 'migrate', files, datasets: DATASETS.length, storage }, null, 2));
      await appendStepSummary(`### National geo migration\n\nApplied ${files.length} SQL file(s); registry datasets: ${DATASETS.length}; database size: ${storage.database_size}.\n`);
      return;
    }
    if (['ingest', 'refresh', 'cleanup', 'reset-geo'].includes(command)) {
      const schema = await client.query("select to_regclass('geo.datasets') as table_name");
      if (!schema.rows[0]?.table_name) throw new Error('geo_schema_not_initialised: run command=migrate first');
    }
    if (command === 'storage-report') {
      const report = await collectStorageReport(client);
      console.log('GEO_STORAGE_JSON_BEGIN');
      console.log(JSON.stringify(report, null, 2));
      console.log('GEO_STORAGE_JSON_END');
      await appendStepSummary([
        '### Worker storage report', '',
        `Database size: **${report.database.database_size}** (${report.database.database_bytes} bytes).`,
        `PostGIS installed: **${report.dependencies.postgis_present}**; geo schema present: **${report.dependencies.geo_schema_exists}**.`,
        `Protected non-geo relations: **${report.protected.summary.relation_count}** (${report.protected.summary.table_count} tables, ${report.protected.summary.total_bytes} bytes).`,
        '',
      ].join('\n'));
      return;
    }
    if (command === 'preflight') {
      const report = await collectStorageReport(client);
      const manifest = await collectGeoManifest(client);
      const decision = reclaimDecision(report.dependencies);
      const payload = {
        command: 'preflight',
        generated_at: report.generated_at,
        database: report.database,
        schemas: report.schemas,
        extensions: report.extensions,
        dependencies: report.dependencies,
        decision,
        protected: report.protected,
        top_relations: report.top_relations,
        geo_manifest_summary: {
          initialised: manifest.initialised,
          dataset_count: manifest.datasets?.length ?? 0,
          snapshot_count: manifest.snapshots?.length ?? 0,
          run_count: manifest.runs?.length ?? 0,
          enrichment_results_rows: manifest.enrichment_results_rows ?? 0,
          worker_job_checkpoints: manifest.worker_job_checkpoints?.map((row) => row.job_key) ?? [],
        },
      };
      console.log('GEO_PREFLIGHT_JSON_BEGIN');
      console.log(JSON.stringify(payload, null, 2));
      console.log('GEO_PREFLIGHT_JSON_END');
      await appendStepSummary([
        '### Worker geo storage preflight', '',
        `Database size: **${report.database.database_size}**; safe to reclaim geo staging: **${decision.allowed}**.`,
        `Geo schema present: **${report.dependencies.geo_schema_exists}**; PostGIS present: **${report.dependencies.postgis_present}**; drop PostGIS: **${decision.drop_postgis}**.`,
        `External geo dependents: **${report.dependencies.geo_external_dependents.length}**; external PostGIS dependents: **${report.dependencies.postgis_external_dependents.length}**.`,
        `Protected non-geo tables: **${report.protected.summary.table_count}** (${report.protected.summary.total_bytes} bytes).`,
        '',
      ].join('\n'));
      return;
    }
    if (command === 'manifest') {
      const payload = await collectGeoManifest(client);
      console.log('GEO_MANIFEST_JSON_BEGIN');
      console.log(JSON.stringify(payload, null, 2));
      console.log('GEO_MANIFEST_JSON_END');
      await appendStepSummary([
        '### Worker geo manifest', '',
        `Initialised: **${payload.initialised}**; datasets: ${payload.datasets?.length ?? 0}; snapshots: ${payload.snapshots?.length ?? 0}; runs: ${payload.runs?.length ?? 0}; persisted enrichment rows: ${payload.enrichment_results_rows ?? 0}.`,
        '',
      ].join('\n'));
      return;
    }
    if (command === 'reclaim') {
      const confirmation = args.confirm || process.env.GEO_RECLAIM_CONFIRMATION || null;
      const payload = await reclaimGeoSchema(client, {
        confirmation,
        log: (message) => console.log(message),
      });
      console.log('GEO_RECLAIM_JSON_BEGIN');
      console.log(JSON.stringify(payload, null, 2));
      console.log('GEO_RECLAIM_JSON_END');
      await appendStepSummary([
        '### Worker geo storage reclaim', '',
        `Database size: **${payload.verification.database_size_before}** -> **${payload.verification.database_size_after}** (${payload.verification.database_bytes_reclaimed} bytes reclaimed).`,
        `Protected operational objects preserved: **${payload.verification.protected_objects_preserved}**.`,
        `Geo schema present after: **${payload.verification.geo_schema_present_after}**; PostGIS present after: **${payload.verification.postgis_present_after}**.`,
        '',
      ].join('\n'));
      if (!payload.verification.protected_objects_preserved) process.exitCode = 1;
      return;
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
      const report = await buildStatusReport(client);
      const markdown = renderStatusMarkdown(report);
      console.log(markdown);
      await appendStepSummary(markdown);
      if (args.json === 'true') console.log(JSON.stringify(report, null, 2));
      return;
    }
    if (command === 'reset-geo') {
      assertEphemeralWorkspace({ operation: 'geo staging reset' });
      // Destructive staging reset (geo schema only). Used only to recover from
      // an exhausted worker database project-size limit before re-ingesting a
      // leaner staging configuration. No public/worker tables are touched.
      await client.query('begin');
      await client.query('truncate table geo.quarantine, geo.features, geo.snapshots, geo.runs restart identity');
      await client.query(`
        update geo.datasets set current_snapshot_id = null, last_checked_at = null, last_check_status = null,
          last_changed_at = null, last_success_at = null, last_source_fingerprint = null, next_check_at = null,
          status = case when enabled then 'active' else status end, updated_at = now()
      `);
      await client.query("delete from worker_jobs where job_key like 'geo:ingest:%'");
      await client.query('commit');
      const storage = await storageSummary(client).catch(() => null);
      console.log(JSON.stringify({ command: 'reset-geo', storage }, null, 2));
      return;
    }
    if (command === 'cleanup') {
      assertEphemeralWorkspace({ operation: 'geo staging cleanup' });
      const report = { command: 'cleanup', steps: [] };
      const steps = [
        ['delete_failed_and_staging_snapshots', `
          with doomed as (
            delete from geo.snapshots
            where status in ('staging', 'failed')
              and snapshot_id not in (select current_snapshot_id from geo.datasets where current_snapshot_id is not null)
            returning snapshot_id
          ) select count(*)::int as removed from doomed
        `],
        ['drop_extra_indexes', 'drop index if exists geo.geo_features_category_idx; drop index if exists geo.geo_features_hash_idx; drop index if exists geo.geo_features_dataset_idx'],
        ['drop_simple_index', 'drop index if exists geo.geo_features_simple_idx'],
        ['clear_simple_geometries', 'update geo.features set geom_simple = null where geom_simple is not null'],
        ['trim_niah_attributes', "update geo.features set attributes = attributes - 'WEBSITE_LINK' - 'SURVEY' - 'CSI' where dataset_id = 'niah_buildings'"],
        ['trim_smr_attributes', "update geo.features set attributes = attributes - 'WEBSITE_LINK' where dataset_id = 'smr_sites'"],
        ['shorten_hashes', 'update geo.features set geom_hash = left(geom_hash, 32), feature_hash = left(feature_hash, 32) where length(geom_hash) > 32 or length(feature_hash) > 32'],
      ];
      for (const [name, sql] of steps) {
        try {
          const result = await client.query(sql);
          report.steps.push({ name, rowCount: result.rowCount ?? null });
        } catch (error) {
          report.steps.push({ name, error: redactError(error) });
        }
      }
      await client.query('vacuum (analyze) geo.features').catch(() => {});
      await client.query('vacuum (analyze) geo.snapshots').catch(() => {});
      report.storage = await storageSummary(client).catch(() => null);
      console.log(JSON.stringify(report, null, 2));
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
