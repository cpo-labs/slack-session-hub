/**
 * Catch-up in difficult situations: heavy traffic before the outage, changing user attributes, channels without stored
 * incoming messages, days the search cannot read. The simulated clock and the fake Slack recreate the rate limit; all
 * texts and IDs are made up.
 */

const test = require('node:test');
const { afterEach } = test;
const assert = require('node:assert/strict');
const path = require('node:path');

const store = require('../lib/db');
const { tempDir } = require('./helpers/temp');
const { createThrottle } = require('../lib/throttle');
const enrich = require('../lib/enrich');
const { catchUp } = require('../lib/catchup');
const { handleMessage } = require('../daemon');
const backlog = require('../lib/backlog');
const { fakeClock, fakeWorld, ts, traffic, changeUser, assertNoViolations } = require('./helpers/fake-slack');

const T0 = 1_765_000_000;
const ME = 'UME';
const DM = 'D0000000';
const CHANNEL = 'C0000003';
const CHANNEL2 = 'C0000011';
const WATCH = 'C0000007';

function newStore() {
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  store.setMeta(db, 'me', ME);
  const capture = { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: [WATCH] };
  const ctx = { me: ME, capture, isOwnThread: (c, t) => store.isOwnThread(db, c, t) };
  return { db, ctx, config: { capture } };
}

let counter = 0;
function message(channel, sec, user, text, extra = {}) {
  counter += 1;
  return { channel, ts: ts(sec, counter), user, text, ...extra };
}

/** Put a message into the store the way it would arrive live. */
function save(db, ctx, type, m) {
  handleMessage(db, ctx, { type: 'message', channel_type: type, ...m });
}

/** One run; `observe` names texts whose first handling (minutes since the start of the run) is recorded. */
async function run(world, db, ctx, config, clock, { observe = [], handle = handleMessage, errors = [] } = {}) {
  const t0 = clock.now();
  const arrival = {};
  const h = (d, c, ev) => {
    const r = handle(d, c, ev);
    if (ev.text && observe.includes(ev.text) && !(ev.text in arrival)) arrival[ev.text] = (clock.now() - t0) / 60000;
    return r;
  };
  const res = await catchUp({
    client: world.client, db, handle: h, ctx, config, now: clock.now, sleep: clock.sleep, throttle: world.throttle,
    log: () => {}, logError: (m) => errors.push(m),
  });
  return { res, arrival, minutes: (clock.now() - t0) / 60000 };
}

const historyCalls = (world) => world.countCalls('conversations.history') + world.countCalls('conversations.replies');
const text = (db, t) => (db.prepare('SELECT text FROM messages WHERE ts = ?').get(t) || {}).text;
const watermark = (db) => Number(store.getMeta(db, 'watermark'));

afterEach(() => assertNoViolations()); // every call above the rate limit fails the test

test('traffic before the outage: a truncated search makes progress from run to run', async () => {
  const clock = fakeClock(T0 + 30 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const rate = 400;
  traffic(world, { channel: CHANNEL, from: T0 - 70 * 3600, until: T0 + 30 * 3600, perHour: rate });
  const early = message('D0000004', T0 + 100, 'UADA', 'early dm in the outage'); // a different conversation than the late one
  const late = message(DM, T0 + 29 * 3600, 'UADA', 'late dm in the outage');
  world.messages.push(early, late);
  world.limitCalls(5000);
  for (let i = 0; i < 3; i += 1) {
    await run(world, db, ctx, config, clock);
    await clock.sleep(3600_000);
    traffic(world, { channel: CHANNEL, from: clock.sec() - 3600, until: clock.sec(), perHour: rate });
  }
  assert.equal(text(db, early.ts), 'early dm in the outage', 'the earliest DM of the outage is stored after three runs');
  assert.equal(text(db, late.ts), 'late dm in the outage', 'the late one, too');
  assert.ok(watermark(db) > T0, 'the watermark has advanced');
  assert.equal(world.violations.length, 0);
});

test('a message that was not stored is judged again once the channel is one-on-one, not blocked for 72 hours', async () => {
  const clock = fakeClock(T0 + 1800);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  const changing = 'C0CHANGING';
  world.conversations.set(changing, { id: changing, type: 'channel', name: 'w', members: [ME, 'UADA', 'UBRUNO'] });
  store.setMeta(db, 'watermark', T0);
  const deps = { client: world.client, db, throttle: createThrottle({ now: clock.now, sleep: clock.sleep }), me: ME, now: clock.now, log: () => {} };
  assert.equal(await enrich.checkOneOnOne(deps, changing), 0, 'three of us');
  world.conversations.get(changing).members.pop(); // Bruno leaves: one-on-one now
  const x = message(changing, clock.sec() + 600, 'UADA', 'just the two of us now');
  const y = message(changing, clock.sec() + 720, 'UADA', `and also <@${ME}>`);
  await clock.sleep(40 * 60_000);
  world.messages.push(x, y);
  await run(world, db, ctx, config, clock);
  for (let h = 0; h < 3; h += 1) {
    await clock.sleep(3600_000);
    await run(world, db, ctx, config, clock);
  }
  assert.equal(store.getChannel(db, changing).one_on_one, 1);
  assert.equal(text(db, y.ts), `and also <@${ME}>`);
  assert.equal(text(db, x.ts), 'just the two of us now', 'one-on-one counts without a mention: stored after three more runs at the latest');
});

test('a message fetched along but not stored is stored after an edit adds a mention', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  save(db, ctx, 'channel', message(CHANNEL, T0 - 3 * 86400, 'UADA', `old <@${ME}>`)); // the channel has incoming messages
  store.setMeta(db, 'watermark', T0);
  const own = message(CHANNEL, T0 + 600, ME, 'own post');
  const noise = message(CHANNEL, T0 + 700, 'UBRUNO', 'unrelated noise');
  world.messages.push(own, noise);
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, noise.ts), undefined, 'not stored while unrelated');
  // later: Bruno edits the message and mentions you
  noise.text = `after all <@${ME}>`;
  noise.edited = { user: 'UBRUNO', ts: ts(clock.sec() + 60, 5) };
  for (let h = 0; h < 4; h += 1) {
    await clock.sleep(3600_000);
    await run(world, db, ctx, config, clock);
  }
  assert.equal(text(db, noise.ts), `after all <@${ME}>`);
});

