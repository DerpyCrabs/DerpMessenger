import { HistoryCache, type CachedPage } from "./history-cache.ts";
import { ApiRequestError, api, chatPath } from "./api.ts";
import type { Message, History } from "./types";
import { compareMessages } from "./workspace/send-lifecycle.ts";

function sameOptionalJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  try {
    return JSON.stringify(a) === JSON.stringify(b);
  } catch {
    return false;
  }
}

export function sameMessage(a: Message, b: Message): boolean {
  if (a === b) return true;
  if (
    a.id !== b.id ||
    a.chatId !== b.chatId ||
    a.author !== b.author ||
    a.senderId !== b.senderId ||
    a.avatar !== b.avatar ||
    a.text !== b.text ||
    a.timestamp !== b.timestamp ||
    Boolean(a.mine) !== Boolean(b.mine) ||
    a.kind !== b.kind ||
    a.mediaUnread !== b.mediaUnread ||
    a.attachment !== b.attachment ||
    a.fileName !== b.fileName ||
    a.parent !== b.parent ||
    a.replyQuote !== b.replyQuote ||
    a.topicId !== b.topicId ||
    a.groupedId !== b.groupedId ||
    a.editedAt !== b.editedAt ||
    a.deletedAt !== b.deletedAt ||
    Boolean(a.pinned) !== Boolean(b.pinned) ||
    Boolean(a.starred) !== Boolean(b.starred) ||
    a.delivery !== b.delivery ||
    a.error !== b.error ||
    a.requestId !== b.requestId
  ) {
    return false;
  }
  return (
    sameOptionalJson(a.emojiCounts, b.emojiCounts) &&
    sameOptionalJson(a.myEmoji, b.myEmoji) &&
    sameOptionalJson(a.comments, b.comments) &&
    sameOptionalJson(a.media, b.media) &&
    sameOptionalJson(a.linkPreview, b.linkPreview) &&
    sameOptionalJson(a.poll, b.poll) &&
    sameOptionalJson(a.story, b.story) &&
    sameOptionalJson(a.forwardedFrom, b.forwardedFrom) &&
    sameOptionalJson(a.formats, b.formats) &&
    sameOptionalJson(a.botKeyboard, b.botKeyboard) &&
    sameOptionalJson(a.deletedContent, b.deletedContent) &&
    sameOptionalJson(a.raw, b.raw)
  );
}

export function reconcileMessages(
  prev: readonly Message[],
  next: Message[],
): { messages: Message[]; changed: boolean } {
  if (!prev.length && !next.length) return { messages: prev as Message[], changed: false };
  const prevById = new Map<string, Message>();
  for (const m of prev) prevById.set(m.id, m);
  let changed = prev.length !== next.length;
  const out = new Array<Message>(next.length);
  for (let i = 0; i < next.length; i++) {
    let incoming = next[i]!;
    const existing = prevById.get(incoming.id);
    // A history request can finish after a Rocket.Chat receipt for the same message.
    if (incoming.mine && incoming.raw?.unread === true && existing?.mine &&
        !existing.delivery && existing.raw && existing.raw.unread !== true) {
      incoming = { ...incoming, raw: { ...incoming.raw, unread: false } };
    }
    if (existing && sameMessage(existing, incoming)) {
      out[i] = existing;
    } else {
      out[i] = incoming;
      changed = true;
    }
    if (!changed && prev[i] !== out[i]) changed = true;
  }
  return { messages: changed ? out : (prev as Message[]), changed };
}

export function mergeMessages(messages: Message[]) {
  const byId = new Map<string, Message>();
  const indexMap = new Map<Message, number>();
  let idx = 0;
  for (const m of messages) {
    const prev = byId.get(m.id);
    if (prev && prev.parent && !m.parent) {
      const merged: Message = {
        ...m,
        parent: prev.parent,
        ...(prev.replyQuote && !m.replyQuote ? { replyQuote: prev.replyQuote } : {}),
        ...(prev.formats?.length && !m.formats?.length ? { formats: prev.formats } : {}),
      };
      byId.set(m.id, merged);
      indexMap.set(merged, idx++);
    } else {
      byId.set(m.id, m);
      indexMap.set(m, idx++);
    }
  }
  return [...byId.values()].sort((a, b) =>
    compareMessages(a, b, { indexFor: (m) => indexMap.get(m) }),
  );
}

function isAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError";
}

export class Conversation {
  id = "";
  messages: Message[] = [];
  cursor: string | null = null;
  anchor = "";
  anchorParent: string | null = null;
  newerError = "";
  loading = false;
  error = "";
  private revision = 0;
  private pages = 1;
  private render: () => void;
  private readonly cache: HistoryCache;
  private readonly fresh = new Set<string>();
  private readonly renderKeys = new Map<string, string>();
  private readonly liveRecent = new Map<string, { message: Message; seenAt: number }[]>();
  private changeVersion = 0;
  private loadingTimer?: ReturnType<typeof setTimeout>;
  private controller?: AbortController;
  showLoading = false;
  constructor(render: () => void, cache = new HistoryCache()) {
    this.cache = cache;
    this.render = render;
  }
  private abortActive() {
    this.controller?.abort();
    this.controller = undefined;
  }
  close() {
    this.abortActive();
    clearTimeout(this.loadingTimer);
    this.liveRecent.clear();
    return this.cache.close();
  }
  get hasConfirmedHead() {
    return !this.loading && !this.error && !this.anchor && this.fresh.has(this.id);
  }
  invalidate(id?: string, accountId?: string) {
    if (id) this.fresh.delete(id);
    else if (accountId) {
      for (const key of this.fresh) if (key.startsWith(accountId + ":")) this.fresh.delete(key);
    } else this.fresh.clear();
    if ((!id || this.id === id) && (!accountId || this.id.startsWith(accountId + ":")))
      this.changeVersion++;
  }
  hydrate(id: string, page: History) {
    if (!id || this.fresh.has(id)) return;
    const cached: CachedPage = {
      id,
      messages: mergeMessages(page.messages),
      cursor: page.cursor,
      savedAt: Date.now(),
    };
    this.cache.remember(cached);
    if (this.id === id && !this.anchor && !this.messages.length) {
      this.restore(cached);
    }
  }
  hasCached(id: string) {
    return Boolean(id && this.cache.peek(id));
  }
  renderKeyFor(id: string) {
    return this.renderKeys.get(id) ?? id;
  }
  bindRenderKey(id: string, requestId: string) {
    if (!id || !requestId || id.startsWith("outbox:")) return;
    this.renderKeys.set(id, "outbox:" + requestId);
    if (this.renderKeys.size > 200) {
      this.renderKeys.delete(this.renderKeys.keys().next().value!);
    }
  }
  applyDelivered(chatId: string, message: Message, requestId?: string) {
    if (requestId) this.bindRenderKey(message.id, requestId);
    const now = Date.now();
    const recent = (this.liveRecent.get(chatId) ?? []).filter(
      (entry) => now - entry.seenAt < 15_000 && entry.message.id !== message.id,
    );
    recent.push({ message, seenAt: now });
    this.liveRecent.delete(chatId);
    this.liveRecent.set(chatId, recent.slice(-20));
    if (this.liveRecent.size > 100) {
      this.liveRecent.delete(this.liveRecent.keys().next().value!);
    }
    const existing = this.cache.peek(chatId);
    if (existing) {
      const mergedCached = mergeMessages([...existing.messages, message]);
      this.cache.remember({
        ...existing,
        messages: mergedCached.length > 500 ? mergedCached.slice(-500) : mergedCached,
        savedAt: now,
      });
    }
    if (this.id === chatId && !this.anchor) {
      const merged = mergeMessages([...this.messages, message]);
      const reconciled = reconcileMessages(this.messages, merged);
      if (reconciled.changed) {
        this.messages = reconciled.messages;
        this.rememberView();
        this.render();
      }
    }
  }
  bumpThreadCount(chatId: string, parentId: string, replyTimestamp?: number) {
    if (!chatId || !parentId) return;
    const patchList = (list: Message[]) => {
      const idx = list.findIndex((m) => m.id === parentId);
      if (idx < 0) return null;
      const target = list[idx]!;
      const raw = target.raw && typeof target.raw === "object" ? target.raw : {};
      // Rocket.Chat may send the updated root (with this reply already counted)
      // immediately before it emits the reply itself.
      if (replyTimestamp && typeof raw.tlm === "string" && Date.parse(raw.tlm) >= replyTimestamp)
        return null;
      const nextCount = (typeof raw.tcount === "number" ? raw.tcount : 0) + 1;
      const updated: Message = {
        ...target,
        raw: {
          ...raw,
          tcount: nextCount,
          ...(replyTimestamp ? { tlm: new Date(replyTimestamp).toISOString() } : {}),
        },
      };
      const copy = [...list];
      copy[idx] = updated;
      return copy;
    };
    const existing = this.cache.peek(chatId);
    if (existing) {
      const patched = patchList(existing.messages);
      if (patched) {
        this.cache.remember({ ...existing, messages: patched, savedAt: Date.now() });
      }
    }
    if (this.id === chatId) {
      const patched = patchList(this.messages);
      if (patched) {
        this.messages = patched;
        this.rememberView();
        this.render();
      }
    }
  }
  revertMessage(chatId: string, message: Message) {
    const recent = (this.liveRecent.get(chatId) ?? []).filter(
      (entry) => entry.message.id !== message.id,
    );
    if (recent.length) this.liveRecent.set(chatId, recent);
    else this.liveRecent.delete(chatId);
    const existing = this.cache.peek(chatId);
    if (existing) {
      this.cache.remember({
        ...existing,
        messages: mergeMessages([...existing.messages, message]),
        savedAt: Date.now(),
      });
    }
    if (this.id === chatId && !this.anchor) {
      const merged = mergeMessages([...this.messages, message]);
      const reconciled = reconcileMessages(this.messages, merged);
      if (reconciled.changed) {
        this.messages = reconciled.messages;
        this.rememberView();
        this.render();
      }
    }
  }
  markMessagesDeleted(chatId: string, ids: Iterable<string>, tombstones?: readonly Message[]) {
    const idSet = new Set(Array.from(ids, (id) => String(id)).filter(Boolean));
    if (!chatId || !idSet.size) return;
    const tombstoneById = new Map<string, Message>();
    for (const t of tombstones ?? []) {
      if (t?.id) tombstoneById.set(String(t.id), { ...t, chatId });
    }
    const now = Date.now();
    const toTombstone = (m: Message): Message => {
      const provided = tombstoneById.get(String(m.id));
      if (provided) return provided;
      if (m.kind === "removed" || m.raw?.t === "rm") return m;
      const clean: Message = { ...m };
      delete clean.deletedContent;
      delete clean.deletedAt;
      return {
        id: m.id,
        chatId: m.chatId || chatId,
        author: m.author,
        ...(m.senderId ? { senderId: m.senderId } : {}),
        ...(m.avatar ? { avatar: m.avatar } : {}),
        mine: m.mine,
        timestamp: m.timestamp,
        ...(m.parent ? { parent: m.parent } : {}),
        ...(m.topicId ? { topicId: m.topicId } : {}),
        kind: "removed",
        text: "",
        deletedAt: now,
        deletedContent: clean,
      };
    };
    const recent = this.liveRecent.get(chatId);
    if (recent) {
      const nextRecent = recent.filter((entry) => !idSet.has(String(entry.message.id)));
      if (nextRecent.length) this.liveRecent.set(chatId, nextRecent);
      else this.liveRecent.delete(chatId);
    }
    const applyList = (list: Message[]) => {
      let changed = false;
      const seen = new Set<string>();
      const out = list.map((m) => {
        const mid = String(m.id);
        seen.add(mid);
        if (!idSet.has(mid)) return m;
        const next = toTombstone(m);
        if (next !== m) changed = true;
        return next;
      });
      for (const [mid, tomb] of tombstoneById) {
        if (!seen.has(mid)) {
          out.push(tomb);
          changed = true;
        }
      }
      return changed ? mergeMessages(out) : null;
    };
    const existing = this.cache.peek(chatId);
    if (existing) {
      const patched = applyList(existing.messages);
      if (patched) {
        const updated: CachedPage = {
          ...existing,
          messages: patched,
          savedAt: now,
        };
        void this.cache.write(chatId, { messages: patched, cursor: existing.cursor });
        this.cache.remember(updated);
      }
    }
    if (this.id === chatId) {
      const patched = applyList(this.messages);
      if (patched) {
        this.messages = patched;
        this.rememberView();
        this.render();
      }
    }
  }
  removeMessages(chatId: string, ids: Iterable<string>) {
    const idSet = new Set(Array.from(ids, (id) => String(id)).filter(Boolean));
    if (!chatId || !idSet.size) return;
    const recent = this.liveRecent.get(chatId);
    if (recent) {
      const nextRecent = recent.filter((entry) => !idSet.has(String(entry.message.id)));
      if (nextRecent.length) this.liveRecent.set(chatId, nextRecent);
      else this.liveRecent.delete(chatId);
    }
    const existing = this.cache.peek(chatId);
    if (existing) {
      const filtered = existing.messages.filter((m) => !idSet.has(String(m.id)));
      if (filtered.length !== existing.messages.length) {
        const updated: CachedPage = {
          ...existing,
          messages: filtered,
          savedAt: Date.now(),
        };
        void this.cache.write(chatId, {
          messages: filtered,
          cursor: existing.cursor,
        });
        this.cache.remember(updated);
      }
    }
    if (this.id === chatId) {
      const filtered = this.messages.filter((m) => !idSet.has(String(m.id)));
      if (filtered.length !== this.messages.length) {
        this.messages = filtered;
        this.rememberView();
        this.render();
      }
    }
  }
  select(id: string) {
    if (id === this.id) return;
    this.abortActive();
    this.revision++;
    this.id = id;
    this.anchor = "";
    this.anchorParent = null;
    this.newerError = "";
    clearTimeout(this.loadingTimer);
    this.showLoading = false;
    const cached = this.cache.peek(id);
    this.messages = cached?.messages ?? [];
    this.cursor = cached?.cursor ?? null;
    this.pages = cached?.pages ?? 1;
    this.error = "";
    this.loading = !!id && !cached;
    if (!id) return;
    if (!cached) {
      this.loadingTimer = setTimeout(() => {
        if (this.id === id && this.loading) {
          this.showLoading = true;
          this.render();
        }
      }, 300);
    }
    if (cached && this.fresh.has(id)) return;
    void this.reload();
  }
  private restore(page: CachedPage) {
    this.cache.remember(page);
    this.messages = page.messages;
    this.cursor = page.cursor;
    this.pages = page.pages ?? 1;
    this.loading = this.showLoading = false;
    clearTimeout(this.loadingTimer);
    this.render();
  }
  retain(ids: Set<string>) {
    if (this.id && !ids.has(this.id)) this.select("");
    for (const id of this.fresh) if (!ids.has(id)) this.fresh.delete(id);
    for (const id of this.liveRecent.keys()) if (!ids.has(id)) this.liveRecent.delete(id);
    return this.cache.retain(ids);
  }
  private rememberView() {
    if (this.anchor || this.messages.length > 500) return;
    this.cache.remember({
      id: this.id,
      messages: this.messages,
      cursor: this.cursor,
      pages: this.pages,
      savedAt: Date.now(),
    });
  }
  private failed(error: unknown) {
    if (isAbortError(error)) return;
    this.error = error instanceof Error ? error.message : String(error);
    if (!(error instanceof ApiRequestError) || ![401, 403, 404].includes(error.status)) return;
    this.messages = [];
    this.cursor = null;
    this.fresh.delete(this.id);
    void this.cache.remove(this.id);
  }
  async around(mid: string) {
    this.anchor = mid;
    this.anchorParent = null;
    this.newerError = "";
    this.pages = 1;
    this.loading = true;
    await this.reload(true);
    return { anchorParent: this.anchorParent };
  }
  async latest() {
    this.anchor = "";
    this.anchorParent = null;
    this.newerError = "";
    this.pages = 1;
    await this.reload();
  }
  async reload(openingAnchor = false) {
    if (!this.id || (this.anchor && this.loading && !openingAnchor)) return;
    this.abortActive();
    const controller = new AbortController();
    this.controller = controller;
    const version = ++this.revision;
    const wasFresh = this.fresh.has(this.id);
    if (!this.anchor) {
      this.fresh.delete(this.id);
      this.anchorParent = null;
    }
    const changeVersion = this.changeVersion;
    let offline = false;
    let newest: History | undefined;
    let cursor: string | null = null;
    let anchorParent: string | null = null;
    let staleInvalidation = false;
    let shouldRender = false;
    const hadError = Boolean(this.error);
    const wasLoading = this.loading || this.showLoading;
    const all: Message[] = [];
    try {
      for (let i = 0; i < this.pages; i++) {
        const query = new URLSearchParams({ count: "50" });
        if (cursor) query.set("cursor", cursor);
        const path = i === 0 && this.anchor
          ? "/messages/" + encodeURIComponent(this.anchor) + "/around?"
          : "/messages?";
        const page: History = await api(
          chatPath(this.id, path + query),
          "GET",
          undefined,
          controller.signal,
        );
        if (version !== this.revision) return;
        if (i === 0 && !this.anchor) newest = page;
        if (i === 0 && this.anchor) {
          anchorParent = page.anchorParent ?? null;
          // Telegram returns only messages for around. Its history cursor is the
          // oldest message ID. Rocket.Chat supplies its own opaque cursor or null.
          const ordered = mergeMessages(page.messages);
          const first = ordered[0]?.id;
          if (page.cursor === undefined && first && /^\d+$/.test(first)) page.cursor = first;
          // A background refresh of the original window must retain pages read
          // toward the present, without carrying them into a different search.
          if (!openingAnchor) {
            const lastId = ordered.at(-1)?.id;
            const end = this.messages.findIndex(m => m.id === lastId);
            if (end >= 0) all.push(...this.messages.slice(end + 1));
          }
        }
        offline ||= !!page.offline;
        all.push(...page.messages);
        if (!page.cursor || page.cursor === cursor) {
          cursor = null;
          break;
        }
        cursor = page.cursor;
      }
      if (changeVersion !== this.changeVersion) {
        staleInvalidation = true;
        return;
      }
      if (offline) {
        this.fresh.delete(this.id);
        if (!this.anchor && this.cache.peek(this.id)) {
          shouldRender = true;
          return;
        }
      }
      const now = Date.now();
      const loadedById = new Map(all.map((m) => [m.id, m]));
      const pendingRecent = !this.anchor
        ? (this.liveRecent.get(this.id) ?? []).filter((entry) => {
            if (now - entry.seenAt >= 15_000) return false;
            const loaded = loadedById.get(entry.message.id);
            if (!loaded) return true;
            return (entry.message.editedAt ?? 0) > (loaded.editedAt ?? 0);
          })
        : [];
      if (pendingRecent.length) this.liveRecent.set(this.id, pendingRecent);
      else this.liveRecent.delete(this.id);
      const merged = mergeMessages([...all, ...pendingRecent.map((e) => e.message)]);
      const reconciled = reconcileMessages(this.messages, merged);
      const prevCursor = this.cursor;
      const prevAnchor = this.anchor;
      const prevAnchorParent = this.anchorParent;
      this.messages = reconciled.messages;
      this.cursor = cursor;
      this.anchorParent = anchorParent;
      if (this.anchor && !offline) {
        const cachedTailId = this.cache.peek(this.id)?.messages.at(-1)?.id;
        if (wasFresh && cachedTailId && this.messages.some((m) => m.id === cachedTailId)) {
          this.anchor = "";
          this.pages = Math.max(this.pages, Math.ceil(this.messages.length / 50));
          newest = { messages: this.messages, cursor };
        }
      }
      if (newest && !offline) {
        this.fresh.add(this.id);
        void this.cache.write(this.id, {
          messages: mergeMessages([...newest.messages, ...pendingRecent.map((e) => e.message)]),
          cursor: newest.cursor,
        });
        this.rememberView();
      }
      this.error = "";
      shouldRender =
        reconciled.changed ||
        prevCursor !== this.cursor ||
        prevAnchor !== this.anchor ||
        prevAnchorParent !== this.anchorParent ||
        wasFresh !== this.fresh.has(this.id) ||
        hadError ||
        wasLoading;
    } catch (e) {
      if (version === this.revision) {
        this.failed(e);
        shouldRender = true;
      }
    } finally {
      if (this.controller === controller) this.controller = undefined;
      if (version === this.revision) {
        clearTimeout(this.loadingTimer);
        this.showLoading = this.loading = false;
        if (shouldRender) this.render();
        if (staleInvalidation) void this.reload(openingAnchor);
      }
    }
  }
  older() {
    return this.extend("older");
  }
  newer() {
    return this.extend("newer");
  }
  private async extend(direction: "older" | "newer") {
    const forward = direction === "newer";
    const boundary = this.messages.at(-1);
    const cursor = forward ? boundary?.id : this.cursor;
    if (!cursor || this.loading || (forward && !this.anchor)) return;
    this.abortActive();
    const controller = new AbortController();
    this.controller = controller;
    this.loading = true;
    if (forward) this.newerError = "";
    const version = ++this.revision;
    this.render();
    try {
      const page: History = await api(
        chatPath(
          this.id,
          forward
            ? "/messages/" + encodeURIComponent(cursor) + "/around?count=100"
            : "/messages?" + new URLSearchParams({ count: "50", cursor }),
        ),
        "GET",
        undefined,
        controller.signal,
      );
      if (version !== this.revision) return;
      if (forward && boundary) {
        // Around is centered on the last rendered message. Append only the
        // newer half, leaving the older cursor and existing rows untouched.
        const rows = mergeMessages(page.messages);
        const edge = rows.findIndex(m => m.id === cursor);
        const next = edge >= 0
          ? rows.slice(edge + 1)
          : rows.filter(m => compareMessages(m, boundary) > 0);
        let head = this.fresh.has(this.id) ? this.cache.peek(this.id)?.messages : undefined;
        if (!head || !next.length) {
          const latest = await api<History>(
            chatPath(this.id, "/messages?count=50"), "GET", undefined, controller.signal,
          );
          if (version !== this.revision) return;
          if (!latest.offline) {
            head = mergeMessages(latest.messages);
            this.cache.remember({ ...latest, messages: head, id: this.id, savedAt: Date.now() });
            this.fresh.add(this.id);
          }
        }
        const merged = mergeMessages([...this.messages, ...next]);
        const ids = new Set(merged.map(m => m.id));
        const overlap = head?.findIndex(m => ids.has(m.id)) ?? -1;
        if (head && overlap >= 0) {
          this.messages = mergeMessages([...merged, ...head.slice(overlap)]);
          this.anchor = "";
          this.anchorParent = null;
          this.pages = Math.max(this.pages, Math.ceil(this.messages.length / 50));
        } else {
          this.messages = merged;
          if (!next.length) throw new Error("Could not load newer messages.");
        }
      } else {
        this.messages = mergeMessages([...page.messages, ...this.messages]);
        this.cursor = page.cursor === cursor ? null : page.cursor;
        this.pages++;
      }
      this.rememberView();
      this.error = "";
    } catch (e) {
      if (version === this.revision) {
        this.failed(e);
        if (forward && this.messages.length) {
          this.newerError = this.error;
          this.error = "";
        }
      }
    } finally {
      if (this.controller === controller) this.controller = undefined;
      if (version === this.revision) {
        clearTimeout(this.loadingTimer);
        this.showLoading = this.loading = false;
        this.render();
      }
    }
  }
}
