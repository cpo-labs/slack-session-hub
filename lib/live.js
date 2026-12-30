/**
 * live.js - live path of the daemon, testable without Bolt: message events and member events.
 *
 * Contract: createLive({db, ctx, deps, handle, log}) returns
 *   onMessage(event) -> { res, later }: calls `handle` (= handleMessage) and loads attributes in the background. If
 *     the one-on-one check (with capture.small: the size check) of a channel is missing or stale and the message was
 *     not stored, `later` is a promise that passes the message to `handle` again after the check (otherwise null).
 *     A small channel with a stale result is checked again before storing.
 *   onMember(event) -> promise: reload the channel attributes (never trusting the type in the event).
 * Not included: Bolt, name resolution, catch-up.
 */

const enrich = require('./enrich');
const small = require('./small-channels');
const store = require('./db');

function createLive({ db, ctx, deps, handle, log }) {
  const ongoing = new Map(); // channel -> one-on-one check in progress

  /** Load attributes (external, guests, bot) in the background; an error never affects the collector. */
  function enrichInBackground(res) {
    if (!res.stored) return;
    enrich.enrichAfterStore(deps, res).catch((err) => log('ERROR', `enrich: ${err.message}`));
  }

  function checkLater(event, res) {
    const type = event.channel_type;
    if (res.stored || (type !== 'channel' && type !== 'group')) return null;
    if (!enrich.oneOnOneStale(deps, event.channel)) return null;
    if (!ongoing.has(event.channel)) {
      ongoing.set(
        event.channel,
        enrich.resolveOneOnOne(deps, event.channel, type).finally(() => ongoing.delete(event.channel)),
      );
    }
    return ongoing
      .get(event.channel)
      .then(() => enrichInBackground(handle(db, ctx, event)))
      .catch((err) => log('ERROR', `one-on-one: ${err.message}`));
  }

  /** A small channel whose size is older than an hour is checked again before storing. */
  function smallStale(event) {
    const type = event.channel_type;
    if (!small.limit(deps.config) || (type !== 'channel' && type !== 'group')) return false;
    const ch = store.getChannel(db, event.channel);
    return Boolean(ch && ch.small === 1 && ch.one_on_one !== 1 && enrich.oneOnOneStale(deps, event.channel));
  }

  function onMessage(event) {
    let res = { stored: false };
    if (!smallStale(event)) {
      try {
        res = handle(db, ctx, event);
      } catch (err) {
        log('ERROR', `handleMessage: ${err.message}`);
      }
      enrichInBackground(res);
    }
    return { res, later: checkLater(event, res) };
  }

  /** Joins and leaves can turn a one-on-one channel into one with guests, and back. */
  function onMember(event) {
    return enrich
      .enrichChannel(deps, event.channel, { fresh: true })
      .catch((err) => log('ERROR', `member event: ${err.message}`));
  }

  return { onMessage, onMember };
}

module.exports = { createLive };
