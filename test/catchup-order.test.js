/**
 * Catch-up loses no message, whatever the order in which the units run. Your own messages are stored right away, so are
 * replies from others in your threads, and a message you replied to counts as answered even if it is fetched after your
 * reply. Budget and rate limit at scale are covered in catchup-budget.test.js. All texts and IDs are made up.
 */

const test = require('node:test');
const { afterEach } = test;
const assert = require('node:assert/strict');
const path = require('node:path');

const store = require('../lib/db');
const backlog = require('../lib/backlog');
const { tempDir } = require('./helpers/temp');
const { catchUp } = require('../lib/catchup');
const { splitPlans, RANK } = require('../lib/units');
const { handleMessage } = require('../daemon');
const { fakeClock, fakeWorld, ts, traffic, assertNoViolations } = require('./helpers/fake-slack');

const T0 = 1_765_000_000;
const ME = 'UME';
const DM = 'D0000000';
const CHANNEL = 'C0000003';

afterEach(() => assertNoViolations()); // every call above the rate limit fails the test

let counter = 0;
function message(channel, sec, user, text, extra = {}) {
  counter += 1;
  return { channel, ts: ts(sec, counter), user, text, ...extra };
}

/** Store, Slack and clock; watermark at T0, the run starts three hours later. */
function setup() {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  store.setMeta(db, 'me', ME);
  store.setMeta(db, 'watermark', T0);
  const capture = { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: ['C0000007'] };
  const ctx = { me: ME, capture, isOwnThread: (c, t) => store.isOwnThread(db, c, t) };
  const errors = [];
  const run = (handle = handleMessage) => catchUp({
    client: world.client, db, handle, ctx, config: { capture }, now: clock.now, sleep: clock.sleep, throttle: world.throttle,
    log: () => {}, logError: (m) => errors.push(m), logWarn: () => {},
  });
  const row = (m) => db.prepare('SELECT text, status FROM messages WHERE channel = ? AND ts = ?').get(m.channel, m.ts) || {};
  const discarded = (m) => store.getMeta(db, `discarded:${m.channel}|${m.ts}`);
  return { clock, world, db, ctx, run, row, discarded, errors };
}

/** The single fetch of exactly this message fails once (temporary, not an error for all conversations). */
function failOnce(world, method, matches) {
  const real = world.client.conversations[method];
  let pending = true;
  world.client.conversations[method] = (p) => {
    if (pending && matches(p)) {
      pending = false;
      return Promise.reject(Object.assign(new Error('simulated_error'), { data: { error: 'simulated_error' } }));
    }
    return real(p);
  };
}

// --- Your message after an older mention ----------------------

/** Mention before the watermark, not stored yet (for example a delayed search index), plus your message after it. */
async function ownAfterMention({ imThread = false, mentionThread = false } = {}) {
  const a = setup();
  let mention;
  let own;
  if (mentionThread) {
    mention = message(CHANNEL, T0 - 2 * 3600, 'UADA', `question for <@${ME}>`);
    own = message(CHANNEL, T0 + 600, ME, 'my reply', { thread_ts: mention.ts });
    a.world.messages.push(mention, own);
  } else if (imThread) {
    const foreign = message(CHANNEL, T0 - 3 * 3600, 'UBRUNO', 'topic');
    mention = message(CHANNEL, T0 - 2 * 3600, 'UADA', `question for <@${ME}>`, { thread_ts: foreign.ts });
    own = message(CHANNEL, T0 + 600, ME, 'my reply', { thread_ts: foreign.ts });
    a.world.messages.push(foreign, mention, own);
  } else {
    mention = message(CHANNEL, T0 - 2 * 3600, 'UADA', `question for <@${ME}>`);
    own = message(CHANNEL, T0 + 600, ME, 'my reply');
    a.world.messages.push(mention, own);
  }
  await a.run();
  return { ...a, mention, own };
}

test('your channel message after an older, unstored mention is stored, not discarded', async () => {
  const { row, discarded, mention, own } = await ownAfterMention();
  assert.equal(row(mention).text, `question for <@${ME}>`);
  assert.equal(row(own).text, 'my reply', 'your own message is stored in the first run');
  assert.equal(discarded(own), null, 'no stamp that blocks every new fetch');
});

test('mention as a reply in a foreign thread, your reply in the same thread: stored, and the mention counts as answered', async () => {
  const { row, discarded, mention, own } = await ownAfterMention({ imThread: true });
  assert.equal(row(mention).text, `question for <@${ME}>`);
  assert.equal(row(own).text, 'my reply', 'your own reply in the thread is stored');
  assert.equal(discarded(own), null);
  assert.equal(row(mention).status, 'done', 'the mention is answered');
});

