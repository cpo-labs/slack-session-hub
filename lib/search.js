/**
 * search.js - reads the hits of search.messages for the catch-up (lib/catchup.js).
 *
 * Contract: `findHits(deps, since, nowSec)` returns { hits, until, gaps }. `until` = how far the search was read
 * completely (Infinity = up to now). Slack returns at most 100 pages of 100 hits per search. If the search (newest
 * first) does not reach back to `since`, the outage is read day by day (`after:` and `before:` limit it to one day), so
 * every run makes progress and nothing is skipped.
 *
 * If one day has more hits than both directions can read together (20 000), `gaps` holds the unread middle
 * {from, until} in Slack seconds; the caller fetches it through the history of the conversations. Mentions of you in
 * that middle come from a separate search (`<@ID>`, at most MAX_MENTION_PAGES pages). A gap is reported only when both
 * directions read their full 100 pages. If just the call budget of the run is used up, that is not a gap: `until` stays
 * at the last hit that was read, and the next run continues there with a fresh budget.
 *
 * `deps` = { client, throttle, me }. Not included: judging the hits, fetching the messages.
 * Relies on: search modifiers `after:`/`before:` (day, workspace time zone), `paging.total`, searching for `<@ID>`.
 */

const MAX_SEARCH_PAGES = 100;
const MAX_DAY_SEARCH_CALLS = 300; // search calls per run for reading day by day (20 per minute)
const MAX_MENTION_PAGES = 30; // pages of the mention search per gap (3 000 mentions)
const LOOKBACK_S = 24 * 3600;
const DAY_S = 86400;

const dayNumber = (sec) => Math.floor(sec / DAY_S);
const dayText = (num) => new Date(num * DAY_S * 1000).toISOString().slice(0, 10);
const key = (t) => `${t.channel && t.channel.id}|${t.ts}`;

/**
 * Read the pages of one search. desc stops as soon as a hit is older than `lower`. Returns
 * { hits (from `lower` on), truncated, last (ts of the last hit read), pages }.
 */
async function searchPages({ client, throttle }, { query, lower, direction, max = MAX_SEARCH_PAGES }) {
  const all = [];
  let last = null;
  let pages = 0;
  for (let page = 1; page <= max; page += 1) {
    const res = await throttle.schedule('search', () =>
      client.search.messages({ query, count: 100, page, sort: 'timestamp', sort_dir: direction }),
    );
    pages += 1;
    const m = (res.messages && res.messages.matches) || [];
    all.push(...m.filter((t) => Number(t.ts) >= lower));
    const paging = (res.messages && res.messages.paging) || {};
    if (m.length) last = Number(m[m.length - 1].ts);
    // If Slack caps the number of pages (pages=100, total above that), the search does not count as complete.
    const lastPage = page >= (paging.pages || 1) && (Number(paging.total) || 0) <= page * 100;
    if (!m.length || lastPage || (direction === 'desc' && last < lower)) {
      return { hits: all, truncated: false, last, pages };
    }
  }
  return { hits: all, truncated: true, last, pages };
}

/** Mentions of you in an unread middle: one search across the days of the gap (newest first, down to `from`). */
async function searchMentions(deps, gap, collected) {
  const first = dayNumber(gap.from - 12 * 3600);
  const lastDay = dayNumber(gap.until + 14 * 3600);
  const r = await searchPages(deps, {
    query: `<@${deps.me}> after:${dayText(first - 1)} before:${dayText(lastDay + 1)}`, lower: gap.from, direction: 'desc', max: MAX_MENTION_PAGES,
  });
  for (const t of r.hits) collected.set(key(t), t);
  if (r.truncated && deps.logWarn) {
    deps.logWarn(`mention search truncated: ${r.hits.length} hits read (at most ${MAX_MENTION_PAGES * 100} per gap), `
      + 'older mentions of you in this gap are missing');
  }
}

async function findHits(deps, since, nowSec) {
  const lower = since - LOOKBACK_S;
  // after: excludes the day itself and uses the workspace time zone; 60 hours of margin cover every zone,
  // and `lower` filters out what was found too early.
  const lowerBound = await searchPages(deps, { query: `after:${dayText(dayNumber(lower - 60 * 3600))}`, lower, direction: 'desc' });
  if (!lowerBound.truncated) return { hits: lowerBound.hits, until: Infinity, gaps: [] };
  const oldestTs = lowerBound.last;
  if (oldestTs <= since) return { hits: lowerBound.hits, until: Infinity, gaps: [] };

  const collected = new Map(lowerBound.hits.map((t) => [key(t), t]));
  const gaps = []; // periods the search cannot read (middle of a day with more than 20 000 hits)
  let until = since;
  let calls = 0;
  let complete = true;
  // A workspace-local day is at most 12 hours behind or 14 hours ahead of UTC.
  for (let d = dayNumber(since - 12 * 3600); d <= dayNumber(nowSec + 14 * 3600); d += 1) {
    const free = MAX_DAY_SEARCH_CALLS - calls;
    if (free <= 0) { complete = false; break; }
    const day = { query: `after:${dayText(d - 1)} before:${dayText(d + 1)}`, lower: since };
    const added = await searchPages(deps, { ...day, direction: 'desc', max: Math.min(MAX_SEARCH_PAGES, free) });
    calls += added.pages;
    for (const t of added.hits) collected.set(key(t), t);
    if (added.truncated) {
      const ascending = await searchPages(deps, { ...day, direction: 'asc', max: Math.min(MAX_SEARCH_PAGES, MAX_DAY_SEARCH_CALLS - calls) });
      calls += ascending.pages;
      for (const t of ascending.hits) collected.set(key(t), t);
      if (ascending.truncated && ascending.pages < MAX_SEARCH_PAGES) {
        // Only the call budget of this run was too small (one direction below 100 pages), so the day is not
        // unreadable: it has been read from the start up to `ascending.last`, and the next run continues there.
        if (ascending.last !== null) until = Math.max(until, ascending.last);
        complete = false;
        break;
      }
      if (ascending.truncated) {
        // Both directions read their full 100 pages: no search can read the middle. It becomes backlog.
        const from = Math.max(since, ascending.last === null ? since : ascending.last);
        if (from < added.last) gaps.push({ from, until: added.last });
      }
    }
    // The day is read (completely, or except for a reported gap).
    const newest = added.hits.length ? Math.max(...added.hits.map((t) => Number(t.ts))) : null;
    if (newest !== null) until = Math.max(until, newest);
  }
  if (deps.me) for (const l of gaps) await searchMentions(deps, l, collected);
  // If what was read reaches the oldest hit of the first search, the whole outage is covered.
  return {
    hits: [...collected.values()], until: complete || until >= oldestTs ? Infinity : until, gaps,
  };
}

module.exports = { findHits, searchPages, MAX_SEARCH_PAGES, LOOKBACK_S };
