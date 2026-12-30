/**
 * catchup.js - brings messages from an outage (daemon down, connection lost) into the store.
 *
 * Contract: `catchUp(opt)` starts at the watermark (meta `watermark`, Slack time in seconds, plus a 24-hour look-back
 * for edits), uses search.messages to find the conversations where something is missing, and fetches only those. EVERY
 * message, edit, deletion and thread trace goes to `handle` (= handleMessage in daemon.js); this module never writes
 * to `messages` itself. Returns numbers about the run (no texts) and `continueNow` (true: the budget was not enough
 * and the next run should follow immediately; `startCatchUp` does that).
 *
 * Watermark: advances only over periods the search returned completely (lib/search.js: to the start of the run minus
 * 10 minutes; with a truncated search only to the last hit read). Whatever concerns a single conversation (error in
 * handle, failed fetch, page limit, call budget, unclear one-on-one check) is kept as the backlog of that conversation
 * (lib/backlog.js) and worked off by the next run without a search. A backlog older than 24 hours is logged as an
 * ERROR on every run and never dropped. Errors that concern only one conversation (channel_not_found and the like) are
 * logged as an ERROR and hold up nothing else.
 *
 * Call budget and order: a run makes at most MAX_CALLS history calls (the rate limit allows one per minute); the rest
 * stays in the backlog and the next run starts immediately (one WARN line). The work is split into units by rank (RANK):
 * new messages, new messages on the watchlist, gap windows, old edits from the look-back, threads checked only because
 * their parent is known. Each unit gets a share of the remaining budget, so one large conversation does not hold up
 * the others. In channels where not everything counts, exactly the relevant message is fetched, not the history after
 * it. Your own messages are stored right away; an incoming message fetched later that you already answered is marked
 * done while it is stored (handleMessage).
 *
 * Stamps in meta: `discarded:` (fetched, not stored, valid only for exactly this version), `checked:` and
 * `open_checked:` (deletion check), `to_check:` (check queued), `deleted_live:` (live deletion of a message not known
 * yet). They are cleaned up after 3 days, `to_check:` after 30.
 *
 * `startCatchUp` starts runs at startup, after every reconnect, hourly, and as follow-up runs.
 * Not included: live events, sending. All calls go through `throttle`.
 * Relies on: search modifier `after:`, `thread_ts` in the permalink of a hit, searching for `<@ID>`.
 */

const crypto = require('node:crypto');
const store = require('./db');
const { createThrottle } = require('./throttle');
const { findHits, MAX_SEARCH_PAGES, LOOKBACK_S } = require('./search');
const { userName } = require('./resolve');
const enrich = require('./enrich');
const backlog = require('./backlog');
const { classify, typeOf } = require('./classify');
const { MAX_PAGES_PER_WINDOW, splitPlans, distributeSingleFetches } = require('./units');
const { trackConversations, toEvent } = require('./conversations');
const small = require('./small-channels');

const OVERLAP_S = 600;
const PAGE_SIZE = 15;
const MAX_PAGES_SINGLE = 3;
const MAX_LIST_PAGES = 50; // pages of conversations.list per run
const CHECKS_PER_RUN = 6; // single fetches per run to detect deletions (minimum)
const CHECK_CYCLE = 20; // every open message is checked once within this many (hourly) runs
const MAX_CALLS = 25; // history calls per run (1 per minute): the rest stays in the backlog, the next run starts immediately
const OPEN_MAX_AGE_S = 30 * 24 * 3600; // open messages up to this age are checked for edits and deletion
const HOUR_MS = 3600_000;
const RETRY_MS = 300_000;

// Errors that concern one conversation only: nothing to fetch there, nothing to hold up.
const CONVERSATION_ERRORS = new Set([
  'channel_not_found', 'not_in_channel', 'thread_not_found', 'is_archived', 'access_denied',
  'channel_not_supported', 'message_not_found',
]);
// Errors that hit every conversation: the run stops and the watermark stays.
const GLOBAL_ERRORS = new Set([
  'invalid_auth', 'not_authed', 'token_revoked', 'token_expired', 'account_inactive', 'missing_scope',
  'ratelimited',
]);

const normText = (t) => String(t || '').replace(/\s+/g, ' ').trim();
const fix = (sec) => Number(sec).toFixed(6);

function errorCode(err) {
  if (err && err.data && err.data.error) return err.data.error;
  if (err && err.code === 'slack_webapi_rate_limited_error') return 'ratelimited';
  return null;
}

/** Watermark at startup: the stored one, otherwise the last heartbeat, otherwise now. */
function initialWatermark(db, nowMs) {
  const existing = Number(store.getMeta(db, 'watermark'));
  if (store.getMeta(db, 'watermark') && Number.isFinite(existing)) return existing;
  const hb = Date.parse(store.getMeta(db, 'heartbeat_at') || '');
  const sec = Number.isFinite(hb) ? hb / 1000 - OVERLAP_S : nowMs / 1000;
  store.setMeta(db, 'watermark', sec);
  return sec;
}

function threadFromPermalink(permalink) {
  try {
    return new URL(permalink).searchParams.get('thread_ts');
  } catch {
    return null;
  }
}

// --- Stamps ---------------------------------------------------

