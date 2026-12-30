/**
 * fake-slack.js - a fake Slack for tests and for the demo.
 *
 * Contract: fakeClock(startSec) returns a simulated clock (now, sleep). createFakeSlack(...) returns a client with
 * auth/search/conversations/users methods over made-up data and records EVERY call (`calls`). The rate limit applies on
 * the simulated clock: conversations.history and conversations.replies together 1 per minute, search.messages 20 per
 * minute, every other method 50 per minute. A call above that fails with `ratelimited` and is recorded in `violations`;
 * assertNoViolations() (afterEach) then fails the test. `world.throttle` is shared by all runs of a world. The search
 * understands `<@U...>` in the query (mentions).
 * Not included: real network calls, real messages. All texts and IDs are made up.
 */

const { createThrottle } = require('../../lib/throttle');

const MINUTE_MS = 60_000;
const built = []; // all fakes of this process, for assertNoViolations()

function fakeClock(startSec) {
  let ms = startSec * 1000;
  return {
    now: () => ms,
    sleep: async (d) => {
      ms += d;
    },
    sec: () => ms / 1000,
  };
}

/** Slack timestamp: seconds plus a running number. */
function ts(sec, n = 1) {
  return `${Math.floor(sec)}.${String(n).padStart(6, '0')}`;
}

const LIMITS = { history: 1, search: 20, others: 50 };

