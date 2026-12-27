// Offline national zoning PMTiles archive builder.
//
// Reads the active GZT/RZLT snapshots from a throwaway ephemeral PostGIS
// container (never production Supabase or worker Neon), exports the same
// normalised/display-simplified features used by the zoning publication
// pipeline, builds one PMTiles archive containing overview (z0-10) and detail
// (z11-16) layers, validates the archive, and writes manifest + reconciliation.
// Publication to R2 is a separate protected workflow step.

import { createWriteStream } from "node:fs"
import { mkdir, open, readFile, stat, writeFile } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createInterface } from "node:readline"
import { Writable } from "node:stream"
import { assertEphemeralWorkspace } from "../geo/ephemeral-guard.mjs"
import {
  ZONING_SIMPLIFY_TOLERANCE_M,
  buildOverviewRows,
  normaliseFeatureRow,
  parseJsonValue,
} from "../geo/zoning-publish.mjs"
import { ZONING_ARCHIVE, zoningArchiveGeneration } from "./config.mjs"
import {
  ZONING_ARCHIVE_DATASETS,
  checkZoningArchiveSource,
  combineZoningArchiveFingerprint,
} from "./source.mjs"
import {
  compactDetailProperties,
  compactOverviewProperties,
  toTippecanoeFeature,
} from "./schema.mjs"
import { readPmtilesHeader, assertMvtPmtilesHeader } from "../pmtiles-archive/archive-utils.mjs"
import { sha256File } from "../pmtiles-archive/publish.mjs"

const FEATURE_EXPORT_BATCH = 500
const DEFAULT_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"])

function assertLocalEphemeralDatabase(connectionString) {
  assertEphemeralWorkspace({ operation: "national zoning archive build" })
  if (!connectionString) throw new Error("zoning_archive_database_url_required")
  let url
  try { url = new URL(connectionString) } catch { throw new Error("zoning_archive_database_url_invalid") }
  if (!DEFAULT_HOSTS.has(url.hostname)) {
    throw new Error("zoning_archive_database_must_be_throwaway_postgis (localhost only)")
  }
}

async function createPgClient(connectionString) {
  // Lazy import keeps the pure reconciliation helpers importable by the
  // repository's dependency-free offline quality gate.
  const { default: pg } = await import("pg")
  return new pg.Client({ connectionString, connectionTimeoutMillis: 15_000 })
}

const FEATURE_EXPORT_SQL = `
  with base as (
    select f.feature_key, f.attributes, f.feature_hash,
           st_transform(f.geom, 4326) as raw_wgs84,
           st_transform(st_simplifypreservetopology(f.geom, $3), 4326) as simple_wgs84
    from geo.features f
    where f.snapshot_id = $1
      and f.feature_key > $2
    order by f.feature_key
    limit $4
  ),
  prepared as (
    select base.*,
           st_multi(st_collectionextract(st_makevalid(st_snaptogrid(simple_wgs84, 0.000001)), 3)) as snapped_raw,
           st_multi(st_collectionextract(st_makevalid(simple_wgs84), 3)) as plain_raw
    from base
  ),
  repaired as (
    select base.*,
           st_multi(st_collectionextract(st_makevalid(st_geomfromgeojson(st_asgeojson(snapped_raw, 9))), 3)) as snapped_geom,
           st_multi(st_collectionextract(st_makevalid(st_geomfromgeojson(st_asgeojson(plain_raw, 9))), 3)) as plain_geom,
           st_multi(st_collectionextract(st_makevalid(st_geomfromgeojson(st_asgeojson(raw_wgs84, 9))), 3)) as raw_geom
    from prepared base
  )
  select feature_key, attributes, feature_hash,
         st_asgeojson(
           case
             when not coalesce(st_isempty(snapped_geom), true)
               and st_isvalid(snapped_geom)
               and st_area(snapped_geom) > 0 then snapped_geom
             when not coalesce(st_isempty(plain_geom), true)
               and st_isvalid(plain_geom)
               and st_area(plain_geom) > 0 then plain_geom
             else raw_geom
           end,
           9
         )::jsonb as geometry
  from repaired
  order by feature_key
`

