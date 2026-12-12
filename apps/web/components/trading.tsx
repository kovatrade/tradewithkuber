'use client';
import { isPlatformAdmin } from '../lib/roles';
import { quoteMove } from '@/lib/quote-flash';
import { lessEntryBrokerage, markPosition, positionPnlTotal, type FeeRates, type MarkablePosition } from '@/lib/position-mark';
import { createQuoteCache } from '@/lib/quote-cache';
import { useSoleAdmin } from '@/lib/sole-admin';
import { useAuth } from '@/lib/auth';
import Link from 'next/link';
import { Fragment, memo, useEffect, useMemo, useRef, useState } from 'react';
import { gql, newKey, pollingPaused, subscribe } from '@/lib/api';
import { downloadXlsx } from '@/lib/xlsx';
import { fullName, inr, scriptTitle, tone, when, curSign } from '@/lib/format';
import { useMutation, useQuery } from '@/lib/hooks';
import { Icon } from './icons';
import { PositionTradeDialog } from './OrderPanel';
import { ScriptName } from './ScriptName';
import { ModifyOrderDialog, type PendingOrder } from './ModifyOrder';
import { Private, usePrefs } from '@/lib/prefs';
import { Change, Confirm, Dialog, Empty, ErrorState, Mark, Metrics, SkeletonRows, Status, useToast } from './ui';
import { EVIDENCE_FIELDS, newPaymentDraft, paymentError, paymentInput, PaymentReferenceFields, ReceivingAccountPicker, PaymentEvidenceDetails, type PaymentEvidence } from './payment-details';

export interface DepthLevel {
  bidQty: number;
  bidPrice: string;
  askPrice: string;
  askQty: number;
}

export interface MarketDepth {
  levels: DepthLevel[];
  totalBidQty: number;
  totalAskQty: number;
}

export interface Quote {
  instrumentId: string;
  ltp: string;
  bid?: string;
  ask?: string;
  high?: string;
  low?: string;
  change?: string;
  changePct?: string;
  ts?: string;
  source: string;
  open?: string;
  close?: string;
  volume?: string;
  avgPrice?: string;
  lowerCircuit?: string;
  upperCircuit?: string;
  depth?: MarketDepth;
}
export interface Instrument { id: string; symbol: string; name: string; exchange: string; segment: string; expiry?: string; lotSize: number; tickSize: string; lotClass?: 'MINI' | 'MEGA'; lotLabel?: string; category?: string; quote?: Quote }

export const CATEGORIES = [
  { v: '', label: 'All' },
  { v: 'FUTURES', label: 'Futures' },
  { v: 'MCX', label: 'MCX' },
  { v: 'OPTIONS', label: 'Options' },
  { v: 'FOREX', label: 'Forex' },
  { v: 'CRYPTO', label: 'Crypto' },
  { v: 'US_STOCK', label: 'US Stock' },
  { v: 'COMEX', label: 'COMEX' },
  { v: 'US_INDEX', label: 'US Index' },
] as const;
export type CategoryV = (typeof CATEGORIES)[number]['v'];
const expiryShort = (d?: string) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short' }) : '');

/** "Mini · 100 g" badge for MCX instruments (and the lot size of others). */
export function LotTag({ i }: { i: Pick<Instrument, 'lotClass' | 'lotLabel' | 'category'> }) {
  if (i.category !== 'MCX' && !i.lotLabel) return null;
  return (
    <span className={`badge ${i.lotClass === 'MEGA' ? 'info' : ''}`} title="What one lot is">
      {i.category === 'MCX' ? (i.lotClass === 'MEGA' ? 'Mega' : 'Mini') : 'Lot'}{i.lotLabel ? ` · ${i.lotLabel}` : ''}
    </span>
  );
}
export const QUOTE_FIELDS = 'instrumentId ltp bid ask high low change changePct ts source open close volume avgPrice lowerCircuit upperCircuit depth { levels { bidQty bidPrice askPrice askQty } totalBidQty totalAskQty }';

/**
 * Live quotes: one WebSocket subscription pushes updates, plus a polling heartbeat as a fallback.
 * One request covers the whole list (the API takes up to 1000 ids), long lists poll less often, and polling
 * stops while the tab is hidden or after a 429, so a page with hundreds of rows (Add script) can't use up
 * the user's request budget.
 */
const liveQuoteCache = createQuoteCache<Quote>();
export function useLiveQuotes(ids: string[]) {
  const [quotes, setQuotes] = useState(liveQuoteCache.current);
  const key = [...new Set(ids)].sort().join(',');
  useEffect(() => {
    if (!key) return;
    const list = key.split(',').slice(0, 1000);
    let stopped = false;
    let fetching = false;
    const watched = new Set(list);
    setQuotes(liveQuoteCache.current());
    const unwatch = liveQuoteCache.subscribe(changed => {
      if (changed.some(id => watched.has(id))) setQuotes(liveQuoteCache.current());
    });

    const fetchAll = () => {
      if (stopped || fetching) return;
      fetching = true;
      const revisions = liveQuoteCache.capture(list);
      gql<{ quotes: Quote[] }>(`query($i:[ID!]!){ quotes(instrumentIds:$i){ ${QUOTE_FIELDS} } }`, { i: list })
        .then((d) => {
          if (!stopped && d?.quotes) liveQuoteCache.merge(d.quotes, revisions);
        })
        .catch(() => undefined).finally(() => { fetching = false; });
    };
    fetchAll();
    // One request for the whole list; long lists poll less often; no polling while hidden or after a 429.
    const every = list.length > 50 ? 6000 : 2000;
    const interval = setInterval(() => { if (!document.hidden && !pollingPaused()) fetchAll(); }, every);

    const unsubs = [list].map((chunk) =>
      subscribe<{ quotesUpdated: Quote[] }>(
        `subscription($i:[ID!]!){ quotesUpdated(instrumentIds:$i){ ${QUOTE_FIELDS} } }`,
        { i: chunk },
        (d) => {
          if (!stopped && d?.quotesUpdated?.length) liveQuoteCache.merge(d.quotesUpdated);
        }
      )
    );
    return () => {
      stopped = true;
      clearInterval(interval);
      unwatch();
      for (const unsub of unsubs) {
        try { unsub(); } catch {}
      }
    };
  }, [key]);
  return quotes;
}

/** Briefly tints a row when its price ticks up or down. */
/** Last update time of a quote, e.g. 18:54:12 (IST). */
const quoteTime = (ts?: string) => (ts ? new Date(ts).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false, timeZone: 'Asia/Kolkata' }) : '—');
const expiryText = (d?: string) => (d ? new Date(d).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: '2-digit', timeZone: 'Asia/Kolkata' }) : '—');

/** Bid (red) and ask (green) boxes that blink green when the price rises and red when it falls; day low and high below. */
const BidAskBoxes = memo(function BidAskBoxes({ href, q, label }: { href: string; q?: Quote; label: string }) {
  const tb = useTick(q?.bid, q?.high, q?.low);
  const ta = useTick(q?.ask, q?.high, q?.low);
  return (
    <div className="ba-boxes">
      <span className="ba-box b"><Link className={tb} href={`${href}?side=SELL`} aria-label={`Sell ${label} at ${q?.bid ?? ''}`}>{inr(q?.bid)}</Link><small>L {inr(q?.low)}</small></span>
      <span className="ba-box a"><Link className={ta} href={`${href}?side=BUY`} aria-label={`Buy ${label} at ${q?.ask ?? ''}`}>{inr(q?.ask)}</Link><small>H {inr(q?.high)}</small></span>
    </div>
  );
});

/** Change % only, coloured up/down. */
function ChgPct({ q }: { q?: Quote }) {
  if (!q?.changePct) return <span className="t3">—</span>;
  const t = tone(q.change);
  return <span className={`chg sm ${t}`}>{inr(q.changePct, { sign: true })}%</span>;
}

function useTick(v?: string, high?: string, low?: string) {
  const prev = useRef({ value: v, high, low });
  const [cls, setCls] = useState('');
  useEffect(() => {
    const move = quoteMove(prev.current, { value: v, high, low });
    prev.current = { value: v, high, low };
    if (!move) return;
    setCls('');
    const frame = requestAnimationFrame(() => setCls(`tick-${move.extreme ? 'dark-' : ''}${move.up ? 'up' : 'down'}`));
    const timer = setTimeout(() => setCls(''), 900); // matches the 0.9s blink in globals.css
    return () => { cancelAnimationFrame(frame); clearTimeout(timer); };
  }, [v, high, low]);
  return cls;
}