test('control: your reply in the thread of the mention itself: both stored, answered', async () => {
  const { row, mention, own } = await ownAfterMention({ mentionThread: true });
  assert.equal(row(mention).text, `question for <@${ME}>`);
  assert.equal(row(own).text, 'my reply');
  assert.equal(row(mention).status, 'done');
});

// --- Replies from others in threads you wrote in --------------

for (const [form, K] of [['channel', CHANNEL], ['private channel', 'G0000002']]) {
  test(`a reply from somebody else in a foreign thread you replied to after the watermark is stored, also with an older unstored mention (${form})`, async () => {
    const { world, run, row, discarded } = setup();
    const mention = message(K, T0 - 2 * 3600, 'UADA', `question for <@${ME}>`);
    const parent = message(K, T0 + 100, 'UBRUNO', 'topic from bruno');
    const own = message(K, T0 + 600, ME, 'my reply', { thread_ts: parent.ts });
    const third = message(K, T0 + 700, 'UCLEO', 'reply from cleo', { thread_ts: parent.ts });
    world.messages.push(mention, parent, own, third);
    await run();
    assert.equal(row(third).text, 'reply from cleo', 'the reply from somebody else in the thread you wrote in is stored');
    assert.equal(discarded(third), null, 'no stamp that blocks the fetch');
    assert.equal(row(own).text, 'my reply');
    assert.equal(row(mention).text, `question for <@${ME}>`);
  });
}

/** Your top-level message after the watermark, a reply from somebody else in its thread; optionally an older mention. */
async function ownWithReply({ olderMention, mentioned }) {
  const a = setup();
  const mention = message(CHANNEL, T0 - 2 * 3600, 'UADA', `question for <@${ME}>`);
  const own = message(CHANNEL, T0 + 600, ME, 'my top-level message');
  const reply = message(CHANNEL, T0 + 700, 'UADA', mentioned ? `reply to <@${ME}>` : 'reply without a mention', { thread_ts: own.ts });
  if (olderMention) a.world.messages.push(mention);
  a.world.messages.push(own, reply);
  await a.run();
  return { ...a, mention, own, reply };
}

for (const mentioned of [true, false]) {
  test(`your top-level message with a later reply ${mentioned ? 'with' : 'without'} a mention, and an older unstored mention before it: all three stored`, async () => {
    const { row, discarded, mention, own, reply } = await ownWithReply({ olderMention: true, mentioned });
    assert.equal(row(own).text, 'my top-level message', 'your own top-level message is stored');
    assert.equal(discarded(own), null);
    assert.equal(row(reply).text, mentioned ? `reply to <@${ME}>` : 'reply without a mention');
    assert.equal(row(mention).text, `question for <@${ME}>`);
  });
}

test('without an older mention, your top-level message before the reply is stored as well', async () => {
  const { row, discarded, own, reply } = await ownWithReply({ olderMention: false, mentioned: true });
  assert.equal(row(reply).text, `reply to <@${ME}>`);
  assert.equal(row(own).text, 'my top-level message');
  assert.equal(discarded(own), null);
});

/** As after a day with more than 20 000 hits: `count` threads of your own as known-thread windows in the backlog (last rank). */
function knownThreads({ world, db }, count) {
  const oldOnes = [];
  for (let i = 0; i < count; i += 1) {
    const x = message(CHANNEL, T0 - 20 * 3600 + i * 60, ME, `own thread ${i}`);
    oldOnes.push(x);
    world.messages.push(x);
    store.touchThread(db, CHANNEL, x.ts, x.ts);
  }
  backlog.save(db, CHANNEL, 'channel', oldOnes.map((x) => ({ t: 't', ts: x.ts, from: T0 - 3600, until: T0, known: true })));
  return oldOnes;
}

test('mention after the watermark, your reply in its thread, plus 22 known-thread windows: both stored in the first run, less than a minute apart', async () => {
  const a = setup();
  knownThreads(a, 22);
  const mention = message(CHANNEL, T0 + 100, 'UADA', `question for <@${ME}>`);
  const own = message(CHANNEL, T0 + 600, ME, 'my reply', { thread_ts: mention.ts });
  a.world.messages.push(mention, own);
  const time = {};
  await a.run((d, c, ev) => {
    const r = handleMessage(d, c, ev);
    if (r.stored && !(ev.ts in time)) time[ev.ts] = a.clock.now();
    return r;
  });
  assert.equal(a.row(own).text, 'my reply', 'your own reply is stored in the first run');
  assert.equal(a.row(mention).status, 'done', 'the mention is answered after the first run');
  assert.ok(time[own.ts] - time[mention.ts] < 60_000,
    `the mention stood unanswered for ${(time[own.ts] - time[mention.ts]) / 60_000} minutes while the known threads ran`);
});

