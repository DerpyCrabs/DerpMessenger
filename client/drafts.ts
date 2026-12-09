import { ChatResource } from "./chat-resource.ts";
import { api, chatPath } from "./api.ts";

import { shiftFormats } from "../telegram/src/ui/composer/mentions.ts";
export type Mention = { peerId: string; offset: number; length: number };
type Content = { text: string; mentions?: Mention[] };
type Draft = Content & { thread: string; editing: string };
type Save = {
  value: Content;
  revision: number;
  writing: boolean;
  controller?: AbortController;
  timer?: ReturnType<typeof setTimeout>;
};

export class Drafts {
  readonly reads = new ChatResource<void>();
  private values = new Map<string, Content>();
  private changed = new Map<string, number>();
  private writes = new Map<string, Save>();
  private failedClears = new Set<string>();
  private revision = 0;
  private readonly request: typeof api;
  private readonly report: (error: unknown) => void;
  constructor(request = api, report: (error: unknown) => void = () => {}) {
    this.request = request;
    this.report = report;
  }
  get(key: string) {
    return this.values.get(key)?.text;
  }
  mentions(key: string) {
    return this.values.get(key)?.mentions ?? [];
  }
  load(chat: string) {
    const pending: Promise<void> = this.reads.read(chat, () =>
      this.restore(chat, () => this.reads.current(chat, pending)),
    );
    return pending;
  }
  captureRevision() {
    return this.revision;
  }
  hydrate(chat: string, rows: Draft[], expectedRevision = this.revision) {
    this.applyRows(chat, rows, expectedRevision);
    this.reads.read(chat, () => Promise.resolve());
  }
  private applyRows(chat: string, rows: Draft[], revision: number) {
    const next = new Map(
      rows.map((r) => [
        JSON.stringify([chat, r.thread, r.editing]),
        { text: r.text, mentions: r.mentions },
      ]),
    );
    for (const key of new Set([...next.keys(), ...this.values.keys()])) {
      if (
        JSON.parse(key)[0] !== chat ||
        (this.changed.get(key) ?? 0) > revision ||
        this.writes.has(key) ||
        this.failedClears.has(key)
      )
        continue;
      const value = next.get(key);
      if (value !== undefined) this.values.set(key, value);
      else this.values.delete(key);
    }
  }
  private async restore(chat: string, current: () => boolean) {
    const revision = this.revision;
    const rows = await this.request<Draft[]>(chatPath(chat, "/drafts"));
    if (!current()) return;
    this.applyRows(chat, rows, revision);
  }
  set(key: string, text: string, entities?: Mention[]) {
    const prev = this.values.get(key);
    if (prev?.text === text && entities === undefined) return;
    const mentions = entities ?? shiftFormats(prev?.mentions ?? [], prev?.text ?? "", text);
    if (prev?.text === text && JSON.stringify(prev.mentions ?? []) === JSON.stringify(mentions))
      return;
    const value = mentions.length
      ? { text, mentions: [...mentions].sort((a, b) => a.offset - b.offset) }
      : { text };
    if (text) {
      this.failedClears.delete(key);
      this.values.set(key, value);
    } else this.values.delete(key);
    const revision = ++this.revision;
    this.changed.delete(key);
    this.changed.set(key, revision);
    if (this.changed.size > 400) {
      this.changed.delete(this.changed.keys().next().value!);
    }
    const write = this.writes.get(key) ?? { value, revision, writing: false };
    Object.assign(write, { value, revision });
    this.writes.set(key, write);
    clearTimeout(write.timer);
    write.timer = setTimeout(() => void this.flush(key), 750);
  }
  discard(chat: string) {
    this.reads.invalidate(chat);
    for (const key of new Set([...this.values.keys(), ...this.changed.keys(), ...this.writes.keys()])) {
      if (JSON.parse(key)[0] !== chat) continue;
      const write = this.writes.get(key);
      clearTimeout(write?.timer);
      write?.controller?.abort();
      this.writes.delete(key);
      this.failedClears.delete(key);
      this.changed.delete(key);
      this.values.delete(key);
    }
  }
  delete(key: string) {
    this.set(key, "");
  }
  async flush(key: string) {
    const write = this.writes.get(key);
    if (!write || write.writing) return;
    clearTimeout(write.timer);
    write.writing = true;
    write.controller = new AbortController();
    const [chat, thread, editing] = JSON.parse(key);
    const revision = write.revision;
    try {
      await this.request(chatPath(chat, "/drafts"), "PUT", { thread, editing, ...write.value }, write.controller.signal);
      if (this.writes.get(key) === write && write.revision === revision) {
        this.writes.delete(key);
        this.failedClears.delete(key);
      }
    } catch (error) {
      if (this.writes.get(key) === write) {
        if (write.revision === revision) {
          this.writes.delete(key);
          if (!write.value.text) this.failedClears.add(key);
        }
        this.report(error);
      }
    } finally {
      write.writing = false;
      if (this.writes.get(key) === write && write.revision !== revision) await this.flush(key);
    }
  }
  async retryPendingClears() {
    for (const key of [...this.failedClears]) {
      if (this.values.has(key) || this.writes.has(key)) {
        this.failedClears.delete(key);
        continue;
      }
      const [chat, thread, editing] = JSON.parse(key);
      try {
        await this.request(chatPath(chat, "/drafts"), "PUT", { thread, editing, text: "" });
        this.failedClears.delete(key);
      } catch {
        /* Will retry again on next reconnect. */
      }
    }
  }
  flushAll() {
    return Promise.all([...this.writes.keys()].map((key) => this.flush(key)));
  }
}