test('two busy channels with one message of yours each do not hold up a DM from the outage beyond 30 minutes', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  for (const k of [CHANNEL, CHANNEL2]) {
    save(db, ctx, 'channel', message(k, T0 - 3 * 86400, 'UADA', `old <@${ME}>`));
    world.messages.push(message(k, T0 + 600, ME, 'own post'));
    traffic(world, { channel: k, from: T0 + 1000, until: T0 + 1000 + 450, perHour: 3600 });
  }
  store.setMeta(db, 'watermark', T0);
  const dm = message(DM, T0 + 500, 'UADA', 'real dm');
  world.messages.push(dm);
  const { arrival } = await run(world, db, ctx, config, clock, { observe: ['real dm'] });
  assert.equal(text(db, dm.ts), 'real dm');
  assert.ok(arrival['real dm'] <= 30, `DM after ${arrival['real dm']} minutes`);
  assert.equal(world.violations.length, 0);
});

test('30 edits in 30 conversations do not hold up a DM from the outage beyond 30 minutes, and no edit is lost', async () => {
  const clock = fakeClock(T0 + 24 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0 + 21 * 3600);
  const dms = [...world.conversations.values()].filter((c) => c.type === 'im' || c.type === 'mpim').slice(1, 31);
  dms.forEach((c, i) => {
    const m = message(c.id, T0 + 3600 + i * 600, 'UADA', `one ${i}`);
    save(db, ctx, c.type, m);
    world.messages.push({ ...m, text: `two ${i}`, edited: { user: 'UADA', ts: ts(T0 + 22 * 3600, i + 1) } });
  });
  const dm = message(DM, T0 + 22 * 3600, 'UADA', 'real dm');
  world.messages.push(dm);
  const { arrival } = await run(world, db, ctx, config, clock, { observe: ['real dm'] });
  assert.equal(dms.length, 30);
  assert.equal(text(db, dm.ts), 'real dm');
  assert.ok(arrival['real dm'] <= 30, `DM after ${arrival['real dm']} minutes`);
  for (let h = 0; h < 3; h += 1) {
    await clock.sleep(3600_000);
    await run(world, db, ctx, config, clock);
  }
  const changed = db.prepare("SELECT COUNT(*) n FROM messages WHERE text LIKE 'two %'").get().n;
  assert.equal(changed, 30, 'all edits have arrived after later runs');
});

test('your reply in a thread of a channel without stored incoming messages is stored in the first run', async () => {
  const clock = fakeClock(T0 + 3 * 3600 + 300);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const mention = message(CHANNEL, T0 + 4100, 'UADA', `question for <@${ME}>`);
  const own = message(CHANNEL, T0 + 4300, ME, 'my reply', { thread_ts: mention.ts });
  world.messages.push(mention, own);
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, own.ts), 'my reply', 'your own reply is stored');
  assert.equal(db.prepare('SELECT status FROM messages WHERE ts = ?').get(mention.ts).status, 'done', 'the question counts as answered');
});