test('known-thread windows and a mention whose fetch fails once: your reply is not discarded, the next run stores both and the mention is answered', async () => {
  const a = setup();
  knownThreads(a, 3); // few: the budget is enough for everything, your reply is fetched in the first run
  const mention = message(CHANNEL, T0 + 100, 'UADA', `question for <@${ME}>`);
  const own = message(CHANNEL, T0 + 600, ME, 'my reply', { thread_ts: mention.ts });
  a.world.messages.push(mention, own);
  failOnce(a.world, 'history', (p) => p.oldest === mention.ts && p.latest === mention.ts);
  await a.run();
  assert.equal(a.discarded(own), null, 'no stamp while the fetch of the mention is outstanding');
  assert.ok(a.errors.some((m) => /fetch failed/.test(m)), 'the fetch error is in the log');
  await a.clock.sleep(3600_000);
  await a.run();
  assert.equal(a.row(mention).text, `question for <@${ME}>`);
  assert.equal(a.row(own).text, 'my reply', 'your own reply is stored in the next run');
  assert.equal(a.row(mention).status, 'done', 'the mention does not stay open forever');
});

test('DM: if fetching the gap with an older message fails, your later reply is not discarded; afterwards the older one is answered', async () => {
  const a = setup();
  const older = message(DM, T0 - 2 * 3600, 'UADA', 'question in the gap');
  const own = message(DM, T0 + 600, ME, 'my reply');
  a.world.messages.push(older, own);
  a.world.unindexed.add(`${DM}|${older.ts}`); // only the history of the gap returns it
  const gap = { from: T0 - 3 * 3600, until: T0 - 3600 };
  backlog.save(a.db, DM, 'im', [{ t: 'v', ...gap, gap: true, gapFrom: gap.from, gapUntil: gap.until }]);
  failOnce(a.world, 'history', (p) => Number(p.oldest) === gap.from);
  await a.run();
  assert.equal(a.discarded(own), null);
  await a.clock.sleep(3600_000);
  await a.run();
  assert.equal(a.row(older).text, 'question in the gap');
  assert.equal(a.row(own).text, 'my reply');
  assert.equal(a.row(older).status, 'done', 'your later reply settles the older message');
});

test('a reply of yours that cannot be stored yet stays in the backlog as long as the conversation has one, even if the search no longer returns it', async () => {
  const a = setup();
  const oldOnes = knownThreads(a, 22); // does not fit into one run: the backlog stays open
  const lateReply = message(CHANNEL, T0 - 1800, 'UCLEO', 'reply in my old thread', { thread_ts: oldOnes[21].ts });
  const parent = message(CHANNEL, T0 + 100, 'UBRUNO', 'topic from bruno');
  const own = message(CHANNEL, T0 + 600, ME, 'my reply', { thread_ts: parent.ts });
  a.world.messages.push(lateReply, parent, own);
  a.world.unindexed.add(`${CHANNEL}|${lateReply.ts}`); // only the known-thread window returns it
  await a.run();
  assert.equal(a.row(lateReply).text, undefined, 'precondition: the first run does not reach the thread with the reply from somebody else');
  assert.equal(a.row(own).text, undefined, 'precondition: without a stored incoming message your own reply cannot be stored');
  assert.equal(a.discarded(own), null, 'no stamp while the conversation has a backlog');
  a.world.unindexed.add(`${CHANNEL}|${own.ts}`); // the search no longer returns it (for example after more than 24 hours of backlog)
  for (let i = 0; i < 3 && !a.row(own).text; i += 1) {
    await a.clock.sleep(3600_000);
    await a.run();
  }
  assert.equal(a.row(lateReply).text, 'reply in my old thread');
  assert.equal(a.row(own).text, 'my reply', 'your own reply comes from the backlog as soon as an incoming message is stored');
});

// --- Your messages right away, late incoming messages answered ---

test('DM with 400 incoming messages and your top-level message at the end: all stored and done', async () => {
  const a = setup();
  const incoming = [];
  for (let i = 0; i < 400; i += 1) incoming.push(message(DM, T0 + 100 + i * 10, 'UADA', `dm ${i}`));
  const own = message(DM, T0 + 4105, ME, 'my reply');
  a.world.messages.push(...incoming, own);
  for (let i = 0; i < 3 && incoming.some((m) => !a.row(m).text); i += 1) {
    const r = await a.run();
    if (!r.continueNow) await a.clock.sleep(3600_000);
  }
  assert.equal(incoming.filter((m) => a.row(m).text).length, 400, 'no incoming message gets stuck behind a held-back message of yours');
  assert.equal(a.row(own).text, 'my reply');
  assert.equal(incoming.filter((m) => a.row(m).status === 'done').length, 400, 'your reply settles everything older, including what was fetched later');
});

