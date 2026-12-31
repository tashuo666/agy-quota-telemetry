import { execFileSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIRS = ['lib', 'scripts', 'sidecars', 'tests'];

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(?:mjs|js|cjs)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const files = DIRS.flatMap(d => walk(join(ROOT, d)));
let failed = 0;
for (const file of files) {
  try {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  } catch (err) {
    failed++;
    console.error(`Syntax error in ${file}:\n${err.stderr?.toString() || err.message}`);
  }
}

if (failed > 0) {
  process.exitCode = 1;
} else {
  console.log(`Syntax check passed for ${files.length} files.`);
}
