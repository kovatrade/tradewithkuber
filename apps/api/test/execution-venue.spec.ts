import 'reflect-metadata';
import { SimulatedVenue } from '../src/trading/execution-venue';
import type { Quote } from '../src/market/market-data.service';
import { triggerHit } from '../src/trading/orders.service';

const venue = new SimulatedVenue();
const quote = (bid: bigint, ask: bigint, ltp = 10000n) => ({ bidMinor: bid, askMinor: ask, ltpMinor: ltp } as Quote);

describe('limit execution and stop directions', () => {
  it('buys at ask at or below the limit, without using LTP as the execution condition', () => {
    expect(venue.limitFillPrice('BUY', 10000n, quote(9980n, 9990n, 10100n))).toBe(9990n);
    expect(venue.limitFillPrice('BUY', 10000n, quote(9990n, 10000n))).toBe(10000n);
    expect(venue.limitFillPrice('BUY', 10000n, quote(9990n, 10010n, 9900n))).toBeNull();
  });
  it('sells at bid at or above the limit, including a better price after a gap', () => {
    expect(venue.limitFillPrice('SELL', 10000n, quote(11000n, 11010n))).toBe(11000n);
    expect(venue.limitFillPrice('SELL', 10000n, quote(10000n, 10010n))).toBe(10000n);
    expect(venue.limitFillPrice('SELL', 10000n, quote(9990n, 10010n, 10100n))).toBeNull();
  });
  it('never executes at a missing, zero or negative touch', () => {
    expect(venue.limitFillPrice('BUY', 10000n, quote(9900n, 0n))).toBeNull();
    expect(venue.limitFillPrice('SELL', 10000n, quote(0n, 10100n))).toBeNull();
    expect(() => venue.marketFillPrice('BUY', quote(9900n, 0n))).toThrow(/executable ask/);
    expect(() => venue.marketFillPrice('SELL', quote(-1n, 10100n))).toThrow(/executable bid/);
  });
  it('triggers a sell SL at/below its trigger and a buy SL at/above it', () => {
    expect(triggerHit('STOP_LOSS', 'SELL', 10000n, 0n)).toBe(false);
    expect(triggerHit('STOP_LOSS', 'SELL', 10000n, 9990n)).toBe(true);
    expect(triggerHit('STOP_LOSS', 'SELL', 10000n, 10000n)).toBe(true);
    expect(triggerHit('STOP_LOSS', 'SELL', 10000n, 10010n)).toBe(false);
    expect(triggerHit('STOP_LOSS', 'BUY', 10000n, 10010n)).toBe(true);
    expect(triggerHit('STOP_LOSS', 'BUY', 10000n, 10000n)).toBe(true);
    expect(triggerHit('STOP_LOSS', 'BUY', 10000n, 9990n)).toBe(false);
  });
});
