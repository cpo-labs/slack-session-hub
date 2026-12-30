// `own` windows do not keep a backlog open: thread windows around your own replies in a channel without a stored
// incoming message drain, even if they exceed the budget of a unit. Real incoming messages next to them are not lost.
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const store = require('../lib/db');
const backlog = require('../lib/backlog');
const { tempDir } = require('./helpers/temp');
const { catchUp } = require('../lib/catchup');
const { handleMessage } = require('../daemon');
const { fakeClock, fakeWorld, ts, assertNoViolations } = require('./helpers/fake-slack');

const T0 = 1_765_000_000; const ME = 'UME';
test.afterEach(() => assertNoViolations());
let z = 0;
const message = (channel, sec, user, text, extra = {}) => { z += 1; return { channel, ts: ts(sec, z), user, text, ...extra }; };

function setup() {
  const clock = fakeClock(T0 + 3600); const world = fakeWorld(clock);
  world.limitCalls(100000);
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  store.setMeta(db, 'me', ME); store.setMeta(db, 'watermark', T0);
  const capture = { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: [] };
  const ctx = { me: ME, capture, isOwnThread: (c, t) => store.isOwnThread(db, c, t) };
  const run = () => catchUp({ client: world.client, db, handle: handleMessage, ctx, config: { capture }, now: clock.now, sleep: clock.sleep, throttle: world.throttle, log: () => {}, logError: () => {}, logWarn: () => {} });
  /** n threads of your own (parent and reply); a backlog as an earlier run would have written it (without `own`). */
  const seedOwnThreads = (channel, n) => {
    const items = [];
    for (let i = 0; i < n; i += 1) {
      const p = message(channel, T0 - 86400 + i * 60, ME, `parent ${i}`);
      const a = message(channel, T0 - 86400 + i * 60 + 5, ME, `reply ${i}`, { thread_ts: p.ts });
      world.messages.push(p, a);
      store.touchThread(db, channel, p.ts, a.ts);
      items.push({ t: 't', ts: p.ts, from: Number(a.ts) - backlog.EPS, until: Number(a.ts) + backlog.EPS });
    }
    return items;
  };
  const empty = async (channels, max) => {
    for (let n = 0; n < max; n += 1) {
      if (channels.every((c) => !backlog.loadAll(db).get(c))) return n;
      await run();
      await clock.sleep(3600_000);
    }
    return channels.every((c) => !backlog.loadAll(db).get(c)) ? max : -1;
  };
  return { db, world, seedOwnThreads, empty };
}

for (const [n, k] of [[30, 1], [13, 2]]) {
  test(`${k} channel(s) with ${n} own thread windows each and nothing incoming: the backlog drains`, async () => {
    const { db, seedOwnThreads, empty } = setup();
    const channels = Array.from({ length: k }, (_, i) => `C00000${20 + i}`);
    for (const c of channels) backlog.save(db, c, 'channel', seedOwnThreads(c, n));
    const runs = await empty(channels, 5);
    assert.ok(runs > 0, 'backlog not empty after 5 runs');
    for (const c of channels) assert.equal(store.hasMessages(db, c), false); // nothing stored, nothing lost
  });
}

test('a real incoming message behind 30 own thread windows (also in your own thread between two replies) is stored', async () => {
  const { db, world, seedOwnThreads, empty } = setup();
  const CHANNEL = 'C0000030';
  const items = seedOwnThreads(CHANNEL, 30);
  const p = message(CHANNEL, T0 - 7200, ME, 'parent x');
  const r1 = message(CHANNEL, T0 - 7100, ME, 'reply x1', { thread_ts: p.ts });
  const incoming = message(CHANNEL, T0 - 7000, 'UADA', 'question in my own thread', { thread_ts: p.ts });
  const r2 = message(CHANNEL, T0 - 6900, ME, 'reply x2', { thread_ts: p.ts });
  world.messages.push(p, r1, incoming, r2);
  store.touchThread(db, CHANNEL, p.ts, r2.ts);
  items.push(backlog.aroundMessage(r1.ts, p.ts, true), backlog.aroundMessage(r2.ts, p.ts, true), backlog.aroundMessage(incoming.ts, p.ts));
  backlog.save(db, CHANNEL, 'channel', items);
  const runs = await empty([CHANNEL], 6);
  assert.ok(runs > 0, 'backlog not empty after 6 runs');
  assert.ok(store.getMessage(db, CHANNEL, incoming.ts), 'incoming message missing');
  assert.ok(store.getMessage(db, CHANNEL, r2.ts), 'own reply missing although the channel now has an incoming message');
});

test('two replies of yours in the same thread do not merge into one window, so a reply in between is not treated as covered', () => {
  const T = '1700000000.000100';
  const r1 = backlog.aroundMessage('1700000100.000000', T, true);
  const r2 = backlog.aroundMessage('1700000300.000000', T, true);
  const rest = backlog.merge([r1, r2]);
  assert.equal(rest.length, 2, 'each own reply keeps its own window');
  assert.equal(backlog.covered(rest, 1700000200, T), false, 'the reply in between is not covered');
  assert.equal(backlog.covered(rest, 1700000100, T), true, 'the own reply itself stays covered');
  const h1 = backlog.aroundMessage('1700000100.000000', null, true);
  const h2 = backlog.aroundMessage('1700000300.000000', null, true);
  assert.equal(backlog.covered(backlog.merge([h1, h2]), 1700000200, null), false, 'same for top-level messages');
});
