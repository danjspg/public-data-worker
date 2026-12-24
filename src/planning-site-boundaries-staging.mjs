// Representative staging ingestion for planning site boundaries.
//
// Uses existing worker infrastructure: ArcGIS public source -> deterministic
// processing -> isolated staging tables in the worker Postgres database
// (public.boundary_staging_*) with read-only SELECT access to production
// Supabase for matching. It never writes to production Supabase and never
// touches the production boundary tables.
//
// Output is aggregate-only (counts, byte sizes, timings, projections) for
// measuring throughput, geometry sizes, storage and national backfill time.

import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import {
  CORKCITY_APAS_BOUNDARY_SOURCE,
  PLANNING_BOUNDARY_AUTHORITY_CODES,
  PLANNING_SITE_BOUNDARY_SOURCE,
  createApplicationReferenceIndex,
  multiPolygonAreaM2,
} from "./planning-site-boundary.mjs"
import {
  fetchBoundaryAuthorityFreshness,
  fetchBoundaryAuthoritySnapshot,
  fetchBoundaryGeometriesByObjectIds,
} from "./planning-site-boundaries-source.mjs"
import {
  BOUNDARY_GEOMETRY_CHUNK_SIZE,
  BOUNDARY_GEOMETRY_CONCURRENCY,
  buildBoundaryRecord,
  deduplicateBoundaryRecords,
  emptyAuthorityCounters,
  freshnessByAuthority,
  resolveBoundarySource,
} from "./planning-site-boundaries-lib.mjs"
import {
  createProductionSupabase,
  createWorkerClient,
  withBoundedRetry,
} from "./planning-development-links-lib.mjs"

const SOURCE_NATIONAL_TOTALS = Object.freeze({
  [PLANNING_SITE_BOUNDARY_SOURCE]: 515569,
  [CORKCITY_APAS_BOUNDARY_SOURCE]: 29911,
})
const STAGING_TABLES = ["boundary_staging_runs", "boundary_staging_rows", "boundary_staging_quarantine"]
const APPLICATION_PAGE_SIZE = 1000
const INSERT_BATCH_SIZE = 200

function parseArgs(argv) {
  const options = {
    source: PLANNING_SITE_BOUNDARY_SOURCE,
    authorities: [],
    limit: 0,
    chunkSize: BOUNDARY_GEOMETRY_CHUNK_SIZE,
    concurrency: BOUNDARY_GEOMETRY_CONCURRENCY,
    out: "boundary-staging-report.json",
    projectTotal: 0,
    keepRuns: 3,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === "--source") options.source = resolveBoundarySource(argv[++index])
    else if (arg === "--authority") {
      options.authorities.push(...String(argv[++index] ?? "").split(",").map((value) => value.trim().toUpperCase()).filter(Boolean))
    } else if (arg === "--limit") options.limit = Math.max(0, Math.floor(Number(argv[++index]) || 0))
    else if (arg === "--chunk-size") options.chunkSize = Math.min(500, Math.max(1, Math.floor(Number(argv[++index]) || BOUNDARY_GEOMETRY_CHUNK_SIZE)))
    else if (arg === "--concurrency") options.concurrency = Math.min(8, Math.max(1, Math.floor(Number(argv[++index]) || BOUNDARY_GEOMETRY_CONCURRENCY)))
    else if (arg === "--out") options.out = argv[++index]
    else if (arg === "--project-total") options.projectTotal = Math.max(0, Math.floor(Number(argv[++index]) || 0))
    else if (arg === "--help" || arg === "-h") options.help = true
    else throw new Error(`Unknown argument: ${arg}`)
  }
  if (options.source === CORKCITY_APAS_BOUNDARY_SOURCE) {
    if (options.authorities.length && options.authorities.some((code) => code !== "CORKCITY")) throw new Error("corkcity source only covers CORKCITY")
    options.authorities = ["CORKCITY"]
  } else {
    for (const code of options.authorities) {
      if (!PLANNING_BOUNDARY_AUTHORITY_CODES.includes(code)) throw new Error(`Unknown authority code: ${code}`)
    }
    if (!options.authorities.length) options.authorities = [...PLANNING_BOUNDARY_AUTHORITY_CODES]
  }
  options.authorities = [...new Set(options.authorities)]
  return options
}

function percentile(sorted, p) {
  if (!sorted.length) return 0
  return sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p))]
}

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return 0
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

function bytesOf(value) {
  return Buffer.byteLength(JSON.stringify(value ?? null), "utf8")
}

