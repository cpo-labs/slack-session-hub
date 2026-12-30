#!/usr/bin/env node
/**
 * daemon.js - the collector (Socket Mode, user token).
 *
 * Slack pushes every message you can see as a user event over the Socket Mode websocket. Receiving is not rate limited;
 * the limit of one request per minute only applies to conversations.history. classify() decides what goes into the
 * SQLite inbox:
 *   - DMs and group DMs only if capture.im / capture.mpim are on
 *   - @mentions, replies in your own threads, watchlist channels
 *
 * handleMessage is the only way into the store: for new messages, edits, deletions, files, thread copies, and for
 * everything lib/catchup.js loads after an outage (from the watermark at startup, after every reconnect, hourly).
 *
 * The heartbeat in meta lets the CLI notice when the daemon has gone silent.
 */

const { loadEnv, loadConfig, resolveDbPath, clientOptions } = require('./lib/env');
const { classify } = require('./lib/classify');
const { checkLimit, noteEnabled, isSmall } = require('./lib/small-channels');
const { normalize } = require('./lib/event');
const { userName } = require('./lib/resolve');
const { createThrottle } = require('./lib/throttle');
const { catchUp, startCatchUp, initialWatermark } = require('./lib/catchup');
const { createLive } = require('./lib/live');
const { oneLine, print } = require('./lib/format');
const store = require('./lib/db');

const HEARTBEAT_MS = 60_000;

function log(level, msg) {
  print(`[slack-hub] ${level} ${oneLine(msg)}\n`);
}

/** Bolt logs through this, so that its messages are cleaned like all others. Only warnings and errors are of interest. */
const boltLogger = {
  debug() {}, info() {}, setLevel() {}, setName() {},
  getLevel: () => 'warn',
  warn: (...parts) => log('WARN', `bolt: ${parts.map(String).join(' ')}`),
  error: (...parts) => log('ERROR', `bolt: ${parts.map(String).join(' ')}`),
};

async function main() {
  checkLimit(loadConfig()); // before anything else: a wrong value stops the start
  const env = loadEnv(['SLACK_USER_TOKEN', 'SLACK_APP_TOKEN']);
  const { App } = require('@slack/bolt'); // only here: handleMessage does not need Bolt
  const config = loadConfig();
  const db = store.openDb(resolveDbPath(config));
  const smallSince = noteEnabled(db, config.capture, Date.now() / 1000);

  const app = new App({
    token: env.SLACK_USER_TOKEN,
    appToken: env.SLACK_APP_TOKEN,
    socketMode: true,
    logger: boltLogger,
    // Empty unless the tests point the daemon to a local Slack stand-in (lib/env.js).
    clientOptions: clientOptions(),
    // With a user token, Bolt takes you for the bot and would drop all of your own messages. They are
    // needed for thread tracking, for marking questions as answered, and for the watchlist.
    ignoreSelf: false,
  });

  const auth = await app.client.auth.test();
  const me = auth.user_id;
  store.setMeta(db, 'me', me);
  store.setMeta(db, 'team_id', auth.team_id);

  const ctx = {
    me,
    capture: config.capture,
    isOwnThread: (channel, threadTs) => store.isOwnThread(db, channel, threadTs),
    smallSince: smallSince || 0, // live, too: nothing counts as small before the activation
  };

  const throttle = createThrottle({ log: (m) => log('INFO', m) });
  const deps = {
    client: app.client, db, throttle, me, now: Date.now, config, log: (m) => log('INFO', m),
  };
  const live = createLive({ db, ctx, deps, handle: handleMessage, log });

  app.event('message', async ({ event }) => {
    live.onMessage(event);
    // Resolve sender names right away, so readers of the users table never see raw IDs. userName() asks its
    // cache first (one API call per unknown user) and runs in the background: an API error must not affect
    // the collector.
    if (event && event.user) {
      userName(app.client, db, event.user).catch(() => {});
    }
  });

  // Joins and leaves can turn a one-on-one channel into one with guests, and back.
  for (const name of ['member_joined_channel', 'member_left_channel']) {
    app.event(name, async ({ event }) => {
      live.onMember(event);
    });
  }

  app.error(async (err) => { log('ERROR', `bolt: ${err.message}`); });

  setInterval(() => store.setMeta(db, 'heartbeat_at', new Date().toISOString()), HEARTBEAT_MS);

  process.on('SIGINT', () => { log('INFO', 'SIGINT - shutdown'); process.exit(0); });
  process.on('SIGTERM', () => { log('INFO', 'SIGTERM - shutdown'); process.exit(0); });

  initialWatermark(db, Date.now()); // before the first heartbeat: the old one shows when the daemon was last alive
  await app.start();
  store.setMeta(db, 'connected_at', new Date().toISOString());
  store.setMeta(db, 'heartbeat_at', new Date().toISOString());
  startCatchUp({
    run: () => catchUp({ client: app.client, db, handle: handleMessage, ctx, config, throttle, log: (m) => log('INFO', m), logWarn: (m) => log('WARN', m), logError: (m) => log('ERROR', m) }),
    events: app.receiver && app.receiver.client,
    log: (m) => log('ERROR', m),
  });
  log('INFO', `connected as ${me} (capture: im=${config.capture.im} mpim=${config.capture.mpim} `
    + `mentions=${config.capture.mentions} small=${config.capture.small || 0} watchlist=[${config.capture.watchlist.join(',')}])`);
}

