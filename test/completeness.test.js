/**
 * Completeness of the store. A one-on-one channel (exactly one other person besides you, bots do not count) is stored
 * without mentions. Your own messages are stored in every conversation whose incoming messages are stored. Channels carry
 * ext_shared and guests, senders carry guest (unknown stays empty). All texts and IDs are made up.
 */

const test = require('node:test');
const { afterEach } = test;
const assert = require('node:assert/strict');
const path = require('node:path');

const store = require('../lib/db');
const { tempDir } = require('./helpers/temp');
const enrich = require('../lib/enrich');
const { createLive } = require('../lib/live');
const { createThrottle } = require('../lib/throttle');
const { handleMessage } = require('../daemon');
const { fakeClock, createFakeSlack, assertNoViolations } = require('./helpers/fake-slack');

const ME = 'UME';
const T0 = 1_765_000_000;
const capture = { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: ['C0WATCH1'] };

const USERS = [
  { id: 'UME', name: 'me', real_name: 'Me Myself', team_id: 'T0EXAMPLE' },
  { id: 'UADA', name: 'ada', real_name: 'Ada Example', team_id: 'T0EXAMPLE' },
  { id: 'UBRUNO', name: 'bert', real_name: 'Bruno Sample', team_id: 'T0EXAMPLE' },
  { id: 'UBOT1', name: 'assist', real_name: 'Assistent', team_id: 'T0EXAMPLE', is_bot: true },
  { id: 'UGUEST', name: 'guest', real_name: 'Guest External', team_id: 'T0EXAMPLE', is_restricted: true },
  { id: 'UEXT1', name: 'external', real_name: 'External One', team_id: 'T0OTHER' },
];

function setup(conversations) {
  const dir = tempDir('hub-test-');
  const db = store.openDb(path.join(dir, 'inbox.db'));
  const clock = fakeClock(T0);
  const slack = createFakeSlack({ clock, conversations, users: USERS });
  const throttle = createThrottle({ now: clock.now, sleep: clock.sleep });
  const deps = { client: slack.client, db, throttle, me: ME, now: clock.now, log: () => {} };
  const ctx = { me: ME, capture, isOwnThread: (c, t) => store.isOwnThread(db, c, t) };
  return { db, slack, deps, ctx, clock };
}

const channel = (id, members, extra = {}) => ({ id, type: 'channel', name: id.toLowerCase(), members, ...extra });
const message = (channel, ts, user, text, extra = {}) => ({
  type: 'message', channel, channel_type: 'channel', user, text, ts, ...extra,
});
const row = (db, ts) => db.prepare('SELECT * FROM messages WHERE ts = ?').get(ts);

// --- One-on-one channels --------------------------------------

afterEach(() => assertNoViolations()); // every call above the rate limit fails the test

test('two people in a channel: a message without a mention is stored (as mention, in a thread as thread)', async () => {
  const { db, slack, deps, ctx } = setup([channel('C0PAIR01', [ME, 'UADA'])]);
  assert.equal(await enrich.checkOneOnOne(deps, 'C0PAIR01'), 1);
  handleMessage(db, ctx, message('C0PAIR01', `${T0}.000100`, 'UADA', 'no mention at all'));
  handleMessage(db, ctx, message('C0PAIR01', `${T0}.000200`, 'UADA', 'reply in the thread', { thread_ts: `${T0}.000100` }));
  assert.equal(row(db, `${T0}.000100`).kind, 'mention');
  assert.equal(row(db, `${T0}.000200`).kind, 'thread');
  handleMessage(db, ctx, message('C0PAIR01', `${T0}.000300`, ME, 'my reply'));
  assert.equal(row(db, `${T0}.000300`).kind, 'self', 'your own reply is stored there, too');
  assert.deepEqual(slack.violations, []);
});

test('two people plus a bot count as one-on-one', async () => {
  const { db, deps, ctx } = setup([channel('C0PAIR02', [ME, 'UADA', 'UBOT1'])]);
  assert.equal(await enrich.checkOneOnOne(deps, 'C0PAIR02'), 1);
  handleMessage(db, ctx, message('C0PAIR02', `${T0}.000100`, 'UADA', 'without mention'));
  assert.equal(row(db, `${T0}.000100`).kind, 'mention');
});

