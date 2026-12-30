/**
 * Catch-up at scale: call budget, follow-up runs, order of work, and days with more hits than the search can read.
 * 40 DMs after 3 hours down arrive without loss within 45 minutes (follow-up run immediately, one WARN line), up to 25
 * conversations within 30 minutes. A mention from the middle of a day with more than 20 000 hits is stored; deletions
 * and edits are detected even if the look-back is truncated. All texts and IDs are made up; the simulated clock and the
 * fake Slack recreate the rate limit.
 */

const test = require('node:test');
const { afterEach } = test;
const assert = require('node:assert/strict');
const path = require('node:path');

const store = require('../lib/db');
const { tempDir } = require('./helpers/temp');
const enrich = require('../lib/enrich');
const { createLive } = require('../lib/live');
const { catchUp, startCatchUp } = require('../lib/catchup');
const { findHits } = require('../lib/search');
const { handleMessage } = require('../daemon');
const backlog = require('../lib/backlog');
const { fakeClock, fakeWorld, ts, traffic, assertNoViolations } = require('./helpers/fake-slack');

const T0 = 1_765_000_000;
const DAY6 = 1_764_979_200; // 2025-12-06 00:00 UTC (T0 is on that day)
const DAY_S = 86_400;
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

/** Time of handling (minutes since the start) of the given texts, recorded when they are first stored. */
function observer(clock, texts) {
  const t0 = clock.now();
  const arrival = {};
  const handle = (d, c, ev) => {
    const r = handleMessage(d, c, ev);
    if (r && r.stored && ev.text && texts.includes(ev.text) && !(ev.text in arrival)) arrival[ev.text] = (clock.now() - t0) / 60000;
    return r;
  };
  return { handle, arrival, minutes: () => (clock.now() - t0) / 60000 };
}

function options(world, db, ctx, config, clock, { handle = handleMessage, errors = [], warn = [] } = {}) {
  return {
    client: world.client, db, handle, ctx, config, now: clock.now, sleep: clock.sleep, throttle: world.throttle,
    log: () => {}, logError: (m) => errors.push(m), logWarn: (m) => warn.push(m),
  };
}

/** A single run. */
function run(world, db, ctx, config, clock, extra = {}) {
  return catchUp(options(world, db, ctx, config, clock, extra));
}

/** Like the daemon: one trigger, follow-up runs start immediately; ends when the chain is finished. */
async function runChain(world, db, ctx, config, clock, extra = {}) {
  let runs = 0;
  const errors = extra.errors || [];
  const s = startCatchUp({
    run: () => { runs += 1; return catchUp(options(world, db, ctx, config, clock, extra)); },
    log: (m) => { errors.push(m); }, setIntervalFn: () => null, setTimeoutFn: () => {},
  });
  await s.first;
  return { runs };
}

const historyCalls = (world) => world.countCalls('conversations.history') + world.countCalls('conversations.replies');
const text = (db, t) => (db.prepare('SELECT text FROM messages WHERE ts = ?').get(t) || {}).text;
const watermark = (db) => Number(store.getMeta(db, 'watermark'));
const backlogCount = (db) => db.prepare("SELECT COUNT(*) n FROM meta WHERE key LIKE 'backlog:%'").get().n;
const dms = (world, n, lowerBound = 0) => [...world.conversations.values()].filter((c) => c.type === 'im' || c.type === 'mpim').slice(lowerBound, lowerBound + n);

function flood(world) { // one UTC day: 10 500 hits before the watermark, 20 000 after it; about the first 9 hours after it stay unread
  traffic(world, { channel: CHANNEL, from: DAY6, until: T0, perHour: 10_500 / ((T0 - DAY6) / 3600) });
  traffic(world, { channel: CHANNEL, from: T0, until: DAY6 + DAY_S, perHour: 20_000 / ((DAY6 + DAY_S - T0) / 3600) });
}
const DAY7_CLOCK = DAY6 + DAY_S + 2 * 3600; // two hours after midnight of the following day

afterEach(() => assertNoViolations()); // every call above the rate limit fails the test

// --- Budget, follow-up run, WARN ------------------------------

