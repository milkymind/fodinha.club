import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  registerPresence,
  unregisterPresence,
  onlinePlayerIds,
} from './presence.ts';

test('seat comes online on first socket, offline on last', () => {
  const g = 'TEST1';
  assert.equal(registerPresence(g, 1, 's1'), true);
  assert.deepEqual(onlinePlayerIds(g), [1]);
  // second tab: already online
  assert.equal(registerPresence(g, 1, 's2'), false);
  assert.equal(registerPresence(g, 2, 's3'), true);
  assert.deepEqual(onlinePlayerIds(g), [1, 2]);
  // one tab closes: still online
  assert.equal(unregisterPresence(g, 1, 's1'), false);
  assert.deepEqual(onlinePlayerIds(g), [1, 2]);
  // last tab closes: offline
  assert.equal(unregisterPresence(g, 1, 's2'), true);
  assert.deepEqual(onlinePlayerIds(g), [2]);
  assert.equal(unregisterPresence(g, 2, 's3'), true);
  assert.deepEqual(onlinePlayerIds(g), []);
});

test('unknown game/seat unregister is a no-op; games are isolated', () => {
  assert.equal(unregisterPresence('NOPE', 1, 's1'), false);
  registerPresence('TEST2', 3, 's9');
  assert.deepEqual(onlinePlayerIds('TEST3'), []);
  assert.deepEqual(onlinePlayerIds('TEST2'), [3]);
  unregisterPresence('TEST2', 3, 's9');
});