const hashText = (t) => crypto.createHash('sha1').update(normText(t)).digest('hex').slice(0, 12);
const pairState = (db, channel) => { const ch = store.getChannel(db, channel); return ch && ch.one_on_one !== undefined ? ch.one_on_one : null; };
/** Version of a message: one-on-one state plus text. A stamp is valid only for exactly this version. */
const version = (pair, text) => `${pair === null || pair === undefined ? 'n' : pair}|${hashText(text)}`;

function discardedSame(db, channel, t, pair) {
  const v = store.getMeta(db, `discarded:${channel}|${t.ts}`);
  return Boolean(v) && String(v).split('|').slice(1).join('|') === version(pair, t.text);
}

// --- Fetching -------------------------------------------------

/** Fetch pages and pass the cursor on; stops at a cursor seen before and at the page limit. */
async function fetchPages(deps, call, max) {
  const list = [];
  const seen = new Set();
  let cursor;
  for (let n = 0; n < max; n += 1) {
    if (deps.budget) { // call budget of the run (backfill --channel has none)
      if (deps.budget.free <= 0) {
        deps.budget.exhausted = true;
        return { list, aborted: true };
      }
      deps.budget.free -= 1;
    }
    const res = await deps.throttle.schedule('history', () => call(cursor));
    list.push(...(res.messages || []));
    cursor = res.response_metadata && res.response_metadata.next_cursor;
    if (!cursor) return { list, aborted: false };
    if (seen.has(cursor)) return { list, aborted: true };
    seen.add(cursor);
  }
  return { list, aborted: true, limit: true }; // page limit reached and there is another page
}

/** Hitting the page limit counts like an exhausted budget: the rest is backlog and the next run follows immediately. */
function countLimit(deps, limit) {
  if (limit && deps.budget) deps.budget.exhausted = true;
}

const tsNumber = (m) => Number(m.ts);

/** History of a conversation inside a window; rest = what the page limit left open. */
async function fetchHistory(deps, channel, window, max = MAX_PAGES_PER_WINDOW) {
  const { list, aborted, limit } = await fetchPages(deps, (cursor) => deps.client.conversations.history({
    channel, oldest: fix(window.from), inclusive: true, limit: PAGE_SIZE, cursor,
    ...(window.until === null ? {} : { latest: fix(window.until) }),
  }), max);
  countLimit(deps, limit);
  const rest = [];
  if (aborted) {
    // newest first: the lower end is still missing; without a single page the whole window stays
    const stamp = window.gap ? { gap: true, gapFrom: window.gapFrom, gapUntil: window.gapUntil } : {};
    for (const k of Object.keys(stamp)) if (stamp[k] === undefined) delete stamp[k];
    const own = window.own ? { own: true } : {}; // an `own` window stays one in the rest, too
    rest.push(list.length ? { t: 'v', from: window.from, until: Math.min(...list.map(tsNumber)), ...stamp, ...own }
      : { t: 'v', from: window.from, until: window.until, ...stamp, ...own });
  }
  return { list, rest };
}

/** Replies of a thread inside a window (oldest first); rest = what the page limit left open. */
async function fetchThread(deps, channel, window, max = MAX_PAGES_PER_WINDOW) {
  const { list, aborted, limit } = await fetchPages(deps, (cursor) => deps.client.conversations.replies({
    channel, ts: window.ts, oldest: fix(window.from), inclusive: true, limit: PAGE_SIZE, cursor,
    ...(window.until === null ? {} : { latest: fix(window.until) }),
  }), max);
  countLimit(deps, limit);
  const rest = [];
  if (aborted) {
    rest.push({
      t: 't', ts: window.ts, from: list.length ? Math.max(...list.map(tsNumber)) : window.from, until: window.until,
      ...(window.known ? { known: true } : {}),
      ...(window.own ? { own: true } : {}),
    });
  }
  return { list, rest };
}

/**
 * Exactly one message. Returns { form: 'existing', m } | { form: 'gone' } | { form: 'unclear' }.
 * 'gone' means: no longer in Slack, or only there as a placeholder (tombstone).
 */
async function fetchOne(deps, channel, ts, thread) {
  const { client } = deps;
  const window = { oldest: ts, latest: ts, inclusive: true, limit: 2 };
  try {
    const { list, aborted } = await fetchPages(deps, (cursor) => (thread
      ? client.conversations.replies({ channel, ts: thread, ...window, cursor })
      : client.conversations.history({ channel, ...window, cursor })), MAX_PAGES_SINGLE);
    const m = list.find((x) => x.ts === ts);
    if (m) return m.subtype === 'tombstone' ? { form: 'gone' } : { form: 'existing', m };
    return aborted ? { form: 'unclear' } : { form: 'gone' };
  } catch (err) {
    if (errorCode(err) === 'thread_not_found' && thread) return { form: 'gone' }; // parent deleted
    throw err;
  }
}

// --- Planning -------------------------------------------------

/**
 * Decide per conversation what to do. An unknown hit counts only if classify would store it; a message of yours that
 * would not be stored is just a thread trace (no fetch). Hits inside a backlog window are fetched with that window.
 * Returns a list of { channel, type, traces, singles, windows, marker }.
 */