async function fetchApplicationsForAuthority(supabase, authorityCode) {
  const rows = []
  let cursor = null
  for (let page = 0; page < 500; page += 1) {
    const data = await withBoundedRetry(async () => {
      let query = supabase
        .from("planning_applications")
        .select("id,local_authority_code,reference")
        .eq("local_authority_code", authorityCode)
        .order("id", { ascending: true })
        .limit(APPLICATION_PAGE_SIZE)
      if (cursor) query = query.gt("id", cursor)
      const result = await query
      if (result.error) throw result.error
      return result.data ?? []
    })
    rows.push(...data)
    if (data.length < APPLICATION_PAGE_SIZE) break
    cursor = data[data.length - 1].id
  }
  return rows
}

async function ensureStagingTables(worker) {
  await withBoundedRetry(() => worker.query(`
    create table if not exists public.boundary_staging_runs (
      id bigserial primary key,
      started_at timestamptz not null default now(),
      finished_at timestamptz null,
      source text not null,
      authorities text[] not null default '{}',
      chunk_size integer null,
      concurrency integer null,
      stats jsonb null
    )`))
  await withBoundedRetry(() => worker.query(`
    create table if not exists public.boundary_staging_rows (
      run_id bigint not null references public.boundary_staging_runs(id) on delete cascade,
      source text not null,
      source_object_id bigint not null,
      authority_code text not null,
      application_number text null,
      reference_key text null,
      match_status text null,
      match_method text null,
      validation_status text null,
      area_m2 double precision null,
      source_area_value double precision null,
      source_bytes integer not null default 0,
      display_bytes integer not null default 0,
      source_geometry jsonb null,
      display_geometry jsonb null,
      primary key (run_id, source, source_object_id)
    )`))
  await withBoundedRetry(() => worker.query(`
    create table if not exists public.boundary_staging_quarantine (
      run_id bigint not null references public.boundary_staging_runs(id) on delete cascade,
      source text not null,
      source_object_id bigint not null,
      authority_code text null,
      application_number text null,
      reason_code text not null,
      source_bytes integer not null default 0,
      raw_geometry jsonb null,
      primary key (run_id, source, source_object_id, reason_code)
    )`))
  await withBoundedRetry(() => worker.query("create index if not exists boundary_staging_rows_run_idx on public.boundary_staging_rows (run_id)"))
}

async function insertStagingRows(worker, runId, records) {
  let inserted = 0
  for (let offset = 0; offset < records.length; offset += INSERT_BATCH_SIZE) {
    const chunk = records.slice(offset, offset + INSERT_BATCH_SIZE).map((record) => ({
      source: record.source,
      source_object_id: record.source_object_id,
      authority_code: record.authority_code,
      application_number: record.application_number,
      reference_key: record.reference_key,
      match_status: record.match_status,
      match_method: record.match_method,
      validation_status: record.validation_status,
      area_m2: record.area_m2,
      source_area_value: record.source_area_value,
      source_bytes: record.source_bytes,
      display_bytes: record.display_bytes,
      source_geometry: record.source_geometry,
      display_geometry: record.display_geometry,
    }))
    if (!chunk.length) continue
    await withBoundedRetry(() => worker.query(`
      insert into public.boundary_staging_rows (
        run_id, source, source_object_id, authority_code, application_number, reference_key,
        match_status, match_method, validation_status, area_m2, source_area_value,
        source_bytes, display_bytes, source_geometry, display_geometry
      )
      select $1, x.source, x.source_object_id, x.authority_code, x.application_number, x.reference_key,
        x.match_status, x.match_method, x.validation_status, x.area_m2, x.source_area_value,
        x.source_bytes, x.display_bytes, x.source_geometry, x.display_geometry
      from jsonb_to_recordset($2::jsonb) as x(
        source text, source_object_id bigint, authority_code text, application_number text, reference_key text,
        match_status text, match_method text, validation_status text, area_m2 double precision, source_area_value double precision,
        source_bytes integer, display_bytes integer, source_geometry jsonb, display_geometry jsonb
      )`, [runId, JSON.stringify(chunk)]))
    inserted += chunk.length
  }
  return inserted
}

