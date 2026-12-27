import { readFile } from "node:fs/promises"

export function readPmtilesHeaderBuffer(buffer) {
  if (!buffer || buffer.length < 127) throw new Error("PMTiles archive header is shorter than 127 bytes")
  if (buffer.toString("ascii", 0, 7) !== "PMTiles") throw new Error("Archive does not have a PMTiles header signature")
  const specVersion = buffer[7]
  if (specVersion !== 3) throw new Error(`Unsupported PMTiles spec version ${specVersion}`)
  const tileType = buffer[99]
  const minZoom = buffer[100]
  const maxZoom = buffer[101]
  const clustered = buffer[96] === 1
  return { specVersion, tileType, minZoom, maxZoom, clustered }
}

export async function readPmtilesHeader(filePath) {
  const buffer = await readFile(filePath)
  return readPmtilesHeaderBuffer(buffer.subarray(0, 127))
}

export function assertMvtPmtilesHeader(header, { minZoom = 0, maxZoom = 16 } = {}) {
  if (header.tileType !== 1) throw new Error(`PMTiles archive tile type is ${header.tileType}, expected MVT (1)`)
  if (header.minZoom !== minZoom) throw new Error(`PMTiles archive minZoom is ${header.minZoom}, expected ${minZoom}`)
  if (header.maxZoom !== maxZoom) throw new Error(`PMTiles archive maxZoom is ${header.maxZoom}, expected ${maxZoom}`)
  return header
}
