/**
 * enrich.js - loads attributes of channels and senders from the Slack API into the store:
 * ext_shared, guests, one_on_one, people, small per channel; guest, team, is_bot per user.
 *
 * ctx = {client, db, throttle, me, now, log}. Contract: every API call goes through `throttle`, only attribute
 * columns are written, and nothing here throws: on an error the attribute stays unknown (NULL) and a line without
 * message text is logged. The clock (`now`) is injectable.
 * Not included: storing messages, resolving names (resolve.js).
 *
 * One-on-one channel: a channel or private group (not a DM) with exactly one other person besides you. Bots and apps
 * do not count (users.info is_bot, IDs starting with B).
 */

const store = require('./db');
const { typeOf } = require('./classify');
const small = require('./small-channels');

const RETRY_MS = 600_000; // after an error, ask again at most every 10 minutes
const MAX_USER_LOOKUPS = 40; // per channel; above this, users.list loads everybody at once
const FRESH_MS = 6 * 3600_000;
const USER_FRESH_MS = FRESH_MS; // guest, bot and deactivated can change: user attributes are at most 6 hours old
const ONE_ON_ONE_FRESH_MS = 3600_000; // "one-on-one" changes faster than guests: refreshed hourly

/** Concurrent requests for the same key share one call. */
const inFlight = new Map();
function once(key, fn) {
  if (!inFlight.has(key)) {
    inFlight.set(key, fn().finally(() => inFlight.delete(key)));
  }
  return inFlight.get(key);
}

/**
 * Like `once`, but for a caller that arrives after a change (member event): a request already in flight may have read
 * the state before the change, so exactly one new request follows it (several such callers share it).
 */
function onceFresh(key, fn, fresh) {
  if (!fresh || !inFlight.has(key)) return once(key, fn);
  return inFlight.get(key).then(() => once(key, fn), () => once(key, fn));
}

function logError(log, what, err) {
  log(`enrich ${what}: ${(err && err.data && err.data.error) || (err && err.code) || 'error'}`);
}

/** User attributes into the store, with a timestamp (`user_at:<id>`) for refreshing. */
function storeUser(db, u, now) {
  if (!u || !u.id) return;
  const profile = u.profile || {};
  store.setUserFlags(db, u.id, {
    name: u.real_name || profile.real_name || u.name,
    guest: u.is_restricted || u.is_ultra_restricted ? 1 : 0,
    team: u.team_id || profile.team,
    isBot: u.is_bot || u.is_app_user || u.deleted ? 1 : 0, // 1 = not an active person
  });
  if (now) storeTime(db, `user_at:${u.id}`, now);
}

/** Does the user have to be fetched again? Unknown, incomplete or older than 6 hours. */
function userStale(ctx, userId) {
  const u = store.getUser(ctx.db, userId);
  if (!u || u.guest === null || u.is_bot === null) return true;
  return age(ctx.db, `user_at:${userId}`, ctx.now) > USER_FRESH_MS;
}

async function enrichUser(ctx, userId) {
  const { db } = ctx;
  if (!userId || !/^[UW][A-Z0-9]+$/.test(userId)) return null;
  const known = store.getUser(db, userId);
  if (!userStale(ctx, userId)) return known;
  return once(`u:${userId}`, () => fetchUser(ctx, userId, known));
}

async function fetchUser(ctx, userId, known) {
  const { client, db, throttle, log, now } = ctx;
  try {
    const res = await throttle.schedule('others', () => client.users.info({ user: userId }));
    storeUser(db, res.user, now);
    return store.getUser(db, userId);
  } catch (err) {
    logError(log, 'users.info', err);
    // Keep the known value; ask again after 10 minutes, not on every message.
    if (known) storeTime(db, `user_at:${userId}`, () => now() - (USER_FRESH_MS - RETRY_MS));
    return known;
  }
}

/** All users in one pass (users.list) instead of one call per user. */
async function loadUserList(ctx) {
  const { client, db, throttle, log, now } = ctx;
  try {
    let cursor;
    do {
      const res = await throttle.schedule('others', () => client.users.list({ limit: 200, cursor }));
      for (const u of res.members || []) storeUser(db, u, now);
      cursor = res.response_metadata && res.response_metadata.next_cursor;
    } while (cursor);
    return true;
  } catch (err) {
    logError(log, 'users.list', err);
    return false;
  }
}

/** Members of a conversation; null on error. */
async function readMembers(ctx, channel) {
  const { client, throttle, log } = ctx;
  const ids = [];
  try {
    let cursor;
    do {
      const res = await throttle.schedule('others', () =>
        client.conversations.members({ channel, limit: 200, cursor }),
      );
      ids.push(...(res.members || []));
      cursor = res.response_metadata && res.response_metadata.next_cursor;
    } while (cursor);
    return ids;
  } catch (err) {
    logError(log, 'conversations.members', err);
    return null;
  }
}

