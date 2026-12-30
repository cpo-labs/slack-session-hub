/**
 * Safety of the command line tool: commands that ask Slack exactly once do not retry and do not hang, the token never goes
 * to an address outside this machine, and nothing in the tests leaves loopback. Slack is a local HTTP stand-in.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const store = require('../lib/db');
const { tempDir } = require('./helpers/temp');
const { clientOptions, singleShotOptions, adopt, REQUEST_TIMEOUT_MS } = require('../lib/env');


test('SLACK_HUB_API_URL applies only together with SLACK_HUB_HOME', () => {
  assert.deepEqual(clientOptions({ SLACK_HUB_API_URL: 'http://127.0.0.1:1/api/' }), {}, 'ignored without a profile');
  assert.deepEqual(clientOptions({ SLACK_HUB_HOME: '/x', SLACK_HUB_API_URL: 'http://127.0.0.1:1/api/' }), { slackApiUrl: 'http://127.0.0.1:1/api/' });
  assert.deepEqual(clientOptions({ SLACK_HUB_HOME: '/x' }), {});
  assert.deepEqual(clientOptions({}), {});
});

/** Local Slack stand-in: records every call and answers with the given responses. */
async function localSlack(responses) {
  const calls = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      calls.push({ url: req.url, body, auth: req.headers.authorization });
      const method = req.url.replace(/^.*\//, '');
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(responses[method] || { ok: false, error: 'unknown_method' }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { calls, url: `http://127.0.0.1:${server.address().port}/api/`, close: () => new Promise((r) => server.close(r)) };
}

function makeProfile() {
  const dir = tempDir('hub-test-');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    capture: { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: [] },
    triage: { dmUnansweredHours: 4, mentionUnansweredHours: 8 }, dbPath: path.join(dir, 'inbox.db'),
  }));
  fs.writeFileSync(path.join(dir, '.env'), 'SLACK_USER_TOKEN=xoxp-test-only\n');
  return dir;
}

// Child processes load the network guard: nothing leaves loopback.
const GUARD = ['--require', path.join(__dirname, 'helpers', 'loopback-only.js')];

function cli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...GUARD, path.join(__dirname, '..', 'slack.js'), ...args], {
      env: { PATH: process.env.PATH, LOOPBACK_ONLY_LOG: process.env.LOOPBACK_ONLY_LOG, ...env },
    });
    let output = '';
    let errors = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { errors += d; });
    child.on('close', (code) => resolve({ code, output, errors }));
  });
}

test('with SLACK_HUB_HOME and SLACK_HUB_API_URL, slack.js talks only to the local address', async () => {
  const slack = await localSlack({ 'conversations.info': { ok: true, channel: { id: 'D00000000', is_im: true, user: 'UADA', last_read: '1765000000.000100' } } });
  try {
    const r = await cli(['read-state', 'D00000000'], { SLACK_HUB_HOME: makeProfile(), SLACK_HUB_API_URL: slack.url });
    assert.equal(r.code, 0, r.errors);
    assert.equal(r.output, '1765000000.000100 UADA\n');
    assert.equal(slack.calls.length, 1);
    assert.match(slack.calls[0].url, /\/api\/conversations\.info$/);
  } finally {
    await slack.close();
  }
});


/** Slack stand-in that counts every call and answers with 429, 500, a dropped connection, or not at all. */
async function brokenSlack(mode) {
  const calls = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      calls.push(req.url);
      if (mode === '429') {
        res.statusCode = 429;
        res.setHeader('retry-after', '1');
        res.end('{}');
      } else if (mode === '500') {
        res.statusCode = 500;
        res.end('{}');
      } else if (mode === 'drop') req.socket.destroy();
      // mode 'silent': no answer, the connection stays open
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    calls,
    url: `http://127.0.0.1:${server.address().port}/api/`,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}

