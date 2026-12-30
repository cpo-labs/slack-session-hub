/**
 * Catch-up after an outage against a fake, rate-limited Slack.
 * An outage of 3 hours with 20 messages in 4 conversations (thread reply, file, your own reply in the thread of a
 * mention) is in the store after at most 30 simulated minutes, without duplicates, with new sequence numbers and an
 * advanced watermark. Catch-up goes through handleMessage and also starts after a lost connection.
 */

const test = require('node:test');
const { afterEach } = test;
const assert = require('node:assert/strict');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const store = require('../lib/db');
const { tempDir } = require('./helpers/temp');
const { createThrottle } = require('../lib/throttle');
const enrich = require('../lib/enrich');
const { catchUp, startCatchUp, initialWatermark } = require('../lib/catchup');
const { handleMessage } = require('../daemon');
const { fakeClock, fakeWorld, ts, assertNoViolations } = require('./helpers/fake-slack');

const T0 = 1_765_000_000; // start of the outage (simulated time)
const ME = 'UME';
const DM = 'D0000000';
const MPIM = 'G0000001';
const CHANNEL = 'C0000003';
const WATCH = 'C0000007';

function newStore() {
  const dir = tempDir('hub-test-');
  const db = store.openDb(path.join(dir, 'inbox.db'));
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

/** The outage: 20 messages in 4 conversations; 19 of them belong in the store. */
function gap(world) {
  const m = world.messages;
  const batch = [];
  const ada = 'UADA';
  // DM with a file (5)
  for (let i = 0; i < 4; i += 1) batch.push(message(DM, T0 + 600 + i * 300, ada, `dm text ${i}`));
  batch.push(message(DM, T0 + 2400, ada, 'here is the file', { subtype: 'file_share', files: [{ id: 'F0001' }] }));
  // group DM (4)
  for (let i = 0; i < 4; i += 1) batch.push(message(MPIM, T0 + 3000 + i * 200, i % 2 ? 'UBRUNO' : ada, `mpim text ${i}`));
  // channel: noise, mention, own reply in the thread, reply from a colleague (4)
  batch.push(message(CHANNEL, T0 + 4000, 'UBRUNO', 'some unrelated noise'));
  const mention = message(CHANNEL, T0 + 4100, ada, `quick question for <@${ME}>`);
  batch.push(mention);
  batch.push(message(CHANNEL, T0 + 4300, ME, 'own reply in the thread', { thread_ts: mention.ts }));
  batch.push(message(CHANNEL, T0 + 4500, ada, 'thank you', { thread_ts: mention.ts }));
  // watchlist channel: text, bot, thread with channel copy (7)
  for (let i = 0; i < 4; i += 1) batch.push(message(WATCH, T0 + 5000 + i * 100, 'UBRUNO', `watch text ${i}`));
  batch.push(message(WATCH, T0 + 5600, undefined, 'bot reports something', {
    subtype: 'bot_message', bot_id: 'B0BOT01', app_id: 'A0APP01', bot_profile: { id: 'B0BOT01', name: 'meldung' },
  }));
  const parent = message(WATCH, T0 + 5700, 'UBRUNO', 'thread start', { reply_count: 1 });
  batch.push(parent);
  batch.push(message(WATCH, T0 + 5800, ada, 'reply also in the channel', { thread_ts: parent.ts, subtype: 'thread_broadcast' }));
  m.push(...batch);
  return { all: batch, mention };
}

function key(db) {
  return db.prepare('SELECT channel, ts, kind, seq, user, raw FROM messages ORDER BY channel, ts').all();
}

afterEach(() => assertNoViolations()); // every call above the rate limit fails the test

test('3 hours down, 20 messages: complete and without duplicates within 30 simulated minutes', async (t) => {
  const clock = fakeClock(T0 + 3 * 3600 + 300);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  // stored before the outage and known since
  handleMessage(db, ctx, { type: 'message', channel: WATCH, channel_type: 'channel', user: 'UBRUNO', text: 'old', ts: ts(T0 - 500, 99) });
  const { all, mention } = gap(world);
  assert.equal(all.length, 20);
  // meanwhile the daemon has read a newer message live
  handleMessage(db, ctx, { type: 'message', channel: DM, channel_type: 'im', user: 'UADA', text: 'live after the outage', ts: ts(T0 + 3 * 3600 + 200, 7) });
  const seqLive = db.prepare('SELECT MAX(seq) AS f FROM messages').get().f;
  const start = clock.now();

  const res = await catchUp({ client: world.client, db, handle: handleMessage, ctx, config, now: clock.now, sleep: clock.sleep, throttle: world.throttle });

  assert.deepEqual(world.violations, [], 'the rate limit was kept (every violation is an error of the test)');
  t.diagnostic(`simulated duration ${((clock.now() - start) / 60000).toFixed(1)} min, calls ${JSON.stringify(res.calls)}`);
  assert.ok(clock.now() - start <= 30 * 60_000, `duration ${(clock.now() - start) / 60000} min`);
  assert.ok(world.countCalls('conversations.history') + world.countCalls('conversations.replies') <= 12,
    'only conversations with messages in the outage are loaded, not all 120');

  const rows = key(db);
  const expected = all.filter((m) => m.text !== 'some unrelated noise').map((m) => `${m.channel}|${m.ts}`);
  const live = ts(T0 + 3 * 3600 + 200, 7);
  const caughtUp = rows.filter((z) => Number(z.ts) >= T0 && z.ts !== live);
  assert.deepEqual(caughtUp.map((z) => `${z.channel}|${z.ts}`).sort(), expected.sort());
  assert.equal(new Set(rows.map((z) => z.seq)).size, rows.length, 'sequence numbers are unique');
  for (const z of caughtUp) assert.ok(z.seq > seqLive, 'caught up means a new, higher sequence number');

  const ownMessages = rows.find((z) => z.user === ME && z.channel === CHANNEL);
  assert.ok(ownMessages, 'your own reply in the thread of the mention is stored');
  assert.equal(ownMessages.kind, 'self');
  assert.equal(rows.find((z) => z.ts === mention.ts).kind, 'mention');
  assert.ok(rows.some((z) => z.kind === 'thread' && z.channel === CHANNEL), 'reply from the colleague in your own thread');
  assert.ok(rows.some((z) => JSON.parse(z.raw).subtype === 'file_share'), 'message with a file');
  assert.ok(rows.some((z) => JSON.parse(z.raw).bot_id === 'B0BOT01'), 'raw is the message itself, bot fields are readable');
  assert.equal(Number(store.getMeta(db, 'watermark')), start / 1000 - 600, 'watermark is set');
  assert.equal(res.added, 19);

  // second run: nothing left to do, no duplicates, no new sequence number, no history call
  const before = key(db);
  const historyBefore = world.countCalls('conversations.history') + world.countCalls('conversations.replies');
  await catchUp({ client: world.client, db, handle: handleMessage, ctx, config, now: clock.now, sleep: clock.sleep, throttle: world.throttle });
  assert.deepEqual(key(db), before);
  assert.equal(world.countCalls('conversations.history') + world.countCalls('conversations.replies'), historyBefore);
  assert.deepEqual(world.violations, []);
});

test('catch-up never writes itself, it only goes through handleMessage', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  gap(world);
  const seen = [];
  const fake = (d, c, ev) => { seen.push(ev); return { stored: false }; };
  await catchUp({ client: world.client, db, handle: fake, ctx, config, now: clock.now, sleep: clock.sleep, throttle: world.throttle });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0, 'without handleMessage the store stays empty');
  assert.ok(seen.length >= 19);
  assert.ok(seen.some((e) => e.user === ME), 'your own message goes to handleMessage, too');
});

