/**
 * The command line tools as a user runs them: help without a token, reading from the store, choosing the right person,
 * refusing to send without a confirmation, the watcher, the demo, and the installer of the skills. Slack is the fake one
 * from the demo on 127.0.0.1; child processes load the network guard.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const store = require('../lib/db');
const { demoWorld } = require('../demo/world');
const { serveSlack } = require('./helpers/slack-server');
const { tempDir } = require('./helpers/temp');

const ROOT = path.join(__dirname, '..');
const GUARD = ['--require', path.join(__dirname, 'helpers', 'loopback-only.js')];
const NOW = Math.floor(Date.now() / 1000);

function run(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...GUARD, ...args], { cwd: ROOT, env: { PATH: process.env.PATH, HOME: env.SLACK_HUB_HOME || ROOT, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { errors += d; });
    child.on('close', (code) => resolve({ code, output, errors }));
  });
}

/** Profile folder with a config, and optionally a store. */
function profile({ withStore = false } = {}) {
  const dir = tempDir('hub-test-');
  const dbPath = path.join(dir, 'inbox.db');
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ...example, dbPath }));
  return { env: { SLACK_HUB_HOME: dir, SLACK_USER_TOKEN: 'test-only' }, dbPath, db: withStore ? store.openDb(dbPath) : null };
}

test('help needs neither token nor configuration', async () => {
  for (const args of [[], ['help'], ['--help']]) {
    const r = await run(['slack.js', ...args]);
    assert.equal(r.code, 0);
    assert.match(r.output, /Usage: node slack\.js <command>/);
    assert.equal(r.errors, '');
  }
  const wrong = await run(['slack.js', 'constructor']);
  assert.equal(wrong.code, 1);
  assert.match(wrong.errors, /unknown command "constructor"/);
});

test('without a store, reading commands say how to get one and create no empty file', async () => {
  const { env, dbPath } = profile();
  for (const args of [['history', 'C0LAUNCH01'], ['inbox'], ['status']]) {
    const r = await run(['slack.js', ...args], env);
    assert.equal(r.code, 1, args.join(' '));
    assert.match(r.errors, /there is no inbox yet .*node daemon\.js/);
  }
  assert.equal(fs.existsSync(dbPath), false);
});

test('history prints the newest messages of the period, oldest first, and leaves out deleted ones', async () => {
  const { env, db } = profile({ withStore: true });
  store.upsertChannel(db, { id: 'C0LAUNCH01', name: 'launch', type: 'channel' });
  store.setUserFlags(db, 'U0ADA00001', { name: 'Ada Lind' });
  for (let i = 1; i <= 6; i += 1) {
    store.upsertMessage(db, { channel: 'C0LAUNCH01', ts: `${NOW - 600 + i}.000100`, user: 'U0ADA00001', text: `message ${i}`, kind: 'watchlist' });
  }
  store.markDeleted(db, 'C0LAUNCH01', `${NOW - 600 + 6}.000100`);
  db.close();
  const r = await run(['slack.js', 'history', '#launch', '--limit', '2'], env);
  assert.equal(r.code, 0, r.errors);
  assert.deepEqual(r.output.match(/message \d/g), ['message 4', 'message 5']);
  assert.equal((await run(['slack.js', 'history', '#launch', '--since', 'yesterday'], env)).code, 1);
});

test('send without --yes and without a terminal sends nothing, with --yes exactly once, and both show the full name', async () => {
  const { world } = demoWorld(NOW);
  const slack = await serveSlack(world);
  try {
    const { env } = profile();
    const live = { ...env, SLACK_HUB_API_URL: slack.url };
    const refused = await run(['slack.js', 'send', '@bruno', 'Hello'], live);
    assert.equal(refused.code, 1);
    assert.match(refused.output, /To @Bruno Weiss \(U0BRUNO001\), as you:\n\n {4}Hello\n\n/);
    assert.match(refused.errors, /not confirmed/);
    assert.equal(slack.sent.length, 0);
    const sent = await run(['slack.js', 'send', '@bruno', 'Hello', '--yes'], live);
    assert.equal(sent.code, 0, sent.errors);
    assert.match(sent.output, /^Sent to @Bruno Weiss \(U0BRUNO001\) as you/);
    assert.deepEqual(slack.sent.map((m) => [m.channel, m.text]), [['D0BRUNO001', 'Hello']]);
  } finally {
    await slack.close();
  }
});

