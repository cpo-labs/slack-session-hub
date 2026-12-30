/** Profiles, .env and config.json (lib/env.js). HOME is fixed when the module loads, so each case runs in its own process. */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('./helpers/temp');
const { sendsAsBot } = require('../lib/env');

const ENV_JS = path.join(__dirname, '..', 'lib', 'env.js');
const ROOT = path.join(__dirname, '..');

/** Load env.js in a fresh process and return what `script` prints as JSON. */
function probe(extraEnv, script) {
  const env = { ...process.env, ...extraEnv };
  for (const k of ['SLACK_HUB_HOME', 'SLACK_USER_TOKEN', 'SLACK_APP_TOKEN', 'SLACK_BOT_TOKEN']) if (!(k in extraEnv)) delete env[k];
  const res = spawnSync(process.execPath, ['-e', `const e = require(${JSON.stringify(ENV_JS)}); const out = (x) => process.stdout.write(JSON.stringify(x)); ${script}`], {
    env, encoding: 'utf-8',
  });
  if (res.status !== 0) throw new Error(res.stderr);
  return JSON.parse(res.stdout);
}

function profileDir(files) {
  const dir = path.join(tempDir('hub-test-'), 'profile');
  fs.mkdirSync(dir);
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), body);
  return dir;
}

test('without SLACK_HUB_HOME the profile is the repository folder', () => {
  assert.deepEqual(probe({}, 'out({ home: e.HOME, root: e.ROOT })'), { home: ROOT, root: ROOT });
});

test('SLACK_HUB_HOME reads config.json from the profile', () => {
  const dir = profileDir({ 'config.json': JSON.stringify({ capture: { watchlist: ['C1'] } }) });
  const out = probe({ SLACK_HUB_HOME: dir }, 'out({ home: e.HOME, cfg: e.loadConfig() })');
  assert.equal(out.home, dir);
  assert.deepEqual(out.cfg.capture.watchlist, ['C1']);
});

test('without config.json the example applies, and it captures no DMs', () => {
  const { capture } = probe({ SLACK_HUB_HOME: profileDir({}) }, 'out(e.loadConfig())');
  assert.deepEqual([capture.im, capture.mpim, capture.watchlist], [false, false, []]);
});

test('config.envFile points to a .env relative to the profile', () => {
  const dir = profileDir({ 'config.json': JSON.stringify({ envFile: '../secret.env' }) });
  fs.writeFileSync(path.join(dir, '..', 'secret.env'), 'SLACK_USER_TOKEN=xoxp-probe\nSLACK_BOT_TOKEN=xoxb-probe\n');
  assert.deepEqual(probe({ SLACK_HUB_HOME: dir }, 'e.loadEnv(); out([process.env.SLACK_USER_TOKEN, process.env.SLACK_BOT_TOKEN])'), ['xoxp-probe', 'xoxb-probe']);
});

test('without envFile, <profile>/.env applies, and an exported variable wins over it', () => {
  const dir = profileDir({ 'config.json': '{}', '.env': 'SLACK_USER_TOKEN=xoxp-file\n' });
  assert.equal(probe({ SLACK_HUB_HOME: dir }, 'e.loadEnv(); out(process.env.SLACK_USER_TOKEN)'), 'xoxp-file');
  assert.equal(probe({ SLACK_HUB_HOME: dir, SLACK_USER_TOKEN: 'xoxp-exported' }, 'e.loadEnv(); out(process.env.SLACK_USER_TOKEN)'), 'xoxp-exported');
});

test('no .env file is needed when the variable is exported; a missing or empty one is named in the error', () => {
  const empty = profileDir({ '.env': 'SLACK_USER_TOKEN=\n' });
  assert.equal(probe({ SLACK_HUB_HOME: profileDir({}), SLACK_USER_TOKEN: 'xoxp-exported' }, 'e.loadEnv(); out(1)'), 1);
  assert.throws(() => probe({ SLACK_HUB_HOME: empty }, 'e.loadEnv()'), /SLACK_USER_TOKEN is not set/);
  assert.throws(() => probe({ SLACK_HUB_HOME: empty, SLACK_USER_TOKEN: 'x' }, "e.loadEnv(['SLACK_USER_TOKEN', 'SLACK_APP_TOKEN'])"), /SLACK_APP_TOKEN is not set/);
});

test('sender: only sendAs "bot" without --as-user sends as the bot', () => {
  assert.equal(sendsAsBot({ sendAs: 'bot' }, false), true);
  assert.equal(sendsAsBot({ sendAs: 'bot' }, true), false);
  assert.equal(sendsAsBot({}, false), false);
  assert.equal(sendsAsBot(undefined, false), false);
});