function firstCoordinate(geometry) {
  if (!geometry || !Array.isArray(geometry.coordinates)) return null
  let value = geometry.coordinates
  while (Array.isArray(value) && Array.isArray(value[0])) value = value[0]
  if (!Array.isArray(value) || value.length < 2) return null
  const lon = Number(value[0])
  const lat = Number(value[1])
  return Number.isFinite(lon) && Number.isFinite(lat) ? { lon, lat } : null
}

function writeLine(stream, line) {
  if (stream.write(`${line}\n`)) return Promise.resolve()
  return new Promise((resolve) => stream.once("drain", resolve))
}

export async function loadArchiveSnapshot(client, layer) {
  const datasetId = ZONING_ARCHIVE.datasetIds[layer]
  const { rows } = await client.query(`
    select s.snapshot_id, s.dataset_id, s.status, s.source_version, s.source_fingerprint, s.content_hash,
           s.source_feature_count, s.accepted_count, s.rejected_count, s.repaired_count, s.duplicate_count,
           s.completed_at, s.metadata,
           d.title, d.publisher, d.licence, d.licence_url, d.attribution, d.homepage_url
    from geo.datasets d
    join geo.snapshots s on s.snapshot_id = d.current_snapshot_id
    where d.dataset_id = $1
    limit 1
  `, [datasetId])
  const snapshot = rows[0]
  if (!snapshot) throw new Error(`zoning ${layer}: no active snapshot for ${datasetId}`)
  if (snapshot.status !== "active") throw new Error(`zoning ${layer}: snapshot is not active (${snapshot.status})`)
  if (!Number.isInteger(Number(snapshot.accepted_count)) || Number(snapshot.accepted_count) <= 0) {
    throw new Error(`zoning ${layer}: active snapshot has no accepted features`)
  }
  if (Number(snapshot.source_feature_count) !== Number(snapshot.accepted_count) + Number(snapshot.rejected_count) + Number(snapshot.duplicate_count)) {
    throw new Error(`zoning ${layer}: snapshot source/accepted/rejected/duplicate counts do not reconcile`)
  }
  return snapshot
}

export async function exportLayerToNdjson({
  client,
  layer,
  snapshot,
  stream,
  workDir,
  log = () => {},
}) {
  const expected = Number(snapshot.accepted_count)
  const tolerance = ZONING_SIMPLIFY_TOLERANCE_M[layer] ?? 5
  let lastKey = ""
  let exported = 0
  let totalDbRows = 0
  let bytes = 0
  const zoneGroups = {}
  const authorities = new Set()
  const samples = []
  const sampleFeatureKeys = []
  while (true) {
    const { rows } = await client.query(FEATURE_EXPORT_SQL, [snapshot.snapshot_id, lastKey, tolerance, FEATURE_EXPORT_BATCH])
    if (!rows.length) break
    totalDbRows += rows.length
    for (const row of rows) {
      const geometry = parseJsonValue(row.geometry)
      const normalised = normaliseFeatureRow(layer, {
        feature_key: row.feature_key,
        attributes: row.attributes,
        geometry,
        source_version: snapshot.source_version,
      })
      if (!normalised) throw new Error(`zoning ${layer}: feature ${row.feature_key} could not be normalised`)
      const compact = compactDetailProperties(normalised)
      const feature = toTippecanoeFeature({
        compactProperties: compact,
        geometry: normalised.geometry,
        layer,
        overview: false,
        config: ZONING_ARCHIVE,
      })
      const text = JSON.stringify(feature)
      await writeLine(stream, text)
      bytes += Buffer.byteLength(text) + 1
      exported += 1
      zoneGroups[compact.g] = (zoneGroups[compact.g] || 0) + 1
      if (compact.a) authorities.add(compact.a)
      if (sampleFeatureKeys.length < 12) {
        const coord = firstCoordinate(normalised.geometry)
        if (coord) {
          sampleFeatureKeys.push({ featureKey: normalised.feature_key, lon: coord.lon, lat: coord.lat })
        }
      }
      if (samples.length < 3) {
        samples.push({
          featureKey: normalised.feature_key,
          zoneGroup: compact.g,
          zoneCode: compact.z || null,
          authorityCode: compact.a || null,
        })
      }
    }
    lastKey = String(rows[rows.length - 1].feature_key)
    if (exported % 10_000 === 0) log(`zoning ${layer}: exported ${exported}/${expected}`)
    if (rows.length < FEATURE_EXPORT_BATCH) break
  }
  const { rows: countRows } = await client.query("select count(*)::int as count from geo.features where snapshot_id=$1", [snapshot.snapshot_id])
  const databaseFeatureCount = Number(countRows[0]?.count || 0)
  if (databaseFeatureCount !== expected) throw new Error(`zoning ${layer}: database count ${databaseFeatureCount} != accepted_count ${expected}`)
  if (totalDbRows !== expected) throw new Error(`zoning ${layer}: exported batch rows ${totalDbRows} != accepted_count ${expected}`)
  if (exported !== expected) throw new Error(`zoning ${layer}: exported features ${exported} != accepted_count ${expected}`)
  return {
    exported,
    databaseFeatureCount,
    bytes,
    zoneGroups,
    authorityCount: authorities.size,
    authorities: [...authorities].sort(),
    samples,
    sampleFeatureKeys,
  }
}

