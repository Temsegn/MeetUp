import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_MEETING_FILTERS, meetingRangeQuery } from './meetings.data';

// Run under any TZ (e.g. TZ=Africa/Addis_Ababa); checks are relative to local time.
const at = (y: number, m: number, d: number, h = 0, min = 0, s = 0, ms = 0) =>
  new Date(y, m - 1, d, h, min, s, ms).toISOString();

test('Today = the viewer’s own local midnight to 23:59:59.999', () => {
  const now = new Date();
  const r = meetingRangeQuery({ ...DEFAULT_MEETING_FILTERS, dateRange: 'today' });
  const y = now.getFullYear(), m = now.getMonth() + 1, d = now.getDate();
  assert.equal(r.from, at(y, m, d));
  assert.equal(r.to, at(y, m, d, 23, 59, 59, 999));
  assert.equal(r.days, 1);
});

test('Custom range dates are local days, not UTC days', () => {
  const r = meetingRangeQuery({
    ...DEFAULT_MEETING_FILTERS,
    dateRange: 'custom',
    dateFrom: '2026-12-01',
    dateTo: '2026-12-12',
  });
  assert.equal(r.from, at(2026, 12, 1));
  assert.equal(r.to, at(2026, 12, 12, 23, 59, 59, 999));
});

test('Last 7 days includes today and the 6 days before', () => {
  const now = new Date();
  const start = new Date(now);
  start.setDate(start.getDate() - 6);
  const r = meetingRangeQuery({ ...DEFAULT_MEETING_FILTERS, dateRange: '7d' });
  assert.equal(r.from, at(start.getFullYear(), start.getMonth() + 1, start.getDate()));
  assert.equal(r.days, 7);
});

test('All sends no dates', () => {
  const r = meetingRangeQuery({ ...DEFAULT_MEETING_FILTERS, dateRange: 'all' });
  assert.equal(r.from, undefined);
  assert.equal(r.to, undefined);
});
