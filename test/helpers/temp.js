/**
 * temp.js - test folders that disappear after the run.
 *
 * Contract: tempDir(prefix) creates a folder below the system temp folder and removes it when the test process ends.
 * Not included: cleaning up between tests.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const created = [];
process.on('exit', () => {
  for (const d of created) fs.rmSync(d, { recursive: true, force: true });
});

function tempDir(prefix) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.push(d);
  return d;
}

module.exports = { tempDir };
