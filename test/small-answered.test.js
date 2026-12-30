/**
 * In a small channel, a message of yours without a thread settles everything older in the conversation (as in a group
 * DM), also for an incoming message that is caught up late. In a large channel only a reply in the thread counts.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const store = require('../lib/db');
const { tempDir } = require('./helpers/temp');
const { handleMessage } = require('../daemon');

const ME = 'UME';
const T0 = 1_765_000_000;

function setup() {
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  const capture = { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: [], small: 6 };
  const ctx = { me: ME, capture, isOwnThread: (c, t) => store.isOwnThread(db, c, t) };
  return { db, ctx };
}
const setFlags = (db, id, small) => {
  store.upsertChannel(db, { id, type: 'channel' });
  store.setChannelFlags(db, id, { extShared: 0, guests: 0, oneOnOne: 0, people: small ? 4 : 30, small });
};
const event = (channel, ts, user, text, extra = {}) => ({ type: 'message', channel, channel_type: 'channel', user, text, ts: `${T0 + ts}.000100`, ...extra });
const status = (db, channel, ts) => db.prepare('SELECT status FROM messages WHERE channel = ? AND ts = ?').get(channel, `${T0 + ts}.000100`).status;

test('your message without a thread in a small channel settles older incoming messages there, not in other channels', () => {
  const { db, ctx } = setup();
  setFlags(db, 'C0SMALL01', 1);
  setFlags(db, 'C0SMALL02', 1);
  handleMessage(db, ctx, event('C0SMALL01', 10, 'UADA', 'Could you send me the draft?'));
  handleMessage(db, ctx, event('C0SMALL02', 11, 'UADA', 'Another channel'));
  handleMessage(db, ctx, event('C0SMALL01', 20, ME, 'Will do'));
  assert.equal(status(db, 'C0SMALL01', 10), 'done');
  assert.equal(status(db, 'C0SMALL02', 11), 'open');
});

test('an incoming message caught up late that you already answered is done', () => {
  const { db, ctx } = setup();
  setFlags(db, 'C0SMALL01', 1);
  handleMessage(db, ctx, event('C0SMALL01', 20, ME, 'Will do'));
  handleMessage(db, { ...ctx, caughtUp: true }, event('C0SMALL01', 10, 'UADA', 'Could you send me the draft?'));
  assert.equal(status(db, 'C0SMALL01', 10), 'done');
});

test('control: in a large channel (mention) your message without a thread settles nothing', () => {
  const { db, ctx } = setup();
  setFlags(db, 'C0LARGE01', 0);
  handleMessage(db, ctx, event('C0LARGE01', 10, 'UADA', `<@${ME}> do you have a minute?`));
  handleMessage(db, ctx, event('C0LARGE01', 20, ME, 'something without a thread'));
  assert.equal(status(db, 'C0LARGE01', 10), 'open');
});

test('control: without capture.small a channel with small = 1 settles nothing either', () => {
  const { db, ctx } = setup();
  setFlags(db, 'C0SMALL01', 1);
  handleMessage(db, ctx, event('C0SMALL01', 10, 'UADA', `<@${ME}> question with a mention`));
  const output = { ...ctx, capture: { ...ctx.capture, small: 0 } };
  handleMessage(db, output, event('C0SMALL01', 20, ME, 'Will do'));
  assert.equal(status(db, 'C0SMALL01', 10), 'open');
});
