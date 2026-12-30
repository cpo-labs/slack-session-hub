/**
 * conversations.js - bookkeeping per conversation during a catch-up run (lib/catchup.js).
 *
 * Contract: `trackConversations({db, units, deliver, discard})` keeps, per conversation, the open units, the backlog,
 * what was fetched but not stored, and those messages of yours that could not be stored yet (in a channel only once an
 * incoming message is stored there). Your messages go through `deliver` right away; those that cannot be stored yet
 * are retried after every further unit. The `discarded:` stamp is written only after the last unit and only without a
 * backlog (the one-on-one marker does not count, because the stamp carries that state). Otherwise your message stays in
 * the backlog as an `own` window, while a message from somebody else is found again by the search.
 * Not included: fetching, rules, budget.
 */

const store = require('./db');
const backlog = require('./backlog');
const { threadRootOf } = require('./units');

const toEvent = (u, m) => ({ type: 'message', ...m, channel: u.channel, channel_type: u.type });

function trackConversations({ db, units, deliver, discard }) {
  const byChannel = new Map();
  for (const u of units) {
    if (!byChannel.has(u.channel)) byChannel.set(u.channel, { type: u.type, pending: [], rest: [], ownMessages: [], notStored: [], finished: false });
    byChannel.get(u.channel).pending.push(u);
  }

  /** Stores your message; true: cannot be stored yet (no error, the rules just do not accept it yet). */
  function tryStore(u, m, thread, rest) {
    const ok = deliver(u, toEvent(u, m), rest, thread);
    return ok && !store.getMessage(db, u.channel, m.ts);
  }

  function settle(u, k) {
    const pending = k.rest.filter((f) => f.t !== 'z' && !f.own); // an `own` window makes nothing storable
    for (const { m, thread } of k.ownMessages) {
      const rootTs = threadRootOf(m, thread);
      if (!pending.length) discard(u.channel, toEvent(u, m));
      else k.rest.push(backlog.aroundMessage(m.ts, rootTs, true));
    }
    k.finished = true;
    if (!pending.length) for (const v of k.notStored) discard(u.channel, v);
    backlog.save(db, u.channel, k.type, k.rest);
  }

  return {
    /** A message of yours fetched by unit `u`: store it now, otherwise try again after the next unit. */
    ownMessages(u, m, thread, rest) {
      if (tryStore(u, m, thread, rest)) byChannel.get(u.channel).ownMessages.push({ m, thread });
    },
    /** Fetched, not stored. false: the conversation is already finished (or not part of the run), the caller decides. */
    notStored(channel, event) {
      const k = byChannel.get(channel);
      if (!k || k.finished) return false;
      k.notStored.push({ ts: event.ts, text: event.text });
      return true;
    },
    /** Unit `u` is finished and `rest` is its backlog; it is saved after the last unit of the conversation. */
    finished(u, rest) {
      const k = byChannel.get(u.channel);
      k.rest.push(...rest);
      k.pending.splice(k.pending.indexOf(u), 1);
      k.ownMessages = k.ownMessages.filter(({ m, thread }) => tryStore(u, m, thread, k.rest));
      if (!k.pending.length) settle(u, k);
    },
  };
}

module.exports = { trackConversations, toEvent };