test('three people are not one-on-one, nothing is stored without a mention', async () => {
  const { db, deps, ctx } = setup([channel('C0THREE01', [ME, 'UADA', 'UBRUNO'])]);
  assert.equal(await enrich.checkOneOnOne(deps, 'C0THREE01'), 0);
  handleMessage(db, ctx, message('C0THREE01', `${T0}.000100`, 'UADA', 'without mention'));
  assert.equal(row(db, `${T0}.000100`), undefined);
  handleMessage(db, ctx, message('C0THREE01', `${T0}.000200`, 'UADA', `with a mention <@${ME}>`));
  assert.equal(row(db, `${T0}.000200`).kind, 'mention', 'the mention still counts');
});

test('a guest is a person, and a channel you are not a member of is not one-on-one', async () => {
  const { deps } = setup([channel('C0GUEST01', [ME, 'UGUEST', 'UADA']), channel('C0OTHER1', ['UADA', 'UBRUNO'])]);
  assert.equal(await enrich.checkOneOnOne(deps, 'C0GUEST01'), 0);
  assert.equal(await enrich.checkOneOnOne(deps, 'C0OTHER1'), 0);
});

test('if a member cannot be resolved, one_on_one stays unknown and nothing is stored', async () => {
  const { db, deps, ctx } = setup([channel('C0UNKNOWN1', [ME, 'UADA', 'UNOBODY'])]);
  assert.equal(await enrich.checkOneOnOne(deps, 'C0UNKNOWN1'), null);
  const c = store.getChannel(db, 'C0UNKNOWN1'); // nothing is noted without a certain result
  assert.ok(!c || c.one_on_one === null);
  handleMessage(db, ctx, message('C0UNKNOWN1', `${T0}.000100`, 'UADA', 'without mention'));
  assert.equal(row(db, `${T0}.000100`), undefined);
});

test('when somebody joins, the channel is checked again and no longer one-on-one', async () => {
  const { db, slack, deps, ctx } = setup([channel('C0PAIR03', [ME, 'UADA'])]);
  assert.equal(await enrich.checkOneOnOne(deps, 'C0PAIR03'), 1);
  slack.conversations.get('C0PAIR03').members.push('UBRUNO');
  await enrich.enrichChannel(deps, 'C0PAIR03', { type: 'channel' });
  assert.equal(store.getChannel(db, 'C0PAIR03').one_on_one, 0);
  handleMessage(db, ctx, message('C0PAIR03', `${T0}.000100`, 'UADA', 'three of us now'));
  assert.equal(row(db, `${T0}.000100`), undefined);
});

test('DMs are not checked for "one-on-one"', async () => {
  const { slack, deps } = setup([{ id: 'D0DM0001', type: 'im', name: 'dm', members: [ME, 'UADA'] }]);
  await enrich.resolveOneOnOne(deps, 'D0DM0001', 'im');
  assert.equal(slack.countCalls('conversations.members'), 0);
});

// --- Your own messages ----------------------------------------

test('your own messages are stored in every conversation whose incoming messages are stored', () => {
  const { db, ctx } = setup([]);
  handleMessage(db, ctx, { type: 'message', channel: 'D0DM0001', channel_type: 'im', user: ME, text: 'me in the dm', ts: `${T0}.000100` });
  handleMessage(db, ctx, { type: 'message', channel: 'G0MPIM01', channel_type: 'mpim', user: ME, text: 'me in the group', ts: `${T0}.000200` });
  handleMessage(db, ctx, message('C0WATCH1', `${T0}.000300`, ME, 'me in the watchlist'));
  // channel with a stored mention: your own reply in the thread, too
  handleMessage(db, ctx, message('C0CHAN01', `${T0}.000400`, 'UADA', `question for <@${ME}>`));
  handleMessage(db, ctx, message('C0CHAN01', `${T0}.000500`, ME, 'my reply', { thread_ts: `${T0}.000400` }));
  for (const ts of [`${T0}.000100`, `${T0}.000200`, `${T0}.000300`, `${T0}.000500`]) {
    assert.equal(row(db, ts).kind, 'self', ts);
  }
  assert.equal(db.prepare("SELECT status FROM messages WHERE ts = ?").get(`${T0}.000400`).status, 'done', 'the mention counts as answered');
  // channel without stored incoming messages: thread tracking only, not stored
  handleMessage(db, ctx, message('C0OTHER01', `${T0}.000600`, ME, 'me somewhere'));
  assert.equal(row(db, `${T0}.000600`), undefined);
  assert.ok(store.isOwnThread(db, 'C0OTHER01', `${T0}.000600`));
});