test('40 DMs after 3 hours down: none missing, the follow-up run starts immediately, all within 45 minutes, one WARN line with the backlog', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const conversations = dms(world, 40);
  conversations.forEach((c, i) => world.messages.push(message(c.id, T0 + 600 + i * 30, 'UADA', `dm ${i}`)));
  const b = observer(clock, conversations.map((_, i) => `dm ${i}`));
  const warn = [];
  const { runs } = await runChain(world, db, ctx, config, clock, { handle: b.handle, warn });
  assert.equal(conversations.length, 40);
  for (let i = 0; i < 40; i += 1) assert.ok(b.arrival[`dm ${i}`] !== undefined, `dm ${i} is missing`);
  assert.ok(Math.max(...Object.values(b.arrival)) <= 45, `last DM after ${Math.max(...Object.values(b.arrival))} minutes`);
  assert.ok(runs >= 2, 'the follow-up run did not wait for the full hour');
  assert.equal(warn.length, 1, `one WARN line, not ${warn.length}`);
  assert.match(warn[0], /backlog/);
  assert.match(warn[0], /\b15\b/, 'with the number of waiting conversations');
  assert.equal(backlogCount(db), 0, 'the backlog is worked off');
});

test('25 conversations with new messages after 3 hours down: in one run, within 30 minutes', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const conversations = dms(world, 25);
  conversations.forEach((c, i) => world.messages.push(message(c.id, T0 + 600 + i * 30, 'UADA', `dm ${i}`)));
  const b = observer(clock, conversations.map((_, i) => `dm ${i}`));
  await run(world, db, ctx, config, clock, { handle: b.handle });
  assert.equal(Object.keys(b.arrival).length, 25, 'all 25 are there after the first run');
  assert.ok(Math.max(...Object.values(b.arrival)) <= 30, `last one after ${Math.max(...Object.values(b.arrival))} minutes`);
  assert.equal(backlogCount(db), 0);
});

test('30 channels with one mention each arrive with the follow-up run within 35 minutes, without loss', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const channels = [...world.conversations.values()].filter((c) => c.type === 'channel').slice(0, 30);
  channels.forEach((c, i) => world.messages.push(message(c.id, T0 + 600 + i * 30, 'UADA', `question ${i} for <@${ME}>`)));
  const b = observer(clock, channels.map((_, i) => `question ${i} for <@${ME}>`));
  const warn = [];
  await runChain(world, db, ctx, config, clock, { handle: b.handle, warn });
  assert.equal(Object.keys(b.arrival).length, 30, 'no mention is missing');
  assert.ok(Math.max(...Object.values(b.arrival)) <= 35, `last one after ${Math.max(...Object.values(b.arrival))} minutes`);
  assert.equal(warn.length, 1);
});

// --- Order and merged windows ---------------------------------

test('an old edit within the look-back and 6 new mentions in the same channel do not hold up 10 DMs', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  traffic(world, { channel: CHANNEL, from: T0 - 22 * 3600, until: T0 + 3 * 3600, perHour: 30 });
  const old = message(CHANNEL, T0 - 20 * 3600, 'UADA', `please check <@${ME}>`);
  save(db, ctx, 'channel', old);
  world.messages.push({ ...old, text: `please do NOT check <@${ME}>`, edited: { user: 'UADA', ts: ts(T0 + 1000, 9) } });
  const texts = [];
  for (let i = 0; i < 6; i += 1) {
    const m = message(CHANNEL, T0 + 600 + i * 900, 'UADA', `new ${i} for <@${ME}>`);
    world.messages.push(m);
    texts.push(m.text);
  }
  dms(world, 10).forEach((c, i) => {
    world.messages.push(message(c.id, T0 + 700 + i * 60, 'UADA', `dm ${i}`));
    texts.push(`dm ${i}`);
  });
  const b = observer(clock, texts);
  await run(world, db, ctx, config, clock, { handle: b.handle });
  for (const t of texts) assert.ok(b.arrival[t] !== undefined && b.arrival[t] <= 30, `${t}: ${b.arrival[t]}`);
  assert.equal(text(db, old.ts), `please do NOT check <@${ME}>`, 'the old edit arrives as well');
});

test('8 mentions in a busy channel (400 per hour) arrive within 30 minutes, no merged window uses up the budget', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  traffic(world, { channel: CHANNEL, from: T0 - 2 * 3600, until: T0 + 3 * 3600, perHour: 400 });
  const texts = [];
  for (let i = 0; i < 8; i += 1) {
    const m = message(CHANNEL, T0 + 300 + i * 1200, 'UADA', `mention ${i} <@${ME}>`);
    world.messages.push(m);
    texts.push(m.text);
  }
  const b = observer(clock, texts);
  await run(world, db, ctx, config, clock, { handle: b.handle });
  for (const t of texts) assert.ok(b.arrival[t] !== undefined && b.arrival[t] <= 30, `${t}: ${b.arrival[t]}`);
  assert.ok(historyCalls(world) <= 10, `history calls ${historyCalls(world)}`);
});