/** Channel in which "one-on-one" stays open: one member can never be resolved through users.info. */
function keepOneOnOneUnclear(world) {
  world.conversations.get(CHANNEL).members = [ME, 'UADA', 'UXEXT'];
}
const hasMarker = (db) => (backlog.loadAll(db).get(CHANNEL) || { items: [] }).items.some((i) => i.t === 'z');

test('an open one-on-one marker does not hold up your top-level message in the channel: stored in the first run', async () => {
  const a = setup();
  keepOneOnOneUnclear(a.world);
  const mention = message(CHANNEL, T0 + 100, 'UADA', `question for <@${ME}>`);
  const plain = message(CHANNEL, T0 + 200, 'UADA', 'without mention');
  const own = message(CHANNEL, T0 + 600, ME, 'my top-level message');
  a.world.messages.push(mention, plain, own);
  await a.run();
  assert.ok(hasMarker(a.db), 'precondition: the one-on-one marker stays open');
  assert.equal(a.row(mention).text, `question for <@${ME}>`);
  assert.equal(a.row(own).text, 'my top-level message', 'your own top-level message is stored in the first run');
});

test('two top-level messages of yours in a channel with an open marker, 300 from others in between: both stored, no further history call for them', async () => {
  const a = setup();
  keepOneOnOneUnclear(a.world);
  const mention = message(CHANNEL, T0 + 100, 'UADA', `question for <@${ME}>`);
  const one = message(CHANNEL, T0 + 600, ME, 'one');
  a.world.messages.push(message(CHANNEL, T0 + 300, 'UBRUNO', 'plain'), mention, one);
  await a.run();
  assert.equal(a.row(one).text, 'one', 'your first top-level message is stored in the first run');
  await a.clock.sleep(3600_000);
  traffic(a.world, { channel: CHANNEL, from: T0 + 3 * 3600 + 100, until: T0 + 4 * 3600, perHour: 300, user: 'UBRUNO' });
  const two = message(CHANNEL, T0 + 4 * 3600 + 60, ME, 'two');
  a.world.messages.push(two);
  await a.run();
  assert.equal(a.row(two).text, 'two', 'your second top-level message is stored in the run after that');
  assert.ok(hasMarker(a.db), 'precondition: the one-on-one marker stays open');
  await a.clock.sleep(3600_000);
  const prior = a.world.countCalls('conversations.history');
  await a.run();
  assert.equal(a.world.countCalls('conversations.history') - prior, 0, 'no run reads the history again for messages of yours that are already stored');
});

test('a reply of yours that stays unstorable for lack of an incoming message does not wait for the one-on-one marker', async () => {
  const a = setup();
  keepOneOnOneUnclear(a.world);
  const parent = message(CHANNEL, T0 + 50, 'UBRUNO', 'topic from bruno');
  const mention = message(CHANNEL, T0 + 100, 'UADA', `question for <@${ME}>`);
  const own = message(CHANNEL, T0 + 600, ME, 'my reply', { thread_ts: parent.ts });
  a.world.messages.push(parent, mention, own);
  const search = a.world.client.search.messages;
  a.world.client.search.messages = async (p) => {
    const r = await search(p);
    mention.deleted = true; // deleted after the search: the fetch no longer finds it
    return r;
  };
  await a.run();
  assert.ok(hasMarker(a.db), 'precondition: the one-on-one marker stays open');
  assert.equal(a.row(own).text, undefined, 'precondition: without a stored incoming message your own reply cannot be stored');
  assert.deepEqual(backlog.loadAll(a.db).get(CHANNEL).items.filter((i) => i.t !== 'z'), [], 'no backlog that only waits for the marker');
  assert.notEqual(a.discarded(own), null, 'the stamp carries the one-on-one state: a new state fetches it again');
});