function storeTime(db, key, now) {
  store.setMeta(db, key, new Date(now()).toISOString());
}

/**
 * One-on-one check: 1 yes, 0 no, null unknown (error, or a member that cannot be resolved).
 * User lookups stop as soon as a second other person is found.
 */
function checkOneOnOne(ctx, channel, { fresh = false } = {}) {
  return onceFresh(`z:${channel}`, () => computeOneOnOne(ctx, channel), fresh);
}

async function computeOneOnOne(ctx, channel) {
  const { db, me, now } = ctx;
  let people = 0;
  let unknown = false;
  const ids = await readMembers(ctx, channel);
  let result = null;
  if (ids !== null) {
    const isMember = ids.includes(me);
    for (const id of ids) {
      if (id === me || /^B/.test(id)) continue;
      const u = await enrichUser(ctx, id);
      if (!u || u.is_bot === null) {
        unknown = true;
        continue;
      }
      if (u.is_bot) continue;
      people += 1;
      if (people > 1) break;
    }
    if (!isMember || people > 1) result = 0;
    else if (!unknown) result = people === 1 ? 1 : 0;
  }
  // If reading the members fails, the known value stays (otherwise messages of a one-on-one channel would be
  // lost). If the members were read but one cannot be resolved, the channel no longer counts as one-on-one (NULL)
  // until the check succeeds: otherwise messages of a channel with a new member would be stored as mentions.
  // Catch-up fetches them later.
  if (ids !== null) {
    store.setChannelFlags(db, channel, { oneOnOne: result });
    if (result !== null) storeTime(db, `one_on_one_at:${channel}`, now);
  }
  storeTime(db, `one_on_one_tried:${channel}`, now);
  return result;
}

/** ext_shared, guests and the number of known people of a conversation (one_on_one for channels); unknown stays NULL. */
function enrichChannel(ctx, channel, opt = {}) {
  return onceFresh(`k:${channel}`, () => fetchChannel(ctx, channel, opt), opt.fresh);
}

async function fetchChannel(ctx, channel, { type, fresh, early } = {}) {
  const { client, db, throttle, log, now } = ctx;
  const limit = small.limit(ctx.config);
  let ext = null;
  let channelType = type || (store.getChannel(db, channel) || {}).type || null; // member event without a type: use the known one
  try {
    const res = await throttle.schedule('others', () => client.conversations.info({ channel }));
    const ch = res.channel || {};
    ext =
      ch.is_ext_shared || ch.is_pending_ext_shared || (ch.pending_connected_team_ids || []).length
        ? 1
        : 0;
    channelType = typeOf(ch); // conversations.info wins, not the type from an event
    store.upsertChannel(db, { id: channel, name: ch.name || null, type: channelType });
  } catch (err) {
    logError(log, 'conversations.info', err);
  }

  const channelLike = channelType === 'channel' || channelType === 'group';
  const withSize = limit > 0 && channelLike; // size and "one-on-one" from a single member request
  let guests = null;
  let people; // undefined: members not read, the known value stays
  let result = null; // { oneOnOne, small, counted } of the size check
  let aborted = false; // stopped early: only the size is settled, not guests or the total
  const ids = await readMembers(ctx, channel);
  if (ids !== null) {
    // The early-exit check before storing never loads all users (users.list) and counts only up to the limit.
    if (!(withSize && early)) {
      const missing = ids.filter((id) => /^[UW]/.test(id) && userStale(ctx, id));
      if (missing.length > MAX_USER_LOOKUPS) await loadUserList(ctx);
    }
    let unknown = false;
    let guest = false;
    let count = 0;
    let kindUnknown = false;
    const isMember = ids.includes(ctx.me);
    let others = 0; // people other than you
    for (const id of ids) {
      if (!/^[UW]/.test(id)) continue;
      const u = await enrichUser(ctx, id);
      if (!u || u.guest === null) unknown = true;
      else if (u.guest) guest = true;
      if (id === 'USLACKBOT') continue; // users.info does not report Slackbot as a bot
      if (!u || u.is_bot === null) kindUnknown = true;
      else if (!u.is_bot) {
        count += 1;
        if (id !== ctx.me) others += 1;
        if (withSize && early && others + (isMember ? 1 : 0) > Math.max(limit, 2)) {
          aborted = true;
          break;
        }
      }
    }
    if (!aborted) guests = guest ? 1 : unknown ? null : 0;
    else guests = undefined; // not counted to the end: the known value stays
    // After an early exit `count` is partial (you may not be counted yet): the known value stays.
    if (!aborted) people = kindUnknown && count === 0 ? null : count; // otherwise: at least this many
    if (withSize) {
      const counted = others + (isMember ? 1 : 0);
      result = {
        counted,
        oneOnOne: !isMember || others > 1 ? 0 : kindUnknown ? null : others === 1 ? 1 : 0,
        small: small.assess({ limit, isMember, people: counted, unknown: kindUnknown, ext }),
      };
    }
  }
  // Members unreadable: the size is unknown and an old small = 1 no longer applies (never guess).
  const size = result ? { oneOnOne: result.oneOnOne, small: result.small } : ids === null && limit > 0 ? { small: null } : {};
  store.setChannelFlags(db, channel, {
    extShared: withSize && ids === null && ext === null ? undefined : ext, guests, people, ...size,
  });
  if (!aborted) storeTime(db, `flags_at:${channel}`, now); // otherwise the guest refresh would be skipped
  if (withSize) {
    storeTime(db, `small_tried:${channel}`, now);
    storeTime(db, `one_on_one_tried:${channel}`, now);
    if (result && result.small !== null) storeTime(db, `small_at:${channel}`, now);
    if (result && result.oneOnOne !== null) storeTime(db, `one_on_one_at:${channel}`, now);
    log(`small channel=${channel} people=${result ? result.counted : '?'} result=${result ? result.small : null}`);
  } else if (channelLike) {
    await checkOneOnOne(ctx, channel, { fresh });
  }
}