// --- Open messages older than 24 hours ------------------------

test('300 open messages between 30 hours and 5 days old: edit and deletion are detected within 24 runs', async () => {
  const clock = fakeClock(T0);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0 - 3600);
  const targets = dms(world, 10);
  const all = [];
  for (let i = 0; i < 300; i += 1) {
    const m = message(targets[i % 10].id, T0 - 30 * 3600 - i * 1500, 'UADA', `please finish ${i}`);
    save(db, ctx, 'im', m);
    all.push(m);
    world.messages.push({ ...m });
  }
  const young = world.messages[0]; // the youngest (30 hours old)
  const middle = world.messages[250];
  young.text = 'please do NOT finish';
  young.edited = { user: 'UADA', ts: ts(T0 - 3600, 5) };
  middle.deleted = true;
  let detected = null;
  for (let num = 1; num <= 30 && detected === null; num += 1) {
    await run(world, db, ctx, config, clock);
    const changed = text(db, young.ts) === 'please do NOT finish';
    const deleted = db.prepare('SELECT deleted g FROM messages WHERE ts = ?').get(middle.ts).g === 1;
    if (changed && deleted) detected = num;
    await clock.sleep(3600_000);
  }
  assert.ok(detected !== null && detected <= 24, `both detected after ${detected} runs (at most 24)`);
  assert.equal(world.violations.length, 0);
});

test('an open message older than 24 hours is checked again after 24 hours, a second edit arrives', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const old = message(DM, T0 - 30 * 3600, 'UADA', 'please approve');
  save(db, ctx, 'im', old);
  const inSlack = { ...old, text: 'please do NOT approve', edited: { user: 'UADA', ts: ts(T0 + 200, 7) } };
  world.messages.push(inSlack);
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, old.ts), 'please do NOT approve', 'first check');
  await clock.sleep(25 * 3600_000);
  inSlack.text = 'please approve after all';
  inSlack.edited = { user: 'UADA', ts: ts(clock.sec() - 600, 8) };
  for (let h = 0; h < 3; h += 1) {
    await run(world, db, ctx, config, clock);
    await clock.sleep(3600_000);
  }
  assert.equal(text(db, old.ts), 'please approve after all', 'the second check after more than 24 hours found the second edit');
});

// --- One-on-one check and member events -----------------------

test('a member event during a running one-on-one check does not take over its outdated result', async () => {
  const clock = fakeClock(T0 + 3600);
  const world = fakeWorld(clock);
  const { db, ctx } = newStore();
  const changing = 'C0CHANGING';
  world.conversations.set(changing, { id: changing, type: 'channel', name: 'w', members: [ME, 'UADA', 'UBRUNO'] });
  const real = world.client.conversations.members;
  let first = true;
  let release;
  const hold = new Promise((r) => { release = r; });
  world.client.conversations.members = async (p) => {
    if (p.channel !== changing) return real(p);
    const reply = await real(p); // the first request still sees Bruno
    if (first) {
      first = false;
      await hold; // the check hangs while Bruno leaves
    }
    return reply;
  };
  const deps = { client: world.client, db, throttle: world.throttle, me: ME, now: clock.now, log: () => {} };
  const live = createLive({ db, ctx, deps, handle: handleMessage, log: () => {} });
  const ongoing = enrich.checkOneOnOne(deps, changing);
  await new Promise((r) => setImmediate(r));
  world.conversations.get(changing).members.pop(); // Bruno leaves the channel
  const event = live.onMember({ type: 'member_left_channel', channel: changing, user: 'UBRUNO' });
  await new Promise((r) => setImmediate(r));
  release();
  await Promise.all([ongoing, event]);
  assert.equal(store.getChannel(db, changing).one_on_one, 1, 'after the event the channel is one-on-one');
});

// --- The watermark never jumps over unread messages -----------

