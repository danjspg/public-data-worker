import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import test from "node:test"
import {
  REFERENCE_ENGINE_VERSION,
  extractPlanningReferences,
  isAppealReference,
  isValidPlanningReference,
  normalisePlanningReference,
  proposalSimilarity,
  referenceLookupNormalisations,
  referenceLookupValues,
  resolveExplicitReferences,
  validateExplicitReference,
} from "../src/planning-reference-engine.mjs"

// Keep this value identical in OpenList and public-data-worker. CI fails in
// both repositories if either engine copy changes without updating parity.
const REFERENCE_ENGINE_NORMALISED_SHA256 = "f0ccb4e979665c982005f3e241191ecbfc4e918af563631fc0cfdab72de25841"

test("reference engine version and normalised checksum match the OpenList parity manifest", async () => {
  const source = await readFile(new URL("../src/planning-reference-engine.mjs", import.meta.url), "utf8")
  const normalised = source.replace(/\r\n/g, "\n")
  assert.equal(
    createHash("sha256").update(normalised, "utf8").digest("hex"),
    REFERENCE_ENGINE_NORMALISED_SHA256
  )
  assert.equal(REFERENCE_ENGINE_VERSION, "explicit_reference_engine_v2")
})

function application(overrides) {
  return {
    id: "successor",
    local_authority_code: "CORKCOCO",
    reference: "26/2716",
    proposal: "",
    location: "Kilmoney, Carrigaline, Co. Cork",
    eircode: null,
    grid_easting: 570000,
    grid_northing: 560000,
    registration_date: "2026-03-01",
    valid_date: "2026-03-05",
    normalized_status: "registered",
    decision_text: null,
    final_grant_date: null,
    withdrawal_date: null,
    appeal_decision_text: null,
    appeal_decision_date: null,
    application_type: "Permission",
    ...overrides,
  }
}

const grantedPredecessor = application({
  id: "predecessor",
  reference: "24/6418",
  proposal: "Construction of 39 residential units and associated access works.",
  registration_date: "2024-05-01",
  valid_date: "2024-05-10",
  normalized_status: "final_grant",
  decision_text: "Granted with conditions",
  final_grant_date: "2025-02-01",
  grid_easting: 570100,
  grid_northing: 560050,
})

const refusedPredecessor = application({
  id: "refused",
  reference: "24/7000",
  proposal: "Construction of 30 residential units.",
  registration_date: "2024-06-01",
  normalized_status: "decision_made",
  decision_text: "Refused",
  grid_easting: 570100,
  grid_northing: 560050,
})

test("extracts labelled references across wording and historical formats", () => {
  const cases = [
    ["permitted under Cork County Council planning reference 24/6418.", "24/6418", "246418", "CORKCOCO"],
    ["amendment to permission granted under Reg. Ref. No. 21/1234.", "21/1234", "211234", null],
    ["compliance with condition no. 3 of permission under P.A. Ref. 19/4567.", "19/4567", "194567", null],
    ["site previously granted under File Number 22/0987.", "22/0987", "220987", null],
    ["previous application Register Reference 18/0123.", "18/0123", "180123", null],
    ["permission under reg. ref. D24A/0123.", "D24A/0123", "D24A0123", null],
    ["permission under ref. D26A/0650/WEB.", "D26A/0650/WEB", "D26A0650WEB", null],
    ["planning permission ref. WEB3621/26.", "WEB3621/26", "WEB362126", null],
    ["planning reference 1234/24/WEB.", "1234/24/WEB", "123424WEB", null],
    ["permission under planning code SD24B/0431W.", "SD24B/0431W", "SD24B0431W", null],
    ["permission under P.A. Ref. 05/1234.", "05/1234", "051234", null],
    ["permission under ref. 1234/05.", "1234/05", "123405", null],
    ["permission granted under reference 246418.", "246418", "246418", null],
    ["permission under ref. NF26/1099.", "NF26/1099", "NF261099", null],
    ["permission under ref. NFW26/1099.", "NFW26/1099", "NFW261099", null],
    ["permission under ref. MAD/123/26.", "MAD/123/26", "MAD12326", null],
    ["permission under ref. PARTXI/123/26.", "PARTXI/123/26", "PARTXI12326", null],
    ["permission under ref. NLRD/2026/S3E.", "NLRD/2026/S3E", "NLRD2026S3E", null],
  ]
  for (const [proposal, raw, normalized, hint] of cases) {
    const mentions = extractPlanningReferences(proposal)
    assert.equal(mentions.length, 1, proposal)
    assert.equal(mentions[0].raw, raw, proposal)
    assert.equal(mentions[0].normalized, normalized, proposal)
    assert.equal(mentions[0].authorityHint, hint, proposal)
  }
})

