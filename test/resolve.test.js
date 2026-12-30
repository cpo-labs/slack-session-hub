const { test } = require('node:test');
const assert = require('node:assert');
const { matchChannels } = require('../lib/resolve');

const CH = [
  { id: 'C1', name: 'club-friends-of-the-lab', purpose: { value: 'News and announcements' } },
  { id: 'C2', name: 'inbox', purpose: { value: 'Quick capture for the board' } },
  { id: 'C3', name: 'feed', purpose: { value: 'Notifications from GitHub' } },
  { id: 'C4', name: 'lab3', topic: { value: '' } },
];

test('a spoken name with spaces finds the hyphenated channel', () => {
  assert.deepEqual(matchChannels(CH, 'friends of the lab').map((c) => c.id), ['C1']);
});

test('exact name before partial match', () => {
  assert.deepEqual(matchChannels(CH, 'lab3').map((c) => c.id), ['C4']);
  assert.deepEqual(matchChannels(CH, 'Lab').map((c) => c.id), ['C1', 'C4']);
});

test('a match in the purpose comes after name matches', () => {
  assert.deepEqual(matchChannels(CH, 'github').map((c) => c.id), ['C3']);
});

test('a leading # is ignored, an empty search returns everything alphabetically', () => {
  assert.deepEqual(matchChannels(CH, '#inbox').map((c) => c.id), ['C2']);
  assert.deepEqual(matchChannels(CH, '').map((c) => c.name), ['club-friends-of-the-lab', 'feed', 'inbox', 'lab3']);
});

test('no match returns an empty list', () => {
  assert.deepEqual(matchChannels(CH, 'sales'), []);
});