/** Relevant messages (DMs, mentions) below the watermark that are neither stored nor covered by a backlog. */
function openBelowWatermark(db, world, limit) {
  const pending = [];
  for (const m of world.messages) {
    if (m.deleted || m.user === 'UBRUNO' || Number(m.ts) > limit) continue;
    if (text(db, m.ts) !== undefined) continue;
    const s = backlog.loadAll(db).get(m.channel);
    if (s && backlog.covered(s.items, Number(m.ts), m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : null)) continue;
    pending.push(m.text);
  }
  return pending;
}

test('after every run, everything below the watermark is stored or in the backlog, also after a flood with an unread middle', async () => {
  const clock = fakeClock(DAY7_CLOCK);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  flood(world);
  world.messages.push(
    message('D0000004', T0 + 100, 'UADA', 'dm at the very start'),
    message('D0000008', T0 + 3540, 'UADA', 'dm in the unread middle'),
    message('D0000012', T0 + 5 * 3600, 'UADA', 'dm later in the middle'),
    message(CHANNEL2, T0 + 3600, 'UADA', `mention in the middle <@${ME}>`),
    message(DM, DAY6 + DAY_S + 600, 'UADA', 'dm after the flood'),
  );
  for (let i = 0; i < 3; i += 1) {
    await run(world, db, ctx, config, clock);
    assert.deepEqual(openBelowWatermark(db, world, watermark(db)), [], `run ${i + 1}: something below the watermark is missing`);
    await clock.sleep(3600_000);
  }
});

test('the search returned everything below `until` completely, even with an exhausted search budget', async () => {
  const clock = fakeClock(DAY6 + 6 * DAY_S + 12 * 3600);
  const world = fakeWorld(clock);
  world.limitCalls(5000);
  const since = DAY6 + 1800;
  for (let day = 0; day < 6; day += 1) {
    traffic(world, { channel: CHANNEL2, from: DAY6 + day * DAY_S, until: DAY6 + (day + 1) * DAY_S, perHour: 9_900 / 24 });
  }
  traffic(world, { channel: CHANNEL2, from: DAY6 + 6 * DAY_S, until: DAY6 + 6 * DAY_S + 6 * 3600, perHour: 4_000 / 6 });
  const r = await findHits({ client: world.client, throttle: world.throttle, me: ME }, since, clock.sec());
  assert.deepEqual(r.gaps, [], 'no period is unreadable, only the budget is used up');
  assert.ok(Number.isFinite(r.until), 'the budget did not reach the newest hits');
  const delivered = new Set(r.hits.map((t) => t.ts));
  const missing = world.messages.filter((m) => Number(m.ts) >= since && Number(m.ts) <= r.until && !delivered.has(m.ts));
  assert.equal(missing.length, 0, `${missing.length} hits below the limit are missing`);
  assert.ok(r.until > DAY6 + 2 * DAY_S, 'the limit has advanced over the days that were read');
  assert.ok(world.messages.some((m) => Number(m.ts) > r.until), 'the limit lies before the end (control: something is unread)');
});

test('if the budget covers only part of the ascending search, the limit is the last hit that was read', async () => {
  const clock = fakeClock(DAY6 + 3 * DAY_S + 3600);
  const world = fakeWorld(clock);
  world.limitCalls(5000);
  const since = DAY6 + 1800;
  traffic(world, { channel: CHANNEL2, from: DAY6, until: DAY6 + DAY_S, perHour: 9_900 / 24 });
  traffic(world, { channel: CHANNEL2, from: DAY6 + DAY_S, until: DAY6 + 2 * DAY_S, perHour: 9_900 / 24 });
  traffic(world, { channel: CHANNEL2, from: DAY6 + 2 * DAY_S, until: DAY6 + 3 * DAY_S, perHour: 10_500 / 24 });
  const r = await findHits({ client: world.client, throttle: world.throttle, me: ME }, since, clock.sec());
  assert.deepEqual(r.gaps, []);
  assert.ok(Number.isFinite(r.until) && r.until > DAY6 + 2 * DAY_S, 'the limit lies within the third day');
  const delivered = new Set(r.hits.map((t) => t.ts));
  const missing = world.messages.filter((m) => Number(m.ts) >= since && Number(m.ts) <= r.until && !delivered.has(m.ts));
  assert.equal(missing.length, 0, `${missing.length} hits below the limit are missing`);
  assert.ok(world.messages.some((m) => Number(m.ts) > r.until && !delivered.has(m.ts)), 'there is still something unread above it (control)');
});