async function makePlans(deps, ctx, hits, since, debts) {
  const { db, config } = deps;
  const capture = config.capture;
  const groups = new Map();
  for (const t of hits) {
    const channel = t.channel && t.channel.id;
    if (!channel) continue;
    if (!groups.has(channel)) groups.set(channel, { channel, type: typeOf(t.channel, t.type), hits: [] });
    groups.get(channel).hits.push(t);
  }
  for (const [channel, s] of debts) if (!groups.has(channel)) groups.set(channel, { channel, type: s.type, hits: [] });

  const ownThreadsInRun = new Set(); // threads in which you wrote during this outage
  for (const g of groups.values()) {
    for (const t of g.hits) {
      if (t.user === ctx.me) ownThreadsInRun.add(`${g.channel}|${threadFromPermalink(t.permalink) || t.ts}`);
    }
  }
  const context = {
    ...ctx,
    isOwnThread: (c, th) => ctx.isOwnThread(c, th) || ownThreadsInRun.has(`${c}|${th}`),
    stored: (c) => store.hasMessages(db, c),
    oneOnOne: (c) => {
      const ch = store.getChannel(db, c);
      return Boolean(ch && ch.one_on_one === 1);
    },
    smallChannel: (c) => store.getChannel(db, c), smallSince: deps.smallSince,
  };

  const plans = [];
  for (const g of groups.values()) {
    const old = (debts.get(g.channel) || { items: [] }).items;
    const isChannelOrGroup = g.type === 'channel' || g.type === 'group';
    const watch = capture.watchlist.includes(g.channel);

    const changed = g.hits.filter((t) => {
      const th = threadFromPermalink(t.permalink);
      const existing = store.getMessage(db, g.channel, t.ts);
      if (existing && existing.deleted) return false;
      if (existing && normText(existing.text) === normText(t.text)) return false;
      return !backlog.covered(old, Number(t.ts), th && th !== t.ts ? th : null);
    });
    const oldMarker = old.find((i) => i.t === 'z');
    let unclear = false;
    if (isChannelOrGroup && !watch && (changed.length || oldMarker)) {
      await enrich.resolveOneOnOne(deps.enrich, g.channel, g.type);
      const ch = store.getChannel(db, g.channel);
      unclear = !ch || ch.one_on_one === null || (small.limit(config) > 0 && ch.small === null);
    }
    const pair = pairState(db, g.channel);
    const countsFrom = small.countsSince(capture, db, g.channel, deps.smallSince); // small channel (otherwise null): counts only from its activation on
    // A message that was not stored is stamped only for exactly the version that was fetched.
    const candidates = changed.filter((t) => store.getMessage(db, g.channel, t.ts) || !discardedSame(db, g.channel, t, pair));
    // Where everything counts (DM, group DM, watchlist, one-on-one channel), one window from the start of the outage
    // fetches it all; elsewhere one fetch of exactly that message per hit is enough.
    const everything = !isChannelOrGroup || watch || pair === 1 || countsFrom !== null;

    const p = {
      channel: g.channel, type: g.type, traces: [], singles: [], marker: null, watch, everything,
      first: g.hits.length ? Math.min(...g.hits.map((t) => Number(t.ts))) : Infinity,
      windows: old.filter((i) => i.t !== 'z').map((i) => ({ ...i })),
    };
    let waitingFrom = oldMarker ? oldMarker.from : null;
    const waitingThreads = new Set(oldMarker ? oldMarker.threads || [] : []);
    if (oldMarker && !unclear) {
      waitingThreads.clear();
      waitingFrom = null;
      if (pair === 1 || countsFrom !== null) { // was open only because of the one-on-one (or size) check: fetch history and the threads of the waiting replies
        p.windows.push({ t: 'v', from: Math.max(oldMarker.from, countsFrom || 0), until: null });
        for (const th of oldMarker.threads || []) p.windows.push({ t: 't', ts: th, from: Math.max(oldMarker.from, countsFrom || 0), until: null });
      }
    }

    for (const t of candidates) {
      const th = threadFromPermalink(t.permalink);
      const reply = th && th !== t.ts;
      const ev = { channel: g.channel, channelType: g.type, user: t.user, text: t.text, ts: t.ts, threadTs: th };
      const stored = Boolean(store.getMessage(db, g.channel, t.ts));
      const kind = stored ? 'known' : classify(ev, context);
      if (!kind) {
        if (isChannelOrGroup && t.user === ctx.me) p.traces.push(t); // thread tracking only, no fetch
        else if (unclear) {
          waitingFrom = waitingFrom === null ? Number(t.ts) : Math.min(waitingFrom, Number(t.ts));
          if (reply) waitingThreads.add(th);
        }
        continue;
      }
      if (everything && Number(t.ts) >= Math.max(since, countsFrom || 0)) { // before the activation only the hit itself
        p.windows.push(reply ? { t: 't', ts: th, from: Math.max(since, countsFrom || 0), until: null } : { t: 'v', from: Math.max(since, countsFrom || 0), until: null });
      } else {
        p.singles.push({ ts: t.ts, thread: reply ? th : null });
      }
    }
    // If this run stores something in the conversation, your own messages count there as well. They are fetched as
    // messages (not built from the search hit), otherwise your reply would be missing after the first run.
    if (p.traces.length && (p.singles.length || p.windows.length)) {
      for (const t of p.traces) {
        const th = threadFromPermalink(t.permalink);
        const thread = th && th !== t.ts ? th : null;
        if (!backlog.covered(p.windows, Number(t.ts), thread)) p.singles.push({ ts: t.ts, thread, own: true });
      }
      p.traces = [];
    }
    if (waitingFrom !== null) p.marker = { t: 'z', from: waitingFrom, threads: [...waitingThreads] };
    if (p.traces.length || p.singles.length || p.windows.length || p.marker || oldMarker) plans.push(p);
  }
  return plans;
}

