/**
 * Whole catch-up runs: watermark, backlog per conversation, errors per conversation, page loops, single fetches, and
 * everything going through handleMessage. The simulated clock and the fake Slack recreate the rate limit; all texts and
 * IDs are made up.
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
const { fakeClock, fakeWorld, ts, assertNoViolations } = require('./helpers/fake-slack');

const T0 = 1_765_000_000;
const ME = 'UME';
const DM = 'D0000000';
const CHANNEL = 'C0000003';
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

function run(world, db, ctx, config, clock, extra = {}) {
  return catchUp({
    client: world.client, db, handle: handleMessage, ctx, config, now: clock.now, sleep: clock.sleep, throttle: world.throttle, ...extra,
  });
}
const historyCalls = (world) => world.countCalls('conversations.history') + world.countCalls('conversations.replies');
const text = (db, t) => (db.prepare('SELECT text FROM messages WHERE ts = ?').get(t) || {}).text;

afterEach(() => assertNoViolations()); // every call above the rate limit fails the test

test('editing and deletion-checking a thread reply terminates (cursor handling, no endless fetching)', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const parent = message(DM, T0 - 3 * 3600, 'UADA', 'parent');
  const reply = message(DM, T0 - 2 * 3600, 'UADA', 'old reply', { thread_ts: parent.ts });
  const still = message(DM, T0 - 2 * 3600 + 60, 'UADA', 'reply the search never returns', { thread_ts: parent.ts });
  world.messages.push(parent, { ...reply, text: 'new reply' }, still);
  world.unindexed.add(`${still.channel}|${still.ts}`);
  for (const m of [parent, reply, still]) save(db, ctx, 'im', m);
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, reply.ts), 'new reply');
  assert.equal(db.prepare('SELECT deleted FROM messages WHERE ts = ?').get(still.ts).deleted, 0);
  assert.ok(historyCalls(world) <= 6, `calls ${historyCalls(world)}`);
});

test('a channel that is no longer reachable does not stop the catch-up', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const gone = message(CHANNEL, T0 + 500, 'UADA', `question <@${ME}>`);
  world.messages.push(gone, message(DM, T0 + 900, 'UADA', 'this dm has to arrive'));
  world.unindexed.add(`${gone.channel}|${gone.ts}`); // the search no longer returns it
  save(db, ctx, 'channel', gone);
  world.channelErrors.set(CHANNEL, 'channel_not_found');
  const res = await run(world, db, ctx, config, clock);
  assert.ok(db.prepare("SELECT 1 FROM messages WHERE text = 'this dm has to arrive'").get());
  assert.ok(Number(store.getMeta(db, 'watermark')) > T0 + 3 * 3600 - 700, 'the watermark advances');
  assert.ok(store.getMeta(db, 'caught_up_at'));
  assert.equal(store.getMeta(db, `backlog:${CHANNEL}`), null, 'nothing to fetch there, no backlog');
  assert.ok(store.getMeta(db, `catchup_conversation_error:${CHANNEL}`));
  assert.equal(res.errors, 0);
});

test('hits of your own load no history, but the thread is tracked anyway', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const channels = [...world.conversations.values()].filter((c) => c.type === 'channel' && c.id !== WATCH);
  assert.ok(channels.length >= 25);
  const ownMessages = channels.map((c, i) => message(c.id, T0 + 600 + i, ME, `own post ${i}`));
  world.messages.push(...ownMessages, message(DM, T0 + 900, 'UADA', 'important, a real dm'));
  for (let i = 0; i < 450; i += 1) world.messages.push(message(channels[0].id, T0 + 1000 + i, 'UBRUNO', 'noise'));
  const start = clock.now();
  await run(world, db, ctx, config, clock);
  assert.equal(historyCalls(world), 1, 'only the DM is loaded');
  assert.ok(clock.now() - start <= 30 * 60_000);
  for (const m of ownMessages) assert.ok(store.isOwnThread(db, m.channel, m.ts), `thread ${m.channel} is tracked`);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE kind = 'self'").get().n, 0, 'none of it is stored');
  assert.deepEqual(world.violations, []);
});

test('a one-time error in handle loses nothing, even across 24 hours', async () => {
  const clock = fakeClock(T0 + 30 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.messages.push(message(DM, T0 + 2 * 3600, 'UADA', 'broken'), message(DM, T0 + 2 * 3600 + 60, 'UADA', 'afterwards'));
  const handle = (d, c, ev) => {
    if (ev.text === 'broken') throw new Error('store is full');
    return handleMessage(d, c, ev);
  };
  const logged = [];
  const res = await run(world, db, ctx, config, clock, { handle, logError: (m) => logged.push(m) });
  assert.equal(res.errors, 1);
  assert.ok(Number(store.getMeta(db, 'watermark')) > T0 + 29 * 3600, 'the watermark advances, the error is backlog of the conversation');
  assert.ok(store.getMeta(db, `backlog:${DM}`), 'backlog noted');
  assert.ok(text(db, world.messages[1].ts), 'the second message is stored');
  await clock.sleep(3600_000); // next run without the error; the search no longer reaches back to the message
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, world.messages[0].ts), 'broken', 'the backlog is worked off');
  assert.equal(store.getMeta(db, `backlog:${DM}`), null, 'and cleared');
});

test('what a truncated search does not read comes from history, nothing is skipped', async () => {
  const clock = fakeClock(T0 + 30 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.messages.push(message(DM, T0 + 100, 'UADA', 'the oldest dm'));
  world.messages.push(message('D0000004', T0 + 3540, 'UADA', 'dm in the unread middle')); // between the two search directions
  for (let i = 0; i < 20_100; i += 1) world.messages.push(message(CHANNEL, T0 + 200 + Math.floor(i / 3), 'UBRUNO', 'noise'));
  await run(world, db, ctx, config, clock);
  assert.ok(db.prepare("SELECT 1 FROM messages WHERE text = 'the oldest dm'").get(), 'the oldest message is there');
  const watermark = Number(store.getMeta(db, 'watermark'));
  assert.ok(watermark > T0 + 200 + 6_700, 'progress up to now');
  assert.ok(db.prepare("SELECT 1 FROM messages WHERE text = 'dm in the unread middle'").get(), 'the middle is not skipped');
  assert.equal(store.getMeta(db, 'catchup_truncated'), '1');
});

test('a permanently unclear channel neither holds the watermark nor costs history calls', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  world.conversations.set('C0UNCLEAR1', { id: 'C0UNCLEAR1', type: 'channel', name: 'unclear', members: [ME, 'UADA', 'UNOBODY'] });
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  for (let i = 0; i < 10; i += 1) world.messages.push(message('C0UNCLEAR1', T0 + 600 + i * 60, 'UADA', `without mention ${i}`));
  const start = clock.sec();
  await run(world, db, ctx, config, clock);
  assert.ok(Number(store.getMeta(db, 'watermark')) >= start - 700, 'the watermark advances');
  assert.equal(historyCalls(world), 0, 'unclear means waiting, not loading');
  assert.ok(store.getMeta(db, 'backlog:C0UNCLEAR1'), 'the channel waits for the check');
  // the member becomes resolvable and the channel is one-on-one now: the earlier messages arrive
  world.users.set('UNOBODY', { id: 'UNOBODY', name: 'niemand', is_bot: true });
  await clock.sleep(20 * 60_000);
  await run(world, db, ctx, config, clock);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE channel = 'C0UNCLEAR1'").get().n, 10);
  assert.equal(store.getMeta(db, 'backlog:C0UNCLEAR1'), null);
});

test('deletions during catch-up go through handleMessage', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const gone = message(DM, T0 - 3600, 'UADA', 'gone soon');
  save(db, ctx, 'im', gone);
  world.messages.push({ ...gone, deleted: true });
  const events = [];
  const handle = (d, c, ev) => {
    events.push(ev);
    return handleMessage(d, c, ev);
  };
  await run(world, db, ctx, config, clock, { handle });
  assert.equal(db.prepare('SELECT deleted FROM messages WHERE ts = ?').get(gone.ts).deleted, 1);
  assert.ok(events.some((e) => e.subtype === 'message_deleted' && e.deleted_ts === gone.ts && e.channel === DM));
});

test('a deleted parent with replies (tombstone) counts as deleted', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const parent = message(DM, T0 - 3600, 'UADA', 'question with replies');
  save(db, ctx, 'im', parent);
  world.messages.push({ ...parent, tombstone: true });
  await run(world, db, ctx, config, clock);
  assert.equal(db.prepare('SELECT deleted FROM messages WHERE ts = ?').get(parent.ts).deleted, 1);
  assert.equal(store.getMeta(db, `checked:${DM}|${parent.ts}`), null, 'not noted as existing');
  // the same placeholder as a history message: a stored one is deleted, an unknown one is not created
  const second = message(DM, T0 + 2000, 'UADA', 'another one');
  save(db, ctx, 'im', second);
  handleMessage(db, ctx, { type: 'message', subtype: 'tombstone', channel: DM, channel_type: 'im', ts: second.ts, text: 'This message was deleted.' });
  assert.equal(db.prepare('SELECT deleted FROM messages WHERE ts = ?').get(second.ts).deleted, 1);
  handleMessage(db, ctx, { type: 'message', subtype: 'tombstone', channel: DM, channel_type: 'im', ts: ts(T0 + 5, 99), text: 'This message was deleted.' });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 2);
});

test('30 edits within the look-back need few calls and less than 30 minutes', async () => {
  const clock = fakeClock(T0 + 24 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0 + 23 * 3600);
  const all = [];
  for (let i = 0; i < 30; i += 1) {
    const m = message(DM, T0 + 3600 + i * 600, 'UADA', `version one ${i}`);
    all.push(m);
    save(db, ctx, 'im', m);
    world.messages.push({ ...m, text: `version two ${i}`, edited: { user: 'UADA', ts: ts(T0 + 5 * 3600, i) } });
  }
  const start = clock.now();
  await run(world, db, ctx, config, clock);
  for (const [i, m] of all.entries()) assert.equal(text(db, m.ts), `version two ${i}`);
  assert.ok(historyCalls(world) <= 12, `calls ${historyCalls(world)}`);
  assert.ok(clock.now() - start <= 30 * 60_000, 'within 30 simulated minutes');
  assert.deepEqual(world.violations, []);
});

test('if a channel becomes one-on-one shortly after a check, the next run fetches the message', async () => {
  const clock = fakeClock(T0 + 1800);
  const world = fakeWorld(clock);
  world.conversations.set('C0CHANGING', { id: 'C0CHANGING', type: 'channel', name: 'changing', members: [ME, 'UADA', 'UBRUNO'] });
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const deps = { client: world.client, db, throttle: createThrottle({ now: clock.now, sleep: clock.sleep }), me: ME, now: clock.now, log: () => {} };
  assert.equal(await enrich.checkOneOnOne(deps, 'C0CHANGING'), 0);
  world.conversations.get('C0CHANGING').members.pop(); // Bruno leaves
  const m = message('C0CHANGING', clock.sec() + 600, 'UADA', 'just the two of us now');
  await clock.sleep(40 * 60_000);
  world.messages.push(m);
  await run(world, db, ctx, config, clock); // the check is only 40 minutes old
  await clock.sleep(2 * 3600_000);
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, m.ts), 'just the two of us now');
});

test('a conversation with more pages than the limit is fetched completely over several runs, without repetition', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  for (let i = 0; i < 500; i += 1) world.messages.push(message(DM, T0 + 100 + i, 'UADA', `text ${i}`));
  const start = clock.now();
  await run(world, db, ctx, config, clock);
  const firstRun = historyCalls(world);
  assert.ok(firstRun <= 22, `calls ${firstRun}`);
  assert.ok(clock.now() - start <= 30 * 60_000);
  assert.ok(store.getMeta(db, `backlog:${DM}`), 'the rest is backlog');
  await run(world, db, ctx, config, clock);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 500);
  assert.equal(store.getMeta(db, `backlog:${DM}`), null);
  assert.ok(historyCalls(world) - firstRun <= 22);
});

test('a backlog older than 24 hours is logged as an ERROR and not skipped', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.messages.push(message(DM, T0 + 100, 'UADA', 'broken'));
  const handle = (d, c, ev) => {
    if (ev.text === 'broken') throw new Error('store is full');
    return handleMessage(d, c, ev);
  };
  const logged = [];
  const opt = { handle, logError: (m) => logged.push(m) };
  await run(world, db, ctx, config, clock, opt);
  assert.equal(logged.filter((m) => /stuck/.test(m)).length, 0, 'still young');
  await clock.sleep(25 * 3600_000);
  await run(world, db, ctx, config, clock, opt);
  assert.ok(logged.some((m) => /stuck/.test(m) && m.includes(DM)), logged.join('|'));
  assert.equal(store.getMeta(db, 'catchup_stuck'), '1');
  assert.ok(store.getMeta(db, `backlog:${DM}`), 'not dropped');
});

test('single fetches are limited per run, the rest comes as windows', async () => {
  const clock = fakeClock(T0 + 24 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0 + 23 * 3600);
  // 12 different conversations with one edit each within the look-back
  const dms = [...world.conversations.values()].filter((c) => c.type === 'im').slice(0, 12);
  for (const [i, c] of dms.entries()) {
    const m = message(c.id, T0 + 3600 + i * 600, 'UADA', `one ${i}`);
    save(db, ctx, 'im', m);
    world.messages.push({ ...m, text: `two ${i}`, edited: { user: 'UADA', ts: ts(T0 + 5 * 3600, i) } });
  }
  const start = clock.now();
  await run(world, db, ctx, config, clock);
  const single = world.calls.filter((a) => a.method === 'conversations.history' && a.params.limit === 2).length;
  assert.ok(single <= 6, `single fetches ${single}`);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM messages WHERE text LIKE 'two %'").get().n, 12);
  assert.ok(clock.now() - start <= 30 * 60_000);
});

test('an error in one conversation (not Slack-wide) does not hold up the others and becomes its backlog', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const otherId = 'D0000004';
  const a = message(DM, T0 + 500, 'UADA', 'in the broken conversation');
  const b = message(otherId, T0 + 600, 'UADA', 'in the healthy conversation');
  world.messages.push(a, b);
  world.channelErrors.set(DM, 'internal_error');
  const res = await run(world, db, ctx, config, clock);
  assert.equal(text(db, b.ts), 'in the healthy conversation');
  assert.ok(store.getMeta(db, `backlog:${DM}`));
  assert.ok(res.errors >= 1);
  assert.ok(Number(store.getMeta(db, 'watermark')) > T0);
  world.channelErrors.delete(DM);
  await run(world, db, ctx, config, clock);
  assert.equal(text(db, a.ts), 'in the broken conversation');
  assert.equal(store.getMeta(db, `backlog:${DM}`), null);
});

test('an error that hits every conversation (invalid_auth) stops the run and leaves the watermark', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  world.messages.push(message(DM, T0 + 500, 'UADA', 'a dm'));
  world.channelErrors.set(DM, 'invalid_auth');
  await assert.rejects(run(world, db, ctx, config, clock), /invalid_auth/);
  assert.equal(Number(store.getMeta(db, 'watermark')), T0);
  assert.equal(store.getMeta(db, 'caught_up_at'), null);
});

test('if Slack repeats the same cursor, the page loop stops and the messages stay in the backlog', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const m = message(DM, T0 + 500, 'UADA', 'a dm');
  world.messages.push(m);
  const real = world.client.conversations.history;
  world.client.conversations.history = async (p) => {
    const r = await real(p);
    return { ...r, response_metadata: { next_cursor: 'immer-derselbe' } };
  };
  await run(world, db, ctx, config, clock);
  assert.ok(world.countCalls('conversations.history') <= 3, `calls ${world.countCalls('conversations.history')}`);
  assert.equal(text(db, m.ts), 'a dm', 'what was read is stored');
  assert.ok(store.getMeta(db, `backlog:${DM}`), 'the rest stays noted');
});

test('backlog windows merge and cover hits', () => {
  const backlog = require('../lib/backlog');
  const all = backlog.merge([
    { t: 'v', from: 10, until: 20 }, { t: 'v', from: 5, until: 12 }, { t: 't', ts: 'A', from: 3, until: 4 }, { t: 'z', from: 7 }, { t: 'z', from: 2 },
  ]);
  assert.deepEqual(all.find((i) => i.t === 'v'), { t: 'v', from: 5, until: 20 });
  assert.equal(all.find((i) => i.t === 'z').from, 2);
  assert.equal(backlog.covered([{ t: 'v', from: 5, until: 20 }], 6, null), true);
  assert.equal(backlog.covered([{ t: 'v', from: 5, until: 20 }], 21, null), false);
  assert.equal(backlog.covered([{ t: 'v', from: 5, until: null }], 100, 'A'), false, 'thread replies are not part of the history');
  assert.equal(backlog.covered([{ t: 't', ts: 'A', from: 5, until: null }], 100, 'A'), true);
  assert.deepEqual(backlog.unite([{ t: 'v', from: 1, until: 3 }, { t: 'v', from: 2, until: 5 }, { t: 'v', from: 9, until: 10 }]),
    [{ t: 'v', from: 1, until: 5 }, { t: 'v', from: 9, until: 10 }]);
});

test('not_in_channel while fetching concerns only this conversation: no backlog, the others continue', async () => {
  const clock = fakeClock(T0 + 3 * 3600);
  const world = fakeWorld(clock);
  const { db, ctx, config } = newStore();
  store.setMeta(db, 'watermark', T0);
  const good = message('D0000004', T0 + 600, 'UADA', 'in the reachable conversation');
  world.messages.push(message(DM, T0 + 500, 'UADA', 'in the lost conversation'), good);
  world.channelErrors.set(DM, 'not_in_channel');
  const res = await run(world, db, ctx, config, clock);
  assert.equal(text(db, good.ts), 'in the reachable conversation');
  assert.equal(store.getMeta(db, `backlog:${DM}`), null, 'nothing to fetch there');
  assert.equal(store.getMeta(db, `catchup_conversation_error:${DM}`), 'not_in_channel');
  assert.equal(res.errors, 0);
  assert.ok(Number(store.getMeta(db, 'watermark')) > T0);
});
