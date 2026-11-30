/** Booked display weeks restart on Saturday 00:00 IST. Ledger history is never reset. */
export function tradingWeekStart(now = new Date()): Date {
  const offset = 330 * 60_000;
  const local = new Date(now.getTime() + offset);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const daysSinceSaturday = (local.getUTCDay() + 1) % 7;
  return new Date(midnight - daysSinceSaturday * 86_400_000 - offset);
}