/** Like `cli`, but with a time limit: a hanging command is killed and reports code null. */
function cliWithLimit(args, env, limitMs) {
  return new Promise((resolve) => {
    const start = Date.now();
    const child = spawn(process.execPath, [...GUARD, path.join(__dirname, '..', 'slack.js'), ...args], {
      env: { PATH: process.env.PATH, LOOPBACK_ONLY_LOG: process.env.LOOPBACK_ONLY_LOG, ...env },
    });
    let output = '';
    let errors = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { errors += d; });
    const watchdog = setTimeout(() => child.kill('SIGKILL'), limitMs);
    child.on('close', (code) => { clearTimeout(watchdog); resolve({ code, output, errors, ms: Date.now() - start }); });
  });
}

for (const [command, args] of [['read-state', ['read-state', 'D00000000']], ['mark', ['mark', 'D00000000', '1765000000.000100', '--yes']]]) {
  test(`${command} calls Slack exactly once on 429, 500 and a dropped connection, exit 2, nothing on stdout`, async () => {
    for (const mode of ['429', '500', 'drop']) {
      const slack = await brokenSlack(mode);
      try {
        const r = await cliWithLimit(args, { SLACK_HUB_HOME: makeProfile(), SLACK_HUB_API_URL: slack.url }, 6000);
        assert.equal(r.code, 2, `${mode}: exit 2, not ${r.code} (${r.errors.slice(0, 120)})`);
        assert.equal(slack.calls.length, 1, `${mode}: exactly one call, not ${slack.calls.length}`);
        assert.equal(r.output, '', `${mode}: stdout stays empty, not ${JSON.stringify(r.output)}`);
        assert.match(r.errors, /^error [a-z_]+\n$/, `${mode}: exactly one line "error <name>" on stderr`);
        if (mode === '429') assert.equal(r.errors, 'error ratelimited\n');
      } finally {
        await slack.close();
      }
    }
  });
}

test('status without a network does not hang and reports the scopes as not checkable', async () => {
  const dir = makeProfile();
  store.openDb(path.join(dir, 'inbox.db')).close();
  const dead = await brokenSlack('drop');
  const { url } = dead;
  await dead.close(); // the port is closed now: connection refused
  const r = await cliWithLimit(['status'], { SLACK_HUB_HOME: dir, SLACK_HUB_API_URL: url }, 8000);
  assert.equal(r.code, 0, `status exits with 0, not ${r.code} (${r.errors.slice(0, 120)})`);
  assert.match(r.output, /Read-state scopes: cannot check/);
  assert.match(r.output, /Heartbeat:/, 'the local health lines stay');
});

test('status against a Slack that does not answer ends after the time limit and without a retry', async () => {
  const dir = makeProfile();
  store.openDb(path.join(dir, 'inbox.db')).close();
  const slack = await brokenSlack('silent');
  try {
    const r = await cliWithLimit(['status'], { SLACK_HUB_HOME: dir, SLACK_HUB_API_URL: slack.url, SLACK_HUB_TIMEOUT_MS: '700' }, 6000);
    assert.equal(r.code, 0, `status exits with 0, not ${r.code}`);
    assert.match(r.output, /Read-state scopes: cannot check/);
    assert.match(r.output, /Heartbeat:/, 'the local health lines stay');
    assert.ok(r.ms >= 700 && r.ms < 5000, `after ${r.ms} ms`);
    assert.equal(slack.calls.length, 1, 'without a retry');
  } finally {
    await slack.close();
  }
});

test('single-shot commands: no retry, a rejected call instead of waiting, 8 seconds unless SLACK_HUB_TIMEOUT_MS says otherwise', () => {
  assert.equal(REQUEST_TIMEOUT_MS, 8000);
  assert.deepEqual(singleShotOptions({}), { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout: 8000, logLevel: 'error' });
  assert.equal(singleShotOptions({ SLACK_HUB_TIMEOUT_MS: '700' }).timeout, 700);
  assert.equal(singleShotOptions({ SLACK_HUB_TIMEOUT_MS: 'soon' }).timeout, 8000);
});

// SLACK_HUB_HOME and SLACK_HUB_API_URL only from the real process environment, the API URL only with loopback.

