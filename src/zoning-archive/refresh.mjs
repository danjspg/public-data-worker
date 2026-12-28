import { appendFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { checkZoningArchiveSource, validateZoningArchiveSource } from "./source.mjs"
import { ZONING_ARCHIVE, zoningArchiveManifestUrl } from "./config.mjs"

async function fetchPublishedManifest(url, fetchImpl = fetch) {
  if (!url) return { available: false, manifest: null, error: "No published manifest URL configured." }
  try {
    const response = await fetchImpl(url, {
      headers: { accept: "application/json", "user-agent": "OpenListZoningArchiveRefresh/1.0" },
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

export async function checkZoningArchiveRefresh({
  manifestUrl = zoningArchiveManifestUrl(),
  fetchImpl = fetch,
  now = Date.now(),
} = {}) {
  const source = await checkZoningArchiveSource({ fetchImpl })
  const sourceValid = validateZoningArchiveSource(source)
  const published = await fetchPublishedManifest(manifestUrl, fetchImpl)
  const publishedFingerprint = published.manifest?.sourceFingerprint ?? null
  const changed = !published.available || publishedFingerprint !== source.sourceFingerprint
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now()
  const sourceModifiedMs = Date.parse(source.sourceModifiedAt)
  const builtAtMs = Date.parse(published.manifest?.builtAt ?? "")
  const ageDays = (timestamp) => Number.isFinite(timestamp) ? Math.max(0, Math.floor((nowMs - timestamp) / 86400000)) : null
  return {
    schemaVersion: 1,
    mode: "refresh-check",
    source,
    sourceValid,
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
      stale: Number.isFinite(sourceModifiedMs) ? nowMs - sourceModifiedMs > ZONING_ARCHIVE.sourceModifiedStaleDays * 86400000 : true,
    },
    unchanged: !changed,
    changed,
    reason: !sourceValid
      ? "source_validation_failed"
      : changed
        ? (!published.available ? "no-published-manifest" : "source-fingerprint-changed")
        : "source-unchanged",
  }
}

async function main() {
  const args = process.argv.slice(2)
  const manifestUrlArg = args.find((arg) => arg.startsWith("--manifest-url="))
  const result = await checkZoningArchiveRefresh({
    manifestUrl: manifestUrlArg ? manifestUrlArg.slice("--manifest-url=".length) : zoningArchiveManifestUrl(),
  })
  const outputPath = process.env.GITHUB_OUTPUT
  if (outputPath) {
    await appendFile(outputPath, [
      `changed=${result.changed}`,
      `unchanged=${result.unchanged}`,
      `reason=${result.reason}`,
      `source_valid=${result.sourceValid}`,
      `source_fingerprint=${result.source.sourceFingerprint}`,
      `published_generation=${result.published.generation ?? ""}`,
      `source_modified_at=${result.source.sourceModifiedAt}`,
      `total_features=${result.source.totalFeatures}`,
      "",
    ].join("\n"))
  }
  console.log(JSON.stringify(result, null, 2))
  if (!result.sourceValid) process.exitCode = 1
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error?.stack || error)
    process.exit(1)
  })
}

export { ZONING_ARCHIVE }
