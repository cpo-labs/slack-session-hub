/**
 * The daemon as a process, against a local Slack with a real websocket: it catches up what arrived while it was off,
 * stores live messages, catches up again after a reconnect, and stops cleanly. Without a token it does not start.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { WebSocketServer } = require('ws');

const store = require('../lib/db');
const { createFakeSlack } = require('./helpers/fake-slack');
const { serveSlack } = require('./helpers/slack-server');
const { tempDir } = require('./helpers/temp');

const ROOT = path.join(__dirname, '..');
const GUARD = ['--require', path.join(__dirname, 'helpers', 'loopback-only.js')];
const ME = 'U0ADA00001';
const DM = 'D0BRUNO001';
const now = () => Math.floor(Date.now() / 1000);

async function until(condition, what, limitMs = 20_000) {
  const deadline = Date.now() + limitMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what()}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function startDaemon(env) {
  const child = spawn(process.execPath, [...GUARD, 'daemon.js'], { cwd: ROOT, env: { PATH: process.env.PATH, ...env } });
  const state = { child, log: '', code: undefined };
  child.stdout.on('data', (d) => { state.log += d; });
  child.stderr.on('data', (d) => { state.log += d; });
  state.closed = new Promise((r) => child.on('close', (code) => { state.code = code; r(code); }));
  return state;
}

function profile(dir) {
  const dbPath = path.join(dir, 'inbox.db');
  const capture = { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: [] };
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ capture, triage: {}, dbPath }));
  return dbPath;
}

test('off, live, disconnected: every message is stored once', async () => {
  const dir = tempDir('hub-test-');
  const dbPath = profile(dir);
  const user = (id, name) => ({ id, name, real_name: name, team_id: 'T0EXAMPLE', is_bot: false });
  const world = createFakeSlack({
    clock: { now: Date.now, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) }, me: ME,
    conversations: [{ id: DM, type: 'im', name: '', members: [ME, 'U0BRUNO001'] }], users: [user(ME, 'Ada'), user('U0BRUNO001', 'Bruno')],
  });
  const message = (secondsAgo, text, n) => ({ channel: DM, ts: `${now() - secondsAgo}.${String(n).padStart(6, '0')}`, user: 'U0BRUNO001', text });
  world.messages.push(message(1800, 'while it was off', 1));

  const sockets = [];
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  wss.on('connection', (ws) => {
    sockets.push(ws);
    ws.send(JSON.stringify({ type: 'hello', num_connections: 1, connection_info: { app_id: 'A0EXAMPLE' } }));
  });
  await new Promise((r) => wss.on('listening', r));
  const slack = await serveSlack(world, {
    methods: { 'apps.connections.open': () => ({ ok: true, url: `ws://127.0.0.1:${wss.address().port}/` }) },
  });

  const db = store.openDb(dbPath);
  store.setMeta(db, 'watermark', now() - 3600);
  const texts = () => db.prepare('SELECT text FROM messages ORDER BY ts').all().map((r) => r.text);
  const daemon = startDaemon({ SLACK_HUB_HOME: dir, SLACK_HUB_API_URL: slack.url, SLACK_USER_TOKEN: 'test-only', SLACK_APP_TOKEN: 'test-only' });
  const what = () => `${texts().join(', ')}\n${daemon.log}`;
  try {
    await until(() => texts().includes('while it was off'), what);

    const live = message(0, 'live', 2);
    world.messages.push(live);
    const envelope = {
      envelope_id: 'e1', type: 'events_api', accepts_response_payload: false,
      payload: {
        type: 'event_callback', team_id: 'T0EXAMPLE', api_app_id: 'A0EXAMPLE', event_id: 'Ev1',
        authorizations: [{ team_id: 'T0EXAMPLE', user_id: ME, is_bot: false }], event: { type: 'message', channel_type: 'im', ...live },
      },
    };
    sockets.at(-1).send(JSON.stringify(envelope));
    await until(() => texts().includes('live'), what);
    await until(() => store.getMeta(db, 'caught_up_at'), what);
    assert.ok(store.getMeta(db, 'heartbeat_at'));

    const before = sockets.length;
    const caughtUpAt = store.getMeta(db, 'caught_up_at');
    sockets.at(-1).close();
    await until(() => sockets.length > before && store.getMeta(db, 'caught_up_at') !== caughtUpAt, what);
    assert.deepEqual(texts(), ['while it was off', 'live']);

    daemon.child.kill('SIGTERM');
    assert.equal(await daemon.closed, 0, daemon.log);
    assert.doesNotMatch(daemon.log, /ERROR|test-only/);
  } finally {
    daemon.child.kill('SIGKILL');
    for (const ws of wss.clients) ws.terminate();
    wss.close();
    await slack.close();
    db.close();
  }
});

test('without a token the daemon does not start and says what is missing', async () => {
  for (const [env, key] of [[{}, 'SLACK_USER_TOKEN'], [{ SLACK_USER_TOKEN: 'test-only' }, 'SLACK_APP_TOKEN']]) {
    const dir = tempDir('hub-test-');
    const dbPath = profile(dir);
    const daemon = startDaemon({ SLACK_HUB_HOME: dir, ...env });
    assert.equal(await daemon.closed, 1);
    assert.match(daemon.log, new RegExp(`fatal: ${key} is not set`));
    assert.equal(fs.existsSync(dbPath), false);
  }
});
