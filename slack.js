#!/usr/bin/env node
/**
 * slack.js - the command line tool. Run `node slack.js help` for the commands (USAGE below).
 *
 * history, inbox and status read the SQLite inbox filled by daemon.js. search, send, channel, channels, user, resolve,
 * read-state, mark and `history --live` talk to the Slack Web API.
 *
 * Nothing is written to Slack without a confirmation: at a terminal you are asked y/N, everywhere else the command stops
 * unless --yes is given. A Claude Code session adds --yes only after you approved the exact text. Every writing action
 * goes into the audit log.
 */

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { WebClient } = require('@slack/web-api');
const {
  loadEnv, loadConfig, resolveDbPath, HOME, sendsAsBot, clientOptions, singleShotOptions,
} = require('./lib/env');
const { sinceToTs } = require('./lib/classify');
const {
  resolveTarget, resolveForWrite, resolvePerson, personLabel, userName, channelName, listChannels, matchChannels,
} = require('./lib/resolve');
const { parseArgs } = require('./lib/args');
const { audited, errorName, NotStartedError } = require('./lib/audit');
const {
  INDENT, clean, oneLine, print, printError, tsToLocal, messageLine,
} = require('./lib/format');
const store = require('./lib/db');

const USAGE = `slack-session-hub - read, search and (after your approval) write Slack from any session

Usage: node slack.js <command> [arguments]

Read
  history <target> [--since 24h] [--limit 50]   stored messages (needs the daemon)
  history <target> --live                       last 15 messages straight from Slack
  search <query> [--count 20]                   Slack search, e.g. 'invoice from:@ada in:#general'
  inbox [open|unread] [--md]                    unanswered DMs, mentions, threads, watchlist
  inbox done <channel:ts>                       take a message off the inbox
  status                                        daemon health, capture rules, missing scopes

Find
  channels [name]                               list channels, or find one by part of its name
  resolve <target>                              print the conversation ID
  user <name>                                   print the user ID for a <@ID> mention
  read-state <channel-id>                       print "<last_read> <partner>"

Write (asks y/N; without a terminal it needs --yes)
  send <target> '<text>' [--thread <ts>] [--yes] [--as-user]
  send <target> --text-stdin [--thread <ts>] --yes < draft.txt
  mark <channel-id> <ts> --yes                  set your read position
  channel create <name> [--private] [--yes]
  channel archive <target> [--yes]
  channel invite <target> <@person...> [--yes]

Settings
  watchlist [list|add <channel-id>|remove <channel-id>]
  help

<target> is #channel, @person or an ID (C..., D..., G..., U...). A name that matches several people is refused.
Before writing, the name is looked up in Slack and shown with its ID.
The text of send is one argument. Unknown options are an error; "--" ends the options, so that a text may start with "--":
  send '#launch' --yes -- '--dry-run is the option you need'
`;

const HEARTBEAT_STALE_MIN = 5;
const STORE_COMMANDS = new Set(['history', 'inbox', 'status']);
// These ask Slack exactly once: a retried chat.postMessage after an accepted one would send twice in your name.
const SINGLE_SHOT_COMMANDS = new Set(['send', 'channel', 'read-state', 'mark', 'status']);

function fail(msg) {
  printError(`Error: ${oneLine(msg)}\n`);
  process.exit(1);
}

function ageHours(slackTs) {
  return (Date.now() / 1000 - Number(slackTs)) / 3600;
}