/**
 * Periods the search cannot read (a day with more than 20 000 hits): put them as history windows into the backlog of
 * all conversations where everything counts (DMs, group DMs, watchlist, one-on-one channels), plus one thread window
 * per known thread, because history does not include replies. The watermark may then advance. Mentions of you come from
 * the separate search (lib/search.js). Your own messages in other channels from this period can only come from the
 * search: that is logged as an ERROR. If the conversation list fails, { error } is returned: the caller works off the
 * rest and leaves the watermark where it is.
 */
async function recordGaps(deps, debts, gaps) {
  const { db, config } = deps;
  const capture = config.capture;
  let channels;
  try {
    channels = await listDms(deps);
  } catch (err) {
    deps.logError(`conversation list: ${errorCode(err) || err.message}; the gap remains, the watermark does not advance`);
    return { error: err };
  }
  for (const c of db.prepare("SELECT id, type FROM channels WHERE type IN ('im', 'mpim') OR one_on_one = 1").all()) {
    if (!channels.has(c.id)) channels.set(c.id, c.type);
  }
  for (const c of small.smallChannels(db, capture)) if (!channels.has(c.id)) channels.set(c.id, c.type);
  for (const id of capture.watchlist) if (!channels.has(id)) channels.set(id, (store.getChannel(db, id) || {}).type || 'channel');
  for (const [id, type] of [...channels]) {
    if ((type === 'im' && !capture.im) || (type === 'mpim' && !capture.mpim)) channels.delete(id);
  }
  const touched = new Set();
  const entryFor = (id, type) => {
    if (!debts.has(id)) debts.set(id, { type, items: [] });
    touched.add(id);
    return debts.get(id);
  };
  for (const [id, type] of channels) {
    const lowerBound = small.countsSince(capture, db, id, deps.smallSince) || 0; // small channels count only from their activation on
    for (const l of gaps) if (l.until > lowerBound) entryFor(id, type).items.push({ t: 'v', from: Math.max(l.from, lowerBound), until: l.until, gap: true, gapFrom: l.from, gapUntil: l.until });
  }
  // History does not include thread replies: one window over the gap per known thread. Known are your own threads (any
  // channel), threads with stored replies and, where everything counts, every stored message (a reply can also follow a
  // message that had none), up to 30 days old. Parents inside the gap are handled while reading the history
  // (processUnit).
  const lowerBound = Math.min(...gaps.map((l) => l.from)) - OPEN_MAX_AGE_S;
  const until = Math.max(...gaps.map((l) => l.until));
  const threadsByChannel = new Map(); // channel -> Set(thread_ts)
  const addThread = (channel, th) => { if (!threadsByChannel.has(channel)) threadsByChannel.set(channel, new Set()); threadsByChannel.get(channel).add(th); };
  for (const r of db.prepare('SELECT channel, thread_ts, last_self_ts FROM threads').all()) {
    if (Math.max(Number(r.thread_ts), Number(r.last_self_ts) || 0) >= lowerBound) addThread(r.channel, r.thread_ts);
  }
  for (const r of db.prepare(
    `SELECT channel, thread_ts, MAX(CAST(ts AS REAL)) AS last FROM messages
     WHERE thread_ts IS NOT NULL AND thread_ts != ts GROUP BY channel, thread_ts HAVING last >= ?`,
  ).all(lowerBound)) {
    if (channels.has(r.channel) || store.isOwnThread(db, r.channel, r.thread_ts)) addThread(r.channel, r.thread_ts);
  }
  const everything = (id) => { // conversations in which every message counts (as in makePlans)
    const type = channels.get(id);
    return type === 'im' || type === 'mpim' || pairState(db, id) === 1 || capture.watchlist.includes(id) || small.countsSince(capture, db, id, 0) !== null;
  };
  for (const r of db.prepare(
    'SELECT channel, ts FROM messages WHERE (thread_ts IS NULL OR thread_ts = ts) AND CAST(ts AS REAL) >= ? AND CAST(ts AS REAL) < ?',
  ).all(lowerBound, until)) {
    if (channels.has(r.channel) && everything(r.channel)) addThread(r.channel, r.ts);
  }
  let threadCount = 0;
  for (const [channel, roots] of threadsByChannel) {
    const type = channels.get(channel) || (store.getChannel(db, channel) || {}).type || 'channel';
    for (const th of roots) {
      for (const l of gaps) entryFor(channel, type).items.push({ t: 't', ts: th, from: l.from, until: l.until, known: true });
      threadCount += 1;
    }
  }
  for (const id of touched) {
    const s = debts.get(id);
    s.items = backlog.unite(s.items);
  }
  const range = gaps.map((l) => `${new Date(l.from * 1000).toISOString()} to ${new Date(l.until * 1000).toISOString()}`).join('; ');
  deps.logError(`search cannot read ${range} (more than 20000 hits in one day): history of ${channels.size} conversations `
    + `and ${threadCount} threads put into the backlog; mentions of you come from a separate search; your own messages in `
    + 'other channels from this period are missing; replies in threads are covered only if the parent is stored and '
    + 'at most 30 days old, or the thread is known (your own thread or stored replies, each at most '
    + '30 days old); replies to parents that were never stored or are older are missing');
  return { error: null };
}

