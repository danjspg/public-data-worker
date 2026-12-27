import { createHash } from "node:crypto"
import { createReadStream, createWriteStream } from "node:fs"
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { spawnSync } from "node:child_process"
import { createInterface } from "node:readline"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { PROPERTY_BOUNDARIES, propertyBoundariesGeneration } from "./config.mjs"
import { checkPropertyBoundariesSource } from "./source.mjs"

function run(command, args, { cwd, allowFailure = false, inherit = false } = {}) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: inherit ? ["ignore", "inherit", "inherit"] : ["ignore", "pipe", "pipe"],
  })
  if (result.error) {
    if (allowFailure) return { status: 1, stdout: "", stderr: String(result.error) }
    throw result.error
  }
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`${command} ${args.join(" ")} failed (${result.status})\n${result.stdout ?? ""}\n${result.stderr ?? ""}`)
  }
  return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? "" }
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256")
    createReadStream(filePath)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")))
  })
}

async function downloadFile(url, destination, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    redirect: "follow",
    headers: { "user-agent": "OpenListPropertyBoundariesBuild/1.0 (+https://www.openlist.ie)" },
    signal: AbortSignal.timeout(20 * 60 * 1000),
  })
  if (!response.ok || !response.body) throw new Error(`Download failed (${response.status}) for ${url}`)
  const partial = `${destination}.partial`
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial))
  await rm(destination, { force: true })
  const bytes = (await stat(partial)).size
  if (bytes < 1024) throw new Error(`Download too small (${bytes} bytes) for ${url}`)
  await import("node:fs/promises").then(({ rename }) => rename(partial, destination))
  return bytes
}

function parseScalar(value) {
  if (value === "(null)" || value === "NULL" || value === "") return null
  if (/^-?\d+$/.test(value)) return Number(value)
  if (/^-?\d+\.\d+$/.test(value)) return Number(value)
  return value
}

function parseOgrInfoScalars(stdout) {
  const result = {}
  for (const line of stdout.split(/\r?\n/)) {
    const match = /^([A-Za-z0-9_]+) \([^)]*\) = (.*)$/.exec(line.trim())
    if (match) result[match[1]] = parseScalar(match[2].trim())
  }
  return result
}

function geometryMetadata(gpkg) {
  const out = run("sqlite3", [gpkg, "SELECT table_name || '|' || column_name FROM gpkg_geometry_columns;"])
  const line = out.stdout.split(/\r?\n/).find((candidate) => candidate.includes("|"))
  if (!line) throw new Error(`No GeoPackage geometry metadata found in ${gpkg}`)
  const [table, column] = line.split("|")
  if (!table || !column) throw new Error(`Invalid GeoPackage geometry metadata in ${gpkg}`)
  return { table: table.replaceAll('"', '""'), column: column.replaceAll('"', '""') }
}

