import { priceMultiplier } from './instrument-meta';
import { isPlatformAdmin } from '../common/roles';
import { accountText } from '../common/account-text';
import { IsEnum, IsInt, IsOptional, IsUUID, Matches, Max, Min, isUUID } from 'class-validator';
import { and, eq, gte, sql } from 'drizzle-orm';
import { journalEntries, ledgerAccounts, ledgerPostings, orders } from '../db/schema';
import { tradingWeekStart } from '../common/trading-week';
import { afterWipeFor } from '../wipe/visibility';
import { RX } from '../common/validation';
import { Args, Context, Field, ID, Info, InputType, Int, Mutation, Parent, Query, ResolveField, Resolver, Subscription } from '@nestjs/graphql';
import type { GraphQLResolveInfo, SelectionSetNode } from 'graphql';
import type { Actor, GqlContext } from '../common/context';
import { Ctx, CurrentActor } from '../common/context';
import { badInput, unauthenticated } from '../common/errors';
import {
  AccountSummary,
  Instrument,
  LedgerLine,
  m,
  Order,
  OrderPreview,
  SquareOffResult,
  OrderSideGql,
  OrderStatusGql,
  OrderTypeGql,
  PeriodSummary,
  Position,
  TradingRules,
} from '../common/gql-types';
import { ConfigService } from '../config-mgmt/config.service';
import { clampLimit, toInstrument, toOrder } from '../common/mappers';
import { formatMoney, parseMoney } from '../common/money';
import { DbService } from '../db/db';
import { LedgerService } from '../ledger/ledger.service';
import { MarketDataService } from '../market/market-data.service';
import { pubsub, TOPIC } from '../notifications/notifications.service';
import { UsersService } from '../users/users.service';
import { istDay, OrdersService } from './orders.service';

@InputType()
class PlaceOrderInput {
  @Field(() => ID) @IsUUID('all', { message: 'Invalid instrument.' }) instrumentId: string;
  @Field(() => OrderSideGql) @IsEnum(OrderSideGql) side: OrderSideGql;
  @Field(() => OrderTypeGql) @IsEnum(OrderTypeGql) type: OrderTypeGql;
  @Field(() => Int) @IsInt() @Min(1, { message: 'Quantity must be at least 1.' }) @Max(1_000_000, { message: 'Quantity is too large.' }) quantity: number;
  @Field({ nullable: true, description: 'Required for LIMIT. Decimal rupees, e.g. "6350.05".' }) @IsOptional() @Matches(RX.money, { message: 'Enter a price with up to 2 decimals.' }) limitPrice?: string;
  @Field({ nullable: true, description: 'Required for STOP_LOSS / TAKE_PROFIT: LTP trigger; execution uses the available bid (SELL) or ask (BUY) after activation.' }) @IsOptional() @Matches(RX.money, { message: 'Enter a trigger price with up to 2 decimals.' }) triggerPrice?: string;
  @Field({ description: 'Client-generated unique key (UUID). Retries with the same key never create a second order.' }) @Matches(RX.idempotencyKey, { message: 'Invalid idempotency key.' }) idempotencyKey: string;
}

function parsePrice(s?: string) {
  if (s === undefined || s === null || s === '') return undefined;
  try {
    return parseMoney(s);
  } catch {
    throw badInput('Invalid price.');
  }
}

/** Avoid a history aggregation when a live-price snapshot did not request booked values. */
function selectsWeeklyBooked(info?: GraphQLResolveInfo): boolean {
  if (!info) return true;
  const pending: SelectionSetNode[] = info.fieldNodes.flatMap(node => node.selectionSet ? [node.selectionSet] : []);
  const visited = new Set<string>();
  while (pending.length) for (const node of pending.pop()!.selections) {
    if (node.kind === 'Field' && node.name.value === 'weeklyBookedPnl') return true;
    if (node.kind === 'FragmentSpread') {
      if (!visited.has(node.name.value)) {
        visited.add(node.name.value);
        const fragment = info.fragments[node.name.value];
        if (fragment) pending.push(fragment.selectionSet);
      }
    } else if (node.selectionSet) pending.push(node.selectionSet);
  }
  return false;
}

