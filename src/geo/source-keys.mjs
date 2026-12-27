// Optional source-key policy for archive builds that must preserve every
// distinct source geometry even when the official dataset repeats a business
// key (for example RZLT `PARCEL_ID` values reused across separate polygons).
//
// The default production/Site Intelligence ingest policy is unchanged.
export function applyFullSourceKeyPolicy(dataset, env = process.env) {
  const enabled = /^(1|true)$/i.test(String(env?.ZONING_ARCHIVE_INCLUDE_ALL_SOURCE_ROWS ?? ''))
  if (!enabled || !dataset || dataset.id !== "rzlt_final_map") return dataset
  const fields = Array.isArray(dataset.keyFields) ? dataset.keyFields : []
  if (fields.includes("OBJECTID")) return dataset
  return { ...dataset, keyFields: [...fields, "OBJECTID"] }
}
