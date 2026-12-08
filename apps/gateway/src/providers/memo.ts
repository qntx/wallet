/** A tiny bounded expiring per-isolate memo: the process-local negative cache a route owns. */
export type Memo<V> = {
  readonly get: (key: string) => V | undefined;
  readonly set: (key: string, value: V) => void;
};

/**
 * Insertion-ordered bounded entries expiring at `until <= now()`. `set` refreshes both position and
 * expiry; beyond `maxEntries` the oldest entries leave first, so memory stays bounded by the
 * caller's explicit limit rather than by upstream behaviour.
 */
export function memo<V>(maxEntries: number, ttlMs: number, now: () => number): Memo<V> {
  const entries = new Map<string, { readonly value: V; readonly until: number }>();
  return {
    get: (key) => {
      const entry = entries.get(key);
      if (entry === undefined) {
        return undefined;
      }
      if (entry.until <= now()) {
        entries.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set: (key, value) => {
      entries.delete(key);
      entries.set(key, { value, until: now() + ttlMs });
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        entries.delete(oldest);
      }
    },
  };
}