function createFakeSlack({ clock, me = 'UME', conversations = [], messages = [], users = [] }) {
  const calls = [];
  const violations = [];
  const windows = new Map();
  const g = new Map(conversations.map((c) => [c.id, c]));
  const n = new Map(users.map((u) => [u.id, u]));
  const failing = new Set();
  const channelErrors = new Map(); // conversation -> Slack error code for every call with this channel
  let maxCalls = 800; // more than this means an endless loop in the code under test
  let searchCap = Infinity; // Slack caps a search at 100 pages (paging.pages), even if there are more hits
  let listCycle = null; // conversations.list returns these cursors in turn (service fault: a cycle instead of an end)

  function enforceLimit(method) {
    const group = method === 'conversations.history' || method === 'conversations.replies'
      ? 'history' : method === 'search.messages' ? 'search' : 'others';
    const key = group === 'others' ? method : group;
    const now = clock.now();
    const list = (windows.get(key) || []).filter((t) => t > now - MINUTE_MS);
    if (list.length >= LIMITS[group]) {
      violations.push({ method, t: now });
      windows.set(key, list);
      const err = new Error('ratelimited');
      err.data = { error: 'ratelimited' };
      err.retryAfter = 60;
      throw err;
    }
    list.push(now);
    windows.set(key, list);
  }

  async function call(method, params, fn) {
    calls.push({ method, params, t: clock.now() });
    if (calls.length > maxCalls) throw new Error(`more than ${maxCalls} calls: endless loop?`);
    enforceLimit(method);
    if (params && params.channel && channelErrors.has(params.channel)) {
      const code = channelErrors.get(params.channel);
      throw Object.assign(new Error(code), { data: { error: code } });
    }
    if (failing.has(method)) {
      const err = new Error(method);
      err.data = { error: 'simulated_error' };
      throw err;
    }
    return fn();
  }

  const inRange = (m, p) => {
    const ts = Number(m.ts);
    const low = Number(p.oldest || 0);
    const top = p.latest === undefined ? Infinity : Number(p.latest);
    const mentioning = p.inclusive === true || p.inclusive === 'true';
    return (mentioning ? ts >= low : ts > low) && (mentioning ? ts <= top : ts < top);
  };
  const unindexed = new Set(); // messages the search never returns (index gap)
  const top = (m) => !m.thread_ts || m.thread_ts === m.ts || m.subtype === 'thread_broadcast';
  const page = (list, params, max) => {
    const from = Number(params.cursor || 0);
    const limit = Math.min(Number(params.limit || max), max);
    const part = list.slice(from, from + limit);
    const more = from + limit < list.length;
    return { part, cursor: more ? String(from + limit) : '' };
  };
  // deleted: gone completely; tombstone: deleted parent with replies (placeholder in history/replies).
  // Parents with replies carry thread_ts, reply_count and latest_reply, as in Slack.
  const view = (m) => {
    if (m.tombstone) return { ts: m.ts, thread_ts: m.thread_ts || m.ts, subtype: 'tombstone', hidden: true, text: 'This message was deleted.' };
    if (m.thread_ts && m.thread_ts !== m.ts) return m;
    const responses = messages.filter((x) => x.channel === m.channel && x.thread_ts === m.ts && x.ts !== m.ts && !x.deleted);
    if (!responses.length) return m;
    return { ...m, thread_ts: m.ts, reply_count: responses.length, latest_reply: responses.reduce((a2, x) => (Number(x.ts) > Number(a2) ? x.ts : a2), m.ts) };
  };
  const inConversation = (c) => messages.filter((m) => m.channel === c && !m.deleted);

  let lastSearch = {};
  /** Messages for a query: understands after:, before: (days) and <@ID>; every other word has to occur in the text. */
  function findMessages(p) {
    const query = p.query || '';
    const after = /after:(\d{4}-\d{2}-\d{2})/.exec(query);
    const from = after ? Date.parse(`${after[1]}T00:00:00Z`) / 1000 + 86400 : 0;
    const before = /before:(\d{4}-\d{2}-\d{2})/.exec(query);
    const until = before ? Date.parse(`${before[1]}T00:00:00Z`) / 1000 : Infinity;
    const words = query.split(/\s+/).filter((w) => w && !/^(after|before):/.test(w)).map((w) => w.toLowerCase());
    const direction = p.sort_dir === 'asc' ? 1 : -1;
    return messages
      .filter((m) => !m.deleted && !m.tombstone && Number(m.ts) >= from && Number(m.ts) < until
        && !unindexed.has(`${m.channel}|${m.ts}`) && g.has(m.channel) && g.get(m.channel).members.includes(me)
        && words.every((w) => String(m.text || '').toLowerCase().includes(w)))
      .sort((a, b) => direction * (Number(a.ts) - Number(b.ts)));
  }
  function asHit(m) {
    const c = g.get(m.channel);
    const thread = m.thread_ts && m.thread_ts !== m.ts ? `?thread_ts=${m.thread_ts}&cid=${m.channel}` : '';
    return {
      type: c.type === 'im' ? 'im' : 'message',
      user: m.user, username: (n.get(m.user) || {}).name || m.user, ts: m.ts, text: m.text || '',
      channel: { id: c.id, name: c.name, is_im: c.type === 'im', is_mpim: c.type === 'mpim',
        is_private: c.type === 'group' || c.type === 'mpim' },
      permalink: `https://example.slack.test/archives/${c.id}/p${m.ts.replace('.', '')}${thread}`,
    };
  }

  const client = {
    auth: { test: (p = {}) => call('auth.test', p, () => ({ ok: true, user_id: me, team_id: 'T0EXAMPLE' })) },
    search: {
      messages: (p) => call('search.messages', p, () => {
        const num = Number(p.page || 1);
        const key = `${p.query}|${p.sort_dir}|${messages.length}`;
        // Later pages of the same search read the result of page 1; computing it again for each of 100 pages is slow.
        if (num === 1 || lastSearch.key !== key) lastSearch = { key, found: findMessages(p) };
        const { found } = lastSearch;
        const perPage = Math.min(Number(p.count || 20), 100);
        const pages = Math.min(Math.max(1, Math.ceil(found.length / perPage)), searchCap);
        return {
          ok: true,
          messages: {
            matches: num > searchCap ? [] : found.slice((num - 1) * perPage, num * perPage).map(asHit),
            paging: { count: perPage, total: found.length, page: num, pages },
          },
        };
      }),
    },
    conversations: {
      history: (p) => call('conversations.history', p, () => {
        const list = inConversation(p.channel).filter(top)
          .filter((m) => inRange(m, p))
          .sort((a, b) => Number(b.ts) - Number(a.ts));
        const { part, cursor } = page(list, p, 15);
        return { ok: true, messages: part.map(view), has_more: Boolean(cursor), response_metadata: { next_cursor: cursor } };
      }),
      replies: (p) => call('conversations.replies', p, () => {
        const list = inConversation(p.channel)
          .filter((m) => m.ts === p.ts || (m.thread_ts === p.ts && inRange(m, p)))
          .sort((a, b) => Number(a.ts) - Number(b.ts));
        const { part, cursor } = page(list, p, 15);
        return { ok: true, messages: part.map(view), has_more: Boolean(cursor), response_metadata: { next_cursor: cursor } };
      }),
      list: (p) => call('conversations.list', p, () => {
        if (listCycle) {
          const num = listCycle.n;
          listCycle.n += 1;
          return { ok: true, channels: [], response_metadata: { next_cursor: listCycle.cursor[num % listCycle.cursor.length] } };
        }
        const types = String(p.types || 'public_channel').split(',');
        const form = (c) => (c.type === 'im' ? 'im' : c.type === 'mpim' ? 'mpim' : c.type === 'group' ? 'private_channel' : 'public_channel');
        const list = [...g.values()].filter((c) => types.includes(form(c)) && c.members.includes(me));
        const { part, cursor } = page(list, p, 200);
        return {
          ok: true,
          channels: part.map((c) => ({ id: c.id, name: c.name, is_member: true, purpose: { value: c.purpose || '' }, is_im: c.type === 'im', is_mpim: c.type === 'mpim',
            is_private: c.type === 'group' || c.type === 'mpim' })),
          response_metadata: { next_cursor: cursor },
        };
      }),
      info: (p) => call('conversations.info', p, () => {
        const c = g.get(p.channel);
        if (!c) throw Object.assign(new Error('channel_not_found'), { data: { error: 'channel_not_found' } });
        return { ok: true, channel: { id: c.id, name: c.name, is_im: c.type === 'im', is_mpim: c.type === 'mpim',
          is_private: c.type === 'group' || c.type === 'mpim', is_ext_shared: Boolean(c.extShared),
          ...(c.type === 'im' ? { user: c.members.find((id) => id !== me) } : {}) } };
      }),
      members: (p) => call('conversations.members', p, () => {
        const c = g.get(p.channel);
        if (!c) throw Object.assign(new Error('channel_not_found'), { data: { error: 'channel_not_found' } });
        const { part, cursor } = page(c.members, p, 200);
        return { ok: true, members: part, response_metadata: { next_cursor: cursor } };
      }),
    },
    users: {
      info: (p) => call('users.info', p, () => {
        const u = n.get(p.user);
        if (!u) throw Object.assign(new Error('user_not_found'), { data: { error: 'user_not_found' } });
        return { ok: true, user: u };
      }),
      list: (p) => call('users.list', p, () => ({ ok: true, members: [...n.values()], response_metadata: { next_cursor: '' } })),
    },
  };

  // One shared throttle per fake Slack: several runs in a row keep the rate limit together, like the daemon.
  const throttle = createThrottle({ now: clock.now, sleep: clock.sleep });
  const world = {
    client, me, calls, violations, messages, conversations: g, users: n, throttle,
    countCalls: (method) => calls.filter((a) => a.method === method).length,
    failOn: (method) => failing.add(method),
    heal: (method) => failing.delete(method),
    unindexed, channelErrors,
    limitCalls: (n) => { maxCalls = n; },
    capSearch: (pages) => { searchCap = pages; },
    cycleList: (cursor) => { listCycle = { cursor, n: 0 }; },
  };
  built.push(world);
  return world;
}