export async function exportOverviewToNdjson({
  client,
  layer,
  snapshot,
  stream,
  log = () => {},
}) {
  const rows = await buildOverviewRows(client, layer, snapshot)
  const zoomGroups = {}
  let exported = 0
  let bytes = 0
  let featureCountSum = 0
  let firstSample = null
  for (const row of rows) {
    const compact = compactOverviewProperties(row)
    const geometry = parseJsonValue(row.geometry)
    const feature = toTippecanoeFeature({
      compactProperties: compact,
      geometry,
      layer,
      overview: true,
      config: ZONING_ARCHIVE,
    })
    const text = JSON.stringify(feature)
    await writeLine(stream, text)
    bytes += Buffer.byteLength(text) + 1
    exported += 1
    zoomGroups[compact.g] = (zoomGroups[compact.g] || 0) + 1
    featureCountSum += Number(row.feature_count || 0)
    if (!firstSample) {
      const coord = firstCoordinate(geometry)
      if (coord) firstSample = { featureKey: row.feature_key, lon: coord.lon, lat: coord.lat }
    }
  }
  if (!exported) throw new Error(`zoning ${layer}: overview produced no features`)
  const accepted = Number(snapshot.accepted_count)
  if (featureCountSum !== accepted) {
    throw new Error(`zoning ${layer}: overview feature_count sum ${featureCountSum} != accepted_count ${accepted}`)
  }
  log(`zoning ${layer}: exported ${exported} overview features (sum ${featureCountSum})`)
  return { exported, bytes, zoomGroups, featureCountSum, firstSample }
}