async function insertStagingQuarantine(worker, runId, records) {
  let inserted = 0
  for (let offset = 0; offset < records.length; offset += INSERT_BATCH_SIZE) {
    const chunk = records.slice(offset, offset + INSERT_BATCH_SIZE).map((record) => ({
      source: record.source,
      source_object_id: record.source_object_id,
      authority_code: record.authority_code ?? null,
      application_number: record.application_number ?? null,
      reason_code: record.reason_code,
      source_bytes: bytesOf(record.raw_geometry),
      raw_geometry: record.raw_geometry ?? null,
    }))
    if (!chunk.length) continue
    await withBoundedRetry(() => worker.query(`
      insert into public.boundary_staging_quarantine (
        run_id, source, source_object_id, authority_code, application_number, reason_code, source_bytes, raw_geometry
      )
      select $1, x.source, x.source_object_id, x.authority_code, x.application_number, x.reason_code, x.source_bytes, x.raw_geometry
      from jsonb_to_recordset($2::jsonb) as x(
        source text, source_object_id bigint, authority_code text, application_number text, reason_code text, source_bytes integer, raw_geometry jsonb
      )`, [runId, JSON.stringify(chunk)]))
    inserted += chunk.length
  }
  return inserted
}

function supabaseReadCredential(env) {
  const key = [env.SUPABASE_PREVIEW_READ_KEY, env.NEXT_PUBLIC_SUPABASE_ANON_KEY, env.SUPABASE_SERVICE_ROLE_KEY]
    .map((value) => String(value ?? "").trim())
    .find(Boolean)
  if (!key) throw new Error("Missing read credential (SUPABASE_PREVIEW_READ_KEY / NEXT_PUBLIC_SUPABASE_ANON_KEY / SUPABASE_SERVICE_ROLE_KEY)")
  return key
}

