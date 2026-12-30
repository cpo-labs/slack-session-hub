#!/usr/bin/env node
/**
 * watch.js - blocks until the store has new messages for a channel, prints them and exits. Meant as a background task of a
 * session: the task ending is the signal. Reads only the store that daemon.js fills.
 *
 *   node watch.js <channel-id> [--after <ts>] [--timeout-min 45] [--poll-sec 10]
 *
 * Exit 0 = new messages (on stdout), exit 3 = time is up without news. The last line is always LAST_TS=<ts>, the value for
 * --after of the next call.
 */

const fs = require('fs');
const { loadConfig, resolveDbPath } = require('./lib/env');
const { parseArgs } = require('./lib/args');
const { oneLine, print, printError, messageLine } = require('./lib/format');
const store = require('./lib/db');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(msg) {
  printError(`watch: ${oneLine(msg)}\n`);
  process.exit(1);
}

function number(o, name, fallback) {
  if (!(name in o)) return fallback;
  const value = Number(o[name]);
  return value > 0 ? value : fail(`${name} needs a positive number`);
}

async function main() {
  const o = parseArgs('watch', process.argv.slice(2), { options: ['--after', '--timeout-min', '--poll-sec'] });
  const [channel, ...more] = o.rest;
  if (!channel || more.length || !/^[CDG][A-Z0-9]{6,}$/.test(channel)) fail('expected one raw channel ID (find it with: node slack.js resolve <target>)');
  let after = o['--after'] ?? String(Date.now() / 1000);
  if (!/^\d{10}(\.\d+)?$/.test(after)) fail('--after needs a Slack timestamp like 1765000000.000100');
  const deadline = Date.now() + number(o, '--timeout-min', 45) * 60_000;
  const pollMs = number(o, '--poll-sec', 10) * 1000;

  const file = resolveDbPath(loadConfig());
  if (!fs.existsSync(file)) fail(`there is no inbox yet (${file}), start the daemon first: node daemon.js`);
  const db = store.openDb(file);
  const q = db.prepare(
    'SELECT m.*, u.name AS user_name FROM messages m LEFT JOIN users u ON u.id = m.user '
    + "WHERE m.channel = ? AND m.ts > ? AND m.kind != 'self' AND m.deleted = 0 ORDER BY m.ts ASC"
  );

  while (Date.now() < deadline) {
    const rows = q.all(channel, after);
    if (rows.length) {
      for (const m of rows) {
        print(messageLine(m, { who: m.user_name || m.user }));
        after = m.ts;
      }
      print(`LAST_TS=${after}\n`);
      process.exit(0);
    }
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
  print(`LAST_TS=${after}\n`);
  process.exit(3);
}

main().catch((err) => fail(err.message));
