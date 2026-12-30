#!/usr/bin/env node
/**
 * backfill.js - load older messages by hand. After an outage this is not needed: the daemon catches up by itself at
 * startup, after every reconnect and hourly (lib/catchup.js).
 *
 * Never writes directly: every message goes through handleMessage (daemon.js), your own included. All calls keep the rate
 * limit (lib/throttle.js): one history call per minute, so long periods take a while.
 *
 *   node backfill.js                            # from the watermark, all conversations with messages
 *   node backfill.js --since 7d                 # the last 7 days, all conversations with messages
 *   node backfill.js --channel C123 --since 7d  # exactly this conversation, without a search and without thread replies
 *
 * Do not run it without --channel while the daemon is running: both write the backlog of a conversation.
 */

const { WebClient } = require('@slack/web-api');
const { loadEnv, loadConfig, resolveDbPath, clientOptions } = require('./lib/env');
const { sinceToTs, typeOf } = require('./lib/classify');
const { createThrottle } = require('./lib/throttle');
const { catchUp, fetchHistory } = require('./lib/catchup');
const { smallSince } = require('./lib/small-channels');
const { handleMessage } = require('./daemon');
const enrich = require('./lib/enrich');
const { parseArgs } = require('./lib/args');
const { oneLine, print } = require('./lib/format');
const store = require('./lib/db');

function log(msg) {
  print(`[backfill] ${oneLine(msg)}\n`);
}

/** Load a single conversation from `since` on (no search), every message through handleMessage. */
async function reloadConversation(deps, ctx, channel, since) {
  const info = await deps.throttle.schedule('others', () => deps.client.conversations.info({ channel }));
  const type = typeOf(info.channel);
  store.upsertChannel(deps.db, { id: channel, name: info.channel.name || null, type });
  await enrich.resolveOneOnOne(deps, channel, type);
  // History window by window (newest first) until everything from `since` on has been read.
  const messages = [];
  let windows = [{ t: 'v', from: since, until: null }];
  while (windows.length) {
    const next = [];
    for (const w of windows) {
      const r = await fetchHistory(deps, channel, w, 1000);
      messages.push(...r.list);
      next.push(...r.rest);
    }
    windows = next;
  }
  messages.sort((a, b) => Number(a.ts) - Number(b.ts));
  for (const m of messages) {
    handleMessage(deps.db, { ...ctx, caughtUp: true }, { type: 'message', ...m, channel, channel_type: type });
  }
  await enrich.enrichChannel(deps, channel, { type });
  log(`${channel}: ${messages.length} messages checked (${JSON.stringify(deps.throttle.counter)})`);
}

async function main() {
  const o = parseArgs('backfill', process.argv.slice(2), { options: ['--channel', '--since'] });
  if (o.rest.length) throw new Error(`unknown argument "${o.rest[0]}"`);
  const channel = o['--channel'];
  const since = o['--since'];
  const sinceSec = since ? Number(sinceToTs(since, Date.now()) || NaN) : undefined;
  if (since && !Number.isFinite(sinceSec)) throw new Error(`cannot read --since "${since}" (for example 24h, 7d)`);

  const env = loadEnv();
  const config = loadConfig();
  const db = store.openDb(resolveDbPath(config));
  const client = new WebClient(env.SLACK_USER_TOKEN, clientOptions());
  const auth = await client.auth.test();
  const ctx = {
    me: auth.user_id,
    capture: config.capture,
    isOwnThread: (c, threadTs) => store.isOwnThread(db, c, threadTs),
    smallSince: smallSince(db) || 0, // nothing counts as small before the activation
  };

  if (channel) {
    const deps = { client, db, throttle: createThrottle({ log }), config, me: ctx.me, now: Date.now, log };
    await reloadConversation(deps, ctx, channel, sinceSec || 0);
  } else {
    const res = await catchUp({ client, db, handle: handleMessage, ctx, config, sinceSec, log });
    log(`${res.added} added, ${res.changed} changed, watermark ${res.watermark}`);
  }
  log('finished');
}

main().catch((err) => {
  log(`ERROR: ${err.message}`);
  process.exit(1);
});