test("classifies amendments, revisions, resubmissions, extensions, retention, phases and conditions", () => {
  const cases = [
    ["Modifications to the access arrangements for the 39-home development permitted under planning reference 24/6418.", "amendment", "grant"],
    ["Amendment to permission granted under ref. 24/6418.", "amendment", "grant"],
    ["Revised development of a scheme previously permitted under ref. 24/6418.", "revised_development", "grant"],
    ["Resubmission of application ref. 21/1234 previously refused by the council.", "resubmission", "non_grant"],
    ["Resubmission following withdrawal of application ref. 21/1234.", "resubmission", "non_grant"],
    ["Extension of duration of planning permission granted under ref. 21/1234.", "extension_of_duration", "grant"],
    ["Retention of development permitted under ref. 20/123.", "retention", "grant"],
    ["Compliance with condition no. 5 of permission granted under ref. 19/4567.", "condition_compliance", "grant"],
    ["Phase 2 of development permitted under planning reference 18/1111.", "subsequent_phase", "grant"],
    ["Amendment to phase 2 development permitted under planning reference 18/1111.", "amendment", "grant"],
  ]
  for (const [proposal, relationshipType, claim] of cases) {
    const [mention] = extractPlanningReferences(proposal)
    assert.ok(mention, proposal)
    assert.equal(mention.relationshipType, relationshipType, proposal)
    assert.equal(mention.priorOutcomeClaim, claim, proposal)
  }
})

test("extracts multiple predecessor references including separated and concatenated forms", () => {
  const proposal = "Amendment to permissions granted under refs. 21/1234, 22/5678 and planning ref. 23/9012, together with permission under 246418."
  const mentions = extractPlanningReferences(proposal)
  assert.deepEqual(mentions.map((mention) => mention.normalized), ["211234", "225678", "239012", "246418"])
  assert.ok(mentions.every((mention) => mention.relationshipType === "amendment"))

  const formal = extractPlanningReferences(
    "Planning permission was granted under planning references 21/1234 and 22/5678."
  )
  assert.deepEqual(formal.map((mention) => mention.normalized), ["211234", "225678"])
})

test("does not extract dates, units, bare years, areas, routing keys or appeal references", () => {
  const proposals = [
    "Application received on 12/03/2024 for 25 houses on a 1.5 ha site.",
    "Demolition of 10 dwellings and construction of 50 residential units.",
    "Works permitted under section 34 of the Act and the Building Regulations 1997.",
    "Appeal reference PL29.123456 and ABP-301234-19 concerning permission under ref. 21/1234.",
    "Development in Eircode area D24 with no planning reference.",
  ]
  assert.deepEqual(extractPlanningReferences(proposals[0]), [])
  assert.deepEqual(extractPlanningReferences(proposals[1]), [])
  assert.deepEqual(extractPlanningReferences(proposals[2]), [])
  const appealMention = extractPlanningReferences(proposals[3])
  assert.deepEqual(appealMention.map((mention) => mention.normalized), ["211234"])
  assert.deepEqual(extractPlanningReferences(proposals[4]), [])
  assert.equal(isAppealReference("PL29.123456"), true)
  assert.equal(isAppealReference("ABP-301234-19"), true)
  assert.equal(isValidPlanningReference("12/03/2024"), false)
  assert.equal(isValidPlanningReference("25"), false)
  assert.equal(isValidPlanningReference("1997"), false)
  assert.equal(isValidPlanningReference("D24"), false)
})

