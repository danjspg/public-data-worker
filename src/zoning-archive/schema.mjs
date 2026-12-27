// Compact, stable MVT property schema for the zoning archive. The OpenList
// client decodes these keys back to the existing ZoningFeatureProperties shape.

export const ZONING_ARCHIVE_PROPERTY_KEYS = Object.freeze({
  layer: "l",
  featureKey: "k",
  zoneCode: "z",
  zoneGroup: "g",
  zoneOriginal: "o",
  planName: "p",
  planLevel: "pl",
  planFrom: "pf",
  planTo: "pt",
  authorityCode: "a",
  authorityName: "an",
  parcelId: "pc",
  siteAreaM2: "sa",
  liveSite: "ls",
  overview: "ov",
})

const SHORT_BY_LONG = ZONING_ARCHIVE_PROPERTY_KEYS
const LONG_BY_SHORT = Object.freeze(Object.fromEntries(Object.entries(ZONING_ARCHIVE_PROPERTY_KEYS).map(([long, short]) => [short, long])))

function setIfPresent(target, key, value) {
  if (value === null || value === undefined || value === "") return
  if (typeof value === "number" && !Number.isFinite(value)) return
  target[key] = value
}

export function compactDetailProperties(feature) {
  const out = {}
  for (const long of [
    "layer", "featureKey", "zoneCode", "zoneGroup", "zoneOriginal", "planName", "planLevel",
    "planFrom", "planTo", "authorityCode", "authorityName", "parcelId", "siteAreaM2", "liveSite",
  ]) {
    let value = feature?.[long]
    if (long === "featureKey") value = feature?.feature_key ?? feature?.featureKey
    if (long === "zoneCode") value = feature?.zone_code ?? feature?.zoneCode
    if (long === "zoneGroup") value = feature?.zone_group ?? feature?.zoneGroup
    if (long === "zoneOriginal") value = feature?.zone_original ?? feature?.zoneOriginal
    if (long === "planName") value = feature?.plan_name ?? feature?.planName
    if (long === "planLevel") value = feature?.plan_level ?? feature?.planLevel
    if (long === "planFrom") value = feature?.plan_from ?? feature?.planFrom
    if (long === "planTo") value = feature?.plan_to ?? feature?.planTo
    if (long === "authorityCode") value = feature?.local_authority_code ?? feature?.authorityCode
    if (long === "authorityName") value = feature?.local_authority_name ?? feature?.authorityName
    if (long === "parcelId") value = feature?.parcel_id ?? feature?.parcelId
    if (long === "siteAreaM2") value = feature?.site_area_m2 ?? feature?.siteAreaM2
    if (long === "liveSite") value = feature?.live_site ?? feature?.liveSite
    setIfPresent(out, SHORT_BY_LONG[long], value)
  }
  if (out.l !== "gzt" && out.l !== "rzlt") throw new Error("invalid_zoning_archive_layer")
  if (!out.k) throw new Error("missing_zoning_archive_feature_key")
  if (!out.g) throw new Error("missing_zoning_archive_zone_group")
  return out
}

export function compactOverviewProperties(row) {
  const out = {}
  const values = {
    l: row?.layer,
    k: row?.feature_key ?? row?.featureKey,
    g: row?.zone_group ?? row?.zoneGroup,
    a: row?.local_authority_code ?? row?.authorityCode,
    an: row?.local_authority_name ?? row?.authorityName,
    ov: 1,
  }
  for (const [key, value] of Object.entries(values)) setIfPresent(out, key, value)
  if (out.l !== "gzt" && out.l !== "rzlt") throw new Error("invalid_zoning_archive_overview_layer")
  if (!out.k || !out.g) throw new Error("missing_zoning_archive_overview_properties")
  return out
}

export function expandArchiveProperties(compact) {
  const out = {}
  for (const [short, value] of Object.entries(compact || {})) {
    const long = LONG_BY_SHORT[short]
    if (long) out[long] = value
  }
  return out
}

export function toTippecanoeFeature({ compactProperties, geometry, layer, overview = false, config }) {
  if (!geometry) throw new Error("tippecanoe_feature_missing_geometry")
  const tippecanoe = overview
    ? { layer, maxzoom: config.overviewMaxZoom }
    : { layer, minzoom: config.detailMinZoom }
  return { type: "Feature", tippecanoe, properties: compactProperties, geometry }
}
