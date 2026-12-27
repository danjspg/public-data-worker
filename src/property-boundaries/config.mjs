export const PROPERTY_BOUNDARIES = Object.freeze({
  id: "property_boundaries",
  name: "Property Boundaries",
  disclaimer: "Indicative registered property boundaries from Tailte Éireann. For reference only, not definitive legal boundaries.",
  attribution: "© Tailte Éireann — Cadastral Parcels Freehold / Leasehold (CC BY 4.0)",
  licence: "CC BY 4.0",
  licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
  sourceUrl: "https://data-osi.opendata.arcgis.com/",
  sourcePolicyUrl: "https://tailte.ie/services/open-data/",
  boundaryGuidanceUrl: "https://tailte.ie/map-shop/professional-map-products/boundary-data/",
  landDirectUrl: "https://www.landdirect.ie/",
  minZoom: 0,
  maxZoom: 16,
  bucket: "openlist-property-boundaries",
  manifestKey: "property-boundaries/manifest.json",
  generationPrefix: "property-boundaries/generations/",
  datasets: Object.freeze({
    freehold: Object.freeze({
      key: "freehold",
      title: "High Value Dataset - Cadastral Parcels Freehold",
      itemId: "4ed4c7d8775a4c80a3d4d5c73c9a1185",
      layerId: 12,
      serviceUrl: "https://services-eu1.arcgis.com/FH5XCsx8rYXqnjF5/arcgis/rest/services/Cadastral_Parcels_Freehold/FeatureServer",
      itemUrl: "https://www.arcgis.com/sharing/rest/content/items/4ed4c7d8775a4c80a3d4d5c73c9a1185",
      downloadUrl: "https://data-osi.opendata.arcgis.com/api/download/v1/items/4ed4c7d8775a4c80a3d4d5c73c9a1185/geoPackage?layers=12",
      dataGovieUrl: "https://data.gov.ie/dataset/high-value-dataset-cadastral-parcels-freehold1",
    }),
    leasehold: Object.freeze({
      key: "leasehold",
      title: "High Value Dataset - Cadastral Parcels Leasehold",
      itemId: "9811f102cba04a01b0873d7e3bc98e70",
      layerId: 13,
      serviceUrl: "https://services-eu1.arcgis.com/FH5XCsx8rYXqnjF5/arcgis/rest/services/Cadastral_Parcels_Leasehold/FeatureServer",
      itemUrl: "https://www.arcgis.com/sharing/rest/content/items/9811f102cba04a01b0873d7e3bc98e70",
      downloadUrl: "https://data-osi.opendata.arcgis.com/api/download/v1/items/9811f102cba04a01b0873d7e3bc98e70/geoPackage?layers=13",
      dataGovieUrl: "https://data.gov.ie/dataset/high-value-dataset-cadastral-parcels-leasehold1",
    }),
  }),
  pilotCounty: "Cork",
  myrtleville: Object.freeze({
    application: "Cork County Council 25/4466",
    applicationPoint: Object.freeze({ lat: 51.7856549, lng: -8.2949283 }),
    baselineSourceModified: "2026-07-01T11:17:38.000Z",
    baselineContainingSpIds: Object.freeze([6129859]),
    baselineIntersectingFreeholdSpIds: Object.freeze([2201608, 2201690, 2286817, 6129859, 5937519, 6129844, 6129840]),
    baselineIntersectingLeaseholdSpIds: Object.freeze([]),
  }),
})

export const PROPERTY_BOUNDARIES_SOURCE_IDS = Object.values(PROPERTY_BOUNDARIES.datasets).map((dataset) => dataset.itemId)

export function propertyBoundariesGeneration(sourceFingerprint, sourceModified) {
  const date = String(sourceModified || "").slice(0, 10).replace(/[^0-9]/g, "") || "unknown"
  return `pb-${date}-${String(sourceFingerprint || "").slice(0, 12)}`
}

export function propertyBoundariesManifestUrl(env = process.env) {
  return (env.PROPERTY_BOUNDARIES_MANIFEST_URL || "https://www.openlist.ie/api/property-boundaries/manifest").trim()
}
