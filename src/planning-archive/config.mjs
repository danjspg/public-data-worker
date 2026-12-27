// Configuration for the planning application site-boundary PMTiles archive.
//
// The archive shares the existing Property Boundaries/zoning R2 bucket
// (`openlist-property-boundaries`) under its own `planning-boundaries/` prefix
// and manifest. Authoritative geometry stays in production Supabase/PostGIS;
// this archive is a deterministic display copy exported from the production
// boundary tables, plus a small recent/corrected overlay.
//
// Licensing gate: direct Cork City Council PlanningPolygonAPAS redistribution
// permission is unresolved (see docs/legal-and-data-governance-review-2026-12-26.md).
// The archive therefore defaults to licensed NPAD geometry only and excludes
// CORKCITY from the archive. Cork City views stay on the existing authorised
// legacy map path until explicit dataset-specific permission evidence exists.

export const PLANNING_ARCHIVE = Object.freeze({
  id: "planning_boundaries_archive",
  name: "Planning application site boundaries",
  scope: "national",
  bucket: "openlist-property-boundaries",
  manifestKey: "planning-boundaries/manifest.json",
  generationPrefix: "planning-boundaries/generations/",
  baseArchiveFilename: "planning-boundaries-base.pmtiles",
  overlayArchiveFilename: "planning-boundaries-overlay.pmtiles",
  minZoom: 12,
  maxZoom: 16,
  maxTileBytes: 1_500_000,
  layerName: "planning_boundaries",
  tilePathTemplate: "/api/planning/map/boundaries/archive/tiles/{kind}/{generation}/{z}/{x}/{y}.mvt",
  propertyKeys: Object.freeze({
    applicationId: "i",
    geometryHash: "h",
    areaM2: "m",
    boundaryCount: "n",
    authorityCode: "a",
    source: "s",
  }),
  licensedSources: Object.freeze(["npad_planning_application_sites"]),
  optionalUnlicensedSource: "corkcity_apas_arcgis",
  legacyOnlyAuthoritiesWhenGated: Object.freeze(["CORKCITY"]),
  // Conservative Cork City Council administrative-area bounding box. Used only
  // to route views that could contain APAS-only boundaries to the existing
  // authorised legacy endpoint while direct APAS redistribution is gated.
  legacyOnlyBoundsWhenGated: Object.freeze({
    south: 51.84,
    west: -8.66,
    north: 51.95,
    east: -8.35,
  }),
  licence: "CC BY 4.0",
  licenceUrl: "https://creativecommons.org/licenses/by/4.0/",
  attribution:
    "Department of Housing, Local Government and Heritage — National Planning Application Database (Planning Application Sites), CC BY 4.0",
  disclaimer:
    "Mapped planning application site boundary. Indicative only; not a legal property or ownership boundary.",
  sourceStaleDays: 35,
  overlayMaxLagMinutes: 45,
  maxIdsPerMetadataRequest: 6000,
})

export function planningArchiveApasPermitted(env = process.env) {
  if (String(env.PLANNING_ARCHIVE_APAS_PERMITTED || "").trim().toLowerCase() !== "true") return false
  // Permission must be tied to explicit documented evidence; an empty evidence
  // identifier cannot accidentally unlock direct APAS publication.
  return String(env.PLANNING_ARCHIVE_APAS_PERMISSION_EVIDENCE || "").trim().length >= 8
}

export function planningArchivePolicy(env = process.env) {
  const apasPermitted = planningArchiveApasPermitted(env)
  return {
    apasPermitted,
    archivedSources: apasPermitted
      ? [...PLANNING_ARCHIVE.licensedSources, PLANNING_ARCHIVE.optionalUnlicensedSource]
      : [...PLANNING_ARCHIVE.licensedSources],
    excludedAuthorities: apasPermitted ? [] : [...PLANNING_ARCHIVE.legacyOnlyAuthoritiesWhenGated],
    legacyOnlyAuthorities: apasPermitted ? [] : [...PLANNING_ARCHIVE.legacyOnlyAuthoritiesWhenGated],
    legacyOnlyBounds: apasPermitted ? null : { ...PLANNING_ARCHIVE.legacyOnlyBoundsWhenGated },
  }
}

export function planningArchiveGeneration(kind, sourceFingerprint, dateValue) {
  const prefix = kind === "overlay" ? "po" : "pm"
  const date = String(dateValue || "").slice(0, 10).replace(/[^0-9]/g, "") || "unknown"
  return `${prefix}-${date}-${String(sourceFingerprint || "").slice(0, 12)}`
}

export function planningArchiveManifestUrl(env = process.env) {
  return (env.PLANNING_ARCHIVE_MANIFEST_URL || "https://www.openlist.ie/api/planning/map/boundaries/archive/manifest").trim()
}

export function planningArchiveSupabaseConfig(env = process.env) {
  const url = String(env.NEXT_PUBLIC_SUPABASE_URL || env.SUPABASE_URL || "").trim().replace(/\/+$/, "")
  const key = String(env.SUPABASE_PLANNING_ARCHIVE_READ_KEY || env.SUPABASE_ARCHIVE_READ_KEY || env.SUPABASE_SERVICE_ROLE_KEY || "").trim()
  return { url, key }
}
