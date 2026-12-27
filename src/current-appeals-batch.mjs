import { appealSignature } from './meaningful-source-signature.mjs';

const clean = (value) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text || null;
};

// Build only the writes that are actually necessary for the current ACP source
// snapshot. Unchanged, already-applied cases are intentionally not rewritten:
// rewriting ~27k JSONB rows on every run caused major table/TOAST/index bloat
// and Neon write amplification while producing no behavioural change.
export function planCurrentAppealsBatch({
  cases,
  referenceFor = () => null,
  lookupFor = () => null,
  sourceUrlFor = () => null,
  priorByKey = new Map(),
  now = new Date(),
} = {}) {
  const checkedAt = now.toISOString();
  const writes = [];
  let staged = 0;
  let changesStaged = 0;
  let unchangedChecked = 0;
  let metadataUpdated = 0;

  for (const attrs of cases || []) {
    const caseNumber = clean(attrs?.ABPCASEID);
    if (!caseNumber) continue;
    staged += 1;
    const prior = priorByKey.get(caseNumber) || null;
    const previousReference = clean(prior?.result?.planning_authority_case_reference);
    const incomingReference = clean(referenceFor(caseNumber));
    const resolvedReference = incomingReference || previousReference || null;
    const lookup = lookupFor(caseNumber);
    const baseResult = {
      attributes: attrs,
      planning_authority_case_reference: resolvedReference,
      source_url: sourceUrlFor(caseNumber, attrs, resolvedReference) ?? null,
    };
    if (lookup?.attemptedAt) baseResult.reference_lookup_at = lookup.attemptedAt;
    if (lookup?.status) baseResult.reference_lookup_status = lookup.status;

    const sourceSignature = appealSignature(baseResult);
    const previousSignature = prior?.result?.source_signature || appealSignature(prior?.result);
    const changeDetected = !prior?.applied_at || !sourceSignature || !previousSignature || sourceSignature !== previousSignature;
    if (changeDetected) {
      changesStaged += 1;
      writes.push({
        work_key: caseNumber,
        input: { acp_case_number: caseNumber, change_detected: true },
        result: {
          ...baseResult,
          source_signature: sourceSignature,
          change_detected: true,
          checked_at: checkedAt,
        },
        change_detected: true,
      });
      continue;
    }

    unchangedChecked += 1;
    const referenceChanged = previousReference !== resolvedReference;
    const lookupChanged =
      clean(prior?.result?.reference_lookup_at) !== clean(baseResult.reference_lookup_at) ||
      clean(prior?.result?.reference_lookup_status) !== clean(baseResult.reference_lookup_status);
    if (!referenceChanged && !lookupChanged) continue;

    // Metadata-only update (for example a lookup attempt/status that did not
    // change the source signature): keep the compact observation shape so a
    // routine lookup cannot re-inflate the row payload.
    metadataUpdated += 1;
    const compactResult = {
      ...(resolvedReference ? { planning_authority_case_reference: resolvedReference } : {}),
      ...(baseResult.reference_lookup_at ? { reference_lookup_at: baseResult.reference_lookup_at } : {}),
      ...(baseResult.reference_lookup_status ? { reference_lookup_status: baseResult.reference_lookup_status } : {}),
      source_signature: sourceSignature,
      checked_at: checkedAt,
      lifecycle_observation_compacted: true,
    };
    writes.push({
      work_key: caseNumber,
      input: { acp_case_number: caseNumber, change_detected: false },
      result: compactResult,
      change_detected: false,
    });
  }

  return { staged, writes, changesStaged, unchangedChecked, metadataUpdated };
}
