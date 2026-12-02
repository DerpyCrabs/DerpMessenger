import type { History } from "./types";

// In-memory LRU cache for recent conversation heads.
// Local SQLite on the server is the single durable source of truth across reloads/tabs.
export interface CachedPage extends History {
  pages?: number;
  id: string;
  savedAt: number;
}

export class HistoryCache {
  private memory = new Map<string, CachedPage>();
  private allowed?: Set<string>;
  private readonly maxEntries: number;
  constructor(_name = "derp-messenger-history", maxEntries = 100) {
    this.maxEntries = maxEntries;
  }

  async close() {
    this.memory.clear();
  }

  remember(page: CachedPage) {
    if (this.allowed && !this.allowed.has(page.id)) return;
    this.memory.delete(page.id);
    this.memory.set(page.id, page);
    if (this.memory.size > this.maxEntries) {
      this.memory.delete(this.memory.keys().next().value!);
    }
  }

  peek(id: string) {
    const page = this.memory.get(id);
    if (page) this.remember(page);
    return page;
  }

  async read(id: string) {
    if (this.allowed && !this.allowed.has(id)) return;
    return this.peek(id);
  }

  async write(id: string, history: History) {
    if (this.allowed && !this.allowed.has(id)) return;
    const page: CachedPage = { id, ...history, savedAt: Date.now() };
    this.remember(page);
  }

  async remove(id: string) {
    this.memory.delete(id);
  }

  async retain(ids: Set<string>) {
    if (this.allowed?.size === ids.size && [...ids].every((id) => this.allowed!.has(id))) return;
    this.allowed = ids;
    for (const id of this.memory.keys()) if (!ids.has(id)) this.memory.delete(id);
  }
}
