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
export class NativeFolders {
  account = "";
  list: Folder[] = [];
  private rows: Native[] = [];
  private revision = 0;
  private path() {
    return "accounts/" + encodeURIComponent(this.account) + "/folders";
  }
  close() {
    this.revision++;
    this.account = "";
    this.list = [];
    this.rows = [];
  }
  async load(account: string) {
    const version = ++this.revision;
    this.account = account;
    const rows = await api<Native[]>(this.path());
    if (this.account !== account || this.revision !== version) return;
    this.rows = rows;
    const rules = (types: string[], chats: string[]) => ({
      types: types.map((v) => names[v]).filter(Boolean),
      chats: chats.map((id) => account + ":" + id),
    });
    this.list = rows
      .filter((f) => f.id > 0)
      .map((f) => ({
        id: String(f.id),
        name: f.title,
        include: rules(f.categories || [], f.included || []),
        exclude: rules(f.exclusions || [], f.excluded || []),
      }));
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
    await api(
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
    await this.load(this.account);
  }
}
