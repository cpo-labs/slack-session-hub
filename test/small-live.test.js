/**
 * handleMessage and the live path with a fake Slack and a simulated clock.
 * A small channel (at most capture.small people, you included, bots not) is stored as `small` without a mention. Its size
 * is settled before storing, with one member request and one conversations.info. Large channels are not stored, and user
 * lookups stop at small + 1 people. Results are fresh for one hour, a failed check is retried after 10 minutes, a join
 * invalidates the result. The log line `small channel=<id> ...` contains no names.
 */

const test = require('node:test');
const { afterEach } = test;
const assert = require('node:assert/strict');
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
const USERS = [
  person(ME), person('UADA'), person('UBRUNO'), person('UCLEO'),
  { ...person('UBOT1'), is_bot: true }, { ...person('UBOT2'), is_bot: true },
  ...many(60).map(person), ...many(3, 'UNEW').map(person),
];

afterEach(() => assertNoViolations());

function setup(conversations, small = 6) {
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  const clock = fakeClock(T0);
  const slack = createFakeSlack({ clock, conversations, users: USERS });
  const throttle = createThrottle({ now: clock.now, sleep: clock.sleep });
  const capture = { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: [], ...(small === null ? {} : { small }) }; // null: the switch is missing
  const log = [];
  const deps = { client: slack.client, db, throttle, me: ME, now: clock.now, config: { capture }, log: (z) => log.push(z) };
  const ctx = { me: ME, capture, isOwnThread: (c, t) => store.isOwnThread(db, c, t) };
  const live = createLive({ db, ctx, deps, handle: handleMessage, log: () => {} });
  return { db, slack, clock, deps, ctx, live, log };
}

const channel = (id, members, extra = {}) => ({ id, type: 'channel', name: `geheim-${id.toLowerCase()}`, members, ...extra });
let num = 0;
const message = (channel, user, text = 'Could you send me the draft?', extra = {}) => {
  num += 1;
  return { type: 'message', channel, channel_type: 'channel', user, text, ts: `${T0 + 10}.${String(num).padStart(6, '0')}`, ...extra };
};
/** Let a message arrive live and wait for the check and the enrichment after it. */
async function receive(w, m) {
  const { res, later } = w.live.onMessage(m);
  await later;
  await new Promise((r) => setTimeout(r, 25));
  return res;
}
const row = (db, m) => db.prepare('SELECT * FROM messages WHERE channel = ? AND ts = ?').get(m.channel, m.ts);
const rows = (db, c) => db.prepare('SELECT * FROM channels WHERE id = ?').get(c);
const fetches = (w, method) => w.slack.countCalls(method);

test('first message in an unknown channel with you and 3 others: small, one member request, one conversations.info', async () => {
  const w = setup([channel('C0SMALL01', [ME, 'UADA', 'UBRUNO', 'UCLEO'])]);
  const m = message('C0SMALL01', 'UADA');
  const res = await receive(w, m);
  assert.equal(res.stored, false, 'not stored right away: the size has to be settled first');
  assert.equal(row(w.db, m).kind, 'small');
  assert.equal(fetches(w, 'conversations.members'), 1, 'exactly one request over the whole handling including enrichment');
  assert.equal(fetches(w, 'conversations.info'), 1);
  const c = rows(w.db, 'C0SMALL01');
  assert.deepEqual([c.small, c.people, c.ext_shared, c.one_on_one, c.guests], [1, 4, 0, 0, 0]);
  const later = message('C0SMALL01', 'UBRUNO');
  await receive(w, later);
  assert.equal(row(w.db, later).kind, 'small', 'the next message is stored immediately');
  assert.equal(fetches(w, 'conversations.members'), 1);
});

test('4 people and 1 bot: small, people = 4; bots do not count', async () => {
  const w = setup([channel('C0SMALL02', [ME, 'UADA', 'UBRUNO', 'UBOT1', 'UCLEO'])]);
  const m = message('C0SMALL02', 'UCLEO');
  await receive(w, m);
  assert.equal(row(w.db, m).kind, 'small');
  const c = rows(w.db, 'C0SMALL02');
  assert.deepEqual([c.small, c.people, c.ext_shared], [1, 4, 0]);
});

test('7 people and 2 bots: not stored, small = 0', async () => {
  const w = setup([channel('C0LARGE01', [ME, 'UBOT1', ...many(6), 'UBOT2'])]);
  const m = message('C0LARGE01', 'UMANY00');
  await receive(w, m);
  assert.equal(row(w.db, m), undefined);
  assert.equal(rows(w.db, 'C0LARGE01').small, 0);
});

test('51 people: not stored, at most 7 user lookups; no further request within an hour, exactly one after 61 minutes', async () => {
  const w = setup([channel('C0LARGE02', [ME, ...many(50)])]);
  const firstMessage = message('C0LARGE02', 'UMANY00');
  await receive(w, firstMessage);
  assert.equal(row(w.db, firstMessage), undefined);
  assert.equal(rows(w.db, 'C0LARGE02').small, 0);
  assert.ok(fetches(w, 'users.info') <= 7, `user lookups ${fetches(w, 'users.info')}`);
  assert.equal(fetches(w, 'users.list'), 0);
  assert.equal(fetches(w, 'conversations.members'), 1);
  await receive(w, message('C0LARGE02', 'UMANY01'));
  await w.clock.sleep(30 * MIN);
  await receive(w, message('C0LARGE02', 'UMANY02'));
  assert.equal(fetches(w, 'conversations.members'), 1, 'no further request within an hour');
  await w.clock.sleep(31 * MIN);
  await receive(w, message('C0LARGE02', 'UMANY03'));
  assert.equal(fetches(w, 'conversations.members'), 2, 'exactly one new request after 61 minutes');
});