test('control: violating the rate limit is recorded by the fake', async () => {
  const clock = fakeClock(T0);
  const world = fakeWorld(clock);
  await world.client.conversations.history({ channel: DM });
  await assert.rejects(() => world.client.conversations.history({ channel: DM }), /ratelimited/);
  assert.equal(world.violations.length, 1);
  assertNoViolations(1); // exactly this one violation is intended here
});

test('control: walking through all 120 conversations takes 2 simulated hours and misses the 30 minutes', async () => {
  const clock = fakeClock(T0);
  const world = fakeWorld(clock);
  const throttle = createThrottle({ now: clock.now, sleep: clock.sleep });
  for (const id of world.conversations.keys()) {
    await throttle.schedule('history', () => world.client.conversations.history({ channel: id, oldest: String(T0) }));
  }
  assert.equal(world.countCalls('conversations.history'), 120);
  assert.ok(clock.sec() - T0 > 30 * 60, `${(clock.sec() - T0) / 60} min`);
  assert.deepEqual(world.violations, []);
});

test('two calls per minute fail (the rate limit also applies to replies)', async () => {
  const clock = fakeClock(T0);
  const world = fakeWorld(clock);
  await world.client.conversations.history({ channel: DM });
  await assert.rejects(() => world.client.conversations.replies({ channel: DM, ts: ts(T0) }), /ratelimited/);
  assertNoViolations(1); // intended
});

