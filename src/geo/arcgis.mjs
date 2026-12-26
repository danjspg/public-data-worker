import { sourceFingerprint } from './geometry.mjs';

const RETRYABLE_HTTP = new Set([304, 408, 425, 429, 500, 502, 503, 504]);
const RETRYABLE_ARCGIS_CODES = new Set([429, 498, 503, 504]);
// ArcGIS Online occasionally returns HTTP 400 with these messages for valid
// paginated queries during upstream load; retrying the identical request is safe.
const TRANSIENT_ARCGIS_400_MESSAGE = /^(invalid url|cannot perform query\. invalid query parameters\.)$/i;

export class ArcGisError extends Error {
  constructor(message, { status = null, code = null, retryable = false, url = null } = {}) {
    super(message);
    this.name = 'ArcGisError';
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.url = url;
  }
}

export const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function buildRequestUrl(base, params = {}) {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    url.searchParams.set(key, String(value));
  }
  return url.toString();
}

export function retryAfterMs(headerValue) {
  if (!headerValue) return null;
  const seconds = Number(headerValue);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(30_000, Math.round(seconds * 1000));
  const date = Date.parse(headerValue);
  if (Number.isFinite(date)) return Math.min(30_000, Math.max(0, date - Date.now()));
  return null;
}

export class ArcGisClient {
  constructor({
    fetchImpl = globalThis.fetch,
    sleep = defaultSleep,
    maxAttempts = 8,
    baseDelayMs = 750,
    timeoutMs = 90_000,
    pageDelayMs = 150,
    log = () => {},
    now = () => Date.now(),
  } = {}) {
    this.fetchImpl = fetchImpl;
    this.sleep = sleep;
    this.maxAttempts = Math.max(1, maxAttempts);
    this.baseDelayMs = baseDelayMs;
    this.timeoutMs = timeoutMs;
    this.pageDelayMs = pageDelayMs;
    this.log = log;
    this.now = now;
    this.requestCount = 0;
  }

