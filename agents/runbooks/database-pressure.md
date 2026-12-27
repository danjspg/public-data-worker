# Runbook - database pressure, timeouts and capacity

## Read-only signals

- Supabase REST availability/timeout from the reliability agent.
- `openlist_db_pressure_snapshots` recent row (only written when pressure thresholds are exceeded).
- `openlist_db_io_samples` latest row: active/waiting connections, read/hit counters, temp bytes.
- Worker Neon `pg_database_size(current_database())` against `WORKER_STORAGE_LIMIT_MB` policy.
- Daily read-only Supabase inventory in the Performance/Cost review (pressure events, IO deltas, integrity summary, content queue, boundary coverage).

## Thresholds (policy)

- Connections: warning 25, alarm 40 (of 60).
- Waiting connections: warning 2, alarm 5.
- Max active query duration: warning 5s, alarm 15s.
- Worker database storage: warning 900 MB, alarm 1024 MB.
- Pressure snapshot event is only evaluated when fresh (<= 15 minutes); an absent pressure snapshot is not proof of a problem or health.

## Response

1. Sustained alarm (two consecutive observations) opens a P1 `database` incident owned by Incident Response.
2. Do not retry failing queries blindly. Check whether existing pressure guards are declining background work; avoid adding load while red.
3. Coordinator pauses non-essential agent work while P0/P1 open.
4. Any index/schema/query rewrite follows migration-history discipline and independent review; destructive DB operations require explicit owner approval.
5. Close only after IO/connection metrics return below warning and a recorded healthy observation exists (or post-change verification for a released fix).
