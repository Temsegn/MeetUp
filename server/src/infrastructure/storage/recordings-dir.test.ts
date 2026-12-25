import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'path';
import { recordingsDirOverride } from './local.storage';

test('production ignores a relative RECORDINGS_DIR (it would be wiped on redeploy)', () => {
  assert.equal(recordingsDirOverride('./recordings', 'production'), null);
  assert.equal(recordingsDirOverride('recordings', 'production'), null);
});

test('production keeps an absolute RECORDINGS_DIR', () => {
  assert.equal(recordingsDirOverride('/app/storage/recordings', 'production'), '/app/storage/recordings');
});

test('local development still allows a relative folder', () => {
  assert.equal(recordingsDirOverride('./recordings', 'development'), path.resolve('./recordings'));
});

test('unset or blank → default STORAGE_DIR/recordings', () => {
  assert.equal(recordingsDirOverride(undefined, 'production'), null);
  assert.equal(recordingsDirOverride('  ', 'production'), null);
});
