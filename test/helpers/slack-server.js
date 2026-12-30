/**
 * slack-server.js - the fake Slack (fake-slack.js) as a local HTTP server, so that the real command line tools can talk to
 * it through SLACK_HUB_API_URL.
 *
 * Contract: serveSlack(world, { scopes, port, methods }) -> { url, sent, close }. Every method of the fake client is available as
 * /api/<method>. Added here: chat.postMessage (recorded in `sent`, the message then exists in the world),
 * conversations.open (existing DMs only), conversations.mark, and whatever `methods` brings. Listens on 127.0.0.1 only.
 */

const http = require('node:http');

async function serveSlack(world, { scopes = [], port = 0, methods = {} } = {}) {
  const sent = [];
  const { client } = world;
  const extra = {
    'chat.postMessage': (p) => {
      const ts = `${Math.floor(Date.now() / 1000)}.${String(sent.length + 1).padStart(6, '0')}`;
      const message = { channel: p.channel, ts, user: world.me, text: p.text, ...(p.thread_ts ? { thread_ts: p.thread_ts } : {}) };
      sent.push(message);
      world.messages.push(message);
      return { ok: true, channel: p.channel, ts };
    },
    'conversations.open': (p) => {
      const dm = [...world.conversations.values()].find((c) => c.type === 'im' && c.members.includes(p.users));
      return dm ? { ok: true, channel: { id: dm.id } } : { ok: false, error: 'user_not_found' };
    },
    'conversations.mark': () => ({ ok: true }),
    ...methods,
  };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', async () => {
      const method = req.url.replace(/^.*\//, '');
      const params = Object.fromEntries(new URLSearchParams(body));
      const [group, name] = method.split('.');
      const fn = extra[method] || (client[group] && client[group][name]);
      let answer;
      try {
        answer = fn ? await fn(params) : { ok: false, error: 'unknown_method' };
      } catch (err) {
        answer = { ok: false, error: (err.data && err.data.error) || 'internal_error' };
        if (answer.error === 'ratelimited') {
          res.statusCode = 429;
          res.setHeader('retry-after', String(err.retryAfter));
        }
      }
      res.setHeader('content-type', 'application/json');
      if (scopes.length) res.setHeader('x-oauth-scopes', scopes.join(','));
      res.end(JSON.stringify(answer));
    });
  });
  await new Promise((r) => server.listen(port, '127.0.0.1', r));
  return {
    sent,
    url: `http://127.0.0.1:${server.address().port}/api/`,
    close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }),
  };
}

module.exports = { serveSlack };
