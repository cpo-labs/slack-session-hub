#!/usr/bin/env node
/**
 * demo.js - shows the tool without a Slack account: `npm run demo`.
 *
 * Starts the fake Slack from the tests on 127.0.0.1 with made-up messages, lets the real catch-up fill a temporary inbox
 * as the daemon would after a night offline, and then runs the real command line tool against it. Nothing leaves this
 * machine, no token is needed, and the temporary folder is removed at the end.
 *
 * runDemo(write) -> promise; `write(kind, text)` receives kind 'note' | 'command' | 'output'.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const store = require('../lib/db');
const { catchUp } = require('../lib/catchup');
const { handleMessage } = require('../daemon');
const { serveSlack } = require('../test/helpers/slack-server');
const { demoWorld, LAUNCH } = require('./world');

const ROOT = path.join(__dirname, '..');
const SCOPES = ['channels:read', 'groups:read', 'im:read', 'mpim:read', 'im:write'];

/** What the daemon does after a night offline: catch up from the last known point. */
async function catchUpOvernight({ dir, config, world, clock, me, offlineSince }) {
  const db = store.openDb(path.join(dir, 'inbox.db'));
  store.setMeta(db, 'me', me);
  store.setMeta(db, 'team_id', 'T0EXAMPLE');
  store.setMeta(db, 'watermark', offlineSince);
  const ctx = { me, capture: config.capture, isOwnThread: (c, t) => store.isOwnThread(db, c, t) };
  const lines = [];
  await catchUp({
    client: world.client, db, handle: handleMessage, ctx, config, now: clock.now, sleep: clock.sleep, throttle: world.throttle,
    log: (m) => lines.push(`INFO ${m}`), logError: (m) => lines.push(`ERROR ${m}`), logWarn: (m) => lines.push(`WARN ${m}`),
  });
  store.setMeta(db, 'heartbeat_at', new Date().toISOString());
  db.close();
  return lines;
}

function run(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['slack.js', ...args], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { output += d; });
    child.on('error', reject);
    child.on('close', () => resolve(output.trimEnd()));
  });
}

const quote = (arg) => (/^[\w@.:-]+$/.test(arg) ? arg : `'${arg}'`);

async function runDemo(write) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'slack-session-hub-demo-'));
  let slack;
  try {
    const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
    const config = {
      ...example, capture: { ...example.capture, im: true, mpim: true, watchlist: [LAUNCH] }, dbPath: path.join(dir, 'inbox.db'),
    };
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
    const demo = demoWorld(Math.floor(Date.now() / 1000));

    write('note', 'The daemon was offline overnight. It starts again and catches up:');
    for (const line of await catchUpOvernight({ dir, config, ...demo })) write('output', line);

    slack = await serveSlack(demo.world, { scopes: SCOPES });
    const env = { SLACK_HUB_HOME: dir, SLACK_HUB_API_URL: slack.url, SLACK_USER_TOKEN: 'demo-token' };
    const step = async (note, args) => {
      write('note', note);
      write('command', `node slack.js ${args.map(quote).join(' ')}`);
      write('output', await run(args, env));
    };
    await step('What is waiting for an answer?', ['inbox']);
    await step('Read a channel from the local store:', ['history', '#launch']);
    await step('Search all of Slack:', ['search', 'invoice']);
    const reply = ['send', '@bruno', 'Approved, thank you.'];
    await step('Without your approval nothing is sent:', reply);
    await step('After you approved the text:', [...reply, '--yes']);
    return { sent: slack.sent };
  } finally {
    if (slack) await slack.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (require.main === module) {
  const prefix = { note: '\n# ', command: '$ ', output: '' };
  runDemo((kind, text) => process.stdout.write(`${prefix[kind]}${text}\n`)).catch((err) => {
    process.stderr.write(`demo failed: ${err.message}\n`);
    process.exit(1);
  });
}

module.exports = { runDemo };