test('the connection drops and comes back: catch-up starts again', async () => {
  const clock = fakeClock(T0 + 600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const events = new EventEmitter();
  const runs = [];
  const run = async (reason) => {
    runs.push(reason);
    return catchUp({ client: world.client, db, handle: handleMessage, ctx, config, now: clock.now, sleep: clock.sleep, throttle: world.throttle });
  };
  const plan = startCatchUp({ run, events, setIntervalFn: () => null, setTimeoutFn: () => null });
  await plan.first;
  assert.deepEqual(runs, ['start']);

  // connection down, meanwhile somebody writes to you
  world.messages.push(message(DM, clock.sec() + 5, 'UADA', 'while the connection was down'));
  clock.sleep(30 * 60_000);
  events.emit('connected');
  await new Promise((r) => setImmediate(r));
  await plan.trigger('empty'); // waits for the end of the running chain
  assert.ok(runs.includes('connected'));
  assert.ok(db.prepare("SELECT 1 FROM messages WHERE text = 'while the connection was down'").get());
  assert.deepEqual(world.violations, []);
});

test('the scheduler never starts two runs at once, runs hourly, and retries after an error', async () => {
  const events = new EventEmitter();
  let pending = null;
  let active = 0;
  let maxActive = 0;
  const reasons = [];
  const run = async (reason) => {
    reasons.push(reason);
    active += 1;
    maxActive = Math.max(maxActive, active);
    if (reason === 'start') await new Promise((r) => { pending = r; });
    active -= 1;
  };
  let hourly;
  const delayed = [];
  const plan = startCatchUp({
    run, events, setIntervalFn: (fn) => { hourly = fn; return null; },
    setTimeoutFn: (fn) => delayed.push(fn),
  });
  events.emit('connected');
  events.emit('connected');
  hourly();
  assert.deepEqual(reasons, ['start'], 'while one is running, none is started');
  pending();
  await plan.first;
  assert.deepEqual(reasons, ['start', 'connected'], 'several triggers lead to exactly one more run');
  assert.equal(maxActive, 1);
  await hourly();
  assert.equal(reasons.at(-1), 'hourly');
  // error: retried after 5 minutes
  const errors = startCatchUp({
    run: async () => { throw new Error('network down'); }, events: null,
    setIntervalFn: () => null, setTimeoutFn: (fn) => delayed.push(fn), log: () => {},
  });
  await errors.first;
  assert.ok(delayed.length >= 1, 'a retry is scheduled');
});

test('watermark at startup: stored, last heartbeat or now, never backwards', () => {
  const { db } = newStore();
  assert.equal(initialWatermark(db, T0 * 1000), T0, 'fresh store: now, no old history');
  const two = newStore().db;
  store.setMeta(two, 'heartbeat_at', new Date((T0 - 7200) * 1000).toISOString());
  assert.equal(initialWatermark(two, T0 * 1000), T0 - 7200 - 600, 'otherwise the last heartbeat minus the overlap');
  store.setMeta(two, 'watermark', T0 - 50);
  assert.equal(initialWatermark(two, T0 * 1000), T0 - 50, 'a stored watermark wins');
});

test('an edit during the outage to a message that was already stored is caught up', async () => {
  const clock = fakeClock(T0 + 4 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const old = message(DM, T0 - 3600, 'UADA', 'first version');
  world.messages.push({ ...old, text: 'second version', edited: { user: 'UADA', ts: ts(T0 + 100) } });
  handleMessage(db, ctx, { type: 'message', channel: DM, channel_type: 'im', user: 'UADA', text: 'first version', ts: old.ts });
  const before = db.prepare('SELECT seq FROM messages').get().seq;
  await catchUp({ client: world.client, db, handle: handleMessage, ctx, config, now: clock.now, sleep: clock.sleep, throttle: world.throttle });
  const z = db.prepare('SELECT text, previous_text, seq FROM messages WHERE ts = ?').get(old.ts);
  assert.equal(z.text, 'second version');
  assert.equal(z.previous_text, 'first version');
  assert.ok(z.seq > before);
  assert.deepEqual(world.violations, []);
});

// --- Single situations ----------------------------------------

const run = (world, db, ctx, config, clock, extra = {}) =>
  catchUp({ client: world.client, db, handle: handleMessage, ctx, config, now: clock.now, sleep: clock.sleep, throttle: world.throttle, ...extra });
const historyCalls = (world) => world.countCalls('conversations.history') + world.countCalls('conversations.replies');

test('a new one-on-one channel during the outage: message and your own reply are both stored', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  world.conversations.set('C0NEWPAIR01', { id: 'C0NEWPAIR01', type: 'channel', name: 'added', members: [ME, 'UADA'] });
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const foreign = message('C0NEWPAIR01', T0 + 1000, 'UADA', 'question without a mention');
  world.messages.push(foreign, message('C0NEWPAIR01', T0 + 1100, ME, 'my reply'));
  await run(world, db, ctx, config, clock);
  const k = db.prepare("SELECT kind FROM messages WHERE channel = 'C0NEWPAIR01' ORDER BY ts").all().map((r) => r.kind);
  assert.deepEqual(k, ['mention', 'self']);
  assert.equal(store.getChannel(db, 'C0NEWPAIR01').one_on_one, 1);
});

test('noise in channels with earlier stored messages triggers no history call', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const channels = [...world.conversations.values()].filter((c) => c.type === 'channel' && c.id !== WATCH).slice(0, 30);
  assert.ok(channels.length >= 25, 'many channels with earlier messages');
  for (const [i, c] of channels.entries()) {
    const earlier = message(c.id, T0 - 7200, 'UADA', `question <@${ME}>`);
    world.messages.push(earlier); // exists in Slack and in the store
    handleMessage(db, ctx, { type: 'message', channel_type: 'channel', ...earlier });
    world.messages.push(message(c.id, T0 + 600 + i, 'UBRUNO', `noise ${i}`));
  }
  world.messages.push(message(DM, T0 + 900, 'UADA', 'important, a real dm'));
  const start = clock.now();
  await run(world, db, ctx, config, clock);
  assert.equal(historyCalls(world), 1, 'only the DM is loaded');
  assert.ok(db.prepare("SELECT 1 FROM messages WHERE text = 'important, a real dm'").get());
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE text LIKE 'noise%'").get().n, 0);
  assert.ok(clock.now() - start <= 30 * 60_000);
  assert.deepEqual(world.violations, []);
});

