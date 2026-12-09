import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  setBrowserRecording,
  getActiveBrowserRecording,
  clearBrowserRecordingForSocket,
} from '../browser-recording';

const state = { startedBy: 'u1', startedByName: 'Host', startedAt: new Date().toISOString() };

test('start is announced once; another tab cannot stop it', () => {
  assert.equal(setBrowserRecording('r1', 'sockA', state), true);
  assert.equal(setBrowserRecording('r1', 'sockA', state), false);
  // Second tab of the same host joins and reports "not recording".
  assert.equal(setBrowserRecording('r1', 'sockB', null), false);
  assert.ok(getActiveBrowserRecording('r1'));
  assert.equal(setBrowserRecording('r1', 'sockA', null), true);
  assert.equal(getActiveBrowserRecording('r1'), undefined);
});

test('recording tab leaving tells the room it stopped', () => {
  const sent: Array<[string, unknown]> = [];
  const io = { to: () => ({ emit: (ev: string, p: unknown) => sent.push([ev, p]) }) };
  setBrowserRecording('r2', 'sockA', state);
  clearBrowserRecordingForSocket(io as never, 'r2', 'sockB');
  assert.equal(sent.length, 0);
  clearBrowserRecordingForSocket(io as never, 'r2', 'sockA');
  assert.deepEqual(sent, [['recording-stopped', { roomId: 'r2' }]]);
  assert.equal(getActiveBrowserRecording('r2'), undefined);
});
