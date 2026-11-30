import 'reflect-metadata';
import { MarketResolver } from '../src/market/market.resolver';
import { randomUUID } from 'crypto';

const expiry = new Date('2030-12-04T00:00:00Z');
const row = (symbol: string, extra: Record<string, unknown> = {}) => ({
  id: randomUUID(), symbol, name: symbol, exchange: 'MCX', segment: 'FUT',
  expiry, lotSize: 1, lotClass: 'MEGA', lotLabel: null, tickMinor: 100,
  refPriceMinor: 100000n, active: true, dhanSecurityId: null, dhanSegment: null,
  priceSourceId: null, ...extra,
});
function fixture() {
  const gold = row('GOLD-04Dec2030-FUT');
  const mini = row('GOLDM-04Dec2030-LNK', { priceSourceId: gold.id, lotClass: 'MINI' });
  const rows = [
    gold, row('GOLDGUINEA-04Dec2030-FUT'), mini, row('GOLDM-04Dec2030-FUT'),
    row('GOLDPETAL-04Dec2030-FUT'), row('GOLDTEN-04Dec2030-FUT'),
    row('GOLD-05Feb2031-FUT', { expiry: new Date('2031-02-05T00:00:00Z') }),
  ];
  return { gold, mini, rows };
}
function resolver(results: unknown[][]) {
  const limits: number[] = [];
  const db = { select: () => {
    const chain: any = { from: () => chain, where: () => chain, orderBy: () => chain,
      limit: async (n: number) => { limits.push(n); return results.shift() ?? []; },
      then: (resolve: (r: unknown[]) => unknown) => Promise.resolve(resolve(results.shift() ?? [])),
    };
    return chain;
  } };
  return { service: new MarketResolver({ db } as any, { quote: () => undefined } as any, {} as any, {} as any), limits };
}
describe('consistent MCX instrument selection', () => {
  it('All returns only GOLD and linked GOLD MINI, filtering variants and duplicates before limiting', async () => {
    const { rows, gold, mini } = fixture();
    const { service, limits } = resolver([[], rows]);
    const results = await service.searchInstruments('GOL', 2);
    expect(results.map(r => r.id)).toEqual([gold.id, mini.id]);
    expect(limits).toEqual([2, 5000]);
  });
  it('MCX uses the same nearest contracts as All', async () => {
    const { rows, gold, mini } = fixture();
    const { service } = resolver([rows]);
    expect((await service.searchInstruments('GOL', 100, 'MCX')).map(r => r.id)).toEqual([gold.id, mini.id]);
  });
  it('other instrument categories retain their results', async () => {
    const stock = row('RELIANCE', { exchange: 'NSE', segment: 'EQ', expiry: null });
    const { service, limits } = resolver([[stock]]);
    expect((await service.searchInstruments('REL', 20, 'FUTURES')).map(r => r.id)).toEqual([stock.id]);
    expect(limits).toEqual([20]);
  });
  it('category counts include the linked Mini and exclude hidden MCX variants', async () => {
    const { rows } = fixture();
    const { service } = resolver([rows]);
    expect((await service.instrumentCategoryCounts()).find(r => r.category === 'MCX')?.count).toBe(2);
  });
});