test('an error while reading members keeps a known one_on_one, the message is not lost', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  world.conversations.set('C0PAIR001', { id: 'C0PAIR001', type: 'channel', name: 'zw', members: [ME, 'UADA'] });
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const deps = { client: world.client, db, throttle: createThrottle({ now: clock.now, sleep: clock.sleep }), me: ME, now: clock.now, log: () => {} };
  assert.equal(await enrich.checkOneOnOne(deps, 'C0PAIR001'), 1);
  world.failOn('conversations.members');
  await enrich.checkOneOnOne(deps, 'C0PAIR001');
  assert.equal(store.getChannel(db, 'C0PAIR001').one_on_one, 1, 'the known value stays');
  await clock.sleep(2 * 3600_000);
  world.messages.push(message('C0PAIR001', clock.sec() - 600, 'UADA', 'without mention'));
  await run(world, db, ctx, config, clock);
  assert.ok(db.prepare("SELECT 1 FROM messages WHERE text = 'without mention'").get());
});

test('if the search is truncated, the unread middle comes from the history of the DMs and the watermark advances', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.messages.push(message(DM, T0 + 100, 'UADA', 'the old, important dm'));
  // The first 10 000 hits reach T0+3532, the last 10 000 start at T0+3566: no search reads what is in between
  world.messages.push(message('D0000004', T0 + 3540, 'UADA', 'dm in the unread middle'));
  // more hits than both directions read together (10 000 each): 20 100 during the outage
  for (let i = 0; i < 20_100; i += 1) world.messages.push(message(CHANNEL, T0 + 200 + Math.floor(i / 3), 'UBRUNO', 'noise'));
  await run(world, db, ctx, config, clock);
  assert.equal(world.countCalls('search.messages'), 302, 'descending, truncated (100), then the day of the outage descending (100) and ascending (100), plus the day before and one search for mentions in the middle');
  const watermark = Number(store.getMeta(db, 'watermark'));
  assert.ok(watermark > T0 + 200 + 6_700, 'the watermark does not get stuck, the middle is handled through history');
  assert.ok(db.prepare("SELECT 1 FROM messages WHERE text = 'the old, important dm'").get());
  assert.ok(db.prepare("SELECT 1 FROM messages WHERE text = 'dm in the unread middle'").get(), 'the middle came from history');
  assert.equal(store.getMeta(db, 'catchup_truncated'), '1');
});

