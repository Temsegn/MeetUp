import { test } from 'node:test';
import assert from 'node:assert/strict';
import { computeStorageWarning, shouldKeepWebm } from '../services/recordings.service';

const GB = 1024 ** 3;
const free = { recordingStorageBytes: 2 * GB, effectivePlanKey: 'free' };

test('storage: within the plan → no warning (recording is saved)', () => {
  assert.equal(computeStorageWarning(1 * GB, 0.5 * GB, free), null);
  assert.equal(computeStorageWarning(1.5 * GB, 0.5 * GB, free), null, 'exactly at the limit is fine');
});

test('storage: over the plan → warning with the numbers, never a refusal', () => {
  const w = computeStorageWarning(2 * GB, 300, free);
  assert.ok(w);
  assert.equal(w.limitBytes, 2 * GB);
  assert.equal(w.usedBytes, 2 * GB + 300);
  assert.equal(w.planKey, 'free');
});

test('storage: negative inputs are treated as zero', () => {
  assert.equal(computeStorageWarning(-5, -5, free), null);
});

test('size: MP4 replaces the WebM unless it is more than 25% bigger', () => {
  assert.equal(shouldKeepWebm(10_000_000, 6_000_000), false, 'smaller MP4 → use MP4');
  assert.equal(shouldKeepWebm(10_000_000, 12_000_000), false, '+20% → still MP4 (plays everywhere)');
  assert.equal(shouldKeepWebm(10_000_000, 12_600_000), true, '+26% → keep WebM');
  assert.equal(shouldKeepWebm(0, 5_000_000), false, 'unknown WebM size → MP4');
});
