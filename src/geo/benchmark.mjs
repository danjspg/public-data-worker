// Official-source on-demand downloads vs compressed snapshot formats.
// Produces machine-readable benchmark evidence; never writes production data.
import { createBrotliCompress, createGzip, constants as zlibConstants } from 'node:zlib';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { ArcGisClient } from './arcgis.mjs';
import { createSource } from './sources.mjs';
import { DATASETS, resolveDataset } from './config.mjs';
import { createWorkerClient, redactError } from './store.mjs';

function countStream() {
  let bytes = 0;
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      bytes += chunk.length;
      callback();
    },
  });
  stream.on('finish', () => { stream.bytes = bytes; });
  return stream;
}

async function compressBuffer(buffer, kind) {
  return new Promise((resolve, reject) => {
    const sink = countStream();
    const compressor = kind === 'brotli'
      ? createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
      : createGzip({ level: 6 });
    compressor.on('error', reject);
    sink.on('finish', () => resolve(sink.bytes));
    compressor.pipe(sink);
    compressor.end(buffer);
  });
}

export async function benchmarkFingerprintChecks({ datasets = DATASETS.filter((d) => d.enabled) } = {}) {
  const results = [];
  for (const dataset of datasets) {
    const started = Date.now();
    try {
      const source = createSource(dataset);
      const version = await source.version();
      results.push({
        dataset_id: dataset.id,
        ok: true,
        count: version.count,
        source_version: version.sourceVersion || null,
        fingerprint: version.fingerprint,
        runtime_ms: Date.now() - started,
      });
    } catch (error) {
      results.push({ dataset_id: dataset.id, ok: false, error: redactError(error), runtime_ms: Date.now() - started });
    }
  }
  return results;
}

export async function benchmarkOfficialSamples({ datasets = DATASETS.filter((d) => d.enabled), sampleSize = 40 } = {}) {
  const results = [];
  for (const dataset of datasets) {
    const started = Date.now();
    try {
      const client = new ArcGisClient({ pageDelayMs: 0 });
      const source = createSource(dataset, { client });
      const version = await source.version();
      const pageStart = Date.now();
      const page = await source.page(0, Math.min(sampleSize, version.count || sampleSize));
      const pageMs = Date.now() - pageStart;
      const features = page.features || [];
      const raw = Buffer.from(JSON.stringify(features), 'utf8');
      const gzipBytes = await compressBuffer(raw, 'gzip');
      const brotliBytes = await compressBuffer(raw, 'brotli');
      const perFeatureRaw = features.length ? raw.length / features.length : 0;
      const estimatedTotalRaw = Math.round(perFeatureRaw * version.count);
      results.push({
        dataset_id: dataset.id,
        count: version.count,
        sample_features: features.length,
        metadata_requests: 3,
        page_runtime_ms: pageMs,
        features_per_second: pageMs > 0 ? Math.round((features.length / pageMs) * 1000 * 10) / 10 : null,
        sample_raw_bytes: raw.length,
        gzip_bytes: gzipBytes,
        gzip_ratio: raw.length ? Math.round((gzipBytes / raw.length) * 10000) / 10000 : null,
        brotli_bytes: brotliBytes,
        brotli_ratio: raw.length ? Math.round((brotliBytes / raw.length) * 10000) / 10000 : null,
        per_feature_raw_bytes: Math.round(perFeatureRaw),
        estimated_total_raw_bytes: estimatedTotalRaw,
        estimated_total_gzip_bytes: raw.length ? Math.round(estimatedTotalRaw * (gzipBytes / raw.length)) : null,
        estimated_total_brotli_bytes: raw.length ? Math.round(estimatedTotalRaw * (brotliBytes / raw.length)) : null,
        runtime_ms: Date.now() - started,
      });
    } catch (error) {
      results.push({ dataset_id: dataset.id, ok: false, error: redactError(error), runtime_ms: Date.now() - started });
    }
  }
  return results;
}

function snapshotRowToNdjson(row) {
  return `${JSON.stringify({
    k: row.feature_key,
    n: row.name,
    c: row.category,
    a: row.attributes,
    g: row.geom_json || row.geom,
    h: row.geom_hash,
    f: row.feature_hash,
    r: row.repaired ? 1 : 0,
  })}\n`;
}

