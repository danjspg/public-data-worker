// Configuration for the national land-use zoning PMTiles archive.
//
// The archive shares the dedicated R2 bucket/binding already used by the
// Property Boundaries archive (`openlist-property-boundaries` / binding
// `PROPERTY_BOUNDARIES`) and keeps its data under the `zoning/` prefix. This
// avoids adding another R2 bucket or Worker binding while keeping generations
// and cleanup scopes strictly separated by prefix.

export const ZONING_ARCHIVE = Object.freeze({
  id: "zoning_archive",
  name: "Land-use zoning",
  scope: "national",
  bucket: "openlist-property-boundaries",
  manifestKey: "zoning/manifest.json",
  generationPrefix: "zoning/generations/",
  archiveFilename: "zoning-ireland.pmtiles",
  minZoom: 0,
  maxZoom: 16,
  overviewMaxZoom: 10,
  detailMinZoom: 11,
  maxTileBytes: 750000,
  tileLayerNames: Object.freeze(["gzt", "rzlt"]),
  layers: Object.freeze(["gzt", "rzlt"]),
  datasetIds: Object.freeze({
    gzt: "gzt_current_zoning",
    rzlt: "rzlt_final_map",
  }),
  sourceModifiedStaleDays: 400,
  attribution:
    "Generalised Zoning Types (DHLGH / MyPlan.ie) and Residential Zoned Land Tax Final Map (DHLGH), CC BY 4.0.",
  licence: "CC BY 4.0",
  licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
  disclaimer:
    "Generalised zoning is non-statutory and does not replace statutory development plan zoning. RZLT mapped land is not a definitive tax liability determination. Zoned land is not planning permission.",
  propertyKeys: Object.freeze({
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
  }),
})

export function zoningArchiveGeneration(sourceFingerprint, sourceModifiedAt) {
  const date = String(sourceModifiedAt || "").slice(0, 10).replace(/[^0-9]/g, "") || "unknown"
  return `zn-${date}-${String(sourceFingerprint || "").slice(0, 12)}`
}

export function zoningArchiveManifestUrl(env = process.env) {
  return (env.ZONING_ARCHIVE_MANIFEST_URL || "https://www.openlist.ie/api/zoning/manifest").trim()
}
