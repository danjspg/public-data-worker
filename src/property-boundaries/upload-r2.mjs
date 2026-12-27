// Uploads the validated national PMTiles archive to the dedicated R2 bucket.
// Wrangler's r2 object put REST endpoint is limited to 300 MiB, so this uses
// an ephemeral authenticated Worker with an R2 binding to assemble a
// multipart upload. The temporary Worker and its random token are deleted
// immediately after the object is verified.
import { randomBytes } from "node:crypto"
import { execFile } from "node:child_process"
import { mkdtemp, open, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)
const PART_BYTES = 64 * 1024 * 1024
const CLOUDFLARE_API_ORIGIN = "https://api.cloudflare.com/client/v4"

export const ARCHIVE_KEY_PATTERN = /^property-boundaries\/generations\/[a-z0-9-]{6,80}\/property-boundaries-ireland\.pmtiles$/

export function parseUploadArgs(argv = process.argv.slice(2)) {
  const args = {}
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (!arg.startsWith("--")) continue
    const equals = arg.indexOf("=")
    if (equals >= 0) {
      args[arg.slice(2, equals)] = arg.slice(equals + 1)
      continue
    }
    const key = arg.slice(2)
    const next = argv[index + 1]
    if (next !== undefined && !next.startsWith("--")) {
      args[key] = next
      index += 1
    } else {
      args[key] = "true"
    }
  }
  return args
}

export function planArchiveChunks(bytes, partBytes = PART_BYTES) {
  if (!Number.isInteger(bytes) || bytes <= 0) throw new Error("Archive size must be a positive integer")
  const count = Math.ceil(bytes / partBytes)
  return Array.from({ length: count }, (_, index) => {
    const offset = index * partBytes
    return { index, offset, length: Math.min(partBytes, bytes - offset) }
  })
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function cloudflareRequest(token, pathname, init = {}) {
  const response = await fetch(`${CLOUDFLARE_API_ORIGIN}${pathname}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json",
      "user-agent": "OpenListPropertyBoundariesUpload/1.0",
      ...(init.body ? { "content-type": "application/json" } : {}),
    },
    signal: AbortSignal.timeout(30000),
  })
  const text = await response.text().catch(() => "")
  let body = null
  try { body = text ? JSON.parse(text) : null } catch {}
  if (!response.ok || body?.success === false) {
    const errors = (body?.errors ?? []).map((error) => `${error.code || ""}:${error.message || ""}`).join(",")
    throw new Error(`Cloudflare API ${init.method || "GET"} ${pathname} failed: HTTP ${response.status} ${errors || text.slice(0, 200)}`)
  }
  return body
}

async function waitForHealth(url, token, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${url}/health`, {
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000),
      })
      const body = await response.text().catch(() => "")
      if (response.status === 200) {
        try {
          if (JSON.parse(body)?.ok === true) return
        } catch {}
        lastError = new Error(`health HTTP 200 unexpected body: ${body.slice(0, 200)}`)
      } else {
        lastError = new Error(`health HTTP ${response.status}: ${body.slice(0, 200)}`)
      }
    } catch (error) {
      lastError = error
    }
    await sleep(1000)
  }
  throw new Error(`Uploader Worker did not become healthy: ${lastError?.message || "timeout"}`)
}

async function resolveWorkerUrl({ deployOutput, token, accountId, workerName }) {
  const match = deployOutput.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/)
  if (match) return match[0]
  const payload = await cloudflareRequest(token, `/accounts/${accountId}/workers/subdomain`)
  const subdomain = payload?.result?.subdomain
  if (!subdomain) throw new Error("Could not resolve account workers.dev subdomain for temporary uploader Worker")
  return `https://${workerName}.${subdomain}.workers.dev`
}

async function uploadPartWithRetry({ baseUrl, token, uploadId, index, chunk, attempts = 3 }) {
  let lastError = null
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/chunk?upload=${encodeURIComponent(uploadId)}&index=${index}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/octet-stream",
          "content-length": String(chunk.byteLength),
        },
        body: chunk,
        signal: AbortSignal.timeout(120000),
      })
      const text = await response.text().catch(() => "")
      if (!response.ok) throw new Error(`HTTP ${response.status} server=${response.headers.get("server") || ""} cf-ray=${response.headers.get("cf-ray") || ""} body=${text.slice(0, 500)}`)
      const payload = JSON.parse(text)
      if (!payload?.ok || Number(payload.size) !== chunk.byteLength) throw new Error("uploaded part size mismatch")
      return payload
    } catch (error) {
      lastError = error
      if (attempt < attempts) await sleep(1500 * attempt)
    }
  }
  throw new Error(`Chunk ${index} upload failed: ${lastError?.message || lastError}`)
}

