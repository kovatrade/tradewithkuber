'use client';
import { useEffect, useState } from 'react';
import { OrdersTable } from '@/components/trading';
import { PageHead, Tabs } from '@/components/ui';

/** Orders: limit / stop-loss / take-profit orders only (normal market trades are in Trades). */
const TABS = {
  all: { label: 'All', s: ['OPEN', 'FILLED', 'REJECTED', 'CANCELLED'], title: 'No limit or stop-loss orders', text: 'Limit and stop-loss orders you place appear here. Normal trades are in Trades.' },
  open: { label: 'Pending', s: ['OPEN'], title: 'No pending orders', text: 'Limit and stop-loss orders waiting for their price appear here.' },
  done: { label: 'Executed', s: ['FILLED'], title: 'No executed limit or stop-loss orders', text: 'When a limit or stop-loss order fills, it appears here.' },
  rej: { label: 'Rejected', s: ['REJECTED', 'CANCELLED'], title: 'Nothing rejected or cancelled', text: 'Rejected or cancelled orders show here with the reason, for example insufficient margin or market closed.' },
} as const;

export default function Orders() {
  const [tab, setTab] = useState<keyof typeof TABS>('all');
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get('tab');
    if (t && t in TABS) setTab(t as keyof typeof TABS);
  }, []);
  const t = TABS[tab];
  return (
    <>
      <PageHead title="Orders" />
      <Tabs label="Order status" value={tab} onChange={setTab} items={(Object.keys(TABS) as (keyof typeof TABS)[]).map((k) => ({ v: k, label: TABS[k].label }))} />
      <section style={{ marginTop: 8 }}><OrdersTable key={tab} kind="advanced" statuses={[...t.s]} canCancel={tab === 'open' || tab === 'all'} emptyTitle={t.title} emptyText={t.text} /></section>
    </>
  );
}
