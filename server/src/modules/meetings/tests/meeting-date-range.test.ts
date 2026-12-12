import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveListDateRange } from '../services/meetings-workspace.service';

test('exact timestamps from the browser are used as-is (viewer time zone)', () => {
  // "Today" for a GMT+3 viewer on 12 Dec: local midnight → 23:59:59.999.
  const r = resolveListDateRange({
    from: '2026-12-11T21:00:00.000Z',
    to: '2026-12-12T20:59:59.999Z',
  });
  assert.equal(r.from?.toISOString(), '2026-12-11T21:00:00.000Z');
  assert.equal(r.to?.toISOString(), '2026-12-12T20:59:59.999Z');
  // A meeting at 00:30 local (21:30Z the day before) is inside "Today".
  const meeting = new Date('2026-12-11T21:30:00.000Z');
  assert.ok(meeting >= r.from! && meeting <= r.to!);
});

test('bare YYYY-MM-DD still covers the whole day', () => {
  const r = resolveListDateRange({ from: '2026-12-12', to: '2026-12-12' });
  assert.ok(r.from && r.to);
  assert.equal(r.to.getTime() - r.from.getTime(), 24 * 60 * 60 * 1000 - 1);
});

test('missing or invalid input gives no bounds', () => {
  assert.deepEqual(resolveListDateRange({}), { from: undefined, to: undefined });
  assert.deepEqual(resolveListDateRange({ from: 'nope' }), { from: undefined, to: undefined });
});
