/** check.js - syntax check of every JavaScript file, plus a check that no real-looking Slack token is in the tree. */

const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const SKIP = new Set(['node_modules', '.git', 'audit']);
const TOKEN = /xox[abeprs]-\d{6,}|xapp-\d-[A-Z0-9]{6,}/;

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    if (SKIP.has(e.name) || e.name === '.env') return [];
    const full = path.join(dir, e.name);
    return e.isDirectory() ? files(full) : [full];
  });
}

let failed = 0;
let checked = 0;
for (const file of files(ROOT)) {
  const name = path.relative(ROOT, file);
  if (TOKEN.test(fs.readFileSync(file, 'utf8'))) {
    failed += 1;
    console.error(`${name}: contains something that looks like a Slack token`);
  }
  if (!file.endsWith('.js')) continue;
  checked += 1;
  const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
  if (r.status !== 0) {
    failed += 1;
    console.error(r.stderr);
  }
}
console.log(`check: ${checked} JavaScript files, ${failed} problems`);
process.exit(failed ? 1 : 0);
