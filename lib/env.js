/**
 * env.js - loads credentials (.env, without a dotenv dependency) and config.json.
 *
 * Credentials come from environment variables; a .env file only fills in what is not set. config.json holds rules, never
 * secrets; without one, config.example.json applies.
 *
 * Profiles: SLACK_HUB_HOME points to a folder with its own config.json, .env and audit/. A second workspace runs with the
 * same code but its own token, watchlist and database. config.envFile (relative to the profile folder) can point to a
 * .env elsewhere. Without SLACK_HUB_HOME the profile is the repository folder.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.resolve(__dirname, '..');
const HOME = process.env.SLACK_HUB_HOME ? path.resolve(process.env.SLACK_HUB_HOME) : ROOT;

/** Fill process.env from the .env file and make sure the `required` keys are there. */
function loadEnv(required = ['SLACK_USER_TOKEN']) {
  const envFile = loadConfig().envFile;
  const envPath = envFile ? path.resolve(HOME, envFile) : path.join(HOME, '.env');
  if (fs.existsSync(envPath)) adopt(fs.readFileSync(envPath, 'utf-8'), process.env);
  for (const key of required) {
    if (!process.env[key]) {
      throw new Error(`${key} is not set. Put it into ${envPath} (template: .env.example) or export it.`);
    }
  }
  return process.env;
}

/**
 * Keys that count only from the real process environment, never from a .env file: they switch the profile and the address
 * of the Slack client (test seam). A file must not be able to redirect the token.
 */
const PROCESS_ENV_ONLY = new Set(['SLACK_HUB_HOME', 'SLACK_HUB_API_URL']);

/** Copy the lines of a .env file into `env`; existing values and process-only keys stay untouched. */
function adopt(text, env) {
  for (const line of text.split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && m[2] !== '' && !PROCESS_ENV_ONLY.has(m[1]) && !(m[1] in env)) env[m[1]] = m[2];
  }
}

function loadConfig() {
  const own = path.join(HOME, 'config.json');
  const file = fs.existsSync(own) ? own : path.join(ROOT, 'config.example.json');
  return JSON.parse(fs.readFileSync(file, 'utf-8'));
}

/** Does `send` post as the bot? Only with config.sendAs "bot" and without --as-user. */
function sendsAsBot(config, asUser) {
  return Boolean(config && config.sendAs === 'bot' && !asUser);
}

/** dbPath from config.json, with ~ resolved to the home folder. */
function resolveDbPath(config) {
  const raw = (config && config.dbPath) || '~/.slack-hub/inbox.db';
  return raw.startsWith('~') ? path.join(os.homedir(), raw.slice(1)) : raw;
}

/** This machine only: the token never goes to another address (host name from the parsed URL, not from the text). */
function isLoopback(address) {
  let host = '';
  try {
    host = new URL(address).hostname;
  } catch { /* not an address: stays empty and does not count */ }
  return host === '127.0.0.1' || host === 'localhost';
}

/**
 * Options for the Slack client. SLACK_HUB_API_URL (test seam: a local Slack stand-in) applies only together with
 * SLACK_HUB_HOME, both only from the process environment, and only with a loopback address; anything else is an error.
 * Without a profile the client always talks to the real Slack, so a stray variable redirects nothing.
 */
function clientOptions(env = process.env) {
  if (!env.SLACK_HUB_HOME || !env.SLACK_HUB_API_URL) return {};
  if (!isLoopback(env.SLACK_HUB_API_URL)) {
    throw new Error('SLACK_HUB_API_URL: only a loopback address (127.0.0.1 or localhost) is allowed; nothing was called');
  }
  return { slackApiUrl: env.SLACK_HUB_API_URL };
}

const REQUEST_TIMEOUT_MS = 8000;

/**
 * Options for commands that ask Slack exactly once (send, channel, read-state, mark, status): no retry on 429, 5xx or a
 * dropped connection. Retrying `send` after Slack accepted the message would send it twice. A rate-limited call is
 * rejected instead of waiting, a time limit prevents hanging, and only errors are logged (stderr, never stdout).
 * SLACK_HUB_TIMEOUT_MS changes the time limit.
 */
function singleShotOptions(env = process.env) {
  const timeout = Number(env.SLACK_HUB_TIMEOUT_MS) > 0 ? Number(env.SLACK_HUB_TIMEOUT_MS) : REQUEST_TIMEOUT_MS;
  return { retryConfig: { retries: 0 }, rejectRateLimitedCalls: true, timeout, logLevel: 'error' };
}

module.exports = {
  ROOT, HOME, REQUEST_TIMEOUT_MS, loadEnv, adopt, loadConfig, sendsAsBot, resolveDbPath, clientOptions, singleShotOptions,
};
