import { readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const roots = ['test', 'tests'];

async function collect(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await collect(path));
    else if (entry.name.endsWith('.test.mjs')) files.push(relative(root, path));
  }
  return files;
}

const files = [];
for (const directory of roots) {
  files.push(...await collect(join(root, directory)));
}
files.sort();

if (!files.length) {
  console.error('No offline regression test files found');
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  ['--import', './test/offline-setup.mjs', '--test', ...files],
  { cwd: root, stdio: 'inherit' },
);
if (result.error) throw result.error;
if (result.signal) process.kill(process.pid, result.signal);
process.exit(result.status ?? 1);
