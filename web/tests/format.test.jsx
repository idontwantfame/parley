import { beforeEach, describe, expect, test, vi } from 'vitest';
import { bucketOf, fmtRelative } from '../src/lib/format.js';

// In New York the clocks go forward on 8 March 2026 (a day of 23 hours) and
// back on 1 November 2026 (25 hours).
beforeEach(() => { vi.stubEnv('TZ', 'America/New_York'); });
const at = (now) => { vi.useFakeTimers(); vi.setSystemTime(new Date(now)); };

describe.each([
  ['forward', '2026-03-09T09:00:00-04:00', '2026-03-08T20:00:00-04:00', '2026-03-07T12:00:00-05:00', '2026-03-02T12:00:00-05:00', 'Saturday'],
  ['back', '2026-11-02T09:00:00-05:00', '2026-11-01T20:00:00-05:00', '2026-10-31T12:00:00-04:00', '2026-10-26T12:00:00-04:00', 'Saturday'],
])('after the clocks went %s', (_name, now, yesterday, twoDaysAgo, weekAgo, weekday) => {
  test('days are counted by the calendar', () => {
    at(now);
    expect([fmtRelative(now), bucketOf(now)]).toEqual(['9:00 AM', 'Today']);
    expect([fmtRelative(yesterday), bucketOf(yesterday)]).toEqual(['Yesterday', 'Yesterday']);
    expect([fmtRelative(twoDaysAgo), bucketOf(twoDaysAgo)]).toEqual([weekday, 'This week']);
    expect(bucketOf(weekAgo)).toBe('This month');
  });
});
