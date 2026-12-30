/**
 * resolve.js - target resolution for the CLI: "#channel", "@person" or a raw ID -> conversation ID.
 *
 * Two ways: `resolveTarget` for reading may take a name from the database cache. `resolveForWrite` always asks Slack: a
 * cached name can be outdated (channel renamed, name reused), and a message must not go to the wrong channel. Its label
 * is the current name in Slack plus the ID.
 */

const { oneLine } = require('./format');

const CONVERSATION_ID = /^[CDG][A-Z0-9]{6,}$/;
const USER_ID = /^[UW][A-Z0-9]{6,}$/;

/** For reading: cache first, then Slack. */
async function resolveTarget(client, db, store, target) {
  const t = String(target || '').trim();
  if (CONVERSATION_ID.test(t)) return t;
  if (db && t.startsWith('#')) {
    const row = db.prepare('SELECT id FROM channels WHERE name = ?').get(t.slice(1));
    if (row) return row.id;
  }
  return (await resolveForWrite(client, db, store, t)).id;
}

/** For writing: { id, label } from Slack, never from the cache. */
async function resolveForWrite(client, db, store, target) {
  const t = String(target || '').trim();
  if (CONVERSATION_ID.test(t)) return { id: t, label: await describeConversation(client, t) };

  if (t.startsWith('#')) {
    const name = t.slice(1);
    const found = [];
    for (const c of await listChannels(client)) {
      if (db) store.upsertChannel(db, { id: c.id, name: c.name, type: c.is_private ? 'group' : 'channel' });
      if (c.name === name) found.push(c);
    }
    if (!found.length) throw new Error(`Channel ${t} not found`);
    if (found.length > 1) throw new Error(`${t} exists ${found.length} times: ${found.map((c) => c.id).join(', ')}. Use the ID.`);
    return { id: found[0].id, label: `#${oneLine(found[0].name)} (${found[0].id})` };
  }

  if (t.startsWith('@') || USER_ID.test(t)) {
    const person = await resolvePerson(client, db, t.replace(/^@/, ''));
    const open = await client.conversations.open({ users: person.id });
    return { id: open.channel.id, label: `@${personLabel(person)}` };
  }

  throw new Error(`Cannot resolve target "${t}" (expected #channel, @person or an ID)`);
}

const personLabel = (person) => `${oneLine(person.name)} (${person.id})`;

/** Current name of a conversation in Slack, with its ID. */
async function describeConversation(client, id) {
  let ch;
  try {
    ch = (await client.conversations.info({ channel: id })).channel || {};
  } catch (err) {
    // A bot token may be allowed to post without being allowed to look. The ID is exact, so say what is missing and go on.
    if (err && err.data && err.data.error === 'missing_scope') return `${id} (name not checked: missing_scope)`;
    throw err;
  }
  if (ch.is_im) return `@${ch.user ? oneLine((await livePerson(client, ch.user)).name) : 'unknown'} (${id})`;
  return `${ch.is_mpim ? 'group DM ' : '#'}${oneLine(ch.name)} (${id})`;
}

async function livePerson(client, id) {
  const { user } = await client.users.info({ user: id });
  return { id, name: user.real_name || user.name };
}

/**
 * Person for a name (handle, real name or display name, also in parts) or an ID, always from Slack. More than one match is
 * an error, even if one of them is exact: display names are free to choose, so anybody could call themselves "ada".
 */
async function resolvePerson(client, db, query) {
  const person = USER_ID.test(query) ? await livePerson(client, query) : await findPerson(client, query);
  if (db) {
    db.prepare('INSERT INTO users (id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name')
      .run(person.id, person.name);
  }
  return person;
}

async function findPerson(client, query) {
  const q = query.trim().toLowerCase();
  if (!q) throw new Error('A person needs a name or an ID');
  const found = [];
  let cursor;
  do {
    const res = await client.users.list({ limit: 200, cursor });
    for (const u of res.members) {
      if (u.deleted || u.is_bot) continue;
      const names = [u.name, u.real_name, u.profile && u.profile.display_name].filter(Boolean);
      if (names.some((n) => n.toLowerCase().includes(q))) found.push({ id: u.id, name: u.real_name || u.name, handle: u.name });
    }
    cursor = res.response_metadata && res.response_metadata.next_cursor;
  } while (cursor);
  if (!found.length) throw new Error(`Person "@${query}" not found`);
  if (found.length > 1) {
    const some = found.slice(0, 10).map((p) => `${oneLine(p.name)} (@${oneLine(p.handle)}, ${p.id})`).join(', ');
    throw new Error(`"@${query}" matches ${found.length} people: ${some}${found.length > 10 ? ', ...' : ''}. Use the ID.`);
  }
  return { id: found[0].id, name: found[0].name };
}

/** Display name for a user ID: database cache, then API (best effort), then the ID. */
async function userName(client, db, userId) {
  if (!userId) return '?';
  if (db) {
    const row = db.prepare('SELECT name FROM users WHERE id = ?').get(userId);
    if (row && row.name) return row.name;
  }
  try {
    const res = await client.users.info({ user: userId });
    const name = res.user.real_name || res.user.name;
    if (db) db.prepare('INSERT INTO users (id, name) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name')
      .run(userId, name);
    return name;
  } catch {
    return userId;
  }
}

/** All non-archived channels (public and private) the token can see. */
async function listChannels(client) {
  const all = [];
  let cursor;
  do {
    const res = await client.conversations.list({
      types: 'public_channel,private_channel', exclude_archived: true, limit: 200, cursor,
    });
    all.push(...res.channels);
    cursor = res.response_metadata && res.response_metadata.next_cursor;
  } while (cursor);
  return all;
}

/**
 * Channels for a spoken name: substring of name, purpose or topic, ignoring case, with hyphens and
 * underscores treated as spaces. Exact names first, then partial names, then purpose or topic.
 */
function matchChannels(channels, query) {
  const norm = (s) => String(s || '').toLowerCase().replace(/[-_#]+/g, ' ').trim();
  const q = norm(query);
  if (!q) return [...channels].sort((a, b) => a.name.localeCompare(b.name));
  const rank = (c) => {
    const name = norm(c.name);
    if (name === q) return 0;
    if (name.includes(q)) return 1;
    const extra = norm(`${c.purpose && c.purpose.value} ${c.topic && c.topic.value}`);
    return extra.includes(q) ? 2 : null;
  };
  return channels
    .map((c) => ({ c, r: rank(c) }))
    .filter((x) => x.r !== null)
    .sort((a, b) => a.r - b.r || a.c.name.localeCompare(b.c.name))
    .map((x) => x.c);
}

/** Channel display name from the database cache, otherwise the ID. */
function channelName(db, channelId) {
  if (db) {
    const row = db.prepare('SELECT name, type FROM channels WHERE id = ?').get(channelId);
    if (row && row.name) return `#${row.name}`;
    if (row && (row.type === 'im' || row.type === 'mpim')) return `DM ${channelId}`;
  }
  return channelId;
}

module.exports = {
  resolveTarget, resolveForWrite, resolvePerson, personLabel, userName, channelName, listChannels, matchChannels,
};