test('when a user becomes a guest, the channel shows it after 6 hours, with the user fetched again', async () => {
  const clock = fakeClock(T0);
  const world = fakeWorld(clock);
  const { db } = newStore();
  const deps = { client: world.client, db, throttle: createThrottle({ now: clock.now, sleep: clock.sleep }), me: ME, now: clock.now, log: () => {} };
  store.upsertChannel(db, { id: CHANNEL, type: 'channel' });
  store.upsertMessage(db, { channel: CHANNEL, ts: ts(T0 - 10), user: 'UADA', text: 'x', kind: 'mention', channelType: 'channel' });
  await enrich.enrichChannel(deps, CHANNEL, { type: 'channel' });
  assert.equal(store.getChannel(db, CHANNEL).guests, 0);
  changeUser(world, 'UBRUNO', { is_restricted: true });
  await clock.sleep(7 * 3600_000);
  const before = world.countCalls('users.info');
  assert.equal(await enrich.refreshChannels(deps), 1);
  assert.ok(world.countCalls('users.info') > before, 'the members were fetched again');
  assert.equal(store.getUser(db, 'UBRUNO').guest, 1);
  assert.equal(store.getChannel(db, CHANNEL).guests, 1);
});

test('when the only other person is deactivated, the channel is no longer one-on-one after 6 hours', async () => {
  const clock = fakeClock(T0);
  const world = fakeWorld(clock);
  const { db } = newStore();
  const deps = { client: world.client, db, throttle: createThrottle({ now: clock.now, sleep: clock.sleep }), me: ME, now: clock.now, log: () => {} };
  const pair = 'C0PAIRED';
  world.conversations.set(pair, { id: pair, type: 'channel', name: 'z', members: [ME, 'UCLEO'] });
  store.upsertChannel(db, { id: pair, type: 'channel' });
  store.upsertMessage(db, { channel: pair, ts: ts(T0 - 10), user: 'UCLEO', text: 'x', kind: 'mention', channelType: 'channel' });
  await enrich.enrichChannel(deps, pair, { type: 'channel' });
  assert.equal(store.getChannel(db, pair).one_on_one, 1);
  changeUser(world, 'UCLEO', { deleted: true });
  await clock.sleep(7 * 3600_000);
  await enrich.refreshChannels(deps);
  assert.equal(store.getUser(db, 'UCLEO').is_bot, 1, 'deactivated does not count as a person');
  assert.equal(store.getChannel(db, pair).one_on_one, 0);
});

test('if refreshing a user fails, the value stays and is retried only after 10 minutes', async () => {
  const clock = fakeClock(T0);
  const world = fakeWorld(clock);
  const { db } = newStore();
  const deps = { client: world.client, db, throttle: createThrottle({ now: clock.now, sleep: clock.sleep }), me: ME, now: clock.now, log: () => {} };
  await enrich.enrichUser(deps, 'UBRUNO');
  assert.equal(store.getUser(db, 'UBRUNO').guest, 0);
  changeUser(world, 'UBRUNO', { is_restricted: true });
  await clock.sleep(7 * 3600_000);
  const before = world.countCalls('users.info');
  world.failOn('users.info');
  assert.equal((await enrich.enrichUser(deps, 'UBRUNO')).guest, 0, 'the known value stays');
  await enrich.enrichUser(deps, 'UBRUNO');
  await enrich.enrichUser(deps, 'UBRUNO');
  assert.equal(world.countCalls('users.info') - before, 1, 'after the error, do not ask again on every message');
  world.heal('users.info');
  await clock.sleep(11 * 60_000);
  assert.equal((await enrich.enrichUser(deps, 'UBRUNO')).guest, 1, 'it works after 10 minutes');
});

test('a freshly fetched user is not fetched again on every message within 6 hours', async () => {
  const clock = fakeClock(T0);
  const world = fakeWorld(clock);
  const { db } = newStore();
  const deps = { client: world.client, db, throttle: createThrottle({ now: clock.now, sleep: clock.sleep }), me: ME, now: clock.now, log: () => {} };
  await enrich.enrichUser(deps, 'UBRUNO');
  await clock.sleep(5 * 3600_000);
  await enrich.enrichUser(deps, 'UBRUNO');
  assert.equal(world.countCalls('users.info'), 1, 'still fresh after 5 hours');
  await clock.sleep(2 * 3600_000);
  await enrich.enrichUser(deps, 'UBRUNO');
  await enrich.enrichUser(deps, 'UBRUNO');
  assert.equal(world.countCalls('users.info'), 2, 'fetched once after 7 hours, fresh again afterwards');
});

test('with many stale members, the refresh loads all users with one users.list', async () => {
  const clock = fakeClock(T0);
  const world = fakeWorld(clock);
  const { db } = newStore();
  const deps = { client: world.client, db, throttle: createThrottle({ now: clock.now, sleep: clock.sleep }), me: ME, now: clock.now, log: () => {} };
  const large = 'C0LARGE01';
  const ids = [];
  for (let i = 0; i < 45; i += 1) {
    const id = `UM${String(i).padStart(5, '0')}`;
    ids.push(id);
    world.users.set(id, { id, name: `m${i}`, real_name: `Member ${i}`, team_id: 'T0EXAMPLE', is_bot: false });
  }
  world.conversations.set(large, { id: large, type: 'channel', name: 'large', members: [ME, ...ids] });
  store.upsertChannel(db, { id: large, type: 'channel' });
  store.upsertMessage(db, { channel: large, ts: ts(T0 - 10), user: ids[0], text: 'x', kind: 'mention', channelType: 'channel' });
  await enrich.enrichChannel(deps, large, { type: 'channel' });
  assert.equal(store.getChannel(db, large).guests, 0);
  changeUser(world, ids[44], { is_restricted: true });
  await clock.sleep(7 * 3600_000);
  const list = world.countCalls('users.list');
  const info = world.countCalls('users.info');
  await enrich.refreshChannels(deps);
  assert.equal(world.countCalls('users.list') - list, 1, 'one users.list instead of 45 single calls');
  assert.equal(world.countCalls('users.info') - info, 0);
  assert.equal(store.getChannel(db, large).guests, 1);
});

