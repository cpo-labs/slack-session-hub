/**
 * small-channels.js - small channels: switch, config check, time of activation, decision.
 *
 * Off by default. With capture.small = N, a channel with at most N people is treated like a group DM: every message
 * there is stored, not just mentions.
 *
 * Contract: limit(config) -> number (0 = off); checkLimit(config) throws unless it is an integer from 0 to 20;
 * isSmall(capture, row) -> boolean; countsSince(capture, db, id, smallSince) and smallChannels(db, capture) serve the
 * catch-up; assess({...}) -> small 1|0|null; noteEnabled(db, capture, nowSec) and smallSince(db) keep the time from
 * which small channels count (meta `small_since`).
 * Not included: Slack calls (lib/enrich.js), choice of kind (lib/classify.js), catch-up.
 */

const store = require('./db');

const MAX_LIMIT = 20;

/** Number of people (including you) up to which a channel is small; 0 or missing = off. */
function limit(config) {
  const k = config && config.capture && config.capture.small;
  return Number.isInteger(k) && k > 0 ? k : 0;
}

/** Throws unless the value is an integer from 0 to 20; a missing switch means off. */
function checkLimit(config) {
  const k = config && config.capture ? config.capture.small : undefined;
  if (k === undefined) return;
  if (!Number.isInteger(k) || k < 0 || k > MAX_LIMIT) {
    throw new Error(`capture.small must be an integer from 0 to ${MAX_LIMIT} (found: ${JSON.stringify(k)})`);
  }
}

/** Is this a small channel? Switch on, size known to be small, not shared with another organization. */
function isSmall(capture, row) {
  return Boolean(capture && capture.small > 0 && row && row.small === 1 && row.ext_shared === 0);
}

/**
 * For a channel where only its size makes every message count (not watchlist, not one-on-one): the activation time
 * (`smallSince`, seconds; 0 if not noted). Catch-up fetches nothing before it. Otherwise null.
 */
function countsSince(capture, db, id, smallSince) {
  const row = store.getChannel(db, id);
  const sizeOnly = !capture.watchlist.includes(id) && !(row && row.one_on_one === 1) && isSmall(capture, row);
  return sizeOnly ? smallSince || 0 : null;
}

/** All channels that currently count as small ({id, type}); empty when the switch is off. */
function smallChannels(db, capture) {
  return capture.small > 0 ? db.prepare('SELECT id, type FROM channels WHERE small = 1 AND ext_shared = 0').all() : [];
}

/**
 * Result of the size check: 1 small, 0 not small, null unknown.
 * people: counted people including you (a minimum after an early exit); unknown: a member could not be resolved;
 * ext: 1 shared, 0 not, null unknown.
 */
function assess({ limit: g, isMember, people, unknown, ext }) {
  if (!isMember || people > g || ext === 1) return 0;
  if (unknown || ext === null) return null;
  return 1;
}

/** Activation time (seconds), or null when off. */
function smallSince(db) {
  const value = store.getMeta(db, 'small_since');
  return value === null || value === '' ? null : Number(value);
}

/** Note the time when switched on, keep it while running, clear it when switched off (no reaching back later). */
function noteEnabled(db, capture, nowSec) {
  const enabled = capture && capture.small > 0;
  const existing = smallSince(db) !== null;
  if (enabled && !existing) store.setMeta(db, 'small_since', Math.floor(nowSec));
  if (!enabled && existing) store.setMeta(db, 'small_since', '');
  return smallSince(db);
}

module.exports = { limit, checkLimit, isSmall, countsSince, smallChannels, assess, smallSince, noteEnabled };
