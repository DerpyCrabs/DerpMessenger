import { api } from "./api.ts";
import type { Folder } from "./types";
type Native = {
  id: number;
  title: string;
  emoticon?: string;
  color?: number;
  shared?: boolean;
  categories: string[];
  exclusions: string[];
  pinned: string[];
  included: string[];
  excluded: string[];
};
const names: Record<string, string> = {
  contacts: "Contacts",
  nonContacts: "Non-contacts",
  groups: "Groups",
  broadcasts: "Channels",
  bots: "Bots",
  excludeMuted: "Muted",
  excludeRead: "Read",
  excludeArchived: "Archived",
};
const keys = Object.fromEntries(Object.entries(names).map(([k, v]) => [v, k]));
const CACHE_TTL_MS = 5 * 60_000;
type CachedFolders = { rows: Native[]; list: Folder[]; fetchedAt: number };
export class NativeFolders {
  account = "";
  list: Folder[] = [];
  private rows: Native[] = [];
  private revision = 0;
  private cache = new Map<string, CachedFolders>();
  private inFlight = new Map<string, Promise<void>>();
  private readonly request: typeof api;
  constructor(request: typeof api = api) {
    this.request = request;
  }
  private path(account = this.account) {
    return "accounts/" + encodeURIComponent(account) + "/folders";
  }
  private toFolders(account: string, rows: Native[]): Folder[] {
    const rules = (types: string[], chats: string[]) => ({
      types: types.map((v) => names[v]).filter(Boolean),
      chats: chats.map((id) => account + ":" + id),
    });
    return rows
      .filter((f) => f.id > 0)
      .map((f) => ({
        id: String(f.id),
        name: f.title,
        include: rules(f.categories || [], f.included || []),
        exclude: rules(f.exclusions || [], f.excluded || []),
      }));
  }
  invalidate(account?: string) {
    if (account === undefined) {
      this.cache.clear();
      this.inFlight.clear();
    } else {
      this.cache.delete(account);
      this.inFlight.delete(account);
    }
  }
  close() {
    this.revision++;
    this.account = "";
    this.list = [];
    this.rows = [];
  }
  async load(account: string, options?: { force?: boolean }) {
    const version = ++this.revision;
    this.account = account;
    const force = Boolean(options?.force);
    if (!force) {
      const cached = this.cache.get(account);
      if (cached && Date.now() - cached.fetchedAt < CACHE_TTL_MS) {
        this.rows = cached.rows;
        this.list = cached.list;
        return;
      }
      const existing = this.inFlight.get(account);
      if (existing) {
        await existing;
        if (this.account === account) {
          const fresh = this.cache.get(account);
          if (fresh) {
            this.rows = fresh.rows;
            this.list = fresh.list;
          }
        }
        return;
      }
    }
    let pending!: Promise<void>;
    pending = (async () => {
      const rows = await this.request<Native[]>(this.path(account));
      const entry: CachedFolders = {
        rows,
        list: this.toFolders(account, rows),
        fetchedAt: Date.now(),
      };
      if (this.inFlight.get(account) !== pending) return;
      this.cache.set(account, entry);
      if (this.account === account) {
        this.rows = entry.rows;
        this.list = entry.list;
      }
    })();
    this.inFlight.set(account, pending);
    try {
      await pending;
    } finally {
      if (this.inFlight.get(account) === pending) this.inFlight.delete(account);
    }
    if (this.account !== account || this.revision !== version) return;
    const fresh = this.cache.get(account);
    if (fresh) {
      this.rows = fresh.rows;
      this.list = fresh.list;
    }
  }
  rail() {
    return this.list.map((f) => {
      const pinned = this.rows.find((r) => String(r.id) === f.id)?.pinned || [];
      return {
        ...f,
        id: "telegram-folder:" + f.id,
        include: {
          ...f.include,
          chats: [...new Set([...f.include.chats, ...pinned.map((id) => this.account + ":" + id)])],
        },
      };
    });
  }
  async change(folder: Folder, remove = false) {
    const id = folder.id ? Number(folder.id) : Math.max(1, ...this.rows.map((r) => r.id)) + 1;
    const old = this.rows.find((r) => r.id === id);
    const peers = (values: string[]) => values.map((v) => v.slice(this.account.length + 1));
    await this.request(
      this.path(),
      "POST",
      remove
        ? { action: "delete", id }
        : {
            action: "save",
            folder: {
              id,
              title: folder.name.trim(),
              emoticon: old?.emoticon,
              color: old?.color,
              shared: !!old?.shared,
              pinned: old?.pinned || [],
              categories: folder.include.types.map((v) => keys[v]),
              exclusions: folder.exclude.types.map((v) => keys[v]),
              included: peers(folder.include.chats),
              excluded: peers(folder.exclude.chats),
            },
          },
    );
    this.invalidate(this.account);
    await this.load(this.account, { force: true });
  }
}