test('if the check says "not one-on-one", the waiting backlog is gone and nothing is stuck', async () => {
  const clock = fakeClock(T0 + 600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.conversations.get(CHANNEL).members = [ME, 'UADA', 'UNEW']; // UNEW cannot be resolved
  world.messages.push(message(CHANNEL, T0 + 100, 'UADA', 'hello'));
  await run(world, db, ctx, config, clock);
  assert.ok(store.getMeta(db, `backlog:${CHANNEL}`), 'while unclear, the channel waits');
  world.conversations.get(CHANNEL).members = [ME, 'UADA', 'UBRUNO']; // three people: no
  for (let i = 0; i < 3; i += 1) {
    await clock.sleep(3600_000);
    await run(world, db, ctx, config, clock);
  }
  assert.equal(store.getChannel(db, CHANNEL).one_on_one, 0);
  assert.equal(store.getMeta(db, `backlog:${CHANNEL}`), null, 'with a "no" there is nothing to catch up');
  await clock.sleep(24 * 3600_000);
  const errors = [];
  const { res } = await run(world, db, ctx, config, clock, { errors });
  assert.equal(res.stuck, 0);
  assert.deepEqual(errors.filter((m) => /stuck/.test(m)), []);
});

test('a deletion between fetching and handling is not lost', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  for (let i = 0; i < 20; i += 1) world.messages.push(message(DM, T0 + 100 + i * 10, 'UADA', `n${i}`));
  const victim = world.messages[19]; // the newest one is on page 1
  const orig = world.client.conversations.history;
  let n = 0;
  world.client.conversations.history = async (p) => {
    const r = await orig(p);
    n += 1;
    if (n === 1) { // after fetching the first page, before handling it: deleted live
      victim.deleted = true;
      handleMessage(db, ctx, { type: 'message', subtype: 'message_deleted', channel: DM, channel_type: 'im', deleted_ts: victim.ts });
    }
    return r;
  };
  await run(world, db, ctx, config, clock);
  const row = db.prepare('SELECT deleted FROM messages WHERE ts = ?').get(victim.ts);
  assert.ok(!row || row.deleted === 1, 'not stored as a living message');
});

test('when a long unclear channel turns out to be one-on-one, the thread replies follow, too', async () => {
  const clock = fakeClock(T0 + 600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.conversations.get(CHANNEL).members = [ME, 'UADA', 'UNEW']; // UNEW cannot be resolved
  const top = message(CHANNEL, T0 + 100, 'UADA', 'question');
  const reply = message(CHANNEL, T0 + 200, 'UADA', 'addendum', { thread_ts: top.ts });
  world.messages.push(top, reply);
  for (let i = 0; i < 26; i += 1) {
    await run(world, db, ctx, config, clock);
    await clock.sleep(3600_000);
  }
  assert.equal(store.getChannel(db, CHANNEL).one_on_one, null, 'still unclear after 26 hours');
  world.users.set('UNEW', { id: 'UNEW', name: 'app', real_name: 'App', team_id: 'T0EXAMPLE', is_bot: true });
  await run(world, db, ctx, config, clock);
  assert.equal(store.getChannel(db, CHANNEL).one_on_one, 1, 'one-on-one now');
  assert.equal(text(db, top.ts), 'question');
  assert.equal(text(db, reply.ts), 'addendum', 'the thread reply is not missing');
});

test('a message of yours without a thread in a channel without incoming messages is also stored in the first run', async () => {
  const clock = fakeClock(T0 + 3 * 3600 + 300);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const mention = message(CHANNEL, T0 + 4100, 'UADA', `question for <@${ME}>`);
  const own = message(CHANNEL, T0 + 4300, ME, 'my reply without a thread');
  world.messages.push(mention, own);
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, own.ts), 'my reply without a thread');
});

test('a message that was fetched but not stored is not fetched again in the same version', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const joinMessage = message(DM, T0 + 600, 'UADA', 'has joined the conversation', { subtype: 'channel_join' });
  world.messages.push(joinMessage);
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, joinMessage.ts), undefined, 'a join is not stored');
  const after1 = historyCalls(world);
  assert.ok(after1 >= 1);
  await clock.sleep(3600_000);
  await run(world, db, ctx, config, clock);
  assert.equal(historyCalls(world), after1, 'the second run does not fetch it again');
});