@Resolver(() => Order)
export class OrderFieldsResolver {
  @ResolveField(() => Instrument, { nullable: true })
  async instrument(@Parent() o: Order, @Context() c: GqlContext) {
    const i = await c.loaders.instrument.load(o.instrumentId);
    return i ? toInstrument(i) : null;
  }
}

@Resolver(() => Position)
export class PositionFieldsResolver {
  @ResolveField(() => Instrument, { nullable: true })
  async instrument(@Parent() p: Position, @Context() c: GqlContext) {
    const i = await c.loaders.instrument.load(p.instrumentId);
    return i ? toInstrument(i) : null;
  }
}

@Resolver()
export class TradingResolver {
  constructor(
    private readonly orderSvc: OrdersService,
    private readonly users: UsersService,
    private readonly ledger: LedgerService,
    private readonly market: MarketDataService,
    private readonly dbs: DbService,
    private readonly config: ConfigService,
  ) {}

  @Query(() => OrderPreview)
  async orderPreview(
    @Args('instrumentId', { type: () => ID }) instrumentId: string,
    @Args('side', { type: () => OrderSideGql }) side: OrderSideGql,
    @Args('quantity', { type: () => Int }) quantity: number,
    @Args('limitPrice', { nullable: true }) limitPrice?: string,
    @Args('triggerPrice', { nullable: true }) triggerPrice?: string,
  ): Promise<OrderPreview> {
    if (quantity <= 0 || quantity > 1_000_000) throw badInput('Invalid quantity.');
    const p = await this.orderSvc.preview(instrumentId, side, quantity, parsePrice(limitPrice), parsePrice(triggerPrice));
    return {
      price: formatMoney(p.priceMinor),
      value: formatMoney(p.valueMinor),
      intradayMargin: formatMoney(p.intradayMarginMinor),
      carryForwardMargin: formatMoney(p.carryForwardMarginMinor),
      brokerage: formatMoney(p.brokerageMinor),
    };
  }

  @Query(() => TradingRules)
  async tradingRules(): Promise<TradingRules> {
    const [minQty, maxQtyPerOrder, maxQtyPerInstrument, s, perLot] = await Promise.all([
      this.config.get('trading.minQty'),
      this.config.get('trading.maxQtyPerOrder'),
      this.config.get('trading.maxQtyPerInstrument'),
      this.orderSvc.sessions(),
      this.config.get('trading.brokeragePerLot'),
    ]);
    const mega = await this.config.get('trading.brokeragePerMegaLot');
    return { brokeragePerLot: perLot.toFixed(2), brokeragePerMegaLot: mega.toFixed(2), minQty, maxQtyPerOrder, maxQtyPerInstrument, marketHoursEnforced: s.enforced, sessions: s.list.map((x) => ({ ...x, message: x.message ?? undefined })) };
  }

  @Mutation(() => Order, { description: 'Places a SIMULATED (paper) order. Rejected orders are returned with status REJECTED.' })
  async placeOrder(@CurrentActor() a: Actor, @Args('input') input: PlaceOrderInput, @Ctx() c: GqlContext) {
    const o = await this.orderSvc.place(
      a,
      { instrumentId: input.instrumentId, side: input.side, type: input.type, quantity: input.quantity, limitPriceMinor: parsePrice(input.limitPrice), triggerPriceMinor: parsePrice(input.triggerPrice), idempotencyKey: input.idempotencyKey },
      c.ip,
    );
    return toOrder(o);
  }

  @Mutation(() => Order)
  async exitPosition(@CurrentActor() a: Actor, @Args('positionId', { type: () => ID }) id: string, @Args('idempotencyKey') key: string, @Ctx() c: GqlContext) {
    return toOrder(await this.orderSvc.exitPosition(a, id, key, c.ip));
  }

