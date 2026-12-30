/**
 * Edited and deleted messages, with handleMessage as the only way in.
 * An edit sets the new text (the previous version stays available), a deletion marks the message, and both assign a
 * new sequence number. Messages with files and thread replies that are also sent to the channel are stored, other
 * subtypes are not. All texts and IDs are made up.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const store = require('../lib/db');
const { tempDir } = require('./helpers/temp');
const { handleMessage } = require('../daemon');

const ME = 'UME';
const capture = { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: ['C0WATCH1'] };

function setup() {
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  // exactly the three keys the daemon passes
  const ctx = { me: ME, capture, isOwnThread: (c, t) => store.isOwnThread(db, c, t) };
  return { db, ctx };
}

const added = (extra = {}) => ({
  type: 'message', channel: 'D0DM0001', channel_type: 'im', user: 'UADA',
  text: 'first version', ts: '1765000100.000100', ...extra,
});

function row(db, ts = '1765000100.000100') {
  return db.prepare('SELECT * FROM messages WHERE ts = ?').get(ts);
}

test('a new message gets a sequence number', () => {
  const { db, ctx } = setup();
  handleMessage(db, ctx, added());
  assert.equal(row(db).seq, 1);
  assert.equal(row(db).deleted, 0);
  handleMessage(db, ctx, added({ ts: '1765000200.000100', text: 'second' }));
  assert.equal(row(db, '1765000200.000100').seq, 2);
});

test('an edit sets the new text, keeps the previous version, gets a new sequence number, and raw is the inner message', () => {
  const { db, ctx } = setup();
  handleMessage(db, ctx, added({ bot_id: 'B0X', app_id: 'A0X', team: 'T0EXAMPLE' }));
  const before = row(db).seq;
  handleMessage(db, ctx, {
    type: 'message', subtype: 'message_changed', channel: 'D0DM0001', channel_type: 'im',
    message: {
      type: 'message', user: 'UADA', text: 'second version', ts: '1765000100.000100',
      bot_id: 'B0X', app_id: 'A0X', team: 'T0EXAMPLE', edited: { user: 'UADA', ts: '1765000150.000000' },
    },
    previous_message: { type: 'message', user: 'UADA', text: 'first version', ts: '1765000100.000100' },
    ts: '1765000150.000200',
  });
  const z = row(db);
  assert.equal(z.text, 'second version');
  assert.equal(z.previous_text, 'first version');
  assert.ok(z.changed_at);
  assert.ok(z.seq > before);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 1, 'no duplicate');
  const raw = JSON.parse(z.raw);
  assert.equal(raw.text, 'second version', 'raw is the message itself, not the envelope');
  assert.equal(raw.subtype, undefined);
  assert.equal(raw.bot_id, 'B0X');
  assert.equal(raw.app_id, 'A0X');
  assert.equal(raw.message, undefined);
});

test('the same message again with the same text changes nothing', () => {
  const { db, ctx } = setup();
  handleMessage(db, ctx, added());
  const before = row(db);
  const res = handleMessage(db, ctx, added());
  assert.equal(res.action, 'same');
  assert.deepEqual(row(db), before);
});

test('an outdated version does not overwrite a newer one', () => {
  const { db, ctx } = setup();
  handleMessage(db, ctx, added({ text: 'added', edited: { user: 'UADA', ts: '1765000500.000000' } }));
  handleMessage(db, ctx, added({ text: 'old', edited: { user: 'UADA', ts: '1765000300.000000' } }));
  assert.equal(row(db).text, 'added');
});

test('an edit of a message that is not stored yet creates it with the new text', () => {
  const { db, ctx } = setup();
  handleMessage(db, ctx, {
    type: 'message', subtype: 'message_changed', channel: 'D0DM0001', channel_type: 'im',
    message: { type: 'message', user: 'UADA', text: 'like this now', ts: '1765000100.000100' },
    previous_message: { type: 'message', user: 'UADA', text: 'like that before', ts: '1765000100.000100' },
  });
  const z = row(db);
  assert.equal(z.text, 'like this now');
  assert.equal(z.previous_text, 'like that before');
  assert.equal(z.kind, 'im');
});

test('a deletion marks the message and assigns a new sequence number', () => {
  const { db, ctx } = setup();
  handleMessage(db, ctx, added());
  handleMessage(db, ctx, added({ ts: '1765000200.000100', text: 'kept' }));
  const before = row(db).seq;
  handleMessage(db, ctx, {
    type: 'message', subtype: 'message_deleted', channel: 'D0DM0001', channel_type: 'im',
    deleted_ts: '1765000100.000100', previous_message: { text: 'first version' },
  });
  const z = row(db);
  assert.equal(z.deleted, 1);
  assert.ok(z.seq > before);
  assert.equal(z.text, 'first version', 'the text stays for traceability');
  assert.equal(row(db, '1765000200.000100').deleted, 0);
  // again: no further sequence number
  const f = z.seq;
  handleMessage(db, ctx, {
    type: 'message', subtype: 'message_deleted', channel: 'D0DM0001', channel_type: 'im', deleted_ts: '1765000100.000100',
  });
  assert.equal(row(db).seq, f);
});

test('deleting an unknown message creates nothing', () => {
  const { db, ctx } = setup();
  handleMessage(db, ctx, {
    type: 'message', subtype: 'message_deleted', channel: 'D0DM0001', channel_type: 'im', deleted_ts: '1765000999.000100',
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);
});

test('a message with a file and a thread reply also sent to the channel are stored', () => {
  const { db, ctx } = setup();
  handleMessage(db, ctx, added({ subtype: 'file_share', files: [{ id: 'F0001' }], text: '' }));
  assert.equal(JSON.parse(row(db).raw).files[0].id, 'F0001');
  // thread_broadcast in the watchlist channel
  handleMessage(db, ctx, {
    type: 'message', subtype: 'thread_broadcast', channel: 'C0WATCH1', channel_type: 'channel',
    user: 'UBRUNO', text: 'also in the channel', ts: '1765000300.000100', thread_ts: '1765000250.000100',
  });
  const z = row(db, '1765000300.000100');
  assert.ok(z);
  assert.equal(z.thread_ts, '1765000250.000100');
  assert.equal(z.kind, 'watchlist');
});

test('other subtypes (joins, topics) are still dropped, bot_message stays', () => {
  const { db, ctx } = setup();
  for (const subtype of ['channel_join', 'channel_topic', 'pinned_item']) {
    handleMessage(db, ctx, added({ subtype, channel: 'C0WATCH1', channel_type: 'channel' }));
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM messages').get().n, 0);
  handleMessage(db, ctx, {
    type: 'message', subtype: 'bot_message', channel: 'C0WATCH1', channel_type: 'channel',
    bot_id: 'B0BOT01', text: 'meldung', ts: '1765000400.000100',
  });
  assert.equal(row(db, '1765000400.000100').user, 'B0BOT01');
});

test('edits and deletions also apply to messages that would not be stored today', () => {
  const { db, ctx } = setup();
  handleMessage(db, ctx, added());
  // DM capture is switched off later: the edit of the stored message still applies
  const close = { ...ctx, capture: { ...capture, im: false } };
  handleMessage(db, close, {
    type: 'message', subtype: 'message_changed', channel: 'D0DM0001', channel_type: 'im',
    message: { type: 'message', user: 'UADA', text: 'changed', ts: '1765000100.000100' },
  });
  assert.equal(row(db).text, 'changed');
});

test('only a live event sets the heartbeat, catching up does not', () => {
  const { db, ctx } = setup();
  handleMessage(db, { ...ctx, caughtUp: true }, added());
  assert.equal(store.getMeta(db, 'heartbeat_at'), null, 'catching up must not make a dead daemon look alive');
  handleMessage(db, ctx, added({ ts: '1765000900.000100' }));
  assert.ok(store.getMeta(db, 'heartbeat_at'));
});

// --- Late and repeated versions -------------------------------

test('a tombstone (deleted parent with replies) counts as a deletion', () => {
  const { db, ctx } = setup();
  handleMessage(db, ctx, added());
  const before = row(db).seq;
  handleMessage(db, ctx, {
    type: 'message', subtype: 'message_changed', channel: 'D0DM0001', channel_type: 'im',
    message: {
      type: 'message', subtype: 'tombstone', user: 'USLACKBOT', text: 'This message was deleted.',
      ts: '1765000100.000100', thread_ts: '1765000100.000100', hidden: true,
    },
  });
  assert.equal(row(db).deleted, 1);
  assert.ok(row(db).seq > before);
  assert.equal(row(db).text, 'first version', 'the placeholder text overwrites nothing');
});

test('a newer version with the same text renews raw, an older one that arrives late does not', () => {
  const { db, ctx } = setup();
  const v = (text, editTs, extra = {}) => added({ text, ...(editTs ? { edited: { user: 'UADA', ts: editTs } } : {}), ...extra });
  handleMessage(db, ctx, v('A'));
  handleMessage(db, ctx, v('A', '1765000300.000000', { blocks: [{ type: 'section', text: 'added' }] }));
  assert.deepEqual(JSON.parse(row(db).raw).blocks, [{ type: 'section', text: 'added' }], 'raw is the current message');
  const seq = row(db).seq;
  handleMessage(db, ctx, v('B', '1765000200.000000')); // late: older than what is stored
  assert.equal(row(db).text, 'A');
  assert.equal(row(db).seq, seq);
  assert.equal(JSON.parse(row(db).raw).edited.ts, '1765000300.000000');
});
