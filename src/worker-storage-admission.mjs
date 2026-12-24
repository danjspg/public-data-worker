// Worker database storage admission control.
//
// Neon is protected operational infrastructure: every write path that stores
// bulk/non-critical data must prove there is headroom before writing. This is
// enforced in application code (and mirrored in geo.ingest_page SQL) so it does
// not depend on schemas or workflow concurrency groups.
export const DEFAULT_WORKER_STORAGE_LIMIT_MB = 1024
export const DEFAULT_WORKER_STORAGE_RESERVE_MB = 128

export class WorkerStorageAdmissionError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'WorkerStorageAdmissionError'
    this.code = 'worker_storage_admission_exceeded'
    this.details = details
  }
}

function positiveNumber(value, fallback) {
  const parsed = Number(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function workerStoragePolicyFromEnv(env = process.env) {
  const limitMb = positiveNumber(env.WORKER_STORAGE_LIMIT_MB, DEFAULT_WORKER_STORAGE_LIMIT_MB)
  const reserveMb = positiveNumber(env.WORKER_STORAGE_RESERVE_MB, DEFAULT_WORKER_STORAGE_RESERVE_MB)
  return {
    limitBytes: Math.round(limitMb * 1024 * 1024),
    reserveBytes: Math.round(reserveMb * 1024 * 1024),
    limitMb,
    reserveMb,
  }
}

export async function readWorkerStorageUsage(client, policy = workerStoragePolicyFromEnv()) {
  const { rows } = await client.query('select pg_database_size(current_database())::bigint as used_bytes')
  const usedBytes = Number(rows?.[0]?.used_bytes)
  if (!Number.isFinite(usedBytes) || usedBytes <= 0) {
    throw new Error('worker_storage_usage_unavailable')
  }
  const admissionCeilingBytes = Math.max(0, policy.limitBytes - policy.reserveBytes)
  return {
    usedBytes,
    usedMb: Math.round((usedBytes / (1024 * 1024)) * 10) / 10,
    limitBytes: policy.limitBytes,
    reserveBytes: policy.reserveBytes,
    admissionCeilingBytes,
    headroomBytes: Math.max(0, policy.limitBytes - usedBytes),
    admissionHeadroomBytes: Math.max(0, admissionCeilingBytes - usedBytes),
  }
}

export async function assertWorkerStorageAdmission(client, {
  operation = 'worker_write',
  estimatedBytes = 0,
  policy = workerStoragePolicyFromEnv(),
} = {}) {
  const estimate = Math.max(0, Math.ceil(Number(estimatedBytes) || 0))
  const usage = await readWorkerStorageUsage(client, policy)
  const projectedBytes = usage.usedBytes + estimate
  if (projectedBytes > usage.admissionCeilingBytes) {
    throw new WorkerStorageAdmissionError(
      `worker_storage_admission_exceeded: ${operation} needs ${estimate} estimated bytes but database is ${usage.usedMb} MB of ${policy.limitMb} MB limit (${policy.reserveMb} MB reserved)`,
      { operation, estimatedBytes: estimate, ...usage },
    )
  }
  return { operation, estimatedBytes: estimate, ...usage }
}