test("lookup variants preserve the normalised reference and bounded aliases", () => {
  assert.equal(normalisePlanningReference("D24A/0123/WEB"), "D24A0123WEB")
  const values = referenceLookupValues("246418")
  assert.ok(values.includes("246418"))
  assert.ok(values.includes("24/6418"))
  const norms = referenceLookupNormalisations("24/6418")
  assert.ok(norms.includes("246418"))
  const web = referenceLookupNormalisations("D26A/0650/WEB")
  assert.ok(web.includes("D26A0650"))
  assert.ok(web.includes("D26A0650WEB"))
  // Leading-zero and concatenated council reference variants remain bounded aliases.
  const zeroPadded = referenceLookupNormalisations("24/6418")
  assert.ok(zeroPadded.includes("2406418"))
  assert.ok(zeroPadded.includes("246418"))
  const yearLast = referenceLookupNormalisations("1234/05")
  assert.ok(yearLast.includes("0123405"))
  assert.ok(yearLast.includes("123405"))
})

test("Carrigaline 26/2716 is accepted as an amendment to 24/6418", () => {
  const successor = application({
    id: "carrigaline-26",
    reference: "26/2716",
    proposal: "Modifications to the access arrangements for the 39-home development permitted under Cork County Council planning reference 24/6418.",
  })
  const mentions = extractPlanningReferences(successor.proposal)
  const [result] = resolveExplicitReferences({ application: successor, mentions, candidates: [grantedPredecessor] })
  assert.equal(result.status, "accepted")
  assert.equal(result.predecessorId, "predecessor")
  assert.equal(result.relationType, "amendment")
  assert.equal(result.confidence, "high")
  assert.equal(result.evidence.geographic_signal, "grid_250m")
  assert.equal(result.evidence.predecessor_outcome, "grant")
})

test("cross-authority reference collisions resolve inside the correct authority and reject foreign citations", () => {
  const kildareSameRef = application({
    id: "kildare-collision",
    local_authority_code: "KILDARE",
    reference: "24/6418",
    location: "Naas, Co. Kildare",
    grid_easting: 589000,
    grid_northing: 619000,
    registration_date: "2024-04-01",
    normalized_status: "final_grant",
    decision_text: "Granted",
  })
  const successor = application({
    proposal: "Modifications permitted under planning reference 24/6418.",
  })
  const mentions = extractPlanningReferences(successor.proposal)
  const [resolved] = resolveExplicitReferences({ application: successor, mentions, candidates: [grantedPredecessor, kildareSameRef] })
  assert.equal(resolved.status, "accepted")
  assert.equal(resolved.predecessorId, "predecessor")

  const foreignOnly = validateExplicitReference({
    application: application({ local_authority_code: "WEXFORD", location: "Wexford", grid_easting: 700000, grid_northing: 620000 }),
    mention: mentions[0],
    candidates: [kildareSameRef],
  })
  assert.equal(foreignOnly.status, "rejected")
  assert.deepEqual(foreignOnly.reasonCodes, ["cross_authority_collision"])

  const explicitForeign = validateExplicitReference({
    application: successor,
    mention: extractPlanningReferences("permission granted under Kerry County Council planning reference 24/6418.")[0],
    candidates: [grantedPredecessor],
  })
  assert.equal(explicitForeign.status, "rejected")
  assert.deepEqual(explicitForeign.reasonCodes, ["foreign_authority_reference"])
})