// --- Conversation errors are logged as ERROR ------------------

test('an unreachable conversation is logged as an ERROR (fetch and deletion check), not just as a hint', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.messages.push(message('D0000004', T0 + 100, 'UADA', 'dm in an unreachable conversation'));
  world.channelErrors.set('D0000004', 'channel_not_found');
  const old = message('D0000008', T0 - 30 * 3600, 'UADA', 'old open one');
  save(db, ctx, 'im', old);
  world.messages.push({ ...old });
  world.channelErrors.set('D0000008', 'not_in_channel');
  const errors = [];
  await run(world, db, ctx, config, clock, { errors });
  assert.ok(errors.some((m) => m.includes('D0000004') && /channel_not_found/.test(m)), `fetch: ${errors.join('|')}`);
  assert.ok(errors.some((m) => m.includes('D0000008') && /not_in_channel/.test(m)), `check: ${errors.join('|')}`);
  assert.ok(!errors.some((m) => /dm in an|old open one/.test(m)), 'without message text');
});

// --- Mentions from the middle of a day with more than 20 000 hits ---

test('a mention in a normal channel from the middle of a day with more than 20 000 hits is stored', async () => {
  const clock = fakeClock(DAY7_CLOCK);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  flood(world);
  const middle = message(CHANNEL2, T0 + 3600, 'UBRUNO', `can you check this <@${ME}>`);
  const plain = message(CHANNEL2, T0 + 3700, 'UBRUNO', 'unrelated noise in the middle');
  world.messages.push(middle, plain);
  const errors = [];
  await run(world, db, ctx, config, clock, { errors });
  assert.equal(text(db, middle.ts), `can you check this <@${ME}>`, 'the mention comes from the separate search');
  assert.equal(text(db, plain.ts), undefined, 'unrelated noise stays out');
  assert.ok(errors.some((m) => /cannot read/.test(m)), 'the limit is still logged');
  const mention = world.calls.filter((a) => a.method === 'search.messages' && /<@UME>/.test(a.params.query || ''));
  assert.ok(mention.length >= 1 && mention.length <= 10, `search calls for mentions: ${mention.length}`);
});

// --- Truncated 24-hour look-back ------------------------------

test('with a truncated 24-hour look-back, deletion and edit are detected in the follow-up run', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  traffic(world, { channel: CHANNEL, from: T0 - 2 * 3600, until: T0 + 3 * 3600, perHour: 10_500 / 5 }); // the newest 10 000 do not reach back beyond T0
  const gone = message(DM, T0 - 5 * 3600, 'UADA', 'please pay');
  const changed = message('D0000004', T0 - 6 * 3600, 'UADA', 'please approve');
  save(db, ctx, 'im', gone);
  save(db, ctx, 'im', changed);
  world.messages.push({ ...gone, deleted: true }, { ...changed, text: 'please do NOT approve', edited: { user: 'UADA', ts: ts(T0 + 100, 3) } });
  for (let i = 0; i < 2; i += 1) {
    await run(world, db, ctx, config, clock);
    await clock.sleep(3600_000);
  }
  assert.ok(world.countCalls('search.messages') >= 100, 'control: the first search ran over 100 pages, the look-back is truncated');
  assert.equal(db.prepare('SELECT deleted g FROM messages WHERE ts = ?').get(gone.ts).g, 1, 'the deletion is detected');
  assert.equal(text(db, changed.ts), 'please do NOT approve', 'the edit is detected');
});

// --- Order after a flood --------------------------------------

function seedNew(world) {
  const dm = message('D0000008', DAY6 + DAY_S + 900, 'UADA', 'new dm after the flood');
  const mention = message(CHANNEL2, DAY6 + DAY_S + 1200, 'UBRUNO', `new mention <@${ME}>`);
  const wl = message(WATCH, DAY6 + DAY_S + 1500, 'UBRUNO', 'new watchlist message');
  world.messages.push(dm, mention, wl);
  return [dm.text, mention.text, wl.text];
}

