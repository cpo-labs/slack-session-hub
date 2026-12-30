/**
 * Catch-up knows small channels. An outage in a channel with small = 1 fetches the whole history since the outage, not
 * just search hits; if the search cannot read a day, the channel is part of the recorded gap. Messages from before the
 * activation (meta `small_since`) are not fetched, even if the activation is only noticed during the run. Channels with
 * small = 0 only fetch relevant hits. A hit from a Slack Connect channel is never stored as `small`.
 */

const test = require('node:test');
const { afterEach } = test;
const assert = require('node:assert/strict');
const path = require('node:path');

const store = require('../lib/db');
const { tempDir } = require('./helpers/temp');
const { catchUp } = require('../lib/catchup');
const { handleMessage } = require('../daemon');
const { fakeClock, fakeWorld, ts, traffic, assertNoViolations } = require('./helpers/fake-slack');

const T0 = 1_765_000_000;
const DAY6 = 1_764_979_200; // 2025-12-06 00:00 UTC (T0 is on that day)
const DAY_S = 86_400;
const ME = 'UME';
const CHANNEL = 'C0FLOOD001'; // large channel (30 people) used only for traffic, not small
const SMALL = 'C0SMALL01';

afterEach(() => assertNoViolations());

function newStore(small = 6) {
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  store.setMeta(db, 'me', ME);
  const capture = { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: [], ...(small === undefined ? {} : { small }) };
  const ctx = { me: ME, capture, isOwnThread: (c, t) => store.isOwnThread(db, c, t) };
  return { db, ctx, config: { capture } };
}

let counter = 0;
function message(channel, sec, user, text, extra = {}) {
  counter += 1;
  return { channel, ts: ts(sec, counter), user, text, ...extra };
}

/** A channel in the fake Slack; `known` puts the attributes into the store as an earlier check would have. */
function channel(world, id, { members = [ME, 'UADA', 'UBRUNO', 'UCLEO'], extShared = false } = {}) {
  world.conversations.set(id, { id, type: 'channel', name: `k-${id.toLowerCase()}`, members, extShared });
}
function known(db, clock, id, { small, people = 4, ext = 0 }) {
  store.upsertChannel(db, { id, type: 'channel' });
  store.setChannelFlags(db, id, { extShared: ext, guests: 0, oneOnOne: 0, people, small });
  const now = new Date(clock.now()).toISOString();
  for (const k of ['flags_at', 'one_on_one_at', 'small_at']) store.setMeta(db, `${k}:${id}`, now);
}

async function run(world, db, ctx, config, clock, errors = []) {
  return catchUp({
    client: world.client, db, handle: handleMessage, ctx, config, now: clock.now, sleep: clock.sleep, throttle: world.throttle,
    log: () => {}, logError: (m) => errors.push(m),
  });
}
const text = (db, t) => (db.prepare('SELECT text FROM messages WHERE ts = ?').get(t) || {}).text;
const form = (db, t) => (db.prepare('SELECT kind FROM messages WHERE ts = ?').get(t) || {}).kind;

test('down for 20 minutes, 5 messages in a small channel, the search returns only 3: all 5 are stored afterwards', async () => {
  const clock = fakeClock(T0 + 20 * 60);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  channel(world, SMALL);
  known(db, clock, SMALL, { small: 1 });
  store.setMeta(db, 'small_since', T0 - 7200);
  store.setMeta(db, 'watermark', T0);
  const ms = [0, 1, 2, 3, 4].map((i) => message(SMALL, T0 + 100 + i * 60, i % 2 ? 'UBRUNO' : 'UADA', `without mention ${i}`));
  world.messages.push(...ms);
  world.unindexed.add(`${ms[1].channel}|${ms[1].ts}`);
  world.unindexed.add(`${ms[3].channel}|${ms[3].ts}`);
  await run(world, db, ctx, config, clock);
  for (const [i, m] of ms.entries()) {
    assert.equal(text(db, m.ts), `without mention ${i}`, `message ${i}`);
    assert.equal(form(db, m.ts), 'small');
  }
});