  @Mutation(() => Order, { description: 'Change a pending limit / stop-loss / take-profit order: its price (limitPrice for LIMIT, triggerPrice for SL/TP) and, optionally, its lots.' })
  async modifyOrder(
    @CurrentActor() a: Actor,
    @Args('orderId', { type: () => ID }) id: string,
    @Ctx() c: GqlContext,
    @Args('limitPrice', { nullable: true }) limitPrice?: string,
    @Args('triggerPrice', { nullable: true }) triggerPrice?: string,
    @Args('quantity', { type: () => Int, nullable: true }) quantity?: number,
  ) {
    for (const v of [limitPrice, triggerPrice]) if (v !== undefined && v !== null && !RX.money.test(v)) throw badInput('Enter a price with up to 2 decimals.');
    return toOrder(await this.orderSvc.modify(a, id, { limitPriceMinor: parsePrice(limitPrice), triggerPriceMinor: parsePrice(triggerPrice), quantity: quantity ?? undefined }, c.ip));
  }

  @Mutation(() => Order)
  async cancelOrder(@CurrentActor() a: Actor, @Args('orderId', { type: () => ID }) id: string, @Ctx() c: GqlContext) {
    return toOrder(await this.orderSvc.cancel(a, id, c.ip));
  }

  @Query(() => [Order])
  async orders(
    @CurrentActor() a: Actor,
    @Ctx() c: GqlContext,
    @Args('userId', { type: () => ID, nullable: true }) userId?: string,
    @Args('status', { type: () => [OrderStatusGql], nullable: true }) status?: OrderStatusGql[],
    @Args('limit', { type: () => Int, nullable: true }) limit?: number,
    @Args('before', { nullable: true }) before?: Date,
    @Args('orderId', { type: () => ID, nullable: true }) orderId?: string,
  ) {
    if (orderId && !isUUID(orderId)) throw badInput('Invalid order ID.');
    const rows = await this.orderSvc.listOrders(a, userId ?? a.userId, { orderId, status: status as any, limit: clampLimit(limit), before }, c.ip);
    return this.withDeals(rows.map(toOrder), userId ?? a.userId);
  }

  /**
   * Adds, per filled order: the P&L it booked ("Deals"), the brokerage charged, how long the position it closed was
   * held, and the account's username. One query per kind of data for the whole page.
   */
  private async withDeals(out: Order[], userId: string): Promise<Order[]> {
    const filled = out.filter((o) => o.status === 'FILLED');
    if (!filled.length) return out;
    const ids = sql.join(filled.map((o) => sql`${o.id}::uuid`), sql`, `);
    const money = await this.dbs.db.execute<{ ref_id: string; kind: string; amt: string }>(sql`
      SELECT j.ref_id, j.kind, COALESCE(SUM(p.amount_minor), 0)::text AS amt
        FROM journal_entries j
        JOIN ledger_postings p ON p.journal_id = j.id
        JOIN ledger_accounts a ON a.id = p.account_id AND a.type = 'TRADER_CASH'
       WHERE j.ref_type = 'order' AND j.ref_id IN (${ids}) AND j.kind IN ('TRADE_PNL', 'FEE')
       GROUP BY j.ref_id, j.kind`);
    const pnl = new Map<string, bigint>(), fee = new Map<string, bigint>();
    for (const r of money.rows) (r.kind === 'FEE' ? fee : pnl).set(r.ref_id, BigInt(r.amt));
    // Holding time: replay this account's fills per instrument and remember when each position was opened.
    const inst = [...new Set(filled.map((o) => o.instrumentId))];
    const hist = await this.dbs.db.execute<{ id: string; instrument_id: string; side: string; quantity: number; filled_at: Date }>(sql`
      SELECT id, instrument_id, side, quantity, filled_at FROM orders
       WHERE user_id = ${userId} AND status = 'FILLED' AND instrument_id IN (${sql.join(inst.map((i) => sql`${i}::uuid`), sql`, `)})
       ORDER BY filled_at ASC, created_at ASC LIMIT 20000`);
    const held = new Map<string, number>();
    const net = new Map<string, number>(), openAt = new Map<string, number>();
    for (const h of hist.rows) {
      const at = new Date(h.filled_at).getTime();
      const before = net.get(h.instrument_id) ?? 0;
      const after = before + (h.side === 'BUY' ? h.quantity : -h.quantity);
      if (before !== 0 && Math.sign(after) !== Math.sign(before) || (before !== 0 && Math.abs(after) < Math.abs(before))) {
        const since = openAt.get(h.instrument_id);
        if (since !== undefined) held.set(h.id, Math.max(0, Math.round((at - since) / 1000)));
      }
      if (after === 0) openAt.delete(h.instrument_id);
      else if (before === 0 || Math.sign(after) !== Math.sign(before)) openAt.set(h.instrument_id, at);
      net.set(h.instrument_id, after);
    }
    const [u] = await this.dbs.db.execute<{ username: string }>(sql`SELECT username FROM users WHERE id = ${userId}`).then((r) => r.rows);
    return out.map((o) => (o.status !== 'FILLED' ? { ...o, username: u?.username } : {
      ...o,
      username: u?.username,
      realizedPnl: pnl.has(o.id) ? formatMoney(pnl.get(o.id)!) : undefined,
      brokerage: fee.has(o.id) ? formatMoney(-fee.get(o.id)!) : undefined,
      heldSeconds: held.get(o.id),
    }));
  }