/* ======================================================================= account summary */
export interface Summary { grossUnrealizedPnl?: string; creditBalance: string; balance: string; available: string; marginUsed: string; realizedPnl: string; weeklyBookedPnl: string; unrealizedPnl: string; fees: string; deposits: string; withdrawals: string; openPositions: number; openOrders: number }
export const SUMMARY_Q = `query($u:ID){ accountSummary(userId:$u){ creditBalance balance available marginUsed realizedPnl weeklyBookedPnl unrealizedPnl fees deposits withdrawals openPositions openOrders } positions(userId:$u){instrumentId netQty avgPrice unrealizedPnl ltp instrument{multiplier lotClass}} tradingRules{ brokeragePerLot brokeragePerMegaLot } }`;

export function useSummary(userId?: string) {
  const query = useQuery<{ accountSummary: Summary; positions: MarkablePosition[]; tradingRules?: FeeRates }>(SUMMARY_Q, { u: userId }, { pollMs: 5000 });
  const quotes = useLiveQuotes((query.data?.positions ?? []).filter(p => p.netQty !== 0).map(p => p.instrumentId));
  const marked = query.data ? query.data.positions.map(p => markPosition(p, quotes[p.instrumentId])) : undefined;
  const gross = marked ? positionPnlTotal(marked) : undefined;
  // Open P&L is shown after the brokerage already cut on the open lots.
  const pnl = marked ? positionPnlTotal(marked.map(p => lessEntryBrokerage(p, query.data?.tradingRules))) : undefined;
  useEffect(() => userId ? undefined : subscribe('subscription{ orderUpdated{ id status } }', {}, () => { if (!document.hidden) void query.refetch(); }), [userId, query.refetch]);
  return { ...query, data: query.data && { ...query.data, accountSummary: { ...query.data.accountSummary, unrealizedPnl: pnl ?? query.data.accountSummary.unrealizedPnl, grossUnrealizedPnl: gross ?? query.data.accountSummary.unrealizedPnl } } };
}

/** Portfolio header: one big number, supporting metrics in a divided strip. */
/** tiles: the watchlist card (small 'Credit balance' label, bold amount, Positions / Orders and Booked P/L, Deposit and Withdraw). */
export function PortfolioSummary({ userId, actions, title = 'Available to trade', compact, detail, addScript, tiles, weeklyBooked }: { userId?: string; actions?: boolean; title?: string; compact?: boolean; detail?: boolean; addScript?: boolean; tiles?: boolean; weeklyBooked?: boolean }) {
  const { data, loading, error, refetch } = useSummary(userId);
  const [pay, setPay] = useState<'DEPOSIT' | 'WITHDRAWAL' | null>(null);
  const me = useAuth().me;
  const showFees = me?.role !== 'TRADER'; // "Brokerage paid" totals are staff-only; traders see P&L after brokerage
  const scriptAction = addScript || (me?.role === 'TRADER' && !userId);
  // A demo trader can't add or withdraw money: show a short notice instead of the payment form.
  const demo = !!me?.isDemo && !userId;
  if (tiles) {
    if (loading && !data) return <div className="panel bal-tiles"><div className="skeleton" style={{ height: 76, borderRadius: 12 }} /><div className="skeleton" style={{ height: 48, borderRadius: 12 }} /></div>;
    if (error && !data) return <ErrorState error={error} retry={refetch} />;
    const c = data!.accountSummary;
    return (
      <section className="panel bal-tiles" aria-label="Account summary">
        <div className="bal-hero">
          <div className="bal-k">Credit balance</div>
          <div className="bal-amt num"><Private width={8}>₹{inr(c.creditBalance)}</Private></div>
        </div>
        <div className="bal-pair">
          <div className="bal-tile"><div className="bal-k">Positions / Orders</div><div className="bal-tv num">{c.openPositions}<span className="t3"> / </span>{c.openOrders}</div></div>
        </div>
        {actions && (
          <div className="bal-pair">
            <button className="bal-btn main" onClick={() => setPay('DEPOSIT')}><Icon name="download" size={18} />Deposit</button>
            <button className="bal-btn" onClick={() => setPay('WITHDRAWAL')}><Icon name="upload" size={18} />Withdraw</button>
          </div>
        )}
        {pay && (demo ? <DemoFundsNotice type={pay} onClose={() => setPay(null)} /> : <PaymentDialog type={pay} userId={userId} onClose={() => setPay(null)} onDone={refetch} available={c.available} />)}
      </section>
    );
  }
  if (compact) {
    if (loading && !data) return <div className="panel bal-card"><div className="skeleton" style={{ width: 120, height: 12 }} /><div className="skeleton" style={{ width: 180, height: 26, marginTop: 8 }} /></div>;
    if (error && !data) return <ErrorState error={error} retry={refetch} />;
    const c = data!.accountSummary;
    return (
      <section className="panel bal-card" aria-label="Account summary">
        <div className="bal-main">
          <div className="t2 sm">{title}</div>
          <div className="bal-v num"><Private width={8}>₹{inr(c.available)}</Private></div>
          <div className="bal-meta t3 sm">
            <span>Open P&L <span className={`num w6 ${tone(c.unrealizedPnl)}`}>{inr(c.unrealizedPnl, { sign: true })}</span></span>
            <span title={weeklyBooked ? 'Since Saturday 00:00 IST. Ledger history is preserved.' : undefined}>{weeklyBooked ? 'Booked this week' : 'Booked'} <span className={`num w6 ${tone(weeklyBooked ? c.weeklyBookedPnl : c.realizedPnl)}`}>{inr(weeklyBooked ? c.weeklyBookedPnl : c.realizedPnl, { sign: true })}</span></span>
            <span>Margin <span className="num"><Private>₹{inr(c.marginUsed)}</Private></span></span>
          </div>
          {detail && (
            <div className="bal-meta t3 sm">
              <span title="Ledger balance (brokerage already deducted) plus the live market P&L of open positions">Live balance <span className="num w6"><Private>₹{inr((Number(c.balance) + Number(c.grossUnrealizedPnl ?? c.unrealizedPnl)).toFixed(2))}</Private></span></span>
              <span>Ledger balance <span className="num w6"><Private>₹{inr(c.balance)}</Private></span></span>
              {showFees && <span>Brokerage paid <span className="num">₹{inr(c.fees)}</span></span>}
              <span>Positions <span className="num w6">{c.openPositions}</span></span>
              <span>Open orders <span className="num w6">{c.openOrders}</span></span>
            </div>
          )}
        </div>
        {actions && (
          <div className={scriptAction ? 'trader-actions' : 'row'} style={{ gap: 8 }}>
            <button className="btn btn-sm" onClick={() => setPay('WITHDRAWAL')}>Withdraw</button>
            {scriptAction && <Link className="btn btn-sm" href="/trader/add-script">Add script</Link>}
            <button className="btn btn-sm btn-primary" onClick={() => setPay('DEPOSIT')}>{!scriptAction && <Icon name="plus" size={16} />}Add funds</button>
          </div>
        )}
        {pay && (demo ? <DemoFundsNotice type={pay} onClose={() => setPay(null)} /> : <PaymentDialog type={pay} userId={userId} onClose={() => setPay(null)} onDone={refetch} available={c.available} />)}
      </section>
    );
  }
  if (loading && !data) return <div className="stack"><div className="skeleton" style={{ width: 180, height: 14 }} /><div className="skeleton" style={{ width: 260, height: 36 }} /><div className="skeleton" style={{ height: 76, borderRadius: 12 }} /></div>;
  if (error && !data) return <ErrorState error={error} retry={refetch} />;
  const s = data!.accountSummary;
  const today = tone(s.unrealizedPnl);
  return (
    <section className="stack" style={{ gap: 20 }} aria-label="Account summary">
      <div className="spread" style={{ alignItems: 'flex-end' }}>
        <div className="hero-value">
          <div className="k">{title}</div>
          <div className="v num"><Private width={8}>₹{inr(s.available)}</Private></div>
          <div className="sub t2">
            Open P&L <span className={`num w6 ${today}`}>{inr(s.unrealizedPnl, { sign: true })}</span>
            <span className="t3"> · Margin used <Private>₹{inr(s.marginUsed)}</Private></span>
          </div>
          {actions && <div className="sub t3">Deposits <span className="num pos"><Private>₹{inr(s.deposits)}</Private></span> · Withdrawals <span className="num neg"><Private>₹{inr(s.withdrawals)}</Private></span></div>}
        </div>
        {actions && (
          <div className={scriptAction ? 'trader-actions' : 'row'}>
            <button className="btn" onClick={() => setPay('WITHDRAWAL')}>Withdraw</button>
            {scriptAction && <Link className="btn" href="/trader/add-script">Add script</Link>}
            <button className="btn btn-primary" onClick={() => setPay('DEPOSIT')}>{!scriptAction && <Icon name="plus" size={18} />}Add funds</button>
          </div>
        )}
      </div>
      <Metrics
        items={[
          { k: 'Ledger balance', v: <Private>₹{inr(s.balance)}</Private> },
          { k: 'Booked P&L', v: inr(s.realizedPnl, { sign: true }), tone: tone(s.realizedPnl) },
          { k: 'Positions · open orders', v: `${s.openPositions} · ${s.openOrders}` },
          ...(showFees ? [{ k: 'Brokerage paid', v: `₹${inr(s.fees)}` }] : []),
        ]}
      />
      {pay && (demo ? <DemoFundsNotice type={pay} onClose={() => setPay(null)} /> : <PaymentDialog type={pay} userId={userId} onClose={() => setPay(null)} onDone={refetch} available={s.available} />)}
    </section>
  );
}