export function reconcileLayer({
  layer,
  snapshot,
  sourceLayer,
  detail,
  overview,
  quarantineReasons,
}) {
  const sourceCount = Number(snapshot.source_feature_count)
  const acceptedCount = Number(snapshot.accepted_count)
  const rejectedCount = Number(snapshot.rejected_count)
  const duplicateCount = Number(snapshot.duplicate_count)
  const repairedCount = Number(snapshot.repaired_count)
  const excludedCount = rejectedCount + duplicateCount
  if (sourceCount !== acceptedCount + rejectedCount + duplicateCount) {
    throw new Error(`zoning ${layer}: source count reconciliation failed`)
  }
  if (detail.exported !== acceptedCount || detail.databaseFeatureCount !== acceptedCount) {
    throw new Error(`zoning ${layer}: exported detail count does not match accepted count`)
  }
  if (overview.featureCountSum !== acceptedCount) {
    throw new Error(`zoning ${layer}: overview feature sum does not match accepted count`)
  }
  if (sourceLayer.layerFingerprint !== snapshot.source_fingerprint) {
    throw new Error(`zoning ${layer}: live source fingerprint no longer matches ingested snapshot`)
  }
  if (sourceLayer.featureCount !== sourceCount) {
    throw new Error(`zoning ${layer}: live source count ${sourceLayer.featureCount} no longer matches snapshot ${sourceCount}`)
  }
  const exclusionReasons = Object.fromEntries(
    Object.entries(quarantineReasons || {}).map(([reason, count]) => [String(reason), Number(count) || 0]),
  )
  // Duplicate source keys are accepted geometrically by the established ingest
  // pipeline and then skipped by the feature-key uniqueness constraint, so they
  // do not produce geo.quarantine rows. Record the explicit reason so
  // source-minus-exclusions stays fully documented.
  if (duplicateCount > 0 && !exclusionReasons.duplicate_feature_key) {
    exclusionReasons.duplicate_feature_key = duplicateCount
  }
  return {
    layer,
    datasetId: snapshot.dataset_id,
    snapshotId: snapshot.snapshot_id,
    sourceVersion: snapshot.source_version,
    sourceModifiedAt: sourceLayer.sourceModifiedAt,
    sourceFingerprint: snapshot.source_fingerprint,
    sourceCount,
    acceptedCount,
    rejectedCount,
    duplicateCount,
    excludedCount,
    repairedCount,
    exportedCount: detail.exported,
    databaseFeatureCount: detail.databaseFeatureCount,
    overviewCount: overview.exported,
    overviewFeatureCount: overview.featureCountSum,
    quarantineReasons: exclusionReasons,
    zoneGroups: detail.zoneGroups,
    overviewZoneGroups: overview.zoomGroups,
    authorityCount: detail.authorityCount,
    authorities: detail.authorities,
    reconciliationPassed: true,
  }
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

async function findSampleFeatureInTile(pmtiles, z, samples, { VectorTile, Pbf }) {
  const tried = []
  for (const sample of samples.slice(0, 8)) {
    const cx = lonToTileX(sample.lon, z)
    const cy = latToTileY(sample.lat, z)
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const x = cx + dx
        const y = cy + dy
        if (x < 0 || y < 0 || x >= 2 ** z || y >= 2 ** z) continue
        const tile = await pmtiles.getZxy(z, x, y)
        if (!tile?.data?.byteLength) continue
        const vectorTile = new VectorTile(new Pbf(new Uint8Array(tile.data)))
        for (const layer of Object.values(vectorTile.layers)) {
          for (let index = 0; index < layer.length; index += 1) {
            const feature = layer.feature(index)
            if (feature.properties?.k === sample.featureKey) {
              return { z, x, y, bytes: tile.data.byteLength, featureKey: sample.featureKey, layerName: layer.name }
            }
          }
        }
        tried.push({ z, x, y, bytes: tile.data.byteLength })
      }
    }
  }
  throw new Error(`zoning archive validation: none of ${samples.length} sampled features found at zoom ${z}; tried ${tried.length} tiles`)
}

async function validateArchive({ archivePath, layerResults }) {
  const { PMTiles } = await import("pmtiles")
  const { VectorTile } = await import("@mapbox/vector-tile")
  const { default: Pbf } = await import("pbf")
  const pmtiles = new PMTiles(createNodeFileSource(archivePath))
  const header = await pmtiles.getHeader()
  let metadata = null
  try { metadata = await pmtiles.getMetadata() } catch {}
  const checks = {}
  for (const layer of ZONING_ARCHIVE.layers) {
    const detailSample = await findSampleFeatureInTile(pmtiles, ZONING_ARCHIVE.maxZoom, layerResults[layer].detail.sampleFeatureKeys, { VectorTile, Pbf })
    const overviewSamples = layerResults[layer].overview.firstSample ? [layerResults[layer].overview.firstSample] : []
    if (!overviewSamples.length) throw new Error(`zoning ${layer}: no overview sample coordinate`)
    const overviewSample = await findSampleFeatureInTile(pmtiles, 7, overviewSamples, { VectorTile, Pbf })
    checks[layer] = { detail: detailSample, overview: overviewSample }
  }
  return {
    profile: "pmtiles",
    specVersion: header.specVersion,
    tileType: header.tileType,
    minZoom: header.minZoom,
    maxZoom: header.maxZoom,
    clustered: header.clustered,
    metadataVectorLayers: Array.isArray(metadata?.vector_layers) ? metadata.vector_layers.map((entry) => entry.id) : null,
    sampleTiles: checks,
  }
}