test('a mention whose fetch fails for more than 24 hours, followed by your top-level message: it stays in the backlog and is stored as soon as the mention arrives', async () => {
  const a = setup();
  const mention = message(CHANNEL, T0 - 2 * 3600, 'UADA', `question for <@${ME}>`);
  const own = message(CHANNEL, T0 + 600, ME, 'my top-level message');
  a.world.messages.push(mention, own);
  const real = a.world.client.conversations.history;
  let failsLeft = 26; // 26 runs, one per hour: beyond the look-back of the search (24 hours)
  a.world.client.conversations.history = (p) => {
    const matched = Number(p.oldest) <= Number(mention.ts) && (p.latest === undefined || Number(p.latest) >= Number(mention.ts));
    if (failsLeft > 0 && matched) {
      failsLeft -= 1;
      return Promise.reject(Object.assign(new Error('simulated_error'), { data: { error: 'simulated_error' } }));
    }
    return real(p);
  };
  for (let i = 0; i < 28 && !a.row(own).text; i += 1) {
    await a.run();
    if (i === 0) assert.equal(a.row(own).text, undefined, 'precondition: your top-level message cannot be stored in the first run');
    await a.clock.sleep(3600_000);
  }
  assert.equal(failsLeft, 0, 'precondition: fetching the mention failed for more than 24 hours');
  assert.equal(a.row(mention).text, `question for <@${ME}>`);
  assert.equal(a.row(own).text, 'my top-level message', 'your own top-level message is not lost');
});

test('mention before the watermark, your reply in the same thread not storable at first, plus 22 known-thread windows: the reply follows right after the mention, not after the windows', async () => {
  const a = setup();
  knownThreads(a, 22);
  const foreign = message(CHANNEL, T0 - 3 * 3600, 'UBRUNO', 'topic');
  const mention = message(CHANNEL, T0 - 2 * 3600, 'UADA', `question for <@${ME}>`, { thread_ts: foreign.ts });
  const own = message(CHANNEL, T0 + 600, ME, 'my reply', { thread_ts: foreign.ts });
  a.world.messages.push(foreign, mention, own);
  const time = {};
  await a.run((d, c, ev) => {
    const r = handleMessage(d, c, ev);
    if (r.stored && !(ev.ts in time)) time[ev.ts] = a.clock.now();
    return r;
  });
  assert.equal(a.row(mention).status, 'done');
  assert.ok(time[own.ts] - time[mention.ts] < 60_000,
    `the mention stood open for ${(time[own.ts] - time[mention.ts]) / 60_000} minutes while the known threads ran`);
});

test('DM with an incoming message and your top-level reply, plus an old edit and 24 other DMs: the incoming message is done at the same moment', async () => {
  const a = setup();
  const dms = [...a.world.conversations.values()].filter((c) => c.type === 'im');
  const old = message(DM, T0 - 3600, 'UADA', 'old');
  handleMessage(a.db, a.ctx, { type: 'message', channel_type: 'im', ...old });
  a.world.messages.push({ ...old, text: 'old, edited', edited: { ts: ts(T0 + 50, 999) } }); // rank "old edit"
  for (let i = 1; i <= 24; i += 1) a.world.messages.push(message(dms[i].id, T0 + 30 + i, 'UADA', `dm ${i}`));
  const incoming = message(DM, T0 + 100, 'UADA', 'question by dm');
  const own = message(DM, T0 + 600, ME, 'my reply by dm');
  a.world.messages.push(incoming, own);
  const time = {};
  await a.run((d, c, ev) => {
    const r = handleMessage(d, c, ev);
    if (r.stored && !(ev.ts in time)) time[ev.ts] = a.clock.now();
    return r;
  });
  assert.equal(a.row(incoming).status, 'done');
  assert.ok(time[own.ts] - time[incoming.ts] < 60_000,
    `the incoming message stood open for ${(time[own.ts] - time[incoming.ts]) / 60_000} minutes before your reply was stored`);
});

test('your DM reply is stored first, and the older message from the gap is done the moment it is stored', async () => {
  const a = setup();
  const older = message(DM, T0 - 2 * 3600, 'UADA', 'question in the gap');
  const own = message(DM, T0 + 600, ME, 'my reply');
  a.world.messages.push(older, own);
  a.world.unindexed.add(`${DM}|${older.ts}`); // only the history of the gap returns it
  backlog.save(a.db, DM, 'im', [{ t: 'v', from: T0 - 3 * 3600, until: T0 - 3600, gap: true, gapFrom: T0 - 3 * 3600, gapUntil: T0 - 3600 }]);
  const atStore = [];
  await a.run((d, c, ev) => {
    const r = handleMessage(d, c, ev);
    if (r.stored && r.action === 'added') atStore.push([ev.ts, a.row(ev).status]);
    return r;
  });
  assert.deepEqual(atStore.map(([t]) => t), [own.ts, older.ts], 'precondition: your own reply comes before the older message');
  assert.equal(atStore[1][1], 'done', 'the message fetched late is already done when it is stored');
});

