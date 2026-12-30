/**
 * audit.js - audit log for every writing Slack action (send, mark, channel operations).
 * One JSONL file per month in <profile>/audit/ (ignored by git, readable for the owner only). No tokens, just action,
 * content and context.
 *
 * Contract: audited(action, detail, call, resultOf) writes an entry with state "attempt" first; if that fails, `call` is
 * not made (NotStartedError). Then it makes the call and adds an entry with state "done" or "failed" and the same id. If this second entry
 * cannot be written, that is only a warning: an error would invite repeating something that already happened.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { HOME } = require('./env');
const { printError } = require('./format');
const { privateDir, privateFile } = require('./private-files');

const AUDIT_DIR = path.join(HOME, 'audit');

function audit(action, detail) {
  privateDir(AUDIT_DIR);
  const now = new Date();
  const file = path.join(AUDIT_DIR, `audit-${now.toISOString().slice(0, 7)}.jsonl`);
  privateFile(file);
  const entry = { at: now.toISOString(), host: os.hostname(), action, ...detail };
  fs.appendFileSync(file, JSON.stringify(entry) + '\n');
}

/** Name of a Slack or network error, never the token or a text. */
function errorName(err) {
  const code = err && err.code;
  return (err && err.data && err.data.error) || (code === 'slack_webapi_rate_limited_error' ? 'ratelimited' : code) || 'unknown';
}

/** The call was not made, because it could not be recorded. */
class NotStartedError extends Error {}

async function audited(action, detail, call, resultOf = () => ({})) {
  const id = crypto.randomUUID();
  try {
    audit(action, { id, state: 'attempt', ...detail });
  } catch (err) {
    throw new NotStartedError(`Nothing was done in Slack: the audit log cannot be written (${errorName(err)}, ${AUDIT_DIR})`);
  }
  let res;
  try {
    res = await call();
  } catch (err) {
    try {
      audit(action, { id, state: 'failed', error: errorName(err) });
    } catch (auditErr) {
      printError(`Warning: the failure could not be added to the audit log (${errorName(auditErr)}, ${AUDIT_DIR}).\n`);
    }
    throw err;
  }
  try {
    audit(action, { id, state: 'done', ...resultOf(res) });
  } catch (err) {
    printError(`Warning: ${action} WAS carried out in Slack, do not repeat it. Only the audit log could not be updated `
      + `(${errorName(err)}, ${AUDIT_DIR}).\n`);
  }
  return res;
}

module.exports = { audited, errorName, NotStartedError, AUDIT_DIR };