/* ======================================================================= payment request */
/** Shown to demo accounts instead of the Add funds / Withdraw form. */
function DemoFundsNotice({ type, onClose }: { type: 'DEPOSIT' | 'WITHDRAWAL'; onClose: () => void }) {
  return (
    <Dialog title={type === 'DEPOSIT' ? 'Add funds is not available' : 'Withdraw is not available'} sub="Demo account" size="sm" onClose={onClose}>
      <p style={{ margin: '4px 0 16px' }}>
        This is a demo account, so you're not authorised to {type === 'DEPOSIT' ? 'add funds' : 'withdraw funds'}. Your demo balance is only for practice trading.
      </p>
      <p className="t2 sm" style={{ margin: '0 0 16px' }}>To trade with your own funds, please contact your broker or the administrator for a live account.</p>
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        <button className="btn btn-primary" onClick={onClose}>OK, got it</button>
      </div>
    </Dialog>
  );
}

export function PaymentDialog({ type, userId, onClose, onDone, available }: { type: 'DEPOSIT' | 'WITHDRAWAL'; userId?: string; onClose: () => void; onDone?: () => void; available?: string }) {
  const [amount, setAmount] = useState('');
  const [touched, setTouched] = useState(false);
  const [step, setStep] = useState(0);
  const [payment, setPayment] = useState(newPaymentDraft);
  const [proofBusy, setProofBusy] = useState(false);
  const [paymentErr, setPaymentErr] = useState('');
  const key = useMemo(newKey, [amount, payment.utr, payment.payeeAccountId]);
  const toast = useToast();
  const m = useMutation(`mutation($i:PaymentRequestInput!){ requestPayment(input:$i){ id status } }`);
  const { settings, me } = useAuth();
  const sole = useSoleAdmin() && isPlatformAdmin(me?.role);
  const needsPayment = type === 'DEPOSIT';
  const review = step === (needsPayment ? 3 : 1);
  const min = type === 'DEPOSIT' ? Number(settings?.minDeposit ?? 50000) : 0;
  const minLabel = `₹${inr(String(min), { decimals: false })}`;
  const fmtOk = /^\d{1,12}(\.\d{1,2})?$/.test(amount) && Number(amount) > 0;
  const under = type === 'DEPOSIT' && fmtOk && Number(amount) < min;
  const over = type === 'WITHDRAWAL' && available !== undefined && fmtOk && Number(amount) > Number(available);
  const invalid = touched && (!fmtOk || over || under);
  return <Dialog title={type === 'DEPOSIT' ? 'Add funds' : 'Withdraw funds'} sub={review ? 'Review your request' : needsPayment ? `Step ${step + 1} of 4 · ${['Amount', 'Super Admin receiving account', 'Payment reference'][step]}` : 'Enter the amount you want to request.'} className="funds-dialog" onClose={onClose}>
    <form className="funds-form" onSubmit={async (e) => {
      e.preventDefault(); setTouched(true);
      if (!fmtOk || over || under) return;
      setPaymentErr('');
      if (needsPayment && step === 1 && !payment.payeeAccountId) {setPaymentErr('Choose a receiving account.');return;}
      if (needsPayment && step >= 2) {const err = paymentError(payment);if (err) {setPaymentErr(err);return;}}
      if (!review) { if (!payment.payerName && me?.role === 'TRADER') setPayment({ ...payment, payerName: me.displayName });setStep(step + 1); return; }
      const r = await m.run({ i: { type, amount, idempotencyKey: key, userId, payment: needsPayment ? paymentInput(payment) : undefined } }) as { requestPayment: { id: string } } | null;
      if (!r) return;
      if (sole) {
        try { await gql(`mutation($id:ID!){ approvePayment(id:$id){ id } }`, { id: r.requestPayment.id }); toast(type === 'DEPOSIT' ? 'Funds added' : 'Withdrawal done'); }
        catch { toast('Request saved. Approve it on Transactions.'); }
      } else toast('Request sent for review');
      onDone?.(); onClose();
    }}>
      {step === 0 && <>
        <div className="field"><label htmlFor="amt">Amount (INR)</label>
          <div className="funds-amount"><span aria-hidden>₹</span><input id="amt" className="input num" inputMode="decimal" autoComplete="off" maxLength={15} value={amount} aria-invalid={invalid} aria-describedby="amt-h" onBlur={() => setTouched(true)} onChange={(e) => setAmount(e.target.value.replace(/[^\d.]/g, ''))} placeholder="0.00" /></div>
          <span id="amt-h" className={invalid ? 'err' : 'hint'}>{invalid ? over ? `You can withdraw up to ₹${inr(available)}` : under ? `Minimum to add is ${minLabel}` : 'Enter an amount with up to 2 decimals' : type === 'DEPOSIT' ? `Minimum ${minLabel}` : available ? `Available: ₹${inr(available)}` : 'Up to 2 decimal places'}</span>
        </div>
        {type === 'DEPOSIT' && <div className="funds-quick" aria-label="Quick amounts">{[min, min * 2, min * 4, min * 10].map(String).map((v) => <button type="button" className="chip" key={v} aria-pressed={amount === v} onClick={() => { setAmount(v); setTouched(true); }}>₹{inr(v, { decimals: false })}</button>)}</div>}
      </>}
      {needsPayment && step === 1 && <ReceivingAccountPicker value={payment.payeeAccountId} onChange={(id) => setPayment((p) => ({ ...p, payeeAccountId: id }))} />}
      {needsPayment && step === 2 && <PaymentReferenceFields value={payment} onChange={setPayment} onBusyChange={setProofBusy} />}
      {review && <div className="funds-review"><span className="t2">{type === 'DEPOSIT' ? 'Amount to add' : 'Amount to withdraw'}</span><strong className="num">₹{inr(amount)}</strong>{needsPayment && <><span>Payer: {payment.payerName}</span><span className="num">UTR: {payment.utr}</span><span>Paid on: {payment.paidOn}</span></>}<span className="badge">{sole ? 'Posts immediately' : 'Pending administrator approval'}</span></div>}
      {(step === 0 || review) && <p className="funds-note">{sole ? 'The amount posts to the ledger when you confirm.' : 'An administrator reviews your request before your trading balance changes.'}</p>}
      {m.error && <div className="notice err" role="alert"><Icon name="alert" size={18} />{m.error}</div>}
      {paymentErr && <div className="notice err" role="alert">{paymentErr}</div>}
      <div className="actions"><button type="button" className="btn" disabled={m.pending || proofBusy} onClick={() => step ? setStep(step - 1) : onClose()}>{step ? 'Back' : 'Cancel'}</button><button type="submit" className="btn btn-primary" disabled={m.pending || proofBusy}>{m.pending ? 'Sending...' : review ? 'Send request' : needsPayment && step < 2 ? 'Next' : 'Review request'}</button></div>
    </form>
  </Dialog>;
}

/* ======================================================================= watchlist */
interface WEntry { id: string; instrument: Instrument; quote?: Quote }
const WL_Q = `query($l:Int!){ watchlist(listIndex:$l){ id instrument{ id symbol name exchange segment expiry lotSize tickSize lotClass lotLabel category } quote{ ${QUOTE_FIELDS} } } }`;
const CAT_COUNTS_Q = `query { instrumentCategoryCounts { category count } }`;

const CAT_LABELS: Record<string, string> = {
  FUTURES: 'Futures',
  MCX: 'MCX',
  OPTIONS: 'Options',
  FOREX: 'Forex',
  CRYPTO: 'Crypto',
  US_STOCK: 'US Stock',
  COMEX: 'COMEX',
  US_INDEX: 'US Index',
};

