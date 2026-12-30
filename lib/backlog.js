/**
 * backlog.js - what still has to be caught up in a single conversation (meta `backlog:<channel>`).
 *
 * Contract: a backlog is `{type, items}`; an item is a window in Slack seconds:
 *   {t:'v', from, until}      history of the conversation (until null = up to now). `gap: true` = a period the search
 *                             could not read (`gapFrom`/`gapUntil` = the part of the window that is the gap): each parent
 *                             with replies in that part gets a thread window ending at `gapUntil`. `own: true` = window
 *                             around a top-level message of yours: never merged with other history, and not counted as
 *                             open backlog (lib/conversations.js), because it makes nothing else storable
 *   {t:'t', ts, from, until}  replies in thread `ts`. `known: true` = checked only because the parent is known (no sign of
 *                             replies), runs after everything new. `own: true` = window around a reply of yours
 *   {t:'z', from, threads}    messages after `from` count only if the channel turns out to be one-on-one (check pending);
 *                             `threads` = threads of the waiting replies (the search stops returning them after 24 hours)
 * `save` replaces the backlog of a conversation (empty = delete), `loadAll` reads all of them.
 * Not included: fetching, deciding what is relevant (lib/catchup.js).
 */

const store = require('./db');

const PREFIX = 'backlog:';
const EPS = 0.000001;

/**
 * Part of a window that is the gap. Entries without gapFrom/gapUntil: from `from`, end unknown (null = open),
 * because their `until` may already be the edge of a partially read window.
 */
const gapStart = (i) => (i.gapFrom !== undefined ? i.gapFrom : i.from);
const gapEnd = (i) => (i.gapUntil !== undefined ? i.gapUntil : null);

/** Carry the flags of `i` over to window `target`: the gap part as an envelope, `known` only if both are. */
function adopt(target, i) {
  if (i.gap) {
    const had = target.gap;
    target.gap = true;
    target.gapFrom = had ? Math.min(gapStart(target), gapStart(i)) : gapStart(i);
    const until = had ? [gapEnd(target), gapEnd(i)] : [gapEnd(i)];
    target.gapUntil = until.includes(null) ? null : Math.max(...until);
  }
  if (!i.known) delete target.known;
  if (!i.own) delete target.own; // an `own` window that overlaps other history is no longer one
}

/** Merge windows with the same key into one enclosing window (smallest from, largest until, null = open). */
function merge(items) {
  const grouped = new Map();
  for (const i of items) {
    // `own` windows are never merged: an enclosing `own` window would treat other people's messages in
    // between as covered and drop them, without keeping the backlog open.
    const key = i.own ? `${i.t}|${i.ts || ''}|${i.from}` : i.t === 't' ? `t|${i.ts}` : i.t;
    const old = grouped.get(key);
    if (!old) {
      grouped.set(key, { ...i });
      continue;
    }
    old.from = Math.min(old.from, i.from);
    adopt(old, i);
    if (i.t === 'z') old.threads = [...new Set([...(old.threads || []), ...(i.threads || [])])];
    if (i.t !== 'z') old.until = old.until === null || i.until === null ? null : Math.max(old.until, i.until);
  }
  return [...grouped.values()];
}

/** Unite the windows of a run: overlapping ones of the same kind (history, or per thread) become one. */
function unite(items) {
  const grouped = new Map();
  for (const i of items) {
    const key = i.t === 't' ? `t|${i.ts}` : i.t;
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push({ ...i });
  }
  const output = [];
  for (const list of grouped.values()) {
    list.sort((a, b) => a.from - b.from);
    let cur = list[0];
    for (const n of list.slice(1)) {
      const reaches = cur.t === 'z' || cur.until === null || n.from <= cur.until;
      if (reaches) {
        adopt(cur, n);
        if (cur.t !== 'z') cur.until = cur.until === null || n.until === null ? null : Math.max(cur.until, n.until);
      } else {
        output.push(cur);
        cur = n;
      }
    }
    output.push(cur);
  }
  return output;
}

function loadAll(db) {
  const output = new Map();
  for (const r of db.prepare(`SELECT key, value FROM meta WHERE key LIKE '${PREFIX}%'`).all()) {
    try {
      const v = JSON.parse(r.value);
      if (v && Array.isArray(v.items)) output.set(r.key.slice(PREFIX.length), v);
    } catch {
      // broken entry: ignore it, the search path finds the messages again
    }
  }
  return output;
}

function save(db, channel, type, items) {
  const rest = merge(items);
  if (!rest.length) {
    db.prepare('DELETE FROM meta WHERE key = ?').run(PREFIX + channel);
    return;
  }
  store.setMeta(db, PREFIX + channel, JSON.stringify({ type, items: rest }));
}

/** Is the message inside a backlog window (so that window fetches it anyway)? */
function covered(items, tsSec, thread) {
  return items.some((i) => {
    if (i.t === 'z') return false;
    if (i.t === 't') return thread === i.ts && tsSec >= i.from && (i.until === null || tsSec <= i.until);
    return !thread && tsSec >= i.from && (i.until === null || tsSec <= i.until);
  });
}

/** Window around exactly one message (error in handle, unclear single fetch); `own`: a message of yours. */
function aroundMessage(tsText, thread, own = false) {
  const t = Number(tsText);
  const stamp = own ? { own: true } : {};
  return thread
    ? { t: 't', ts: thread, from: t - EPS, until: t + EPS, ...stamp }
    : { t: 'v', from: t - EPS, until: t + EPS, ...stamp };
}

module.exports = {
  merge, unite, loadAll, save, covered, aroundMessage, gapStart, gapEnd, EPS,
};
