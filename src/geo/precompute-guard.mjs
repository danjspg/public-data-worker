// Pure publication/verification guard for the geo enrichment precompute job.
// Preview (publish=false, mode=count/pilot/backfill) can use a read-only key;
// any publication or verification requires the service-role key.
export function assertPublicationEnvironment({ publish = false, mode = 'pilot', env = process.env } = {}) {
  if ((publish || mode === 'verify') && !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new Error('service_role_required_for_publication_or_verify');
  }
}