test('handleMessage marks a new incoming message as done exactly if a stored later message of yours answers it', () => {
  const { db, ctx, row } = setup();
  const h = (m, type) => handleMessage(db, { ...ctx, caughtUp: true }, { type: 'message', channel_type: type, ...m });
  const WATCH = 'C0000007';
  // DM: your top-level message settles everything older, nothing later.
  h(message(DM, T0 + 600, ME, 'reply'), 'im');
  const dmOlder = message(DM, T0 + 100, 'UADA', 'question');
  const dmLater = message(DM, T0 + 900, 'UADA', 'new question');
  h(dmOlder, 'im');
  h(dmLater, 'im');
  // Channel: only the reply in the thread counts, for the parent and older replies of that thread.
  const anchor = message(CHANNEL, T0 + 50, 'UBRUNO', `hello <@${ME}>`);
  h(anchor, 'channel'); // an incoming message, so that your messages are stored there
  const parent = message(CHANNEL, T0 + 100, 'UADA', `question for <@${ME}>`);
  const olderReply = message(CHANNEL, T0 + 300, 'UCLEO', `also <@${ME}>`, { thread_ts: parent.ts });
  const otherThread = message(CHANNEL, T0 + 350, 'UCLEO', `something else <@${ME}>`, { thread_ts: anchor.ts });
  const laterReply = message(CHANNEL, T0 + 800, 'UCLEO', `one more <@${ME}>`, { thread_ts: parent.ts });
  h(message(CHANNEL, T0 + 600, ME, 'reply in the thread', { thread_ts: parent.ts }), 'channel');
  h(message(CHANNEL, T0 + 700, ME, 'hauptnachricht'), 'channel');
  const beforeTop = message(CHANNEL, T0 + 650, 'UADA', `top-level question <@${ME}>`);
  for (const m of [parent, olderReply, otherThread, laterReply, beforeTop]) h(m, 'channel');
  // Watchlist: like a DM.
  h(message(WATCH, T0 + 600, ME, 'reply'), 'channel');
  const watchOlder = message(WATCH, T0 + 100, 'UADA', 'beitrag');
  h(watchOlder, 'channel');
  assert.equal(row(dmOlder).status, 'done', 'DM: older message');
  assert.equal(row(dmLater).status, 'open', 'DM: later message');
  assert.equal(row(parent).status, 'done', 'channel: parent of your own reply');
  assert.equal(row(olderReply).status, 'done', 'channel: older reply in the same thread');
  assert.equal(row(otherThread).status, 'open', 'channel: other thread');
  assert.equal(row(laterReply).status, 'open', 'channel: later reply in the same thread');
  assert.equal(row(beforeTop).status, 'open', 'channel: your own top-level message settles nothing');
  assert.equal(row(anchor).status, 'open', 'channel: the anchor');
  assert.equal(row(watchOlder).status, 'done', 'watchlist: older message');
});

// --- No merged window up to your own top-level message --------

/**
 * Channel without a stored message: a mention before the watermark, `noiseCount` top-level messages from others, then
 * `ownMessages` of yours (after the watermark, with `old`: before it). The remaining window of the mention comes from
 * `form`: a fetch error (`error`, for `times` runs), an unclear single fetch (`unclear`), an error in handle (`handle`)
 * or no error (`none`: more single fetches than allowed become a window). Up to 30 runs, one per hour.
 */
async function hull({ form, noiseCount, times = 1, ownMessages, old = false }) {
  let mention = null;
  let throwsLeft = form === 'handle' ? 1 : 0;
  const handle = (d, c, ev) => {
    if (throwsLeft > 0 && mention && ev.ts === mention.ts && !ev.subtype) {
      throwsLeft -= 1;
      throw new Error('handle_gestellt');
    }
    return handleMessage(d, c, ev);
  };
  const a = setup();
  a.world.limitCalls(5000);
  mention = message(CHANNEL, T0 - 2 * 3600, 'UADA', `question for <@${ME}>`);
  a.world.messages.push(mention);
  for (let i = 0; i < noiseCount; i += 1) a.world.messages.push(message(CHANNEL, T0 - 2 * 3600 + 10 + (i * 7000) / noiseCount, 'UBRUNO', `noise ${i}`));
  const mine = [];
  for (let i = 0; i < ownMessages; i += 1) mine.push(message(CHANNEL, (old ? T0 - 1800 : T0 + 600) + i * 30, ME, `my top-level message ${i}`));
  a.world.messages.push(...mine);
  const real = a.world.client.conversations.history;
  let pending = form === 'error' || form === 'unclear' ? times : 0;
  a.world.client.conversations.history = (p) => {
    const matched = Number(p.oldest) <= Number(mention.ts) && (p.latest === undefined || Number(p.latest) >= Number(mention.ts));
    if (pending > 0 && matched && form === 'error') {
      pending -= 1;
      return Promise.reject(Object.assign(new Error('simulated_error'), { data: { error: 'simulated_error' } }));
    }
    if (pending > 0 && matched && form === 'unclear' && p.oldest === p.latest) {
      if (p.cursor === 'c1') pending -= 1;
      return Promise.resolve({ ok: true, messages: [], response_metadata: { next_cursor: 'c1' } });
    }
    return real(p);
  };
  const finished = () => a.row(mention).text && mine.every((m) => a.row(m).text);
  for (let i = 0; i < 30 && !finished(); i += 1) {
    a.errors.length = 0; // applies to the last run: while a fetch has been failing for more than 24 hours, "stuck" is right
    await a.run(handle);
    await a.clock.sleep(3600_000);
  }
  return { ...a, mention, mine };
}

