export class MemoCache<T> {
  private readonly values = new Map<string, T>();
  getOrCreate(key: string, factory: () => T): T {
    const cached = this.values.get(key);
    if (cached) return cached;
    const value = factory(); this.values.set(key, value); return value;
  }
}
