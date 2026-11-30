/** One immutable quote cache shared by every screen in this app. */
export function createQuoteCache<Q extends { instrumentId: string; ts?: string }>() {
  let quotes: Record<string, Q> = {};
  const revisions = new Map<string, number>();
  const listeners = new Set<(changed: string[]) => void>();
  return {
    current: () => quotes,
    capture: (ids: string[]) => new Map(ids.map(id => [id, revisions.get(id) ?? 0])),
    subscribe(listener: (changed: string[]) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    merge(rows: Q[], snapshot?: Map<string, number>) {
      const changed: string[] = [];
      const next = { ...quotes };
      for (const row of rows) {
        const id = row.instrumentId;
        // A snapshot must not replace anything received after its request started.
        if (snapshot && (revisions.get(id) ?? 0) !== (snapshot.get(id) ?? 0)) continue;
        const previous = next[id];
        if (previous?.ts && row.ts && Date.parse(row.ts) < Date.parse(previous.ts)) continue;
        // Basic quote subscriptions must preserve depth/circuits fetched by a detail screen.
        const merged = { ...previous, ...row };
        if (JSON.stringify(previous) === JSON.stringify(merged)) continue;
        next[id] = merged;
        revisions.set(id, (revisions.get(id) ?? 0) + 1);
        changed.push(id);
      }
      if (!changed.length) return;
      quotes = next;
      listeners.forEach(listener => listener(changed));
    },
  };
}
