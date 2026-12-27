import { readFile, writeFile } from "node:fs/promises"
import { PROPERTY_BOUNDARIES } from "./config.mjs"

function isManifest(value) {
  return value && typeof value === "object" && typeof value.generation === "string" && typeof value.archiveKey === "string"
}

export function preparePropertyBoundariesPublish(newManifest, previousManifest) {
  if (!isManifest(newManifest)) throw new Error("New manifest is missing generation/archiveKey.")
  if (!newManifest.archiveKey.startsWith(PROPERTY_BOUNDARIES.generationPrefix)) {
    throw new Error("New manifest archiveKey is outside the dedicated property-boundaries prefix.")
  }
  const retained = new Map()
  retained.set(newManifest.generation, { generation: newManifest.generation, archiveKey: newManifest.archiveKey })
  if (isManifest(previousManifest) && previousManifest.generation !== newManifest.generation) {
    retained.set(previousManifest.generation, { generation: previousManifest.generation, archiveKey: previousManifest.archiveKey })
  }
  const previousKeys = []
  if (isManifest(previousManifest)) {
    if (Array.isArray(previousManifest.retainedGenerations)) {
      for (const item of previousManifest.retainedGenerations) {
        if (item && typeof item.archiveKey === "string" && !retained.has(item.generation)) previousKeys.push(item.archiveKey)
      }
    }
    if (!retained.has(previousManifest.generation)) previousKeys.push(previousManifest.archiveKey)
  }
  const finalManifest = {
    ...newManifest,
    retainedGenerations: [...retained.values()],
  }
  return {
    manifest: finalManifest,
    cleanupKeys: [...new Set(previousKeys)].filter((key) => key.startsWith(PROPERTY_BOUNDARIES.generationPrefix)),
    retainedGenerations: finalManifest.retainedGenerations,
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
  const result = preparePropertyBoundariesPublish(newManifest, previousManifest)
  await writeFile(args.manifest, JSON.stringify(result.manifest, null, 2))
  if (args["cleanup-out"]) await writeFile(args["cleanup-out"], JSON.stringify(result.cleanupKeys, null, 2))
  console.log(JSON.stringify({ generation: result.manifest.generation, retained: result.retainedGenerations, cleanupKeys: result.cleanupKeys }, null, 2))
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  main().catch((error) => {
    console.error(error?.stack || error)
    process.exit(1)
  })
}
