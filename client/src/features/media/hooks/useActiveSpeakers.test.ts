import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextSpeakingState } from './useActiveSpeakers';

test('silence stays silent', () => {
  assert.deepEqual(nextSpeakingState(false, 0.001, null, 0), { speaking: false, quietSinceMs: null });
});

test('a voice above the threshold turns the ring on', () => {
  assert.equal(nextSpeakingState(false, 0.08, null, 0).speaking, true);
});

test('a softer voice keeps an active speaker on (no flicker)', () => {
  assert.equal(nextSpeakingState(true, 0.025, null, 0).speaking, true);
  assert.equal(nextSpeakingState(false, 0.025, null, 0).speaking, false, 'too soft to start');
});

test('the ring turns off only after ~0.7s of quiet', () => {
  let s = nextSpeakingState(true, 0.001, null, 1000);
  assert.equal(s.speaking, true);
  s = nextSpeakingState(true, 0.001, s.quietSinceMs, 1500);
  assert.equal(s.speaking, true);
  s = nextSpeakingState(true, 0.001, s.quietSinceMs, 1750);
  assert.equal(s.speaking, false);
});