const OWN_AFTER = [
  ['error', 310, 1, 1], ['error', 400, 26, 1], ['unclear', 400, 1, 1], ['handle', 400, 1, 1],
  ['none', 400, 0, 21], ['error', 700, 1, 1], ['none', 400, 0, 1],
];
const OWN_BEFORE = [['none', 400, 0, 20], ['none', 700, 0, 20], ['error', 400, 1, 20], ['none', 400, 0, 1], ['none', 1500, 0, 20]];
for (const [cases, old] of [[OWN_AFTER, false], [OWN_BEFORE, true]]) {
  for (const [form, noiseCount, times, ownMessages] of cases) {
    test(`mention with a leftover window (${form}, ${times} failing runs), ${noiseCount} from others, ${ownMessages} own top-level message(s) ${old ? 'before' : 'after'} the watermark: all stored, nothing stuck`, async () => {
      const { row, mention, mine, errors } = await hull({ form, noiseCount, times, ownMessages, old });
      assert.equal(row(mention).text, `question for <@${ME}>`, 'the mention is stored');
      assert.equal(mine.filter((m) => row(m).text).length, ownMessages, 'all of your own top-level messages are stored');
      assert.deepEqual(errors.filter((m) => m.startsWith('stuck')), [], 'the last run does not report "stuck"');
    });
  }
}

test('an older message of yours does not reset last_self_ts (thread with a 40-day-old parent, old thread window in the backlog)', async () => {
  const a = setup();
  const live = (m) => handleMessage(a.db, a.ctx, { type: 'message', channel_type: 'channel', ...m });
  const parent = message(CHANNEL, T0 - 40 * 86_400, ME, 'my topic');
  const earlier = message(CHANNEL, T0 - 20 * 86_400, ME, 'earlier reply', { thread_ts: parent.ts });
  a.world.messages.push(parent, earlier);
  live(parent);
  live(earlier); // channel without incoming messages: thread tracking only
  const added = message(CHANNEL, T0 + 600, ME, 'new reply during the outage', { thread_ts: parent.ts });
  a.world.messages.push(added);
  backlog.save(a.db, CHANNEL, 'channel', [{ t: 't', ts: parent.ts, from: T0 - 12 * 86_400, until: T0 - 11 * 86_400, known: true }]);
  const lastSelf = () => a.db.prepare('SELECT last_self_ts FROM threads WHERE channel = ? AND thread_ts = ?').get(CHANNEL, parent.ts).last_self_ts;
  await a.run();
  assert.equal(lastSelf(), added.ts, 'last_self_ts is your newest message in the thread');
  live(earlier); // edit of an old reply of yours, live
  assert.equal(lastSelf(), added.ts, 'an old reply edited live does not reset the value either');
});

// --- `own` windows do not keep each other open ----------------

/** Channel without incoming messages: a mention before the watermark, `noiseCount` from others, `ownMessages` of yours from `ownFrom` on. */
function channelWithoutIncoming(a, { noiseCount, ownMessages, ownFrom }) {
  const mention = message(CHANNEL, T0 - 2 * 3600, 'UADA', `question for <@${ME}>`);
  a.world.messages.push(mention);
  for (let i = 0; i < noiseCount; i += 1) a.world.messages.push(message(CHANNEL, T0 - 2 * 3600 + 10 + (i * 7000) / noiseCount, 'UBRUNO', `noise ${i}`));
  for (let i = 0; i < ownMessages; i += 1) a.world.messages.push(message(CHANNEL, ownFrom + i * 30, ME, `my top-level message ${i}`));
  return mention;
}

