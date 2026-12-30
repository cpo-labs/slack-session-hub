/**
 * classify decides about small channels: a pure function without Slack and without a store.
 * Channel or private group with small = 1 and ext_shared = 0: `small` for messages from others without a mention, also as
 * a thread reply; your own message: `self`. Everything unknown, shared or switched off: null. Watchlist, mention,
 * one-on-one and own threads take precedence.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const { classify } = require('../lib/classify');

const ME = 'UME';
const CHANNEL = 'C0SMALL01';
const capture = (small) => ({ im: true, mpim: true, mentions: true, ownThreads: true, watchlist: ['C0WATCH01'], ...(small === undefined ? {} : { small }) });
const rows = {
  one: { small: 1, ext_shared: 0 },
  null: { small: 0, ext_shared: 0 },
  unclear: { small: null, ext_shared: 0 },
  external: { small: 1, ext_shared: 1 },
  extUnknown: { small: 1, ext_shared: null },
};
const ctx = (row, small = 6, extra = {}) => ({
  me: ME, capture: capture(small), isOwnThread: () => false, smallChannel: () => row, ...extra,
});
const ev = (extra = {}) => ({ channel: CHANNEL, channelType: 'channel', user: 'UADA', text: 'Could you send me the draft?', ts: '1765000000.000100', ...extra });

test('a message from somebody else without a mention in a small channel or small group is kept as small', () => {
  assert.equal(classify(ev(), ctx(rows.one)), 'small');
  assert.equal(classify(ev({ channelType: 'group' }), ctx(rows.one)), 'small');
});

test('so is a thread reply outside your own threads', () => {
  assert.equal(classify(ev({ threadTs: '1765000000.000050' }), ctx(rows.one)), 'small');
});

test('your own message in a small channel is self, even if nothing is stored there yet', () => {
  assert.equal(classify(ev({ user: ME }), ctx(rows.one)), 'self');
  assert.equal(classify(ev({ user: ME, channelType: 'group' }), ctx(rows.one)), 'self');
});

test('small = 0 or NULL and unknown channels are not stored', () => {
  assert.equal(classify(ev(), ctx(rows.null)), null);
  assert.equal(classify(ev(), ctx(rows.unclear)), null);
  assert.equal(classify(ev(), ctx(null)), null);
  assert.equal(classify(ev({ user: ME }), ctx(rows.null)), null);
});

test('control: with capture.small missing or 0 nothing is stored, even if small = 1', () => {
  assert.equal(classify(ev(), { ...ctx(rows.one), capture: capture(undefined) }), null);
  assert.equal(classify(ev(), ctx(rows.one, 0)), null);
  assert.equal(classify(ev({ user: ME }), ctx(rows.one, 0)), null);
});

test('a channel with small = 1 but ext_shared = 1 or NULL (Slack Connect, unknown) is not stored', () => {
  assert.equal(classify(ev(), ctx(rows.external)), null);
  assert.equal(classify(ev(), ctx(rows.extUnknown)), null);
  assert.equal(classify(ev({ user: ME }), ctx(rows.external)), null);
});

test('precedence: watchlist, mention, one-on-one and own thread keep their kind', () => {
  assert.equal(classify(ev({ channel: 'C0WATCH01' }), ctx(rows.one)), 'watchlist');
  assert.equal(classify(ev({ channel: 'C0WATCH01', user: ME }), ctx(rows.one)), 'self');
  assert.equal(classify(ev({ text: `<@${ME}> quick one?` }), ctx(rows.one)), 'mention');
  assert.equal(classify(ev(), ctx(rows.one, 6, { oneOnOne: () => true })), 'mention');
  assert.equal(classify(ev({ threadTs: '1765000000.000050' }), ctx(rows.one, 6, { oneOnOne: () => true })), 'thread');
  assert.equal(classify(ev({ threadTs: '1765000000.000050' }), ctx(rows.one, 6, { isOwnThread: () => true })), 'thread');
});

test('DMs and group DMs are unchanged, the size of a channel does not matter there', () => {
  assert.equal(classify(ev({ channelType: 'im' }), ctx(rows.one)), 'im');
  assert.equal(classify(ev({ channelType: 'mpim' }), ctx(rows.one)), 'mpim');
  assert.equal(classify(ev({ channelType: 'mpim', user: ME }), ctx(rows.one)), 'self');
  assert.equal(classify(ev(), { me: ME, capture: capture(6), isOwnThread: () => false }), null, 'without smallChannel in the context: as before');
});

test('messages from before the activation (smallSince) do not count as small', () => {
  assert.equal(classify(ev({ ts: '1764999000.000100' }), ctx(rows.one, 6, { smallSince: 1765000000 })), null);
  assert.equal(classify(ev({ ts: '1765000100.000100' }), ctx(rows.one, 6, { smallSince: 1765000000 })), 'small');
});