test('a message deleted during the outage is detected; an existing one is checked only once', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const gone = message(DM, T0 - 3600, 'UADA', 'gone soon');
  const kept = message(DM, T0 - 3000, 'UADA', 'stays, only the search does not see it');
  world.messages.push({ ...gone, deleted: true }, kept);
  world.unindexed.add(`${kept.channel}|${kept.ts}`);
  for (const m of [gone, kept]) handleMessage(db, ctx, { type: 'message', channel: DM, channel_type: 'im', user: 'UADA', text: m.text, ts: m.ts });
  await run(world, db, ctx, config, clock);
  assert.equal(db.prepare('SELECT deleted FROM messages WHERE ts = ?').get(gone.ts).deleted, 1);
  assert.equal(db.prepare('SELECT deleted FROM messages WHERE ts = ?').get(kept.ts).deleted, 0);
  const after1 = historyCalls(world);
  await run(world, db, ctx, config, clock);
  assert.equal(historyCalls(world), after1, 'messages already confirmed are not requested again');
});

test('backfill --since does not overwrite a watermark that lags behind', async () => {
  const clock = fakeClock(T0 + 5 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.messages.push(message(DM, T0 + 1000, 'UADA', 'from the old outage'));
  await run(world, db, ctx, config, clock, { sinceSec: clock.sec() - 3600 });
  assert.equal(Number(store.getMeta(db, 'watermark')), T0, 'the watermark stays, the outage before it is still open');
  await run(world, db, ctx, config, clock);
  assert.ok(db.prepare("SELECT 1 FROM messages WHERE text = 'from the old outage'").get(), 'the next normal run fetches it');
  assert.ok(Number(store.getMeta(db, 'watermark')) > T0);
});

test('an edit within the look-back loads only that message, not the history after it', async () => {
  const clock = fakeClock(T0 + 24 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0 + 23 * 3600);
  const old = message(DM, T0 + 4 * 3600, 'UADA', 'first version');
  world.messages.push({ ...old, text: 'changed', edited: { user: 'UADA', ts: ts(T0 + 5 * 3600) } });
  handleMessage(db, ctx, { type: 'message', channel: DM, channel_type: 'im', user: 'UADA', text: 'first version', ts: old.ts });
  for (let i = 0; i < 300; i += 1) {
    const later = message(DM, T0 + 5 * 3600 + 60 + i, 'UADA', `later ${i}`);
    world.messages.push(later);
    handleMessage(db, ctx, { type: 'message', channel_type: 'im', ...later }); // stored live
  }
  const start = clock.now();
  await run(world, db, ctx, config, clock);
  assert.equal(db.prepare('SELECT text FROM messages WHERE ts = ?').get(old.ts).text, 'changed');
  assert.ok(historyCalls(world) <= 2, `calls ${historyCalls(world)}`);
  assert.ok(clock.now() - start < 10 * 60_000);
});

test('a channel of three that became one-on-one is checked again after an hour', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  world.conversations.set('C0THREETWO01', { id: 'C0THREETWO01', type: 'channel', name: 'dz', members: [ME, 'UADA', 'UBRUNO'] });
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const deps = { client: world.client, db, throttle: createThrottle({ now: clock.now, sleep: clock.sleep }), me: ME, now: clock.now, log: () => {} };
  assert.equal(await enrich.checkOneOnOne(deps, 'C0THREETWO01'), 0);
  world.conversations.get('C0THREETWO01').members.pop(); // Bruno leaves without an event arriving
  await clock.sleep(2 * 3600_000);
  world.messages.push(message('C0THREETWO01', clock.sec() - 600, 'UADA', 'just the two of us now'));
  await run(world, db, ctx, config, clock);
  assert.ok(db.prepare("SELECT 1 FROM messages WHERE text = 'just the two of us now'").get());
});