  @Query(() => [Position])
  async positions(@CurrentActor() a: Actor, @Ctx() c: GqlContext, @Args('userId', { type: () => ID, nullable: true }) userId?: string, @Info() info?: GraphQLResolveInfo): Promise<Position[]> {
    const rows = await this.orderSvc.listPositions(a, userId ?? a.userId, c.ip);
    const target = userId ?? a.userId;
    const weekly = rows.length && selectsWeeklyBooked(info) ? await this.dbs.db.select({ instrumentId: orders.instrumentId,
      amount: sql<string>`COALESCE(SUM(${ledgerPostings.amountMinor}),0)::text` })
      .from(ledgerPostings).innerJoin(journalEntries, eq(journalEntries.id, ledgerPostings.journalId))
      .innerJoin(ledgerAccounts, eq(ledgerAccounts.id, ledgerPostings.accountId))
      .innerJoin(orders, eq(orders.id, journalEntries.refId))
      .where(and(eq(orders.userId, target), eq(orders.mode, rows[0].mode), eq(ledgerAccounts.ownerId, target),
        eq(ledgerAccounts.type, 'TRADER_CASH'), eq(ledgerAccounts.mode, rows[0].mode),
        eq(journalEntries.kind, 'TRADE_PNL'), eq(journalEntries.refType, 'order'),
        gte(ledgerPostings.createdAt, tradingWeekStart()), afterWipeFor(a, ledgerPostings.createdAt, target)))
      .groupBy(orders.instrumentId) : [];
    const booked = new Map(weekly.map(r => [r.instrumentId, r.amount]));
    return rows.map((p) => {
      const q = this.market.quote(p.instrumentId);
      const touch = q ? (p.netQty > 0 ? q.bidMinor : q.askMinor) : undefined;
      const mark = touch !== undefined && touch > 0n ? touch : q && q.ltpMinor > 0n ? q.ltpMinor : undefined;
      const inst = this.market.instrument(p.instrumentId);
      return {
        id: p.id,
        instrumentId: p.instrumentId,
        mode: p.mode,
        netQty: p.netQty,
        avgPrice: formatMoney(p.avgPriceMinor),
        realizedPnl: formatMoney(p.realizedPnlMinor),
        weeklyBookedPnl: formatMoney(BigInt(booked.get(p.instrumentId) ?? '0')),
        unrealizedPnl: mark !== undefined && p.netQty !== 0 ? formatMoney((mark - p.avgPriceMinor) * BigInt(p.netQty) * BigInt(priceMultiplier(inst?.exchange, inst?.symbol))) : '0.00',
        ltp: q ? formatMoney(q.ltpMinor) : undefined,
        carriedForward: p.netQty !== 0 && p.cfDate === istDay(),
      };
    });
  }

