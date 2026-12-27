import { appendFile } from "node:fs/promises"
import { checkPropertyBoundariesSource } from "./source.mjs"
import { PROPERTY_BOUNDARIES, propertyBoundariesManifestUrl } from "./config.mjs"

async function fetchPublishedManifest(url) {
  if (!url) return { available: false, manifest: null, error: "No published manifest URL configured." }
  try {
    const response = await fetch(url, {
      headers: { accept: "application/json", "user-agent": "OpenListPropertyBoundariesRefresh/1.0" },
      signal: AbortSignal.timeout(30000),
    })
    if (!response.ok) return { available: false, manifest: null, error: `HTTP ${response.status}` }
    const manifest = await response.json()
    if (!manifest || typeof manifest !== "object" || !manifest.generation || !manifest.sourceFingerprint) {
      return { available: false, manifest: null, error: "Published manifest is missing required fields." }
    }
    return { available: true, manifest, error: null }
  } catch (error) {
    return { available: false, manifest: null, error: String(error?.message || error) }
  }
}

export async function checkPropertyBoundariesRefresh({
  manifestUrl = propertyBoundariesManifestUrl(),
  fetchImpl = fetch,
  includeMyrtleville = true,
} = {}) {
  const source = await checkPropertyBoundariesSource({ fetchImpl, includeMyrtleville })
  const published = await fetchPublishedManifest(manifestUrl)
  const publishedFingerprint = published.manifest?.sourceFingerprint ?? null
  const changed = !published.available || publishedFingerprint !== source.sourceFingerprint
  const now = Date.now()
  const sourceModifiedMs = Date.parse(source.sourceModifiedAt)
  const builtAtMs = Date.parse(published.manifest?.builtAt ?? "")
  const ageDays = (timestamp) => Number.isFinite(timestamp) ? Math.max(0, Math.floor((now - timestamp) / 86400000)) : null
  return {
    schemaVersion: 1,
    mode: "refresh-check",
    source,
    published: {
      manifestUrl,
      available: published.available,
      generation: published.manifest?.generation ?? null,
      sourceFingerprint: publishedFingerprint,
      sourceModifiedAt: published.manifest?.sourceModifiedAt ?? null,
      builtAt: published.manifest?.builtAt ?? null,
      error: published.error,
    },
    currency: {
      sourceModifiedAt: source.sourceModifiedAt,
      sourceAgeDays: ageDays(sourceModifiedMs),
      publishedBuiltAt: published.manifest?.builtAt ?? null,
      publishedAgeDays: ageDays(builtAtMs),
      stale: Number.isFinite(sourceModifiedMs) ? now - sourceModifiedMs > 400 * 86400000 : true,
    },
    myrtleville: source.myrtleville
      ? {
          baselineSourceModified: source.myrtleville.baselineSourceModified,
          matchesBaseline: source.myrtleville.matchesBaseline,
          containingFreeholdSpIds: source.myrtleville.containingFreeholdSpIds,
          intersectingFreeholdSpIds: source.myrtleville.intersectingFreeholdSpIds,
        }
      : null,
    unchanged: !changed,
    changed,
    reason: changed
      ? (!published.available ? "no-published-manifest" : "source-fingerprint-changed")
      : "source-unchanged",
  }
}

async function main() {
  const args = process.argv.slice(2)
  const manifestUrlArg = args.find((arg) => arg.startsWith("--manifest-url="))
  const result = await checkPropertyBoundariesRefresh({
    manifestUrl: manifestUrlArg ? manifestUrlArg.slice("--manifest-url=".length) : propertyBoundariesManifestUrl(),
  })
  const outputPath = process.env.GITHUB_OUTPUT
  if (outputPath) {
    await appendFile(outputPath, [
      `changed=${result.changed}`,
      `unchanged=${result.unchanged}`,
      `reason=${result.reason}`,
      `source_fingerprint=${result.source.sourceFingerprint}`,
      `published_generation=${result.published.generation ?? ""}`,
      `source_modified_at=${result.source.sourceModifiedAt}`,
      `total_features=${result.source.totalFeatures}`,
      "",
    ].join("\n"))
  }
  console.log(JSON.stringify(result, null, 2))
  if (result.changed && !process.env.PROPERTY_BOUNDARIES_ALLOW_CHANGE) {
    // Informational refresh checks remain successful so a workflow can decide whether to build.
  }
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  main().catch((error) => {
    console.error(error?.stack || error)
    process.exit(1)
  })
}

export { PROPERTY_BOUNDARIES }