test('overload, the search cannot read a day: the small channel is part of the gap and its messages come from history', async () => {
  const clock = fakeClock(DAY6 + DAY_S + 2 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  channel(world, SMALL);
  known(db, clock, SMALL, { small: 1 });
  const many = Array.from({ length: 29 }, (_, i) => `UFLOOD${String(i).padStart(2, '0')}`);
  for (const id of many) world.users.set(id, { id, real_name: id, team_id: 'T0EXAMPLE', is_bot: false });
  channel(world, CHANNEL, { members: [ME, ...many] });
  store.setMeta(db, 'small_since', T0 - 7200);
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  traffic(world, { channel: CHANNEL, from: DAY6, until: T0, perHour: 10_500 / ((T0 - DAY6) / 3600) });
  traffic(world, { channel: CHANNEL, from: T0, until: DAY6 + DAY_S, perHour: 20_000 / ((DAY6 + DAY_S - T0) / 3600) });
  const ms = [0, 1, 2, 3, 4].map((i) => message(SMALL, T0 + 600 + i * 120, 'UADA', `from the middle ${i}`));
  world.messages.push(...ms);
  const errors = [];
  for (let i = 0; i < 12; i += 1) {
    await run(world, db, ctx, config, clock, errors);
    await clock.sleep(3600_000);
  }
  assert.ok(errors.some((m) => /cannot read/.test(m)), 'the day the search cannot read is logged as an ERROR');
  for (const [i, m] of ms.entries()) assert.equal(text(db, m.ts), `from the middle ${i}`, `message ${i}`);
});

test('messages from before the activation (small_since) are not fetched, later ones are', async () => {
  const clock = fakeClock(T0 + 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  channel(world, SMALL);
  known(db, clock, SMALL, { small: 1 });
  store.setMeta(db, 'small_since', T0 + 500);
  store.setMeta(db, 'watermark', T0);
  const old = message(SMALL, T0 + 100, 'UADA', 'before the activation');
  const added = message(SMALL, T0 + 700, 'UADA', 'after the activation');
  world.messages.push(old, added);
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, old.ts), undefined);
  assert.equal(text(db, added.ts), 'after the activation');
});

test('if small is only switched on during the run, the run notes the time and fetches nothing from before it', async () => {
  const clock = fakeClock(T0 + 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  channel(world, SMALL);
  known(db, clock, SMALL, { small: 1 });
  store.setMeta(db, 'watermark', T0);
  const old = message(SMALL, T0 + 100, 'UADA', 'long before the activation');
  world.messages.push(old);
  const prior = clock.now() / 1000;
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, old.ts), undefined);
  assert.ok(Number(store.getMeta(db, 'small_since')) >= prior, 'the activation time is in meta');
});

test('a channel with small = 0: only relevant hits, no history, nothing without a mention', async () => {
  const clock = fakeClock(T0 + 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  channel(world, 'C0LARGE01', { members: [ME, 'UADA', 'UBRUNO', 'UCLEO', 'UD1', 'UD2', 'UD3'] });
  known(db, clock, 'C0LARGE01', { small: 0, people: 7 });
  store.setMeta(db, 'small_since', T0 - 7200);
  store.setMeta(db, 'watermark', T0);
  const plain = message('C0LARGE01', T0 + 100, 'UADA', 'without a mention in the large channel');
  const mentioning = message('C0LARGE01', T0 + 200, 'UADA', `with a mention <@${ME}>`);
  world.messages.push(plain, mentioning);
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, plain.ts), undefined);
  assert.equal(form(db, mentioning.ts), 'mention');
  const fetches = world.calls.filter((a) => a.method === 'conversations.history' && a.params.channel === 'C0LARGE01');
  assert.ok(fetches.length <= 1, 'at most the single fetch of the relevant message');
  assert.ok(fetches.every((a) => Number(a.params.oldest) > Number(plain.ts)), 'no history fetch that would include the irrelevant message');
});

test('dropped live while the size was unknown: stored once the check says small', async () => {
  const clock = fakeClock(T0 + 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  channel(world, SMALL);
  store.upsertChannel(db, { id: SMALL, type: 'channel' }); // row without attributes: size unknown
  store.setMeta(db, 'small_since', T0 - 7200);
  store.setMeta(db, 'watermark', T0);
  const m = message(SMALL, T0 + 300, 'UADA', 'dropped live because the size was unknown');
  world.messages.push(m);
  handleMessage(db, ctx, { type: 'message', channel_type: 'channel', ...m });
  assert.equal(text(db, m.ts), undefined, 'not stored live');
  await run(world, db, ctx, config, clock);
  assert.equal(store.getChannel(db, SMALL).small, 1);
  assert.equal(form(db, m.ts), 'small');
});

test('a hit from a Slack Connect channel with 4 people is not stored as small', async () => {
  const clock = fakeClock(T0 + 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  channel(world, 'C0EXT0001', { extShared: true });
  store.setMeta(db, 'small_since', T0 - 7200);
  store.setMeta(db, 'watermark', T0);
  const m = message('C0EXT0001', T0 + 300, 'UADA', 'comes from a shared channel');
  world.messages.push(m);
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, m.ts), undefined);
  assert.equal(store.getChannel(db, 'C0EXT0001').ext_shared, 1);
  assert.notEqual(store.getChannel(db, 'C0EXT0001').small, 1);
});

test('a mention between watermark and activation in a small channel is fetched, a message without a mention is not', async () => {
  const clock = fakeClock(T0 + 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  channel(world, SMALL);
  known(db, clock, SMALL, { small: 1 });
  store.setMeta(db, 'small_since', T0 + 500);
  store.setMeta(db, 'watermark', T0);
  const mention = message(SMALL, T0 + 100, 'UADA', `please check <@${ME}>`);
  const plain = message(SMALL, T0 + 110, 'UBRUNO', 'just for your information');
  world.messages.push(mention, plain);
  await run(world, db, ctx, config, clock);
  assert.equal(form(db, mention.ts), 'mention');
  assert.equal(text(db, plain.ts), undefined);
});
