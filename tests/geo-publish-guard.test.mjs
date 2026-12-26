import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const workflow = fs.readFileSync(new URL('../.github/workflows/national-geo-ephemeral-backfill.yml', import.meta.url), 'utf8');

test('ephemeral geo backfill defaults to read-only preview', () => {
  assert.match(workflow, /publish:\s*\r?\n\s*description:[^\n]*\n\s*type: boolean\s*\r?\n\s*default: false/);
  assert.match(workflow, /^  preview:\s*\r?\n\s*if: \$\{\{ !inputs\.publish \}\}/m);
  assert.match(workflow, /Compute preview enrichment without publishing/);
  const previewJob = workflow.slice(workflow.search(/\n  preview:\r?\n/), workflow.search(/\n  publish:\r?\n/));
  assert.ok(previewJob.length > 100);
  assert.doesNotMatch(previewJob, /SUPABASE_SERVICE_ROLE_KEY|secrets\.WORKER_DATABASE_URL|--publish/);
  assert.match(previewJob, /SUPABASE_PREVIEW_READ_KEY/);
  assert.match(previewJob, /GEO_EPHEMERAL_WORKSPACE/);
  assert.match(previewJob, /geo\.storage_limit_mb/);
});

test('ephemeral geo publication is main-only and requires the protected production environment', () => {
  const publishJob = workflow.slice(workflow.search(/\n  publish:\r?\n/));
  assert.match(publishJob, /needs: validate-publication/);
  assert.match(workflow, /if: \$\{\{ inputs\.publish && github\.ref == 'refs\/heads\/main' \}\}/);
  assert.match(workflow, /Validate authorised publication scope/);
  assert.match(publishJob, /environment: planning-geo-enrichment-production/);
  assert.match(publishJob, /if \[ "\$\{GITHUB_REF\}" != "refs\/heads\/main" \]; then/);
  assert.match(workflow, /args=\(--mode=backfill --limit=0 --batch-size="\$BATCH_SIZE" --publish --publication-mode="\$PUBLICATION_MODE" --publication-year="\$PUBLICATION_YEAR" --cohort="\$COHORT"\)/);
  assert.match(workflow, /National historical Site Intelligence enrichment publication is not authorised/);
  assert.match(workflow, /Only planning application enrichment from 2024 onwards is authorised; pre-2024 applications are explicitly excluded/);
  assert.match(workflow, /\[ "\$PUBLICATION_YEAR" -lt 2024 \]/);
  assert.match(workflow, /publication_year:/);
  assert.match(workflow, /options: \[pilot, year\]/);
  assert.doesNotMatch(workflow, /options: \[pilot, national\]/);
  assert.match(workflow, /--pilot-limit="\$PILOT_LIMIT"/);
  assert.match(workflow, /--shard-index="\$SHARD_INDEX" --shard-count="\$SHARD_COUNT"/);
  assert.match(workflow, /shard_index:/);
  assert.match(workflow, /shard_count:/);
  assert.match(workflow, /format\('publish-\{0\}-\{1\}-\{2\}', inputs\.publication_mode, inputs\.shard_index \|\| '0', inputs\.shard_count \|\| '1'\)/);
  assert.match(publishJob, /DATASETS: all/);
  assert.match(publishJob, /mark-published-source\.mjs/);
  assert.match(workflow, /publication_mode:/);
  assert.match(workflow, /pilot_limit:/);
});

test('2026 status workflow is manual-only read-only preview-key status', () => {
  const statusWorkflow = fs.readFileSync(new URL('../.github/workflows/national-geo-year-status.yml', import.meta.url), 'utf8');
  assert.match(statusWorkflow, /workflow_dispatch:/);
  assert.match(statusWorkflow, /SUPABASE_PREVIEW_READ_KEY/);
  assert.doesNotMatch(statusWorkflow, /SUPABASE_SERVICE_ROLE_KEY|WORKER_DATABASE_URL|--publish|planning_application_geo_enrichment.*upsert/i);
  assert.match(statusWorkflow, /year-status\.mjs/);
  const prodStatusWorkflow = fs.readFileSync(new URL('../.github/workflows/national-geo-production-status.yml', import.meta.url), 'utf8');
  assert.match(prodStatusWorkflow, /workflow_dispatch:/);
  assert.match(prodStatusWorkflow, /production-status\.mjs/);
  assert.doesNotMatch(prodStatusWorkflow, /--publish|--mode=backfill|WORKER_DATABASE_URL/);
});

test('precompute refuses publication or verification without the service-role key', async () => {
  const { assertPublicationEnvironment } = await import('../src/geo/precompute-guard.mjs');
  const previewOnly = { SUPABASE_PREVIEW_READ_KEY: 'preview-key' };
  assert.doesNotThrow(() => assertPublicationEnvironment({ publish: false, mode: 'backfill', env: previewOnly }));
  assert.throws(() => assertPublicationEnvironment({ publish: true, mode: 'backfill', env: previewOnly }), /service_role_required_for_publication_or_verify/);
  assert.throws(() => assertPublicationEnvironment({ publish: false, mode: 'verify', env: previewOnly }), /service_role_required_for_publication_or_verify/);
  assert.doesNotThrow(() => assertPublicationEnvironment({ publish: true, mode: 'backfill', env: { ...previewOnly, SUPABASE_SERVICE_ROLE_KEY: 'service-key' } }));
});
