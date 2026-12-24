// Guard for the ephemeral PostGIS workspace architecture.
//
// Heavy geographic ingestion and processing must only run in a throwaway
// PostgreSQL/PostGIS service container on public GitHub-hosted Actions
// runners. The shared worker Neon database is protected operational
// infrastructure and must never be used as a bulk geometry store or
// re-create the retired `geo` staging schema.
//
// Workflows that write geographic staging data set GEO_EPHEMERAL_WORKSPACE=1
// only inside the throwaway service-container job. Every staging write path
// checks this flag so a misconfigured manual run fails closed before opening a
// write transaction.

export function isEphemeralWorkspace(env = process.env) {
  return String(env?.GEO_EPHEMERAL_WORKSPACE ?? '').toLowerCase() === '1'
    || String(env?.GEO_EPHEMERAL_WORKSPACE ?? '').toLowerCase() === 'true'
}

export function assertEphemeralWorkspace({ operation = 'geo staging write', env = process.env } = {}) {
  if (!isEphemeralWorkspace(env)) {
    const error = new Error(
      `ephemeral_postgis_workspace_required: ${operation} is allowed only in a throwaway ephemeral PostGIS container (set GEO_EPHEMERAL_WORKSPACE=1 in the ephemeral workflow job). The shared worker Neon database must not store geo staging data or recreate the retired geo schema.`,
    )
    error.code = 'ephemeral_postgis_workspace_required'
    throw error
  }
}

export function assertEphemeralOnlyDataset(dataset, env = process.env) {
  if (dataset?.ephemeralOnly) assertEphemeralWorkspace({ operation: `dataset ${dataset.id} ingest`, env })
}
