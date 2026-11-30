'use client';
import { Chips } from './ui';

export type AccountScope = 'REAL' | 'DEMO' | 'ALL';
export const scopeIsDemo = (scope: AccountScope) => scope === 'ALL' ? null : scope === 'DEMO';
export function AccountScopeFilter({ value, onChange }: { value: AccountScope; onChange: (scope: AccountScope) => void }) {
  return <div className="stack" style={{ gap: 8 }}>
    <Chips label="Account data" value={value} onChange={onChange} items={[{ v: 'REAL', label: 'Real users' }, { v: 'DEMO', label: 'Demo accounts' }, { v: 'ALL', label: 'All accounts' }]} />
    <p className="t3 sm" style={{ margin: 0 }}>{value === 'REAL' ? 'Registered accounts only. Demo activity is excluded.' : value === 'DEMO' ? 'Demo accounts and practice activity only.' : 'Registered and demo accounts. Account badges identify each type.'}</p>
  </div>;
}
