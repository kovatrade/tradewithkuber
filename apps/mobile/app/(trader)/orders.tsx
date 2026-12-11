import { TradeBook } from '@/quick-trade';
import { Screen } from '@/ui';

/** Orders tab: waiting limit / stop-loss orders (Pending) and Rejected. Executed trades are in the Trade tab. */
export default function Orders() {
  return (
    <Screen title="Orders" scroll={false}>
      <TradeBook />
    </Screen>
  );
}
