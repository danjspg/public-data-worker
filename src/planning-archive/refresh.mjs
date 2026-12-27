import { appendFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import {
  PLANNING_ARCHIVE,
  planningArchiveManifestUrl,
} from "./config.mjs"
import { checkPlanningArchiveRefresh, createPlanningArchiveSourceFromEnv } from "./source.mjs"

export { checkPlanningArchiveRefresh }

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
  const forced = args["force-kind"] || process.env.PLANNING_ARCHIVE_FORCE_KIND || null
  const forceKind = forced === "base" || forced === "overlay" ? forced : null
  const manifestUrl = args["manifest-url"] || planningArchiveManifestUrl()
  let source = null
  // Avoid requiring Supabase credentials when a forced base build is requested
  // or when no published manifest exists yet.
  try {
    source = createPlanningArchiveSourceFromEnv(process.env)
  } catch {
    source = null
  }
  const result = await checkPlanningArchiveRefresh({
    manifestUrl,
    source,
    forceKind,
  })
  const outputPath = process.env.GITHUB_OUTPUT
  if (outputPath) {
    await appendFile(outputPath, [
      `kind=${result.kind}`,
      `reason=${result.reason}`,
      `changed_count=${result.changedCount ?? ""}`,
      `published_generation=${result.published?.manifest?.generation ?? ""}`,
      `source_cutoff_at=${result.published?.manifest?.sourceCutoffAt ?? ""}`,
      "",
    ].join("\n"))
  }
  const reportPath = process.env.PLANNING_ARCHIVE_REFRESH_REPORT || ""
  if (reportPath) {
    const { writeFile } = await import("node:fs/promises")
    await writeFile(reportPath, JSON.stringify(result, null, 2) + "\n")
  }
  console.log(JSON.stringify({
    kind: result.kind,
    reason: result.reason,
    changedCount: result.changedCount,
    publishedGeneration: result.published?.manifest?.generation ?? null,
    overlayGeneration: result.published?.manifest?.overlay?.generation ?? null,
    sourceCutoffAt: result.published?.manifest?.sourceCutoffAt ?? null,
    apasPermitted: result.policy?.apasPermitted ?? false,
    excludedAuthorities: result.policy?.excludedAuthorities ?? [],
  }, null, 2))
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error?.stack || error)
    process.exit(1)
  })
}

export { PLANNING_ARCHIVE }
