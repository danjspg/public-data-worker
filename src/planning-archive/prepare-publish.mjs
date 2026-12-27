import { readFile, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { PLANNING_ARCHIVE } from "./config.mjs"

function assertArchiveRecord(record, kind) {
  if (!record || typeof record !== "object") throw new Error(`planning archive ${kind} record is missing`)
  if (typeof record.generation !== "string" || !record.generation) throw new Error(`planning archive ${kind} generation is missing`)
  if (typeof record.archiveKey !== "string" || !record.archiveKey.startsWith(PLANNING_ARCHIVE.generationPrefix)) {
    throw new Error(`planning archive ${kind} archiveKey is outside the dedicated planning prefix`)
  }
  if (!record.archive || typeof record.archive !== "object") throw new Error(`planning archive ${kind} archive metadata is missing`)
  if (typeof record.archive.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(record.archive.sha256)) {
    throw new Error(`planning archive ${kind} archive checksum is invalid`)
  }
  if (!Number.isInteger(record.archive.bytes) || record.archive.bytes <= 0) {
    throw new Error(`planning archive ${kind} archive size is invalid`)
  }
}

function listRecordEntries(manifest) {
  const entries = []
  if (!manifest || typeof manifest !== "object") return entries
  if (manifest.archiveKey && manifest.generation) {
    entries.push({ kind: "base", generation: manifest.generation, archiveKey: manifest.archiveKey })
  }
  if (manifest.overlay && typeof manifest.overlay === "object") {
    entries.push({ kind: "overlay", generation: manifest.overlay.generation, archiveKey: manifest.overlay.archiveKey })
  }
  for (const item of Array.isArray(manifest.retainedGenerations) ? manifest.retainedGenerations : []) {
    if (item?.archiveKey && item?.generation) {
      entries.push({
        kind: item.kind === "overlay" ? "overlay" : "base",
        generation: item.generation,
        archiveKey: item.archiveKey,
      })
    }
  }
  return entries
}

/**
 * Retains the new base/overlay archives and, when different, the previous
 * published manifest's current base/overlay archives. Older retained
 * generations are returned as bounded cleanup keys inside the planning prefix.
 */
export function preparePlanningArchivePublish(newManifest, previousManifest) {
  if (!newManifest || typeof newManifest !== "object") throw new Error("New planning archive manifest is required.")
  if (typeof newManifest.generation !== "string") throw new Error("New planning archive manifest generation is missing.")
  if (!newManifest.archiveKey || !newManifest.archiveKey.startsWith(PLANNING_ARCHIVE.generationPrefix)) {
    throw new Error("New planning archive archiveKey is outside the dedicated planning prefix.")
  }
  assertArchiveRecord({ generation: newManifest.generation, archiveKey: newManifest.archiveKey, archive: newManifest.archive }, "base")
  if (newManifest.overlay) assertArchiveRecord(newManifest.overlay, "overlay")

  const newEntries = [
    { kind: "base", generation: newManifest.generation, archiveKey: newManifest.archiveKey },
  ]
  if (newManifest.overlay) {
    newEntries.push({
      kind: "overlay",
      generation: newManifest.overlay.generation,
      archiveKey: newManifest.overlay.archiveKey,
    })
  }

  const retained = new Map()
  for (const entry of newEntries) retained.set(`${entry.kind}:${entry.generation}`, entry)

  const priorEntries = listRecordEntries(previousManifest)
  if (previousManifest && typeof previousManifest === "object") {
    // Keep the immediately previous current base and overlay generations for
    // rollback. A base rebuild resets the overlay, so keep the previous
    // manifest's base and overlay together.
    const previousCurrent = []
    if (previousManifest.generation && previousManifest.archiveKey) {
      previousCurrent.push({ kind: "base", generation: previousManifest.generation, archiveKey: previousManifest.archiveKey })
    }
    if (previousManifest.overlay?.generation && previousManifest.overlay?.archiveKey) {
      previousCurrent.push({
        kind: "overlay",
        generation: previousManifest.overlay.generation,
        archiveKey: previousManifest.overlay.archiveKey,
      })
    }
    for (const entry of previousCurrent) {
      if (entry.archiveKey.startsWith(PLANNING_ARCHIVE.generationPrefix)) {
        retained.set(`${entry.kind}:${entry.generation}`, entry)
      }
    }
  }

  const cleanupKeys = [...new Set(priorEntries
    .map((entry) => entry.archiveKey)
    .filter((key) => key.startsWith(PLANNING_ARCHIVE.generationPrefix))
    .filter((key) => ![...retained.values()].some((entry) => entry.archiveKey === key)))]
    .sort()

  const retainedGenerations = [...retained.values()].sort((left, right) => {
    if (left.kind !== right.kind) return left.kind === "base" ? -1 : 1
    return String(right.generation).localeCompare(String(left.generation))
  })
  return {
    manifest: { ...newManifest, retainedGenerations },
    retainedGenerations,
    cleanupKeys,
  }
}

async function main() {
  const args = Object.fromEntries(process.argv.slice(2).filter((arg) => arg.startsWith("--")).map((arg) => {
    const [key, ...rest] = arg.slice(2).split("=")
    return [key, rest.length ? rest.join("=") : "true"]
  }))
  if (!args.manifest) throw new Error("--manifest=<path> is required")
  const newManifest = JSON.parse(await readFile(args.manifest, "utf8"))
  const previousManifest = args.previous && args.previous !== "none"
    ? JSON.parse(await readFile(args.previous, "utf8"))
    : null
  const result = preparePlanningArchivePublish(newManifest, previousManifest)
  await writeFile(args.manifest, JSON.stringify(result.manifest, null, 2) + "\n")
  if (args["cleanup-out"]) await writeFile(args["cleanup-out"], JSON.stringify(result.cleanupKeys, null, 2) + "\n")
  console.log(JSON.stringify({
    generation: result.manifest.generation,
    overlayGeneration: result.manifest.overlay?.generation ?? null,
    retained: result.retainedGenerations,
    cleanupKeys: result.cleanupKeys,
  }, null, 2))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error?.stack || error)
    process.exit(1)
  })
}
