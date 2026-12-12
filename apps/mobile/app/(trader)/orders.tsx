import { TradeBook } from '@/quick-trade';
import { Screen } from '@/ui';

/** Orders tab: limit / stop-loss orders only, with All / Pending / Executed / Rejected. Normal trades are in the Trade tab. */
export default function Orders() {
  return (
    <Screen title="Orders" scroll={false}>
      <TradeBook />
    </Screen>
  );
}