function groupByCategory<T extends { instrument: Instrument }>(items: T[]) {
  const order: CategoryV[] = ['FUTURES', 'MCX', 'OPTIONS', 'FOREX', 'CRYPTO', 'US_STOCK', 'COMEX', 'US_INDEX'];
  const groups: { category: string; label: string; items: T[] }[] = [];
  const map = new Map<string, T[]>();
  for (const item of items) {
    let cat = item.instrument.category || 'FUTURES';
    if (cat === 'OPTIONS' && (item.instrument.segment === 'EQ' || !/\d+(CE|PE)$/i.test(item.instrument.symbol))) {
      cat = 'FUTURES';
    }
    if (!map.has(cat)) map.set(cat, []);
    map.get(cat)!.push(item);
  }
  for (const c of order) {
    if (map.has(c)) {
      groups.push({ category: c, label: CAT_LABELS[c] || c, items: map.get(c)! });
      map.delete(c);
    }
  }
  for (const [c, rem] of map.entries()) {
    groups.push({ category: c, label: CAT_LABELS[c] || c, items: rem });
  }
  return groups;
}

/** The watchlist: one list, with a search bar on top that finds instruments and adds them in place. */
/**
 * mode "list" (dashboard / Watchlist page): the trader's scripts with an "Add script" button.
 * mode "add" (/trader/add-script): full-page search with market filters; add or remove scripts.
 */
