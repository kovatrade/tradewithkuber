import { TradeList } from '@/quick-trade';
import { Screen } from '@/ui';

/** Trade tab: executed trades, with search and filters. Waiting orders are in Orders. */
export default function Trade() {
  return (
    <Screen title="Trade" scroll={false}>
      <TradeList />
    </Screen>
  );
}