/** All DMs and group DMs (ID -> type). Errors are not swallowed; a repeated cursor or too many pages end with an error. */
async function listDms(deps) {
  const output = new Map();
  const seen = new Set();
  let cursor;
  for (let n = 0; n < MAX_LIST_PAGES; n += 1) {
    const res = await deps.throttle.schedule('others', () => deps.client.conversations.list({ types: 'im,mpim', limit: 200, exclude_archived: true, cursor }));
    for (const c of res.channels || []) output.set(c.id, typeOf(c));
    cursor = res.response_metadata && res.response_metadata.next_cursor;
    if (!cursor) return output;
    if (seen.has(cursor)) break;
    seen.add(cursor);
  }
  throw new Error('conversations.list does not end (repeated cursor or too many pages)');
}

// --- Run ------------------------------------------------------

async function fillNames(deps) {
  const { db, client, throttle } = deps;
  const throttled = { users: { info: (a) => throttle.schedule('others', () => client.users.info(a)) } };
  const pending = db
    .prepare('SELECT DISTINCT user FROM messages WHERE user IS NOT NULL AND user NOT IN (SELECT id FROM users WHERE name IS NOT NULL)')
    .all()
    .map((r) => r.user)
    .filter((id) => /^[UW]/.test(id));
  for (const id of pending) await userName(throttled, db, id);
}

/**
 * Thread tracking before all units: your messages from the search make their thread your own before somebody else's
 * reply there is processed, whichever unit your message runs in (as in handleMessage: channels and groups only; a
 * thread that is already yours stays untouched).
 */
function noteOwnThreads(db, me, hits) {
  const added = new Map();
  for (const t of hits) {
    const channel = t.channel && t.channel.id;
    const type = channel ? typeOf(t.channel, t.type) : null;
    if (t.user !== me || (type !== 'channel' && type !== 'group')) continue;
    const th = threadFromPermalink(t.permalink) || t.ts;
    const old = added.get(`${channel}|${th}`);
    if (!old || Number(t.ts) > Number(old.ts)) added.set(`${channel}|${th}`, { channel, th, ts: t.ts });
  }
  for (const { channel, th, ts } of added.values()) if (!store.isOwnThread(db, channel, th)) store.touchThread(db, channel, th, ts);
}

/** Work off one unit. Errors of a conversation stay in that conversation. */
async function processUnit(deps, p, run) {
  const { db } = deps;
  const rest = [];
  const messages = new Map();
  const remember = (list, thread) => list.forEach((m) => m.ts && messages.set(m.ts, { m, thread }));
  try {
    for (const f of p.windows) {
      if (f.t === 't') {
        let r;
        try {
          r = await fetchThread(deps, p.channel, f);
        } catch (err) {
          if (errorCode(err) === 'thread_not_found') continue; // the thread is gone; the deletion check sees the rest
          throw err;
        }
        remember(r.list, f.ts);
        rest.push(...r.rest);
      } else {
        const r = await fetchHistory(deps, p.channel, f);
        remember(r.list, null);
        rest.push(...r.rest);
        if (f.gap) { // history has no replies: one thread window per parent with replies inside the gap
          const from = backlog.gapStart(f);
          const until = backlog.gapEnd(f); // end of the gap, not the edge of this read; later replies come from the search
          for (const m of r.list) {
            const t = Number(m.ts);
            if (!(m.reply_count > 0) || t < from || (until !== null && t > until)) continue;
            const already = p.windows.some((x) => x.t === 't' && x.ts === m.ts && x.from <= t);
            if (!already) p.windows.push({ t: 't', ts: m.ts, from: t, until });
          }
        }
      }
    }
    for (const e of p.singles) {
      const r = await fetchOne(deps, p.channel, e.ts, e.thread);
      if (r.form === 'existing') remember([r.m], e.thread);
      else if (r.form === 'gone') run.remove(p, e.ts, rest);
      else rest.push(backlog.aroundMessage(e.ts, e.thread, e.own));
    }
  } catch (err) {
    const code = errorCode(err);
    if (code && GLOBAL_ERRORS.has(code)) throw err;
    if (code && CONVERSATION_ERRORS.has(code)) {
      store.setMeta(db, `catchup_conversation_error:${p.channel}`, code);
      deps.logError(`${p.channel}: ${code}, skipped (Slack does not return this conversation)`);
      return [];
    }
    run.stat.errors += 1;
    deps.logError(`${p.channel}: fetch failed (${code || err.message}), stays in the backlog`);
    return [...p.windows, ...p.singles.map((e) => backlog.aroundMessage(e.ts, e.thread, e.own)), ...(p.marker ? [p.marker] : [])];
  }
  for (const t of p.traces) {
    const th = threadFromPermalink(t.permalink);
    const event = { type: 'message', channel: p.channel, channel_type: p.type, user: t.user, text: t.text, ts: t.ts };
    if (th && th !== t.ts) event.thread_ts = th;
    run.deliver(p, event, rest);
  }
  for (const { m, thread } of [...messages.values()].sort((a, b) => Number(a.m.ts) - Number(b.m.ts))) {
    if (m.user === deps.me) run.ownMessages(p, m, thread, rest); // right away; if it cannot be stored yet: again after every unit
    else run.deliver(p, toEvent(p, m), rest, thread, true);
  }
  if (p.marker) rest.push(p.marker);
  return rest;
}

