/** Display-only marks use the same bid/ask rule and contract multiplier as the API. */
export interface MarkablePosition {
  instrumentId: string; netQty: number; avgPrice: string; ltp?: string; unrealizedPnl?: string;
  instrument?: { multiplier?: number; lotClass?: string };
}
interface QuoteMark { ltp: string; bid?: string; ask?: string }

function minor(value?: string): bigint | undefined {
  if (value === undefined || !/^-?\d+(?:\.\d{1,2})?$/.test(value)) return undefined;
  const negative = value.startsWith('-');
  const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.');
  const result = BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
  return negative ? -result : result;
}
function money(value: bigint): string {
  const absolute = value < 0n ? -value : value;
  return `${value < 0n ? '-' : ''}${absolute / 100n}.${String(absolute % 100n).padStart(2, '0')}`;
}
export function markPosition<P extends MarkablePosition>(position: P, quote?: QuoteMark): P {
  if (!quote) return position;
  const touch = position.netQty > 0 ? minor(quote.bid) : minor(quote.ask);
  const last = minor(quote.ltp);
  const mark = touch !== undefined && touch > 0n ? touch : last;
  const average = minor(position.avgPrice);
  const multiplier = position.instrument?.multiplier;
  const next = { ...position, ltp: last !== undefined && last > 0n ? quote.ltp : position.ltp };
  if (mark === undefined || mark <= 0n || average === undefined || !Number.isSafeInteger(multiplier) || multiplier! <= 0) return next;
  return { ...next, unrealizedPnl: money((mark - average) * BigInt(position.netQty) * BigInt(multiplier!)) };
}
export function positionPnlTotal(positions: MarkablePosition[]): string | undefined {
  let total = 0n;
  for (const position of positions) {
    if (!position.netQty) continue;
    const amount = minor(position.unrealizedPnl);
    if (amount === undefined) return undefined;
    total += amount;
  }
  return money(total);
}

/** Brokerage rates from tradingRules (rupees per lot per side). */
export interface FeeRates { brokeragePerLot?: string | null; brokeragePerMegaLot?: string | null }
/**
 * Live P/L shown "after brokerage": subtracts the brokerage already cut when the open lots were bought or sold
 * (rate of the script's lot class × open lots). The balance already has it deducted at each fill.
 */
export function lessEntryBrokerage<P extends MarkablePosition>(position: P, rates?: FeeRates | null): P {
  if (!rates || !position.netQty) return position;
  const rate = minor((position.instrument?.lotClass === 'MEGA' ? rates.brokeragePerMegaLot : rates.brokeragePerLot) ?? undefined);
  const pnl = minor(position.unrealizedPnl);
  if (rate === undefined || pnl === undefined) return position;
  return { ...position, unrealizedPnl: money(pnl - rate * BigInt(Math.abs(position.netQty))) };
}
