/**
 * Counts consecutive failures per key (a host), so that one missed poll on a
 * bad network does not throw away what was last known about it.
 */
export class FailureCounter {
  private readonly counts = new Map<string, number>();

  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  /** Records a failure. True once the limit is reached: stop trusting old data. */
  failed(key: string): boolean {
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    return count >= this.limit;
  }

  succeeded(key: string) {
    this.counts.delete(key);
  }

  /** The last attempt failed, so what is shown for this key may be out of date. */
  stale(key: string): boolean {
    return this.counts.has(key);
  }
}