/**
 * Throws if a fake violated the rate limit since the last call (a call above the limit is an error of the test).
 * `expected` = number of allowed violations, only for tests that check the rate limit itself.
 * The test files call it after every test (afterEach).
 */
function assertNoViolations(expected = 0) {
  const sum = built.reduce((a, w) => a + w.violations.length, 0);
  built.length = 0;
  if (sum !== expected) throw new Error(`rate limit violated: ${sum} calls above the limit (expected ${expected})`);
}

let trafficNo = 100000;

/**
 * Steady traffic in a conversation: `perHour` messages per hour from `from` to `until` (seconds). Recreates normal
 * operation before and during an outage; without it the search would never be truncated. Returns the number of messages.
 */
function traffic(world, { channel, from, until, perHour, user = 'UBRUNO', text = 'noise' }) {
  const step = 3600 / perHour;
  let count = 0;
  for (let t = from; t < until; t += step) {
    trafficNo = trafficNo >= 999_999 ? 100000 : trafficNo + 1;
    world.messages.push({ channel, ts: ts(t, trafficNo), user, text });
    count += 1;
  }
  return count;
}

/** Change attributes of a user (guest, bot, deactivated), as happens in Slack over time. */
function changeUser(world, id, attrs) {
  const u = world.users.get(id);
  if (!u) throw new Error(`fake Slack: unknown user ${id}`);
  Object.assign(u, attrs);
  return u;
}

/** A Slack with 120 conversations (all known) and a few people, a bot and a guest. */
function fakeWorld(clock) {
  const users = [
    { id: 'UME', name: 'me', real_name: 'Me Myself', team_id: 'T0EXAMPLE', is_bot: false },
    { id: 'UADA', name: 'ada', real_name: 'Ada Example', team_id: 'T0EXAMPLE', is_bot: false },
    { id: 'UBRUNO', name: 'bert', real_name: 'Bruno Sample', team_id: 'T0EXAMPLE', is_bot: false },
    { id: 'UCLEO', name: 'cara', real_name: 'Cleo Sample', team_id: 'T0EXAMPLE', is_bot: false },
    { id: 'UBOT1', name: 'assist', real_name: 'Assistent', team_id: 'T0EXAMPLE', is_bot: true },
    { id: 'UGUEST', name: 'guest', real_name: 'Guest External', team_id: 'T0EXAMPLE', is_bot: false, is_restricted: true },
  ];
  const conversations = [];
  for (let i = 0; i < 120; i += 1) {
    const type = i % 4 === 0 ? 'im' : i % 4 === 1 ? 'mpim' : i % 4 === 2 ? 'group' : 'channel';
    conversations.push({
      id: `${type === 'im' ? 'D' : type === 'mpim' ? 'G' : type === 'group' ? 'G' : 'C'}0000${String(i).padStart(3, '0')}`,
      type, name: `k${i}`,
      members: type === 'im' ? ['UME', 'UADA'] : ['UME', 'UADA', 'UBRUNO', 'UCLEO'],
    });
  }
  return createFakeSlack({ clock, conversations, users });
}

module.exports = { fakeClock, createFakeSlack, fakeWorld, ts, LIMITS, traffic, changeUser, assertNoViolations };
