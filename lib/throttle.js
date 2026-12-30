/**
 * throttle.js - keeps the Slack rate limit per group of methods.
 *
 * Contract: `throttle.schedule(group, fn)` immediately reserves the next free slot of the group (concurrent callers get
 * consecutive slots), waits until then, calls `fn` and repeats on `ratelimited` after Retry-After. Clock, sleep and
 * intervals are injectable (tests set the clock). Every other error goes to the caller.
 *
 * Groups and limits:
 *   history: conversations.history + conversations.replies together, 1 call per minute, 15 messages per page
 *            (the strictest limit Slack has: newer apps outside its Marketplace; keeping it works for every app)
 *   search:  search.messages, tier 2, 20 per minute
 *   others:  every other method, kept below 50 per minute in total
 */

const INTERVAL_MS = { history: 61_000, search: 3_200, others: 1_300 };
const MAX_RETRIES = 5;

function createThrottle({ now = Date.now, sleep, log = () => {}, intervals = {} } = {}) {
  const pause = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const interval = { ...INTERVAL_MS, ...intervals };
  const free = {}; // earliest time of the next call per group
  const counter = { history: 0, search: 0, others: 0 };

  /** Reserve a slot (without waiting), then sleep until then. */
  async function acquire(group) {
    if (interval[group] === undefined) throw new Error(`unknown throttle group "${group}"`);
    const start = Math.max(now(), free[group] === undefined ? -Infinity : free[group]);
    free[group] = start + interval[group];
    const waitMs = start - now();
    if (waitMs > 0) await pause(waitMs);
  }

  async function schedule(group, fn) {
    for (let attempt = 0; ; attempt += 1) {
      await acquire(group);
      counter[group] += 1;
      try {
        return await fn();
      } catch (err) {
        const throttled =
          (err.data && err.data.error === 'ratelimited') ||
          err.code === 'slack_webapi_rate_limited_error';
        if (!throttled || attempt >= MAX_RETRIES) throw err;
        const sec = Number(err.retryAfter) || 60;
        log(`ratelimited (${group}), waiting ${sec}s`);
        free[group] = Math.max(free[group], now() + sec * 1000);
      }
    }
  }

  return { schedule, counter };
}

module.exports = { createThrottle, INTERVAL_MS };
