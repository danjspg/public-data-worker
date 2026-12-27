// Temporary authenticated uploader Worker used only by the publish job to
// assemble the >300 MiB PMTiles archive in R2 through the R2 binding. The
// token is embedded in the ephemeral deployed script and the Worker is
// deleted immediately after publication.
const UPLOAD_TOKEN = "__UPLOAD_TOKEN__"
const PART_KEY_PREFIX = "property-boundaries/.uploads/"
const UPLOAD_ID_PATTERN = /^[a-f0-9]{16,64}$/
const ARCHIVE_KEY_PATTERN = /^property-boundaries\/generations\/[a-z0-9-]{6,80}\/property-boundaries-ireland\.pmtiles$/
const MAX_PART_BYTES = 96 * 1024 * 1024

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
  })
}

function authorized(request) {
  const header = request.headers.get("authorization") || ""
  const expected = `Bearer ${UPLOAD_TOKEN}`
  if (header.length !== expected.length) return false
  let difference = 0
  for (let index = 0; index < header.length; index += 1) {
    difference |= header.charCodeAt(index) ^ expected.charCodeAt(index)
  }
  return difference === 0
}

function partKey(uploadId, index) {
  return `${PART_KEY_PREFIX}${uploadId}/${String(index).padStart(4, "0")}`
}

export default {
  async fetch(request, env) {
    if (!authorized(request)) return json({ ok: false, error: "unauthorized" }, 401)
    const url = new URL(request.url)
    if (request.method === "GET" && url.pathname === "/health") return json({ ok: true })
    if (request.method === "POST" && url.pathname === "/chunk") {
      const uploadId = url.searchParams.get("upload") || ""
      const indexRaw = url.searchParams.get("index") || ""
      if (!UPLOAD_ID_PATTERN.test(uploadId)) return json({ ok: false, error: "invalid_upload_id" }, 400)
      if (!/^\d{1,4}$/.test(indexRaw)) return json({ ok: false, error: "invalid_index" }, 400)
      const index = Number(indexRaw)
      if (index < 0 || index >= 1000) return json({ ok: false, error: "index_out_of_range" }, 400)
      const contentLength = Number(request.headers.get("content-length") || "")
      if (!Number.isFinite(contentLength) || contentLength <= 0 || contentLength > MAX_PART_BYTES) {
        return json({ ok: false, error: "invalid_part_size" }, 413)
      }
      if (!request.body) return json({ ok: false, error: "missing_body" }, 400)
      const object = await env.BUCKET.put(partKey(uploadId, index), request.body, {
        httpMetadata: { contentType: "application/octet-stream" },
      })
      return json({ ok: true, index, size: object.size })
    }
    if (request.method === "POST" && url.pathname === "/complete") {
      let body
      try { body = await request.json() } catch { return json({ ok: false, error: "invalid_json" }, 400) }
      const uploadId = String(body?.upload || "")
      const key = String(body?.key || "")
      const count = Number(body?.count)
      const expectedBytes = Number(body?.expectedBytes)
      if (!UPLOAD_ID_PATTERN.test(uploadId)) return json({ ok: false, error: "invalid_upload_id" }, 400)
      if (!ARCHIVE_KEY_PATTERN.test(key)) return json({ ok: false, error: "invalid_archive_key" }, 400)
      if (!Number.isInteger(count) || count < 1 || count > 1000) return json({ ok: false, error: "invalid_part_count" }, 400)
      if (!Number.isInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > 5 * 1024 * 1024 * 1024) {
        return json({ ok: false, error: "invalid_expected_bytes" }, 400)
      }
      const multipart = await env.BUCKET.createMultipartUpload(key, {
        httpMetadata: {
          contentType: "application/octet-stream",
          cacheControl: "public, max-age=31536000, immutable",
        },
      })
      const uploadedKeys = []
      try {
        const parts = []
        for (let index = 0; index < count; index += 1) {
          const keyForPart = partKey(uploadId, index)
          const object = await env.BUCKET.get(keyForPart)
          if (!object?.body) throw new Error(`missing_part_${index}`)
          const uploaded = await multipart.uploadPart(index + 1, object.body)
          parts.push({ partNumber: index + 1, etag: uploaded.etag })
          uploadedKeys.push(keyForPart)
        }
        const completed = await multipart.complete(parts)
        const head = await env.BUCKET.head(key)
        const size = head?.size ?? completed?.size ?? null
        if (size !== expectedBytes) throw new Error(`size_mismatch_${size}_${expectedBytes}`)
        for (const keyForPart of uploadedKeys) await env.BUCKET.delete(keyForPart).catch(() => {})
        return json({ ok: true, key, size, etag: head?.etag ?? completed?.etag ?? null })
      } catch (error) {
        await multipart.abort().catch(() => {})
        return json({ ok: false, error: String(error?.message || error) }, 500)
      }
    }
    if (request.method === "POST" && url.pathname === "/cleanup") {
      let body
      try { body = await request.json() } catch { return json({ ok: false, error: "invalid_json" }, 400) }
      const uploadId = String(body?.upload || "")
      if (!UPLOAD_ID_PATTERN.test(uploadId)) return json({ ok: false, error: "invalid_upload_id" }, 400)
      let deleted = 0
      let cursor
      do {
        const listed = await env.BUCKET.list({ prefix: `${PART_KEY_PREFIX}${uploadId}/`, cursor })
        for (const object of listed.objects || []) {
          await env.BUCKET.delete(object.key)
          deleted += 1
        }
        cursor = listed.truncated ? listed.cursor : undefined
      } while (cursor)
      return json({ ok: true, deleted })
    }
    return json({ ok: false, error: "not_found" }, 404)
  },
}
