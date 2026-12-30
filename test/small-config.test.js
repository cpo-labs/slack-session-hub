/**
 * `capture.small` is an integer from 0 to 20; a missing switch means off. Any other value makes the daemon stop at
 * startup with a message naming `capture.small`. The activation time (meta `small_since`) is noted when the switch is
 * turned on, stays while the daemon runs, and is cleared when it is turned off.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('./helpers/temp');
const store = require('../lib/db');
const small = require('../lib/small-channels');

const DAEMON = path.join(__dirname, '..', 'daemon.js');

function startDaemon(value) {
  const dir = tempDir('hub-test-');
  const capture = { im: true, mpim: true, mentions: true, ownThreads: true, watchlist: [] };
  if (value !== undefined) capture.small = value;
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ capture, triage: {}, dbPath: path.join(dir, 'inbox.db') }));
  const r = spawnSync(process.execPath, [DAEMON], {
    env: { PATH: process.env.PATH, HOME: dir, SLACK_HUB_HOME: dir }, encoding: 'utf8', timeout: 20_000,
  });
  return { status: r.status, signal: r.signal, output: `${r.stdout}${r.stderr}` };
}

test('capture.small "x", 21, -1, 2.5: the daemon refuses to start and names capture.small', () => {
  for (const value of ['x', 21, -1, 2.5, '6', null, true]) {
    const r = startDaemon(value);
    assert.equal(r.signal, null, `value ${JSON.stringify(value)} hangs`);
    assert.notEqual(r.status, 0, `value ${JSON.stringify(value)}`);
    assert.match(r.output, /capture\.small/, `value ${JSON.stringify(value)}: ${r.output}`);
  }
});

test('valid values and a missing switch are accepted', () => {
  for (const value of [undefined, 0, 6, 20]) {
    const r = startDaemon(value);
    assert.doesNotMatch(r.output, /capture\.small/, `value ${JSON.stringify(value)}: ${r.output}`);
  }
});

test('checkLimit and limit', () => {
  assert.equal(small.limit({ capture: {} }), 0);
  assert.equal(small.limit({ capture: { small: 6 } }), 6);
  assert.equal(small.limit(undefined), 0);
  assert.throws(() => small.checkLimit({ capture: { small: 'x' } }), /capture\.small/);
  assert.doesNotThrow(() => small.checkLimit({ capture: { small: 20 } }));
});

test('the activation time is noted when switched on, stays, and is cleared when switched off', () => {
  const db = store.openDb(path.join(tempDir('hub-test-'), 'inbox.db'));
  assert.equal(small.smallSince(db), null);
  small.noteEnabled(db, { small: 0 }, 1000);
  assert.equal(small.smallSince(db), null, 'off: nothing noted');
  small.noteEnabled(db, { small: 6 }, 2000);
  assert.equal(small.smallSince(db), 2000);
  small.noteEnabled(db, { small: 6 }, 3000);
  assert.equal(small.smallSince(db), 2000, 'while running: stays');
  small.noteEnabled(db, {}, 4000);
  assert.equal(small.smallSince(db), null, 'switched off: cleared');
  small.noteEnabled(db, { small: 6 }, 5000);
  assert.equal(small.smallSince(db), 5000, 'set again when switched on the next time');
});