for (const [gone, noiseCount] of [['deleted', 400], ['no mention', 400], ['deleted', 0]]) {
  test(`fetching the mention fails, then it is ${gone === 'deleted' ? 'deleted' : 'edited to have no mention'}; 21 own top-level messages, ${noiseCount} from others: the backlog drains`, async () => {
    const a = setupUnlimited();
    const mention = channelWithoutIncoming(a, { noiseCount, ownMessages: 21, ownFrom: T0 + 600 });
    const real = a.world.client.conversations.history;
    let pending = 1;
    a.world.client.conversations.history = (p) => {
      if (pending > 0 && Number(p.oldest) <= Number(mention.ts) && (p.latest === undefined || Number(p.latest) >= Number(mention.ts))) {
        pending -= 1;
        return Promise.reject(Object.assign(new Error('simulated_error'), { data: { error: 'simulated_error' } }));
      }
      return real(p);
    };
    await a.run();
    if (gone === 'deleted') mention.deleted = true;
    else mention.text = 'question without a mention';
    for (let i = 0; i < 4; i += 1) {
      await a.clock.sleep(3600_000);
      await a.run();
    }
    assert.equal(backlog.loadAll(a.db).get(CHANNEL), undefined, 'no backlog: the `own` windows do not keep each other open');
    await a.clock.sleep(3600_000);
    const before = a.world.countCalls('conversations.history');
    await a.run();
    assert.equal(a.world.countCalls('conversations.history') - before, 0, 'no run reads the channel over and over');
  });
}

test('while a large merged window is read, you post one top-level message per run: the mention still arrives within 5 runs', async () => {
  const a = setupUnlimited();
  const mention = channelWithoutIncoming(a, { noiseCount: 1500, ownMessages: 20, ownFrom: T0 - 1800 });
  let runs = 0;
  for (let i = 0; i < 8 && !a.row(mention).text; i += 1) {
    if (i > 0) a.world.messages.push(message(CHANNEL, a.clock.now() / 1000 - 60, ME, `new ${i}`));
    await a.run();
    runs += 1;
    await a.clock.sleep(3600_000);
  }
  assert.equal(a.row(mention).text, `question for <@${ME}>`);
  assert.ok(runs <= 5, `the mention is stored after ${runs} runs (at most 5)`);
});

// 7 own posts per run are fetched as single windows (units.js, above 6), 22 as a merged window (above 20). Both paths have
// to keep the `own` flag; without it the merged window would hold back the mention.
for (const n of [7, 22]) {
  test(`while a large merged window is read, you post ${n} top-level messages per run: the mention still arrives within 5 runs`, async () => {
    const a = setupUnlimited();
    const mention = channelWithoutIncoming(a, { noiseCount: 1500, ownMessages: 20, ownFrom: T0 - 1800 });
    let runs = 0;
    for (let i = 0; i < 8 && !a.row(mention).text; i += 1) {
      if (i > 0) for (let j = 0; j < n; j += 1) a.world.messages.push(message(CHANNEL, a.clock.now() / 1000 - 60 - j * 30, ME, `new ${i} ${j}`));
      await a.run();
      runs += 1;
      await a.clock.sleep(3600_000);
    }
    assert.equal(a.row(mention).text, `question for <@${ME}>`);
    assert.ok(runs <= 5, `the mention is stored after ${runs} runs (at most 5)`);
  });
}

/** Like setup, with a high limit for calls (these cases run over many hours). */
function setupUnlimited() {
  const a = setup();
  a.world.limitCalls(100000);
  return a;
}

// --- A reply of yours does not lift its parent ----------------

test('your new reply does not lift an old parent into the rank of new messages (the budget stays with the new ones)', () => {
  const since = T0;
  const parent = ts(T0 - 2 * 3600, 1);
  const plan = {
    channel: CHANNEL, type: 'channel', watch: false, everything: false, first: parent, traces: [], marker: null, windows: [],
    singles: [{ ts: parent, thread: null }, { ts: ts(T0 + 600, 2), thread: parent, own: true }],
  };
  const units = splitPlans([plan], since);
  const withParent = units.find((u) => u.singles.some((e) => e.ts === parent));
  assert.equal(withParent.rank, RANK.old, 'the old parent stays an old edit');
  const foreign = { ...plan, singles: [{ ts: parent, thread: null }, { ts: ts(T0 + 600, 3), thread: parent }] };
  assert.equal(splitPlans([foreign], since).find((u) => u.singles.some((e) => e.ts === parent)).rank, RANK.recent,
    'control: a new reply from somebody else lifts its parent, so that the parent runs first');
});
