import { tradingWeekStart } from '../src/common/trading-week';

describe('Booked display week (IST)', () => {
  it.each([
    ['2026-11-27T18:29:59.999Z', '2026-11-20T18:30:00.000Z'], // Friday 23:59:59.999 IST
    ['2026-11-27T18:30:00.000Z', '2026-11-27T18:30:00.000Z'], // Saturday 00:00 IST
    ['2026-11-29T18:30:00.000Z', '2026-11-27T18:30:00.000Z'], // Monday does not reset again
    ['2026-12-31T18:30:00.000Z', '2026-12-25T18:30:00.000Z'], // Year boundary, Friday IST
    ['2027-01-01T18:30:00.000Z', '2027-01-01T18:30:00.000Z'], // First Saturday of the new year
  ])('maps %s to the correct Saturday boundary', (now, expected) => {
    expect(tradingWeekStart(new Date(now)).toISOString()).toBe(expected);
  });
});
