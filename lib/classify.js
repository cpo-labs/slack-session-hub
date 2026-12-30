/**
 * classify.js - decides for each incoming message whether to store it, and under which kind.
 * Pure function, testable without Slack.
 *
 * capture.im and capture.mpim are off by default. The daemon still receives those events, but
 * drops them unstored and only counts them (meta `skipped_im`, `skipped_mpim`).
 */

/**
 * @param {object} ev      { channel, channelType, user, text, ts, threadTs }
 * @param {object} ctx     { me, capture, isOwnThread(channel, threadTs) }
 *                         optional: stored(channel) - the store already holds messages from there,
 *                         oneOnOne(channel) - channel with exactly one other person besides you,
 *                         smallChannel(channel) - channel row {small, ext_shared} or null (only with capture.small > 0),
 *                         smallSince - seconds: messages before this do not count as small
 * @returns {string|null}  kind, or null (= do not store)
 */
const { isSmall } = require('./small-channels');

function classify(ev, ctx) {
  const { me, capture } = ctx;
  const isSelf = ev.user === me;

  if (ev.channelType === 'im') {
    return capture.im ? (isSelf ? 'self' : 'im') : null;
  }
  if (ev.channelType === 'mpim') {
    return capture.mpim ? (isSelf ? 'self' : 'mpim') : null;
  }

  // channel / group
  const watched = capture.watchlist.includes(ev.channel);
  if (watched) return isSelf ? 'self' : 'watchlist';
  const oneOnOne = Boolean(ctx.oneOnOne && ctx.oneOnOne(ev.channel));
  // Small channel: at most capture.small people, not shared externally, only from the moment it was switched on.
  const small = Boolean(ctx.smallChannel && isSmall(capture, ctx.smallChannel(ev.channel)) && Number(ev.ts) >= (ctx.smallSince || 0));
  if (isSelf) {
    // Your own message counts only where incoming messages are stored (otherwise a reader could not
    // see that you already answered); everywhere else it only feeds thread tracking.
    return oneOnOne || small || (ctx.stored && ctx.stored(ev.channel)) ? 'self' : null;
  }
  if (capture.mentions && ev.text && ev.text.includes(`<@${me}>`)) return 'mention';
  // Channel with one other person (for example you and an assistant's owner): every message there is for you.
  if (oneOnOne) return ev.threadTs && ev.threadTs !== ev.ts ? 'thread' : 'mention';
  if (capture.ownThreads && ev.threadTs && ctx.isOwnThread(ev.channel, ev.threadTs)) {
    return 'thread';
  }
  return small ? 'small' : null;
}

/** "24h" / "7d" / "90m" -> Unix seconds (now minus the span). */
function sinceToTs(spec, nowMs) {
  const m = String(spec || '').match(/^(\d+)([mhd])$/);
  if (!m) return null;
  const mult = { m: 60, h: 3600, d: 86400 }[m[2]];
  return String((nowMs / 1000) - Number(m[1]) * mult);
}

/** Conversation type from a Slack channel object (conversations.info or a search hit): im|mpim|group|channel. */
function typeOf(ch, hitType) {
  if (hitType === 'im' || (ch && ch.is_im)) return 'im';
  if (ch && ch.is_mpim) return 'mpim';
  if (ch && (ch.is_private || ch.is_group)) return 'group';
  return 'channel';
}

module.exports = { classify, sinceToTs, typeOf };