// --- External and guests --------------------------------------

test('ext_shared and guests per channel (also a guest who never writes)', async () => {
  const { db, slack, deps } = setup([
    channel('C0EXT0001', [ME, 'UADA', 'UEXT1'], { extShared: true }),
    channel('C0GUEST002', [ME, 'UADA', 'UGUEST']),
    channel('C0INTERNAL1', [ME, 'UADA', 'UBRUNO']),
  ]);
  await enrich.enrichChannel(deps, 'C0EXT0001', { type: 'channel' });
  await enrich.enrichChannel(deps, 'C0GUEST002', { type: 'channel' });
  await enrich.enrichChannel(deps, 'C0INTERNAL1', { type: 'channel' });
  const flags = (id) => { const c = store.getChannel(db, id); return [c.ext_shared, c.guests]; };
  assert.deepEqual(flags('C0EXT0001'), [1, 0]);
  assert.deepEqual(flags('C0GUEST002'), [0, 1]);
  assert.deepEqual(flags('C0INTERNAL1'), [0, 0]);
  assert.deepEqual(slack.violations, []);
});

test('guest and team per sender; a sender that cannot be resolved stays empty', async () => {
  const { db, deps } = setup([]);
  await enrich.enrichUser(deps, 'UADA');
  await enrich.enrichUser(deps, 'UGUEST');
  await enrich.enrichUser(deps, 'UEXT1');
  await enrich.enrichUser(deps, 'UNOBODY');
  assert.deepEqual([store.getUser(db, 'UADA').guest, store.getUser(db, 'UADA').team], [0, 'T0EXAMPLE']);
  assert.equal(store.getUser(db, 'UGUEST').guest, 1);
  assert.equal(store.getUser(db, 'UEXT1').team, 'T0OTHER');
  assert.equal(store.getUser(db, 'UNOBODY'), null, 'unknown stays empty, nothing is made up');
});

test('API errors leave the attributes empty (NULL) and do not throw', async () => {
  const { db, slack, deps } = setup([channel('C0BROKEN1', [ME, 'UADA'])]);
  slack.failOn('conversations.info');
  slack.failOn('conversations.members');
  await enrich.enrichChannel(deps, 'C0BROKEN1', { type: 'channel' });
  const c = store.getChannel(db, 'C0BROKEN1');
  assert.deepEqual([c.ext_shared, c.guests, c.one_on_one], [null, null, null]);
});

test('raw is always the message itself, bot and app fields stay readable', () => {
  const { db, ctx } = setup([]);
  handleMessage(db, ctx, message('C0WATCH1', `${T0}.000100`, undefined, 'meldung', {
    subtype: 'bot_message', bot_id: 'B0BOT01', app_id: 'A0APP01', bot_profile: { name: 'x' }, team: 'T0EXAMPLE',
  }));
  const raw = JSON.parse(row(db, `${T0}.000100`).raw);
  assert.deepEqual([raw.bot_id, raw.app_id, raw.bot_profile.name, raw.subtype, raw.team], ['B0BOT01', 'A0APP01', 'x', 'bot_message', 'T0EXAMPLE']);
});

// --- Reopening the store --------------------------------------

test('reopening the store keeps everything, and a new message gets the next sequence number', () => {
  const file = path.join(tempDir('hub-test-'), 'inbox.db');
  const db = store.openDb(file);
  const ctx = { me: ME, capture, isOwnThread: () => false };
  const dm = (text, ts) => ({ type: 'message', channel: 'D0C', channel_type: 'im', user: 'UBRUNO', text, ts });
  handleMessage(db, ctx, dm('first', '1765000100.000100'));
  handleMessage(db, ctx, dm('second', '1765000200.000100'));
  assert.equal(store.getChannel(db, 'D0C').people, null, 'unknown stays empty');
  store.setChannelFlags(db, 'D0C', { people: 4 });
  db.close();

  const again = store.openDb(file);
  assert.equal(store.getChannel(again, 'D0C').people, 4);
  handleMessage(again, ctx, dm('new', '1765000400.000100'));
  assert.deepEqual(again.prepare('SELECT text, seq FROM messages ORDER BY seq').all().map((r) => [r.text, r.seq]),
    [['first', 1], ['second', 2], ['new', 3]]);
});

// --- Checks and answers ---------------------------------------