/** `tabs`: Watchlist 1 on the left, Add script in the middle, Watchlist 2 on the right. `list` picks the list for Add script (?list=). */
export function Watchlist({ compact, mode = 'list', showAddButton = true, tabs, list: listProp }: { compact?: boolean; mode?: 'list' | 'add'; showAddButton?: boolean; tabs?: boolean; list?: 0 | 1 }) {
  const { prefs, set: setPref } = usePrefs();
  const list: 0 | 1 = listProp ?? (tabs && prefs.watchlistIndex === 1 ? 1 : 0);
  const { data, loading, error, refetch } = useQuery<{ watchlist: WEntry[] }>(WL_Q, { l: list });
  const counts = useQuery<{ watchlistCounts: { listIndex: number; count: number }[] }>(`{ watchlistCounts { listIndex count } }`, undefined, { skip: !tabs });
  const countOf = (i: number) => (i === list && data ? data.watchlist.length : counts.data?.watchlistCounts.find((c) => c.listIndex === i)?.count ?? 0);
  const { data: countsData } = useQuery<{ instrumentCategoryCounts: { category: string; count: number }[] }>(CAT_COUNTS_Q);
  // Drag and drop order: kept locally while dragging and until the saved list comes back.
  const [orderIds, setOrderIds] = useState<string[] | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  useEffect(() => { setOrderIds(null); }, [data]);
  const entries = useMemo(() => {
    const all = data?.watchlist ?? [];
    if (!orderIds) return all;
    const by = new Map(all.map((x) => [x.instrument.id, x]));
    return orderIds.map((id) => by.get(id)).filter((x): x is WEntry => !!x);
  }, [data, orderIds]);
  const entryIds = useMemo(() => entries.map((e) => e.instrument.id), [entries]);
  const live = useLiveQuotes(entryIds);
  const toast = useToast();
  const [q, setQ] = useState('');
  const [cat, setCat] = useState<CategoryV>('');
  const [lot, setLot] = useState<'' | 'MINI' | 'MEGA'>('');
  const [hits, setHits] = useState<Instrument[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const adding = mode === 'add';
  const searching = adding || q.trim().length > 0 || !!cat;

  const categoryCounts = useMemo(() => {
    const map: Record<string, number> = {};
    let total = 0;
    for (const c of countsData?.instrumentCategoryCounts ?? []) {
      map[c.category] = c.count;
      total += c.count;
    }
    map[''] = total;
    return map;
  }, [countsData]);

  useEffect(() => {
    if (!searching) { setHits(null); return; }
    const t = setTimeout(() => gql<{ searchInstruments: Instrument[] }>(
      `query($q:String!,$c:String,$l:String){ searchInstruments(query:$q, category:$c, lotClass:$l, limit:500){ id symbol name exchange segment expiry lotClass lotLabel category lotSize tickSize quote{ ${QUOTE_FIELDS} } } }`,
      { q: q.trim(), c: cat || undefined, l: cat === 'MCX' && lot ? lot : undefined }
    )
      .then((d) => setHits(d.searchInstruments)).catch(() => setHits([])), 150);
    return () => clearTimeout(t);
  }, [q, cat, lot, searching]);

  const hitIds = useMemo(() => hits?.map((h) => h.id) ?? [], [hits]);
  const hitQuotes = useLiveQuotes(hitIds);
  const [exporting, setExporting] = useState(false);
  /** Every tradable script with the rate the server has right now (and where that rate came from) as .xlsx. */
  const exportExcel = async () => {
    setExporting(true);
    try {
      const d = await gql<{ tradableInstruments: Instrument[] }>(`{ tradableInstruments{ id symbol name exchange segment expiry lotSize tickSize lotClass lotLabel category quote{ ltp bid ask high low open close change changePct volume ts source } } }`);
      const catLabel = Object.fromEntries(CATEGORIES.map((c) => [c.v, c.label]));
      const num = (v?: string | null) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v)) ? '' : Number(v));
      const when = (v?: string) => (v ? new Date(v).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }) : '');
      const rows = d.tradableInstruments.map((i) => [
        i.symbol, i.name, i.exchange, catLabel[i.category ?? ''] ?? i.category ?? '', i.segment,
        i.expiry ? new Date(i.expiry).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'Asia/Kolkata' }) : '',
        i.lotSize, i.lotLabel ?? '', i.category === 'MCX' ? (i.lotClass === 'MEGA' ? 'Mega' : 'Mini') : '', num(i.tickSize),
        num(i.quote?.ltp), num(i.quote?.bid), num(i.quote?.ask), num(i.quote?.open), num(i.quote?.high), num(i.quote?.low), num(i.quote?.close),
        num(i.quote?.change), num(i.quote?.changePct), num(i.quote?.volume), when(i.quote?.ts), i.quote?.source ?? 'no rate yet',
      ]);
      const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
      downloadXlsx(`the-k-scripts-${day}.xlsx`, 'Scripts',
        ['Symbol', 'Name', 'Exchange', 'Category', 'Segment', 'Expiry', 'Lot size', 'One lot', 'Mini / Mega', 'Tick size', 'LTP', 'Bid', 'Ask', 'Open', 'High', 'Low', 'Prev close', 'Change', 'Change %', 'Volume', 'Rate time (IST)', 'Rate source'],
        rows,
        [28, 30, 10, 12, 10, 13, 9, 12, 11, 9, 12, 12, 12, 12, 12, 12, 12, 10, 10, 12, 22, 14]);
      toast(`${rows.length} scripts downloaded`);
    } catch (e) {
      toast(e instanceof Error ? e.message : 'Download failed', true);
    } finally {
      setExporting(false);
    }
  };
  const inList = useMemo(() => new Set(entries.map((e) => e.instrument.id)), [entries]);

  const { settings } = useAuth();
  const allowedExchanges = settings?.watchlistExchanges ?? ['MCX'];
  const add = async (i: Instrument) => {
    // Every script is listed, but only some exchanges (MCX for now) can be added.
    if (!allowedExchanges.includes(i.exchange)) { toast('This script is not applicable for now.', true); return; }
    setBusy(i.id);
    try {
      await gql(`mutation($l:Int!,$i:ID!){ addToWatchlist(listIndex:$l, instrumentId:$i) }`, { l: list, i: i.id });
      toast(`${fullName(i)} added to Watchlist ${list + 1}. Wrong one? Click Remove.`);
      await refetch();
    } catch (x) {
      toast((x as Error).message, true);
    } finally {
      setBusy(null);
    }
  };

  const saveOrder = (ids: string[]) => {
    gql(`mutation($l:Int!,$ids:[ID!]!){ reorderWatchlist(listIndex:$l, instrumentIds:$ids) }`, { l: list, ids })
      .catch((x) => { toast((x as Error).message, true); setOrderIds(null); void refetch(); });
  };
  const startOrder = useRef<string[]>([]);
  const dragApi = useMemo(() => ({
    start: (id: string) => { startOrder.current = entryIds; setDragId(id); },
    // Moving over another row puts the dragged script in its place straight away.
    over: (id: string) => setOrderIds((cur) => {
      const ids = [...(cur ?? entryIds)];
      if (!dragId || id === dragId) return cur;
      const from = ids.indexOf(dragId), to = ids.indexOf(id);
      if (from < 0 || to < 0) return cur;
      ids.splice(from, 1); ids.splice(to, 0, dragId);
      return ids;
    }),
    end: () => {
      setDragId(null);
      const now = orderIds ?? entryIds;
      if (now.join() !== startOrder.current.join()) saveOrder(now);
    },
    // Keyboard: Arrow Up / Arrow Down on the grip moves the script one place.
    step: (id: string, dir: -1 | 1) => {
      const ids = [...entryIds], from = ids.indexOf(id), to = from + dir;
      if (from < 0 || to < 0 || to >= ids.length) return;
      ids.splice(from, 1); ids.splice(to, 0, id);
      setOrderIds(ids); saveOrder(ids);
    },
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [entryIds, dragId, orderIds, list]);
  const remove = async (instId: string, sym: string) => {
    try {
      await gql(`mutation($l:Int!,$i:ID!){ removeFromWatchlist(listIndex:$l, instrumentId:$i) }`, { l: list, i: instId });
      toast(`${fullName({ symbol: sym })} removed`);
      void refetch();
    } catch (x) {
      toast((x as Error).message, true);
    }
  };

  const hitEntries: WEntry[] = useMemo(() => {
    return (hits ?? []).map((h) => ({ id: h.id, instrument: h, quote: h.quote }));
  }, [hits]);

  const displayedGroups = useMemo(() => {
    if (searching) {
      return groupByCategory(hitEntries);
    }
    return groupByCategory(entries);
  }, [searching, hitEntries, entries]);

  const totalDisplayed = searching ? (hits?.length ?? 0) : entries.length;

  const addHref = `/trader/add-script${list ? '?list=1' : ''}`;
  if (!adding && data && !entries.length && !showAddButton && !tabs) return null;
  if (!adding && data && !entries.length && !tabs) return (
    <div className="wl-empty"><Link className="btn btn-primary" href={addHref}><Icon name="plus" size={18} />Add script</Link></div>
  );

  return (
    <section className="panel wl" aria-label={adding ? 'Add script' : 'Watchlist'}>
      {!adding && tabs && (
        <div className="wl-tabs" role="tablist" aria-label="Watchlists">
          {([0, 1] as const).map((i) => {
            const tab = <button key={i} role="tab" aria-selected={list === i} className="wl-tab" onClick={() => setPref('watchlistIndex', i)}>Watchlist {i + 1} <span className="num">({countOf(i)})</span></button>;
            return i === 0 ? <Fragment key={i}>{tab}<Link className={`btn btn-sm btn-primary${entries.length >= 50 ? ' disabled' : ''}`} aria-disabled={entries.length >= 50} href={addHref}><Icon name="plus" size={16} />Add script</Link></Fragment> : tab;
          })}
        </div>
      )}
      {!adding && !tabs && (
        <div className="wl-head">
          <span className="w6">Watchlist <span className="t3 sm num">{entries.length}/50</span></span>
          {showAddButton && <Link className={`btn btn-sm btn-primary${entries.length >= 50 ? ' disabled' : ''}`} aria-disabled={entries.length >= 50} href="/trader/add-script"><Icon name="plus" size={16} />Add script</Link>}
        </div>
      )}
      {adding && <>
      <div className="wl-search">
        <div className="input-icon grow">
          <Icon name="search" size={18} />
          <input
            className="input"
            type="search"
            placeholder="Search and add, e.g. NIFTY, RELIANCE, BTCUSD"
            aria-label="Search instruments to add to your watchlist"
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => { if (e.key === 'Escape') setQ(''); }}
          />
        </div>
        {(q || cat) && <button className="btn btn-sm btn-ghost" onClick={() => { setQ(''); setCat(''); setLot(''); }}>Clear</button>}
        <span className="t3 sm num" style={{ whiteSpace: 'nowrap' }}>Watchlist {list + 1} · {entries.length}/50</span>
        {adding && <button type="button" className="btn btn-sm" disabled={exporting} onClick={() => void exportExcel()} title="Download every tradable script with its current rate as an Excel file"><Icon name="download" size={16} />{exporting ? 'Preparing…' : 'Excel'}</button>}
      </div>
      {!compact && (
        <div className="wl-cats">
          <div className="chips" role="group" aria-label="Market">
            {CATEGORIES.map((c) => {
              const count = categoryCounts[c.v];
              const countStr = count !== undefined ? ` (${count})` : '';
              return (
                <button
                  key={c.v}
                  className="chip"
                  aria-pressed={cat === c.v}
                  onClick={() => { setCat(c.v); setLot(c.v === 'MCX' ? 'MINI' : ''); }}
                >
                  {c.label}{countStr}
                </button>
              );
            })}
          </div>
          {cat === 'MCX' && (
            <div className="chips" role="group" aria-label="Lot type">
              {([['MINI', 'Mini'], ['MEGA', 'Mega']] as const).map(([v, l]) => (
                <button key={v} className="chip" aria-pressed={lot === v} onClick={() => setLot(v)}>{l}</button>
              ))}
            </div>
          )}
        </div>
      )}
      </>}
      {searching ? (
        hits === null ? <SkeletonRows rows={4} pad /> : !hits.length ? (
          <Empty icon="search" title={q.trim() ? `Nothing matches “${q.trim()}”` : 'Nothing listed here yet'}>
            {q.trim() ? 'Try another symbol or clear search filters.' : 'Instruments appear here once they are loaded.'}
          </Empty>
        ) : compact ? (
          <div className="list list-pad">
            {hits.map((i) => (
              <CompactRow removable blocked={!allowedExchanges.includes(i.exchange)}
                key={i.id}
                e={{ id: i.id, instrument: i }}
                q={hitQuotes[i.id] ?? i.quote}
                inList={inList.has(i.id)}
                isBusy={busy === i.id}
                onToggle={() => (inList.has(i.id) ? void remove(i.id, i.symbol) : void add(i))}
              />
            ))}
          </div>
        ) : (
          <>
            <div className="list list-pad only-mob">
              {displayedGroups.map((g) => (
                <div key={g.category}>
                  <div className="spread" style={{ padding: '8px 12px', background: 'var(--bg-2)', fontWeight: 600, fontSize: 13, textTransform: 'uppercase' }}>
                    <span>{g.label}</span>
                    <span className="badge">{g.items.length}</span>
                  </div>
                  {g.items.map((it) => (
                    <CompactRow removable blocked={!allowedExchanges.includes(it.instrument.exchange)}
                      key={it.instrument.id}
                      e={it}
                      q={hitQuotes[it.instrument.id] ?? it.quote ?? it.instrument.quote}
                      withBidAsk={prefs.watchlistView === 'detailed'}
                      inList={inList.has(it.instrument.id)}
                      isBusy={busy === it.instrument.id}
                      onToggle={() => (inList.has(it.instrument.id) ? void remove(it.instrument.id, it.instrument.symbol) : void add(it.instrument))}
                    />
                  ))}
                </div>
              ))}
            </div>
            <div className="table-wrap only-desk">
              <table className="t">
                <thead>
                  <tr>
                    <th>Instrument ({totalDisplayed})</th>
                    <th className="r">LTP</th>
                    <th className="r">Chg %</th>
                    <th className="hide-sm">Expiry</th>
                    <th className="r hide-sm">Time</th>
                    <th className="r">Bid · Ask <span className="t3 xs">(Low · High)</span></th>
                    <th className="r">Watchlist</th>
                  </tr>
                </thead>
                <tbody>
                  {displayedGroups.map((g) => (
                    <Fragment key={g.category}>
                      <tr className="cat-group-row">
                        <th colSpan={7}>
                          <div className="cat-group-head">
                            <span>{g.label}</span>
                            <span className="badge">{g.items.length}</span>
                          </div>
                        </th>
                      </tr>
                      {g.items.map((it) => (
                        <FullRow blocked={!allowedExchanges.includes(it.instrument.exchange)}
                          key={it.instrument.id}
                          e={it}
                          q={hitQuotes[it.instrument.id] ?? it.quote ?? it.instrument.quote}
                          inList={inList.has(it.instrument.id)}
                          isBusy={busy === it.instrument.id}
                          onToggle={() => (inList.has(it.instrument.id) ? void remove(it.instrument.id, it.instrument.symbol) : void add(it.instrument))}
                        />
                      ))}
                    </Fragment>
                  ))}
                </tbody>
              </table>
            </div>
          </>
        )
      ) : loading && !data ? <SkeletonRows rows={6} pad /> : error && !data ? <ErrorState error={error} retry={refetch} /> : entries.length ? (
        compact ? <div className="list list-pad">{entries.map((e) => <CompactRow key={e.id} e={e} q={live[e.instrument.id] ?? e.quote ?? e.instrument.quote} inList onToggle={() => void remove(e.instrument.id, e.instrument.symbol)} />)}</div> :
        <div className="script-table" role="table" aria-label="Watchlist scripts">
          <div className="script-table-head" role="row"><span role="columnheader">Instrument · LTP · Chg%</span><span role="columnheader" className="neg">Bid</span><span role="columnheader" className="pos">Ask</span></div>
          {entries.map((e) => <ScriptRow key={e.id} e={e} q={live[e.instrument.id] ?? e.quote ?? e.instrument.quote} onRemove={() => void remove(e.instrument.id, e.instrument.symbol)} drag={dragApi} dragging={dragId === e.instrument.id} />)}
        </div>
      ) : tabs && data ? (
        <Empty icon="list" title={`Watchlist ${list + 1} is empty`}>Use Add script to put scripts here.</Empty>
      ) : null}
    </section>
  );
}

