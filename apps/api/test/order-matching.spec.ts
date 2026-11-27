import 'reflect-metadata';
import { OrdersService } from '../src/trading/orders.service';
import { SimulatedVenue } from '../src/trading/execution-venue';
import { CONFIG_REGISTRY } from '../src/config-mgmt/registry';
import { orders, positions } from '../src/db/schema';

const settings = { MARKET_FEED: 'simulated', MARKET_HOURS: 'always_open' };
jest.mock('../src/config/env', () => ({ env: () => settings }));

describe('resting orders follow the configured market timing policy', () => {
  beforeEach(() => { jest.useFakeTimers().setSystemTime(new Date('2026-11-17T18:00:00+05:30')); });
  afterEach(() => jest.useRealTimers());

  function fixture(type: 'LIMIT' | 'STOP_LOSS', hours: string, enforce = true, time?: string) {
    settings.MARKET_HOURS = hours;
    if (time) jest.setSystemTime(new Date(time));
    const order = { id: 'order', userId: 'trader', instrumentId: 'instrument', status: 'OPEN', type,
      quantity: 1, reduceOnly: type === 'STOP_LOSS', side: type === 'LIMIT' ? 'BUY' : 'SELL', limitPriceMinor: 630000n, triggerPriceMinor: 245000n };
    const quote = { instrumentId: 'instrument', ltpMinor: type === 'LIMIT' ? 629000n : 244000n, askMinor: 629100n, bidMinor: 628900n };
    const tx = { update: () => ({ set: (values: object) => ({ where: () => ({ returning: async () => [Object.assign(order, values)] }) }) }), select: () => ({ from: (table: unknown) => ({ where: () => {
      const rows = table === orders ? [order] : table === positions ? [{ netQty: type === 'STOP_LOSS' ? 1 : 0, avgPriceMinor: 250000n, cfDate: null }] : [{ riskState: 'OK' }];
      return Object.assign(Promise.resolve(rows), { for: async () => rows });
    } }) }) };
    const db = { select: () => ({ from: () => ({ where: () => ({ orderBy: async () => [order] }) }) }) };
    const config = { get: async (key: keyof typeof CONFIG_REGISTRY) => key === 'trading.enforceMarketHours' ? enforce : CONFIG_REGISTRY[key].default };
    const audit = { record: jest.fn() };
    const lock = jest.fn(async () => {});
    const service = new OrdersService({ db, serializable: (fn: any) => fn(tx) } as any,
      { cashAccount: async () => 'cash', lock, balance: async () => 100000000n } as any, config as any,
      { quote: () => quote, instrument: () => ({ exchange: 'NSE', active: true, lotClass: 'MINI' }) } as any,
      new SimulatedVenue(), audit as any, {} as any, {} as any, {} as any);
    const fill = jest.spyOn(service as any, 'fill').mockResolvedValue(null);
    jest.spyOn(service, 'marginUsed').mockResolvedValue(750000n);
    return { service, fill, quote, order, lock, db };
  }

  it.each(['LIMIT', 'STOP_LOSS'] as const)('fills %s after exchange hours when always-open mode is selected', async type => {
    const f = fixture(type, 'always_open');
    expect((await f.service.sessions()).list.find(s => s.exchange === 'NSE')?.isOpen).toBe(false);
    await (f.service as any).matchOpenLimits([f.quote]);
    expect(f.fill).toHaveBeenCalledTimes(1);
  });
  it.each(['LIMIT', 'STOP_LOSS'] as const)('fills %s after exchange hours when the administrator disables timing enforcement', async type => {
    const f = fixture(type, 'config', false);
    await (f.service as any).matchOpenLimits([f.quote]);
    expect(f.fill).toHaveBeenCalledTimes(1);
  });
  it.each(['LIMIT', 'STOP_LOSS'] as const)('keeps %s open when exchange timing is enforced and the exchange is closed', async type => {
    const f = fixture(type, 'config');
    await (f.service as any).matchOpenLimits([f.quote]);
    expect(f.fill).not.toHaveBeenCalled();
  });
  it.each(['LIMIT', 'STOP_LOSS'] as const)('fills %s during an enforced exchange session', async type => {
    const f = fixture(type, 'config', true, '2026-11-17T12:00:00+05:30');
    await (f.service as any).matchOpenLimits([f.quote]);
    expect(f.fill).toHaveBeenCalledTimes(1);
  });

  it('rechecks a modified limit after acquiring the cash lock', async () => {
    const f = fixture('LIMIT', 'always_open');
    f.lock.mockImplementation(async () => { f.order.limitPriceMinor = 600000n; });
    await (f.service as any).matchOpenLimits([f.quote]);
    expect(f.fill).not.toHaveBeenCalled(); // ask 629100 is above the new 600000 limit
  });

  it('rechecks a modified stop trigger after acquiring the cash lock', async () => {
    const f = fixture('STOP_LOSS', 'always_open');
    f.lock.mockImplementation(async () => { f.order.triggerPriceMinor = 240000n; });
    await (f.service as any).matchOpenLimits([f.quote]);
    expect(f.fill).not.toHaveBeenCalled(); // LTP 244000 has not reached the new lower stop
  });

  it('uses the executable bid after an SL trigger, including a gap past the trigger', async () => {
    const f = fixture('STOP_LOSS', 'always_open');
    f.quote.bidMinor = 242000n;
    await (f.service as any).matchOpenLimits([f.quote]);
    expect(f.fill.mock.calls[0][2]).toBe(242000n); // LTP=244000, trigger=245000: neither is the fill
  });

  it('keeps a triggered stop activated when the bid is missing and prices later rebound', async () => {
    const f = fixture('STOP_LOSS', 'always_open');
    f.quote.bidMinor = 0n;
    await (f.service as any).matchOpenLimits([f.quote]);
    expect((f.order as any).triggeredAt).toBeInstanceOf(Date);
    expect(f.fill).not.toHaveBeenCalled();
    f.quote.ltpMinor = 250000n; f.quote.bidMinor = 249900n;
    await (f.service as any).matchOpenLimits([f.quote]);
    expect(f.fill).toHaveBeenCalledTimes(1);
    expect(f.fill.mock.calls[0][2]).toBe(249900n);
  });

  it('preserves a trigger crossing received while another matching pass is running', async () => {
    const f = fixture('STOP_LOSS', 'always_open');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    let queries = 0;
    f.db.select = () => ({ from: () => ({ where: () => ({ orderBy: async () => {
      if (++queries === 1) await gate;
      return [{ ...f.order }];
    } }) }) });
    f.quote.ltpMinor = 250000n; f.quote.bidMinor = 249900n;
    const matching = (f.service as any).matchOpenLimits([f.quote]);
    f.quote.ltpMinor = 244000n;
    await (f.service as any).matchOpenLimits([f.quote]);
    f.quote.ltpMinor = 250000n;
    await (f.service as any).matchOpenLimits([f.quote]);
    release();
    await matching;
    expect(f.fill).toHaveBeenCalledTimes(1);
    expect(f.fill.mock.calls[0][2]).toBe(249900n);
  });
});
