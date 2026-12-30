# Contributing

Issues and pull requests are welcome. For larger changes, please open an issue first.

1. `npm ci`, then `npm run check` and `npm test`. Both have to pass. The tests need no Slack account and no network.
2. A change in behavior needs a test that fails without it. Use the fake Slack in `test/helpers/` and its simulated clock
   instead of real waiting times.
3. Every message enters the store through `handleMessage` in `daemon.js`, live or caught up. Please keep it that way.
4. Nothing may be sent, marked, archived or created in Slack without a confirmation, and nothing is sent with a retry.
5. No real data: made-up names and IDs only (`Ada`, `Example GmbH`, `T0EXAMPLE`). Never paste tokens or messages from a real
   workspace into code, tests or issues.

New dependencies need a good reason. If the output of the demo changes, run `node demo/render-svg.js` to update the picture.