test('after a flood, new messages from the readable part of the following day arrive in the first run, before the 60 gap windows', async () => {
  const clock = fakeClock(DAY7_CLOCK);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  flood(world);
  const middle = message('D0000004', T0 + 3600, 'UADA', 'dm in the unread middle');
  world.messages.push(middle);
  const texts = seedNew(world);
  const b = observer(clock, [...texts, middle.text]);
  await run(world, db, ctx, config, clock, { handle: b.handle });
  for (const t of texts) assert.ok(b.arrival[t] !== undefined && b.arrival[t] <= 30, `${t}: ${b.arrival[t]}`);
  const warn = [];
  await runChain(world, db, ctx, config, clock, { handle: b.handle, warn });
  assert.equal(text(db, middle.ts), 'dm in the unread middle', 'the middle arrives with the follow-up runs');
  assert.equal(backlogCount(db), 0);
});

/** Known messages (one per 60 seconds before the watermark); returns the last one as parent for a reply. */
function seedKnown(world, db, ctx, { channel, type, user, count }) {
  let last;
  for (let i = 0; i < count; i += 1) {
    last = message(channel, T0 - 3600 - i * 60, user, `known ${channel} ${i}`);
    save(db, ctx, type, last);
    world.messages.push(last);
  }
  return last;
}

test('150 known DM messages do not put 150 thread windows before new messages; the reply from the middle arrives anyway', async () => {
  const clock = fakeClock(DAY7_CLOCK);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(20_000);
  flood(world);
  const parent = seedKnown(world, db, ctx, { channel: 'D0000004', type: 'im', user: 'UADA', count: 150 });
  const reply = message('D0000004', T0 + 1800, 'UADA', 'reply from the middle to a known message', { thread_ts: parent.ts });
  world.messages.push(reply);
  const texts = seedNew(world);
  const b = observer(clock, texts);
  await run(world, db, ctx, config, clock, { handle: b.handle });
  for (const t of texts) assert.ok(b.arrival[t] !== undefined && b.arrival[t] <= 30, `${t}: ${b.arrival[t]}`);
  await runChain(world, db, ctx, config, clock);
  assert.equal(text(db, reply.ts), 'reply from the middle to a known message', 'nothing is lost');
  assert.equal(backlogCount(db), 0);
});

test('150 known watchlist messages do not displace new messages', async () => {
  const clock = fakeClock(DAY7_CLOCK);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(20_000);
  flood(world);
  const parent = seedKnown(world, db, ctx, { channel: WATCH, type: 'channel', user: 'UBRUNO', count: 150 });
  const reply = message(WATCH, T0 + 1800, 'UBRUNO', 'first reply in the middle to a watchlist message', { thread_ts: parent.ts });
  world.messages.push(reply);
  const texts = seedNew(world);
  const b = observer(clock, texts);
  await run(world, db, ctx, config, clock, { handle: b.handle });
  for (const t of texts) assert.ok(b.arrival[t] !== undefined && b.arrival[t] <= 30, `${t}: ${b.arrival[t]}`);
  await runChain(world, db, ctx, config, clock);
  assert.equal(text(db, reply.ts), 'first reply in the middle to a watchlist message');
});

// --- Flag and end of a gap window -----------------------------

test('when merging and uniting, the gap flag applies only to the part that is the gap, not to the whole window', () => {
  const free = { t: 'v', from: 100, until: 200 };
  const gap = { t: 'v', from: 150, until: 300, gap: true, gapFrom: 150, gapUntil: 300 };
  for (const r of [backlog.merge([free, gap])[0], backlog.merge([gap, free])[0], backlog.unite([free, gap])[0]]) {
    assert.equal(r.gap, true);
    assert.equal(r.from, 100);
    assert.equal(r.gapFrom, 150, 'the gap part starts at 150, not at 100');
    assert.equal(r.gapUntil, 300);
  }
  assert.equal(backlog.merge([free, { ...free, from: 50 }])[0].gapFrom, undefined, 'no flag without a gap');
});

test('parents with replies in the free part of a merged window get no thread window, those inside the gap do', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0 + 2 * 3600);
  const free = message(DM, T0 + 1000, 'UADA', 'parent in the free part');
  const inside = message(DM, T0 + 4000, 'UADA', 'parent in the gap');
  const a1 = message(DM, T0 + 1100, 'UADA', 'free reply', { thread_ts: free.ts });
  const a2 = message(DM, T0 + 4100, 'UADA', 'gap reply', { thread_ts: inside.ts });
  world.messages.push(free, inside, a1, a2);
  for (const m of [free, inside, a1, a2]) world.unindexed.add(`${m.channel}|${m.ts}`); // the search returns nothing: only the backlog counts
  backlog.save(db, DM, 'im', [
    { t: 'v', from: T0, until: T0 + 7200 },
    { t: 'v', from: T0 + 3600, until: T0 + 5400, gap: true, gapFrom: T0 + 3600, gapUntil: T0 + 5400 },
  ]);
  await run(world, db, ctx, config, clock);
  const callsFor = (e) => world.calls.filter((a) => a.method === 'conversations.replies' && a.params.ts === e.ts).length;
  assert.equal(callsFor(free), 0, 'no thread window for parents outside the gap');
  assert.ok(callsFor(inside) >= 1, 'parents inside the gap get one');
  assert.equal(text(db, a2.ts), 'gap reply');
});