export async function buildZoningArchive({
  workDir,
  outputDir,
  tippecanoeBin = process.env.TIPPECANOE_BIN || "tippecanoe",
  fetchImpl = fetch,
  log = () => {},
} = {}) {
  const work = path.resolve(workDir || path.join(process.cwd(), ".zoning-archive-work"))
  const out = path.resolve(outputDir || path.join(process.cwd(), "zoning-archive-output"))
  await mkdir(work, { recursive: true })
  await mkdir(out, { recursive: true })
  const connectionString = process.env.GEO_GEOMETRY_DATABASE_URL || process.env.LOCAL_GEO_DATABASE_URL || process.env.WORKER_DATABASE_URL
  assertLocalEphemeralDatabase(connectionString)
  const started = Date.now()
  const client = await createPgClient(connectionString)
  await client.connect()
  try {
    const checked = await checkZoningArchiveSource({ fetchImpl })
    const snapshots = {}
    for (const layer of ZONING_ARCHIVE.layers) snapshots[layer] = await loadArchiveSnapshot(client, layer)
    const combinedSnapshotFingerprint = combineZoningArchiveFingerprint(Object.fromEntries(ZONING_ARCHIVE.layers.map((layer) => [layer, {
      datasetId: ZONING_ARCHIVE.datasetIds[layer],
      sourceVersion: snapshots[layer].source_version,
      sourceFingerprint: snapshots[layer].source_fingerprint,
      featureCount: Number(snapshots[layer].source_feature_count),
      itemId: checked.layers[layer].itemId,
      layerId: checked.layers[layer].layerId,
      itemModifiedUtc: checked.layers[layer].itemModifiedUtc,
      sourceModifiedAt: checked.layers[layer].sourceModifiedAt,
      layerFingerprint: snapshots[layer].source_fingerprint,
    }])))
    if (checked.sourceFingerprint !== combinedSnapshotFingerprint) {
      throw new Error("zoning archive: live official source changed during/after ingest; refresh the throwaway snapshot before building")
    }
    for (const layer of ZONING_ARCHIVE.layers) {
      if (checked.layers[layer].layerFingerprint !== snapshots[layer].source_fingerprint) {
        throw new Error(`zoning ${layer}: official source layer fingerprint does not match ingested snapshot`)
      }
    }
    const generation = zoningArchiveGeneration(checked.sourceFingerprint, checked.sourceModifiedAt)
    const combinedPath = path.join(work, "zoning-archive.ndjson")
    const stream = createWriteStream(combinedPath, { encoding: "utf8" })
    const closed = new Promise((resolve, reject) => {
      stream.on("finish", resolve)
      stream.on("error", reject)
    })
    const layerResults = {}
    try {
      for (const layer of ZONING_ARCHIVE.layers) {
        const snapshot = snapshots[layer]
        const detail = await exportLayerToNdjson({ client, layer, snapshot, stream, workDir: work, log })
        const overview = await exportOverviewToNdjson({ client, layer, snapshot, stream, log })
        const { rows: quarantineRows } = await client.query(
          "select reason, count(*)::int as count from geo.quarantine where snapshot_id=$1 group by reason order by reason",
          [snapshot.snapshot_id],
        )
        const quarantineReasons = Object.fromEntries(quarantineRows.map((row) => [String(row.reason), Number(row.count)]))
        layerResults[layer] = { detail, overview, quarantineReasons }
      }
    } finally {
      stream.end()
      await closed
    }

    const archivePath = path.join(out, ZONING_ARCHIVE.archiveFilename)
    const tippecanoeArgs = [
      "-o", archivePath,
      "-f",
      "-P",
      "-Z", String(ZONING_ARCHIVE.minZoom),
      "-z", String(ZONING_ARCHIVE.maxZoom),
      "--drop-densest-as-needed",
      "--no-tiny-polygon-reduction",
      "--maximum-tile-bytes", String(ZONING_ARCHIVE.maxTileBytes),
      "--name", "OpenList Land-use Zoning",
      "--attribution", ZONING_ARCHIVE.attribution,
      "--description", ZONING_ARCHIVE.disclaimer,
      combinedPath,
    ]
    log(`Running ${tippecanoeBin} ${tippecanoeArgs.join(" ")}`)
    const tippecanoe = spawnSync(tippecanoeBin, tippecanoeArgs, { stdio: ["ignore", "inherit", "inherit"], encoding: "utf8" })
    if (tippecanoe.error) throw tippecanoe.error
    if (tippecanoe.status !== 0) throw new Error(`${tippecanoeBin} exited with status ${tippecanoe.status}`)
    const archiveBytes = (await stat(archivePath)).size
    if (archiveBytes < 1_000_000) throw new Error(`zoning archive unexpectedly small: ${archiveBytes} bytes`)
    const archiveSha256 = await sha256File(archivePath)
    const header = assertMvtPmtilesHeader(await readPmtilesHeader(archivePath), {
      minZoom: ZONING_ARCHIVE.minZoom,
      maxZoom: ZONING_ARCHIVE.maxZoom,
    })
    const validation = await validateArchive({ archivePath, layerResults })

    const reconciliationLayers = {}
    for (const layer of ZONING_ARCHIVE.layers) {
      const { detail, overview, quarantineReasons } = layerResults[layer]
      reconciliationLayers[layer] = reconcileLayer({
        layer,
        snapshot: snapshots[layer],
        sourceLayer: checked.layers[layer],
        detail,
        overview,
        quarantineReasons,
      })
    }
    const totalSource = Object.values(reconciliationLayers).reduce((sum, item) => sum + item.sourceCount, 0)
    const totalAccepted = Object.values(reconciliationLayers).reduce((sum, item) => sum + item.acceptedCount, 0)
    const totalExported = Object.values(reconciliationLayers).reduce((sum, item) => sum + item.exportedCount, 0)
    const totalOverview = Object.values(reconciliationLayers).reduce((sum, item) => sum + item.overviewCount, 0)
    const totalExcluded = Object.values(reconciliationLayers).reduce((sum, item) => sum + item.excludedCount, 0)
    const totalRejected = Object.values(reconciliationLayers).reduce((sum, item) => sum + item.rejectedCount, 0)
    const totalDuplicate = Object.values(reconciliationLayers).reduce((sum, item) => sum + item.duplicateCount, 0)
    const totalRepaired = Object.values(reconciliationLayers).reduce((sum, item) => sum + item.repairedCount, 0)
    if (totalSource !== totalAccepted + totalRejected + totalDuplicate) throw new Error("zoning archive: total source count reconciliation failed")
    if (totalExported !== totalAccepted) throw new Error("zoning archive: total exported count reconciliation failed")
    const builtAt = new Date().toISOString()
    const reconciliation = {
      schemaVersion: 1,
      generation,
      scope: ZONING_ARCHIVE.scope,
      builtAt,
      sourceFingerprint: checked.sourceFingerprint,
      sourceModifiedAt: checked.sourceModifiedAt,
      sourceCheckedAt: checked.checkedAt,
      sourceCount: totalSource,
      acceptedCount: totalAccepted,
      exportedCount: totalExported,
      overviewCount: totalOverview,
      excludedCount: totalExcluded,
      rejectedCount: totalRejected,
      duplicateCount: totalDuplicate,
      repairedCount: totalRepaired,
      reconciliationPassed: true,
      layers: reconciliationLayers,
      archive: { filename: ZONING_ARCHIVE.archiveFilename, bytes: archiveBytes, sha256: archiveSha256, ...header },
      validation,
      notes: [
        "Source counts are the official ArcGIS snapshots ingested into a throwaway PostGIS workspace; no production Supabase or worker Neon database was read or written.",
        "Accepted features are exported with the same normalisation, zone-group classification, feature keys and display-geometry simplification used by the existing zoning publication pipeline.",
        "Excluded features are rejected/duplicate geometries already quarantined by the established ingest pipeline; quarantine reasons are recorded per layer.",
        "Overview features are grouped by authority and zone group from the same active snapshots and must sum to the accepted feature count.",
        "The build fails closed if source-minus-excluded does not equal exported features, if the overview sum differs, or if the live official source fingerprint changes during the build.",
      ],
    }
    const manifest = {
      schemaVersion: 1,
      generation,
      scope: ZONING_ARCHIVE.scope,
      builtAt,
      sourceFingerprint: checked.sourceFingerprint,
      sourceModifiedAt: checked.sourceModifiedAt,
      sourceCheckedAt: checked.checkedAt,
      sourceVersions: Object.fromEntries(ZONING_ARCHIVE.layers.map((layer) => [layer, snapshots[layer].source_version])),
      attribution: ZONING_ARCHIVE.attribution,
      licence: ZONING_ARCHIVE.licence,
      licenceUrl: ZONING_ARCHIVE.licenceUrl,
      disclaimer: ZONING_ARCHIVE.disclaimer,
      minZoom: header.minZoom,
      maxZoom: header.maxZoom,
      overviewMaxZoom: ZONING_ARCHIVE.overviewMaxZoom,
      detailMinZoom: ZONING_ARCHIVE.detailMinZoom,
      tileLayerNames: [...ZONING_ARCHIVE.tileLayerNames],
      tilePathTemplate: `/api/zoning/tiles/${generation}/{z}/{x}/{y}.mvt`,
      archiveKey: `${ZONING_ARCHIVE.generationPrefix}${generation}/${ZONING_ARCHIVE.archiveFilename}`,
      archive: {
        filename: ZONING_ARCHIVE.archiveFilename,
        bytes: archiveBytes,
        sha256: archiveSha256,
        tileType: header.tileType,
      },
      propertyKeys: ZONING_ARCHIVE.propertyKeys,
      layers: Object.fromEntries(ZONING_ARCHIVE.layers.map((layer) => [layer, {
        datasetId: ZONING_ARCHIVE.datasetIds[layer],
        title: snapshots[layer].title,
        publisher: snapshots[layer].publisher,
        licence: snapshots[layer].licence,
        licenceUrl: snapshots[layer].licence_url,
        attribution: snapshots[layer].attribution,
        homepageUrl: snapshots[layer].homepage_url,
        sourceVersion: snapshots[layer].source_version,
        sourceModifiedAt: checked.layers[layer].sourceModifiedAt,
        featureCount: Number(snapshots[layer].accepted_count),
        overviewCount: reconciliationLayers[layer].overviewCount,
        zoneGroups: reconciliationLayers[layer].zoneGroups,
        coverageNotes: ZONING_ARCHIVE_DATASETS[layer].coverageNotes,
        scopeNote: ZONING_ARCHIVE_DATASETS[layer].scopeNote,
      }])),
      coverage: {
        totalSourceFeatures: totalSource,
        totalAcceptedFeatures: totalAccepted,
        totalExportedFeatures: totalExported,
        totalOverviewFeatures: totalOverview,
        excludedCount: totalExcluded,
        rejectedCount: totalRejected,
        duplicateCount: totalDuplicate,
        repairedCount: totalRepaired,
        reconciliationPassed: true,
        byLayer: Object.fromEntries(ZONING_ARCHIVE.layers.map((layer) => [layer, {
          sourceFeatures: reconciliationLayers[layer].sourceCount,
          acceptedFeatures: reconciliationLayers[layer].acceptedCount,
          exportedFeatures: reconciliationLayers[layer].exportedCount,
          overviewFeatures: reconciliationLayers[layer].overviewCount,
          excluded: reconciliationLayers[layer].excludedCount,
          rejected: reconciliationLayers[layer].rejectedCount,
          duplicates: reconciliationLayers[layer].duplicateCount,
          repaired: reconciliationLayers[layer].repairedCount,
          quarantineReasons: reconciliationLayers[layer].quarantineReasons,
        }])),
      },
      build: {
        durationMs: Date.now() - started,
        archiveBytes,
        archiveSha256,
        overviewFeatureCount: totalOverview,
        detailFeatureCount: totalExported,
      },
    }
    const reconciliationPath = path.join(out, `${generation}.reconciliation.json`)
    const manifestPath = path.join(out, "manifest.json")
    await writeFile(reconciliationPath, JSON.stringify(reconciliation, null, 2))
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2))
    return { archivePath, manifestPath, reconciliationPath, manifest, reconciliation }
  } finally {
    await client.end().catch(() => {})
  }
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
  const result = await buildZoningArchive({
    workDir: args["work-dir"],
    outputDir: args["output-dir"],
    tippecanoeBin: args["tippecanoe-bin"],
    log: (line) => console.log(line),
  })
  console.log(JSON.stringify({
    archive: result.archivePath,
    manifest: result.manifestPath,
    reconciliation: result.reconciliationPath,
    generation: result.manifest.generation,
    archiveBytes: result.manifest.archive.bytes,
    archiveSha256: result.manifest.archive.sha256,
    sourceFeatures: result.manifest.coverage.totalSourceFeatures,
    exportedFeatures: result.manifest.coverage.totalExportedFeatures,
    overviewFeatures: result.manifest.coverage.totalOverviewFeatures,
    excluded: result.manifest.coverage.excludedCount,
  }, null, 2))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((error) => {
    console.error(error?.stack || error)
    process.exit(1)
  })
}
