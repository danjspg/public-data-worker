// Pure enrichment dataset coverage normalisation and dataset-manifest helpers.
// Includes enabled datasets without active snapshots as explicit unavailable
// notices rather than silently dropping them, and exposes quarantine counts.
import crypto from 'node:crypto';
import { stableStringify } from './geometry.mjs';

export function normalizeEnrichmentDatasetRows(rows, now = Date.now()) {
  const active = [];
  const unavailable = [];
  for (const row of rows || []) {
    const hasActiveSnapshot = Boolean(row.enabled && row.status === 'active' && row.snapshot_id && row.snapshot_status === 'active');
    if (hasActiveSnapshot) {
      active.push({
        dataset_id: row.dataset_id,
        title: row.title,
        priority: row.priority,
        category_group: row.category_group,
        coverage: row.coverage,
        coverage_notes: row.coverage_notes,
        geometry_kind: row.geometry_kind,
        snapshot_id: row.snapshot_id,
        source_version: row.source_version,
        source_fingerprint: row.source_fingerprint || null,
        source_feature_count: Number(row.source_feature_count ?? 0),
        accepted_count: Number(row.accepted_count ?? 0),
        rejected_count: Number(row.rejected_count ?? 0),
        repaired_count: Number(row.repaired_count ?? 0),
        duplicate_count: Number(row.duplicate_count ?? 0),
        snapshot_status: row.snapshot_status,
        completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
        freshness_days: row.completed_at ? Math.max(0, Math.floor((now - new Date(row.completed_at).getTime()) / 86_400_000)) : null,
      });
      continue;
    }
    let reason;
    if (!row.enabled) reason = row.acceptance_reason || (row.status === 'blocked' ? 'Licence/decision blocked' : 'Dataset not staged');
    else if (!row.snapshot_id) reason = 'Enabled dataset has no active snapshot yet (missing or incomplete ingest)';
    else if (row.snapshot_status && row.snapshot_status !== 'active') reason = `Enabled dataset snapshot status is ${row.snapshot_status}; no active snapshot published`;
    else if (row.status !== 'active') reason = `Enabled dataset status is ${row.status || 'unknown'}`;
    else reason = 'Enabled dataset has no usable active snapshot';
    unavailable.push({
      dataset_id: row.dataset_id,
      title: row.title,
      priority: row.priority,
      category_group: row.category_group,
      reason,
      enabled: Boolean(row.enabled),
      coverage_status: 'unavailable',
    });
  }
  return { active, unavailable };
}

export function buildActiveDatasetManifest(activeDatasets) {
  const manifest = (activeDatasets || []).map((dataset) => ({
    dataset_id: dataset.dataset_id,
    snapshot_id: dataset.snapshot_id,
    source_fingerprint: dataset.source_fingerprint || null,
    source_version: dataset.source_version || null,
    source_feature_count: Number(dataset.source_feature_count ?? 0),
    accepted_count: Number(dataset.accepted_count ?? 0),
    rejected_count: Number(dataset.rejected_count ?? 0),
    completed_at: dataset.completed_at || null,
  })).sort((left, right) => left.dataset_id.localeCompare(right.dataset_id));
  const manifestHash = crypto.createHash('sha256').update(stableStringify(manifest)).digest('hex');
  return { manifest, manifest_hash: manifestHash };
}

export function compactDatasetVersions(manifestInfo, activeDatasetsById) {
  return {
    manifest_hash: manifestInfo.manifest_hash,
    datasets: manifestInfo.manifest.map((item) => [
      item.dataset_id,
      item.snapshot_id,
      activeDatasetsById?.get?.(item.dataset_id)?.source_version || item.source_version || null,
    ]),
  };
}
