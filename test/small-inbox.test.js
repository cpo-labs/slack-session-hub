/**
 * `slack.js inbox` lists an unanswered `small` message after the same threshold as a group DM (dmUnansweredHours, here
 * 4 hours): one that is 5 hours old is listed, one that is 1 hour old is not. `slack.js status` shows `small=<n>` in the
 * capture line and the number of messages per kind.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { tempDir } = require('./helpers/temp');

const makeProfile = tempDir('hub-test-');
fs.writeFileSync(path.join(makeProfile, 'config.json'), JSON.stringify({
  capture: { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: [], small: 6 },
  triage: { dmUnansweredHours: 4, mentionUnansweredHours: 8 },
}));
process.env.SLACK_HUB_HOME = makeProfile;
const store = require('../lib/db');
const { cmdInbox, cmdStatus } = require('../slack');
const { fakeClock, createFakeSlack, assertNoViolations } = require('./helpers/fake-slack');

test.afterEach(() => assertNoViolations());

const users = [
  { id: 'UADA', name: 'ada', real_name: 'Ada Example', team_id: 'T0EXAMPLE' },
  { id: 'UBRUNO', name: 'bert', real_name: 'Bruno Sample', team_id: 'T0EXAMPLE' },
];
const slack = () => createFakeSlack({ clock: fakeClock(Date.now() / 1000), users });
const hoursAgo = (h) => `${Math.floor(Date.now() / 1000 - h * 3600)}.000100`;

async function captureOutput(fn) {
  const output = [];
  const original = process.stdout.write;
  process.stdout.write = (d) => { output.push(String(d)); return true; };
  try {
    await fn();
  } finally {
    process.stdout.write = original;
  }
  return output.join('');
}

test('inbox lists an unanswered small message after 5 hours, but not after 1 hour', async () => {
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  store.upsertChannel(db, { id: 'C0SMALL01', name: 'projekt-small', type: 'channel' });
  store.upsertMessage(db, { channel: 'C0SMALL01', ts: hoursAgo(5), user: 'UADA', text: 'Old question from the small channel', kind: 'small' });
  store.upsertMessage(db, { channel: 'C0SMALL01', ts: hoursAgo(1), user: 'UBRUNO', text: 'Fresh question from the small channel', kind: 'small' });
  const output = await captureOutput(() => cmdInbox(slack().client, db, []));
  assert.match(output, /Old question from the small channel/);
  assert.match(output, /\(small\)/);
  assert.doesNotMatch(output, /Fresh question/);
});

test('status shows small=<n> in the capture line and the number of small messages', async () => {
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  store.upsertChannel(db, { id: 'C0SMALL01', name: 'projekt-small', type: 'channel' });
  for (let i = 0; i < 3; i += 1) {
    store.upsertMessage(db, { channel: 'C0SMALL01', ts: `${1765000000 + i}.000100`, user: 'UADA', text: `Message ${i}`, kind: 'small' });
  }
  const output = await captureOutput(() => cmdStatus(slack().client, db));
  const capture = output.split('\n').find((z) => z.startsWith('Capture:')) || '';
  assert.match(capture, /small=6/);
  assert.match(output, /Messages:.*small=3/);
});