test('an error in handle becomes backlog of the conversation, the rest is stored anyway', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.messages.push(message(DM, T0 + 100, 'UADA', 'one'), message(DM, T0 + 200, 'UADA', 'broken'), message(DM, T0 + 300, 'UADA', 'three'));
  const handle = (d, c, ev) => {
    if (ev.text === 'broken') throw new Error('store is full');
    return handleMessage(d, c, ev);
  };
  const res = await run(world, db, ctx, config, clock, { handle });
  assert.equal(res.errors, 1);
  assert.ok(store.getMeta(db, `backlog:${DM}`), 'the error is backlog of this conversation');
  assert.equal(store.getMeta(db, 'catchup_errors'), '1');
  assert.deepEqual(db.prepare('SELECT text FROM messages ORDER BY ts').all().map((r) => r.text), ['one', 'three']);
  // second run without the error fetches the missing one and clears the backlog
  await run(world, db, ctx, config, clock);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 3);
  assert.equal(store.getMeta(db, `backlog:${DM}`), null);
  assert.ok(Number(store.getMeta(db, 'watermark')) > T0);
});

test('concurrent callers of one throttle group keep the interval', async () => {
  const clock = fakeClock(T0); // simulated clock: no waiting, no jitter
  const targets = []; // until when each caller waits, measured from the start
  const start = clock.now();
  const sleep = async (d) => {
    targets.push((clock.now() + d - start) / 1000);
    await clock.sleep(d);
  };
  const throttle = createThrottle({ now: clock.now, sleep, intervals: { history: 60_000 } });
  await Promise.all([1, 2, 3, 4].map(() => throttle.schedule('history', async () => 'ok')));
  assert.deepEqual(targets, [60, 120, 180], 'three waiting callers get three different slots, one may go immediately');
});
