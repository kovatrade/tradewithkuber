import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { gql, subscribe } from './api';
import { useActive } from './active';
import { scriptTitle } from './names';
import { useLiveQuotes } from './screens';
import { ScriptName } from './script-name';
import { inr } from './theme';
import { Button, Field, LotStepper, Notice, Row, Sheet, Spread, T, toast, useQuery } from './ui';

export interface PendingOrder {
  id: string; type: string; side: string; quantity: number; limitPrice?: string | null; triggerPrice?: string | null;
  triggeredAt?: string | null;
  instrumentId?: string; instrument?: { symbol: string; name?: string; expiry?: string | null; exchange?: string } | null;
}

const KIND: Record<string, string> = { LIMIT: 'Limit', STOP_LOSS: 'Stop-loss market (SL-M)', TAKE_PROFIT: 'Take-profit' };

export type PlacedOrder = PendingOrder & { status: string };
/** The receipt for this submission only; all waiting orders remain in Orders. */
export function PlacedOrderActions({ order, onDismiss }: { order: PlacedOrder; onDismiss: () => void }) {
  const [modify, setModify] = useState(false);
  const [finished, setFinished] = useState(false);
  const active = useActive();
  const result = useQuery<{ orders: PlacedOrder[] }>(`query($id:ID!){orders(orderId:$id,limit:1){id instrumentId type side quantity limitPrice triggerPrice triggeredAt status instrument{symbol name expiry exchange}}}`, { id: order.id }, 3000, finished);
  const current = result.data?.orders.find(o => o.id === order.id) ?? order;
  const available = !result.data || result.data.orders.some(o => o.id === order.id);
  const waiting = !finished && available && current.status === 'OPEN';
  useEffect(() => {
    if (!waiting) { setModify(false); setFinished(true); }
  }, [waiting]);
  useEffect(() => !active || finished ? undefined : subscribe<{ orderUpdated: { id: string } }>(`subscription{orderUpdated{id}}`, {}, d => {
    if (d.orderUpdated.id === order.id) void result.refetch();
  }), [active, finished, order.id, result.refetch]);
  return <View style={{ gap: 8 }}>
    <Notice tone={waiting ? 'warn' : 'info'}>{!available ? 'Check Orders for the latest status.' : waiting ? `${current.side === 'BUY' ? 'Buy' : 'Sell'} ${current.quantity} lot${current.quantity === 1 ? '' : 's'} · ${KIND[current.type]} pending at ₹${inr(current.limitPrice ?? current.triggerPrice)}` : current.status === 'FILLED' ? 'Order executed. You can view the fill in Orders.' : 'Order is no longer pending.'}</Notice>
    {result.error && <Notice tone="err">Unable to refresh order status. Open Orders to check it.</Notice>}
    <Row style={{ flexWrap: 'wrap' }}>
      {waiting && <Button title="Modify order" kind="primary" disabled={!!result.error} onPress={() => setModify(true)} />}
      <Button title="New order" onPress={onDismiss} />
    </Row>
    {modify && <ModifyOrderSheet key={current.id} o={current} onClose={() => setModify(false)} onDone={() => { setModify(false); void result.refetch(); }} />}
  </View>;
}

/**
 * Change a pending limit / stop-loss / take-profit order before it fills: move its price (and lots) to suit the
 * trader's plan, or cancel it. The order keeps waiting until the price reaches the new level.
 */
export function ModifyOrderSheet({ o, onClose, onDone }: { o: PendingOrder; onClose: () => void; onDone: () => void }) {
  const trig = o.type !== 'LIMIT';
  const [price, setPrice] = useState((trig ? o.triggerPrice : o.limitPrice) ?? '');
  const [qty, setQty] = useState(String(o.quantity));
  const [busy, setBusy] = useState<'save' | 'cancel' | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const q = useLiveQuotes(o.instrumentId ? [o.instrumentId] : [])[o.instrumentId ?? ''];
  const label = trig ? 'Trigger price' : 'Limit price';
  const valid = /^\d+(\.\d{1,2})?$/.test(price) && Number(price) > 0 && /^\d+$/.test(qty) && Number(qty) > 0;
  const save = async () => {
    setBusy('save'); setErr(null);
    try {
      await gql(`mutation($o:ID!,$l:String,$tr:String,$q:Int){ modifyOrder(orderId:$o, limitPrice:$l, triggerPrice:$tr, quantity:$q){ id } }`,
        { o: o.id, l: trig ? undefined : price, tr: trig ? price : undefined, q: Number(qty) });
      toast('Order modified'); onDone();
    } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  };
  const cancel = async () => {
    setBusy('cancel'); setErr(null);
    try { await gql(`mutation($id:ID!){ cancelOrder(orderId:$id){ id } }`, { id: o.id }); toast('Order cancelled'); onDone(); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  };
  return (
    <Sheet visible title={`Modify ${scriptTitle(o.instrument)}`} titleNode={<View style={{ gap: 4 }}><T v="h2" w="800">Modify order</T><ScriptName i={o.instrument} /></View>}
      sub={`${o.side === 'BUY' ? 'Buy' : 'Sell'} · ${KIND[o.type] ?? o.type} · waiting`} onClose={onClose}>
      {q && <Spread><T v="sm" c="text2">Now</T><T v="num">LTP ₹{inr(q.ltp)} · Bid ₹{inr(q.bid)} · Ask ₹{inr(q.ask)}</T></Spread>}
      {!o.triggeredAt && <><Field label={label} prefix="₹" keyboardType="decimal-pad" value={price} onChangeText={(v) => setPrice(v.replace(/[^\d.]/g, ''))} />
      <LotStepper value={qty} onChange={setQty} />
      </>}
      <T v="xs" c="text2">{o.triggeredAt ? 'Triggered; waiting for an executable market price. You can cancel this waiting order.' : trig
        ? `LTP ${o.side === 'SELL' ? (o.type === 'STOP_LOSS' ? 'at or below' : 'at or above') : (o.type === 'STOP_LOSS' ? 'at or above' : 'at or below')} this price activates a market order. Its fill price may differ.`
        : `The order fills when the ${o.side === 'BUY' ? 'ask is at or below' : 'bid is at or above'} this price.`}</T>
      {err && <Notice tone="err">{err}</Notice>}
      <Row>
        <Button block kind="sell" title="Cancel order" busy={busy === 'cancel'} disabled={!!busy} onPress={() => void cancel()} />
        {!o.triggeredAt && <Button block kind="primary" title="Save changes" busy={busy === 'save'} disabled={!valid || !!busy} onPress={() => void save()} />}
      </Row>
    </Sheet>
  );
}