/**
 * The only way into the store (live and caught up). Returns
 * { stored, kind, channel, channelType, user, action } with action 'added' | 'changed' | 'same' | 'deleted'.
 * ctx = { me, capture, isOwnThread }; ctx.caughtUp suppresses the signs of life (catching up must not make a dead
 * daemon look alive).
 */
function handleMessage(db, ctx, event) {
  const n = normalize(event);
  if (!n) return { stored: false };

  if (!ctx.caughtUp) {
    store.setMeta(db, 'heartbeat_at', new Date().toISOString());
    store.setMeta(db, 'last_event_at', new Date().toISOString());
  }

  if (n.form === 'deleted') {
    const action = store.markDeleted(db, n.channel, n.ts);
    return { stored: false, channel: n.channel, action };
  }

  const ev = {
    channel: n.channel,
    channelType: n.channelType,
    user: n.user,
    text: n.text,
    ts: n.ts,
    threadTs: n.threadTs,
  };
  const isSelf = ev.user === ctx.me;

  // Always track threads (metadata only): your own posts mark the thread, so later replies are
  // recognized as kind=thread.
  if (isSelf && (ev.channelType === 'channel' || ev.channelType === 'group')) {
    store.touchThread(db, ev.channel, ev.threadTs || ev.ts, ev.ts);
  }

  const context = {
    ...ctx,
    stored: (c) => store.hasMessages(db, c),
    oneOnOne: (c) => {
      const ch = store.getChannel(db, c);
      return Boolean(ch && ch.one_on_one === 1);
    },
    smallChannel: (c) => store.getChannel(db, c),
  };
  // A message that is already stored stays what it is: edits apply even if today's rules would
  // decide differently.
  const existing = store.getMessage(db, ev.channel, ev.ts);
  const kind = existing ? existing.kind : classify(ev, context);
  if (!kind) {
    if ((ev.channelType === 'im' || ev.channelType === 'mpim') && !ctx.capture[ev.channelType]) {
      store.bumpMeta(db, `skipped_${ev.channelType}`); // DM capture is off: count, do not store
    } else if (!ctx.caughtUp) {
      // Log dropped channel events briefly (no content), so mistakes in the watchlist or the rules
      // do not stay invisible.
      log('DEBUG', `drop channel=${ev.channel} type=${ev.channelType} self=${ev.user === ctx.me}`);
    }
    return { stored: false, channel: ev.channel, channelType: ev.channelType, user: ev.user };
  }

  const action = store.inTx(db, () => {
    store.upsertChannel(db, { id: ev.channel, type: ev.channelType });
    const a = store.upsertMessage(db, {
      ...ev, kind, raw: JSON.stringify(n.message), before: n.before,
    });
    store.setCursor(db, ev.channel, ev.ts);
    // If it was deleted before a catch-up fetch delivered it, it counts as deleted.
    if (a === 'added' && store.getMeta(db, `deleted_live:${ev.channel}|${ev.ts}`)) store.markDeleted(db, ev.channel, ev.ts);
    // Your own reply settles everything older in the conversation or thread. In a normal channel only a reply in the
    // thread counts; in a DM, group DM, watchlist channel or small channel a message without a thread is enough.
    const plainReplyCounts = ev.channelType === 'im' || ev.channelType === 'mpim'
      || ctx.capture.watchlist.includes(ev.channel) || isSmall(ctx.capture, context.smallChannel(ev.channel));
    if (kind === 'self') {
      if (ev.threadTs || plainReplyCounts) {
        store.markAnswered(db, ev.channel, ev.threadTs, ev.ts);
      }
      if (ev.threadTs) store.touchThread(db, ev.channel, ev.threadTs, ev.ts);
    } else if (a === 'added') {
      // Caught up after you already answered: done right away, as if it had been stored before your reply.
      store.markAnsweredLater(db, ev, plainReplyCounts);
    }
    return a;
  });
  return {
    stored: true, kind, action, channel: ev.channel, channelType: ev.channelType, user: ev.user,
  };
}

if (require.main === module) {
  const fatal = (err) => {
    log('ERROR', `fatal: ${(err && err.message) || err}`);
    process.exit(1);
  };
  // Bolt checks the token on its own; without this, Node would print that error raw.
  process.on('unhandledRejection', fatal);
  process.on('uncaughtException', fatal);
  main().catch(fatal);
}

module.exports = { handleMessage };
