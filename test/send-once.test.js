/**
 * `slack.js send` calls chat.postMessage exactly once. If Slack accepts the message and the response gets lost
 * (connection drop, 500, 503), nothing is sent a second time in your name, and the result is an error instead of "Sent".
 * Control: the default client does send a second time in the same situation. Only Slack is fake (loopback); child
 * processes load the network guard.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { tempDir } = require('./helpers/temp');

const GUARD = ['--require', path.join(__dirname, 'helpers', 'loopback-only.js')];
const SLACK_JS = path.join(__dirname, '..', 'slack.js');
const CHANNEL = 'C0DEST001';

/** Slack stand-in: accepts (and counts) every message, then loses the response as given by the mode. */
async function slackLosingResponse(mode) {
  const sends = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      if (/conversations\.info$/.test(req.url)) { // looking up the target works, only the message gets lost
        res.setHeader('content-type', 'application/json');
        return void res.end(JSON.stringify({ ok: true, channel: { id: CHANNEL, name: 'general' } }));
      }
      sends.push(req.url);
      if (mode === 'drop') req.socket.destroy();
      else { res.statusCode = Number(mode); res.end('{}'); }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    sends,
    url: `http://127.0.0.1:${server.address().port}/api/`,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}

function makeProfile(extraConfig = {}, extraEnv = '') {
  const dir = tempDir('hub-test-');
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    capture: { im: false, mpim: false, mentions: true, ownThreads: true, watchlist: [] },
    triage: { dmUnansweredHours: 4, mentionUnansweredHours: 8 }, dbPath: path.join(dir, 'inbox.db'), ...extraConfig,
  }));
  fs.writeFileSync(path.join(dir, '.env'), `SLACK_USER_TOKEN=xoxp-test-only\n${extraEnv}`);
  return dir;
}

function send(slack, dir, limitMs = 15_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...GUARD, SLACK_JS, 'send', CHANNEL, 'Test', '--yes'], {
      env: { PATH: process.env.PATH, SLACK_HUB_HOME: dir, SLACK_HUB_API_URL: slack.url },
    });
    let output = '';
    let errors = '';
    child.stdout.on('data', (d) => { output += d; });
    child.stderr.on('data', (d) => { errors += d; });
    const watchdog = setTimeout(() => child.kill('SIGKILL'), limitMs);
    child.on('close', (code) => { clearTimeout(watchdog); resolve({ code, output, errors }); });
  });
}

for (const mode of ['drop', '500', '503']) {
  for (const [who, extraConfig, extraEnv] of [
    ['as you', {}, ''],
    ['as bot', { sendAs: 'bot' }, 'SLACK_BOT_TOKEN=xoxb-test-only\n'],
  ]) {
    test(`send ${who} sends exactly once when the message was accepted but the response got lost (${mode}), and reports an error`, async () => {
      const slack = await slackLosingResponse(mode);
      try {
        const dir = makeProfile(extraConfig, extraEnv);
        const r = await send(slack, dir);
        assert.equal(slack.sends.length, 1, `exactly one message, not ${slack.sends.length}`);
        assert.notEqual(r.code, 0, 'an error instead of ok');
        assert.doesNotMatch(r.output, /Sent to/);
        assert.match(r.errors, /may have been delivered/, 'the error says that the message may be there');
        assert.doesNotMatch(r.errors, /xox[pb]-/, 'no token in the error');
        const [log] = fs.readdirSync(path.join(dir, 'audit'));
        const [attempt, result] = fs.readFileSync(path.join(dir, 'audit', log), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
        assert.deepEqual([attempt.action, attempt.state, attempt.text], ['send', 'attempt', 'Test'], 'recorded before the call');
        assert.deepEqual([result.state, result.id], ['failed', attempt.id], 'the audit log has the unconfirmed attempt');
      } finally {
        await slack.close();
      }
    });
  }
}

test('control: the default client sends a second time in the same situation', async () => {
  const slack = await slackLosingResponse('drop');
  const web = require.resolve('@slack/web-api', { paths: [path.join(__dirname, '..')] });
  const child = spawn(process.execPath, [...GUARD, '-e', `
    const { WebClient } = require(${JSON.stringify(web)});
    new WebClient('xoxp-test-only', { slackApiUrl: ${JSON.stringify(slack.url)}, logLevel: 'error' })
      .chat.postMessage({ channel: ${JSON.stringify(CHANNEL)}, text: 'Test' }).catch(() => {});
  `], { env: { PATH: process.env.PATH } });
  try {
    const deadline = Date.now() + 15_000;
    while (slack.sends.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
    assert.ok(slack.sends.length >= 2, `the default client retries (messages: ${slack.sends.length})`);
  } finally {
    child.kill('SIGKILL');
    await slack.close();
  }
});