export async function uploadArchiveToR2({
  file,
  key,
  expectedBytes,
  bucket = process.env.PROPERTY_BOUNDARIES_BUCKET,
  accountId = process.env.CLOUDFLARE_ACCOUNT_ID,
  token = process.env.CLOUDFLARE_API_TOKEN,
  partBytes = PART_BYTES,
} = {}) {
  if (!file || !key) throw new Error("--file and --key are required")
  if (!ARCHIVE_KEY_PATTERN.test(key)) throw new Error("Refusing archive key outside property-boundaries generations prefix")
  if (!bucket || !accountId || !token) throw new Error("CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and PROPERTY_BOUNDARIES_BUCKET are required")
  const handle = await open(file, "r")
  let tempDir = null
  let workerName = null
  let uploadId = null
  let uploaderUrl = null
  let uploaderToken = null
  try {
    const stats = await handle.stat()
    const bytes = Number(stats.size)
    if (!Number.isInteger(expectedBytes) || expectedBytes <= 0) throw new Error("--bytes must be a positive integer")
    if (bytes !== expectedBytes) throw new Error(`Archive size mismatch: expected ${expectedBytes}, got ${bytes}`)
    const chunks = planArchiveChunks(bytes, partBytes)
    uploadId = randomBytes(16).toString("hex")
    uploaderToken = randomBytes(32).toString("base64url")
    workerName = `openlist-pb-up-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`
    tempDir = await mkdtemp(path.join(tmpdir(), "openlist-pb-upload-"))
    const template = await readFile(new URL("./uploader-worker.mjs", import.meta.url), "utf8")
    if (!template.includes("__UPLOAD_TOKEN__")) throw new Error("Uploader Worker template is missing token placeholder")
    await writeFile(path.join(tempDir, "uploader.mjs"), template.replace("__UPLOAD_TOKEN__", uploaderToken))
    await writeFile(path.join(tempDir, "wrangler.toml"), [
      `name = "${workerName}"`,
      'main = "uploader.mjs"',
      'compatibility_date = "2026-12-27"',
      "workers_dev = true",
      "",
      "[[r2_buckets]]",
      'binding = "BUCKET"',
      `bucket_name = "${bucket}"`,
      "",
    ].join("\n"))
    const deployEnv = {
      ...process.env,
      CLOUDFLARE_API_TOKEN: token,
      CLOUDFLARE_ACCOUNT_ID: accountId,
      WRANGLER_SEND_METRICS: "false",
      WRANGLER_HIDE_BANNER: "true",
      CI: "true",
    }
    let deployOutput = ""
    try {
      const result = await execFileAsync("npx", ["--yes", "wrangler@4.177.0", "deploy", "--config", "wrangler.toml"], {
        cwd: tempDir,
        env: deployEnv,
        maxBuffer: 10 * 1024 * 1024,
        timeout: 180000,
      })
      deployOutput = `${result.stdout || ""}\n${result.stderr || ""}`
    } catch (error) {
      const output = `${error?.stdout || ""}\n${error?.stderr || ""}`.slice(-2000)
      throw new Error(`Temporary uploader Worker deployment failed: ${error?.message || error}\n${output}`)
    }
    const deployUrls = [...new Set(deployOutput.match(/https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev/g) || [])]
    console.log(JSON.stringify({ uploaderDeployUrls: deployUrls }))
    uploaderUrl = await resolveWorkerUrl({ deployOutput, token, accountId, workerName })
    console.log(JSON.stringify({ uploaderUrl }))
    await waitForHealth(uploaderUrl, uploaderToken)
    for (const chunk of chunks) {
      const buffer = Buffer.allocUnsafe(chunk.length)
      const { bytesRead } = await handle.read(buffer, 0, chunk.length, chunk.offset)
      if (bytesRead !== chunk.length) throw new Error(`Short read for chunk ${chunk.index}`)
      await uploadPartWithRetry({ baseUrl: uploaderUrl, token: uploaderToken, uploadId, index: chunk.index, chunk: buffer })
      console.log(JSON.stringify({ uploadedPart: chunk.index + 1, totalParts: chunks.length, bytes: chunk.length }))
    }
    const complete = await fetch(`${uploaderUrl}/complete`, {
      method: "POST",
      headers: { authorization: `Bearer ${uploaderToken}`, "content-type": "application/json" },
      body: JSON.stringify({ upload: uploadId, key, count: chunks.length, expectedBytes: bytes }),
      signal: AbortSignal.timeout(600000),
    })
    const completeText = await complete.text().catch(() => "")
    let completeBody = null
    try { completeBody = completeText ? JSON.parse(completeText) : null } catch {}
    if (!complete.ok || !completeBody?.ok || Number(completeBody.size) !== bytes) {
      throw new Error(`Final multipart assembly failed: HTTP ${complete.status} ${completeText.slice(0, 300)}`)
    }
    return { key, size: Number(completeBody.size), parts: chunks.length, etag: completeBody.etag ?? null, workerName }
  } finally {
    await handle.close().catch(() => {})
    if (uploaderUrl && uploaderToken && uploadId) {
      await fetch(`${uploaderUrl}/cleanup`, {
        method: "POST",
        headers: { authorization: `Bearer ${uploaderToken}`, "content-type": "application/json" },
        body: JSON.stringify({ upload: uploadId }),
        signal: AbortSignal.timeout(60000),
      }).catch(() => {})
    }
    if (workerName && token && accountId) {
      let deleted = false
      let lastError = null
      for (let attempt = 1; attempt <= 3 && !deleted; attempt += 1) {
        try {
          await cloudflareRequest(token, `/accounts/${accountId}/workers/scripts/${workerName}?force=true`, { method: "DELETE" })
          deleted = true
        } catch (error) {
          lastError = error
          await sleep(1000 * attempt).catch(() => {})
        }
      }
      if (!deleted) console.error(`Warning: temporary uploader Worker cleanup failed: ${lastError?.message || lastError}`)
    }
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {})
  }
}

async function main() {
  const args = parseUploadArgs(process.argv.slice(2))
  const result = await uploadArchiveToR2({
    file: args.file,
    key: args.key,
    expectedBytes: Number(args.bytes),
  })
  console.log(JSON.stringify({ uploaded: true, ...result }))
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error?.stack || error)
    process.exit(1)
  })
}
