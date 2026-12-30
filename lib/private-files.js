/**
 * private-files.js - files with messages in them are readable for their owner only, whatever the umask says.
 *
 * Contract: privateDir(dir) creates missing folders with mode 0700 and leaves existing ones as they are (they may belong
 * to something else). privateFile(file) creates the file with mode 0600 if it is missing and corrects an existing one.
 */

const fs = require('fs');

function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function privateFile(file) {
  fs.closeSync(fs.openSync(file, 'a', 0o600));
  if (fs.statSync(file).mode & 0o077) fs.chmodSync(file, 0o600);
}

module.exports = { privateDir, privateFile };
