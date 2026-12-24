import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const workflow = fs.readFileSync(new URL('../.github/workflows/national-geo-ephemeral-backfill.yml', import.meta.url), 'utf8');

test('ephemeral geo backfill defaults to read-only preview', () => {
  assert.match(workflow, /publish:\s*\n\s*description:[^\n]*\n\s*type: boolean\s*\n\s*default: false/);
  assert.match(workflow, /^  preview:\s*\n\s*if: \$\{\{ !inputs\.publish \}\}/m);
  assert.match(workflow, /Compute preview enrichment without publishing/);
  const previewJob = workflow.slice(workflow.indexOf('\n  preview:\n'), workflow.indexOf('\n  publish:\n'));
  assert.doesNotMatch(previewJob, /SUPABASE_SERVICE_ROLE_KEY|secrets\.WORKER_DATABASE_URL|--publish/);
  assert.match(previewJob, /SUPABASE_PREVIEW_READ_KEY/);
});

test('ephemeral geo publication is main-only and requires the protected production environment', () => {
  const publishJob = workflow.slice(workflow.indexOf('\n  publish:\n'));
  assert.match(publishJob, /if: \$\{\{ inputs\.publish && github\.ref == 'refs\/heads\/main' \}\}/);
  assert.match(publishJob, /environment: planning-geo-enrichment-production/);
  assert.match(publishJob, /if \[ "\$\{GITHUB_REF\}" != "refs\/heads\/main" \]; then/);
  assert.match(publishJob, /args=\(--mode=backfill --limit=0 --batch-size="\$BATCH_SIZE" --publish\)/);
});

test('precompute refuses publication or verification without the service-role key', async () => {
  const { runPrecompute } = await import('../src/geo/precompute.mjs');
  const previous = {
    url: process.env.NEXT_PUBLIC_SUPABASE_URL,
    service: process.env.SUPABASE_SERVICE_ROLE_KEY,
    preview: process.env.SUPABASE_PREVIEW_READ_KEY,
  };
  try {
    process.env.NEXT_PUBLIC_SUPABASE_URL = 'https://example.supabase.co';
    process.env.SUPABASE_PREVIEW_READ_KEY = 'preview-key';
    delete process.env.SUPABASE_SERVICE_ROLE_KEY;
    await assert.rejects(() => runPrecompute({ mode: 'backfill', publish: true }), /service_role_required_for_publication_or_verify/);
    await assert.rejects(() => runPrecompute({ mode: 'verify' }), /service_role_required_for_publication_or_verify/);
  } finally {
    for (const [key, value] of [['NEXT_PUBLIC_SUPABASE_URL', previous.url], ['SUPABASE_SERVICE_ROLE_KEY', previous.service], ['SUPABASE_PREVIEW_READ_KEY', previous.preview]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
