// Keep catalog pages in the session that owns their Telegram document references.
// Only successful responses live past the request. A late reply cannot refill a cleared cache.
export class ExpressionCache<T> {
  private pages = new Map<string, { value: T; expires: number }>();
  private pending = new Map<string, Promise<T>>();

  constructor(private limit: number, private ttl: number) {}

  peek(key: string) {
    const page = this.pages.get(key);
    if (!page) return;
    this.pages.delete(key);
    if (page.expires <= Date.now()) return;
    this.pages.set(key, page);
    return page.value;
  }

  read(key: string, fetchPage: () => Promise<T>): Promise<T> {
    const cached = this.peek(key);
    if (cached !== undefined) return Promise.resolve(cached);
    const flight = this.pending.get(key);
    if (flight) return flight;
    const request = fetchPage().then(value => {
      if (this.pending.get(key) === request) {
        this.pages.set(key, { value, expires: Date.now() + this.ttl });
        if (this.pages.size > this.limit) this.pages.delete(this.pages.keys().next().value!);
      }
      return value;
    }).finally(() => {
      if (this.pending.get(key) === request) this.pending.delete(key);
    });
    this.pending.set(key, request);
    return request;
  }

  forget(key: string) {
    this.pending.delete(key);
    this.pages.delete(key);
  }

  clear() {
    this.pages.clear();
    this.pending.clear();
  }
}
