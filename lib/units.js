/**
 * units.js - splits the catch-up plans into units of work by rank and limits single fetches.
 *
 * Contract: `splitPlans(plans, since)` turns the per-conversation plans (lib/catchup.js `makePlans`) into units
 * {channel, type, watch, everything, first, rank, traces, singles, windows, marker}, sorted by rank and time.
 * `distributeSingleFetches(units)` caps the single fetches per run; the rest becomes windows.
 * Rank (lower goes first): new messages, new messages on the watchlist, gap windows, old edits from the
 * look-back, threads that are only checked because their parent is known.
 * Pure core without I/O. Not included: fetching, storing, call budget.
 */

const backlog = require('./backlog');

const MAX_PAGES_PER_WINDOW = 20; // per window and run; the rest stays in the backlog
const MAX_SINGLE_FETCHES = 6; // single fetches per run; a conversation with more hits gets a window
const RANK = { recent: 0, watch: 1, gap: 2, old: 3, revisit: 4 };

/** Earliest time a unit touches (for ordering: oldest gap first). */
function earliest(p) {
  const times = [...p.windows.map((f) => f.from), ...p.singles.map((e) => Number(e.ts)),
    ...p.traces.map((t) => Number(t.ts)), ...(p.marker ? [p.marker.from] : [])];
  return times.length ? Math.min(...times) : 0;
}

/** Rank of a window: known-parent threads and `own` windows last, then gap windows, otherwise new (watchlist after DMs). */
function rankWindow(f, p) {
  if (f.own || (f.t === 't' && f.known)) return RANK.revisit; // `own`: only your messages, after everything incoming
  if (f.gap) return RANK.gap;
  return p.watch ? RANK.watch : RANK.recent;
}

/** Rank of a single fetch: new from the watermark on, otherwise an edit from the look-back. */
const rankSingle = (e, p, since) => (Number(e.ts) < since ? RANK.old : p.watch ? RANK.watch : RANK.recent);

/**
 * Splits the plans into units by rank (one plan can hold new messages, a gap and old edits at once). Traces and the
 * marker "waiting for the one-on-one check" belong to the new messages. Every planned conversation gets at least one
 * unit, so its backlog is rewritten even when there is nothing left to fetch.
 */
function splitPlans(plans, since) {
  const units = [];
  for (const p of plans) {
    const grouped = new Map();
    const base = p.watch ? RANK.watch : RANK.recent;
    const unitFor = (rank) => {
      if (!grouped.has(rank)) {
        grouped.set(rank, {
          channel: p.channel, type: p.type, watch: p.watch, everything: p.everything, first: p.first, rank,
          traces: [], singles: [], windows: [], marker: null,
        });
      }
      return grouped.get(rank);
    };
    // A parent fetched on its own must never run after its reply: the reply would be processed while the parent is
    // still missing, and discarded. So it gets at least the rank of its best reply in this plan; within one unit
    // `processUnit` sorts by time. Known limit: a parent inside a gap window keeps its rank, so a reply fetched on
    // its own can run first; this needs a state change while a gap backlog is open.
    // Your own messages (`own`) do not lift a parent: an old parent keeps its place in the budget. If it arrives
    // after your reply, handleMessage marks it done while storing it. Thread tracking runs before all units
    // (lib/catchup.js noteOwnThreads).
    const replyRank = new Map(); // thread_ts -> lowest rank among the replies in this plan
    const noteReply = (thread, rank) => replyRank.set(thread, Math.min(replyRank.get(thread) ?? Infinity, rank));
    for (const f of p.windows) if (f.t === 't') noteReply(f.ts, rankWindow(f, p));
    for (const e of p.singles) if (e.thread && !e.own) noteReply(e.thread, rankSingle(e, p, since));
    for (const f of p.windows) unitFor(rankWindow(f, p)).windows.push(f);
    for (const e of p.singles) unitFor(Math.min(rankSingle(e, p, since), replyRank.get(e.ts) ?? Infinity)).singles.push(e);
    if (p.traces.length || p.marker || !grouped.size) {
      const u = unitFor(base);
      u.traces = p.traces;
      u.marker = p.marker;
    }
    units.push(...grouped.values());
  }
  return units.sort((a, b) => a.rank - b.rank || earliest(a) - earliest(b) || (a.first < b.first ? -1 : a.first > b.first ? 1 : 0));
}

/**
 * Single fetches are capped per run (MAX_SINGLE_FETCHES). The rest of a conversation becomes windows: one merged
 * window over all messages only where everything counts (history is short there) or where there are more hits than a
 * merged window costs in pages; otherwise one narrow window per message (one call, never an hour of a busy channel).
 */
function distributeSingleFetches(units) {
  let free = MAX_SINGLE_FETCHES;
  for (const p of units) {
    if (p.singles.length > (p.everything ? MAX_SINGLE_FETCHES : MAX_PAGES_PER_WINDOW)) {
      p.windows.push(...backlog.merge(p.singles.map((e) => backlog.aroundMessage(e.ts, e.thread, e.own))));
      p.singles = [];
    } else if (p.singles.length > free) {
      p.windows.push(...p.singles.map((e) => backlog.aroundMessage(e.ts, e.thread, e.own)));
      p.singles = [];
    }
    free -= p.singles.length;
    p.windows = backlog.unite(p.windows).sort((a, b) => Number(Boolean(a.own)) - Number(Boolean(b.own))); // `own` last
  }
}

/** Thread of a fetched message (null: top-level message, including a parent). */
const threadRootOf = (m, thread) => [thread, m.thread_ts].find((th) => th && th !== m.ts) || null;

module.exports = {
  RANK, MAX_SINGLE_FETCHES, MAX_PAGES_PER_WINDOW, splitPlans, distributeSingleFetches, threadRootOf,
};
