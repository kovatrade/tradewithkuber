import { View } from 'react-native';
import { Chips, T } from './ui';
import { S } from './theme';

export type AccountScope = 'REAL' | 'DEMO' | 'ALL';
export const scopeIsDemo = (scope: AccountScope) => scope === 'ALL' ? null : scope === 'DEMO';
export function AccountScopeFilter({ value, onChange }: { value: AccountScope; onChange: (scope: AccountScope) => void }) {
  return <View style={{ gap: S[2] }}>
    <Chips value={value} onChange={onChange} items={[{ k: 'REAL', label: 'Real users' }, { k: 'DEMO', label: 'Demo accounts' }, { k: 'ALL', label: 'All accounts' }]} />
    <T v="xs" c="text2">{value === 'REAL' ? 'Registered accounts only. Demo activity is excluded.' : value === 'DEMO' ? 'Demo accounts and practice activity only.' : 'Registered and demo accounts. Account badges identify each type.'}</T>
  </View>;
}
