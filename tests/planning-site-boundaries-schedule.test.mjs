import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const workflow = fs.readFileSync(new URL('../.github/workflows/planning-site-boundaries.yml', import.meta.url), 'utf8');

test('boundary refresh schedule is low-frequency, main-only, protected and covers both sources', () => {
  assert.match(workflow, /schedule:\s*\n\s*# Weekly low-traffic incremental refresh[^\n]*\n\s*- cron: "23 3 \* \* 0"/);
  assert.match(workflow, /github\.event_name == 'schedule' \|\|/);
  assert.match(workflow, /vars\.PLANNING_BOUNDARY_APPLY_ENABLED == 'true'/);
  assert.match(workflow, /environment: planning-site-boundaries-production/);
  assert.match(workflow, /run_apply npad\s*\n\s*run_apply corkcity/);
});