async function main() {
  const options = parseArgs(process.argv.slice(2))
  if (options.help) {
    console.log("Usage: node src/planning-site-boundaries-staging.mjs [--source npad|corkcity] [--authority CODE[,CODE]] [--limit N] [--chunk-size N] [--concurrency N] [--out report.json]")
    return
  }
  const workerUrl = String(process.env.WORKER_DATABASE_URL ?? "").trim()
  const fallbackWorkerUrl = String(process.env.STAGING_FALLBACK_DATABASE_URL ?? "").trim()
  const supabaseUrl = String(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").trim()
  if ((!workerUrl && !fallbackWorkerUrl) || !supabaseUrl) throw new Error("Missing WORKER_DATABASE_URL (or STAGING_FALLBACK_DATABASE_URL) or NEXT_PUBLIC_SUPABASE_URL")
  const supabase = await createProductionSupabase({ supabaseUrl, serviceKey: supabaseReadCredential(process.env) })
  async function connectStagingDatabase(url, label, maxAttempts = 5) {
    let lastError = null
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const candidate = await createWorkerClient(url)
      try {
        await candidate.connect()
        return candidate
      } catch (error) {
        lastError = error
        await candidate.end().catch(() => {})
        const message = String(error?.message ?? error)
        const transient = /cannot allocate memory|could not fork|server login has been failing|too many clients|timeout|econnreset|econnrefused|terminating connection/i.test(message)
        if (!transient || attempt === maxAttempts) break
        console.warn(`${label} connect attempt ${attempt} failed transiently; retrying`)
        await new Promise((resolveWait) => setTimeout(resolveWait, 3000 * attempt))
      }
    }
    throw lastError ?? new Error(`Could not connect to ${label}`)
  }
  let worker = null
  let storageTarget = "worker_postgres"
  let connectError = null
  if (workerUrl) {
    try {
      // When an isolated fallback is available, do not wait through a long
      // retry cycle on an unavailable shared worker database.
      worker = await connectStagingDatabase(workerUrl, "Worker database", fallbackWorkerUrl ? 2 : 5)
    } catch (error) {
      connectError = error
    }
  }
  if (!worker && fallbackWorkerUrl) {
    if (connectError) console.warn("Primary worker database unavailable; using isolated fallback staging database on the Actions runner")
    try {
      worker = await connectStagingDatabase(fallbackWorkerUrl, "Fallback staging database")
      storageTarget = "ephemeral_runner_postgres"
    } catch (error) {
      connectError = error
    }
  }
  if (!worker) throw connectError ?? new Error("Could not connect to worker database")
  const startedAll = Date.now()
  try {
    await ensureStagingTables(worker)
    const runResult = await withBoundedRetry(() => worker.query(
      "insert into public.boundary_staging_runs (source, authorities, chunk_size, concurrency) values ($1, $2, $3, $4) returning id",
      [options.source, options.authorities, options.chunkSize, options.concurrency]
    ))
    const runId = Number(runResult.rows[0].id)
    console.log(`Staging run ${runId}: source=${options.source} authorities=${options.authorities.join(",")} chunkSize=${options.chunkSize} concurrency=${options.concurrency} limit=${options.limit} storage=${storageTarget}`)

    const freshnessRows = await fetchBoundaryAuthorityFreshness({ source: options.source })
    const { byAuthority } = freshnessByAuthority(freshnessRows)
    const limit = options.limit > 0 ? options.limit : Infinity
    let processed = 0
    const counters = emptyAuthorityCounters()
    const timing = { snapshotMs: 0, applicationIndexMs: 0, geometryMs: 0, validationMs: 0, storageInsertMs: 0 }
    const geometryBytes = []
    const displayBytes = []
    const areaValues = []
    const perAuthority = []
    let geometryRequests = 0
    let geometryRequestCount = 0
    let projectedTotal = options.projectTotal || SOURCE_NATIONAL_TOTALS[options.source] || 0
    let fullSnapshotTotal = 0

    for (const code of options.authorities) {
      if (processed >= limit) break
      const freshness = byAuthority.get(code)
      if (!freshness) throw new Error(`No freshness rows for ${options.source} ${code}`)
      const snapshotStart = Date.now()
      const snapshot = await fetchBoundaryAuthoritySnapshot({
        source: options.source, authorityCode: code, sourceName: freshness.sourceName,
        concurrency: 3, fetchImpl: fetch, sleepImpl: undefined,
      })
      timing.snapshotMs += Date.now() - snapshotStart
      fullSnapshotTotal += snapshot.expectedCount
      if (!snapshot.complete) {
        perAuthority.push({ authorityCode: code, complete: false, issues: snapshot.issues.map((issue) => issue.code) })
        console.error(`[${code}] incomplete snapshot (${snapshot.issues.map((issue) => issue.code).join(",")}); skipped in staging`)
        continue
      }
      const appStart = Date.now()
      const applications = await fetchApplicationsForAuthority(supabase, code)
      const applicationIndex = createApplicationReferenceIndex(applications)
      timing.applicationIndexMs += Date.now() - appStart
      const remaining = limit - processed
      const targetRows = snapshot.rows.slice(0, Math.max(0, Math.min(snapshot.rows.length, Number.isFinite(remaining) ? remaining : snapshot.rows.length)))
      const targetIds = targetRows.map((row) => Number(row.OBJECTID))
      processed += targetIds.length

      const geometryStart = Date.now()
      const features = await fetchBoundaryGeometriesByObjectIds(targetIds, {
        source: options.source, chunkSize: options.chunkSize, concurrency: options.concurrency,
      })
      timing.geometryMs += Date.now() - geometryStart
      const featureById = new Map()
      for (const feature of features) {
        const objectId = Number(feature?.properties?.OBJECTID ?? feature?.id)
        if (Number.isInteger(objectId)) featureById.set(objectId, feature)
      }
      const geoStats = features.stats ?? { requestCount: 0, splitCount: 0 }

      const validationStart = Date.now()
      const records = []
      for (const objectId of targetIds) {
        const feature = featureById.get(objectId)
        if (!feature) continue
        const built = buildBoundaryRecord({
          attributes: { ...feature.properties, OBJECTID: objectId },
          geometry: feature.geometry,
          applicationIndex,
          source: options.source,
          fixedAuthorityCode: code,
        })
        if (built.row) {
          const sourceBytes = bytesOf(built.row.source_geometry)
          const displayBytesValue = bytesOf(built.row.display_geometry)
          const areaM2 = round(multiPolygonAreaM2(built.row.source_geometry), 2)
          geometryBytes.push(sourceBytes)
          displayBytes.push(displayBytesValue)
          areaValues.push(areaM2)
          records.push({ ...built, row: { ...built.row, area_m2: areaM2, source_bytes: sourceBytes, display_bytes: displayBytesValue } })
        } else {
          if (built.quarantine?.reason_code !== "missing_geometry") counters.invalidGeometryRows += 1
          records.push(built)
        }
      }
      const deduped = deduplicateBoundaryRecords(records)
      counters.duplicateGeometryRows += deduped.duplicates.length
      const validRows = deduped.records.flatMap((record) => (record.row ? [record.row] : []))
      const quarantines = [...deduped.records, ...deduped.duplicates].flatMap((record) => (record.quarantine ? [record.quarantine] : []))
      counters.geometryFetched += features.length
      counters.validRows += validRows.length
      for (const row of validRows) {
        if (row.match_status === "matched") counters.matchedRows += 1
        else if (row.match_status === "ambiguous") counters.ambiguousRows += 1
        else counters.unmatchedRows += 1
      }
      timing.validationMs += Date.now() - validationStart

      const insertStart = Date.now()
      await insertStagingRows(worker, runId, validRows)
      await insertStagingQuarantine(worker, runId, quarantines)
      timing.storageInsertMs += Date.now() - insertStart

      counters.sourceRows += targetRows.length
      geometryRequestCount += geoStats.requestCount
      perAuthority.push({
        authorityCode: code, complete: true, sourceRowsInAuthority: snapshot.expectedCount, processedRows: targetRows.length,
        geometryReturned: features.length, validRows: validRows.length, quarantinedRows: quarantines.length,
        matchedRows: validRows.filter((row) => row.match_status === "matched").length,
        unmatchedRows: validRows.filter((row) => row.match_status === "unmatched").length,
        ambiguousRows: validRows.filter((row) => row.match_status === "ambiguous").length,
        geometryRequests: geoStats.requestCount, splitRequests: geoStats.splitCount,
      })
      console.log(`[${code}] snapshotRows=${snapshot.expectedCount} processed=${targetRows.length} fetched=${features.length} valid=${validRows.length} quarantine=${quarantines.length} geometryRequests=${geoStats.requestCount}`)
    }

    const sourceBytesTotal = geometryBytes.reduce((sum, value) => sum + value, 0)
    const displayBytesTotal = displayBytes.reduce((sum, value) => sum + value, 0)
    geometryBytes.sort((a, b) => a - b)
    displayBytes.sort((a, b) => a - b)
    areaValues.sort((a, b) => a - b)
    const totalDurationMs = Date.now() - startedAll
    const sizes = await withBoundedRetry(() => worker.query(`
      select
        pg_total_relation_size('public.boundary_staging_runs') as runs_bytes,
        pg_total_relation_size('public.boundary_staging_rows') as rows_bytes,
        pg_total_relation_size('public.boundary_staging_quarantine') as quarantine_bytes`))
    const runRows = await withBoundedRetry(() => worker.query(`
      select
        (select count(*)::int from public.boundary_staging_rows where run_id = $1) as row_count,
        (select count(*)::int from public.boundary_staging_quarantine where run_id = $1) as quarantine_count,
        (select coalesce(sum(source_bytes),0)::bigint from public.boundary_staging_rows where run_id = $1) as raw_bytes,
        (select coalesce(sum(display_bytes),0)::bigint from public.boundary_staging_rows where run_id = $1) as display_bytes`, [runId]))
    const sampleRows = Number(runRows.rows[0]?.row_count) || 0
    const sampleRawBytes = Number(runRows.rows[0]?.raw_bytes) || 0
    const sampleDisplayBytes = Number(runRows.rows[0]?.display_bytes) || 0
    const projectTotal = options.projectTotal || SOURCE_NATIONAL_TOTALS[options.source] || fullSnapshotTotal || 0
    const scale = sampleRows > 0 ? projectTotal / sampleRows : 0
    const validRate = counters.sourceRows > 0 ? sampleRows / counters.sourceRows : 0

    const report = {
      generatedAt: new Date().toISOString(),
      stagingRunId: runId,
      storageTarget,
      source: options.source,
      authorities: options.authorities,
      config: { chunkSize: options.chunkSize, concurrency: options.concurrency, limit: options.limit },
      sample: {
        sourceRowsProcessed: counters.sourceRows,
        validRowsStored: sampleRows,
        quarantinedRows: Number(runRows.rows[0]?.quarantine_count) || 0,
        matchedRows: counters.matchedRows,
        unmatchedRows: counters.unmatchedRows,
        ambiguousRows: counters.ambiguousRows,
        duplicateGeometryRows: counters.duplicateGeometryRows,
        projectedNationalSourceRows: projectTotal,
        sampleShareOfNationalPct: projectTotal > 0 ? round((counters.sourceRows / projectTotal) * 100, 2) : 0,
        validRatePct: round(validRate * 100, 2),
      },
      geometry: {
        requests: geometryRequestCount,
        featuresReturned: counters.geometryFetched,
        avgFeaturesPerRequest: geometryRequestCount > 0 ? round(counters.geometryFetched / geometryRequestCount, 1) : 0,
        authoritativeJsonBytes: {
          total: sourceBytesTotal,
          mean: geometryBytes.length ? Math.round(sourceBytesTotal / geometryBytes.length) : 0,
          p50: percentile(geometryBytes, 0.5), p95: percentile(geometryBytes, 0.95), p99: percentile(geometryBytes, 0.99), max: geometryBytes.at(-1) ?? 0,
        },
        displayJsonBytes: {
          total: displayBytesTotal,
          mean: displayBytes.length ? Math.round(displayBytesTotal / displayBytes.length) : 0,
          p50: percentile(displayBytes, 0.5), p95: percentile(displayBytes, 0.95), max: displayBytes.at(-1) ?? 0,
        },
        simplificationDisplayReductionPct: sourceBytesTotal > 0 ? round((1 - displayBytesTotal / sourceBytesTotal) * 100, 1) : 0,
        areaM2: { p50: percentile(areaValues, 0.5), p95: percentile(areaValues, 0.95), max: areaValues.at(-1) ?? 0 },
      },
      timingsMs: { ...timing, total: totalDurationMs },
      throughput: {
        sourceRowsPerSecond: totalDurationMs > 0 ? round(counters.sourceRows / (totalDurationMs / 1000), 1) : 0,
        geometryRowsPerSecond: timing.geometryMs > 0 ? round(counters.geometryFetched / (timing.geometryMs / 1000), 1) : 0,
        geometryRequestsPerSecond: timing.geometryMs > 0 ? round(geometryRequestCount / (timing.geometryMs / 1000), 2) : 0,
      },
      stagingStorage: {
        rowsTableTotalBytes: Number(sizes.rows[0]?.rows_bytes) || 0,
        quarantineTableTotalBytes: Number(sizes.rows[0]?.quarantine_bytes) || 0,
        runsTableTotalBytes: Number(sizes.rows[0]?.runs_bytes) || 0,
        note: "Total relation sizes include all retained staging runs; per-run payload sizes are authoritativeJsonBytes/displayJsonBytes.",
      },
      projections: {
        nationalSourceRows: projectTotal,
        projectedTotalDurationMinutesSingleRun: totalDurationMs > 0 && counters.sourceRows > 0 ? round((totalDurationMs / 1000) * (projectTotal / counters.sourceRows) / 60, 1) : 0,
        projectedAuthoritativeJsonGB: round((sampleRawBytes * scale) / 1e9, 3),
        projectedDisplayJsonGB: round((sampleDisplayBytes * scale) / 1e9, 3),
        projectedStagingRowsJsonGb: round((sampleRawBytes + sampleDisplayBytes) * scale / 1e9, 3),
        note: "Linear projection from measured sample; production PostGIS geometry + GiST indexes differ from JSONB staging storage (see architecture estimates).",
      },
      perAuthority,
    }

    await withBoundedRetry(() => worker.query(
      "update public.boundary_staging_runs set finished_at = now(), stats = $2::jsonb where id = $1",
      [runId, JSON.stringify(report)]
    ))
    if (options.keepRuns > 0) {
      await withBoundedRetry(() => worker.query(
        "delete from public.boundary_staging_runs where id <= $1", [runId - options.keepRuns]
      ))
    }
    mkdirSync(dirname(resolve(options.out)), { recursive: true })
    writeFileSync(options.out, JSON.stringify(report, null, 2) + "\n")
    console.log(JSON.stringify({
      stagingRunId: runId, storageTarget, source: options.source, sample: report.sample, geometry: {
        requests: report.geometry.requests, avgFeaturesPerRequest: report.geometry.avgFeaturesPerRequest,
        authoritativeMeanBytes: report.geometry.authoritativeJsonBytes.mean, authoritativeP95Bytes: report.geometry.authoritativeJsonBytes.p95,
        displayMeanBytes: report.geometry.displayJsonBytes.mean, simplificationDisplayReductionPct: report.geometry.simplificationDisplayReductionPct,
      },
      timingsMs: report.timingsMs, throughput: report.throughput, stagingStorage: report.stagingStorage, projections: report.projections,
    }, null, 2))
  } finally {
    await worker.end().catch(() => {})
  }
}

const isMain = process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url
if (isMain) {
  main().catch((error) => {
    console.error(String(error instanceof Error ? error.message : error).replace(/(?:postgres(?:ql)?:\/\/)[^\s'"`]+/gi, "[redacted-database-url]").slice(0, 500))
    process.exit(1)
  })
}