/** State of all backlogs as (ordered) text, to see whether a run moved anything. */
const backlogState = (db) => JSON.stringify([...backlog.loadAll(db)].sort(([a], [b]) => (a < b ? -1 : 1)));

/**
 * One catch-up run. opt: {client, db, handle, ctx, config, now, sleep, log, logError, logWarn, throttle, sinceSec}.
 * A `sinceSec` (backfill --since) after the watermark leaves the watermark alone: the outage before it stays open.
 * Returns numbers about the run (no texts).
 */
async function catchUp(opt) {
  const { client, db, handle, ctx, config } = opt;
  const now = opt.now || Date.now;
  const log = opt.log || (() => {});
  const logError = opt.logError || log;
  const logWarn = opt.logWarn || ((m) => log(`WARN ${m}`));
  const throttle = opt.throttle || createThrottle({ now, sleep: opt.sleep, log });
  const deps = {
    client, db, throttle, config, me: ctx.me, now, log, logError, logWarn, budget: { free: MAX_CALLS, exhausted: false },
  };
  deps.enrich = { ...deps, log: logError }; // errors while enriching are errors, not hints
  const start = now() / 1000;
  deps.smallSince = small.noteEnabled(db, config.capture, start); // no reaching back before the activation
  const oldMeta = store.getMeta(db, 'watermark');
  const oldWatermark = oldMeta === null || oldMeta === undefined || oldMeta === '' ? NaN : Number(oldMeta);
  const since = opt.sinceSec !== undefined ? opt.sinceSec : initialWatermark(db, now());
  const catchUpCtx = { ...ctx, caughtUp: true, smallSince: deps.smallSince };
  const stat = {
    hits: 0, conversations: 0, added: 0, changed: 0, deleted: 0, errors: 0,
  };

  const before = backlogState(db);
  const { hits, until, gaps } = await findHits(deps, since, start);
  const readHits = hits.filter((t) => Number(t.ts) <= until);
  stat.hits = readHits.length;
  const debts = backlog.loadAll(db);
  // A failing conversation list does not hold up the rest of the run; the watermark stays and the error is thrown at the end.
  const listError = gaps.length ? (await recordGaps(deps, debts, gaps)).error : null;
  const plans = await makePlans(deps, ctx, readHits, since, debts);
  const units = splitPlans(plans, since);
  distributeSingleFetches(units);
  stat.conversations = plans.length;
  noteOwnThreads(db, ctx.me, readHits);

  const touched = new Map();
  const run = {
    stat,
    ownMessages: (p, m, thread, rest) => conversations.ownMessages(p, m, thread, rest),
    /** Every message and deletion goes through handle; an error there becomes backlog of this conversation. */
    deliver(p, event, rest, thread = null, fetched = false) {
      const before = store.getMessage(db, p.channel, event.ts);
      const seqBefore = before ? before.seq : null;
      try {
        handle(db, catchUpCtx, event);
      } catch (err) {
        stat.errors += 1; // log without message text
        logError(`handleMessage ${p.channel}: ${err.message}`);
        rest.push(backlog.aroundMessage(event.ts, thread || event.thread_ts || null, event.user === deps.me));
        return false;
      }
      const after = store.getMessage(db, p.channel, event.ts);
      if (!after) {
        // The rules do not store it (for example a subtype): do not fetch this version again on every run.
        // Decided once the conversation is finished (lib/conversations.js).
        if (fetched && !conversations.notStored(p.channel, event)) discard(p.channel, event);
        return true;
      }
      if (after.seq !== seqBefore) stat[before ? 'changed' : 'added'] += 1;
      if (event.user) touched.set(`${p.channel}|${event.user}`, { channel: p.channel, channelType: p.type, user: event.user });
      return true;
    },
    remove(p, tsText, rest = []) {
      const ok = this.deliver(p, { type: 'message', subtype: 'message_deleted', channel: p.channel, channel_type: p.type, deleted_ts: tsText }, rest);
      if (ok) stat.deleted += 1;
    },
  };

  function discard(channel, event) {
    store.setMeta(db, `discarded:${channel}|${event.ts}`, `${Math.floor(now() / 1000)}|${version(pairState(db, channel), event.text)}`);
  }
  const conversations = trackConversations({ db, units, deliver: (...a) => run.deliver(...a), discard });

  // Each unit gets a share of the remaining budget: a large conversation does not hold up others of the same rank.
  for (const [i, u] of units.entries()) {
    const same = units.slice(i).filter((x) => x.rank === u.rank).length;
    const share = Math.max(1, Math.min(MAX_PAGES_PER_WINDOW, Math.floor(deps.budget.free / same)));
    const reserved = Math.max(0, deps.budget.free - share);
    deps.budget.free -= reserved;
    let rest;
    try {
      rest = await processUnit(deps, u, run);
    } finally {
      deps.budget.free += reserved;
    }
    conversations.finished(u, rest); // the backlog is saved once all units of the conversation are finished
  }
  for (const b of touched.values()) {
    try { await enrich.enrichAfterStore(deps.enrich, b); } catch (err) { logError(`enrich: ${err.message}`); }
  }

  await checkStored(deps, run, new Set(hits.map((t) => `${t.channel && t.channel.id}|${t.ts}`)),
    { lower: since - LOOKBACK_S, upper: start - OVERLAP_S });
  try { await fillNames(deps); } catch (err) { logError(`names: ${err.message}`); }
  try { await enrich.refreshChannels(deps.enrich); } catch (err) { logError(`channels: ${err.message}`); }

  // Watermark: only over what was read completely; a run from a `sinceSec` after the watermark leaves it alone.
  const leavesOlderGap = opt.sinceSec !== undefined && Number.isFinite(oldWatermark) && opt.sinceSec > oldWatermark;
  let newWatermark = leavesOlderGap ? oldWatermark : Math.max(since, Math.min(start - OVERLAP_S, until));
  if (listError) newWatermark = leavesOlderGap ? oldWatermark : since; // the gap was not recorded: the next run finds it again
  if (!leavesOlderGap && !listError && until !== Infinity && newWatermark <= since) {
    logError(`stuck: the search does not get past ${new Date(since * 1000).toISOString()} (more than ${MAX_SEARCH_PAGES * 100} hits)`);
  }
  store.setMeta(db, 'watermark', newWatermark);

  const stuck = reportStuck(db, start, logError);
  store.setMeta(db, 'catchup_stuck', String(stuck));
  store.setMeta(db, 'catchup_errors', String(stat.errors));
  store.setMeta(db, 'catchup_truncated', until === Infinity && !gaps.length ? '0' : '1');
  store.setMeta(db, 'caught_up_at', new Date(now()).toISOString());
  log(`caught up: ${stat.hits} hits${until === Infinity ? '' : ' (search truncated)'}, ${stat.conversations} conversations, `
    + `${stat.added} added, ${stat.changed} changed, ${stat.deleted} deleted, ${stuck} stuck, `
    + `calls ${JSON.stringify(throttle.counter)}`);

  // If the budget was not enough, the rest is backlog and the next run follows immediately, as long as something moves.
  const pending = backlog.loadAll(db);
  const continueNow = deps.budget.exhausted && pending.size > 0 && !listError && backlogState(db) !== before;
  if (deps.budget.exhausted && pending.size > 0) {
    const windows = [...pending.values()].reduce((n, x) => n + x.items.length, 0);
    const oldestTs = Math.min(...[...pending.values()].flatMap((x) => x.items.map((i) => i.from)));
    logWarn(`backlog: ${pending.size} conversations with ${windows} windows, oldest from ${new Date(oldestTs * 1000).toISOString()}; `
      + (continueNow ? 'next run starts immediately' : 'no progress, next run on the hour'));
  }
  if (listError) throw listError;
  return { ...stat, watermark: newWatermark, stuck, calls: { ...throttle.counter }, continueNow };
}