test("ambiguous historical reference formats and multiple same-authority matches withhold the link", () => {
  const successor = application({ proposal: "Permission previously granted under ref. 24/6418." })
  const punctuationVariant = application({
    ...grantedPredecessor,
    id: "predecessor-hyphen",
    reference: "24-6418",
  })
  const mentions = extractPlanningReferences(successor.proposal)
  const [result] = resolveExplicitReferences({ application: successor, mentions, candidates: [grantedPredecessor, punctuationVariant] })
  assert.equal(result.status, "ambiguous")
  assert.deepEqual(result.reasonCodes, ["multiple_authority_candidates"])
})

test("multiple predecessors in one description resolve independently without duplication", () => {
  const successor = application({
    id: "multiple",
    reference: "26/3000",
    proposal: "Revised scheme following permissions granted under refs. 21/1234 and 21/5678.",
  })
  const first = application({
    ...grantedPredecessor,
    id: "first",
    reference: "21/1234",
    registration_date: "2021-04-01",
  })
  const second = application({
    ...grantedPredecessor,
    id: "second",
    reference: "21/5678",
    registration_date: "2021-09-01",
  })
  const mentions = extractPlanningReferences(successor.proposal)
  assert.equal(mentions.length, 2)
  const results = resolveExplicitReferences({ application: successor, mentions, candidates: [first, second] })
  const accepted = results.filter((result) => result.status === "accepted")
  assert.deepEqual(accepted.map((result) => result.predecessorId).sort(), ["first", "second"])
  assert.ok(accepted.every((result) => result.relationType === "revised_development"))
})

test("circular, self, missing-date and chronologically impossible references are not accepted", () => {
  const successor = application({
    id: "successor",
    reference: "25/1000",
    registration_date: "2025-01-01",
    proposal: "Amendment to permission granted under ref. 25/2000 and ref. 25/1000.",
  })
  const later = application({
    ...grantedPredecessor,
    id: "later",
    reference: "25/2000",
    registration_date: "2025-06-01",
  })
  const self = application({
    ...grantedPredecessor,
    id: "successor",
    reference: "25/1000",
    registration_date: "2024-01-01",
  })
  const results = resolveExplicitReferences({
    application: successor,
    mentions: extractPlanningReferences(successor.proposal),
    candidates: [later, self],
  })
  assert.equal(results.some((result) => result.status === "accepted"), false)
  assert.ok(results.some((result) => result.reasonCodes.includes("chronology_conflict")))
  assert.ok(results.some((result) => result.reasonCodes.includes("self_reference")))

  // A reference cycle A -> B -> A cannot pass strict chronology.
  const a = application({ id: "A", reference: "24/0001", registration_date: "2024-01-01", proposal: "permitted under ref. 23/0002" })
  const b = application({ id: "B", reference: "23/0002", registration_date: "2023-01-01", proposal: "permitted under ref. 24/0001", normalized_status: "final_grant", decision_text: "Granted" })
  const aToB = validateExplicitReference({ application: a, mention: extractPlanningReferences(a.proposal)[0], candidates: [b] })
  const bToA = validateExplicitReference({ application: b, mention: extractPlanningReferences(b.proposal)[0], candidates: [a] })
  assert.equal(aToB.status, "accepted")
  assert.equal(bToA.status, "rejected")
  assert.deepEqual(bToA.reasonCodes, ["chronology_conflict"])

  const missingDate = validateExplicitReference({
    application: application({ registration_date: null, valid_date: null }),
    mention: extractPlanningReferences("permission under ref. 24/6418.")[0],
    candidates: [grantedPredecessor],
  })
  assert.equal(missingDate.status, "withheld")
  assert.deepEqual(missingDate.reasonCodes, ["missing_registration_date"])
})

