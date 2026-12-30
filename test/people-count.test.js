/**
 * The number of people without bots per conversation (`channels.people`) is stored with the member request that happens
 * anyway, and refreshed for conversations with messages in the last 30 days.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { tempDir } = require('./helpers/temp');

const store = require('../lib/db');
const enrich = require('../lib/enrich');
const { fakeClock, createFakeSlack, assertNoViolations } = require('./helpers/fake-slack');

test.afterEach(() => assertNoViolations());

const person = (id, extra = {}) => ({ id, real_name: id, team_id: 'T0EXAMPLE', ...extra });
const USERS = [
  person('UME'), person('UADA'), person('UBRUNO'), person('UCLEO'),
  person('UBOT', { is_bot: true }), person('UAPP', { is_app_user: true }), person('UGONE', { deleted: true }),
  person('USLACKBOT'),
  ...[1, 2, 3, 4, 5, 6].map((n) => person(`UMORE${n}`)),
];

function world(conversations) {
  const clock = fakeClock(1_796_000_000);
  const slack = createFakeSlack({ clock, me: 'UME', conversations, users: USERS });
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  store.setMeta(db, 'me', 'UME');
  const log = [];
  const deps = { client: slack.client, db, throttle: slack.throttle, me: 'UME', now: clock.now, log: (z) => log.push(z) };
  return { slack, db, deps, log, clock };
}

const people = (db, id) => store.getChannel(db, id).people;
const message = (db, channel, daysOld) => {
  store.upsertMessage(db, { channel, ts: `1796000000.00000${daysOld % 9}`, user: 'UADA', text: 'Hello', kind: 'watchlist' });
  db.prepare("UPDATE messages SET inserted_at = datetime('now', ?) WHERE channel = ?").run(`-${daysOld} days`, channel);
};

test('reading the members stores the number of people without bots, you included', async () => {
  const w = world([
    { id: 'C0MIXED001', name: 'mixed', type: 'channel', members: ['UME', 'UADA', 'UBRUNO', 'UBOT', 'UAPP', 'UGONE', 'USLACKBOT', 'B0APP'] },
    { id: 'C0WITHOUTME', name: 'plain', type: 'channel', members: ['UADA', 'UBRUNO', 'UCLEO'] },
    { id: 'D0ADA0001', type: 'im', members: ['UME', 'UADA'] },
    { id: 'C0UNCLEAR01', name: 'unclear', type: 'group', members: ['UME', 'UADA', 'UNOBODY'] },
  ]);
  for (const id of ['C0MIXED001', 'C0WITHOUTME', 'D0ADA0001', 'C0UNCLEAR01']) await enrich.enrichChannel(w.deps, id);
  assert.equal(people(w.db, 'C0MIXED001'), 3, 'you, Ada, Bruno; not bots, apps, deactivated accounts or Slackbot');
  assert.equal(people(w.db, 'C0WITHOUTME'), 3);
  assert.equal(people(w.db, 'D0ADA0001'), 2);
  assert.equal(people(w.db, 'C0UNCLEAR01'), 2, 'one member cannot be resolved: the known people count');
  assert.equal(w.slack.countCalls('conversations.members') >= 4, true);
});

test('no additional member request, and a failed request keeps the known value', async () => {
  const w = world([{ id: 'D0ADA0001', type: 'im', members: ['UME', 'UADA'] }]);
  await enrich.enrichChannel(w.deps, 'D0ADA0001');
  assert.equal(w.slack.countCalls('conversations.members'), 1, 'exactly the request that happens anyway');
  w.slack.failOn('conversations.members');
  await enrich.enrichChannel(w.deps, 'D0ADA0001');
  assert.equal(people(w.db, 'D0ADA0001'), 2);
});

test('conversations with messages in the last 30 days are refreshed, older ones are not', async () => {
  const w = world([
    { id: 'C0RECENT00001', name: 'added', type: 'channel', members: ['UME', 'UADA', 'UBRUNO'] },
    { id: 'C0OLD00001', name: 'old', type: 'channel', members: ['UME', 'UADA'] },
  ]);
  message(w.db, 'C0RECENT00001', 2);
  message(w.db, 'C0OLD00001', 45);
  assert.equal(await enrich.refreshChannels(w.deps), 1);
  assert.equal(people(w.db, 'C0RECENT00001'), 3);
  assert.equal(store.getChannel(w.db, 'C0OLD00001'), null, 'the old conversation was not requested');
});

test('known people are a lower bound; the number stays unknown only if nobody can be counted', async () => {
  const w = world([
    { id: 'C0LARGE001', name: 'large', type: 'channel', members: ['UME', ...[1, 2, 3, 4, 5, 6].map((n) => `UMORE${n}`), 'UNOBODY'] },
    { id: 'C0NOBODY1', name: 'nobody', type: 'channel', members: ['UNOBODY', 'UNOONE'] },
  ]);
  for (const id of ['C0LARGE001', 'C0NOBODY1']) await enrich.enrichChannel(w.deps, id);
  assert.equal(people(w.db, 'C0LARGE001'), 7);
  assert.equal(people(w.db, 'C0NOBODY1'), null);
});

test('a missing number is requested again after 10 minutes, not only after 6 hours', async () => {
  const w = world([{ id: 'D0ADA0001', type: 'im', members: ['UME', 'UADA'] }]);
  await enrich.enrichChannel(w.deps, 'D0ADA0001');
  w.db.prepare('UPDATE channels SET people = NULL').run();
  await w.clock.sleep(11 * 60_000);
  await enrich.enrichAfterStore(w.deps, { channel: 'D0ADA0001', channelType: 'im', user: 'UADA' });
  assert.equal(people(w.db, 'D0ADA0001'), 2);
});
