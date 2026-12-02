import {queueBody, sendBody} from "./message-body.mjs";
import {serverUrl} from "./rocket/index.ts";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import { accountKey, ApiError, publicChatId, splitChatId,decodeChatPatch } from "./store.mjs";
import { createOutbox } from "./outbox.mjs";
import { connectRocket } from "./rocket-provider.mjs";
import { noopLogger } from "./logger.mjs";
import {
  evaluateNotificationDetailed,
  isChatEffectivelyMuted,
  resolveEffectivePolicy,
} from "./notifications.mjs";

const UUID_RE = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

const telegramAccountMutations = new Set([
  "create-chat", "join-invite", "join-folder-invite", "join-folder-updates", "export-folder-link", "delete-folder-link",
  "set-privacy", "session-ttl", "terminate-session", "rename-saved-tag", "tag-saved-message", "pin-saved-dialog",
  "install-sticker-pack", "favorite-sticker",
]);
const telegramChatMutations = new Set([
  "upgrade", "mute", "pin-dialog", "archive", "read-notifications", "read-contents", "stop-live-draft",
  "send-contact", "forward-many", "set-contact", "delete-contact", "block", "edit-member", "chat-setting",
  "create-invite", "edit-invite", "revoke-invite", "delete-invite", "resolve-join-request", "resolve-all-join-requests",
  "send-sticker", "create-poll",
]);
const decodeLogin = Schema.decodeUnknownSync(Schema.Struct({
  url: Schema.optionalKey(Schema.String),
  username: Schema.Trim.check(Schema.isMinLength(1)),
  password: Schema.String.check(Schema.isMinLength(1)),
}), { onExcessProperty: "error" });
export function createWorkspace(
  store,
  {
    directory,
    rocketUrl,
    telegram,
    notifier,
    logger,
    keepAlive = false,
    streamRetryMs = 2000,
    snapshotSoftTimeoutMs = 3500,
    connect,
    rocketLogin = async (url, user, password) => {
      const { RocketClient } = await import("./rocket/index.ts");
      return (await RocketClient.login(url, user, password)).session;
    },
  } = {},
) {
  const rootLog = logger ?? noopLogger();
  const log = rootLog.child("workspace");
  const notifLog = rootLog.child("notifications");
  const connectAccount =
    connect ??
    ((account) =>
      account.source === "Rocket.Chat"
        ? connectRocket(account, { logger: rootLog, store })
        : telegram.connect(account));
  const pendingReads = new Map();
  const dedupedCachedRead = (accountId, scope, key, ttlMs, loader) => {
    const cached = store.cachedValue?.(accountId, scope, key);
    if (cached !== undefined) return Promise.resolve(cached);
    const flightKey = `${accountId}\0${scope}\0${key}`;
    let pending = pendingReads.get(flightKey);
    if (!pending) {
      pending = Promise.resolve()
        .then(loader)
        .then((val) => {
          if (!closed && val !== undefined) {
            try {
              store.cacheValue?.(accountId, scope, key, val, ttlMs);
            } catch {}
          }
          return val;
        })
        .finally(() => {
          if (pendingReads.get(flightKey) === pending) pendingReads.delete(flightKey);
        });
      pendingReads.set(flightKey, pending);
    }
    return pending;
  };
  const upsertCachedHistory = (accountId, rid, incomingMessages, source) => {
    if (closed || !Array.isArray(incomingMessages) || !incomingMessages.length) return;
    const pageKey = JSON.stringify([50, null]);
    const scope = "history:" + rid;
    const existing = store.cached(accountId, scope, pageKey);
    if (!existing || !Array.isArray(existing.messages)) return;
    const byId = new Map(existing.messages.map((m) => [String(m.id), m]));
    let changed = false;
    for (const msg of incomingMessages) {
      if (!msg?.id) continue;
      // In Rocket.Chat, thread-only replies (parent set, no tshow) don't belong in the main room timeline
      // unless they match an existing message already in the cached page.
      if (source === "Rocket.Chat" && msg.parent && !byId.has(String(msg.id))) continue;
      byId.set(String(msg.id), msg);
      changed = true;
    }
    if (!changed) return;
    const merged = [...byId.values()]
      .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
      .slice(-50);
    store.cache(accountId, scope, pageKey, { ...existing, messages: merged });
  };
  const events = new EventEmitter();
  events.setMaxListeners(0);
  const clients = new Map();
  const streams = new Map();
  const retryTimers = new Map();
  const streamBackoff = new Map();
  const pendingRooms = new Map();
  const roomRateLimits = new Map();
  const roomsGen = new Map();
  const liveRoomPatches = new Map(); // accountId -> Map<rid, { timestamp, summary?, lastMessage?, expiresAt }>
  const roomTime = (room) => new Date(room.timestamp ?? 0).getTime() || 0;
  const recordLiveRoomPatch = (accountId, rid, liveMsg, { isThreadReply = false } = {}) => {
    if (!accountId || !rid || !liveMsg) return;
    const ts = Number(liveMsg.timestamp) || Date.now();
    let perAccount = liveRoomPatches.get(accountId);
    if (!perAccount) {
      perAccount = new Map();
      liveRoomPatches.set(accountId, perAccount);
    }
    const existing = perAccount.get(rid);
    if (existing && existing.timestamp > ts) return;
    const summary = !isThreadReply
      ? liveMsg.text || liveMsg.fileName || liveMsg.kind || undefined
      : undefined;
    const lastMessage = !isThreadReply
      ? {
          id: String(liveMsg.id),
          mine: Boolean(liveMsg.mine),
          timestamp: ts,
          ...(typeof liveMsg.raw?.unread === "boolean" ? { raw: { unread: liveMsg.raw.unread } } : {}),
        }
      : undefined;
    perAccount.set(rid, {
      timestamp: ts,
      summary: summary ?? existing?.summary,
      lastMessage: lastMessage ?? existing?.lastMessage,
      expiresAt: Date.now() + 30_000,
    });
    roomsGen.set(accountId, (roomsGen.get(accountId) ?? 0) + 1);
    const cachedRooms = store.cached(accountId, "rooms");
    if (Array.isArray(cachedRooms) && cachedRooms.length) {
      let updated = false;
      const nextRooms = cachedRooms.map((r) => {
        if (r.id !== rid) return r;
        if (roomTime(r) > ts) return r;
        updated = true;
        return {
          ...r,
          timestamp: ts,
          ...(summary !== undefined ? { summary } : {}),
          ...(lastMessage !== undefined ? { lastMessage } : {}),
        };
      });
      if (updated) store.cache(accountId, "rooms", "", nextRooms);
    }
  };
  const mergeLiveRoomPatches = (accountId, rooms, { consume = false } = {}) => {
    const perAccount = liveRoomPatches.get(accountId);
    if (!perAccount?.size || !Array.isArray(rooms)) return rooms;
    const now = Date.now();
    let changed = false;
    const merged = rooms.map((r) => {
      const patch = perAccount.get(r.id);
      if (!patch) return r;
      if (patch.expiresAt <= now) {
        perAccount.delete(r.id);
        return r;
      }
      const rTime = roomTime(r);
      if (rTime >= patch.timestamp) {
        if (consume) perAccount.delete(r.id);
        return r;
      }
      changed = true;
      return {
        ...r,
        timestamp: patch.timestamp,
        ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
        ...(patch.lastMessage !== undefined ? { lastMessage: patch.lastMessage } : {}),
      };
    });
    if (!perAccount.size) liveRoomPatches.delete(accountId);
    return changed ? merged : rooms;
  };
  const transient = (error) => [408, 425, 429, 502, 503, 504].includes(error.status);
  const clientRevision = new Map();
  const bump = (id) => clientRevision.set(id, (clientRevision.get(id) ?? 0) + 1);
  let activeChatState = { chatId: null, updatedAt: 0 };
  const isActivelyViewing = (chatId) =>
    Boolean(
      chatId &&
        activeChatState.chatId === chatId &&
        Date.now() - activeChatState.updatedAt < 90_000,
    );
  let closed = false;
  notifier?.setLogger?.((entry) => {
    notifLog.info("decision", {
      action: entry.action,
      reason: entry.reason,
      chatId: entry.chatId,
      chatName: entry.chatName,
      messageId: entry.messageId,
      author: entry.author,
      source: entry.source,
      ...(entry.aiReason ? { aiReason: entry.aiReason } : {}),
    });
    if (!closed) {
      try {
        store.logNotification(entry);
      } catch {}
    }
  });
  let syncing = Boolean(keepAlive);
  function shouldWatch() {
    return !closed && (syncing || events.listenerCount("change") > 0);
  }
  function publish(kind, chatId, extra) {
    if (!closed) events.emit("change", { kind, ...(chatId && { chatId }), ...extra });
  }
  function provider(id) {
    if (!clients.has(id)) {
      const account = store.account(id);
      const startedAt = Date.now();
      log.info("provider.connect", { accountId: id, source: account.source, name: account.name });
      const pending = Promise.resolve()
        .then(() => connectAccount(account, { directory }))
        .then((client) => {
          log.debug("provider.connected", {
            accountId: id,
            source: account.source,
            ms: Date.now() - startedAt,
          });
          return client;
        })
        .catch((error) => {
          if (clients.get(id) === pending) clients.delete(id);
          log.error("provider.connect_error", {
            accountId: id,
            source: account.source,
            ms: Date.now() - startedAt,
            error,
          });
          throw error;
        });
      clients.set(id, pending);
    }
    return clients.get(id);
  }
  function clearRetry(id) {
    const timer = retryTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      retryTimers.delete(id);
    }
  }
  function stop(id) {
    clearRetry(id);
    streamBackoff.delete(id);
    if (streams.has(id)) {
      log.info("watch.stop", { accountId: id });
      streams.get(id)?.controller.abort();
      streams.delete(id);
    }
  }
  function ensureAccountWatch(account) {
    if (!shouldWatch()) return;
    const known = store.cached(account.id, "rooms");
    if (known)
      void provider(account.id)
        .then((client) =>
          watch(
            account,
            client,
            known.map((r) => r.id),
          ),
        )
        .catch((error) => {
          log.warn("watch.init_error", { accountId: account.id, source: account.source, error });
          scheduleWatchRetry(account);
        });
    else
      void workspace.rooms(account).catch((error) => {
        log.warn("watch.rooms_error", { accountId: account.id, source: account.source, error });
        scheduleWatchRetry(account);
      });
  }
  function scheduleWatchRetry(account) {
    if (!shouldWatch() || retryTimers.has(account.id)) return;
    const delay = streamBackoff.get(account.id) ?? streamRetryMs;
    streamBackoff.set(account.id, Math.min(delay * 2, Math.max(streamRetryMs, 30000)));
    log.warn("watch.retry_scheduled", { accountId: account.id, source: account.source, delayMs: delay });
    const retry = setTimeout(() => {
      retryTimers.delete(account.id);
      if (!shouldWatch()) return;
      const current = store.accounts().find((a) => a.id === account.id);
      if (!current) return;
      publish("workspace", undefined, { accountId: account.id });
      ensureAccountWatch(current);
    }, delay);
    retry.unref();
    retryTimers.set(account.id, retry);
  }
  function watch(account, client, ids) {
    if (!shouldWatch() || !client.updates) return;
    const revision = JSON.stringify([...ids].sort());
    if (streams.get(account.id)?.revision === revision) return;
    clearRetry(account.id);
    streams.get(account.id)?.controller.abort();
    streams.delete(account.id);
    const controller = new AbortController();
    streams.set(account.id, { revision, controller });
    log.info("watch.start", { accountId: account.id, source: account.source, roomCount: ids.length });
    Promise.resolve()
      .then(() =>
        client.updates(
          ids,
          (event) => {
            if (controller.signal.aborted) return;
            streamBackoff.delete(account.id);
            if (event.type === "activity") {
              if (account.source === "Rocket.Chat" && event.name === account.name) return;
              events.emit("change", {
                kind: "activity", chatId: publicChatId(account.id, event.roomId),
                senderId: event.senderId, name: event.name, activities: event.activities,
                threadId: event.threadId,
              });
              return;
            }
            if (event.type === "resync") {
              events.emit("change", { kind: "resync", accountId: account.id });
              return;
            }
            const rid = event.roomId ?? event.message?.rid;
            if (rid && event.type === "pins") {
              store.dropCachedValues?.(account.id, "pinned:" + rid);
              publish("pins", publicChatId(account.id, rid));
              return;
            }
            if (rid) {
              const chatId = publicChatId(account.id, rid);
              const cachedBeforeDrop =
                event.type === "message"
                  ? store.cached(account.id, "history:" + rid, JSON.stringify([50, null]))
                  : null;
              if (event.type === "delete") {
                store.dropCache(account.id, "history:" + rid);
                store.dropCachedValues?.(account.id, "pinned:" + rid);
              } else if (event.type === "message") {
                if (Array.isArray(event.liveMessages) && event.liveMessages.length) {
                  upsertCachedHistory(account.id, rid, event.liveMessages, account.source);
                  if (event.liveMessages.some((m) => m.parent)) {
                    store.dropCachedValues?.(account.id, "threads:" + rid);
                  }
                } else {
                  store.dropCache(account.id, "history:" + rid);
                }
              }
              const cachedMessages = Array.isArray(cachedBeforeDrop?.messages)
                ? cachedBeforeDrop.messages
                : [];
              const rawRocketMsg = event.type === "message" ? event.message : null;
              const isRocketUpdate = Boolean(
                rawRocketMsg &&
                  (() => {
                    const tsMs = rawRocketMsg.ts ? new Date(rawRocketMsg.ts).getTime() : NaN;
                    const updatedMs = rawRocketMsg._updatedAt
                      ? new Date(rawRocketMsg._updatedAt).getTime()
                      : tsMs;
                    const hasReactions = Boolean(
                      rawRocketMsg.reactions && Object.keys(rawRocketMsg.reactions).length > 0,
                    );
                    const existsInCache = cachedMessages.some(
                      (m) => String(m.id) === String(rawRocketMsg._id),
                    );
                    return (
                      existsInCache ||
                      Boolean(rawRocketMsg.editedAt) ||
                      hasReactions ||
                      Boolean(rawRocketMsg.pinned) ||
                      (Number.isFinite(tsMs) &&
                        Number.isFinite(updatedMs) &&
                        updatedMs - tsMs > 5000) ||
                      (Number.isFinite(tsMs) && Date.now() - tsMs > 120_000)
                    );
                  })(),
              );
              const room = (store.cached(account.id, "rooms") ?? []).find((r) => r.id === rid);
              let rocketThreadRelevant;
              if (rawRocketMsg) {
                const fullAccount = store.accounts().some((a) => a.id === account.id)
                  ? store.account(account.id)
                  : account;
                const myUserId = fullAccount.session?.userId;
                const mine = Boolean(myUserId && rawRocketMsg.u?._id === myUserId);
                if (mine) {
                  if (rawRocketMsg.tmid) {
                    store.markThreadParticipated(account.id, chatId, rawRocketMsg.tmid);
                  } else if (rawRocketMsg._id) {
                    store.markThreadParticipated(account.id, chatId, rawRocketMsg._id);
                  }
                } else if (
                  myUserId &&
                  Array.isArray(rawRocketMsg.replies) &&
                  rawRocketMsg.replies.includes(myUserId) &&
                  rawRocketMsg._id
                ) {
                  store.markThreadParticipated(account.id, chatId, rawRocketMsg._id);
                }
                if (rawRocketMsg.tmid) {
                  const parentCached = cachedMessages.find(
                    (m) => String(m.id) === String(rawRocketMsg.tmid),
                  );
                  const mentions = Array.isArray(rawRocketMsg.mentions) ? rawRocketMsg.mentions : [];
                  const directMention = mentions.some(
                    (m) => Boolean(myUserId) && m?._id === myUserId,
                  );
                  const participating = Boolean(
                    mine ||
                      store.isThreadParticipated(chatId, rawRocketMsg.tmid) ||
                      (myUserId &&
                        Array.isArray(rawRocketMsg.replies) &&
                        rawRocketMsg.replies.includes(myUserId)) ||
                      parentCached?.mine ||
                      (myUserId &&
                        Array.isArray(parentCached?.raw?.replies) &&
                        parentCached.raw.replies.includes(myUserId)) ||
                      (Array.isArray(room?.unreadThreads) &&
                        room.unreadThreads.includes(rawRocketMsg.tmid)),
                  );
                  if (participating) {
                    store.markThreadParticipated(account.id, chatId, rawRocketMsg.tmid);
                  }
                  rocketThreadRelevant = Boolean(participating || directMention || rawRocketMsg.tshow);
                }
              }
              if (notifier && event.type === "message" && !isRocketUpdate) {
                const incoming =
                  event.incoming
                    ? (() => {
                        const base = { ...event.incoming };
                        if (!base.replyToMe && base.replyToMessageId) {
                          const target = cachedMessages.find(
                            (m) => String(m.id) === String(base.replyToMessageId),
                          );
                          if (target?.mine) base.replyToMe = true;
                        }
                        if (!base.threadParticipating && base.threadId) {
                          base.threadParticipating = store.isThreadParticipated(chatId, base.threadId);
                        }
                        return base;
                      })()
                    : event.message
                      ? (() => {
                          const raw = event.message;
                          const fullAccount = store.accounts().some((a) => a.id === account.id)
                            ? store.account(account.id)
                            : account;
                          const myUserId = fullAccount.session?.userId;
                          const mine = Boolean(myUserId && raw.u?._id === myUserId);
                          const mentions = Array.isArray(raw.mentions) ? raw.mentions : [];
                          const directMention = mentions.some(
                            (m) => Boolean(myUserId) && m?._id === myUserId,
                          );
                          const broadcastMention = mentions.some(
                            (m) =>
                              m?._id === "all" ||
                              m?._id === "here" ||
                              m?.username === "all" ||
                              m?.username === "here",
                          );
                          const threadParticipating = Boolean(
                            raw.tmid && store.isThreadParticipated(chatId, raw.tmid),
                          );
                          return {
                            id: raw._id,
                            mine,
                            system: Boolean(raw.t),
                            author: raw.u?.name || raw.u?.username || "",
                            text: raw.msg || "",
                            mediaKind: raw.file ? "file" : undefined,
                            mentioned: directMention || broadcastMention,
                            directMention,
                            broadcastMention,
                            threadId: raw.tmid || undefined,
                            isThreadReply: Boolean(raw.tmid && !raw.tshow),
                            threadParticipating,
                            replyToMe: threadParticipating,
                          };
                        })()
                      : null;
                if (incoming) {
                  if (isActivelyViewing(chatId)) {
                    notifLog.info("decision", {
                      action: "suppress",
                      reason: "actively_viewing",
                      chatId,
                      chatName: room?.name || incoming.peerTitle || chatId,
                      messageId: incoming.id,
                      author: incoming.author,
                      source: account.source,
                    });
                  } else {
                    const contextMessages = cachedMessages.slice(-20).map((m) => ({
                      id: m.id,
                      author: m.author || "",
                      mine: Boolean(m.mine),
                      text: m.text || m.fileName || "",
                      timestamp: m.timestamp,
                      parent: m.parent,
                    }));
                    notifier.notify({
                      account,
                      chatId,
                      room,
                      prefs: store.chatPrefs(chatId),
                      folders: store.folders(),
                      settings: store.rawSettings(),
                      message: incoming,
                      contextMessages,
                    });
                  }
                }
              }
              const isEventUpdate = isRocketUpdate || Boolean(event.isUpdate);
              if (Array.isArray(event.liveMessages) && event.liveMessages.length) {
                for (const liveMsg of event.liveMessages) {
                  if (
                    !isEventUpdate &&
                    !(account.source === "Rocket.Chat" && liveMsg.parent && rocketThreadRelevant === false)
                  ) {
                    recordLiveRoomPatch(account.id, rid, liveMsg, {
                      isThreadReply: Boolean(account.source === "Rocket.Chat" && liveMsg.parent),
                    });
                  }
                  log.debug("event.live_message", {
                    accountId: account.id,
                    source: account.source,
                    chatId,
                    messageId: liveMsg.id,
                    author: liveMsg.author,
                    mine: Boolean(liveMsg.mine),
                    isUpdate: isEventUpdate,
                    threadId: liveMsg.parent || undefined,
                    ...(rocketThreadRelevant !== undefined ? { threadRelevant: rocketThreadRelevant } : {}),
                    kind: liveMsg.kind,
                    textLen: typeof liveMsg.text === "string" ? liveMsg.text.length : 0,
                  });
                  publish("message-live", chatId, {
                    message: { ...liveMsg, chatId },
                    ...(isEventUpdate ? { isUpdate: true } : {}),
                    ...(rocketThreadRelevant !== undefined ? { threadRelevant: rocketThreadRelevant } : {}),
                  });
                }
              } else {
                log.debug("event.live", {
                  accountId: account.id,
                  source: account.source,
                  chatId,
                  type: event.type ?? event.kind,
                  isUpdate: isRocketUpdate || undefined,
                });
              }
              publish("messages", chatId);
            }
            if (!rid || ["message", "rooms", "resync"].includes(event.type ?? event.kind))
              publish("workspace", undefined, { accountId: account.id });
          },
          { signal: controller.signal },
        ),
      )
      .catch((error) => {
        if (!controller.signal.aborted) {
          log.warn("watch.error", { accountId: account.id, source: account.source, error });
          streams.delete(account.id);
          scheduleWatchRetry(account);
        }
      });
  }
  const outbox = createOutbox(store, (chat, body) => workspace.chat(chat, "send", body), publish, {
    logger: rootLog,
  });
  const workspace = {
    outbox,
    queue(chat, input) {
      const body = queueBody(input);
      const result = outbox.enqueue(chat, body);
      const thread = body.threadId ?? "";
      const sentText = (body.text ?? "").trim();
      const drafts = store.drafts(chat);
      let clearedDraft = false;
      for (const draft of drafts) {
        if (draft.editing) continue;
        const draftText = (draft.text ?? "").trim();
        if (!draftText || !sentText.startsWith(draftText)) continue;
        const sameScope = (draft.thread ?? "") === thread;
        const replyFromRoot = Boolean(thread) && (draft.thread ?? "") === "";
        if (sameScope || replyFromRoot) {
          store.saveDraft(chat, { thread: draft.thread ?? "", editing: "", text: "" });
          clearedDraft = true;
        }
      }
      if (clearedDraft) publish("drafts", chat);
      return result;
    },
    store,
    publish,
    setActiveChat(chatId) {
      activeChatState = {
        chatId: typeof chatId === "string" && chatId.trim() ? chatId.trim() : null,
        updatedAt: Date.now(),
      };
    },
    startSync() {
      if (closed) return;
      syncing = true;
      const accounts = store.accounts();
      log.info("sync.start", { accountCount: accounts.length });
      void outbox.resume();
      for (const account of accounts) ensureAccountWatch(account);
    },
    stopSync() {
      syncing = false;
      log.info("sync.stop");
      if (!events.listenerCount("change")) {
        for (const id of [...streams.keys()]) stop(id);
        for (const id of [...retryTimers.keys()]) clearRetry(id);
      }
    },
    async invalidateAccount(id) {
      log.info("account.invalidate", { accountId: id });
      stop(id);
      pendingRooms.delete(id);
      roomRateLimits.delete(id);
      const previous=clients.get(id);
      clients.delete(id);
      bump(id);
      if(previous)await previous.then(client=>client.close?.(),()=>{});
      if (shouldWatch()) {
        const account = store.accounts().find((a) => a.id === id);
        if (account) ensureAccountWatch(account);
      }
    },
    subscribe(callback) {
      const first = !syncing && events.listenerCount("change") === 0;
      events.on("change", callback);
      if (first)
        for (const account of store.accounts()) ensureAccountWatch(account);
      return () => {
        events.off("change", callback);
        if (!shouldWatch()) {
          for (const id of [...streams.keys()]) stop(id);
          for (const id of [...retryTimers.keys()]) clearRetry(id);
        }
      };
    },
    async rooms(account) {
      const limited = roomRateLimits.get(account.id);
      if (limited?.retryAt > Date.now()) throw limited;
      roomRateLimits.delete(account.id);
      const currentGen = roomsGen.get(account.id) ?? 0;
      const existingPending = pendingRooms.get(account.id);
      let pending =
        existingPending && existingPending.gen === currentGen ? existingPending.promise : undefined;
      if (!pending) {
        const startedAt = Date.now();
        const entry = { gen: currentGen, promise: null };
        pending = (async () => {
          const client = await provider(account.id);
          const rawRooms = await client.rooms();
          const rooms = mergeLiveRoomPatches(account.id, rawRooms, { consume: true });
          log.debug("rooms.sync", {
            accountId: account.id,
            source: account.source,
            count: rooms.length,
            ms: Date.now() - startedAt,
          });
          if (pendingRooms.get(account.id) === entry && !closed) {
            const previous = store.cached(account.id, "rooms") ?? [];
            const visible = new Set(rooms.map((r) => r.id));
            for (const room of previous)
              if (!visible.has(room.id)) store.dropCache(account.id, "history:" + room.id);
            store.cache(account.id, "rooms", "", rooms);
            watch(
              account,
              client,
              rooms.map((r) => r.id),
            );
          }
          return rooms;
        })().catch(error => {
          log.warn("rooms.error", {
            accountId: account.id,
            source: account.source,
            ms: Date.now() - startedAt,
            error,
          });
          if (pendingRooms.get(account.id) === entry && error.status === 429 && error.retryAt > Date.now())
            roomRateLimits.set(account.id, error);
          throw error;
        }).finally(() => {
          if (pendingRooms.get(account.id) === entry) pendingRooms.delete(account.id);
        });
        entry.promise = pending;
        pendingRooms.set(account.id, entry);
      }
      const rooms = mergeLiveRoomPatches(account.id, await pending);
      return workspace.withPreferences(account, rooms);
    },
    withPreferences(account, rooms) {
      const prefs=store.chatPrefsForAccount(account.id);
      const now = Date.now();
      return rooms.map((room) => {
        const id = publicChatId(account.id, room.id);
        const pref = prefs.get(id);
        return {
          ...room,
          id,
          accountId: account.id,
          source: account.source,
          ...pref,
          ...(pref?.muteUntil !== undefined
            ? { muted: isChatEffectivelyMuted(room, pref, now) }
            : {}),
        };
      });
    },
    async snapshot({ cachedOnly = false, accountId } = {}) {
      const accounts = store.accounts();
      const accountRank = new Map(accounts.map((account, i) => [account.id, i]));
      const lists = await Promise.all(
        accounts.map(async (a) => {
          if (cachedOnly)
            return workspace.withPreferences(
              a,
              mergeLiveRoomPatches(a.id, store.cached(a.id, "rooms") ?? []),
            );
          if (accountId && a.id !== accountId) {
            const cached = store.cached(a.id, "rooms");
            if (cached) return workspace.withPreferences(a, mergeLiveRoomPatches(a.id, cached));
          }
          const cached = store.cached(a.id, "rooms");
          try {
            const livePromise = workspace.rooms(a);
            if (cached && snapshotSoftTimeoutMs > 0) {
              const SOFT = Symbol("soft-timeout");
              let timer;
              const raced = await Promise.race([
                livePromise,
                new Promise((resolve) => {
                  timer = setTimeout(() => resolve(SOFT), snapshotSoftTimeoutMs);
                  timer.unref?.();
                }),
              ]);
              clearTimeout(timer);
              if (raced === SOFT) {
                log.warn("snapshot.soft_timeout", {
                  accountId: a.id,
                  source: a.source,
                  timeoutMs: snapshotSoftTimeoutMs,
                });
                void livePromise.then(
                  () => publish("workspace", undefined, { accountId: a.id }),
                  () => {},
                );
                return workspace.withPreferences(a, mergeLiveRoomPatches(a.id, cached));
              }
              return raced;
            }
            return await livePromise;
          } catch (e) {
            a.error =
              e.status === 401
                ? "Sign in again"
                : e.status === 403
                  ? "Permission denied"
                  : e.status === 429
                    ? "Temporarily rate limited"
                    : "Unable to load chats";
            if (e.status === 429 && Number.isFinite(e.retryAt)) a.retryAt = e.retryAt;
            if (e.status === 401 || e.status === 403) store.dropCache(a.id);
            const cached = transient(e) ? store.cached(a.id, "rooms") : undefined;
            return workspace.withPreferences(a, cached ?? []);
          }
        }),
      );
      return {
        accounts,
        chats: lists.flat().sort((a, b) => {
          // Keep each account's pins together, respecting its explicit upstream order.
          if (a.pinned && b.pinned) {
            if (a.accountId !== b.accountId) return accountRank.get(a.accountId) - accountRank.get(b.accountId);
            return (a.pinnedOrder ?? Number.MAX_SAFE_INTEGER) - (b.pinnedOrder ?? Number.MAX_SAFE_INTEGER);
          }
          if (a.pinned || b.pinned) return a.pinned ? -1 : 1;
          return roomTime(b) - roomTime(a);
        }),
        folders: store.folders(),
        settings: store.settings(),
      };
    },
    async login(input) {
      const data = decodeLogin(input);
      const address = data.url || rocketUrl;
      if (!address) throw new ApiError(400, "Enter a Rocket.Chat server URL");
      let url;
      try {
        url = serverUrl(address);
      } catch {
        throw new ApiError(400, "Enter an HTTPS URL or a local HTTP URL");
      }
      const session = await rocketLogin(url, data.username, data.password);
      return workspace.acceptRocketSession(data.username, session, url);
    },
    acceptRocketSession(name, session, url = serverUrl(rocketUrl)) {
      const id = accountKey("rc", url, session.userId);
      stop(id);
      const previous = clients.get(id);
      clients.delete(id);
      pendingRooms.delete(id);
      roomRateLimits.delete(id);
      bump(id);
      if (previous) void previous.then((client) => client.close?.(), () => {});
      const account = { id, source: "Rocket.Chat", name, url };
      store.saveAccount({ ...account, session });
      log.info("account.login", { accountId: id, source: "Rocket.Chat", name, url });
      publish("workspace");
      if (shouldWatch()) ensureAccountWatch(account);
      return account;
    },
    async logout(id) {
      const account = store.account(id);
      log.info("account.logout", { accountId: id, source: account.source, name: account.name });
      const client = await provider(id);
      try {
        await client.logout();
      } catch (e) {
        if (e.status !== 401) throw e;
      }
      stop(id);
      clients.delete(id);
      pendingRooms.delete(id);
      roomRateLimits.delete(id);
      bump(id);
      await client.close?.().catch(() => {});
      store.removeAccount(id);
      if (directory && account.source === "Telegram" && UUID_RE.test(account.session?.directoryId ?? "")) {
        await rm(join(directory, "telegram", account.session.directoryId), { recursive: true, force: true }).catch(() => {});
      }
      publish("workspace");
    },
    async updateChat(id,input) {
      const [account,peer]=splitChatId(id);
      const details=store.account(account);
      let cached=store.cached(account,"rooms");
      let available=cached ? cached.some(room=>room.id===peer) : false;
      if(!available) {
        available=(await workspace.rooms(details)).some(room=>room.id===id);
        cached=store.cached(account,"rooms");
      }
      if(!available)throw new ApiError(404,"Chat not found");
      const patch=decodeChatPatch(input);
      const client=await provider(account), local={...patch}, changed=[];
      const effectiveMuted =
        patch.muted !== undefined
          ? patch.muted
          : patch.muteUntil !== undefined
            ? patch.muteUntil !== null && patch.muteUntil > Date.now()
            : undefined;
      try {
        if (effectiveMuted !== undefined) {
          if (details.source === "Telegram" && client.chatTools) {
            await client.chatTools(peer, { action: "mute", selected: effectiveMuted });
            changed.push("muted");
            delete local.muted;
          } else if (client.setMuted) {
            await client.setMuted(peer, effectiveMuted);
            changed.push("muted");
            delete local.muted;
          }
        }
        if (patch.archived !== undefined && details.source === "Telegram" && client.chatTools) {
          await client.chatTools(peer, { action: "archive", selected: patch.archived });
          changed.push("archived");
          delete local.archived;
        }
        if (changed.length && cached) {
          const updates = {};
          if (changed.includes("muted")) updates.muted = effectiveMuted;
          if (changed.includes("archived")) updates.archived = patch.archived;
          const updated = cached.map((room) => (room.id === peer ? { ...room, ...updates } : room));
          store.cache(account, "rooms", "", updated);
        }
        log.info("chat.update", {
          chatId: id,
          accountId: account,
          source: details.source,
          patchKeys: Object.keys(patch),
          upstreamChanged: changed,
        });
        return {
          ...store.updateChat(id, local, changed),
          ...patch,
          ...(effectiveMuted !== undefined ? { muted: effectiveMuted } : {}),
        };
      } catch(error){if(changed.length)store.updateChat(id,{},changed);throw error;}
      finally {publish("workspace", undefined, { accountId: account });}
    },
    async accountAction(id, action, ...args) {
      const client = await provider(id);
      if (typeof client[action] !== "function")
        throw new ApiError(422, "This operation is unavailable for this account");
      if (action === "folders" && args.length === 0) {
        return dedupedCachedRead(id, "folders", "all", 60_000, () => client.folders());
      }
      const value = await client[action](...args);
      if (action === "folderAction") {
        store.dropCachedValues?.(id, "folders");
      }
      if (["createRoom", "join", "folderAction", "openDirectMessage"].includes(action) ||
          (action==="accountTools" && (telegramAccountMutations.has(args[0]?.action) ||
            (args[0]?.action==="read-time-privacy" && args[0].hidden!==undefined))))
        publish("workspace", undefined, { accountId: id });
      return value;
    },
    openChat(id, { count = 50 } = {}) {
      const [account, peer] = splitChatId(id);
      store.account(account);
      const cached = store.cached(account, "history:" + peer, JSON.stringify([count, null]));
      return {
        history: cached
          ? { ...cached, messages: (cached.messages ?? []).map((m) => ({ ...m, chatId: id })) }
          : null,
        outbox: outbox.list(id),
        drafts: store.drafts(id),
      };
    },
    async chat(id, action, ...args) {
      const startedAt = Date.now();
      const [account, peer] = splitChatId(id);
      const client = await provider(account);
      if (typeof client[action] !== "function")
        throw new ApiError(422, "This operation is unavailable for this account");
      let sendRequestId;
      if (action === "send") {
        const body = sendBody(args[0]);
        const { text, id: requestId, threadId } = body;
        sendRequestId = requestId;
        if (requestId) {
          const reservation = store.reserveSend(id, body);
          if (reservation.alreadyDelivered && reservation.message) {
            log.info("chat.action", {
              chatId: id,
              accountId: account,
              action,
              requestId,
              deduplicated: true,
              ms: Date.now() - startedAt,
            });
            return { ...reservation.message, chatId: id };
          }
        }
        // Scope a caller's retry key to its account and destination before handing it to the upstream.
        const stableId =
          requestId &&
          createHash("sha256")
            .update(JSON.stringify([id, requestId]))
            .digest("hex")
            .slice(0, 32);
        args = [text, { id: stableId, threadId, ...(body.mentions?.length && { mentions: body.mentions }) }];
      }
      const cacheHistory = action === "history";
      const scope = "history:" + peer;
      const revision = clientRevision.get(account);
      const page = cacheHistory
        ? JSON.stringify([args[0]?.count ?? 50, args[0]?.cursor ?? null])
        : "";
      let value;
      const kvCacheSpec =
        action === "pinned"
          ? { scope: "pinned:" + peer, key: JSON.stringify(args[0] ?? {}), ttlMs: 5 * 60_000 }
          : action === "starred"
            ? { scope: "starred:" + peer, key: JSON.stringify(args[0] ?? {}), ttlMs: 5 * 60_000 }
            : action === "threads" && !args[0]?.text
              ? { scope: "threads:" + peer, key: JSON.stringify(args[0] ?? {}), ttlMs: 30_000 }
              : null;
      try {
        if (kvCacheSpec) {
          value = await dedupedCachedRead(
            account,
            kvCacheSpec.scope,
            kvCacheSpec.key,
            kvCacheSpec.ttlMs,
            () => client[action](peer, ...args),
          );
        } else {
          value = await client[action](peer, ...args);
        }
        if (cacheHistory && revision === clientRevision.get(account) && !closed)
          store.cache(account, scope, page, value);
      } catch (error) {
        if (error.status === 401 || error.status === 403 || error.status === 404)
          store.dropCache(account, scope);
        const cached = cacheHistory && transient(error) && store.cached(account, scope, page);
        if (!cached) {
          log.warn("chat.action_error", {
            chatId: id,
            accountId: account,
            action,
            ms: Date.now() - startedAt,
            error,
          });
          throw error;
        }
        value = { ...cached, offline: true };
      }
      const actionMeta =
        action === "read"
          ? { readThreads: args[0]?.readThreads, threadId: args[0]?.threadId }
          : action === "send"
            ? { requestId: sendRequestId, threadId: args[1]?.threadId, messageId: value?.id }
            : action === "upload"
              ? { fileName: args[0]?.name, threadId: args[2], mediaKind: args[3], messageId: value?.id }
              : action === "edit" || action === "remove" || action === "pin" || action === "star" || action === "react"
                ? { messageId: args[0] }
                : action === "thread"
                  ? { threadId: args[0], count: Array.isArray(value?.messages) ? value.messages.length : undefined }
                  : action === "history"
                    ? { count: Array.isArray(value?.messages) ? value.messages.length : undefined, offline: value?.offline }
                    : undefined;
      const isReadOnlyAction = [
        "history",
        "around",
        "thread",
        "threads",
        "videoConferenceInfo",
        "search",
        "download",
        "typing",
        "topics",
        "topic",
        "members",
        "blockOptions",
        "starred",
        "pinned",
      ].includes(action);
      log.log(isReadOnlyAction ? "debug" : "info", "chat.action", {
        chatId: id,
        accountId: account,
        action,
        ms: Date.now() - startedAt,
        ...(actionMeta ?? {}),
      });
      if (action === "send" && sendRequestId && !closed) {
        store.completeSend(id, sendRequestId, { ...value, chatId: id });
      }
      if (!closed) {
        const sentThreadId =
          action === "send"
            ? args[1]?.threadId || value?.parent || value?.id
            : action === "upload"
              ? args[2] || value?.parent || value?.id
              : undefined;
        if (sentThreadId) {
          store.markThreadParticipated(account, id, sentThreadId);
        }
        if (["history", "threads", "thread"].includes(action) && Array.isArray(value?.messages)) {
          const myUserId = store.account(account).session?.userId;
          for (const m of value.messages) {
            const tid = m.parent || (m.raw?.tcount ? m.id : undefined);
            if (!tid) continue;
            const participating =
              m.mine ||
              m.threadParticipating ||
              (myUserId && Array.isArray(m.raw?.replies) && m.raw.replies.includes(myUserId));
            if (participating) store.markThreadParticipated(account, id, tid);
          }
        }
      }
      if (
        (action !== "chatTools" || telegramChatMutations.has(args[0]?.action)) && ![
          "history",
          "around",
          "thread",
          "threads",
          "videoConferenceInfo",
          "videoConferenceJoin",
          "search",
          "download",
          "typing",
          "topics",
          "topic",
          "members",
          "blockOptions",
          "starred",
          "pinned",
        ].includes(action)
      ) {
        if (action === "chatTools" && telegramChatMutations.has(args[0]?.action)) {
          roomsGen.set(account, (roomsGen.get(account) ?? 0) + 1);
        }
        if (["remove", "react", "star", "pin"].includes(action)) {
          store.dropCache(account, scope);
        } else if (["send", "upload", "edit"].includes(action)) {
          if (value?.id) {
            const source = store.account(account).source;
            upsertCachedHistory(account, peer, [value], source);
            if (action === "send" || action === "upload") {
              recordLiveRoomPatch(account, peer, value, {
                isThreadReply: Boolean(source === "Rocket.Chat" && value.parent),
              });
            }
          } else {
            store.dropCache(account, scope);
          }
        } else if (action === "uploadAlbum" && Array.isArray(value?.messages) && value.messages.length) {
          const source = store.account(account).source;
          upsertCachedHistory(account, peer, value.messages, source);
          recordLiveRoomPatch(account, peer, value.messages[value.messages.length - 1], {
            isThreadReply: Boolean(source === "Rocket.Chat" && value.messages[0]?.parent),
          });
        }
        if (action === "pin" || action === "remove") {
          store.dropCachedValues?.(account, "pinned:" + peer);
        }
        if (action === "star") {
          store.dropCachedValues?.(account, "starred:" + peer);
        }
        if (
          action === "read" ||
          action === "unread" ||
          (action === "send" && args[1]?.threadId) ||
          (action === "upload" && args[2])
        ) {
          store.dropCachedValues?.(account, "threads:" + peer);
        }
        if (action === "read" || action === "unread") {
          const cachedRooms = store.cached(account, "rooms");
          if (cachedRooms) {
            const readThreadId = action === "read" ? args[0]?.threadId : undefined;
            store.cache(
              account,
              "rooms",
              "",
              cachedRooms.map((room) => {
                if (room.id !== peer) return room;
                if (readThreadId) {
                  const nextUnreadThreads = (room.unreadThreads ?? []).filter(
                    (tid) => tid !== readThreadId,
                  );
                  return {
                    ...room,
                    unreadThreads: nextUnreadThreads.length ? nextUnreadThreads : undefined,
                  };
                }
                const updates =
                  action === "read"
                    ? {
                        unread: 0,
                        unreadMark: false,
                        unreadReactions: 0,
                        unreadMentions: 0,
                        ...(args[0]?.readThreads === false ? {} : { unreadThreads: undefined }),
                      }
                    : { unreadMark: true };
                return { ...room, ...updates };
              }),
            );
          }
        }
        if (action === "pin" || action === "remove") publish("pins", id);
        if (action !== "read" && action !== "unread") publish("messages", id);
        publish("workspace", undefined, { accountId: account });
      }
      if (value?.messages)
        return { ...value, messages: value.messages.map((m) => ({ ...m, chatId: id })) };
      return ["send", "upload"].includes(action) ? { ...value, chatId: id } : value;
    },
    notifier,
    notificationRules() {
      const accounts = store.accounts();
      const chatOverrides = [];
      for (const a of accounts) {
        const prefsMap = store.chatPrefsForAccount(a.id);
        const rooms = store.cached(a.id, "rooms") ?? [];
        const roomById = new Map(rooms.map((r) => [publicChatId(a.id, r.id), r]));
        for (const [chatId, prefs] of prefsMap) {
          const hasNotifOverride =
            prefs.muted !== undefined ||
            prefs.muteUntil !== undefined ||
            prefs.notifications !== undefined ||
            prefs.showPreviews !== undefined ||
            prefs.sound !== undefined ||
            prefs.urgency !== undefined ||
            prefs.notificationExceptions !== undefined ||
            prefs.notificationSchedule !== undefined ||
            prefs.aiTriage !== undefined ||
            prefs.aiPrompt !== undefined;
          if (!hasNotifOverride) continue;
          const room = roomById.get(chatId);
          chatOverrides.push({
            chatId,
            accountId: a.id,
            source: a.source,
            name: room?.name || chatId,
            prefs,
          });
        }
      }
      return {
        global: store.settings(),
        folders: store.folders().map((f) => ({
          id: f.id,
          name: f.name,
          notifications: f.notifications ?? null,
        })),
        chats: chatOverrides,
      };
    },
    explainNotification(chatId, sampleMessage) {
      const [accountId, peer] = splitChatId(chatId);
      const account = store.accounts().find((a) => a.id === accountId);
      if (!account) throw new ApiError(404, "Account not found");
      const room = (store.cached(accountId, "rooms") ?? []).find((r) => r.id === peer);
      const prefs = store.chatPrefs(chatId);
      const folders = store.folders();
      const settings = store.settings();
      if (sampleMessage) {
        const evaluated = evaluateNotificationDetailed({
          account,
          chatId,
          room,
          prefs,
          folders,
          settings,
          message: {
            mine: false,
            system: false,
            author: "Sample",
            text: "Hello",
            ...sampleMessage,
          },
        });
        return {
          chatId,
          chatName: room?.name || chatId,
          source: account.source,
          ...evaluated,
        };
      }
      const resolved = resolveEffectivePolicy({
        chatId,
        room,
        prefs,
        folders,
        settings,
      });
      return {
        chatId,
        chatName: room?.name || chatId,
        source: account.source,
        ...resolved,
      };
    },
    async close() {
      closed = true;
      syncing = false;
      events.removeAllListeners();
      for (const id of [...streams.keys()]) stop(id);
      for (const id of [...retryTimers.keys()]) clearRetry(id);
      const bounded = (promise, ms = 2500) =>
        Promise.race([
          promise,
          new Promise((resolve) => setTimeout(resolve, ms).unref()),
        ]);
      await bounded(outbox.close());
      await bounded(
        Promise.allSettled([...clients.values()].map(async (p) => (await p).close?.())),
      );
    },
  };
  if (syncing) workspace.startSync();
  return workspace;
}