  async requestJson(url, { allowServerError = false } = {}) {
    let lastError = null;
    for (let attempt = 1; attempt <= this.maxAttempts; attempt += 1) {
      this.requestCount += 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      try {
        const response = await this.fetchImpl(url, {
          headers: { accept: 'application/json', 'cache-control': 'no-cache', 'user-agent': 'openlist-national-geo/1.0' },
          cache: 'no-store',
          signal: controller.signal,
        });
        const text = await response.text();
        let payload = null;
        try { payload = text ? JSON.parse(text) : null; } catch { payload = null; }
        if (!response.ok) {
          const retryable = RETRYABLE_HTTP.has(response.status);
          lastError = new ArcGisError(`arcgis_http_${response.status}`, { status: response.status, code: response.status, retryable, url });
          if (!retryable) throw lastError;
          const wait = retryAfterMs(response.headers?.get?.('retry-after')) ?? this.backoffMs(attempt);
          if (attempt < this.maxAttempts) { await this.sleep(wait); continue; }
          throw lastError;
        }
        if (!payload || typeof payload !== 'object') {
          lastError = new ArcGisError('arcgis_non_json_response', { status: response.status, retryable: true, url });
          if (attempt < this.maxAttempts) { await this.sleep(this.backoffMs(attempt)); continue; }
          throw lastError;
        }
        if (payload.error) {
          const code = Number(payload.error.code);
          const arcgisMessage = String(payload.error.message || '').trim();
          const retryable = RETRYABLE_ARCGIS_CODES.has(code)
            || (code === 400 && TRANSIENT_ARCGIS_400_MESSAGE.test(arcgisMessage));
          lastError = new ArcGisError(`arcgis_error_${code || 'unknown'}: ${arcgisMessage.slice(0, 180)}`, { status: response.status, code, retryable, url });
          if (!retryable) throw lastError;
          if (attempt < this.maxAttempts) { await this.sleep(this.backoffMs(attempt)); continue; }
          throw lastError;
        }
        return payload;
      } catch (error) {
        if (error instanceof ArcGisError) {
          if (!error.retryable) throw error;
          lastError = error;
        } else {
          const reason = error?.name === 'AbortError' ? 'timeout' : (error?.message || 'fetch_error');
          lastError = new ArcGisError(`arcgis_transport: ${String(reason).slice(0, 120)}`, { retryable: true, url });
        }
        if (attempt < this.maxAttempts) { await this.sleep(this.backoffMs(attempt)); continue; }
        throw lastError;
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastError || new ArcGisError('arcgis_request_failed', { retryable: false, url });
  }

  backoffMs(attempt) {
    const exponential = this.baseDelayMs * (2 ** (attempt - 1));
    const jitter = Math.floor(Math.random() * Math.min(500, this.baseDelayMs));
    return Math.min(30_000, exponential + jitter);
  }

  async serviceMetadata(serviceUrl) {
    return this.requestJson(buildRequestUrl(serviceUrl, { f: 'json' }));
  }

  async layerMetadata(layerUrl) {
    return this.requestJson(buildRequestUrl(layerUrl, { f: 'json' }));
  }

  async resolveLayer(dataset) {
    const serviceUrl = String(dataset.serviceUrl).replace(/\/$/, '');
    let layerId = dataset.layerId;
    let serviceMeta = null;
    if (layerId === null || layerId === undefined) {
      serviceMeta = await this.serviceMetadata(serviceUrl);
      const layers = Array.isArray(serviceMeta.layers) ? serviceMeta.layers : [];
      const preferred = layers.find((layer) => geometryKindMatches(layer.geometryType, dataset.geometryKind)) || layers[0];
      if (!preferred) throw new ArcGisError('arcgis_no_layers', { url: serviceUrl });
      layerId = preferred.id;
    }
    const layerUrl = `${serviceUrl}/${layerId}`;
    const layerMeta = await this.layerMetadata(layerUrl);
    if (!serviceMeta) {
      try { serviceMeta = await this.serviceMetadata(serviceUrl); } catch { serviceMeta = null; }
    }
    return { serviceUrl, layerId, layerUrl, layerMeta, serviceMeta };
  }

  async count(layerUrl) {
    const payload = await this.requestJson(buildRequestUrl(`${layerUrl}/query`, {
      where: '1=1', returnCountOnly: 'true', f: 'json',
    }));
    const count = Number(payload.count);
    if (!Number.isFinite(count)) throw new ArcGisError('arcgis_count_missing', { url: layerUrl });
    return count;
  }

  async maxObjectId(layerUrl, oidField = 'OBJECTID') {
    try {
      const payload = await this.requestJson(buildRequestUrl(`${layerUrl}/query`, {
        where: '1=1', outFields: oidField, returnGeometry: 'false', orderByFields: `${oidField} DESC`, resultRecordCount: 1, f: 'json',
      }));
      const value = payload.features?.[0]?.attributes?.[oidField];
      return value === undefined || value === null ? null : String(value);
    } catch {
      return null;
    }
  }

  async sourceVersion(dataset) {
    const resolved = await this.resolveLayer(dataset);
    const count = await this.count(resolved.layerUrl);
    const oidField = resolved.layerMeta?.objectIdField
      || (resolved.layerMeta?.fields || []).find((field) => String(field.type || '').toLowerCase().endsWith('oid'))?.name
      || dataset.oidField || 'OBJECTID';
    let maxObjectId = null;
    const hasEditingInfo = resolved.layerMeta?.editingInfo && typeof resolved.layerMeta.editingInfo === 'object';
    if (!hasEditingInfo) maxObjectId = await this.maxObjectId(resolved.layerUrl, oidField);
    const { payload, fingerprint } = sourceFingerprint({
      layerName: resolved.layerMeta?.name || dataset.title,
      editingInfo: resolved.layerMeta?.editingInfo || null,
      count,
      maxObjectId,
    });
    const dataLastEditDate = resolved.layerMeta?.editingInfo?.dataLastEditDate ?? resolved.layerMeta?.editingInfo?.lastEditDate ?? null;
    const sourceVersion = [
      resolved.layerMeta?.name || dataset.title,
      dataLastEditDate ? new Date(Number(dataLastEditDate)).toISOString() : null,
    ].filter(Boolean).join(' @ ');
    return { ...resolved, count, maxObjectId, oidField, fingerprint, fingerprintPayload: payload, sourceVersion };
  }

  async queryPage(layerUrl, { offset = 0, count = 1000, oidField = 'OBJECTID' } = {}) {
    const params = {
      where: '1=1',
      outFields: '*',
      returnGeometry: 'true',
      returnZ: 'false',
      returnM: 'false',
      outSR: undefined,
      orderByFields: `${oidField} ASC`,
      resultOffset: offset,
      resultRecordCount: count,
      f: 'json',
    };
    const payload = await this.requestJson(buildRequestUrl(`${layerUrl}/query`, params));
    const features = Array.isArray(payload.features) ? payload.features : [];
    if (features.length && offset > 0 && this.pageDelayMs > 0) await this.sleep(this.pageDelayMs);
    return { features, exceededTransferLimit: Boolean(payload.exceededTransferLimit) };
  }
}

export function geometryKindMatches(arcgisGeometryType, geometryKind) {
  const value = String(arcgisGeometryType || '').toLowerCase();
  if (geometryKind === 'point') return value.includes('point');
  if (geometryKind === 'line') return value.includes('line');
  if (geometryKind === 'polygon') return value.includes('polygon') || value.includes('area');
  return true;
}

export function classifyGeojsonGeometry(geometry) {
  if (!geometry) return null;
  if (geometry.type === 'Point' || geometry.type === 'MultiPoint') return 'point';
  if (geometry.type === 'LineString' || geometry.type === 'MultiLineString') return 'line';
  if (geometry.type === 'Polygon' || geometry.type === 'MultiPolygon') return 'polygon';
  return null;
}
