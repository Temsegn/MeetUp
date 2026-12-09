import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { remuxArgs, remuxWebm, probeDurationSeconds } from '../transcode';

test('remux copies streams into a fresh WebM without re-encoding', () => {
  const args = remuxArgs('/in.webm', '/out.webm');
  assert.deepEqual(args.slice(args.indexOf('-i'), args.indexOf('-i') + 2), ['-i', '/in.webm']);
  assert.ok(args.includes('copy'), 'streams are copied');
  assert.ok(!args.includes('libx264'), 'no video re-encode');
  assert.equal(args[args.length - 1], '/out.webm');
  assert.equal(args[args.indexOf('-f') + 1], 'webm');
});

const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

test('remuxed file is playable and has a duration', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'remux-test-'));
  try {
    const input = path.join(dir, 'in.webm');
    const output = path.join(dir, 'out.webm');
    execFileSync('ffmpeg', [
      '-hide_banner', '-loglevel', 'error', '-y',
      '-f', 'lavfi', '-i', 'testsrc=size=160x120:rate=15',
      '-t', '2', '-c:v', 'libvpx', '-b:v', '100k', input,
    ]);
    await remuxWebm(input, output);
    assert.ok(statSync(output).size > 0);
    const seconds = await probeDurationSeconds(output);
    assert.ok(seconds > 1 && seconds < 3, `duration ${seconds}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