test('the thread window for a parent from the gap ends at the end of the gap, it is not open', async () => {
  const clock = fakeClock(DAY7_CLOCK);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  flood(world);
  const parent = message('D0000004', T0 + 600, 'UADA', 'parent in the middle');
  const reply = message('D0000004', T0 + 900, 'UADA', 'reply in the middle', { thread_ts: parent.ts });
  world.messages.push(parent, reply);
  await runChain(world, db, ctx, config, clock);
  assert.equal(text(db, reply.ts), 'reply in the middle');
  const fetches = world.calls.filter((a) => a.method === 'conversations.replies' && a.params.ts === parent.ts);
  assert.ok(fetches.length >= 1);
  for (const a of fetches) assert.ok(a.params.latest !== undefined, 'the window has an end');
});

// --- Wording of the gap message -------------------------------

test('the gap message names the 30-day limit for known (own) threads, too', async () => {
  const clock = fakeClock(DAY7_CLOCK);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  flood(world);
  const errors = [];
  await run(world, db, ctx, config, clock, { errors });
  const m = errors.find((x) => /cannot read/.test(x));
  assert.ok(m, 'the message is in the log');
  assert.match(m, /own thread[^;]*30 days/, 'the limit also applies to known threads');
  assert.ok(!/message text/.test(m));
});

// --- Conversation list ----------------------------------------

test('a permanent error of conversations.list does not hold up the rest of the run: deletion check and backlogs run, the watermark stays', async () => {
  const clock = fakeClock(DAY7_CLOCK);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  flood(world);
  const gone = message('D0000004', T0 - 30 * 3600, 'UADA', 'open message, deleted in slack');
  save(db, ctx, 'im', gone);
  world.messages.push({ ...gone, deleted: true });
  world.failOn('conversations.list');
  const errors = [];
  await assert.rejects(() => run(world, db, ctx, config, clock, { errors }), 'the error stays visible');
  assert.equal(db.prepare('SELECT deleted g FROM messages WHERE ts = ?').get(gone.ts).g, 1, 'the deletion check ran anyway');
  assert.equal(watermark(db), T0, 'the watermark stays before the gap');
});

test('a conversation list with an ever-repeating cursor stops, recorded by the fake and below the rate limit', async () => {
  const clock = fakeClock(DAY7_CLOCK);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  flood(world);
  world.cycleList(['immer-derselbe']);
  await assert.rejects(() => run(world, db, ctx, config, clock), /does not end/);
  assert.equal(world.countCalls('conversations.list'), 2, 'the same cursor a second time: stop');
  assert.equal(watermark(db), T0);
  assert.equal(world.violations.length, 0);
});

test('a cursor cycle (a, b, a, ...) of the conversation list stops at the first repeated cursor, not only after 50 pages', async () => {
  const clock = fakeClock(DAY7_CLOCK);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  flood(world);
  world.cycleList(['a', 'b']);
  await assert.rejects(() => run(world, db, ctx, config, clock), /does not end/);
  assert.ok(world.countCalls('conversations.list') <= 4, `calls ${world.countCalls('conversations.list')}`);
  assert.equal(watermark(db), T0);
});

// --- Replies before mentions, page limit, truncated mention search ---

test('your thread reply before a mention that is found for the first time is not lost (channel without a stored message)', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  // The parent lies before the watermark and gets its mention during the outage; the reply comes after it.
  const parent = message(CHANNEL, T0 - 2 * 3600, 'UADA', `can you check this, <@${ME}>`);
  const reply = message(CHANNEL, T0 + 3600, ME, 'on it', { thread_ts: parent.ts });
  world.messages.push(parent, reply);
  await runChain(world, db, ctx, config, clock);
  assert.equal(text(db, parent.ts), `can you check this, <@${ME}>`, 'the mention is stored');
  assert.equal(text(db, reply.ts), 'on it', 'your own reply is stored');
  assert.equal(store.getMeta(db, `discarded:${CHANNEL}|${reply.ts}`), null, 'the reply was not stamped as discarded');
});

