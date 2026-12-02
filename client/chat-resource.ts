// A pending read belongs to its entry. Invalidating a chat also detaches any
// in-flight read, so a late completion cannot repopulate a newer entry.
type Entry<T> = { value: Promise<T>; result?: { value: T } };
export class ChatResource<T> {
  private entries = new Map<string, Entry<T>>();
  private readonly capacity = 100;
  read(id: string, fetch: () => Promise<T>): Promise<T> {
    const prior = this.entries.get(id);
    if (prior) {
      this.entries.delete(id);
      this.entries.set(id, prior);
      return prior.value;
    }
    if (this.entries.size >= this.capacity) this.entries.delete(this.entries.keys().next().value!);
    const value = fetch();
    const entry: Entry<T> = { value };
    this.entries.set(id, entry);
    void value.then(result => { entry.result = { value: result }; }, () => {
      if (this.current(id, value)) this.entries.delete(id);
    });
    return value;
  }
  peek(id: string) {
    const entry = this.entries.get(id);
    return entry?.result;
  }
  current(id: string, value: Promise<T>) {
    return this.entries.get(id)?.value === value;
  }
  invalidateAccount(id: string) {
    for (const key of this.entries.keys()) {
      if (key.startsWith(id + ":")) this.entries.delete(key);
    }
  }
  invalidate(id?: string) {
    if (id === undefined) this.entries.clear();
    else this.entries.delete(id);
  }
}
