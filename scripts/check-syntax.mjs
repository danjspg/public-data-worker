import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';

const roots = ['src', 'test', 'tests', 'scripts'];
const excluded = new Set(['node_modules', '.git']);

async function collect(dir) {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (excluded.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...await collect(path));
    else if (entry.name.endsWith('.mjs')) files.push(path);
  }
  return files;
}

const files = [];
for (const root of roots) {
  try {
    files.push(...await collect(root));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
}
files.sort();

let failed = 0;
for (const file of files) {
  const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' });
  if (result.status !== 0) {
    failed += 1;
    console.error(`Syntax check failed: ${relative(process.cwd(), file)}`);
  }
}

if (failed) {
  console.error(`${failed} of ${files.length} files failed syntax checks`);
  process.exit(1);
}
console.log(`Syntax OK: ${files.length} files`);
