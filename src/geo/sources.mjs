import { ArcGisClient, ArcGisError, defaultSleep } from './arcgis.mjs';
import { sha256Hex } from './geometry.mjs';

// Source adapters. ArcGIS REST feature services are the primary official
// format for the initial staged datasets. Direct GeoJSON is supported for
// publishers that offer a stable machine-readable file; zipped shapefiles or
// GeoPackages can be converted to GeoJSON in the workflow before ingestion
// (see docs/NATIONAL_GEO_ENRICHMENT.md) without changing the core pipeline.

export function createArcgisSource(dataset, { client }) {
  let resolvedLayerUrl = null;
  let versionInfo = null;
  return {
    type: 'arcgis',
    async version() {
      const info = await client.sourceVersion(dataset);
      resolvedLayerUrl = info.layerUrl;
      versionInfo = info;
      return info;
    },
    async page(offset, count) {
      if (!resolvedLayerUrl) throw new Error('arcgis_source_not_initialised');
      return client.queryPage(resolvedLayerUrl, { offset, count, oidField: versionInfo?.oidField || dataset.oidField || 'OBJECTID' });
    },
    details() {
      return versionInfo ? { layerId: versionInfo.layerId, layerName: versionInfo.layerMeta?.name || null, fields: (versionInfo.layerMeta?.fields || []).map((f) => f.name) } : null;
    },
  };
}

export function createGeojsonSource(dataset, { fetchImpl = globalThis.fetch, sleep = defaultSleep, maxAttempts = 3, baseDelayMs = 500, timeoutMs = 60_000 } = {}) {
  let cached = null;
  async function load() {
    if (cached) return cached;
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      try {
        const response = await fetchImpl(dataset.sourceUrl, {
          headers: { accept: 'application/geo+json, application/json', 'user-agent': 'openlist-national-geo/1.0' },
          signal: controller.signal,
        });
        if (!response.ok) {
          const retryable = [408, 425, 429, 500, 502, 503, 504].includes(response.status);
          const error = new ArcGisError(`geojson_http_${response.status}`, { status: response.status, retryable, url: dataset.sourceUrl });
          if (!retryable) throw error;
          lastError = error;
        } else {
          const payload = await response.json();
          const features = Array.isArray(payload?.features) ? payload.features : (payload?.type === 'Feature' ? [payload] : []);
          cached = { features, fingerprint: sha256Hex(JSON.stringify(payload)), sourceVersion: `${dataset.title} @ ${new Date().toISOString().slice(0, 10)}` };
          return cached;
        }
      } catch (error) {
        if (error instanceof ArcGisError && !error.retryable) throw error;
        lastError = error instanceof ArcGisError ? error : new ArcGisError(`geojson_transport: ${String(error?.message || 'fetch_error').slice(0, 120)}`, { retryable: true });
      } finally {
        clearTimeout(timer);
      }
      if (attempt < maxAttempts) await sleep(Math.min(10_000, baseDelayMs * (2 ** (attempt - 1))));
    }
    throw lastError || new ArcGisError('geojson_fetch_failed', { url: dataset.sourceUrl });
  }
  return {
    type: 'geojson',
    async version() {
      const data = await load();
      return { count: data.features.length, fingerprint: data.fingerprint, sourceVersion: data.sourceVersion, layerUrl: dataset.sourceUrl };
    },
    async page(offset, count) {
      const data = await load();
      return { features: data.features.slice(offset, offset + count), exceededTransferLimit: offset + count < data.features.length };
    },
    details() { return { format: 'geojson' }; },
  };
}

export function createSource(dataset, options = {}) {
  if (dataset.sourceType === 'arcgis') {
    return createArcgisSource(dataset, { client: options.client || new ArcGisClient({ fetchImpl: options.fetchImpl, sleep: options.sleep, log: options.log }) });
  }
  if (dataset.sourceType === 'geojson') return createGeojsonSource(dataset, options);
  throw new Error(`Unsupported source type: ${dataset.sourceType}`);
}
