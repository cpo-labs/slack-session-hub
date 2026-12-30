/**
 * `slack.js send <target> --text-stdin` takes the text from standard input. If the text contains
 * "--thread 123 --yes --as-user", it stays text and changes neither target nor thread nor confirmation. Slack client and
 * standard input are fake; every send is recorded, and a control shows that the recording sees a forced send.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { tempDir } = require('./helpers/temp');

// Set the profile before loading: audit log and config.json then live in the test folder.
const makeProfile = tempDir('hub-test-');
fs.writeFileSync(path.join(makeProfile, 'config.json'), JSON.stringify({
  capture: { im: false, mpim: false, mentions: true, ownThreads: true, watchlist: [] },
  triage: { dmUnansweredHours: 4, mentionUnansweredHours: 8 },
}));
process.env.SLACK_HUB_HOME = makeProfile;
const { cmdSend } = require('../slack');

const TARGET = 'C0DEST001';

function fake() {
  const calls = [];
  return {
    calls,
    client: {
      chat: { postMessage: async (p) => { calls.push(p); return { ok: true, ts: '1765000000.000100' }; } },
      conversations: { info: async (p) => ({ ok: true, channel: { id: p.channel, name: 'general' } }), open: async () => { throw new Error('no call expected'); } },
    },
  };
}

const input = (text) => Readable.from([Buffer.from(text)]);

/** Runs cmdSend; process.exit (error) becomes an exception, output is dropped. */
async function runSend(args, text) {
  const a = fake();
  const exit = process.exit;
  const out = process.stdout.write;
  const err = process.stderr.write;
  let errors = null;
  process.exit = (code) => { throw Object.assign(new Error(`exit ${code}`), { exitCode: code }); };
  process.stdout.write = () => true;
  process.stderr.write = () => true;
  try {
    await cmdSend(a.client, null, [...args], [...args], input(text));
  } catch (e) {
    errors = e;
  } finally {
    process.exit = exit;
    process.stdout.write = out;
    process.stderr.write = err;
  }
  return { ...a, errors };
}

test('text from standard input is sent exactly as is, flags inside it are text', async () => {
  const text = '--thread 123 --yes --as-user';
  const r = await runSend([TARGET, '--text-stdin', '--yes'], text);
  assert.equal(r.errors, null);
  assert.equal(r.calls.length, 1);
  assert.deepEqual(r.calls[0], { channel: TARGET, text });
  assert.equal('thread_ts' in r.calls[0], false, 'no thread taken from the text');
});

test('a real --thread before the text applies, a --thread inside the text does not', async () => {
  const r = await runSend([TARGET, '--text-stdin', '--yes', '--thread', '1765000999.000100'], 'please note --thread 123');
  assert.equal(r.errors, null);
  assert.deepEqual(r.calls[0], { channel: TARGET, text: 'please note --thread 123', thread_ts: '1765000999.000100' });
});

test('a --yes inside the text does not replace the confirmation (nothing is sent)', async () => {
  const r = await runSend([TARGET, '--text-stdin'], 'send it --yes');
  assert.ok(r.errors, 'without its own --yes and without a terminal, send stops');
  assert.equal(r.calls.length, 0);
});

test('multi-line text is kept, only the last line break is removed', async () => {
  const r = await runSend([TARGET, '--text-stdin', '--yes'], 'line one\nline two\n');
  assert.equal(r.calls[0].text, 'line one\nline two');
});

test('further arguments next to --text-stdin are an error, nothing is sent', async () => {
  const r = await runSend([TARGET, '--text-stdin', '--yes', 'some', 'more', 'text'], 'text');
  assert.ok(r.errors);
  assert.equal(r.calls.length, 0);
});

test('empty standard input is an error, nothing is sent', async () => {
  const r = await runSend([TARGET, '--text-stdin', '--yes'], '  \n');
  assert.ok(r.errors);
  assert.equal(r.calls.length, 0);
});

test('without --text-stdin the text comes from the arguments', async () => {
  const r = await runSend([TARGET, 'hello world', '--yes'], 'is not read');
  assert.equal(r.errors, null);
  assert.deepEqual(r.calls[0], { channel: TARGET, text: 'hello world' });
  const t = await runSend([TARGET, 'hello', '--thread', '1765000005.000100', '--yes'], 'ignoriert');
  assert.deepEqual(t.calls[0], { channel: TARGET, text: 'hello', thread_ts: '1765000005.000100' });
  const empty = await runSend([TARGET, '--yes'], 'ignoriert');
  assert.ok(empty.errors, 'missing text stays an error');
});

test('control: the recording sees a forced send', async () => {
  const r = await runSend([TARGET, 'a text', '--yes'], '');
  assert.equal(r.calls.length, 1, 'without this control, "nothing sent" could just mean a blind fake');
});

// --- Thread values --------------------------------------------

test('an invalid --thread value stops the command, nothing is sent', async () => {
  const cases = [
    [TARGET, '--text-stdin', '--yes', '--thread', ''],
    [TARGET, '--text-stdin', '--yes', '--thread'],
    [TARGET, '--text-stdin', '--thread', '--yes'],
    [TARGET, '--text-stdin', '--yes', '--thread', '--as-user'],
    [TARGET, '--text-stdin', '--yes', '--thread', 'undefined'],
    [TARGET, '--text-stdin', '--yes', '--thread', '123'],
    [TARGET, '--text-stdin', '--yes', '--thread', '1.2'],
    [TARGET, '--text-stdin', '--yes', '--thread', '12345678901.123456'],
    [TARGET, '--text-stdin', '--yes', '--thread', '1765000000.0001'],
  ];
  for (const args of cases) {
    const r = await runSend(args, 'text');
    assert.ok(r.errors, `must stop: ${args.join(' ')}`);
    assert.equal(r.calls.length, 0, `send nothing: ${args.join(' ')}`);
  }
  const good = await runSend([TARGET, '--text-stdin', '--yes', '--thread', '1765000000.000100'], 'text');
  assert.equal(good.calls[0].thread_ts, '1765000000.000100');
});