test('the same in a watchlist channel (everything counts): mention before the watermark, reply after it', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const parent = message(WATCH, T0 - 2 * 3600, 'UADA', `please have a look <@${ME}>`);
  const reply = message(WATCH, T0 + 3600, ME, 'having a look', { thread_ts: parent.ts });
  world.messages.push(parent, reply);
  await runChain(world, db, ctx, config, clock);
  assert.equal(text(db, parent.ts), `please have a look <@${ME}>`);
  assert.equal(text(db, reply.ts), 'having a look', 'your own reply is stored');
  assert.equal(store.getMeta(db, `discarded:${WATCH}|${reply.ts}`), null);
});

test('if a window ends at the page limit, the next run follows immediately, with one WARN line about the backlog', async () => {
  const all = [];
  for (let i = 0; i < 400; i += 1) all.push(message(DM, T0 + 60 + i * 25, 'UADA', `long ${i}`));
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.messages.push(...all);
  const b = observer(clock, all.map((m) => m.text));
  const warn = [];
  const first = await run(world, db, ctx, config, clock, { handle: b.handle, warn });
  assert.equal(Object.keys(b.arrival).length, 300, 'one run fetches 20 pages of 15 messages');
  assert.equal(first.continueNow, true, 'the follow-up run should start immediately');
  assert.equal(warn.length, 1, `one WARN line, not ${warn.length}`);
  assert.match(warn[0], /backlog/);
  assert.match(warn[0], /next run starts immediately/);
});

test('400 messages in one DM after 3 hours down: follow-up run immediately, none missing, within 45 minutes', async () => {
  const all = [];
  for (let i = 0; i < 400; i += 1) all.push(message(DM, T0 + 60 + i * 25, 'UADA', `long ${i}`));
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.messages.push(...all);
  const b = observer(clock, all.map((m) => m.text));
  const { runs } = await runChain(world, db, ctx, config, clock, { handle: b.handle });
  assert.equal(Object.keys(b.arrival).length, 400, 'all 400 are there');
  assert.ok(runs >= 2, 'a second run followed immediately');
  assert.ok(b.minutes() <= 45, `after ${b.minutes()} minutes`);
  assert.equal(backlogCount(db), 0);
});

test('a truncated mention search is logged as one WARN line with the number', async () => {
  const clock = fakeClock(DAY7_CLOCK);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.limitCalls(5000);
  flood(world);
  for (let i = 0; i < 3100; i += 1) world.messages.push(message(CHANNEL2, T0 + 100 + i * 4, 'UBRUNO', `please <@${ME}> ${i}`));
  const warn = [];
  await run(world, db, ctx, config, clock, { warn });
  const rows = warn.filter((m) => /mention search/.test(m));
  assert.equal(rows.length, 1, `one WARN line, not ${rows.length}`);
  assert.match(rows[0], /3000/, 'with the number of hits read');
});

// --- Backlog entries without the end of the gap ---------------

test('a gap window without gapUntil fetches thread replies with an open end, not just up to the edge of a piece', async () => {
  assert.equal(backlog.gapEnd({ t: 'v', from: 100, until: 200, gap: true }), null, 'without gapUntil the end of the gap is unknown');
  assert.equal(backlog.gapEnd({ t: 'v', from: 100, until: 200, gap: true, gapFrom: 100, gapUntil: 300 }), 300);
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0 + 2 * 3600);
  const parent = message(DM, T0 + 1000, 'UADA', 'parent in the old backlog', { reply_count: 1 });
  const late = message(DM, T0 + 5000, 'UADA', 'reply after the edge of the piece', { thread_ts: parent.ts });
  world.messages.push(parent, late);
  for (const m of [parent, late]) world.unindexed.add(`${m.channel}|${m.ts}`); // the search returns nothing: only the backlog counts
  backlog.save(db, DM, 'im', [{ t: 'v', from: T0, until: T0 + 3600, gap: true }]); // form without gapFrom/gapUntil, until = edge of a piece
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, late.ts), 'reply after the edge of the piece');
});