export async function benchmarkSnapshotExport(client, datasetId, { compression = 'gzip', chunkSize = 5000 } = {}) {
  const snapshotQuery = await client.query(`
    select d.current_snapshot_id as snapshot_id, d.title, s.accepted_count
    from geo.datasets d join geo.snapshots s on s.snapshot_id = d.current_snapshot_id
    where d.dataset_id = $1 and s.status = 'active'
  `, [datasetId]);
  const snapshot = snapshotQuery.rows[0];
  if (!snapshot?.snapshot_id) throw new Error(`active_snapshot_not_found:${datasetId}`);
  const started = Date.now();
  const sink = countStream();
  const compressor = compression === 'none' ? null : compression === 'brotli'
    ? createBrotliCompress({ params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } })
    : createGzip({ level: 6 });
  if (compressor) {
    compressor.on('error', () => {});
    compressor.pipe(sink);
  }
  let rawBytes = 0;
  let features = 0;
  let lastKey = null;
  try {
    while (true) {
      const params = [snapshot.snapshot_id];
      let cursorClause = '';
      if (lastKey !== null) {
        params.push(lastKey);
        cursorClause = 'and feature_key > $2';
      }
      params.push(chunkSize);
      const limitParam = `$${params.length}`;
      const { rows } = await client.query(`
        select feature_key, name, category, attributes, st_asgeojson(st_transform(geom, 4326)) as geom,
               geom_hash, feature_hash, repaired
        from geo.features
        where snapshot_id = $1 ${cursorClause}
        order by feature_key asc
        limit ${limitParam}
      `, params);
      if (!rows.length) break;
      let chunk = '';
      for (const row of rows) chunk += snapshotRowToNdjson(row);
      const buffer = Buffer.from(chunk, 'utf8');
      rawBytes += buffer.length;
      features += rows.length;
      lastKey = rows[rows.length - 1].feature_key;
      if (compressor) {
        if (!compressor.write(buffer)) await new Promise((resolve) => compressor.once('drain', resolve));
      } else {
        sink.write(buffer);
      }
      await client.query('select 1');
    }
    if (compressor) {
      compressor.end();
      await new Promise((resolve) => sink.once('finish', resolve));
    } else {
      sink.end();
      await new Promise((resolve) => sink.once('finish', resolve));
    }
  } catch (error) {
    if (compressor) compressor.destroy();
    throw error;
  }
  const ms = Date.now() - started;
  const compressedBytes = compression === 'none' ? rawBytes : sink.bytes;
  return {
    dataset_id: datasetId,
    source_features: Number(snapshot.accepted_count),
    exported_features: features,
    compression,
    raw_bytes: rawBytes,
    compressed_bytes: compressedBytes,
    ratio: rawBytes ? Math.round((compressedBytes / rawBytes) * 10000) / 10000 : null,
    export_features_per_second: ms > 0 ? Math.round((features / ms) * 1000 * 10) / 10 : null,
    runtime_ms: ms,
  };
}

export function parseBenchmarkArgs(argv = process.argv.slice(2)) {
  const args = {};
  for (const token of argv) {
    if (!token.startsWith('--')) continue;
    const eq = token.indexOf('=');
    if (eq === -1) args[token.slice(2)] = true;
    else args[token.slice(2, eq)] = token.slice(eq + 1);
  }
  return {
    dataset: args.dataset || 'all',
    sampleSize: Math.max(5, Math.min(500, Number(args.samples || 40) || 40)),
    compression: args.compression || 'gzip',
    snapshotDatasets: String(args['snapshot-datasets'] || '').split(',').map((value) => value.trim()).filter(Boolean),
    skipSamples: args['skip-samples'] === true || args['skip-samples'] === 'true',
    skipFingerprints: args['skip-fingerprints'] === true || args['skip-fingerprints'] === 'true',
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const options = parseBenchmarkArgs();
  const datasets = resolveDataset(options.dataset);
  (async () => {
    const payload = { generated_at: new Date().toISOString(), source_count: datasets.length };
    if (!options.skipFingerprints) payload.fingerprint_checks = await benchmarkFingerprintChecks({ datasets });
    if (!options.skipSamples) payload.official_samples = await benchmarkOfficialSamples({ datasets, sampleSize: options.sampleSize });
    if (process.env.GEO_GEOMETRY_DATABASE_URL || process.env.WORKER_DATABASE_URL) {
      const client = createWorkerClient(process.env.GEO_GEOMETRY_DATABASE_URL || process.env.WORKER_DATABASE_URL);
      await client.connect();
      try {
        payload.snapshot_exports = [];
        const active = await client.query(`
          select d.dataset_id
          from geo.datasets d
          join geo.snapshots s on s.snapshot_id = d.current_snapshot_id
          where d.enabled and s.status = 'active'
          order by s.accepted_count asc, d.dataset_id
          limit 2
        `);
        const requestedIds = options.snapshotDatasets.length
          ? options.snapshotDatasets
          : active.rows.map((row) => row.dataset_id);
        const activeIds = new Set(active.rows.map((row) => row.dataset_id));
        const allActive = requestedIds.length && active.rows.length
          ? new Set((await client.query('select dataset_id from geo.datasets where enabled and current_snapshot_id is not null')).rows.map((row) => row.dataset_id))
          : activeIds;
        for (const datasetId of requestedIds) {
          if (!allActive.has(datasetId)) continue;
          try {
            payload.snapshot_exports.push(await benchmarkSnapshotExport(client, datasetId, { compression: options.compression }));
          } catch (error) {
            payload.snapshot_exports.push({ dataset_id: datasetId, ok: false, error: redactError(error) });
          }
        }
      } finally {
        await client.end().catch(() => {});
      }
    }
    console.log('GEO_BENCHMARK_JSON_BEGIN');
    console.log(JSON.stringify(payload, null, 2));
    console.log('GEO_BENCHMARK_JSON_END');
  })().catch((error) => {
    console.error(`National geo benchmark failed: ${redactError(error)}`);
    process.exit(1);
  });
}