test('members unreadable: not stored, small NULL, no names in the log, retry after 10 minutes at the earliest', async () => {
  const w = setup([channel('C0SMALL06', [ME, 'UADA', 'UBRUNO'])]);
  w.slack.failOn('conversations.members');
  const firstMessage = message('C0SMALL06', 'UADA');
  await receive(w, firstMessage);
  assert.equal(row(w.db, firstMessage), undefined);
  assert.equal(rows(w.db, 'C0SMALL06').small, null);
  assert.ok(w.log.includes('small channel=C0SMALL06 people=? result=null'), `log: ${JSON.stringify(w.log)}`);
  assert.ok(w.log.every((z) => !z.includes('geheim-') && !z.includes('Could you')), 'neither channel names nor message text in the log');
  assert.equal(fetches(w, 'conversations.members'), 1);
  w.slack.heal('conversations.members');
  await w.clock.sleep(9 * MIN);
  await receive(w, message('C0SMALL06', 'UADA'));
  assert.equal(fetches(w, 'conversations.members'), 1, 'no request after 9 minutes');
  await w.clock.sleep(2 * MIN);
  const late = message('C0SMALL06', 'UBRUNO');
  await receive(w, late);
  assert.equal(fetches(w, 'conversations.members'), 2, 'exactly one after 11 minutes');
  assert.equal(row(w.db, late).kind, 'small');
});

test('somebody joins a channel of 6: the next message is no longer stored (7 people)', async () => {
  const members = [ME, ...many(5)];
  const w = setup([channel('C0SMALL07', members)]);
  const before = message('C0SMALL07', 'UMANY00');
  await receive(w, before);
  assert.equal(row(w.db, before).kind, 'small', 'six people are still small');
  members.push('UNEW00');
  await w.live.onMember({ type: 'member_joined_channel', channel: 'C0SMALL07', channel_type: 'C', user: 'UNEW00' });
  const afterwards = message('C0SMALL07', 'UMANY01');
  await receive(w, afterwards);
  assert.equal(row(w.db, afterwards), undefined);
  assert.equal(rows(w.db, 'C0SMALL07').small, 0);
});

test('a result older than an hour is renewed before storing, also for small = 1', async () => {
  const members = [ME, 'UADA', 'UBRUNO'];
  const w = setup([channel('C0SMALL08', members)]);
  await receive(w, message('C0SMALL08', 'UADA'));
  assert.equal(rows(w.db, 'C0SMALL08').small, 1);
  members.push(...many(6)); // grown without an event
  await w.clock.sleep(61 * MIN);
  const m = message('C0SMALL08', 'UADA');
  await receive(w, m);
  assert.equal(row(w.db, m), undefined);
  assert.equal(rows(w.db, 'C0SMALL08').small, 0);
});

test('a Slack Connect channel (ext_shared = 1) is not stored', async () => {
  const w = setup([channel('C0EXT0001', [ME, 'UADA', 'UBRUNO', 'UCLEO'], { extShared: true })]);
  const m = message('C0EXT0001', 'UADA');
  await receive(w, m);
  assert.equal(row(w.db, m), undefined);
  assert.equal(rows(w.db, 'C0EXT0001').ext_shared, 1);
});

test('your own message in a new small channel is stored as self', async () => {
  const w = setup([channel('C0SMALL09', [ME, 'UADA', 'UBRUNO'])]);
  const m = message('C0SMALL09', ME, 'Will do');
  await receive(w, m);
  assert.equal(row(w.db, m).kind, 'self');
});

test('control: with capture.small missing or 0 a small channel without a mention is not stored and gets no size', async () => {
  for (const small of [null, 0]) {
    const w = setup([channel('C0SMALL10', [ME, 'UADA', 'UBRUNO', 'UCLEO'])], small);
    const m = message('C0SMALL10', 'UADA');
    await receive(w, m);
    assert.equal(row(w.db, m), undefined);
    assert.equal(rows(w.db, 'C0SMALL10').small, null);
    assert.ok(w.log.every((z) => !z.startsWith('small channel=')));
  }
});

test('a join with a failing conversations.info leaves the size unclear, but the message is not lost', async () => {
  const members = [ME, 'UADA', 'UBRUNO', 'UCLEO'];
  const w = setup([channel('C0SMALL19', members)]);
  await receive(w, message('C0SMALL19', 'UADA'));
  assert.equal(rows(w.db, 'C0SMALL19').small, 1);
  members.push('UNEW00');
  w.slack.failOn('conversations.info');
  await w.clock.sleep(5 * MIN);
  await w.live.onMember({ type: 'member_joined_channel', channel: 'C0SMALL19', channel_type: 'C', user: 'UNEW00' });
  w.slack.heal('conversations.info');
  assert.notEqual(rows(w.db, 'C0SMALL19').small, 1, 'external sharing unknown: small does not count as settled');
  assert.ok(w.log.some((z) => z.startsWith('small channel=C0SMALL19')), 'the check is in the log');
  await w.clock.sleep(11 * MIN);
  const m = message('C0SMALL19', 'UBRUNO');
  await receive(w, m);
  assert.equal(row(w.db, m)?.kind, 'small', 'stored after the retry');
});