const scriptPrice = (value?: string) => inr(value).replace(/\.00$/, '');

/** Same three-column quote layout on desktop and phones. */
type DragApi = { start: (id: string) => void; over: (id: string) => void; end: () => void; step: (id: string, dir: -1 | 1) => void };
const ScriptRow = memo(function ScriptRow({ e, q, onRemove, drag, dragging }: { e: WEntry; q?: Quote; onRemove: () => void; drag?: DragApi; dragging?: boolean }) {
  const href = `/trader/instrument/${e.instrument.id}`;
  const name = fullName(e.instrument);
  const id = e.instrument.id;
  const bidTick = useTick(q?.bid, q?.high, q?.low), askTick = useTick(q?.ask, q?.high, q?.low);
  return <div className={`script-row${dragging ? ' is-dragging' : ''}`} role="row"
    onDragOver={drag ? (ev) => { ev.preventDefault(); drag.over(id); } : undefined} onDrop={drag ? (ev) => ev.preventDefault() : undefined}>
    <div className="script-info" role="cell">
      <div className="script-identity">{drag && (
        <button type="button" className="script-grip" draggable aria-label={`Move ${name}: drag, or use the up and down arrow keys`} title="Drag to move"
          onDragStart={(ev) => { const row = (ev.currentTarget as HTMLElement).closest('.script-row') as HTMLElement | null; if (row) ev.dataTransfer.setDragImage(row, 24, 24); ev.dataTransfer.effectAllowed = 'move'; ev.dataTransfer.setData('text/plain', id); drag.start(id); }}
          onDragEnd={() => drag.end()}
          onKeyDown={(ev) => { if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') { ev.preventDefault(); drag.step(id, ev.key === 'ArrowUp' ? -1 : 1); } }}>
          <Icon name="grip" size={16} strokeWidth={3} />
        </button>
      )}<Link className="script-name" href={href}>{name}</Link>{e.instrument.expiry && <span className="script-expiry">{expiryText(e.instrument.expiry)}</span>}<span className="script-market">{e.instrument.category === 'CRYPTO' ? 'CRYPTO' : e.instrument.category === 'FOREX' ? 'FOREX' : e.instrument.exchange}</span><button className="script-remove" onClick={onRemove} aria-label={`Remove ${name} from watchlist`} title="Remove from watchlist"><Icon name="x" size={14} /></button></div>
      <Link className={`script-ltp num ${tone(q?.change)}`} href={href}>{scriptPrice(q?.ltp)}</Link>
      <div className="script-change"><Change value={q?.change} pct={q?.changePct} size="sm" /><time className="script-time" dateTime={q?.ts}>{quoteTime(q?.ts)}</time></div>
    </div>
    <div className="script-quote" role="cell"><Link className={`script-price bid ${bidTick}`} href={`${href}?side=SELL`} aria-label={`Sell ${name} at ${q?.bid ?? ''}`}>{scriptPrice(q?.bid)}</Link><span className="script-extreme num">L: {scriptPrice(q?.low)}</span></div>
    <div className="script-quote" role="cell"><Link className={`script-price ask ${askTick}`} href={`${href}?side=BUY`} aria-label={`Buy ${name} at ${q?.ask ?? ''}`}>{scriptPrice(q?.ask)}</Link><span className="script-extreme num">H: {scriptPrice(q?.high)}</span></div>
  </div>;
});

const CompactRow = memo(function CompactRow({
  e,
  q,
  withBidAsk,
  inList = true,
  isBusy,
  onToggle,
  removable,
  blocked,
}: {
  e: { id: string; instrument: Instrument };
  q?: Quote;
  withBidAsk?: boolean;
  inList?: boolean;
  isBusy?: boolean;
  onToggle?: () => void;
  /** Add-script search: once added, show Remove so a wrong pick can be undone straight away. */
  removable?: boolean;
  /** Listed, but its exchange can't be added for now. */
  blocked?: boolean;
}) {
  const tick = useTick(q?.ltp, q?.high, q?.low);
  const href = `/trader/instrument/${e.instrument.id}`;
  const name = fullName(e.instrument);
  return (
    <div className={`list-row ${tick}`} style={{ position: 'relative' }}>
      {withBidAsk ? (
        <Link href={href} className="grow wl-left" style={{ minWidth: 0 }}>
          <ScriptName i={e.instrument} size="sm" />
          <div className="row" style={{ gap: 6 }}>
            <span className="num w6">{curSign(e.instrument)}{inr(q?.ltp)}</span>
            <ChgPct q={q} />
          </div>
          <div className="one-line t3 xs">{quoteTime(q?.ts)}</div>
        </Link>
      ) : (
        <Link href={href} className="grow" style={{ minWidth: 0 }}>
          <ScriptName i={e.instrument} size="sm" />
        </Link>
      )}
      {!withBidAsk && (
        <div className="quote-cell">
          <Link href={href} className="num w6">{curSign(e.instrument)}{inr(q?.ltp)}</Link>
          <Change value={q?.change} pct={q?.changePct} size="sm" />
        </div>
      )}
      {withBidAsk && (
        <BidAskBoxes href={href} q={q} label={name} />
      )}
      {!inList && onToggle && (
        <button className={`icon-btn wl-add${blocked ? ' is-blocked' : ''}`} disabled={isBusy} onClick={onToggle} aria-label={blocked ? `${name}: not applicable for now` : `Add ${name} to watchlist`} title={blocked ? 'Not applicable for now' : 'Add to watchlist'}>
          <Icon name="plus" size={18} />
        </button>
      )}
      {inList && onToggle && removable && (
        <button className="btn btn-sm wl-remove" disabled={isBusy} onClick={onToggle} aria-label={`Remove ${name} from watchlist`} title="Remove from watchlist">
          <Icon name="x" size={14} />Remove
        </button>
      )}
    </div>
  );
});

const FullRow = memo(function FullRow({
  e,
  q,
  inList = true,
  isBusy,
  onToggle,
  onRemove,
  blocked,
}: {
  e: { id: string; instrument: Instrument };
  q?: Quote;
  inList?: boolean;
  isBusy?: boolean;
  onToggle?: () => void;
  onRemove?: () => void;
  blocked?: boolean;
}) {
  const tick = useTick(q?.ltp, q?.high, q?.low);
  const href = `/trader/instrument/${e.instrument.id}`;
  const action = onToggle ?? onRemove;
  const name = fullName(e.instrument);
  return (
    <tr className={tick}>
      <td>
        <Link href={href} className="row" style={{ flexWrap: 'nowrap' }}>
          <Mark text={name} />
          <ScriptName i={e.instrument} size="sm" extra={<LotTag i={e.instrument} />} />
        </Link>
      </td>
      <td className="r"><span className="num w6">{curSign(e.instrument)}{inr(q?.ltp)}</span></td>
      <td className="r"><ChgPct q={q} /></td>
      <td className="t2 sm hide-sm" style={{ whiteSpace: 'nowrap' }}>{expiryText(e.instrument.expiry)}</td>
      <td className="r num t2 sm hide-sm">{quoteTime(q?.ts)}</td>
      <td className="r"><BidAskBoxes href={href} q={q} label={e.instrument.symbol} /></td>
      <td className="r">
        {inList ? (
          <button className="btn btn-sm wl-remove" disabled={isBusy} aria-label={`Remove ${name} from watchlist`} onClick={action} title="Remove from watchlist">
            <Icon name="x" size={14} />Remove
          </button>
        ) : (
          <button className={`btn btn-sm ${blocked ? 'is-blocked' : 'btn-primary'}`} disabled={isBusy} onClick={action} aria-label={blocked ? `${name}: not applicable for now` : `Add ${name} to watchlist`} title={blocked ? 'Not applicable for now' : undefined}>
            <Icon name="plus" size={16} />Add
          </button>
        )}
      </td>
    </tr>
  );
});

/* ======================================================================= market movers (explore) */
export function Movers() {
  const { data, loading, error, refetch } = useQuery<{ searchInstruments: Instrument[] }>(`{ searchInstruments(query:"", limit:50){ id symbol name exchange segment quote{ ${QUOTE_FIELDS} } } }`);
  const list = data?.searchInstruments ?? [];
  const listIds = useMemo(() => list.map((i) => i.id), [list]);
  const liveQuotes = useLiveQuotes(listIds);
  const [tab, setTab] = useState<'gainers' | 'losers'>('gainers');
  const getQ = (i: Instrument) => liveQuotes[i.id] ?? i.quote;
  const sorted = list
    .filter((i) => getQ(i))
    .sort((a, b) => (Number(getQ(b)?.changePct ?? 0) - Number(getQ(a)?.changePct ?? 0)) * (tab === 'gainers' ? 1 : -1))
    .filter((i) => (tab === 'gainers' ? Number(getQ(i)?.changePct ?? 0) >= 0 : Number(getQ(i)?.changePct ?? 0) < 0))
    .slice(0, 8);
  return (
    <section className="section" aria-label="Top movers">
      <div className="section-head">
        <h2>Top movers today</h2>
        <div className="chips" role="group" aria-label="Movers">
          <button className="chip" aria-pressed={tab === 'gainers'} onClick={() => setTab('gainers')}>Gainers</button>
          <button className="chip" aria-pressed={tab === 'losers'} onClick={() => setTab('losers')}>Losers</button>
        </div>
      </div>
      {loading && !data ? (
        <div className="tiles">{Array.from({ length: 4 }, (_, i) => <div key={i} className="tile"><div className="skeleton" style={{ width: 36, height: 36 }} /><div className="skeleton" style={{ width: '60%' }} /><div className="skeleton" style={{ width: '40%' }} /></div>)}</div>
      ) : error && !data ? <ErrorState error={error} retry={refetch} /> : !sorted.length ? (
        <Empty icon="trend" title={tab === 'gainers' ? 'No gainers right now' : 'No losers right now'} />
      ) : (
        <div className="tiles">
          {sorted.map((i) => {
            const q = getQ(i)!;
            const name = fullName(i);
            return (
              <Link key={i.id} href={`/trader/instrument/${i.id}`} className="tile">
                <Mark text={name} />
                <div style={{ marginTop: 'auto' }}><ScriptName i={i} size="sm" /></div>
                <div>
                  <div className="num w6">{curSign(i)}{inr(q.ltp)}</div>
                  <Change value={q.change} pct={q.changePct} size="sm" />
                </div>
              </Link>
            );
          })}
        </div>
      )}
    </section>
  );
}

/* ======================================================================= orders */
export const ORDER_TYPE: Record<string, string> = { MARKET: 'Market', LIMIT: 'Limit', STOP_LOSS: 'Stop-loss market (SL-M)', TAKE_PROFIT: 'Take-profit' };
export interface Order { id: string; instrumentId?: string; side: 'BUY' | 'SELL'; type: string; quantity: number; limitPrice?: string; triggerPrice?: string; triggeredAt?: string; fillPrice?: string; status: string; venue: string; rejectReason?: string; createdAt: string; filledAt?: string; instrument?: { symbol: string; name?: string; expiry?: string; exchange?: string; category?: string } }
export const ORDER_FIELDS = 'id instrumentId side type quantity limitPrice triggerPrice triggeredAt fillPrice status venue rejectReason createdAt filledAt instrument{ symbol name expiry exchange category }';

/** kind: 'market' = normal trades only; 'advanced' = limit / stop-loss / take-profit orders only; empty = everything. */
export function OrdersTable({ userId, statuses, canCancel, kind, emptyTitle = 'No orders yet', emptyText = 'Orders you place show up here with their status.' }: { userId?: string; statuses?: string[]; canCancel?: boolean; kind?: 'market' | 'advanced'; emptyTitle?: string; emptyText?: string }) {
  const { data, loading, error, refetch } = useQuery<{ orders: Order[] }>(`query($u:ID,$s:[OrderStatus!]){ orders(userId:$u, status:$s, limit:100){ ${ORDER_FIELDS} } }`, { u: userId, s: statuses }, { pollMs: 4000 });
  const [cancel, setCancel] = useState<Order | null>(null);
  const [modify, setModify] = useState<Order | null>(null);
  const m = useMutation(`mutation($id:ID!){ cancelOrder(orderId:$id){ id status } }`);
  const toast = useToast();
  // A waiting limit / stop-loss order can be modified (price, lots) or cancelled; a market order can only be cancelled.
  const actions = (o: Order) => o.status !== 'OPEN' ? null : (
    <span className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
      {o.type !== 'MARKET' && <button className="btn btn-sm" onClick={() => setModify(o)}>Modify</button>}
      <button className="btn btn-sm btn-danger" onClick={() => { m.setError(null); setCancel(o); }}>Cancel</button>
    </span>
  );
  if (loading && !data) return <SkeletonRows />;
  if (error && !data) return <ErrorState error={error} retry={refetch} />;
  // 'advanced' also keeps rejected / cancelled market orders (e.g. insufficient margin) so their reason is visible.
  const rows = data!.orders.filter((o) => !kind || (kind === 'market' ? o.type === 'MARKET' : o.type !== 'MARKET' || o.status === 'REJECTED' || o.status === 'CANCELLED'));
  if (!rows.length) return <Empty icon="list" title={emptyTitle}>{emptyText}</Empty>;
  return (
    <>
    <div className="list only-mob">
      {rows.map((o) => (
        <div key={o.id} className="list-row" style={{ alignItems: 'flex-start' }}>
          <div className="grow">
            <ScriptName i={o.instrument} size="sm" />
            <div className="t3"><span className={o.side === 'BUY' ? 'pos' : 'neg'} style={{ fontWeight: 600 }}>{o.side === 'BUY' ? 'Buy' : 'Sell'}</span> · {o.quantity} qty · {ORDER_TYPE[o.type] ?? o.type}{o.triggerPrice ? ` @ ₹${inr(o.triggerPrice)}` : ''} · {when(o.createdAt)}</div>
            {o.rejectReason && <div className="xs neg">{o.rejectReason}</div>}
          </div>
          <div className="quote-cell" style={{ gap: 4 }}>
            <span className="num w6">₹{inr(o.fillPrice ?? o.limitPrice ?? o.triggerPrice)}</span>
            <Status value={o.status} />
            {canCancel && actions(o)}
          </div>
        </div>
      ))}
    </div>
    <div className="table-wrap only-desk">
      <table className="t">
        <thead><tr><th>Instrument</th><th>Type</th><th className="r">Qty</th><th className="r">Price</th><th>Status</th><th className="hide-sm">Time</th>{canCancel && <th />}</tr></thead>
        <tbody>
          {rows.map((o) => (
            <tr key={o.id}>
              <td>
                <ScriptName i={o.instrument} size="sm" />
                <span className="sub" style={{ display: 'block' }}><span className={o.side === 'BUY' ? 'pos' : 'neg'} style={{ fontWeight: 600 }}>{o.side === 'BUY' ? 'Buy' : 'Sell'}</span></span>
              </td>
              <td className="t2">{ORDER_TYPE[o.type] ?? o.type}{o.triggerPrice && <span className="sub num" style={{ display: 'block' }}>Trigger ₹{inr(o.triggerPrice)}{o.triggeredAt ? ' · triggered' : ''}</span>}</td>
              <td className="r num">{o.quantity}</td>
              <td className="r num">₹{inr(o.fillPrice ?? o.limitPrice ?? o.triggerPrice)}</td>
              <td>
                <Status value={o.status} />
                {o.rejectReason && <span className="sub neg" style={{ display: 'block' }}>{o.rejectReason}</span>}
              </td>
              <td className="num t2 sm hide-sm">{when(o.createdAt)}</td>
              {canCancel && <td className="r">{actions(o)}</td>}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
    {cancel && (
      <Confirm title="Cancel this order?" lines={[['Instrument', scriptTitle(cancel.instrument)], ['Side', cancel.side === 'BUY' ? 'Buy' : 'Sell'], ['Quantity', cancel.quantity], [cancel.triggerPrice ? 'Trigger' : 'Limit price', `₹${inr(cancel.limitPrice ?? cancel.triggerPrice)}`]]}
        confirmLabel="Cancel order" tone="danger" pending={m.pending} error={m.error} onClose={() => setCancel(null)}
        onConfirm={async () => { if (await m.run({ id: cancel.id })) { toast('Order cancelled'); setCancel(null); void refetch(); } }} />
    )}
    {modify && <ModifyOrderDialog o={modify} onClose={() => setModify(null)} onDone={() => { setModify(null); void refetch(); }} />}
    </>
  );
}

/* ======================================================================= positions */
interface Position { id: string; instrumentId: string; netQty: number; avgPrice: string; realizedPnl: string; weeklyBookedPnl: string; unrealizedPnl?: string; ltp?: string; instrument?: { symbol: string; name?: string; expiry?: string; exchange?: string; category?: string; multiplier?: number } }
export function PositionsTable({ userId, canTrade }: { userId?: string; canTrade?: boolean }) {
  const toast = useToast();
  const [exitBusy, setExitBusy] = useState<string | null>(null);
  const exitPending = useRef(false);
  const exitKeys = useRef(new Map<string, string>());
  const [trade, setTrade] = useState<Position | null>(null);
  const exit = async (p: Position) => {
    if (exitPending.current) return;
    exitPending.current = true; setExitBusy(p.id);
    const key = exitKeys.current.get(p.id) ?? newKey(); exitKeys.current.set(p.id, key);
    try {
      const d = await gql<{ exitPosition: { status: string; rejectReason?: string } }>(`mutation($p:ID!,$k:String!){exitPosition(positionId:$p,idempotencyKey:$k){status rejectReason}}`, { p: p.id, k: key });
      exitKeys.current.delete(p.id);
      if (d.exitPosition.status !== 'FILLED') { toast(d.exitPosition.rejectReason ?? 'Position was not exited.'); return; }
      toast('Position exited.');
    } catch (e) { toast((e as Error).message); }
    finally { exitPending.current = false; setExitBusy(null); void refetch(); }
  };
  const { data, loading, error, refetch } = useQuery<{ positions: Position[] }>(`query($u:ID){ positions(userId:$u){ id instrumentId netQty avgPrice realizedPnl weeklyBookedPnl unrealizedPnl ltp instrument{ symbol name expiry exchange category multiplier lotClass } } }`, { u: userId }, { pollMs: 3000 });
  const feeRates = useQuery<{ tradingRules: FeeRates }>(`{ tradingRules { brokeragePerLot brokeragePerMegaLot } }`, undefined, { pollMs: 60_000 });
  const quotes = useLiveQuotes((data?.positions ?? []).filter(p => p.netQty !== 0).map(p => p.instrumentId));
  useEffect(() => userId ? undefined : subscribe('subscription{ orderUpdated{ id status } }', {}, () => { if (!document.hidden) void refetch(); }), [userId, refetch]);
  if (loading && !data) return <SkeletonRows />;
  if (error && !data) return <ErrorState error={error} retry={refetch} />;
  // Only open positions: once a position is exited it leaves this list (its trades stay in Orders).
  const open = data!.positions.filter((p) => p.netQty !== 0).map(p => lessEntryBrokerage(markPosition(p, quotes[p.instrumentId]), feeRates.data?.tradingRules));
  if (!open.length) return <Empty icon="briefcase" title="No open positions" action={canTrade ? <Link className="btn btn-sm btn-primary" href="/trader">Explore instruments</Link> : undefined}>A position opens after execution. Waiting orders and exited trades are in Orders.</Empty>;
  const total = positionPnlTotal(open);
  // Tapping a position opens the buy / sell ticket (set to exit it), not the instrument page.
  const name = (p: Position) => canTrade
    ? <button type="button" className="linklike" onClick={() => setTrade(p)} title="Buy or sell"><ScriptName i={p.instrument} size="sm" /></button>
    : <ScriptName i={p.instrument} size="sm" />;
  return (
    <>
      {open.length > 0 && <>
      <div className="spread" style={{ padding: '12px 16px', borderBottom: '1px solid var(--line)' }}>
        <span className="t2">Total open P&L</span>
        <span className={`num w6 ${tone(total)}`} style={{ fontSize: 18 }}>{inr(total, { sign: true })}</span>
      </div>
      <div className="list list-pad only-mob">
        {open.map((p) => (
          <div key={p.id} className="list-row">
            <div className="grow">
              {name(p)}
              <div className="t3 num">{p.netQty} qty · avg ₹{inr(p.avgPrice)} · LTP ₹{inr(p.ltp)}</div>
            </div>
            <div className="quote-cell" style={{ gap: 4 }}>
              <span className={`num w6 ${tone(p.unrealizedPnl)}`}>{inr(p.unrealizedPnl, { sign: true })}</span>
              {canTrade && p.netQty !== 0 && <button className="btn btn-sm" disabled={!!exitBusy} onClick={() => void exit(p)}>{exitBusy === p.id ? 'Exiting...' : 'Exit'}</button>}
            </div>
          </div>
        ))}
      </div>
      <div className="table-wrap only-desk">
        <table className="t">
          <thead><tr><th>Instrument</th><th className="r">Qty</th><th className="r">Avg · LTP</th><th className="r">Open P&L</th><th className="r hide-sm" title="Since Saturday 00:00 IST">Booked this week</th>{canTrade && <th />}</tr></thead>
          <tbody>
            {open.map((p) => (
              <tr key={p.id}>
                <td>
                  {name(p)}
                  <span className="sub" style={{ display: 'block' }}>{p.netQty > 0 ? 'Long' : p.netQty < 0 ? 'Short' : 'Closed'}</span>
                </td>
                <td className={`r num w6 ${p.netQty > 0 ? 'pos' : p.netQty < 0 ? 'neg' : 'flat'}`}>{p.netQty}</td>
                <td className="r"><div className="quote-cell"><span className="num">₹{inr(p.avgPrice)}</span><span className="sub num">LTP ₹{inr(p.ltp)}</span></div></td>
                <td className={`r num w6 ${tone(p.unrealizedPnl)}`}>{inr(p.unrealizedPnl, { sign: true })}</td>
                <td className={`r num hide-sm ${tone(p.weeklyBookedPnl)}`}>{inr(p.weeklyBookedPnl, { sign: true })}</td>
                {canTrade && <td className="r">{p.netQty !== 0 && <button className="btn btn-sm" disabled={!!exitBusy} onClick={() => void exit(p)}>{exitBusy === p.id ? 'Exiting...' : 'Exit'}</button>}</td>}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      </>}
      {trade && <PositionTradeDialog instrumentId={trade.instrumentId} side={trade.netQty > 0 ? 'SELL' : 'BUY'} qty={String(Math.abs(trade.netQty))} onClose={() => { setTrade(null); void refetch(); }} />}
    </>
  );
}

/* ======================================================================= ledger */
interface LedgerLine { postingId: string; kind: string; memo: string; amount: string; createdAt: string }
const KIND: Record<string, string> = { OPENING_BALANCE: 'Opening balance', DEPOSIT: 'Funds added', WITHDRAWAL: 'Withdrawal', TRADE_PNL: 'Trade P&L', FEE: 'Brokerage', ADJUSTMENT: 'Adjustment', REVERSAL: 'Reversal' };
export function LedgerTable({ userId }: { userId?: string }) {
  const { data, loading, error, refetch } = useQuery<{ ledgerHistory: LedgerLine[] }>(`query($u:ID){ ledgerHistory(userId:$u, limit:100){ postingId kind memo amount createdAt } }`, { u: userId });
  const hideFees = false; // brokerage lines are shown to everyone, traders included
  if (loading && !data) return <SkeletonRows />;
  if (error && !data) return <ErrorState error={error} retry={refetch} />;
  const lines = hideFees ? data!.ledgerHistory.filter((l) => l.kind !== 'FEE') : data!.ledgerHistory;
  if (!lines.length) return <Empty icon="file" title="No transactions yet">Trades, charges and fund movements appear here.</Empty>;
  return (
    <div className="list list-pad">
      {lines.map((l) => (
        <div key={l.postingId} className="list-row">
          <span className="mark" aria-hidden style={{ background: tone(l.amount) === 'pos' ? 'var(--pos-soft)' : 'var(--bg-3)', color: tone(l.amount) === 'pos' ? 'var(--pos)' : 'var(--text-2)' }}>
            <Icon name={tone(l.amount) === 'pos' ? 'down' : 'up'} size={16} />
          </span>
          <div className="grow"><div className="w5">{KIND[l.kind] ?? l.kind}</div><div className="t3">{l.memo} · {when(l.createdAt)}</div></div>
          <span className={`num w6 ${tone(l.amount)}`}>{inr(l.amount, { sign: true })}</span>
        </div>
      ))}
    </div>
  );
}

export interface Payment { isDemo?: boolean; paymentEvidence?: PaymentEvidence; requestedByName?: string; reviewedByName?: string; updatedAt?: string; reviewedAt?: string; reviewedById?: string; journalId?: string; externalRef?: string; id: string; userId: string; username?: string; type: string; mode: string; amount: string; status: string; reviewNote?: string; createdAt: string; requestedById: string }
export const PAYMENT_FIELDS = `id userId username type mode isDemo amount status reviewNote createdAt updatedAt reviewedAt reviewedById journalId externalRef requestedById requestedByName reviewedByName paymentEvidence { ${EVIDENCE_FIELDS} }`;
