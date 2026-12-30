/**
 * `slack.js read-state <channel>`, `slack.js mark <channel> <ts> --yes`, and the scope line in `slack.js status`.
 * read-state prints exactly one line `<last_read> <partner>`. mark calls conversations.mark exactly once with exactly this
 * channel and timestamp and prints `ok`; without --yes there is no call. A Slack error ends with exit 2 and
 * `error <name>` on stderr. Malformed timestamps and IDs are rejected without a call. status names missing scopes, never
 * the token. Only the Slack client is fake; every "no call" check has a control that sees a forced call.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('./helpers/temp');

// Set the profile before loading: audit log and config.json then live in the test folder.
const makeProfile = tempDir('hub-test-');
fs.writeFileSync(path.join(makeProfile, 'config.json'), JSON.stringify({
  capture: { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: [] },
  triage: { dmUnansweredHours: 4, mentionUnansweredHours: 8 },
}));
process.env.SLACK_HUB_HOME = makeProfile;
const store = require('../lib/db');
const { cmdReadState, cmdMark, cmdStatus } = require('../slack');

const CHANNEL = 'D00000000';
const TS = '1765000000.000100';
const TOKEN = 'xoxp-secret-test-only';
const ALL_SCOPES = ['channels:read', 'groups:read', 'im:read', 'mpim:read', 'channels:write', 'groups:write', 'im:write', 'mpim:write'];

function fake({ info, mark, scopes } = {}) {
  const calls = [];
  return {
    calls,
    client: {
      conversations: {
        info: async (p) => {
          calls.push({ method: 'conversations.info', p });
          if (info instanceof Error) throw info;
          return info || { ok: true, channel: { id: p.channel, is_im: true, user: 'UADA', last_read: TS } };
        },
        mark: async (p) => {
          calls.push({ method: 'conversations.mark', p });
          if (mark instanceof Error) throw mark;
          return mark || { ok: true };
        },
      },
      auth: {
        test: async () => {
          calls.push({ method: 'auth.test' });
          return { ok: true, user_id: 'UME', response_metadata: scopes === undefined ? {} : { scopes } };
        },
      },
    },
  };
}

const slackError = (name) => Object.assign(new Error(`An API error occurred: ${name}`), { data: { ok: false, error: name } });

/** Runs a function; process.exit becomes an exception, output is captured. */
async function captured(fn) {
  const exit = process.exit;
  const out = process.stdout.write;
  const err = process.stderr.write;
  let output = '';
  let errors = '';
  let code = 0;
  process.exit = (c) => { throw Object.assign(new Error(`exit ${c}`), { exitCode: c }); };
  process.stdout.write = (d) => { output += d; return true; };
  process.stderr.write = (d) => { errors += d; return true; };
  try {
    await fn();
  } catch (e) {
    code = e.exitCode === undefined ? 99 : e.exitCode;
    if (e.exitCode === undefined) errors += e.message;
  } finally {
    process.exit = exit;
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return { output, errors, code };
}

test('read-state prints exactly one line "<last_read> <partner>", with the other person for a DM', async () => {
  const a = fake();
  const r = await captured(() => cmdReadState(a.client, [CHANNEL]));
  assert.equal(r.code, 0);
  assert.equal(r.output, `${TS} UADA\n`);
  assert.deepEqual(a.calls.map((x) => x.method), ['conversations.info']);
  assert.equal(a.calls[0].p.channel, CHANNEL);
});

test('read-state of a channel prints "-" as the partner', async () => {
  const a = fake({ info: { ok: true, channel: { id: 'C00000003', is_channel: true, last_read: TS } } });
  const r = await captured(() => cmdReadState(a.client, ['C00000003']));
  assert.equal(r.output, `${TS} -\n`);
});

test('mark calls conversations.mark exactly once with this channel and timestamp and prints ok', async () => {
  const a = fake();
  const r = await captured(() => cmdMark(a.client, [CHANNEL, TS, '--yes']));
  assert.equal(r.code, 0);
  assert.equal(r.output, 'ok\n');
  assert.deepEqual(a.calls, [{ method: 'conversations.mark', p: { channel: CHANNEL, ts: TS } }]);
});

test('without --yes there is no call (control: a forced call shows up in the recording)', async () => {
  const a = fake();
  const r = await captured(() => cmdMark(a.client, [CHANNEL, TS]));
  assert.notEqual(r.code, 0);
  assert.equal(a.calls.length, 0, 'nothing is set without --yes');
  assert.equal(r.output.includes('ok'), false);
  await a.client.conversations.mark({ channel: CHANNEL, ts: TS }); // control
  assert.equal(a.calls.length, 1, 'the recording sees a forced call');
});

test('a Slack error (missing_scope) ends with exit 2 and "error <name>" on stderr, for read-state and mark', async () => {
  const a = fake({ info: slackError('missing_scope'), mark: slackError('missing_scope') });
  const l = await captured(() => cmdReadState(a.client, [CHANNEL]));
  assert.equal(l.code, 2);
  assert.equal(l.errors.trim(), 'error missing_scope');
  assert.equal(l.output, '');
  const m = await captured(() => cmdMark(a.client, [CHANNEL, TS, '--yes']));
  assert.equal(m.code, 2);
  assert.equal(m.errors.trim(), 'error missing_scope');
  assert.equal(m.output.includes('ok'), false);
});

test('a malformed timestamp or channel ID is rejected without a call', async () => {
  const badTs = ['1765000000', '1765000000.1', '17650000000.000100', '1765000000.000100x', 'abc', '', ' 1765000000.000100', '1765000000,000100'];
  const badChannels = ['d0000000', 'X0000000', 'D000', 'D0000000 ', '#allgemein', 'C0000000;', ''];
  const a = fake();
  for (const t of badTs) {
    const r = await captured(() => cmdMark(a.client, [CHANNEL, t, '--yes']));
    assert.notEqual(r.code, 0, `ts "${t}" was accepted`);
  }
  for (const k of badChannels) {
    assert.notEqual((await captured(() => cmdMark(a.client, [k, TS, '--yes']))).code, 0, `channel "${k}" was accepted`);
    assert.notEqual((await captured(() => cmdReadState(a.client, [k]))).code, 0, `channel "${k}" was accepted by read-state`);
  }
  assert.equal(a.calls.length, 0, 'not a single call');
  // control: a valid form passes
  assert.equal((await captured(() => cmdMark(a.client, ['G0000000A', TS, '--yes']))).code, 0);
  assert.equal(a.calls.length, 1);
});

test('status names missing read-state scopes and never the token', async () => {
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  const a = fake({ scopes: ['channels:read', 'groups:read', 'im:read', 'mpim:read', 'channels:write'] });
  process.env.SLACK_USER_TOKEN = TOKEN;
  const r = await captured(() => cmdStatus(a.client, db));
  assert.equal(r.code, 0);
  assert.match(r.output, /Read-state scopes missing: groups:write, im:write, mpim:write/);
  assert.equal(r.output.includes(TOKEN), false, 'the token appears nowhere in the output');
  assert.equal(r.errors.includes(TOKEN), false);
});

test('status reports when all scopes are present, and "unknown" when Slack does not name them', async () => {
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  const full = await captured(() => cmdStatus(fake({ scopes: ALL_SCOPES }).client, db));
  assert.match(full.output, /Read-state scopes: complete/);
  assert.equal(/missing/.test(full.output), false);
  const pending = await captured(() => cmdStatus(fake().client, db));
  assert.match(pending.output, /Read-state scopes: unknown/);
});
