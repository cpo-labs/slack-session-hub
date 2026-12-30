/**
 * db.js - SQLite inbox via node:sqlite (no native build).
 *
 * The database lives outside the repository on purpose (default ~/.slack-hub/inbox.db): it holds
 * real messages and must never end up in a commit or in a file-sync folder.
 */

const fs = require('fs');
const path = require('path');
const { privateDir, privateFile } = require('./private-files');
const { DatabaseSync } = loadSqlite();

/** Older Node versions print an ExperimentalWarning for node:sqlite; keep it out of the output of the CLI. */
function loadSqlite() {
  const { emitWarning } = process;
  process.emitWarning = (warning, ...rest) => {
    if (!/SQLite/.test(String(warning))) emitWarning.call(process, warning, ...rest);
  };
  try {
    return require('node:sqlite');
  } finally {
    process.emitWarning = emitWarning;
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  channel       TEXT NOT NULL,
  ts            TEXT NOT NULL,
  thread_ts     TEXT,
  user          TEXT,
  text          TEXT,                    -- current version
  kind          TEXT NOT NULL,           -- im|mpim|mention|thread|watchlist|small|self
  status        TEXT NOT NULL DEFAULT 'open',
  raw           TEXT,                    -- the message itself as JSON, never the event envelope
  inserted_at   TEXT NOT NULL DEFAULT (datetime('now')),
  seq           INTEGER,                 -- new number on every insert, edit and deletion
  previous_text TEXT,                    -- version before the last edit
  changed_at    TEXT,
  deleted       INTEGER DEFAULT 0,
  PRIMARY KEY (channel, ts)
);
CREATE INDEX IF NOT EXISTS idx_messages_status ON messages (status, kind);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_seq ON messages (seq);
CREATE TABLE IF NOT EXISTS threads (
  channel      TEXT NOT NULL,
  thread_ts    TEXT NOT NULL,
  last_self_ts TEXT,
  PRIMARY KEY (channel, thread_ts)
);
CREATE TABLE IF NOT EXISTS channels (
  id         TEXT PRIMARY KEY,
  name       TEXT,
  type       TEXT,
  updated_at TEXT,
  ext_shared INTEGER,                    -- 1 shared with another organization, 0 no, NULL unknown
  guests     INTEGER,                    -- 1 at least one guest is a member, 0 no, NULL unknown
  one_on_one INTEGER,                    -- 1 exactly one other person besides you
  people     INTEGER,                    -- people without bots (including you), NULL unknown
  small      INTEGER                     -- 1 at most capture.small people, 0 more, NULL unknown
);
CREATE TABLE IF NOT EXISTS cursors (
  channel TEXT PRIMARY KEY,
  last_ts TEXT
);
CREATE TABLE IF NOT EXISTS meta (
  key   TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS users (
  id     TEXT PRIMARY KEY,
  name   TEXT,
  guest  INTEGER,                        -- 1 guest, 0 no guest, NULL unknown
  team   TEXT,
  is_bot INTEGER                         -- 1 bot, app or deactivated account
);
`;

/** Prepared statements per database. Catch-up asks the same few questions for thousands of search hits. */
const statements = new WeakMap();
function prepared(db, sql) {
  if (!statements.has(db)) statements.set(db, new Map());
  const known = statements.get(db);
  if (!known.has(sql)) known.set(sql, db.prepare(sql));
  return known.get(sql);
}

/** Writes atomically; joins a transaction that is already running. */
function inTx(db, fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

function nextSeq(db) {
  return db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM messages').get().n;
}

function openDb(file) {
  privateDir(path.dirname(file));
  // SQLite gives -wal and -shm the mode of the database, but left-over ones keep theirs.
  for (const f of [file, `${file}-wal`, `${file}-shm`]) if (f === file || fs.existsSync(f)) privateFile(f);
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  return db;
}

function setMeta(db, key, value) {
  prepared(
    db, 'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value));
}

function getMeta(db, key) {
  const row = prepared(db, 'SELECT value FROM meta WHERE key = ?').get(key);
  return row ? row.value : null;
}

function bumpMeta(db, key) {
  const cur = Number(getMeta(db, key) || 0);
  setMeta(db, key, cur + 1);
}

/** Time of the last edit from the stored JSON (0 = never edited). */
function editedTs(raw) {
  try {
    const e = JSON.parse(raw).edited;
    return e && e.ts ? Number(e.ts) : 0;
  } catch {
    return 0;
  }
}

/**
 * Stores a message. Returns 'added' | 'changed' | 'same' (nothing to do).
 * Added and changed assign a new sequence number; the same message with the same text (catch-up,
 * duplicate delivery) changes nothing. `text` is always the current version, `raw` always the
 * message itself. msg.before: text before an edit, when the message is first seen through that edit.
 */
function upsertMessage(db, msg) {
  return inTx(db, () => {
    const text = msg.text || '';
    const old = db
      .prepare('SELECT text, raw FROM messages WHERE channel = ? AND ts = ?')
      .get(msg.channel, msg.ts);
    if (!old) {
      const changed = msg.before !== undefined && msg.before !== text;
      db.prepare(
        `INSERT INTO messages (channel, ts, thread_ts, user, text, kind, raw, seq,
                               previous_text, changed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        msg.channel, msg.ts, msg.threadTs || null, msg.user || null, text, msg.kind,
        msg.raw || null, nextSeq(db),
        changed ? msg.before : null, changed ? new Date().toISOString() : null,
      );
      return 'added';
    }
    const newVersion = editedTs(msg.raw);
    const oldVersion = editedTs(old.raw);
    // An older version that arrives late is ignored. With identical text, only a newer edit
    // (for example changed blocks) counts as a change.
    if (newVersion < oldVersion || (old.text === text && newVersion <= oldVersion)) {
      if (!old.raw && msg.raw) {
        db.prepare('UPDATE messages SET raw = ? WHERE channel = ? AND ts = ?')
          .run(msg.raw, msg.channel, msg.ts);
      }
      return 'same';
    }
    db.prepare(
      `UPDATE messages SET text = ?, previous_text = ?, changed_at = ?, raw = COALESCE(?, raw),
                           seq = ?
       WHERE channel = ? AND ts = ?`,
    ).run(text, old.text, new Date().toISOString(), msg.raw || null, nextSeq(db),
          msg.channel, msg.ts);
    return 'changed';
  });
}