function quoteSql(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

function scopeWhere(scope, countyColumn = "COUNTY_NAM") {
  if (scope === "cork") return `"${countyColumn}" = ${quoteSql(PROPERTY_BOUNDARIES.pilotCounty)}`
  if (scope === "national") return "1 = 1"
  throw new Error(`Unsupported property boundaries scope: ${scope}`)
}

function sourceStats(gpkg, layer, geomColumn, whereClause) {
  const sql = `SELECT COUNT(*) AS source_count, ` +
    `SUM(CASE WHEN "${geomColumn}" IS NULL OR ST_IsEmpty("${geomColumn}") THEN 1 ELSE 0 END) AS empty_count, ` +
    `SUM(CASE WHEN "${geomColumn}" IS NOT NULL AND NOT ST_IsEmpty("${geomColumn}") AND NOT ST_IsValid("${geomColumn}") THEN 1 ELSE 0 END) AS invalid_count ` +
    `FROM "${layer}" WHERE ${whereClause}`
  const result = run("ogrinfo", ["-ro", "-dialect", "SQLite", "-sql", sql, gpkg])
  const scalars = parseOgrInfoScalars(result.stdout)
  return {
    sourceCount: Number(scalars.source_count ?? 0),
    emptyCount: Number(scalars.empty_count ?? 0),
    invalidCount: Number(scalars.invalid_count ?? 0),
  }
}

function sampleIds(gpkg, layer, geomColumn, condition) {
  const sql = `SELECT OBJECTID AS objectid, SP_ID AS sp_id FROM "${layer}" WHERE ${condition} ORDER BY OBJECTID LIMIT 50`
  const result = run("ogrinfo", ["-ro", "-dialect", "SQLite", "-sql", sql, gpkg], { allowFailure: true })
  const rows = []
  let current = null
  for (const raw of result.stdout.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("Layer name:") || line.startsWith("OGRFeature")) continue
    const objectMatch = /^OBJECTID \(Integer[^)]*\) = (.+)$/.exec(line)
    if (objectMatch) {
      if (current) rows.push(current)
      current = { objectId: parseScalar(objectMatch[1].trim()), spId: null }
      continue
    }
    const spMatch = /^sp_id \(Integer[^)]*\) = (.+)$/.exec(line)
    if (spMatch && current) current.spId = parseScalar(spMatch[1].trim())
  }
  if (current) rows.push(current)
  return rows.slice(0, 50)
}

async function normaliseGeoJsonSeq({ inputPath, outputPath, tenure }) {
  const input = createReadStream(inputPath, { encoding: "utf8" })
  const output = createWriteStream(outputPath, { encoding: "utf8" })
  const rl = createInterface({ input, crlfDelay: Infinity })
  let count = 0
  let bytes = 0
  const hash = createHash("sha256")
  for await (const raw of rl) {
    const line = raw.trim()
    if (!line) continue
    let feature
    try {
      feature = JSON.parse(line.replace(/^,\s*/, ""))
    } catch {
      continue
    }
    if (feature?.type !== "Feature" || !feature.geometry) continue
    const properties = feature.properties ?? {}
    const spId = properties.SP_ID ?? properties.sp_id ?? null
    const county = properties.COUNTY_NAM ?? properties.county ?? null
    const normalised = {
      type: "Feature",
      ...(spId !== null ? { id: spId } : {}),
      properties: {
        sp_id: spId === null || spId === undefined ? null : Number.isFinite(Number(spId)) ? Number(spId) : spId,
        county: county === null || county === undefined ? null : String(county),
        tenure,
      },
      geometry: feature.geometry,
    }
    const text = `${JSON.stringify(normalised)}\n`
    count += 1
    bytes += Buffer.byteLength(text)
    hash.update(text)
    if (!output.write(text)) await new Promise((resolve) => output.once("drain", resolve))
  }
  await new Promise((resolve, reject) => {
    output.end()
    output.on("finish", resolve)
    output.on("error", reject)
  })
  return { count, bytes, sha256: hash.digest("hex") }
}

