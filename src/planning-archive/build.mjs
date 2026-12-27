// Offline planning application site-boundary PMTiles archive builder.
//
// Reads the authoritative production display geometry through two read-only
// Supabase RPCs (never writes to production), writes deterministic GeoJSONSeq
// features sorted oldest -> newest so the newest application draws on top,
// builds PMTiles with pinned tippecanoe 2.79.0, validates the archive and
// writes manifest/reconciliation evidence. Publication is a separate protected
// workflow step.
import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
  PLANNING_ARCHIVE,
  planningArchiveGeneration,
  planningArchivePolicy,
} from "./config.mjs"
import {
  ARCHIVE_EXPORT_PAGE_SIZE,
  allowedAuthoritySet,
  countAllowedAuthorities,
  createPlanningArchiveSourceFromEnv,
} from "./source.mjs"
import { featureRowFingerprint, sourceShort, toTippecanoeFeature } from "./schema.mjs"
import { readPmtilesHeader, assertMvtPmtilesHeader } from "../pmtiles-archive/archive-utils.mjs"
import { sha256File } from "../pmtiles-archive/publish.mjs"

function writeLine(stream, line) {
  if (stream.write(`${line}\n`)) return Promise.resolve()
  return new Promise((resolve) => stream.once("drain", resolve))
}

function firstCoordinate(geometry) {
  if (!geometry || !Array.isArray(geometry.coordinates)) return null
  let value = geometry.coordinates
  while (Array.isArray(value) && Array.isArray(value[0])) value = value[0]
  if (!Array.isArray(value) || value.length < 2) return null
  const lon = Number(value[0])
  const lat = Number(value[1])
  return Number.isFinite(lon) && Number.isFinite(lat) ? { lon, lat } : null
}

function createNodeFileSource(filePath) {
  return {
    getKey: () => filePath,
    async getBytes(offset, length) {
      const handle = await open(filePath, "r")
      try {
        const info = await handle.stat()
        const actual = Math.max(0, Math.min(length, info.size - offset))
        const buffer = Buffer.alloc(actual)
        const { bytesRead } = await handle.read(buffer, 0, actual, offset)
        return {
          data: buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + bytesRead),
          etag: `file-${info.size}`,
        }
      } finally {
        await handle.close()
      }
    },
  }
}

function lonToTileX(lon, z) {
  return Math.floor(((Number(lon) + 180) / 360) * 2 ** z)
}

function latToTileY(lat, z) {
  const rad = (Number(lat) * Math.PI) / 180
  return Math.floor(((1 - Math.log(Math.tan(rad) + 1 / Math.cos(rad)) / Math.PI) / 2) * 2 ** z)
}

async function findSampleFeatureInTile(pmtiles, z, samples) {
  const tried = []
  for (const sample of samples.slice(0, 12)) {
    const cx = lonToTileX(sample.lon, z)
    const cy = latToTileY(sample.lat, z)
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const x = cx + dx
        const y = cy + dy
        if (x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) continue
        const tile = await pmtiles.getZxy(z, x, y)
        if (!tile?.data?.byteLength) continue
        const { VectorTile } = await import("@mapbox/vector-tile")
        const { default: Pbf } = await import("pbf")
        const vectorTile = new VectorTile(new Pbf(new Uint8Array(tile.data)))
        for (const [layerName, layer] of Object.entries(vectorTile.layers)) {
          if (layerName !== PLANNING_ARCHIVE.layerName) continue
          for (let index = 0; index < layer.length; index += 1) {
            const feature = layer.feature(index)
            if (feature.properties?.[PLANNING_ARCHIVE.propertyKeys.applicationId] === sample.applicationId) {
              return { z, x, y, bytes: tile.data.byteLength, applicationId: sample.applicationId, layerName }
            }
          }
        }
        tried.push({ z, x, y, bytes: tile.data.byteLength })
      }
    }
  }
  throw new Error(`planning archive validation: none of ${samples.length} sampled applications found at zoom ${z}; tried ${tried.length} tiles`)
}