test('an error while reading members does not overwrite a known one_on_one', async () => {
  const { db, slack, deps } = setup([channel('C0PAIR09', [ME, 'UADA'])]);
  assert.equal(await enrich.checkOneOnOne(deps, 'C0PAIR09'), 1);
  slack.failOn('conversations.members');
  await enrich.checkOneOnOne(deps, 'C0PAIR09');
  assert.equal(store.getChannel(db, 'C0PAIR09').one_on_one, 1);
});

test('if a member who cannot be resolved joins, the channel is not one-on-one until the check succeeds', async () => {
  const { db, slack, deps, ctx, clock } = setup([channel('C0PAIR10', [ME, 'UADA'])]);
  assert.equal(await enrich.checkOneOnOne(deps, 'C0PAIR10'), 1);
  slack.conversations.get('C0PAIR10').members.push('UNOBODY');
  assert.equal(await enrich.checkOneOnOne(deps, 'C0PAIR10'), null);
  assert.equal(store.getChannel(db, 'C0PAIR10').one_on_one, null, 'no longer 1');
  handleMessage(db, ctx, message('C0PAIR10', `${T0}.000100`, 'UADA', 'without mention, maybe three of us'));
  assert.equal(row(db, `${T0}.000100`), undefined, 'not stored as a mention');
  // the check succeeds (the member is a bot): one-on-one again
  slack.users.set('UNOBODY', { id: 'UNOBODY', name: 'niemand', is_bot: true });
  await clock.sleep(20 * 60_000);
  assert.equal(await enrich.checkOneOnOne(deps, 'C0PAIR10'), 1);
});

test('a top-level message of yours in a channel does not close a mention', () => {
  const { db, ctx } = setup([]);
  handleMessage(db, ctx, message('C0CHAN01', `${T0}.000100`, 'UADA', `top <@${ME}>`));
  handleMessage(db, ctx, message('C0CHAN01', `${T0}.000200`, 'UBRUNO', `in another thread <@${ME}>`, { thread_ts: `${T0}.000050` }));
  handleMessage(db, ctx, message('C0CHAN01', `${T0}.000300`, ME, 'unrelated, top level in the channel'));
  const status = (ts) => row(db, ts).status;
  assert.equal(status(`${T0}.000100`), 'open');
  assert.equal(status(`${T0}.000200`), 'open');
  // only the reply in the thread of the message counts
  handleMessage(db, ctx, message('C0CHAN01', `${T0}.000400`, ME, 'reply in the thread', { thread_ts: `${T0}.000100` }));
  assert.equal(status(`${T0}.000100`), 'done');
  assert.equal(status(`${T0}.000200`), 'open', 'the other thread stays open');
  // DM: your message without a thread closes older incoming messages in the same conversation
  handleMessage(db, ctx, { type: 'message', channel: 'D0DM0009', channel_type: 'im', user: 'UADA', text: 'question', ts: `${T0}.000500` });
  handleMessage(db, ctx, { type: 'message', channel: 'D0DM0009', channel_type: 'im', user: ME, text: 'reply', ts: `${T0}.000600` });
  assert.equal(status(`${T0}.000500`), 'done');
});

test('one_on_one = 0 is checked again after a while, a fresh result is not', async () => {
  const { db, slack, deps, clock } = setup([channel('C0THREE09', [ME, 'UADA', 'UBRUNO'])]);
  assert.equal(await enrich.checkOneOnOne(deps, 'C0THREE09'), 0);
  const calls = () => slack.countCalls('conversations.members');
  await enrich.resolveOneOnOne(deps, 'C0THREE09', 'channel');
  assert.equal(calls(), 1, 'fresh: no new call');
  slack.conversations.get('C0THREE09').members.pop();
  await clock.sleep(2 * 3600_000);
  await enrich.resolveOneOnOne(deps, 'C0THREE09', 'channel');
  assert.equal(calls(), 2);
  assert.equal(store.getChannel(db, 'C0THREE09').one_on_one, 1);
});