/** Log backlogs older than 24 hours as an ERROR; returns the number of conversations. */
function reportStuck(db, startSec, logError) {
  let n = 0;
  for (const [channel, s] of backlog.loadAll(db)) {
    const oldestTs = Math.min(...s.items.map((i) => i.from));
    if (startSec - oldestTs > LOOKBACK_S) {
      n += 1;
      logError(`stuck: ${channel} since ${new Date(oldestTs * 1000).toISOString()} (${s.items.map((i) => i.t).join(',')})`);
    }
  }
  return n;
}

/**
 * Look up stored messages one by one that the search does not show: (1) those of the last 24 hours the run did not see
 * (what does not get its turn stays queued), (2) open messages up to 30 days old, once every 24 hours, the longest
 * unchecked first. If one is missing in Slack, the deletion goes through handle; if its text differs, the edit does.
 * At most max(CHECKS_PER_RUN, open / CHECK_CYCLE) per run, and only as far as the call budget reaches. An error that
 * concerns a conversation blocks its remaining checks in this run and is logged as an ERROR.
 */
async function checkStored(deps, run, seen, { lower, upper }) {
  const { db, now } = deps;
  const sec = Math.floor(now() / 1000);
  const columns = 'm.channel, m.ts, m.thread_ts, c.type AS type';
  const key = (m) => `${m.channel}|${m.ts}`;
  // Queued: checks an earlier run did not get to; they apply regardless of age.
  const queued = [];
  for (const r of db.prepare("SELECT key FROM meta WHERE key LIKE 'to_check:%'").all()) {
    const [channel, ts] = r.key.slice('to_check:'.length).split('|');
    const m = db.prepare(
      `SELECT ${columns} FROM messages m LEFT JOIN channels c ON c.id = m.channel WHERE m.channel = ? AND m.ts = ? AND m.deleted = 0`,
    ).get(channel, ts);
    if (m) queued.push({ ...m, stamp: 'checked' });
    else db.prepare('DELETE FROM meta WHERE key = ?').run(r.key);
  }
  queued.sort((a, b) => Number(a.ts) - Number(b.ts));
  const candidates = [...queued];
  const included = new Set(queued.map(key));
  for (const m of db.prepare(
    `SELECT ${columns} FROM messages m LEFT JOIN channels c ON c.id = m.channel
     WHERE m.deleted = 0 AND CAST(m.ts AS REAL) >= ? AND CAST(m.ts AS REAL) < ? ORDER BY CAST(m.ts AS REAL)`,
  ).all(lower, upper)) {
    if (!seen.has(key(m)) && !store.getMeta(db, `checked:${key(m)}`) && !included.has(key(m))) candidates.push({ ...m, stamp: 'checked' });
  }
  const openMessages = db.prepare(
    `SELECT ${columns} FROM messages m LEFT JOIN channels c ON c.id = m.channel
     WHERE m.deleted = 0 AND m.status = 'open' AND CAST(m.ts AS REAL) < ? AND CAST(m.ts AS REAL) >= ?
     ORDER BY CAST(m.ts AS REAL)`,
  ).all(lower, sec - OPEN_MAX_AGE_S);
  const due = [];
  for (const m of openMessages) {
    const lastChecked = Number(store.getMeta(db, `open_checked:${m.channel}|${m.ts}`)) || 0;
    if (!lastChecked || sec - lastChecked >= LOOKBACK_S) due.push({ ...m, stamp: 'open_checked', lastChecked });
  }
  // never checked first, then the longest unchecked: this way every open message gets its turn
  due.sort((a, b) => a.lastChecked - b.lastChecked || Number(a.ts) - Number(b.ts));
  candidates.push(...due);
  const atMost = Math.max(CHECKS_PER_RUN, Math.ceil(openMessages.length / CHECK_CYCLE));

  const blocked = new Set();
  const handled = new Set();
  let n = 0;
  for (const m of candidates) {
    if (n >= atMost || deps.budget.free <= 0) break;
    if (blocked.has(m.channel)) continue;
    n += 1;
    const th = m.thread_ts && m.thread_ts !== m.ts ? m.thread_ts : null;
    const type = m.type || 'channel';
    const stampIt = () => store.setMeta(db, `${m.stamp}:${m.channel}|${m.ts}`, sec);
    try {
      const r = await fetchOne(deps, m.channel, m.ts, th);
      if (r.form === 'gone') {
        run.remove({ channel: m.channel, type }, m.ts);
        handled.add(key(m));
      } else if (r.form === 'existing') {
        const stored = store.getMessage(db, m.channel, m.ts);
        const changed = stored && normText(stored.text) !== normText(r.m.text);
        const ok = !changed
          || run.deliver({ channel: m.channel, type }, { type: 'message', ...r.m, channel: m.channel, channel_type: type }, [], th, true);
        if (ok) { stampIt(); handled.add(key(m)); }
      }
    } catch (err) {
      const code = errorCode(err);
      if (code && GLOBAL_ERRORS.has(code)) throw err;
      if (code && CONVERSATION_ERRORS.has(code)) {
        // unreachable: do not retry on every run, and pause the checks of this conversation
        for (const k of candidates.filter((x) => x.channel === m.channel)) {
          store.setMeta(db, `${k.stamp}:${key(k)}`, sec);
          handled.add(key(k));
        }
        blocked.add(m.channel);
        store.setMeta(db, `catchup_conversation_error:${m.channel}`, code);
        deps.logError(`${m.channel}: ${code}, check skipped (Slack does not return this conversation)`);
      } else {
        deps.logError(`check ${m.channel}: ${code || err.message}`);
      }
    }
  }
  // What did not get its turn stays queued (even when it slips out of the 24-hour window); finished checks do not.
  for (const m of candidates) {
    if (m.stamp !== 'checked') continue;
    if (handled.has(key(m))) db.prepare('DELETE FROM meta WHERE key = ?').run(`to_check:${key(m)}`);
    else if (!store.getMeta(db, `to_check:${key(m)}`)) store.setMeta(db, `to_check:${key(m)}`, sec);
  }
  db.prepare("DELETE FROM meta WHERE key LIKE 'to_check:%' AND CAST(value AS REAL) < ?").run(sec - OPEN_MAX_AGE_S);
  db.prepare("DELETE FROM meta WHERE (key LIKE 'checked:%' OR key LIKE 'open_checked:%' OR key LIKE 'discarded:%' OR key LIKE 'deleted_live:%') AND CAST(value AS REAL) < ?")
    .run(sec - 3 * LOOKBACK_S);
}