test('if the same message later becomes storable, it is judged again and stored', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const m = message(DM, T0 + 600, 'UADA', 'has joined the conversation', { subtype: 'channel_join' });
  world.messages.push(m);
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, m.ts), undefined);
  delete m.subtype;
  m.text = 'actually a real message';
  m.edited = { user: 'UADA', ts: ts(T0 + 900, 3) };
  await clock.sleep(3600_000);
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, m.ts), 'actually a real message');
});

test('an open message older than 24 hours is checked for edits and deletion once every 24 hours', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const old = message(DM, T0 - 30 * 3600, 'UADA', 'please approve');
  const gone = message('D0000004', T0 - 29 * 3600, 'UADA', 'please pay');
  save(db, ctx, 'im', old);
  save(db, ctx, 'im', gone);
  world.messages.push({ ...old, text: 'please do NOT approve', edited: { user: 'UADA', ts: ts(T0 + 200, 7) } }, { ...gone, deleted: true });
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, old.ts), 'please do NOT approve');
  assert.equal(db.prepare('SELECT deleted FROM messages WHERE ts = ?').get(gone.ts).deleted, 1);
  const after1 = historyCalls(world);
  await clock.sleep(3600_000);
  await run(world, db, ctx, config, clock);
  assert.equal(historyCalls(world), after1, 'not on every run');
});

test('a channel that is no longer reachable does not hold up the deletion check of other conversations', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  for (let i = 0; i < 12; i += 1) {
    const m = message(CHANNEL, T0 - 5 * 3600 + i * 60, 'UADA', `<@${ME}> question ${i}`);
    save(db, ctx, 'channel', m);
    world.messages.push(m);
    world.unindexed.add(`${m.channel}|${m.ts}`); // the search does not show them, the check has to look them up one by one
  }
  const gone = message(DM, T0 - 3600, 'UADA', 'this dm is deleted');
  save(db, ctx, 'im', gone);
  world.messages.push({ ...gone, deleted: true });
  world.channelErrors.set(CHANNEL, 'channel_not_found');
  await run(world, db, ctx, config, clock);
  assert.equal(db.prepare('SELECT deleted FROM messages WHERE ts = ?').get(gone.ts).deleted, 1, 'detected in the first run');
  assert.equal(store.getMeta(db, `catchup_conversation_error:${CHANNEL}`), 'channel_not_found');
});

test('the fake reports every call above the rate limit, also in tests with several runs', async () => {
  const clock = fakeClock(T0);
  const world = fakeWorld(clock);
  await world.client.conversations.history({ channel: DM });
  await assert.rejects(() => world.client.conversations.history({ channel: DM }), /ratelimited/);
  assert.throws(() => assertNoViolations(), /rate limit violated: 1 /);
  assertNoViolations(); // read and cleared: the test ends without a violation
});

test('pages without hits and an ever-repeating cursor do not remove the window from the backlog', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.messages.push(message(DM, T0 + 100, 'UADA', 'a dm'));
  world.client.conversations.history = async () => ({ ok: true, messages: [], has_more: true, response_metadata: { next_cursor: 'immer-same' } });
  await run(world, db, ctx, config, clock);
  assert.ok(store.getMeta(db, `backlog:${DM}`), 'the window stays in the backlog');
});

test('if Slack caps the search at 100 pages, it does not count as complete', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.capSearch(100);
  const dm = message(DM, T0 + 100, 'UADA', 'the oldest dm');
  world.messages.push(dm);
  for (let i = 0; i < 10_100; i += 1) world.messages.push(message(CHANNEL, T0 + 200 + Math.floor(i / 3), 'UBRUNO', 'noise'));
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, dm.ts), 'the oldest dm');
});

test('40 edits in 40 conversations need at most 25 history calls per run, the rest comes in the next run', async () => {
  const clock = fakeClock(T0 + 24 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0 + 21 * 3600);
  const dms = [...world.conversations.values()].filter((c) => c.type === 'im' || c.type === 'mpim').slice(1, 41);
  dms.forEach((c, i) => {
    const m = message(c.id, T0 + 3600 + i * 600, 'UADA', `one ${i}`);
    save(db, ctx, c.type, m);
    world.messages.push({ ...m, text: `two ${i}`, edited: { user: 'UADA', ts: ts(T0 + 22 * 3600, i + 1) } });
  });
  assert.equal(dms.length, 40);
  await run(world, db, ctx, config, clock);
  assert.ok(historyCalls(world) <= 25, `calls ${historyCalls(world)}`);
  const countCalls = () => db.prepare("SELECT COUNT(*) n FROM messages WHERE text LIKE 'two %'").get().n;
  assert.ok(countCalls() >= 20 && countCalls() < 40, `after run 1: ${countCalls()}`);
  assert.ok(db.prepare("SELECT 1 FROM meta WHERE key LIKE 'backlog:%'").get(), 'the rest is backlog');
  for (let h = 0; h < 2; h += 1) {
    await clock.sleep(3600_000);
    await run(world, db, ctx, config, clock);
  }
  assert.equal(countCalls(), 40, 'nothing was lost');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM meta WHERE key LIKE 'backlog:%'").get().n, 0, 'the backlog is worked off');
});

