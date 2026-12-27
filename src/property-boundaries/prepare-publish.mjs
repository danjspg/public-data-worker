import { readFile, writeFile } from "node:fs/promises"
import { PROPERTY_BOUNDARIES } from "./config.mjs"
import { preparePmtilesPublish } from "../pmtiles-archive/publish.mjs"

export function preparePropertyBoundariesPublish(newManifest, previousManifest) {
  return preparePmtilesPublish({
    name: "property-boundaries",
    generationPrefix: PROPERTY_BOUNDARIES.generationPrefix,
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