/** Deletion: marks the stored message and assigns a new sequence number. Unknown messages stay unknown, but are noted. */
function markDeleted(db, channel, ts) {
  return inTx(db, () => {
    const old = db.prepare('SELECT deleted FROM messages WHERE channel = ? AND ts = ?').get(channel, ts);
    // A running catch-up fetch may still deliver a message that is unknown right now. The note makes sure
    // it is then treated as deleted.
    if (!old) setMeta(db, `deleted_live:${channel}|${ts}`, Math.floor(Date.now() / 1000));
    if (!old || old.deleted) return 'same';
    db.prepare(
      'UPDATE messages SET deleted = 1, changed_at = ?, seq = ? WHERE channel = ? AND ts = ?',
    ).run(new Date().toISOString(), nextSeq(db), channel, ts);
    return 'deleted';
  });
}

function getMessage(db, channel, ts) {
  if (!ts) return null; // a deletion event has no ts of its own
  return prepared(db, 'SELECT * FROM messages WHERE channel = ? AND ts = ?').get(channel, ts) || null;
}

/** Does the store hold any message of this conversation? Then your own messages count there too. */
function hasMessages(db, channel) {
  return !!prepared(db, 'SELECT 1 FROM messages WHERE channel = ? LIMIT 1').get(channel);
}

function touchThread(db, channel, threadTs, selfTs) {
  db.prepare(
    `INSERT INTO threads (channel, thread_ts, last_self_ts) VALUES (?, ?, ?)
     ON CONFLICT(channel, thread_ts) DO UPDATE SET last_self_ts = CASE WHEN threads.last_self_ts IS NULL
       OR CAST(excluded.last_self_ts AS REAL) > CAST(threads.last_self_ts AS REAL) THEN excluded.last_self_ts
       ELSE threads.last_self_ts END`
  ).run(channel, threadTs, selfTs || null); // only move forward: an older message of yours must not reset the value
}