test('a day with more than 10 000 hits before and after the watermark does not block it, the DMs of the middle arrive', async () => {
  const clock = fakeClock(T0 + 8 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  // one UTC day (Dec 6): 10 500 hits before the watermark, 10 500 after it
  traffic(world, { channel: CHANNEL, from: T0 - 5 * 3600, until: T0, perHour: 10_500 / 5 });
  traffic(world, { channel: CHANNEL, from: T0, until: T0 + 7 * 3600, perHour: 10_500 / 7 });
  const middle = message('D0000004', T0 + 100, 'UADA', 'dm in the unread middle');
  const late = message(DM, T0 + 7 * 3600 + 600, 'UADA', 'dm after the flood');
  world.messages.push(middle, late);
  const errors = [];
  for (let i = 0; i < 3; i += 1) {
    await run(world, db, ctx, config, clock, { errors });
    await clock.sleep(3600_000);
  }
  assert.equal(text(db, late.ts), 'dm after the flood', 'the hits of the first search are complete');
  assert.equal(text(db, middle.ts), 'dm in the unread middle', 'the middle comes from the history of the DMs');
  assert.ok(watermark(db) > T0 + 7 * 3600, 'the watermark does not get stuck');
  assert.ok(errors.some((m) => /cannot read/.test(m)), 'the day the search cannot read is logged as an ERROR');
});

test('more than 6 deleted, finished messages close to 24 hours old are all detected in later runs', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const msgs = [];
  for (let i = 0; i < 13; i += 1) {
    const m = message(DM, T0 - 24 * 3600 + 600 + i * 30, 'UADA', `finished ${i}`);
    save(db, ctx, 'im', m);
    msgs.push(m);
    world.messages.push({ ...m, deleted: true });
  }
  db.prepare("UPDATE messages SET status = 'done'").run();
  for (let runNo = 0; runNo < 6; runNo += 1) {
    await run(world, db, ctx, config, clock);
    await clock.sleep(3600_000);
  }
  const gone = db.prepare('SELECT COUNT(*) n FROM messages WHERE deleted = 1').get().n;
  assert.equal(gone, 13, 'all 13 deletions are detected');
});

// --- Outages over several days and unreadable periods ---------

const DAY6 = 1_764_979_200; // 2025-12-06 00:00 UTC (T0 is on that day)
const DAY_S = 86_400;

