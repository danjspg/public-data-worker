import { createHash } from "node:crypto"
import { createReadStream } from "node:fs"

function isManifest(value) {
  return Boolean(value && typeof value === "object" && typeof value.generation === "string" && typeof value.archiveKey === "string")
}

/**
 * Shared immutable-generation publish retention for OpenList PMTiles archives.
 * Keeps the new generation and the immediately previous generation only and
 * returns bounded cleanup keys restricted to the archive's own prefix.
 */
export function preparePmtilesPublish({
  name,
  generationPrefix,
  newManifest,
  previousManifest,
}) {
  if (!isManifest(newManifest)) throw new Error("New manifest is missing generation/archiveKey.")
  if (!newManifest.archiveKey.startsWith(generationPrefix)) {
    throw new Error(`New manifest archiveKey is outside the dedicated ${name} prefix.`)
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
  const finalManifest = { ...newManifest, retainedGenerations: [...retained.values()] }
  return {
    manifest: finalManifest,
    cleanupKeys: [...new Set(previousKeys)].filter((key) => key.startsWith(generationPrefix)),
    retainedGenerations: finalManifest.retainedGenerations,
  }
}

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256")
    createReadStream(filePath)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")))
  })
}

export function parseJsonObject(value) {
  if (typeof value !== "string") return value && typeof value === "object" ? value : null
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === "object" ? parsed : null
  } catch {
    return null
  }
}