test('live: the first message in an unknown one-on-one channel is not lost', async () => {
  const { db, deps, ctx } = setup([channel('C0LIVE001', [ME, 'UADA'])]);
  const live = createLive({ db, ctx, deps, handle: handleMessage, log: () => {} });
  const { res, later } = live.onMessage(message('C0LIVE001', `${T0}.000100`, 'UADA', 'without mention'));
  assert.equal(res.stored, false, 'the first time, the channel has not been checked yet');
  assert.ok(later);
  await later;
  assert.equal(row(db, `${T0}.000100`).kind, 'mention');
  // control: a channel of three stays unstored
  const { db: db2, deps: deps2, ctx: ctx2 } = setup([channel('C0LIVE002', [ME, 'UADA', 'UBRUNO'])]);
  const live2 = createLive({ db: db2, ctx: ctx2, deps: deps2, handle: handleMessage, log: () => {} });
  await live2.onMessage(message('C0LIVE002', `${T0}.000100`, 'UADA', 'without mention')).later;
  assert.equal(row(db2, `${T0}.000100`), undefined);
});

test('live: a stale one_on_one = 0 is checked again on the next unstored message', async () => {
  const { db, slack, deps, ctx, clock } = setup([channel('C0LIVE003', [ME, 'UADA', 'UBRUNO'])]);
  const live = createLive({ db, ctx, deps, handle: handleMessage, log: () => {} });
  assert.equal(await enrich.checkOneOnOne(deps, 'C0LIVE003'), 0);
  slack.conversations.get('C0LIVE003').members.pop();
  await clock.sleep(2 * 3600_000);
  await live.onMessage(message('C0LIVE003', `${T0}.000100`, 'UADA', 'just the two of us now')).later;
  assert.equal(row(db, `${T0}.000100`).kind, 'mention');
});

test('live: a member event reloads the attributes, the type comes from conversations.info, never from the event', async () => {
  const { db, slack, deps, ctx } = setup([channel('C0LIVE004', [ME, 'UADA'])]);
  const live = createLive({ db, ctx, deps, handle: handleMessage, log: () => {} });
  await enrich.checkOneOnOne(deps, 'C0LIVE004');
  assert.equal(store.getChannel(db, 'C0LIVE004').one_on_one, 1);
  slack.conversations.get('C0LIVE004').members.push('UBRUNO', 'UGUEST');
  await live.onMember({ type: 'member_joined_channel', channel: 'C0LIVE004', channel_type: 'C', user: 'UBRUNO' });
  const c = store.getChannel(db, 'C0LIVE004');
  assert.equal(c.one_on_one, 0);
  assert.equal(c.guests, 1);
  assert.equal(c.type, 'channel', 'not "C" from the event');
  handleMessage(db, ctx, message('C0LIVE004', `${T0}.000100`, 'UBRUNO', 'three of us, without mention'));
  assert.equal(row(db, `${T0}.000100`), undefined);
});

test('on the watchlist, your message without a thread closes older ones', () => {
  const { db, ctx } = setup([]);
  handleMessage(db, ctx, message('C0WATCH1', `${T0}.000100`, 'UADA', 'question on the watchlist'));
  assert.equal(row(db, `${T0}.000100`).status, 'open');
  handleMessage(db, ctx, message('C0WATCH1', `${T0}.000200`, ME, 'my reply, top level in the channel'));
  assert.equal(row(db, `${T0}.000100`).status, 'done');
});

test('an error in handle does not throw on the live path, and the one-on-one check still runs', async () => {
  const { db, deps, ctx } = setup([channel('C0LIVE010', [ME, 'UADA'])]);
  const logged = [];
  let schedule = 0;
  const handle = (d, c, ev) => {
    schedule += 1;
    if (schedule === 1) throw new Error('store is full');
    return handleMessage(d, c, ev);
  };
  const live = createLive({ db, ctx, deps, handle, log: (level, m) => logged.push(`${level} ${m}`) });
  const { res, later } = live.onMessage(message('C0LIVE010', `${T0}.000100`, 'UADA', 'without mention'));
  assert.equal(res.stored, false);
  assert.ok(logged.some((m) => /^ERROR handleMessage/.test(m)));
  await later; // the second round after the check stores it
  assert.equal(row(db, `${T0}.000100`).kind, 'mention');
});

test('an error during a member event does not throw and keeps the value', async () => {
  const { db, slack, deps, ctx } = setup([channel('C0LIVE011', [ME, 'UADA'])]);
  const live = createLive({ db, ctx, deps, handle: handleMessage, log: () => {} });
  await enrich.checkOneOnOne(deps, 'C0LIVE011');
  slack.failOn('conversations.members');
  slack.failOn('conversations.info');
  await live.onMember({ type: 'member_left_channel', channel: 'C0LIVE011', channel_type: 'C', user: 'UBRUNO' });
  assert.equal(store.getChannel(db, 'C0LIVE011').one_on_one, 1);
});