/**
 * Plans the runs: immediately, after every reconnect ('connected' event of the socket client) and hourly. Never two runs
 * at once; a trigger during a run leads to exactly one more run afterwards. If a run reports `continueNow` (budget not
 * enough, but something moves), the next one follows immediately. An error is logged and retried after 5 minutes.
 */
function startCatchUp({ run, events, log = () => {}, setIntervalFn = setInterval,
  setTimeoutFn = setTimeout }) {
  let current = null; // running chain of runs, null when idle
  let again = null; // reason of the first trigger that arrived during a run

  /** Returns a promise that settles when the chain of runs is finished. */
  function trigger(reason) {
    if (current) {
      again = again || reason;
      return current;
    }
    current = (async () => {
      try {
        let currentReason = reason;
        while (currentReason) {
          again = null;
          let continueNow = false;
          try {
            const res = await run(currentReason);
            continueNow = Boolean(res && res.continueNow);
          } catch (err) {
            log(`catch-up (${currentReason}) failed: ${err.message}`);
            setTimeoutFn(() => trigger('retry'), RETRY_MS);
          }
          currentReason = again || (continueNow ? 'continue' : null);
        }
      } finally {
        current = null;
      }
    })();
    return current;
  }

  if (events) events.on('connected', () => trigger('connected'));
  const timer = setIntervalFn(() => trigger('hourly'), HOUR_MS);
  if (timer && timer.unref) timer.unref();
  const first = trigger('start');
  return { trigger, first };
}

module.exports = {
  catchUp, startCatchUp, initialWatermark, fetchHistory, OVERLAP_S, HOUR_MS,
};