function age(db, key, now) {
  const t = store.getMeta(db, key);
  return t ? now() - Date.parse(t) : Infinity;
}

/** Fills in what is missing or older than 6 hours, for the channel and the sender of a message. */
async function enrichAfterStore(ctx, { channel, channelType, user }) {
  const { db, now } = ctx;
  if (user) await enrichUser(ctx, user);
  if (!channel) return;
  const ch = store.getChannel(db, channel);
  const incomplete =
    !ch || ch.ext_shared === null || ch.guests === null || ch.people === null ||
    ((channelType === 'channel' || channelType === 'group') && ch.one_on_one === null);
  const since = age(db, `flags_at:${channel}`, now);
  if ((incomplete && since > RETRY_MS) || since > FRESH_MS) {
    await enrichChannel(ctx, channel, { type: channelType });
  }
}

/** Does "one-on-one" need a new check? Never settled or older than an hour; 10 minutes of quiet after an attempt. */
function oneOnOneStale(ctx, channel) {
  const { db, now } = ctx;
  const withSize = small.limit(ctx.config) > 0; // then size and "one-on-one" are settled together, also for one hour
  const checkName = withSize ? 'small' : 'one_on_one';
  if (age(db, `${checkName}_tried:${channel}`, now) < RETRY_MS) return false;
  const ch = store.getChannel(db, channel);
  if (!ch || ch.one_on_one === null || (withSize && (ch.small === null || ch.small === undefined))) return true;
  return age(db, `${checkName}_at:${channel}`, now) > ONE_ON_ONE_FRESH_MS;
}

/** Settle one-on-one (and with capture.small the size) before storing if needed: channels and groups only, never DMs. */
async function resolveOneOnOne(ctx, channel, channelType) {
  if (channelType !== 'channel' && channelType !== 'group') return;
  if (!oneOnOneStale(ctx, channel)) return;
  if (small.limit(ctx.config) > 0) await once(`k:${channel}`, () => fetchChannel(ctx, channel, { type: channelType, early: true }));
  else await checkOneOnOne(ctx, channel);
}

/** Conversations with messages in the last 30 days: [{id, type}]. */
function activeConversations(db) {
  return db
    .prepare(
      `SELECT DISTINCT m.channel AS id, c.type AS type FROM messages m
         LEFT JOIN channels c ON c.id = m.channel
        WHERE m.inserted_at >= datetime('now', '-30 days')`,
    )
    .all();
}

/** Refresh attributes of recently active conversations (at most `max`, oldest first). */
async function refreshChannels(ctx, max = 40) {
  const { db, now } = ctx;
  const candidates = activeConversations(db)
    .map((r) => ({ ...r, age: age(db, `flags_at:${r.id}`, now) }))
    .filter((r) => r.age > FRESH_MS)
    .sort((a, b) => b.age - a.age)
    .slice(0, max);
  for (const k of candidates) await enrichChannel(ctx, k.id, { type: k.type || undefined });
  return candidates.length;
}

module.exports = {
  enrichUser, enrichChannel, checkOneOnOne, resolveOneOnOne, oneOnOneStale, enrichAfterStore,
  refreshChannels, activeConversations, loadUserList, storeUser,
};
