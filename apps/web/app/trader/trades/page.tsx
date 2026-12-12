'use client';
import { OrdersTable } from '@/components/trading';
import { PageHead } from '@/components/ui';

/** Trades: executed normal (market) trades. Limit / stop-loss orders, pending or executed, are in Orders. */
export default function Trades() {
  return (
    <>
      <PageHead title="Trades" />
      <section style={{ marginTop: 8 }}><OrdersTable kind="market" statuses={['FILLED']} emptyTitle="No trades yet" emptyText="Your executed trades appear here." /></section>
    </>
  );
}