test("missing predecessors resolve as unresolved and missing coordinates need address or Eircode evidence", () => {
  const successor = application({ proposal: "Amendment to permission under ref. 99/9999." })
  const [unresolved] = resolveExplicitReferences({
    application: successor,
    mentions: extractPlanningReferences(successor.proposal),
    candidates: [grantedPredecessor],
  })
  assert.equal(unresolved.status, "unresolved")
  assert.deepEqual(unresolved.reasonCodes, ["predecessor_not_found"])

  const addressOnly = validateExplicitReference({
    application: application({ grid_easting: null, grid_northing: null }),
    mention: extractPlanningReferences("permission under ref. 24/6418.")[0],
    candidates: [{ ...grantedPredecessor, grid_easting: null, grid_northing: null }],
  })
  assert.equal(addressOnly.status, "accepted")
  assert.equal(addressOnly.evidence.geographic_signal, "address_containment")

  const eircodeOnly = validateExplicitReference({
    application: application({ location: "Rural site", grid_easting: null, grid_northing: null, eircode: "P43 AB12" }),
    mention: extractPlanningReferences("permission under ref. 24/6418.")[0],
    candidates: [{ ...grantedPredecessor, location: "Other rural address", grid_easting: null, grid_northing: null, eircode: "P43AB12" }],
  })
  assert.equal(eircodeOnly.status, "accepted")
  assert.equal(eircodeOnly.evidence.geographic_signal, "eircode_match")

  const noLocation = validateExplicitReference({
    application: application({ location: "Rural site", grid_easting: null, grid_northing: null }),
    mention: extractPlanningReferences("permission under ref. 24/6418.")[0],
    candidates: [{ ...grantedPredecessor, location: "Different rural site", grid_easting: null, grid_northing: null }],
  })
  assert.equal(noLocation.status, "withheld")
  assert.equal(noLocation.reasonCodes[0], "location_unverified")
})

test("geographical inconsistencies reject links even when text matches", () => {
  const farAway = {
    ...grantedPredecessor,
    grid_easting: 575000,
    grid_northing: 565000,
  }
  const result = validateExplicitReference({
    application: application({
      proposal: "Modifications permitted under ref. 24/6418.",
      location: "Kilmoney, Carrigaline, Co. Cork",
    }),
    mention: extractPlanningReferences("Modifications permitted under ref. 24/6418.")[0],
    candidates: [farAway],
  })
  assert.equal(result.status, "rejected")
  assert.ok(result.reasonCodes.includes("geographic_conflict"))
  assert.ok(result.evidence.distance_meters > 1000)
})

test("contradictory and unrecorded decisions are separated", () => {
  const claimsGrant = extractPlanningReferences("Permission was previously granted under ref. 24/7000.")[0]
  const contradiction = validateExplicitReference({
    application: application(),
    mention: claimsGrant,
    candidates: [refusedPredecessor],
  })
  assert.equal(contradiction.status, "rejected")
  assert.deepEqual(contradiction.reasonCodes, ["decision_contradiction"])

  const claimsRefusal = extractPlanningReferences("Resubmission of application ref. 24/6418 previously refused.")[0]
  const reverseContradiction = validateExplicitReference({
    application: application(),
    mention: claimsRefusal,
    candidates: [grantedPredecessor],
  })
  assert.equal(reverseContradiction.status, "rejected")
  assert.deepEqual(reverseContradiction.reasonCodes, ["decision_contradiction"])

  const unknownDecision = validateExplicitReference({
    application: application(),
    mention: extractPlanningReferences("Permission granted under ref. 24/6418.")[0],
    candidates: [{ ...grantedPredecessor, normalized_status: "under_assessment", decision_text: null, final_grant_date: null }],
  })
  assert.equal(unknownDecision.status, "withheld")
  assert.deepEqual(unknownDecision.reasonCodes, ["decision_not_corroborated"])
})

test("proposal similarity is deterministic and bounded", () => {
  assert.equal(proposalSimilarity("Construction of 39 residential units", "Construction of 39 residential units"), 1)
  assert.ok(proposalSimilarity("Construction of 39 residential units with access", "Construction of 39 homes with a new road") < 0.6)
  assert.equal(proposalSimilarity(null, "anything"), 0)
})