  @Mutation(() => SquareOffResult, { description: 'Exit every open position of the signed-in trader at market.' })
  async squareOffAll(@CurrentActor() a: Actor, @Ctx() c: GqlContext): Promise<SquareOffResult> {
    return this.orderSvc.squareOffAll(a, c.ip);
  }

  @Mutation(() => Boolean, { description: 'Turn carry forward on (needs the carry-forward margin; fails with a message otherwise) or off for an open position. Returns the new state.' })
  async setCarryForward(@CurrentActor() a: Actor, @Args('positionId', { type: () => ID }) id: string, @Args('enabled') enabled: boolean, @Ctx() c: GqlContext) {
    if (enabled) await this.orderSvc.carryForward(a, id, c.ip);
    else await this.orderSvc.cancelCarryForward(a, id, c.ip);
    return enabled;
  }

  @Query(() => AccountSummary)
  async accountSummary(@CurrentActor() a: Actor, @Ctx() c: GqlContext, @Args('userId', { type: () => ID, nullable: true }) userId?: string): Promise<AccountSummary> {
    const s = await this.users.accountSummary(a, userId ?? a.userId, c.ip);
    return {
      userId: s.userId,
      mode: s.mode,
      balance: m(s.balanceMinor)!,
      marginUsed: m(s.marginUsedMinor)!,
      creditBalance: m(s.creditBalanceMinor)!,
      available: m(s.availableMinor)!,
      deposits: m(s.depositsMinor)!,
      withdrawals: m(s.withdrawalsMinor)!,
      realizedPnl: m(s.realizedPnlMinor)!,
      weeklyBookedPnl: m(s.weeklyBookedPnlMinor)!,
      bookedWeekStartedAt: s.bookedWeekStartedAt,
      unrealizedPnl: m(s.unrealizedPnlMinor)!,
      fees: m(s.feesMinor)!,
      openPositions: s.openPositions,
      openOrders: s.openOrders,
    };
  }

  @Query(() => PeriodSummary)
  async periodSummary(@CurrentActor() a: Actor, @Args('from') from: Date, @Args('to') to: Date, @Args('userId', { type: () => ID, nullable: true }) userId?: string): Promise<PeriodSummary> {
    if (to <= from || to.getTime() - from.getTime() > 400 * 86_400_000) throw badInput('Choose a range of up to ~13 months.');
    const s = await this.users.periodSummary(a, userId ?? a.userId, from, to);
    return { realizedPnl: m(s.realizedPnlMinor)!, brokerage: m(s.brokerageMinor)!, trades: s.trades, ledgerEntries: s.ledgerEntries, volume: m(s.volumeMinor)! };
  }

  @Query(() => [LedgerLine])
  async ledgerHistory(
    @CurrentActor() a: Actor,
    @Ctx() c: GqlContext,
    @Args('userId', { type: () => ID, nullable: true }) userId?: string,
    @Args('limit', { type: () => Int, nullable: true }) limit?: number,
    @Args('before', { nullable: true }) before?: Date,
  ): Promise<LedgerLine[]> {
    const u = await this.users.get(a, userId ?? a.userId, c.ip);
    const acct = await this.ledger.cashAccount(this.dbs.db, u.id, u.mode);
    const viewer = a.role === 'BROKER' ? await this.users.get(a, a.userId, c.ip) : u;
    const rows = await this.ledger.history(acct, clampLimit(limit), before, isPlatformAdmin(a.role) ? null : viewer.dataSince);
    return rows.map((r) => ({ postingId: r.postingId, journalId: r.journalId, kind: r.kind, memo: accountText(r.memo, u.isDemo), amount: formatMoney(r.amountMinor), createdAt: r.createdAt }));
  }

  @Subscription(() => Order, {
    resolve: (p: { orderUpdated: Parameters<typeof toOrder>[0] }) => toOrder(p.orderUpdated),
  })
  orderUpdated(@Context() c: GqlContext) {
    if (!c.actor) throw unauthenticated();
    return pubsub.asyncIterableIterator(TOPIC.orderUpdate(c.actor.userId));
  }
}
