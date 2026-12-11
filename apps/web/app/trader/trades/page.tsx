'use client';
import { OrdersTable } from '@/components/trading';
import { PageHead } from '@/components/ui';

/** Trades: executed (filled) orders. Waiting limit / stop-loss orders are in Orders. */
export default function Trades() {
  return (
    <>
      <PageHead title="Trades" />
      <section style={{ marginTop: 8 }}><OrdersTable statuses={['FILLED']} emptyTitle="No trades yet" emptyText="Your executed trades appear here." /></section>
    </>
  );
}
