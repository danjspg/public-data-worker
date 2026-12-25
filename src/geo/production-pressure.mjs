// Read-only database pressure/IO monitoring additions for the 2026 rollout.
// Only SELECTs existing monitoring tables; no writes.
export async function collectDatabasePressure(supabase) {
  const { data: ioRows, error: ioError } = await supabase
    .from('openlist_db_io_samples')
    .select('sampled_at, postmaster_started_at, blks_read, blks_hit, temp_bytes, client_relation_reads, client_relation_writes, active_connections, waiting_connections')
    .order('sampled_at', { ascending: false })
    .limit(2);
  if (ioError) return { error: String(ioError.message || ioError).slice(0, 160) };
  const { data: pressureRows, error: pressureError } = await supabase
    .from('openlist_db_pressure_snapshots')
    .select('captured_at, reason, total_connections, active_connections, waiting_connections, max_active_ms')
    .order('captured_at', { ascending: false })
    .limit(5);
  const latest = ioRows?.[0] || null;
  const previous = ioRows?.[1] || null;
  const delta = (field) => latest && previous && Number.isFinite(Number(latest[field])) && Number.isFinite(Number(previous[field]))
    ? Number(latest[field]) - Number(previous[field])
    : null;
  const blksRead = Number(latest?.blks_read || 0);
  const blksHit = Number(latest?.blks_hit || 0);
  return {
    latest_io_sample: latest,
    previous_io_sample: previous,
    delta_since_previous: latest && previous ? {
      blks_read: delta('blks_read'),
      blks_hit: delta('blks_hit'),
      temp_bytes: delta('temp_bytes'),
      client_relation_reads: delta('client_relation_reads'),
      client_relation_writes: delta('client_relation_writes'),
    } : null,
    cache_hit_ratio: blksRead + blksHit > 0 ? Number((blksHit / (blksRead + blksHit)).toFixed(4)) : null,
    recent_pressure_snapshots: {
      returned: (pressureRows || []).length,
      error: pressureError ? String(pressureError.message || pressureError).slice(0, 160) : null,
      latest: pressureRows?.[0] || null,
    },
  };
}