async function exportDataset({ key, dataset, gpkg, workDir, scope, whereClause }) {
  const { table, column } = geometryMetadata(gpkg)
  const stats = sourceStats(gpkg, table, column, whereClause)
  const rawExport = path.join(workDir, `${key}.geojsonseq`)
  const ogrArgs = [
    "-f", "GeoJSONSeq",
    "-t_srs", "EPSG:4326",
    "-makevalid",
    "-where", whereClause,
    "-select", "SP_ID,COUNTY_NAM",
    rawExport,
    gpkg,
    table,
  ]
  run("ogr2ogr", ogrArgs, { inherit: true })
  const rawBytes = (await stat(rawExport)).size
  const normalisedPath = path.join(workDir, `${key}-normalised.geojsonseq`)
  const normalised = await normaliseGeoJsonSeq({ inputPath: rawExport, outputPath: normalisedPath, tenure: key })
  const excludedCount = stats.emptyCount
  const quarantinedCount = Math.max(0, stats.sourceCount - excludedCount - normalised.count)
  const reconciled = {
    key,
    title: dataset.title,
    itemId: dataset.itemId,
    layer: table,
    geometryColumn: column,
    sourceCount: stats.sourceCount,
    processedCount: normalised.count,
    excludedCount,
    repairedCount: stats.invalidCount,
    quarantinedCount,
    exportedCount: normalised.count,
    rawExportBytes: rawBytes,
    normalisedBytes: normalised.bytes,
    normalisedSha256: normalised.sha256,
    filters: whereClause,
    state: excludedCount + quarantinedCount === 0 ? "complete" : (normalised.count > 0 ? "complete_with_exclusions" : "incomplete"),
    emptyOrNullExamples: excludedCount > 0 ? sampleIds(gpkg, table, column, `"${column}" IS NULL OR ST_IsEmpty("${column}")`) : [],
    invalidRepairExamples: stats.invalidCount > 0 ? sampleIds(gpkg, table, column, `"${column}" IS NOT NULL AND NOT ST_IsEmpty("${column}") AND NOT ST_IsValid("${column}")`) : [],
  }
  if (reconciled.processedCount !== reconciled.sourceCount - excludedCount) {
    throw new Error(`${key}: exported ${reconciled.processedCount} features; expected ${reconciled.sourceCount - excludedCount} after excluding ${excludedCount} empty/null geometries. Refusing to publish.`)
  }
  return { ...reconciled, normalisedPath }
}

function readPmtilesHeader(filePath) {
  const fd = spawnSync("node", ["-e", "process.stdout.write(require('fs').readFileSync(process.argv[1]).subarray(0,127).toString('hex'))", filePath], { encoding: "utf8" })
  if (fd.status !== 0) throw new Error(`Unable to inspect PMTiles header: ${fd.stderr}`)
  const buffer = Buffer.from(fd.stdout.trim(), "hex")
  if (buffer.length < 127) throw new Error("PMTiles archive header is shorter than 127 bytes")
  if (buffer.toString("ascii", 0, 2) !== "PM") throw new Error("Archive does not have a PMTiles header signature")
  const specVersion = buffer[7]
  if (specVersion !== 3) throw new Error(`Unsupported PMTiles spec version ${specVersion}`)
  const tileType = buffer[99]
  const minZoom = buffer[100]
  const maxZoom = buffer[101]
  if (tileType !== 1) throw new Error(`PMTiles archive tile type is ${tileType}, expected MVT (1)`)
  return { specVersion, tileType, minZoom, maxZoom }
}

