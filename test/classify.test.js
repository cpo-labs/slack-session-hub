const { test } = require('node:test');
const assert = require('node:assert');
const { classify, sinceToTs } = require('../lib/classify');

const ME = 'U0EXAMPLE1';
const baseCtx = (capture, ownThreads = []) => ({
  me: ME,
  capture: { im: false, mpim: false, mentions: true, ownThreads: true, watchlist: [], ...capture },
  isOwnThread: (channel, ts) => ownThreads.includes(`${channel}:${ts}`),
});

test('a DM is NOT stored while capture.im is off', () => {
  const ev = { channel: 'D1', channelType: 'im', user: 'U2', text: 'hi', ts: '1', threadTs: null };
  assert.equal(classify(ev, baseCtx({})), null);
});

test('a DM is stored with capture.im', () => {
  const ev = { channel: 'D1', channelType: 'im', user: 'U2', text: 'hi', ts: '1', threadTs: null };
  assert.equal(classify(ev, baseCtx({ im: true })), 'im');
});

test('your own DM message is kind self', () => {
  const ev = { channel: 'D1', channelType: 'im', user: ME, text: 'ok', ts: '1', threadTs: null };
  assert.equal(classify(ev, baseCtx({ im: true })), 'self');
});

test('a mention in a channel is recognized', () => {
  const ev = { channel: 'C1', channelType: 'channel', user: 'U2', text: `hey <@${ME}> have a look`, ts: '1', threadTs: null };
  assert.equal(classify(ev, baseCtx({})), 'mention');
});

test('a channel message without mention, thread or watchlist is dropped', () => {
  const ev = { channel: 'C1', channelType: 'channel', user: 'U2', text: 'lunch?', ts: '1', threadTs: null };
  assert.equal(classify(ev, baseCtx({})), null);
});

test('a reply in your own thread is stored', () => {
  const ev = { channel: 'C1', channelType: 'channel', user: 'U2', text: 'about that:', ts: '2', threadTs: '1' };
  assert.equal(classify(ev, baseCtx({}, ['C1:1'])), 'thread');
});

test('a watchlist channel stores everything, including self', () => {
  const ctx = baseCtx({ watchlist: ['C9'] });
  assert.equal(classify({ channel: 'C9', channelType: 'channel', user: 'U2', text: 'x', ts: '1' }, ctx), 'watchlist');
  assert.equal(classify({ channel: 'C9', channelType: 'channel', user: ME, text: 'x', ts: '2' }, ctx), 'self');
});

test('sinceToTs computes 24h correctly', () => {
  const now = 1_700_000_000_000;
  assert.equal(sinceToTs('24h', now), String(1_700_000_000 - 86400));
  assert.equal(sinceToTs('nonsense', now), null);
});