async function validatePlanningArchive({ archivePath, samples, expectedMinZoom, expectedMaxZoom }) {
  const { PMTiles } = await import("pmtiles")
  const pmtiles = new PMTiles(createNodeFileSource(archivePath))
  const header = await pmtiles.getHeader()
  let metadata = null
  try { metadata = await pmtiles.getMetadata() } catch {}
  const sampleTile = await findSampleFeatureInTile(pmtiles, Math.min(15, expectedMaxZoom), samples)
  return {
    profile: "pmtiles",
    specVersion: header.specVersion,
    tileType: header.tileType,
    minZoom: header.minZoom,
    maxZoom: header.maxZoom,
    clustered: header.clustered,
    metadataVectorLayers: Array.isArray(metadata?.vector_layers) ? metadata.vector_layers.map((entry) => entry.id) : null,
    sampleTile,
  }
}

/**
 * Exports rows in deterministic cursor order to NDJSON, writing the archive
 * fingerprint as rows are processed. Allowed-authority filtering applies the
 * APAS licensing gate before any geometry is archived.
 */
export async function exportPlanningArchiveNdjson({
  source,
  ndjsonPath,
  kind,
  since = null,
  policy = planningArchivePolicy(),
  pageSize = ARCHIVE_EXPORT_PAGE_SIZE,
  expectedCount = null,
  log = () => {},
}) {
  const allowed = allowedAuthoritySet(policy)
  const stream = createWriteStream(ndjsonPath, { encoding: "utf8" })
  const closed = new Promise((resolve, reject) => {
    stream.on("finish", resolve)
    stream.on("error", reject)
  })
  const hash = createHash("sha256")
  let count = 0
  let bytes = 0
  let pages = 0
  const sourceCounts = {}
  const authorityCounts = {}
  const samples = []
  const sampleApplications = []
  let latestChangeDate = null
  try {
    let afterDate = null
    let afterId = null
    while (true) {
      const page = await source.exportPage({ afterDate, afterId, limit: pageSize, since })
      if (!Array.isArray(page)) throw new Error("planning archive export page is invalid")
      pages += 1
      for (const row of page) {
        if (allowed && !allowed.has(String(row.authority_code || "").toUpperCase())) continue
        if (!row.geometry || typeof row.geometry !== "object") {
          throw new Error(`planning archive row missing geometry: ${row.application_id}`)
        }
        const feature = toTippecanoeFeature(row)
        const line = JSON.stringify(feature)
        await writeLine(stream, line)
        bytes += Buffer.byteLength(line) + 1
        count += 1
        hash.update(`${featureRowFingerprint(row)}\n`)
        const sourceKey = sourceShort(row.source)
        sourceCounts[sourceKey] = (sourceCounts[sourceKey] || 0) + 1
        const authority = String(row.authority_code || "").toUpperCase()
        authorityCounts[authority] = (authorityCounts[authority] || 0) + 1
        const changeRef = row.source_updated_at || row.match_updated_at || null
        if (changeRef && (!latestChangeDate || Date.parse(changeRef) > Date.parse(latestChangeDate))) latestChangeDate = changeRef
        if (sampleApplications.length < 12) {
          const coord = firstCoordinate(row.geometry)
          if (coord) sampleApplications.push({ applicationId: row.application_id, lon: coord.lon, lat: coord.lat })
          if (samples.length < 3) {
            samples.push({
              applicationId: row.application_id,
              geometryHash: row.geometry_hash,
              authorityCode: authority,
              source: sourceKey,
            })
          }
        }
      }
      if (page.length < pageSize) break
      const last = page[page.length - 1]
      afterDate = last.order_date
      afterId = last.application_id
      if (!afterDate || !afterId) throw new Error("planning archive export cursor missing")
      if (pages % 100 === 0) log(`planning archive ${kind}: exported ${count} rows (${pages} pages)`)
    }
  } finally {
    stream.end()
    await closed
  }
  const fingerprint = hash.digest("hex")
  if (expectedCount !== null && count !== expectedCount) {
    throw new Error(`planning archive ${kind}: exported ${count} applications, expected ${expectedCount} from authoritative state`)
  }
  if (count <= 0) throw new Error(`planning archive ${kind}: no features exported`)
  if (!sampleApplications.length) throw new Error(`planning archive ${kind}: no sample coordinates for validation`)
  return {
    count,
    bytes,
    pages,
    fingerprint,
    sourceCounts,
    authorityCounts,
    samples,
    sampleApplications,
    latestChangeDate,
  }
}