function isOwnThread(db, channel, threadTs) {
  return !!prepared(db, 'SELECT 1 FROM threads WHERE channel = ? AND thread_ts = ?')
    .get(channel, threadTs);
}

/** You replied yourself -> everything older in the conversation or thread is done. */
function markAnswered(db, channel, threadTs, selfTs) {
  if (threadTs) {
    db.prepare(
      `UPDATE messages SET status = 'done'
       WHERE channel = ? AND (thread_ts = ? OR ts = ?) AND ts <= ? AND status = 'open'`
    ).run(channel, threadTs, threadTs, selfTs); // ts = threadTs: the message you are replying to
  } else {
    db.prepare(
      `UPDATE messages SET status = 'done'
       WHERE channel = ? AND ts <= ? AND status = 'open'`
    ).run(channel, selfTs);
  }
}

/**
 * Mirror of markAnswered for an incoming message that is stored late: done if a later message of yours, already
 * stored, answers it (in a thread: parent and replies of that thread; without a thread only where that is enough).
 */
function markAnsweredLater(db, { channel, ts, threadTs }, plainReplyCounts) {
  db.prepare(
    `UPDATE messages SET status = 'done'
     WHERE channel = ? AND ts = ? AND status = 'open' AND EXISTS (
       SELECT 1 FROM messages s WHERE s.channel = messages.channel AND s.kind = 'self' AND s.ts > messages.ts
         AND (s.thread_ts IN (?, ?) OR (s.thread_ts IS NULL AND ?)))`
  ).run(channel, ts, threadTs, ts, plainReplyCounts ? 1 : 0);
}

function setCursor(db, channel, lastTs) {
  db.prepare(
    `INSERT INTO cursors (channel, last_ts) VALUES (?, ?)
     ON CONFLICT(channel) DO UPDATE SET last_ts = MAX(cursors.last_ts, excluded.last_ts)`
  ).run(channel, lastTs);
}

function getCursor(db, channel) {
  const row = db.prepare('SELECT last_ts FROM cursors WHERE channel = ?').get(channel);
  return row ? row.last_ts : null;
}

function upsertChannel(db, { id, name, type }) {
  db.prepare(
    `INSERT INTO channels (id, name, type, updated_at) VALUES (?, ?, ?, datetime('now'))
     ON CONFLICT(id) DO UPDATE SET
       name = COALESCE(excluded.name, channels.name),
       type = COALESCE(excluded.type, channels.type),
       updated_at = excluded.updated_at`
  ).run(id, name || null, type || null);
}

/** Set channel attributes; undefined keeps the value, null means "unknown". */
function setChannelFlags(db, id, { extShared, guests, oneOnOne, people, small }) {
  upsertChannel(db, { id });
  const parts = [];
  const values = [];
  const attrs = [['ext_shared', extShared], ['guests', guests], ['one_on_one', oneOnOne], ['people', people], ['small', small]];
  for (const [column, value] of attrs) {
    if (value === undefined) continue;
    parts.push(`${column} = ?`);
    values.push(value);
  }
  if (parts.length) db.prepare(`UPDATE channels SET ${parts.join(', ')} WHERE id = ?`).run(...values, id);
}

function getChannel(db, id) {
  return prepared(db, 'SELECT * FROM channels WHERE id = ?').get(id) || null;
}

/** Set user attributes; undefined or null never overwrites a known value. */
function setUserFlags(db, id, { name, guest, team, isBot }) {
  db.prepare(
    `INSERT INTO users (id, name, guest, team, is_bot) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = COALESCE(excluded.name, users.name),
       guest = COALESCE(excluded.guest, users.guest),
       team = COALESCE(excluded.team, users.team),
       is_bot = COALESCE(excluded.is_bot, users.is_bot)`,
  ).run(id, name ?? null, guest ?? null, team ?? null, isBot ?? null);
}

function getUser(db, id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id) || null;
}

module.exports = {
  inTx, getMessage, hasMessages, markDeleted, setChannelFlags, getChannel, setUserFlags, getUser,
  openDb, setMeta, getMeta, bumpMeta, upsertMessage, touchThread, isOwnThread,
  markAnswered, markAnsweredLater, setCursor, getCursor, upsertChannel,
};