test('SLACK_HUB_API_URL from .env is ignored, even with SLACK_HUB_HOME from the process environment', async () => {
  const slack = await localSlack({ 'conversations.info': { ok: true, channel: { id: 'D00000000', is_im: true, user: 'UADA', last_read: '1765000000.000100' } } });
  try {
    const dir = makeProfile();
    fs.appendFileSync(path.join(dir, '.env'), `SLACK_HUB_API_URL=${slack.url}\n`);
    const r = await cliWithLimit(['read-state', 'D00000000'], { SLACK_HUB_HOME: dir }, 6000);
    assert.equal(slack.calls.length, 0, 'the address from .env gets no call (the token would go there otherwise)');
    // Without an address from the process environment the client goes to slack.com; the guard in the child stops it.
    assert.match(r.errors, /loopback-only: blocked slack\.com:443/, 'the client wanted to reach the real host, the guard stopped it');
    assert.notEqual(r.code, 0);
  } finally {
    await slack.close();
  }
});

test('network guard: throws for targets outside loopback, lets loopback and Unix sockets through', () => {
  const run = (code) => spawnSync(process.execPath, [...GUARD, '-e', code], { encoding: 'utf8', timeout: 5000 });
  const foreign = run("require('net').connect({ host: 'slack.com', port: 443 }).on('error', () => {})");
  assert.notEqual(foreign.status, 0);
  assert.match(foreign.stderr, /loopback-only: blocked slack\.com:443/);
  const ip = run("require('net').connect(80, '192.0.2.1').on('error', () => {})");
  assert.match(ip.stderr, /loopback-only: blocked 192\.0\.2\.1:80/);
  const local = run("require('net').connect(9, '127.0.0.1').on('error', () => process.exit(0))");
  assert.equal(local.status, 0, local.stderr);
  assert.doesNotMatch(local.stderr, /loopback-only/);
  const unix = run("require('net').connect('/tmp/does-not-exist.sock').on('error', () => process.exit(0))");
  assert.equal(unix.status, 0, unix.stderr);
});

test('.env provides neither SLACK_HUB_HOME nor SLACK_HUB_API_URL, everything else is read', () => {
  const env = { PRESENT: 'process' };
  adopt('SLACK_HUB_HOME=/x\nSLACK_HUB_API_URL=http://127.0.0.1:1/api/\nSLACK_USER_TOKEN=abc\nPRESENT=file\n  SLACK_APP_TOKEN = T1 \n', env);
  assert.deepEqual(env, { PRESENT: 'process', SLACK_USER_TOKEN: 'abc', SLACK_APP_TOKEN: 'T1' });
});

test('SLACK_HUB_API_URL only with a loopback address, otherwise an error message without the token', () => {
  const withUrl = (u) => ({ SLACK_HUB_HOME: '/x', SLACK_HUB_API_URL: u, SLACK_USER_TOKEN: 'xoxp-secret' });
  assert.deepEqual(clientOptions(withUrl('http://127.0.0.1:9/api/')), { slackApiUrl: 'http://127.0.0.1:9/api/' });
  assert.deepEqual(clientOptions(withUrl('http://localhost:9/api/')), { slackApiUrl: 'http://localhost:9/api/' });
  for (const wrong of ['https://slack.com/api/', 'http://192.0.2.1/api/', 'http://127.0.0.1.example.org/api/',
    'http://127.0.0.1@example.org/api/', 'http://example.org:80/127.0.0.1/', 'not-an-address']) {
    assert.throws(() => clientOptions(withUrl(wrong)), (err) => /loopback/.test(err.message) && !/xoxp-secret/.test(err.message), wrong);
  }
  assert.deepEqual(clientOptions({ SLACK_HUB_API_URL: 'https://slack.com/api/' }), {}, 'without a profile it stays ignored');
});

test('slack.js stops at an address outside this machine, without a call', async () => {
  const r = await cliWithLimit(['read-state', 'D00000000'], { SLACK_HUB_HOME: makeProfile(), SLACK_HUB_API_URL: 'http://192.0.2.1/api/' }, 6000);
  assert.equal(r.code, 1, `exit 1, not ${r.code}`);
  assert.match(r.errors, /loopback/);
  assert.doesNotMatch(r.errors, /xoxp-test-only/);
});