export async function buildPlanningArchive({
  kind = "base",
  outputDir,
  workDir,
  source,
  previousManifest = null,
  env = process.env,
  tippecanoeBin = process.env.TIPPECANOE_BIN || "tippecanoe",
  log = () => {},
} = {}) {
  if (!["base", "overlay"].includes(kind)) throw new Error(`Unsupported planning archive kind: ${kind}`)
  if (!source) throw new Error("planning archive source is required")
  const work = path.resolve(workDir || path.join(process.cwd(), ".planning-archive-work"))
  const out = path.resolve(outputDir || path.join(process.cwd(), "planning-archive-output"))
  await mkdir(work, { recursive: true })
  await mkdir(out, { recursive: true })
  const policy = planningArchivePolicy(env)

  if (kind === "overlay") {
    if (!previousManifest?.generation || !previousManifest?.sourceCutoffAt) {
      throw new Error("planning archive overlay requires a published base manifest with sourceCutoffAt")
    }
    if (!policy.archivedSources.length) throw new Error("planning archive policy has no licensed sources")
    const state = await source.state({ since: previousManifest.sourceCutoffAt, includeCounts: false })
    const expectedCount = countAllowedAuthorities(state?.changedSinceAuthorityCounts ?? {}, policy)
    const ndjsonPath = path.join(work, "planning-archive-overlay.ndjson")
    const exported = await exportPlanningArchiveNdjson({
      source,
      ndjsonPath,
      kind,
      since: previousManifest.sourceCutoffAt,
      policy,
      expectedCount,
      log,
    })
    const generation = planningArchiveGeneration("overlay", exported.fingerprint, exported.latestChangeDate || previousManifest.sourceCutoffAt)
    const archivePath = path.join(out, PLANNING_ARCHIVE.overlayArchiveFilename)
    const tippecanoeArgs = [
      "-o", archivePath,
      "-f",
      "-l", PLANNING_ARCHIVE.layerName,
      "-Z", String(PLANNING_ARCHIVE.minZoom),
      "-z", String(PLANNING_ARCHIVE.maxZoom),
      "-P",
      "--preserve-input-order",
      "--no-tile-size-limit",
      "--name", "OpenList Planning Application Site Boundaries",
      "--attribution", PLANNING_ARCHIVE.attribution,
      "--description", PLANNING_ARCHIVE.disclaimer,
      ndjsonPath,
    ]
    log(`Running ${tippecanoeBin} ${tippecanoeArgs.join(" ")}`)
    const tippecanoe = spawnSync(tippecanoeBin, tippecanoeArgs, { stdio: "inherit" })
    if (tippecanoe.error) throw tippecanoe.error
    if (tippecanoe.status !== 0) throw new Error(`${tippecanoeBin} exited with status ${tippecanoe.status}`)
    const archiveBytes = (await stat(archivePath)).size
    if (archiveBytes < 1000) throw new Error(`planning overlay archive unexpectedly small: ${archiveBytes} bytes`)
    const archiveSha256 = await sha256File(archivePath)
    const header = assertMvtPmtilesHeader(await readPmtilesHeader(archivePath), {
      minZoom: PLANNING_ARCHIVE.minZoom,
      maxZoom: PLANNING_ARCHIVE.maxZoom,
    })
    const validation = await validatePlanningArchive({
      archivePath,
      samples: exported.sampleApplications,
      expectedMinZoom: PLANNING_ARCHIVE.minZoom,
      expectedMaxZoom: PLANNING_ARCHIVE.maxZoom,
    })
    const archiveKey = `${PLANNING_ARCHIVE.generationPrefix}${generation}/${PLANNING_ARCHIVE.overlayArchiveFilename}`
    const builtAt = new Date().toISOString()
    const overlay = {
      generation,
      builtAt,
      sourceCutoffAt: previousManifest.sourceCutoffAt,
      sourceFingerprint: exported.fingerprint,
      sourceUpdatedThrough: exported.latestChangeDate,
      archiveKey,
      archive: {
        filename: PLANNING_ARCHIVE.overlayArchiveFilename,
        bytes: archiveBytes,
        sha256: archiveSha256,
        tileType: header.tileType,
        featureCount: exported.count,
      },
      coverage: {
        featureCount: exported.count,
        sourceCounts: exported.sourceCounts,
        authorityCounts: exported.authorityCounts,
      },
    }
    const manifest = {
      ...previousManifest,
      builtAt,
      sourceCheckedAt: new Date().toISOString(),
      overlay,
      coverage: {
        ...previousManifest.coverage,
        overlayFeatureCount: exported.count,
        overlaySourceCounts: exported.sourceCounts,
        overlayAuthorityCounts: exported.authorityCounts,
      },
    }
    const reconciliation = {
      schemaVersion: 1,
      kind: "overlay",
      generation,
      baseGeneration: previousManifest.generation,
      builtAt,
      sourceCutoffAt: previousManifest.sourceCutoffAt,
      expectedChangedCount: expectedCount,
      exportedCount: exported.count,
      reconciliationPassed: true,
      sourceFingerprint: exported.fingerprint,
      sourceCounts: exported.sourceCounts,
      authorityCounts: exported.authorityCounts,
      archive: overlay.archive,
      validation,
    }
    const reconciliationPath = path.join(out, `${generation}.reconciliation.json`)
    await writeFile(reconciliationPath, JSON.stringify(reconciliation, null, 2) + "\n")
    await writeFile(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n")
    return { archivePath, manifestPath: path.join(out, "manifest.json"), reconciliationPath, manifest, reconciliation }
  }

  // Base build: capture the source cutoff before exporting so any concurrent
  // boundary change is guaranteed to be picked up by the next overlay even if
  // it was not part of this base snapshot.
  const sourceCutoffAt = new Date().toISOString()
  // Pass the base cutoff so the state RPC's changed-authority delta queries use
  // the bounded partial indexes instead of joining every active boundary row.
  const state = await source.state({ since: sourceCutoffAt, includeCounts: true })
  const expectedCount = countAllowedAuthorities(state?.authorityCounts ?? {}, policy)
  const ndjsonPath = path.join(work, "planning-archive-base.ndjson")
  const exported = await exportPlanningArchiveNdjson({
    source,
    ndjsonPath,
    kind,
    since: null,
    policy,
    expectedCount,
    log,
  })
  const generation = planningArchiveGeneration("base", exported.fingerprint, sourceCutoffAt)
  const archivePath = path.join(out, PLANNING_ARCHIVE.baseArchiveFilename)
  const tippecanoeArgs = [
    "-o", archivePath,
    "-f",
    "-l", PLANNING_ARCHIVE.layerName,
    "-Z", String(PLANNING_ARCHIVE.minZoom),
    "-z", String(PLANNING_ARCHIVE.maxZoom),
    "-P",
    "--preserve-input-order",
    "--no-tile-size-limit",
    "--name", "OpenList Planning Application Site Boundaries",
    "--attribution", PLANNING_ARCHIVE.attribution,
    "--description", PLANNING_ARCHIVE.disclaimer,
    ndjsonPath,
  ]
  log(`Running ${tippecanoeBin} ${tippecanoeArgs.join(" ")}`)
  const tippecanoe = spawnSync(tippecanoeBin, tippecanoeArgs, { stdio: "inherit" })
  if (tippecanoe.error) throw tippecanoe.error
  if (tippecanoe.status !== 0) throw new Error(`${tippecanoeBin} exited with status ${tippecanoe.status}`)
  const archiveBytes = (await stat(archivePath)).size
  if (archiveBytes < 1000) throw new Error(`planning base archive unexpectedly small: ${archiveBytes} bytes`)
  const archiveSha256 = await sha256File(archivePath)
  const header = assertMvtPmtilesHeader(await readPmtilesHeader(archivePath), {
    minZoom: PLANNING_ARCHIVE.minZoom,
    maxZoom: PLANNING_ARCHIVE.maxZoom,
  })
  const validation = await validatePlanningArchive({
    archivePath,
    samples: exported.sampleApplications,
    expectedMinZoom: PLANNING_ARCHIVE.minZoom,
    expectedMaxZoom: PLANNING_ARCHIVE.maxZoom,
  })
  const archiveKey = `${PLANNING_ARCHIVE.generationPrefix}${generation}/${PLANNING_ARCHIVE.baseArchiveFilename}`
  const builtAt = new Date().toISOString()
  const manifest = {
    schemaVersion: 1,
    scope: PLANNING_ARCHIVE.scope,
    generation,
    builtAt,
    sourceCutoffAt,
    sourceCheckedAt: new Date().toISOString(),
    sourceFingerprint: exported.fingerprint,
    minZoom: header.minZoom,
    maxZoom: header.maxZoom,
    tilePathTemplate: PLANNING_ARCHIVE.tilePathTemplate,
    tileLayerName: PLANNING_ARCHIVE.layerName,
    propertyKeys: PLANNING_ARCHIVE.propertyKeys,
    archivedSources: policy.archivedSources,
    legacyOnlyAuthorities: policy.legacyOnlyAuthorities,
    legacyOnlyBounds: policy.legacyOnlyBounds,
    apasPermissionEvidence: policy.apasPermitted ? "configured" : null,
    attribution: PLANNING_ARCHIVE.attribution,
    licence: PLANNING_ARCHIVE.licence,
    licenceUrl: PLANNING_ARCHIVE.licenceUrl,
    disclaimer: PLANNING_ARCHIVE.disclaimer,
    archiveKey,
    archive: {
      filename: PLANNING_ARCHIVE.baseArchiveFilename,
      bytes: archiveBytes,
      sha256: archiveSha256,
      tileType: header.tileType,
      featureCount: exported.count,
    },
    overlay: null,
    coverage: {
      reconciliationPassed: true,
      activeApplicationCount: Number(state?.activeApplicationCount ?? expectedCount),
      exportedApplicationCount: exported.count,
      excludedAuthorityCount: policy.excludedAuthorities.length,
      excludedAuthorities: policy.excludedAuthorities,
      sourceCounts: exported.sourceCounts,
      authorityCounts: exported.authorityCounts,
      authenticatedStateSourceCounts: state?.sourceCounts ?? null,
    },
    retainedGenerations: [],
  }
  const reconciliation = {
    schemaVersion: 1,
    kind: "base",
    generation,
    builtAt,
    sourceCutoffAt,
    expectedActiveApplications: Number(state?.activeApplicationCount ?? expectedCount),
    expectedAllowedApplications: expectedCount,
    exportedCount: exported.count,
    reconciliationPassed: true,
    sourceFingerprint: exported.fingerprint,
    sourceCounts: exported.sourceCounts,
    authorityCounts: exported.authorityCounts,
    excludedAuthorities: policy.excludedAuthorities,
    archive: manifest.archive,
    validation,
    notes: [
      "Authoritative PostGIS geometry remains the source of truth; this archive is a read-only display copy.",
      "Direct Cork City APAS geometry is excluded while dataset-specific redistribution permission is unresolved; Cork City views remain on the existing authorised legacy map path.",
      "Input features are ordered oldest to newest with --preserve-input-order so newer application boundaries paint on top of older overlaps.",
      "The build fails closed if exported rows do not reconcile with the authoritative active-application state.",
    ],
  }
  const reconciliationPath = path.join(out, `${generation}.reconciliation.json`)
  await writeFile(reconciliationPath, JSON.stringify(reconciliation, null, 2) + "\n")
  await writeFile(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n")
  return { archivePath, manifestPath: path.join(out, "manifest.json"), reconciliationPath, manifest, reconciliation }
}

function parseArgs(argv) {
  const args = {}
  for (const arg of argv) {
    if (!arg.startsWith("--")) continue
    const [key, ...rest] = arg.slice(2).split("=")
    args[key] = rest.length ? rest.join("=") : "true"
  }
  return args
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const kind = args.kind || "base"
  const previousManifest = args["previous-manifest"]
    ? JSON.parse(await readFile(args["previous-manifest"], "utf8"))
    : null
  const source = createPlanningArchiveSourceFromEnv(process.env)
  const result = await buildPlanningArchive({
    kind,
    outputDir: args["output-dir"],
    workDir: args["work-dir"],
    source,
    previousManifest,
    tippecanoeBin: args["tippecanoe-bin"] || process.env.TIPPECANOE_BIN || "tippecanoe",
    log: (line) => console.error(line),
  })
  console.log(JSON.stringify({
    archive: result.archivePath,
    manifest: result.manifestPath,
    reconciliation: result.reconciliationPath,
    kind,
    generation: result.manifest.generation,
    overlayGeneration: result.manifest.overlay?.generation ?? null,
    archiveBytes: result.manifest.archive.bytes,
    overlayBytes: result.manifest.overlay?.archive?.bytes ?? null,
    exportedCount: result.reconciliation.exportedCount,
  }, null, 2))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error?.stack || error)
    process.exit(1)
  })
}