async function confirm(question) {
  if (!process.stdin.isTTY) {
    fail('not confirmed: there is no terminal to ask. Show the action to the user and add --yes after they approve it.');
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((r) => rl.question(`${clean(question)} [y/N] `, r));
  rl.close();
  return /^y(es)?$/i.test(answer.trim());
}

// --- Read -----------------------------------------------------

async function cmdHistory(client, db, args) {
  const o = parseArgs('history', args, { flags: ['--live'], options: ['--since', '--limit'] });
  const since = o['--since'] ?? '24h';
  const limit = Number(o['--limit'] ?? '50');
  const [target, ...more] = o.rest;
  if (!target) fail('history: target missing (#channel, @person or ID)');
  if (more.length) fail('history: too many arguments');
  const oldest = sinceToTs(since, Date.now()) || fail(`history: cannot read --since "${since}" (for example 90m, 24h, 7d)`);
  if (!Number.isInteger(limit) || limit < 1) fail('history: --limit needs a positive number');
  const channelId = await resolveTarget(client, db, db ? store : null, target);

  if (o['--live']) {
    // Exactly one call with 15 messages: this works even under Slack's strictest limit for history (lib/throttle.js).
    const res = await client.conversations.history({ channel: channelId, limit: 15 });
    const msgs = (res.messages || []).filter((m) => m.ts).reverse();
    if (!msgs.length) return void print('No messages.\n');
    for (const m of msgs) {
      const who = m.user ? await userName(client, db, m.user) : (m.username || m.bot_id || '?');
      print(messageLine(m, { who, text: (m.text || '').slice(0, 500) }));
    }
    return;
  }

  const config = loadConfig();
  // The newest `limit` messages of the period, printed oldest first.
  const rows = db.prepare(
    'SELECT * FROM messages WHERE channel = ? AND ts >= ? AND deleted = 0 ORDER BY ts DESC LIMIT ?'
  ).all(channelId, oldest, limit).reverse();

  if (!config.capture.watchlist.includes(channelId)) {
    const row = db.prepare('SELECT type FROM channels WHERE id = ?').get(channelId);
    const type = row && row.type;
    if (type === 'channel' || type === 'group' || !type) {
      print('Note: this channel is not on the watchlist, so the store only holds mentions and your own '
        + `threads. To keep everything: node slack.js watchlist add ${channelId}\n\n`);
    }
  }
  if (!rows.length) {
    print(`No stored messages for ${oneLine(channelName(db, channelId))} in the last ${since}.\n`);
    return;
  }
  for (const m of rows) {
    const who = await userName(client, db, m.user);
    print(messageLine(m, { who }));
  }
}

async function cmdSearch(client, args) {
  const o = parseArgs('search', args, { options: ['--count'] });
  const count = Number(o['--count'] ?? '20');
  if (!Number.isInteger(count) || count < 1) fail('search: --count needs a positive number');
  const query = o.rest.join(' ').trim() || fail('search: query missing');
  const res = await client.search.messages({ query, count, sort: 'timestamp', sort_dir: 'desc' });
  const matches = (res.messages && res.messages.matches) || [];
  if (!matches.length) {
    print('No hits.\n');
    return;
  }
  for (const m of matches) {
    const chan = m.channel && (m.channel.name ? `#${m.channel.name}` : m.channel.id);
    print(messageLine(m, { where: chan, who: m.username || m.user }));
  }
}

async function cmdInbox(client, db, args) {
  const config = loadConfig();
  const o = parseArgs('inbox', args, { flags: ['--md'] });
  const md = o['--md'];
  const [sub = 'open', key, ...more] = o.rest;
  if (more.length || (key && sub !== 'done')) fail('inbox: too many arguments');

  if (sub === 'done') {
    if (!key) fail('inbox done: <channel:ts> missing');
    const [channel, ts] = key.split(':');
    const { changes } = db.prepare("UPDATE messages SET status = 'done' WHERE channel = ? AND ts = ?").run(channel, ts);
    if (!changes) fail(`inbox done: ${key} is not in the store`);
    print(`${key} done.\n`);
    return;
  }
  if (sub !== 'open' && sub !== 'unread') fail(`inbox: unknown subcommand "${sub}" (open|unread|done)`);

  const unread = db.prepare(
    "SELECT * FROM messages WHERE status = 'open' AND kind != 'self' AND deleted = 0 ORDER BY ts DESC LIMIT 200"
  ).all();

  let items = unread;
  if (sub === 'open') {
    const { dmUnansweredHours, mentionUnansweredHours } = config.triage;
    const after = {
      im: dmUnansweredHours, mpim: dmUnansweredHours, small: dmUnansweredHours,
      mention: mentionUnansweredHours, thread: mentionUnansweredHours, watchlist: -Infinity,
    };
    items = unread.filter((m) => ageHours(m.ts) >= after[m.kind]);
  }

  const health = daemonHealthLine(db);
  const lines = [];
  if (md) lines.push('### Slack');
  if (health) lines.push(health);
  if (!items.length) lines.push(sub === 'unread' ? 'No unread messages in the store.' : 'Nothing open.');
  for (const m of items.slice(0, 30)) {
    const who = oneLine(await userName(client, db, m.user));
    const chan = oneLine(channelName(db, m.channel));
    const text = oneLine(m.text).slice(0, 140);
    lines.push(md
      ? `- **${chan}** ${who} (${tsToLocal(m.ts)}, ${m.kind}): ${text}`
      : `[${tsToLocal(m.ts)}] ${chan} ${who} (${m.kind}): ${text}  -> done: ${m.channel}:${m.ts}`);
  }
  if (items.length > 30) lines.push(`... and ${items.length - 30} more`);
  print(lines.join('\n') + '\n');
}

function daemonHealthLine(db) {
  const hb = store.getMeta(db, 'heartbeat_at');
  if (!hb) return 'WARNING: the daemon has never written a heartbeat.';
  const ageMin = (Date.now() - Date.parse(hb)) / 60000;
  if (ageMin > HEARTBEAT_STALE_MIN) {
    return `WARNING: the daemon has been silent for ${Math.round(ageMin)} min (last heartbeat ${hb}).`;
  }
  return null;
}

async function cmdStatus(client, db, args = []) {
  if (parseArgs('status', args).rest.length) fail('status: too many arguments');
  const { capture } = loadConfig();
  const meta = (key, fallback) => oneLine(store.getMeta(db, key) || fallback);
  const counts = db.prepare('SELECT kind, COUNT(*) AS n FROM messages GROUP BY kind ORDER BY n DESC').all();
  const lines = [
    `User:         ${meta('me', '?')} (team ${meta('team_id', '?')})`,
    `Connected:    ${meta('connected_at', 'never')}`,
    `Heartbeat:    ${meta('heartbeat_at', 'never')}`,
    `Last event:   ${meta('last_event_at', 'never')}`,
    `Caught up:    ${meta('caught_up_at', 'never')} (stuck conversations: ${meta('catchup_stuck', 0)})`,
    `Capture:      im=${capture.im} mpim=${capture.mpim} mentions=${capture.mentions} small=${capture.small || 0} watchlist=[${capture.watchlist.join(', ')}]`,
    `Not stored (capture off): im=${meta('skipped_im', 0)} mpim=${meta('skipped_mpim', 0)}`,
    'Messages:     ' + (counts.map((c) => `${c.kind}=${c.n}`).join(' ') || 'none'),
    await scopeLine(client),
  ];
  const health = daemonHealthLine(db);
  if (health) lines.unshift(health);
  print(lines.join('\n') + '\n');
}

// --- Read state -----------------------------------------------

const CHANNEL_ID_PATTERN = /^[CDG][A-Z0-9]{8,}$/;
const TS_PATTERN = /^\d{10}\.\d{6}$/;
const READ_STATE_SCOPES = [
  'channels:read', 'groups:read', 'im:read', 'mpim:read', // conversations.info
  'channels:write', 'groups:write', 'im:write', 'mpim:write', // conversations.mark
];

/** Name of the Slack error on stderr, exit 2. */
function exitWithSlackError(err) {
  process.stderr.write(`error ${oneLine(errorName(err))}\n`);
  process.exit(2);
}

/** read-state <channel-id>: exactly one line "<last_read> <partner>" (partner: the other person of a DM, otherwise -). */
async function cmdReadState(client, args) {
  const [channel = '', ...more] = parseArgs('read-state', args).rest;
  if (!CHANNEL_ID_PATTERN.test(channel) || more.length) fail('read-state: expected exactly one ID of the form C..., D... or G...');
  let res;
  try {
    res = await client.conversations.info({ channel });
  } catch (err) {
    return exitWithSlackError(err);
  }
  const ch = (res && res.channel) || {};
  print(`${oneLine(ch.last_read || '0000000000.000000')} ${ch.is_im && ch.user ? oneLine(ch.user) : '-'}\n`);
}

/** mark <channel-id> <ts> --yes: set the read position (writes to Slack, only with --yes). */
async function cmdMark(client, args) {
  const o = parseArgs('mark', args, { flags: ['--yes'] });
  const [channel = '', ts = '', ...more] = o.rest;
  if (!CHANNEL_ID_PATTERN.test(channel)) fail('mark: expected an ID of the form C..., D... or G...');
  if (!TS_PATTERN.test(ts)) fail('mark: expected a timestamp like 1765000000.000100 (10 digits, dot, 6 digits)');
  if (more.length) fail('mark: too many arguments');
  if (!o['--yes']) fail('mark: nothing is set without --yes');
  try {
    await audited('mark', { channel, ts }, () => client.conversations.mark({ channel, ts }));
  } catch (err) {
    if (err instanceof NotStartedError) throw err;
    return exitWithSlackError(err);
  }
  print('ok\n');
}

/** Line about the scopes for read-state and mark; names scopes only, never the token. */
async function scopeLine(client) {
  try {
    const res = await client.auth.test();
    const scopes = res && res.response_metadata && res.response_metadata.scopes;
    if (!Array.isArray(scopes) || !scopes.length) return 'Read-state scopes: unknown (Slack does not name the scopes of this token)';
    const missing = READ_STATE_SCOPES.filter((s) => !scopes.includes(s));
    return missing.length ? `Read-state scopes missing: ${missing.join(', ')}` : 'Read-state scopes: complete';
  } catch (err) {
    return `Read-state scopes: cannot check (${oneLine(errorName(err))})`;
  }
}

// --- Write ----------------------------------------------------

/** Read standard input to the end (for send --text-stdin). */
async function readStdin(stream) {
  const parts = [];
  for await (const part of stream) parts.push(Buffer.from(part));
  return Buffer.concat(parts).toString('utf-8');
}

/** Exactly one text argument, or standard input. The text has to be what the preview shows, so no hidden characters. */
async function textToSend(o, more, stdin) {
  let text;
  if (o['--text-stdin']) {
    if (more.length) fail('send: no further arguments with --text-stdin, the text comes from standard input');
    text = (await readStdin(stdin)).replace(/\r\n/g, '\n').replace(/\n$/, '');
  } else {
    if (more.length > 1) fail('send: the text has to be one argument, put it in quotes (or use --text-stdin)');
    text = (more[0] || '').replace(/\r\n/g, '\n').trim();
  }
  if (!text.trim()) fail('send: text missing');
  if (clean(text) !== text) fail('send: the text contains control characters that a preview cannot show');
  return text;
}

async function cmdSend(client, db, args, argvForAudit, stdin = process.stdin) {
  const o = parseArgs('send', args, { flags: ['--text-stdin', '--yes', '--as-user'], options: ['--thread'] });
  const threadTs = o['--thread'] ?? null;
  if (threadTs !== null && !TS_PATTERN.test(threadTs)) {
    fail('send: --thread needs a Slack timestamp like 1765000000.000100 (10 digits, dot, 6 digits)');
  }
  const [target, ...more] = o.rest;
  if (!target) fail('send: target missing');
  const text = await textToSend(o, more, stdin);

  const asBot = sendsAsBot(loadConfig(), Boolean(o['--as-user']));
  if (asBot && !process.env.SLACK_BOT_TOKEN) fail('send: SLACK_BOT_TOKEN is not set (this profile sends as a bot)');
  const sender = asBot ? new WebClient(process.env.SLACK_BOT_TOKEN, { ...clientOptions(), ...singleShotOptions() }) : client;
  const { id: channelId, label } = await resolveForWrite(sender, db, db ? store : null, target);
  const as = asBot ? 'as the bot' : 'as you';

  if (!o['--yes']) {
    print(`To ${label}${threadTs ? ` (thread ${threadTs})` : ''}, ${as}:\n\n${INDENT}${text.split('\n').join(`\n${INDENT}`)}\n\n`);
    if (!(await confirm('Send?'))) {
      print('Cancelled, nothing was sent.\n');
      return;
    }
  }

  const entry = {
    channel: channelId, label, target, thread_ts: threadTs, text, as: asBot ? 'bot' : 'user', argv: argvForAudit,
  };
  let res;
  try {
    res = await audited('send', entry,
      () => sender.chat.postMessage({ channel: channelId, text, ...(threadTs ? { thread_ts: threadTs } : {}) }), (r) => ({ ts: r.ts }));
  } catch (err) {
    if (err instanceof NotStartedError || (err.data && err.data.error)) throw err; // not sent, or refused by Slack
    throw new Error(`Slack did not confirm the message to ${label} (${errorName(err)}). It may have been delivered anyway: `
      + 'check the conversation before sending it again.');
  }
  print(`Sent to ${label} ${as} (ts ${oneLine(res.ts)}).\n`);
}

async function cmdChannel(client, db, args, argvForAudit) {
  const o = parseArgs('channel', args, { flags: ['--yes', '--private'] });
  const [sub, first, ...more] = o.rest;
  if (o['--private'] && sub !== 'create') fail('channel: --private belongs to create');
  const cancelled = async (question) => {
    if (o['--yes'] || (await confirm(question))) return false;
    print('Cancelled.\n');
    return true;
  };
  const named = (target) => resolveForWrite(client, db, db ? store : null, target);

  if (sub === 'create') {
    const name = first || fail('channel create: name missing');
    if (more.length) fail('channel create: too many arguments');
    const isPrivate = Boolean(o['--private']);
    if (await cancelled(`Create channel #${oneLine(name)}${isPrivate ? ' (private)' : ''}?`)) return;
    const res = await audited('channel.create', { name, private: isPrivate, argv: argvForAudit },
      () => client.conversations.create({ name, is_private: isPrivate }), (r) => ({ channel: r.channel.id }));
    print(`Created channel #${oneLine(res.channel.name || name)} (${oneLine(res.channel.id)}).\n`);
    return;
  }

  if (sub === 'archive') {
    if (!first) fail('channel archive: target missing');
    if (more.length) fail('channel archive: too many arguments');
    const { id: channel, label } = await named(first);
    if (await cancelled(`REALLY archive channel ${label}?`)) return;
    await audited('channel.archive', { channel, label, target: first, argv: argvForAudit }, () => client.conversations.archive({ channel }));
    print(`Archived ${label}.\n`);
    return;
  }

  if (sub === 'invite') {
    if (!first) fail('channel invite: target missing');
    if (!more.length) fail('channel invite: name at least one @person');
    const { id: channel, label } = await named(first);
    const people = [];
    for (const p of more) people.push(await resolvePerson(client, db, p.replace(/^@/, '')));
    const names = people.map(personLabel).join(', ');
    if (await cancelled(`Invite ${names} to ${label}?`)) return;
    const users = people.map((p) => p.id);
    await audited('channel.invite', { channel, label, users, argv: argvForAudit },
      () => client.conversations.invite({ channel, users: users.join(',') }));
    print(`Invited to ${label}: ${names}.\n`);
    return;
  }

  fail(`channel: unknown subcommand "${sub || ''}" (create|archive|invite)`);
}

// --- Find and settings ----------------------------------------

/** watchlist add|remove|list - edits config.json of the profile. */
function cmdWatchlist(args) {
  const [sub = 'list', id, ...more] = parseArgs('watchlist', args).rest;
  if (more.length) fail('watchlist: too many arguments');
  const config = loadConfig();
  if (sub === 'list') {
    print((config.capture.watchlist.join('\n') || 'The watchlist is empty.') + '\n');
    return;
  }
  if (sub !== 'add' && sub !== 'remove') fail(`watchlist: unknown subcommand "${sub}" (list|add|remove)`);
  if (!id) fail(`watchlist ${sub}: channel ID missing`);
  if (!/^[CDG][A-Z0-9]{6,}$/.test(id)) fail('watchlist: expected a raw channel ID (find it with: node slack.js channels <name>)');
  const list = new Set(config.capture.watchlist);
  if (sub === 'add') list.add(id);
  else list.delete(id);
  const next = { ...config, capture: { ...config.capture, watchlist: [...list] } };
  fs.writeFileSync(path.join(HOME, 'config.json'), JSON.stringify(next, null, 2) + '\n');
  print(`Watchlist: [${[...list].join(', ')}]\nRestart the daemon so that it takes effect.\n`);
}

/** resolve <target> - #channel or @person to a conversation ID, looked up in Slack: the ID may be used for writing. */
async function cmdResolve(client, db, args) {
  const [target, ...more] = parseArgs('resolve', args).rest;
  if (!target || more.length) fail('resolve: expected exactly one target');
  print(`${(await resolveForWrite(client, db, db ? store : null, target)).id}\n`);
}

/** channels [name] - list channels, optionally filtered by name or purpose. */
async function cmdChannels(client, db, args) {
  const query = parseArgs('channels', args).rest.join(' ').trim();
  const all = await listChannels(client);
  if (db) {
    for (const c of all) store.upsertChannel(db, { id: c.id, name: c.name, type: c.is_private ? 'group' : 'channel' });
  }
  const hits = matchChannels(all, query);
  if (!hits.length) return void print(`No channel matches "${oneLine(query)}".\n`);
  for (const c of hits) {
    const purpose = oneLine(c.purpose && c.purpose.value).slice(0, 80);
    const flags = `${c.is_private ? ' (private)' : ''}${c.is_member ? '' : ' (not a member)'}`;
    print(`${c.id}  #${oneLine(c.name)}${flags}${purpose ? `  - ${purpose}` : ''}\n`);
  }
}

/** user <name> - resolve a person, print ID and full name (for <@ID> mentions and as target of send). */
async function cmdUser(client, db, args) {
  const query = parseArgs('user', args).rest.join(' ').trim() || fail('user: name missing');
  const person = await resolvePerson(client, db, query.replace(/^@/, ''));
  print(`${person.id}  ${oneLine(person.name)}  (mention: <@${person.id}>)\n`);
}

// --- Main -----------------------------------------------------

async function main() {
  const argv = process.argv.slice(2);
  const args = [...argv];
  const cmd = args.shift();
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') return void print(USAGE);
  if (cmd === 'watchlist') return cmdWatchlist(args);
  const commands = {
    history: (client, db) => cmdHistory(client, db, args),
    search: (client) => cmdSearch(client, args),
    send: (client, db) => cmdSend(client, db, args, argv),
    channel: (client, db) => cmdChannel(client, db, args, argv),
    inbox: (client, db) => cmdInbox(client, db, args),
    status: (client, db) => cmdStatus(client, db, args),
    'read-state': (client) => cmdReadState(client, args),
    mark: (client) => cmdMark(client, args),
    user: (client, db) => cmdUser(client, db, args),
    resolve: (client, db) => cmdResolve(client, db, args),
    channels: (client, db) => cmdChannels(client, db, args),
  };
  if (!Object.hasOwn(commands, cmd)) fail(`unknown command "${cmd}" (see: node slack.js help)`);

  loadEnv();
  const file = resolveDbPath(loadConfig());
  // The CLI never creates the inbox. Commands that only talk to the API use it as a name cache if it exists.
  const db = fs.existsSync(file) ? store.openDb(file) : null;
  if (!db && STORE_COMMANDS.has(cmd) && !(cmd === 'history' && argv.includes('--live'))) {
    fail(`there is no inbox yet (${file}). Start the daemon with "node daemon.js", or read without it: history <target> --live`);
  }
  const client = new WebClient(process.env.SLACK_USER_TOKEN, {
    ...clientOptions(), ...(SINGLE_SHOT_COMMANDS.has(cmd) ? singleShotOptions() : { logLevel: 'error' }),
  });
  // The SDK waits silently when Slack limits the calls. For somebody at a terminal that looks like a hang.
  if (!SINGLE_SHOT_COMMANDS.has(cmd)) {
    client.on('rate_limited', (seconds) => {
      process.stderr.write(`Slack limits these calls. Trying again in ${seconds} s (Ctrl+C to stop).\n`);
    });
  }
  return commands[cmd](client, db);
}

if (require.main === module) main().catch((err) => fail(err.message));

module.exports = { cmdSend, cmdReadState, cmdMark, cmdStatus, cmdInbox, cmdHistory };