test('channel create, archive and invite stop without a confirmation, before anything is changed', async () => {
  const { world } = demoWorld(NOW);
  const changed = [];
  const record = (name) => [`conversations.${name}`, () => { changed.push(name); return { ok: true, channel: { id: 'C0NEW00001' } }; }];
  const slack = await serveSlack(world, { methods: Object.fromEntries(['create', 'archive', 'invite'].map(record)) });
  try {
    const { env } = profile();
    for (const args of [['create', 'new'], ['archive', 'C0LAUNCH01'], ['invite', 'C0LAUNCH01', 'U0BRUNO001']]) {
      const r = await run(['slack.js', 'channel', ...args], { ...env, SLACK_HUB_API_URL: slack.url });
      assert.equal(r.code, 1);
      assert.match(r.errors, /not confirmed/, args.join(' '));
    }
    assert.deepEqual(changed, []);
    await run(['slack.js', 'channel', 'create', 'new', '--yes'], { ...env, SLACK_HUB_API_URL: slack.url });
    assert.deepEqual(changed, ['create'], 'control: the recording sees a confirmed call');
  } finally {
    await slack.close();
  }
});

test('watchlist add and remove edit the config of the profile', async () => {
  const { env } = profile();
  const list = () => JSON.parse(fs.readFileSync(path.join(env.SLACK_HUB_HOME, 'config.json'), 'utf8')).capture.watchlist;
  assert.equal((await run(['slack.js', 'watchlist', 'add', 'C0LAUNCH01'], env)).code, 0);
  assert.deepEqual(list(), ['C0LAUNCH01']);
  assert.equal((await run(['slack.js', 'watchlist', 'add', '#launch'], env)).code, 1);
  assert.equal((await run(['slack.js', 'watchlist', 'remove', 'C0LAUNCH01'], env)).code, 0);
  assert.deepEqual(list(), []);
});

test('watch: exit 0 with the new messages and LAST_TS, exit 3 when the time is up, your own messages do not count', async () => {
  const { env, db } = profile({ withStore: true });
  const put = (sec, user, text, kind) => store.upsertMessage(db, { channel: 'C0LAUNCH01', ts: `${NOW + sec}.000100`, user, text, kind });
  put(1, 'U0ADA00001', 'mine', 'self');
  const watch = (after) => run(['watch.js', 'C0LAUNCH01', '--after', after, '--timeout-min', '0.01', '--poll-sec', '0.05'], env);
  const nothing = await watch(`${NOW}.000000`);
  assert.deepEqual([nothing.code, nothing.output], [3, `LAST_TS=${NOW}.000000\n`]);

  const waiting = run(['watch.js', 'C0LAUNCH01', '--after', `${NOW}.000000`, '--timeout-min', '0.2', '--poll-sec', '0.05'], env);
  await new Promise((r) => setTimeout(r, 200));
  put(5, 'U0BRUNO001', 'news', 'watchlist');
  const r = await waiting;
  assert.equal(r.code, 0, r.errors);
  assert.match(r.output, /U0BRUNO001: news/);
  assert.doesNotMatch(r.output, /mine/);
  assert.match(r.output, new RegExp(`LAST_TS=${NOW + 5}\\.000100\\n$`));
  db.close();
});

test('the demo runs without a token: caught up, listed, refused, sent once', async () => {
  const r = await run(['demo/demo.js']);
  assert.equal(r.code, 0, r.errors);
  assert.match(r.output, /caught up: 7 hits, 4 conversations, 6 added/);
  assert.match(r.output, /approve the invoice for the hosting/);
  assert.match(r.output, /Error: not confirmed/);
  assert.equal(r.output.match(/^Sent to @Bruno Weiss \(U0BRUNO001\) as you/gm).length, 1);
});

test('the installer fills in the path, keeps foreign skills, and replaces them only with --force', () => {
  const dir = path.join(tempDir('hub-test-'), 'skills & more');
  const install = (...args) => spawnSync('sh', [path.join(ROOT, 'skills', 'install.sh'), '--dir', dir, ...args], { encoding: 'utf8' });
  const file = (skill) => path.join(dir, skill, 'SKILL.md');
  assert.equal(install().status, 0);
  for (const skill of ['slack', 'slack-live']) {
    const text = fs.readFileSync(file(skill), 'utf8');
    assert.ok(text.includes(`node "${ROOT}/slack.js"`), skill);
    assert.ok(!text.includes('__SLACK_HUB_DIR__'), skill);
    assert.match(text, new RegExp(`^---\\nname: ${skill}\\ndescription: .+\\n---\\n`));
  }
  assert.equal(install().status, 0, 'installing the same again is fine');
  fs.writeFileSync(file('slack-live'), 'my own skill\n');
  fs.writeFileSync(file('slack'), fs.readFileSync(file('slack'), 'utf8'));
  const refused = install();
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /exists and differs/);
  assert.equal(fs.readFileSync(file('slack-live'), 'utf8'), 'my own skill\n');
  assert.equal(install('--force').status, 0);
  assert.equal(fs.readFileSync(`${file('slack-live')}.bak`, 'utf8'), 'my own skill\n');
});
