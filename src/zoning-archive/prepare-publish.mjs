import { readFile, writeFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { ZONING_ARCHIVE } from "./config.mjs"
import { preparePmtilesPublish } from "../pmtiles-archive/publish.mjs"

export function prepareZoningArchivePublish(newManifest, previousManifest) {
  return preparePmtilesPublish({
    name: "zoning archive",
    generationPrefix: ZONING_ARCHIVE.generationPrefix,
    newManifest,
    previousManifest,
  })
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
  const result = prepareZoningArchivePublish(newManifest, previousManifest)
  await writeFile(args.manifest, JSON.stringify(result.manifest, null, 2))
  if (args["cleanup-out"]) await writeFile(args["cleanup-out"], JSON.stringify(result.cleanupKeys, null, 2))
  console.log(JSON.stringify({ generation: result.manifest.generation, retained: result.retainedGenerations, cleanupKeys: result.cleanupKeys }, null, 2))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error?.stack || error)
    process.exit(1)
  })
}