export async function buildPropertyBoundaries({
  scope = "national",
  workDir,
  outputDir,
  sourceState = null,
  fetchImpl = fetch,
  tippecanoeBin = process.env.TIPPECANOE_BIN || "tippecanoe",
  skipDownload = false,
}) {
  if (!["cork", "national"].includes(scope)) throw new Error(`Unsupported scope ${scope}`)
  const work = path.resolve(workDir || path.join(process.cwd(), ".property-boundaries-work"))
  const out = path.resolve(outputDir || path.join(process.cwd(), "property-boundaries-output"))
  await mkdir(work, { recursive: true })
  await mkdir(out, { recursive: true })
  const checked = sourceState ?? await checkPropertyBoundariesSource({ fetchImpl })
  const generation = propertyBoundariesGeneration(checked.sourceFingerprint, checked.sourceModifiedAt)
  const scopedGeneration = scope === "cork" ? `${generation}-cork-pilot` : generation
  const whereClause = scopeWhere(scope)
  const datasets = {}

  for (const [key, dataset] of Object.entries(PROPERTY_BOUNDARIES.datasets)) {
    const gpkg = path.join(work, `${key}.gpkg`)
    if (!skipDownload || !(await stat(gpkg).catch(() => null))) {
      console.log(`Downloading ${dataset.title} (${scope})...`)
      await downloadFile(dataset.downloadUrl, gpkg, fetchImpl)
    }
    const exported = await exportDataset({ key, dataset, gpkg, workDir: work, scope, whereClause })
    datasets[key] = exported
    console.log(JSON.stringify({
      dataset: key,
      sourceCount: exported.sourceCount,
      processedCount: exported.processedCount,
      excludedCount: exported.excludedCount,
      repairedCount: exported.repairedCount,
      quarantinedCount: exported.quarantinedCount,
    }))
  }

  const combinedPath = path.join(work, "parcels.geojsonseq")
  const combined = createWriteStream(combinedPath)
  for (const key of Object.keys(datasets)) {
    await pipeline(createReadStream(datasets[key].normalisedPath), combined, { end: false })
  }
  await new Promise((resolve, reject) => {
    combined.end()
    combined.on("finish", resolve)
    combined.on("error", reject)
  })

  const archiveName = scope === "cork" ? "property-boundaries-cork-pilot.pmtiles" : "property-boundaries-ireland.pmtiles"
  const archivePath = path.join(out, archiveName)
  const tippecanoeArgs = [
    "-o", archivePath,
    "-f",
    "-l", "parcels",
    "-Z", "0",
    "-z", String(PROPERTY_BOUNDARIES.maxZoom),
    "-P",
    "--drop-densest-as-needed",
    "--name", "OpenList Property Boundaries",
    "--attribution", PROPERTY_BOUNDARIES.attribution,
    "--description", PROPERTY_BOUNDARIES.disclaimer,
    "--maximum-tile-bytes", "750000",
    combinedPath,
  ]
  console.log(`Running ${tippecanoeBin} ${tippecanoeArgs.join(" ")}`)
  const tippecanoe = spawnSync(tippecanoeBin, tippecanoeArgs, { stdio: "inherit" })
  if (tippecanoe.error) throw tippecanoe.error
  if (tippecanoe.status !== 0) throw new Error(`${tippecanoeBin} exited with ${tippecanoe.status}`)
  const archiveBytes = (await stat(archivePath)).size
  const archiveSha256 = await sha256File(archivePath)
  const header = readPmtilesHeader(archivePath)

  const datasetReconciliation = {}
  let totals = { sourceCount: 0, processedCount: 0, excludedCount: 0, repairedCount: 0, quarantinedCount: 0, exportedCount: 0 }
  for (const [key, dataset] of Object.entries(datasets)) {
    const { normalisedPath, ...record } = dataset
    datasetReconciliation[key] = record
    totals = {
      sourceCount: totals.sourceCount + record.sourceCount,
      processedCount: totals.processedCount + record.processedCount,
      excludedCount: totals.excludedCount + record.excludedCount,
      repairedCount: totals.repairedCount + record.repairedCount,
      quarantinedCount: totals.quarantinedCount + record.quarantinedCount,
      exportedCount: totals.exportedCount + record.exportedCount,
    }
  }
  if (totals.exportedCount !== totals.sourceCount - totals.excludedCount) {
    throw new Error("Reconciliation failed: exported features do not match source minus exclusions.")
  }
  const reconciliation = {
    schemaVersion: 1,
    scope: scope === "cork" ? "cork-pilot" : "national",
    generatedAt: new Date().toISOString(),
    generation: scopedGeneration,
    sourceFingerprint: checked.sourceFingerprint,
    sourceModifiedAt: checked.sourceModifiedAt,
    sourceCheckedAt: checked.checkedAt,
    sourceCount: totals.sourceCount,
    processedCount: totals.processedCount,
    exportedCount: totals.exportedCount,
    excludedCount: totals.excludedCount,
    repairedCount: totals.repairedCount,
    quarantinedCount: totals.quarantinedCount,
    totals,
    datasets: datasetReconciliation,
    archive: { filename: archiveName, bytes: archiveBytes, sha256: archiveSha256, ...header },
    myrtleville: checked.myrtleville,
    notes: [
      "Source rows were counted directly from the official GeoPackage query with the same scope filter.",
      "Null/empty geometries are excluded and documented as exclusions.",
      "Invalid geometries are repaired with OGR -makevalid during conversion; counts are taken before repair.",
      "Any source rows not exported beyond null/empty exclusions are recorded as quarantined; the build refuses to publish if reconciliation fails.",
      "Public tile attributes contain only sp_id, county and tenure; parcel measurements are intentionally not exported or displayed.",
    ],
  }
  const manifest = {
    schemaVersion: 1,
    generation: scopedGeneration,
    scope: reconciliation.scope,
    builtAt: new Date().toISOString(),
    sourceFingerprint: checked.sourceFingerprint,
    sourceModifiedAt: checked.sourceModifiedAt,
    sourcePublishedAt: checked.sourceModifiedAt,
    sourceName: "Tailte Éireann Cadastral Parcels Freehold and Leasehold",
    sourceUrl: PROPERTY_BOUNDARIES.sourceUrl,
    sourcePolicyUrl: PROPERTY_BOUNDARIES.sourcePolicyUrl,
    boundaryGuidanceUrl: PROPERTY_BOUNDARIES.boundaryGuidanceUrl,
    dataGovieUrls: Object.values(PROPERTY_BOUNDARIES.datasets).map((dataset) => dataset.dataGovieUrl),
    attribution: PROPERTY_BOUNDARIES.attribution,
    licence: PROPERTY_BOUNDARIES.licence,
    licenceUrl: PROPERTY_BOUNDARIES.licenceUrl,
    disclaimer: PROPERTY_BOUNDARIES.disclaimer,
    landDirectUrl: PROPERTY_BOUNDARIES.landDirectUrl,
    minZoom: header.minZoom,
    maxZoom: header.maxZoom,
    tileLayer: "parcels",
    tilePathTemplate: `/api/property-boundaries/tiles/${scopedGeneration}/{z}/{x}/{y}.mvt`,
    archiveKey: `${PROPERTY_BOUNDARIES.generationPrefix}${scopedGeneration}/${archiveName}`,
    archive: { filename: archiveName, bytes: archiveBytes, sha256: archiveSha256, tileType: header.tileType },
    coverage: {
      totalSourceFeatures: totals.sourceCount,
      totalExportedFeatures: totals.exportedCount,
      byDataset: Object.fromEntries(Object.entries(datasetReconciliation).map(([key, value]) => [key, {
        sourceFeatures: value.sourceCount,
        exportedFeatures: value.exportedCount,
        excluded: value.excludedCount,
        repaired: value.repairedCount,
        quarantined: value.quarantinedCount,
      }])),
    },
  }
  const reconciliationPath = path.join(out, `${scopedGeneration}.reconciliation.json`)
  const manifestPath = path.join(out, "manifest.json")
  await writeFile(reconciliationPath, JSON.stringify(reconciliation, null, 2))
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2))
  return { archivePath, manifestPath, reconciliationPath, manifest, reconciliation }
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
  const result = await buildPropertyBoundaries({
    scope: args.scope || "national",
    workDir: args["work-dir"],
    outputDir: args["output-dir"],
    skipDownload: args["skip-download"] === "true",
  })
  console.log(JSON.stringify({
    archive: result.archivePath,
    manifest: result.manifestPath,
    reconciliation: result.reconciliationPath,
    generation: result.manifest.generation,
    archiveBytes: result.manifest.archive.bytes,
    archiveSha256: result.manifest.archive.sha256,
    sourceCount: result.manifest.coverage.totalSourceFeatures,
    exportedCount: result.manifest.coverage.totalExportedFeatures,
  }, null, 2))
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  main().catch((error) => {
    console.error(error?.stack || error)
    process.exit(1)
  })
}
