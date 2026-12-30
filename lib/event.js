/**
 * event.js - turns a Slack message event (live or caught up) into one uniform description.
 * Pure function, no I/O.
 *
 * Contract: normalize(event) -> null (ignore) or
 *   { form: 'message' | 'deleted', channel, channelType, user, text, ts, threadTs,
 *     message (the JSON stored as `raw`), before (text before an edit) }
 * Accepted are new messages without a subtype plus bot_message, file_share and thread_broadcast.
 * message_changed yields the inner message (not the envelope), message_deleted the deleted timestamp; a
 * `tombstone` placeholder (live or from history) counts as a deletion. All other subtypes (joins, topics, ...)
 * are ignored. What gets stored is decided by classify, not here.
 */

const MESSAGE_SUBTYPES = new Set(['bot_message', 'file_share', 'thread_broadcast']);

function fromMessage(form, event, m, before) {
  return {
    form,
    channel: event.channel,
    channelType: event.channel_type,
    user: m.user || m.bot_id,
    text: m.text || '',
    ts: m.ts,
    threadTs: m.thread_ts || null,
    message: m,
    before,
  };
}

function normalize(event) {
  if (!event) return null;

  if (event.subtype === 'message_changed') {
    const m = event.message;
    if (!event.channel || !m || !m.ts) return null;
    // Deleted parent with replies: Slack reports an edit that turns it into a placeholder.
    if (m.subtype === 'tombstone') {
      return { form: 'deleted', channel: event.channel, channelType: event.channel_type, ts: m.ts };
    }
    if (m.subtype && !MESSAGE_SUBTYPES.has(m.subtype)) return null;
    const before = event.previous_message ? event.previous_message.text || '' : undefined;
    return fromMessage('message', event, m, before);
  }

  if (event.subtype === 'message_deleted') {
    if (!event.channel || !event.deleted_ts) return null;
    return { form: 'deleted', channel: event.channel, channelType: event.channel_type, ts: event.deleted_ts };
  }

  if (!event.ts) return null;
  // Placeholder of a deleted parent with replies, as conversations.history also returns it.
  if (event.subtype === 'tombstone') {
    if (!event.channel) return null;
    return { form: 'deleted', channel: event.channel, channelType: event.channel_type, ts: event.ts };
  }
  if (event.subtype && !MESSAGE_SUBTYPES.has(event.subtype)) return null;
  return fromMessage('message', event, event, undefined);
}

module.exports = { normalize };
