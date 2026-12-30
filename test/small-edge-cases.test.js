/**
 * Edge cases of small channels: an old "small" result no longer applies when the members cannot be read; nothing counts
 * as small before the activation, neither live nor in a backfill; an early exit neither writes a partial number of people
 * nor marks the guest check as fresh.
 */

const test = require('node:test');
const { afterEach } = test;
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const store = require('../lib/db');
const { tempDir } = require('./helpers/temp');
const { createLive } = require('../lib/live');
const { createThrottle } = require('../lib/throttle');
const { handleMessage } = require('../daemon');
const { fakeClock, createFakeSlack, assertNoViolations } = require('./helpers/fake-slack');

const ME = 'UME';
const T0 = 1_765_000_000;
const MIN = 60_000;

const person = (id) => ({ id, name: id.toLowerCase(), real_name: `Name ${id}`, team_id: 'T0EXAMPLE' });
const many = (n, prefix = 'UMANY') => Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(2, '0')}`);
const USERS = [person(ME), person('UADA'), person('UBRUNO'), ...many(60).map(person), ...many(3, 'UNEW').map(person)];

afterEach(() => assertNoViolations());

function setup(conversations) {
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  const clock = fakeClock(T0);
  const slack = createFakeSlack({ clock, conversations, users: USERS });
  const throttle = createThrottle({ now: clock.now, sleep: clock.sleep });
  const capture = { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: [], small: 6 };
  const log = [];
  const deps = { client: slack.client, db, throttle, me: ME, now: clock.now, config: { capture }, log: (z) => log.push(z) };
  const ctx = { me: ME, capture, isOwnThread: (c, t) => store.isOwnThread(db, c, t) };
  const live = createLive({ db, ctx, deps, handle: handleMessage, log: () => {} });
  return { db, slack, clock, live, log };
}

const channel = (id, members) => ({ id, type: 'channel', name: `geheim-${id.toLowerCase()}`, members });
let num = 0;
const message = (channel, user) => {
  num += 1;
  return { type: 'message', channel, channel_type: 'channel', user, text: 'Could you send me the draft?', ts: `${T0 + 10}.${String(num).padStart(6, '0')}` };
};
async function receive(w, m) {
  const { later } = w.live.onMessage(m);
  await later;
  await new Promise((r) => setTimeout(r, 25));
}
const row = (db, m) => db.prepare('SELECT * FROM messages WHERE channel = ? AND ts = ?').get(m.channel, m.ts);
const rows = (db, c) => db.prepare('SELECT * FROM channels WHERE id = ?').get(c);

test('result older than an hour, then members unreadable: not stored, small NULL', async () => {
  const w = setup([channel('C0SMALLL1', [ME, 'UADA', 'UBRUNO'])]);
  await receive(w, message('C0SMALLL1', 'UADA'));
  assert.equal(rows(w.db, 'C0SMALLL1').small, 1);
  await w.clock.sleep(61 * MIN);
  w.slack.failOn('conversations.members');
  const m = message('C0SMALLL1', 'UADA');
  await receive(w, m);
  assert.equal(row(w.db, m), undefined, 'an unknown size is not guessed');
  assert.equal(rows(w.db, 'C0SMALLL1').small, null);
});

test('a join with unreadable members: the old result no longer applies and the next message is not stored', async () => {
  const w = setup([channel('C0SMALLL2', [ME, 'UADA', 'UBRUNO'])]);
  await receive(w, message('C0SMALLL2', 'UADA'));
  assert.equal(rows(w.db, 'C0SMALLL2').small, 1);
  w.slack.failOn('conversations.members');
  await w.live.onMember({ type: 'member_joined_channel', channel: 'C0SMALLL2', user: 'UNEW00' });
  const m = message('C0SMALLL2', 'UBRUNO');
  await receive(w, m);
  assert.equal(row(w.db, m), undefined);
  assert.equal(rows(w.db, 'C0SMALLL2').small, null);
});

test('an early exit with you at the end of the list writes no partial number of people and does not set flags_at', async () => {
  const w = setup([channel('C0LARGEL3', [...many(50), ME])]);
  const m = message('C0LARGEL3', 'UMANY00');
  await receive(w, m);
  assert.equal(row(w.db, m), undefined);
  const c = rows(w.db, 'C0LARGEL3');
  assert.equal(c.small, 0);
  assert.ok(c.people === null || c.people >= 7, `people=${c.people}`);
  assert.equal(store.getMeta(w.db, 'flags_at:C0LARGEL3'), null, 'guests not checked: the 6-hour refresh stays due');
});

test('live path and backfill pass the activation time on to classify', () => {
  const daemon = fs.readFileSync(path.join(__dirname, '../daemon.js'), 'utf8');
  assert.match(daemon, /const smallSince = noteEnabled\(/);
  const main = daemon.slice(daemon.indexOf('async function main('), daemon.indexOf('function handleMessage('));
  assert.match(main, /smallSince: smallSince \|\| 0/);
  const backfill = fs.readFileSync(path.join(__dirname, '../backfill.js'), 'utf8');
  assert.match(backfill.slice(backfill.indexOf('async function main(')), /smallSince: smallSince\(db\) \|\| 0/);
  // What classify does with it: an old message in a small channel is not stored.
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  store.setChannelFlags(db, 'C0SMALLL4', { extShared: 0, guests: 0, oneOnOne: 0, people: 3, small: 1 });
  const capture = { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: [], small: 6 };
  const ctx = { me: ME, capture, isOwnThread: () => false, smallSince: T0 };
  handleMessage(db, ctx, { type: 'message', channel: 'C0SMALLL4', channel_type: 'channel', user: 'UADA', text: 'old', ts: `${T0 - 86_400}.000100` });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);
});