test('an outage of several days with about 10 000 hits per day loses nothing when the search budget of one run is not enough', async () => {
  const clock = fakeClock(DAY6 + 3 * DAY_S + 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  const since = DAY6 + 1800;
  store.setMeta(db, 'watermark', since);
  world.limitCalls(5000);
  traffic(world, { channel: CHANNEL2, from: DAY6, until: DAY6 + DAY_S, perHour: 9_900 / 24 });
  traffic(world, { channel: CHANNEL2, from: DAY6 + DAY_S, until: DAY6 + 2 * DAY_S, perHour: 9_900 / 24 });
  traffic(world, { channel: CHANNEL2, from: DAY6 + 2 * DAY_S, until: DAY6 + 3 * DAY_S, perHour: 10_500 / 24 });
  // 350th hit from the start of the third day: neither among the newest 10 000 nor among the first 200
  const mention = message(CHANNEL, DAY6 + 2 * DAY_S + 2880, 'UBRUNO', `please check <@${ME}>`);
  world.messages.push(mention);
  const errors = [];
  await run(world, db, ctx, config, clock, { errors });
  await clock.sleep(3600_000);
  assert.ok(watermark(db) > DAY6 + 2 * DAY_S + 1000, 'after the first run the part of the third day that was read (first 200 hits) is behind the watermark');
  assert.ok(watermark(db) < DAY6 + 2 * DAY_S + 2880, 'but not the mention that has not been read yet');
  assert.equal(text(db, mention.ts), undefined, 'the mention arrives only in the next run');
  for (let i = 0; i < 2; i += 1) {
    await run(world, db, ctx, config, clock, { errors });
    await clock.sleep(3600_000);
  }
  assert.equal(text(db, mention.ts), `please check <@${ME}>`, 'the mention from the readable part of the day is there');
  assert.ok(watermark(db) > DAY6 + 3 * DAY_S, 'the watermark has advanced');
  assert.ok(!errors.some((m) => /cannot read/.test(m)), 'no gap report without a real gap');
});

test('an exhausted search budget does not turn a readable day into a gap, the watermark stays before it', async () => {
  const clock = fakeClock(DAY6 + 3 * DAY_S + 12 * 3600);
  const world = fakeWorld(clock);
  world.limitCalls(5000);
  const since = DAY6 + 1800;
  for (let day = 0; day < 3; day += 1) {
    traffic(world, { channel: CHANNEL2, from: DAY6 + day * DAY_S, until: DAY6 + (day + 1) * DAY_S, perHour: 9_900 / 24 });
  }
  traffic(world, { channel: CHANNEL2, from: DAY6 + 3 * DAY_S, until: DAY6 + 3 * DAY_S + 6 * 3600, perHour: 4_000 / 6 });
  const { findHits } = require('../lib/search');
  const r = await findHits({ client: world.client, throttle: world.throttle }, since, clock.sec());
  assert.deepEqual(r.gaps, [], 'no period is unreadable, only the budget is used up');
  assert.ok(r.until >= since, 'the watermark does not go back');
});

test('replies from the unread middle are never missing in DMs, group DMs, one-on-one channels and your own threads', async () => {
  const clock = fakeClock(T0 + 8 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  traffic(world, { channel: CHANNEL, from: T0 - 5 * 3600, until: T0, perHour: 10_500 / 5 });
  traffic(world, { channel: CHANNEL, from: T0, until: T0 + 7 * 3600, perHour: 10_500 / 7 });
  // one-on-one
  const pair = 'C0000015';
  world.conversations.get(pair).members = [ME, 'UADA'];
  store.upsertChannel(db, { id: pair, type: 'channel' });
  store.setChannelFlags(db, pair, { oneOnOne: 1 });
  // 1: parent before the watermark (stored), reply in the middle, DM
  const e1 = message('D0000004', T0 - 600, 'UADA', 'parent before the watermark');
  save(db, ctx, 'im', e1);
  const a1 = message('D0000004', T0 + 200, 'UADA', 'reply in the middle, parent before', { thread_ts: e1.ts });
  // 2: parent and reply in the middle, DM
  const e2 = message('D0000008', T0 + 300, 'UADA', 'parent in the middle');
  const a2 = message('D0000008', T0 + 400, 'UADA', 'reply in the middle, parent too', { thread_ts: e2.ts });
  // 3: group DM, parent before the watermark
  const e3 = message('G0000001', T0 - 500, 'UADA', 'parent group dm');
  save(db, ctx, 'mpim', e3);
  const a3 = message('G0000001', T0 + 500, 'UBRUNO', 'reply group dm', { thread_ts: e3.ts });
  // 4: your own thread in a normal channel
  const e4 = message(CHANNEL2, T0 - 700, 'UBRUNO', 'parent in the channel');
  store.touchThread(db, CHANNEL2, e4.ts, ts(T0 - 650, 7));
  const a4 = message(CHANNEL2, T0 + 600, 'UBRUNO', 'reply in my own thread', { thread_ts: e4.ts });
  // 5: one-on-one channel, parent and reply in the middle
  const e5 = message(pair, T0 + 700, 'UADA', 'parent one-on-one');
  const a5 = message(pair, T0 + 800, 'UADA', 'reply one-on-one', { thread_ts: e5.ts });
  // 6: parent never stored, an earlier reply is (known thread), new reply in the middle
  const e6 = message('D0000012', T0 - 3 * 3600, 'UADA', 'parent never stored');
  const f6 = message('D0000012', T0 - 400, 'UADA', 'earlier reply', { thread_ts: e6.ts });
  save(db, ctx, 'im', f6);
  const a6 = message('D0000012', T0 + 900, 'UADA', 'new reply, known thread', { thread_ts: e6.ts });
  // 7: one-on-one channel, parent stored before the watermark, reply in the middle
  const e7 = message(pair, T0 - 300, 'UADA', 'parent one-on-one before the watermark');
  save(db, { ...ctx, oneOnOne: () => true }, 'channel', e7);
  const a7 = message(pair, T0 + 1000, 'UADA', 'reply one-on-one, parent before', { thread_ts: e7.ts });
  // 8: an open backlog of an earlier run that merges with the gap (its flag must not get lost)
  backlog.save(db, 'D0000008', 'im', [{ t: 'v', from: T0 - 100, until: null }]);
  world.messages.push(e1, a1, e2, a2, e3, a3, e4, a4, e5, a5, e6, f6, a6, e7, a7);
  const errors = [];
  for (let i = 0; i < 8; i += 1) {
    await run(world, db, ctx, config, clock, { errors });
    await clock.sleep(3600_000);
  }
  for (const [m, what] of [[a1, 'parent before'], [a2, 'parent in the middle, too'], [a3, 'Gruppen-DM'], [a4, 'own thread'], [a5, 'one-on-one'], [a6, 'known thread, parent never stored'], [a7, 'one-on-one, parent before']]) {
    assert.equal(text(db, m.ts), m.text, `reply missing: ${what}`);
  }
  assert.equal(db.prepare("SELECT COUNT(*) n FROM meta WHERE key LIKE 'backlog:%'").get().n, 0, 'everything is worked off in the end');
});

test('if conversations.list fails, the watermark does not advance and the next run finds the same gap', async () => {
  const clock = fakeClock(T0 + 8 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  traffic(world, { channel: CHANNEL, from: T0 - 5 * 3600, until: T0, perHour: 10_500 / 5 });
  traffic(world, { channel: CHANNEL, from: T0, until: T0 + 7 * 3600, perHour: 10_500 / 7 });
  // a conversation the store does not know yet
  const middle = message('D0000008', T0 + 100, 'UADA', 'dm in an unknown conversation');
  world.messages.push(middle);
  world.failOn('conversations.list');
  await assert.rejects(() => run(world, db, ctx, config, clock), 'the run stops');
  assert.equal(watermark(db), T0, 'the watermark stays');
  await clock.sleep(3600_000);
  world.heal('conversations.list');
  for (let i = 0; i < 4; i += 1) {
    await run(world, db, ctx, config, clock);
    await clock.sleep(3600_000);
  }
  assert.equal(text(db, middle.ts), 'dm in an unknown conversation', 'once the list works again, the DM from the middle arrives');
  assert.ok(watermark(db) > T0 + 7 * 3600, 'then the watermark advances');
});

test('a conversation list with a repeating cursor stops the run instead of looping forever', async () => {
  const clock = fakeClock(T0 + 8 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  traffic(world, { channel: CHANNEL, from: T0 - 5 * 3600, until: T0, perHour: 10_500 / 5 });
  traffic(world, { channel: CHANNEL, from: T0, until: T0 + 7 * 3600, perHour: 10_500 / 7 });
  let calls = 0;
  world.client.conversations.list = async () => { calls += 1; return { ok: true, channels: [], response_metadata: { next_cursor: 'immer-derselbe' } }; };
  await assert.rejects(() => run(world, db, ctx, config, clock), /does not end/);
  assert.equal(calls, 2, 'the same cursor a second time: stop, not only after 50 pages');
  assert.equal(watermark(db), T0, 'the watermark stays');
});

test('the flag of a gap window survives merging and uniting', () => {
  const free = { t: 'v', from: 100, until: 200 };
  const gap = { t: 'v', from: 150, until: 300, gap: true };
  assert.equal(backlog.merge([free, gap])[0].gap, true);
  assert.equal(backlog.merge([gap, free])[0].gap, true);
  assert.equal(backlog.unite([free, gap])[0].gap, true);
});

function flood(world) { // one UTC day: 10 500 hits before the watermark, 20 000 after it; about the first 9 hours after it stay unread
  traffic(world, { channel: CHANNEL, from: DAY6, until: T0, perHour: 10_500 / ((T0 - DAY6) / 3600) });
  traffic(world, { channel: CHANNEL, from: T0, until: DAY6 + DAY_S, perHour: 20_000 / ((DAY6 + DAY_S - T0) / 3600) });
}

test('if the history window of a DM is read in pieces, the thread window does not end at the edge of a piece', async () => {
  const clock = fakeClock(DAY6 + DAY_S + 2 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  flood(world);
  // 400 messages in the middle (more than 20 pages of 15): the history comes in at least two pieces
  traffic(world, { channel: 'D0000004', from: T0 + 600, until: T0 + 6 * 3600, perHour: 400 / 5.5, user: 'UADA', text: 'chatting' });
  const parent = message('D0000004', T0 + 300, 'UADA', 'parent at the very start of the middle');
  const reply = message('D0000004', T0 + 5.5 * 3600 + 7, 'UADA', 'reply long after the parent', { thread_ts: parent.ts });
  world.messages.push(parent, reply);
  for (let i = 0; i < 12; i += 1) {
    await run(world, db, ctx, config, clock);
    await clock.sleep(3600_000);
  }
  assert.equal(text(db, parent.ts), 'parent at the very start of the middle');
  assert.equal(text(db, reply.ts), 'reply long after the parent', 'the reply lies behind the edge of the piece and is not missing');
});

test('the first reply from the middle in a watchlist thread without earlier replies is not missing', async () => {
  const clock = fakeClock(DAY6 + DAY_S + 2 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  flood(world);
  const parent = message(WATCH, T0 - 3600, 'UBRUNO', 'watchlist parent without replies');
  save(db, ctx, 'channel', parent);
  assert.ok(text(db, parent.ts), 'the parent is stored');
  const reply = message(WATCH, T0 + 1200, 'UBRUNO', 'first reply in the middle', { thread_ts: parent.ts });
  world.messages.push(parent, reply);
  for (let i = 0; i < 8; i += 1) {
    await run(world, db, ctx, config, clock);
    await clock.sleep(3600_000);
  }
  assert.equal(text(db, reply.ts), 'first reply in the middle');
});
