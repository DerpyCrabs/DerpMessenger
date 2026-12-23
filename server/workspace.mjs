import {queueBody, sendBody} from "./message-body.mjs";
import {serverUrl} from "./rocket/index.ts";
import { EventEmitter } from "node:events";
import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import { accountKey, ApiError, isAuthError, publicChatId, splitChatId, decodeChatPatch } from "./store.mjs";
import { createUploadDelivery } from "./upload-delivery.mjs";
import { createOutbox } from "./outbox.mjs";
import { connectRocket } from "./rocket-provider.mjs";
import { formatMessagePreview } from "../shared/message-preview.mjs";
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
const roomTime = (room) => new Date(room?.timestamp ?? 0).getTime() || 0;

export function preserveRocketThreadActivity(previousRooms, freshRooms) {
  if (!Array.isArray(freshRooms)) return freshRooms;
  const prevById = new Map(
    (Array.isArray(previousRooms) ? previousRooms : []).map((r) => [r.id, r]),
  );
  return freshRooms.map((raw) => {
    const { subscriptionUpdatedAt, ...room } = raw;
    const prev = prevById.get(room.id);
    const freshTs = roomTime(room);
    const prevThreadAt = Number(prev?.threadActivityAt) || 0;
    const freshUnreadThreads = Array.isArray(room.unreadThreads) ? room.unreadThreads : [];
    const prevUnreadThreads = Array.isArray(prev?.unreadThreads) ? prev.unreadThreads : [];
    const hasNewUnreadThread = freshUnreadThreads.some((tid) => !prevUnreadThreads.includes(tid));
    let threadActivityAt = prevThreadAt;
    if (freshUnreadThreads.length > 0) {
      const prevTs = prev ? roomTime(prev) : 0;
      if (prevThreadAt === 0 && !hasNewUnreadThread && prevTs > freshTs) {
        threadActivityAt = prevTs;
      } else if (prevThreadAt === 0 || hasNewUnreadThread) {
        const hintTs = Number(subscriptionUpdatedAt) || 0;
        if (hintTs > freshTs) {
          threadActivityAt = Math.max(threadActivityAt, hintTs);
        }
        if (prevTs > freshTs) {
          threadActivityAt = Math.max(threadActivityAt, prevTs);
        }
      }
    }
    if (threadActivityAt > freshTs) {
      return {
        ...room,
        timestamp: threadActivityAt,
        threadActivityAt,
      };
    }
    return room;
  });
}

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
    rocketLiveWorkspaceDelayMs = 8000,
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
  const scopeGen = new Map();
  const accountScopeGen = new Map();
  const scopeKey = (accountId, scope) => `${accountId}\0${scope}`;
  const currentScopeGen = (accountId, scope) =>
    `${accountScopeGen.get(accountId) ?? 0}:${scopeGen.get(scopeKey(accountId, scope)) ?? 0}`;
  const bumpScope = (accountId, scope) => {
    if (scope === undefined) {
      accountScopeGen.set(accountId, (accountScopeGen.get(accountId) ?? 0) + 1);
      return;
    }
    const key = scopeKey(accountId, scope);
    scopeGen.set(key, (scopeGen.get(key) ?? 0) + 1);
  };
  const dropCache = (accountId, scope) => {
    bumpScope(accountId, scope);
    store.dropCache(accountId, scope);
  };
  const dropCachedValues = (accountId, scope) => {
    bumpScope(accountId, scope);
    store.dropCachedValues?.(accountId, scope);
  };
  const pendingReads = new Map();
  const dedupedCachedRead = (accountId, scope, key, ttlMs, loader) => {
    const cached = store.cachedValue?.(accountId, scope, key);
    if (cached !== undefined) return Promise.resolve(cached);
    const gen = currentScopeGen(accountId, scope);
    const flightKey = `${accountId}\0${scope}\0${key}\0${gen}`;
    let pending = pendingReads.get(flightKey);
    if (!pending) {
      pending = Promise.resolve()
        .then(loader)
        .then((val) => {
          if (!closed && val !== undefined && currentScopeGen(accountId, scope) === gen) {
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
    if (!existing || !Array.isArray(existing.messages)) {
      const affectsMain = incomingMessages.some(
        (msg) => msg?.id && !(source === "Rocket.Chat" && msg.parent && !msg.raw?.tshow),
      );
      if (affectsMain) bumpScope(accountId, scope);
      return;
    }
    const byId = new Map(existing.messages.map((m) => [String(m.id), m]));
    let changed = false;
    for (const msg of incomingMessages) {
      if (!msg?.id) continue;
      // In Rocket.Chat, thread-only replies (parent set, no tshow) don't belong in the main room timeline
      // unless they match an existing message already in the cached page.
      if (source === "Rocket.Chat" && msg.parent && !msg.raw?.tshow && !byId.has(String(msg.id))) continue;
      byId.set(String(msg.id), msg);
      changed = true;
    }
    if (!changed) return;
    const merged = [...byId.values()]
      .sort((a, b) => (a.timestamp ?? 0) - (b.timestamp ?? 0))
      .slice(-50);
    bumpScope(accountId, scope);
    store.cache(accountId, scope, pageKey, { ...existing, messages: merged });
  };
  const isRemovedMessage = (m) => Boolean(m && (m.kind === "removed" || m.raw?.t === "rm"));
  const buildDeletedTombstone = (chatId, saved) => {
    const [accId, rawRid] = splitChatId(chatId);
    let author = saved.data?.author || "";
    if (!saved.data?.mine && rawRid?.startsWith("u:") && (!author || author === rawRid)) {
      const room = (store.cached(accId, "rooms") ?? []).find((r) => r.id === rawRid);
      if (room?.name) author = room.name;
    }
    return {
      id: String(saved.messageId),
      chatId,
      author,
      ...(saved.data?.senderId ? { senderId: saved.data.senderId } : {}),
      ...(saved.data?.avatar ? { avatar: saved.data.avatar } : {}),
      mine: Boolean(saved.data?.mine),
      timestamp: saved.timestamp,
      ...(saved.parent ? { parent: saved.parent } : {}),
      ...(saved.topicId ? { topicId: saved.topicId } : {}),
      kind: "removed",
      text: "",
      deletedAt: saved.deletedAt,
      deletedContent: { ...saved.data, ...(author ? { author } : {}), chatId },
    };
  };
  const captureDeletedMessages = (accountId, rid, ids) => {
    if (closed || !Array.isArray(ids) || !ids.length) return [];
    const chatId = publicChatId(accountId, rid);
    const cachedPage = store.cached(accountId, "history:" + rid, JSON.stringify([50, null]));
    const cachedById = new Map(
      Array.isArray(cachedPage?.messages)
        ? cachedPage.messages.map((m) => [String(m?.id ?? ""), m])
        : [],
    );
    const tombstones = [];
    for (const rawId of ids) {
      const mid = String(rawId);
      if (!mid) continue;
      let saved = store.deletedMessage?.(chatId, mid);
      if (!saved) {
        const orig = store.seenMessage?.(chatId, mid) ?? cachedById.get(mid);
        if (orig && !isRemovedMessage(orig)) {
          saved = store.saveDeletedMessage?.(accountId, chatId, { ...orig, chatId });
        }
      }
      if (saved) tombstones.push(buildDeletedTombstone(chatId, saved));
    }
    return tombstones;
  };
  const mergeDeletedIntoMessages = (
    chatId,
    source,
    messages,
    { parent, topicId, hasRequestCursor = false, hasNextCursor = false } = {},
  ) => {
    const list = Array.isArray(messages) ? messages.map((m) => ({ ...m, chatId })) : [];
    if (!store.deletedMessages) return list;
    const removedIds = list.filter(isRemovedMessage).map((m) => String(m.id));
    const savedById = new Map();
    if (removedIds.length) {
      for (const saved of store.deletedMessages(chatId, { ids: removedIds })) {
        savedById.set(String(saved.messageId), saved);
      }
    }
    const queryOpts = { limit: 100 };
    if (parent !== undefined) {
      queryOpts.parent = String(parent);
    } else if (topicId !== undefined) {
      queryOpts.topicId = String(topicId);
    } else if (list.length > 0) {
      let minMsgTs = Infinity;
      let maxMsgTs = -Infinity;
      for (const m of list) {
        const ts = Number(m.timestamp);
        if (Number.isFinite(ts)) {
          if (ts < minMsgTs) minMsgTs = ts;
          if (ts > maxMsgTs) maxMsgTs = ts;
        }
      }
      if (Number.isFinite(minMsgTs) && (hasRequestCursor || hasNextCursor)) {
        queryOpts.minTs = minMsgTs;
      }
      if (Number.isFinite(maxMsgTs) && hasRequestCursor) {
        queryOpts.maxTs = maxMsgTs;
      }
    }
    const ranged = store.deletedMessages(chatId, queryOpts);
    for (const saved of ranged) {
      if (
        parent === undefined &&
        topicId === undefined &&
        source === "Rocket.Chat" &&
        saved.parent &&
        !saved.data?.raw?.tshow
      ) {
        continue;
      }
      savedById.set(String(saved.messageId), saved);
    }
    if (!savedById.size) return list;
    const presentIds = new Set();
    const out = list.map((m) => {
      const mid = String(m.id);
      presentIds.add(mid);
      if (isRemovedMessage(m)) {
        const saved = savedById.get(mid);
        if (saved && !m.deletedContent) {
          return {
            ...m,
            kind: "removed",
            deletedAt: m.deletedAt ?? saved.deletedAt,
            deletedContent: { ...saved.data, chatId },
          };
        }
      }
      return m;
    });
    let injected = false;
    for (const [mid, saved] of savedById) {
      if (presentIds.has(mid)) continue;
      if (
        parent === undefined &&
        topicId === undefined &&
        source === "Rocket.Chat" &&
        saved.parent &&
        !saved.data?.raw?.tshow
      ) {
        continue;
      }
      out.push(buildDeletedTombstone(chatId, saved));
      injected = true;
    }
    if (injected) {
      out.sort(
        (a, b) =>
          (a.timestamp ?? 0) - (b.timestamp ?? 0) ||
          String(a.id).localeCompare(String(b.id), undefined, { numeric: true }),
      );
    }
    return out;
  };
  const removeCachedHistoryMessages = (accountId, rid, ids, tombstones = []) => {
    if (closed || !Array.isArray(ids) || !ids.length) return;
    const scope = "history:" + rid;
    const pageKey = JSON.stringify([50, null]);
    const existing = store.cached(accountId, scope, pageKey);
    dropCache(accountId, scope);
    if (!existing || !Array.isArray(existing.messages)) return;
    const idSet = new Set(ids.map((id) => String(id)));
    const tombstoneById = new Map(tombstones.map((t) => [String(t.id), t]));
    const updated = [];
    for (const m of existing.messages) {
      const mid = String(m?.id ?? "");
      if (idSet.has(mid)) {
        const tomb = tombstoneById.get(mid);
        if (tomb) updated.push(tomb);
      } else {
        updated.push(m);
      }
    }
    store.cache(accountId, scope, pageKey, { ...existing, messages: updated });
  };
  const events = new EventEmitter();
  events.setMaxListeners(0);
  const clients = new Map();
  const streams = new Map();
  const retryTimers = new Map();
  const rocketWorkspaceTimers = new Map();
  const streamBackoff = new Map();
  const pendingRooms = new Map();
  const roomRateLimits = new Map();
  const authFailed = new Map();
  const liveRoomPatches = new Map(); // accountId -> Map<rid, { timestamp, summary?, lastMessage?, threadActivityAt?, expiresAt }>
  const isNewerMsg = (candId, candTs, curId, curTs) => {
    const a = Number(candId);
    const b = Number(curId);
    if (Number.isSafeInteger(a) && a > 0 && Number.isSafeInteger(b) && b > 0) {
      return a > b;
    }
    return candTs > curTs;
  };
  const recordLiveRoomPatch = (accountId, rid, liveMsg, { isThreadReply = false, isEdit = false } = {}) => {
    if (!accountId || !rid || !liveMsg) return;
    const msgId = String(liveMsg.id);
    const ts = Number(liveMsg.timestamp) || Date.now();
    let perAccount = liveRoomPatches.get(accountId);
    if (!perAccount) {
      perAccount = new Map();
      liveRoomPatches.set(accountId, perAccount);
    }
    const existing = perAccount.get(rid);
    const summary = !isThreadReply
      ? formatMessagePreview(liveMsg) || undefined
      : undefined;
    if (isEdit) {
      if (isThreadReply || summary === undefined) return;
      const isRemoved = liveMsg.kind === "removed" || liveMsg.raw?.t === "rm";
      let matchedLast = existing?.lastMessage?.id === msgId;
      const cachedRooms = store.cached(accountId, "rooms");
      if (Array.isArray(cachedRooms) && cachedRooms.length) {
        let updated = false;
        const nextRooms = cachedRooms.map((r) => {
          if (r.id !== rid) return r;
          if (String(r.lastMessage?.id ?? "") !== msgId) return r;
          matchedLast = true;
          updated = true;
          const clearRemovedUnread =
            isRemoved && (r.unread ?? 0) <= 1 && !(Array.isArray(r.unreadThreads) && r.unreadThreads.length > 0);
          return {
            ...r,
            summary,
            ...(clearRemovedUnread
              ? {
                  unread: 0,
                  unreadMark: false,
                  unreadMentions: 0,
                  userMentions: 0,
                  groupMentions: 0,
                }
              : {}),
            lastMessage: {
              ...r.lastMessage,
              ...liveMsg,
              id: msgId,
              mine: Boolean(liveMsg.mine),
              timestamp: r.lastMessage?.timestamp ?? ts,
            },
          };
        });
        if (updated) store.cache(accountId, "rooms", "", nextRooms);
      }
      if (!matchedLast) return;
      perAccount.set(rid, {
        timestamp: existing?.timestamp ?? ts,
        summary,
        lastMessage: {
          ...(existing?.lastMessage ?? {}),
          ...liveMsg,
          id: msgId,
          mine: Boolean(liveMsg.mine),
          timestamp: existing?.lastMessage?.timestamp ?? ts,
        },
        isEdit: true,
        expiresAt: Date.now() + 30_000,
      });
      return;
    }
    if (liveMsg.kind === "removed" || liveMsg.raw?.t === "rm") return;
    if (existing && !isNewerMsg(msgId, ts, existing.lastMessage?.id, existing.timestamp) && String(existing.lastMessage?.id ?? "") !== msgId) return;
    const lastMessage = !isThreadReply
      ? {
          id: msgId,
          mine: Boolean(liveMsg.mine),
          timestamp: ts,
          ...(typeof liveMsg.raw?.unread === "boolean" ? { raw: { unread: liveMsg.raw.unread } } : {}),
        }
      : undefined;
    const nextPatchThreadActivityAt = isThreadReply
      ? Math.max(Number(existing?.threadActivityAt) || 0, ts)
      : existing?.threadActivityAt;
    perAccount.set(rid, {
      timestamp: ts,
      summary: summary ?? existing?.summary,
      lastMessage: lastMessage ?? existing?.lastMessage,
      ...(nextPatchThreadActivityAt ? { threadActivityAt: nextPatchThreadActivityAt } : {}),
      isEdit: false,
      expiresAt: Date.now() + 30_000,
    });
    const cachedRooms = store.cached(accountId, "rooms");
    if (Array.isArray(cachedRooms) && cachedRooms.length) {
      let updated = false;
      const nextRooms = cachedRooms.map((r) => {
        if (r.id !== rid) return r;
        if (!isNewerMsg(msgId, ts, r.lastMessage?.id, roomTime(r)) && String(r.lastMessage?.id ?? "") !== msgId) return r;
        updated = true;
        const nextThreadActivityAt = isThreadReply
          ? Math.max(Number(r.threadActivityAt) || 0, ts)
          : r.threadActivityAt;
        const nextUnreadThreads =
          isThreadReply && !liveMsg.mine && liveMsg.parent
            ? Array.isArray(r.unreadThreads) && r.unreadThreads.includes(liveMsg.parent)
              ? r.unreadThreads
              : [...(Array.isArray(r.unreadThreads) ? r.unreadThreads : []), liveMsg.parent]
            : r.unreadThreads;
        return {
          ...r,
          timestamp: Math.max(roomTime(r), ts),
          ...(nextThreadActivityAt ? { threadActivityAt: nextThreadActivityAt } : {}),
          ...(nextUnreadThreads?.length ? { unreadThreads: nextUnreadThreads } : {}),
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
      if (patch.isEdit) {
        if (rTime > patch.timestamp || String(r.lastMessage?.id ?? "") !== String(patch.lastMessage?.id ?? "")) {
          if (consume) perAccount.delete(r.id);
          return r;
        }
        if (r.summary === patch.summary) {
          if (consume) perAccount.delete(r.id);
          return r;
        }
        changed = true;
        return {
          ...r,
          ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
        };
      }
      const patchId = patch.lastMessage?.id;
      const roomId = r.lastMessage?.id;
      const patchThreadAt = Number(patch.threadActivityAt) || 0;
      const sameMessageId = Boolean(patchId && roomId && String(roomId) === String(patchId));
      const roomHasSameOrNewer =
        (sameMessageId && !(patchThreadAt > rTime)) ||
        (!isNewerMsg(patchId, patch.timestamp, roomId, rTime) && !(patchThreadAt > rTime));
      if (roomHasSameOrNewer) {
        if (consume) perAccount.delete(r.id);
        return r;
      }
      const nextThreadActivityAt = Math.max(
        Number(r.threadActivityAt) || 0,
        Number(patch.threadActivityAt) || 0,
      );
      changed = true;
      return {
        ...r,
        timestamp: Math.max(rTime, patch.timestamp),
        ...(nextThreadActivityAt ? { threadActivityAt: nextThreadActivityAt } : {}),
        ...(patch.summary !== undefined ? { summary: patch.summary } : {}),
        ...(patch.lastMessage !== undefined ? { lastMessage: patch.lastMessage } : {}),
      };
    });
    if (!perAccount.size) liveRoomPatches.delete(accountId);
    return changed ? merged : rooms;
  };
  const transient = (error) => [408, 425, 429, 502, 503, 504].includes(error.status);
  const clientRevision = new Map();
  const bump = (id) => {
    clientRevision.set(id, (clientRevision.get(id) ?? 0) + 1);
    bumpScope(id);
  };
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
          if (isAuthError(error)) authFailed.set(id, error);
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
  function clearRocketWorkspaceTimer(id) {
    const timer = rocketWorkspaceTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      rocketWorkspaceTimers.delete(id);
    }
  }
  function scheduleRocketWorkspacePublish(id) {
    if (closed) return;
    if (rocketLiveWorkspaceDelayMs <= 0) {
      clearRocketWorkspaceTimer(id);
      publish("workspace", undefined, { accountId: id });
      return;
    }
    if (rocketWorkspaceTimers.has(id)) return;
    const timer = setTimeout(() => {
      rocketWorkspaceTimers.delete(id);
      if (closed) return;
      publish("workspace", undefined, { accountId: id });
    }, rocketLiveWorkspaceDelayMs);
    timer.unref?.();
    rocketWorkspaceTimers.set(id, timer);
  }
  function stop(id) {
    clearRetry(id);
    clearRocketWorkspaceTimer(id);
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
          if (isAuthError(error)) {
            publish("workspace", undefined, { accountId: account.id });
            return;
          }
          scheduleWatchRetry(account);
        });
    else
      void workspace.rooms(account).catch((error) => {
        log.warn("watch.rooms_error", { accountId: account.id, source: account.source, error });
        if (isAuthError(error)) {
          publish("workspace", undefined, { accountId: account.id });
          return;
        }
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
            if (rid && event.type === "dialog-reactions") {
              publish("dialog-reactions", publicChatId(account.id, rid), {
                unreadReactions: event.unreadReactions,
              });
              return;
            }
            if (rid && event.type === "pins") {
              dropCachedValues(account.id, "pinned:" + rid);
              publish("pins", publicChatId(account.id, rid));
              return;
            }
            if (!rid && event.type === "delete" && Array.isArray(event.deletedMessageIds) && event.deletedMessageIds.length) {
              const unscopedIds = event.deletedMessageIds.map((mid) => String(mid)).filter(Boolean);
              const matches = store.seenMessagesByIds?.(account.id, unscopedIds) ?? [];
              const byRid = new Map();
              for (const m of matches) {
                const [, matchedRid] = splitChatId(m.chat);
                if (!matchedRid || matchedRid.startsWith("c:")) continue;
                const list = byRid.get(matchedRid) ?? [];
                list.push(String(m.messageId));
                byRid.set(matchedRid, list);
              }
              for (const [targetRid, targetIds] of byRid) {
                const targetChatId = publicChatId(account.id, targetRid);
                const tombstones = captureDeletedMessages(account.id, targetRid, targetIds);
                removeCachedHistoryMessages(account.id, targetRid, targetIds, tombstones);
                dropCachedValues(account.id, "pinned:" + targetRid);
                dropCachedValues(account.id, "threads:" + targetRid);
                liveRoomPatches.get(account.id)?.delete(targetRid);
                publish("messages", targetChatId, {
                  deletedMessageIds: targetIds,
                  ...(tombstones.length ? { deletedMessages: tombstones } : {}),
                });
              }
              publish("workspace", undefined, { accountId: account.id });
              return;
            }
            if (rid) {
              const chatId = publicChatId(account.id, rid);
              const room = (store.cached(account.id, "rooms") ?? []).find((r) => r.id === rid);
              const cachedBeforeDrop =
                event.type === "message"
                  ? store.cached(account.id, "history:" + rid, JSON.stringify([50, null]))
                  : null;
              const deletedIds =
                Array.isArray(event.deletedMessageIds) && event.deletedMessageIds.length
                  ? event.deletedMessageIds.map((mid) => String(mid)).filter(Boolean)
                  : event.type === "delete" && event.messageId
                    ? [String(event.messageId)]
                    : [];
              let deletedTombstones = [];
              if (event.type === "delete" || deletedIds.length) {
                if (deletedIds.length) {
                  deletedTombstones = captureDeletedMessages(account.id, rid, deletedIds);
                  removeCachedHistoryMessages(account.id, rid, deletedIds, deletedTombstones);
                } else if (event.type === "delete") {
                  dropCache(account.id, "history:" + rid);
                }
                dropCachedValues(account.id, "pinned:" + rid);
                dropCachedValues(account.id, "threads:" + rid);
                liveRoomPatches.get(account.id)?.delete(rid);
              }
              if (event.type === "message") {
                if (Array.isArray(event.liveMessages) && event.liveMessages.length) {
                  if (account.source === "Rocket.Chat") {
                    event.liveMessages = store.rocketMessages(
                      account.id, chatId, event.liveMessages, room?.type === "Direct message",
                    );
                  }
                  const enrichedLive = [];
                  const toRemember = [];
                  for (const lm of event.liveMessages) {
                    if (isRemovedMessage(lm)) {
                      const [tomb] = captureDeletedMessages(account.id, rid, [lm.id]);
                      liveRoomPatches.get(account.id)?.delete(rid);
                      dropCachedValues(account.id, "pinned:" + rid);
                      enrichedLive.push(
                        tomb
                          ? {
                              ...lm,
                              kind: "removed",
                              deletedAt: tomb.deletedAt,
                              deletedContent: tomb.deletedContent,
                            }
                          : lm,
                      );
                    } else {
                      toRemember.push(lm);
                      enrichedLive.push(lm);
                    }
                  }
                  if (toRemember.length) store.rememberMessages?.(account.id, chatId, toRemember);
                  event.liveMessages = enrichedLive;
                  upsertCachedHistory(account.id, rid, enrichedLive, account.source);
                  if (enrichedLive.some((m) => m.parent)) {
                    dropCachedValues(account.id, "threads:" + rid);
                  }
                } else if (!deletedIds.length) {
                  dropCache(account.id, "history:" + rid);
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
                    !isRemovedMessage(liveMsg) &&
                    !(account.source === "Rocket.Chat" && liveMsg.parent && rocketThreadRelevant === false)
                  ) {
                    recordLiveRoomPatch(account.id, rid, liveMsg, {
                      isThreadReply: Boolean(
                        account.source === "Rocket.Chat" && liveMsg.parent && !liveMsg.raw?.tshow,
                      ),
                      isEdit: isEventUpdate,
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
              const hasLivePayload =
                Array.isArray(event.liveMessages) && event.liveMessages.length > 0;
              publish(
                "messages",
                chatId,
                deletedIds.length
                  ? {
                      deletedMessageIds: deletedIds,
                      ...(deletedTombstones.length ? { deletedMessages: deletedTombstones } : {}),
                    }
                  : hasLivePayload
                    ? { fromLive: true }
                    : undefined,
              );
            }
            const eventType = event.type ?? event.kind;
            if (!rid || ["message", "delete", "rooms", "resync"].includes(eventType)) {
              const hasLiveMessages = Array.isArray(event.liveMessages) && event.liveMessages.length > 0;
              const isKnownRocketRoom =
                account.source === "Rocket.Chat" &&
                eventType === "message" &&
                Boolean(rid) &&
                hasLiveMessages &&
                (store.cached(account.id, "rooms") ?? []).some((r) => r.id === rid);
              if (isKnownRocketRoom) {
                scheduleRocketWorkspacePublish(account.id);
              } else {
                clearRocketWorkspaceTimer(account.id);
                publish("workspace", undefined, { accountId: account.id });
              }
            }
          },
          { signal: controller.signal },
        ),
      )
      .catch((error) => {
        if (!controller.signal.aborted) {
          log.warn("watch.error", { accountId: account.id, source: account.source, error });
          streams.delete(account.id);
          if (isAuthError(error)) {
            publish("workspace", undefined, { accountId: account.id });
            return;
          }
          scheduleWatchRetry(account);
        }
      });
  }
  const outbox = createOutbox(store, (chat, body) => workspace.chat(chat, "send", body), publish, {
    logger: rootLog,
  });
  const uploads = createUploadDelivery(store);
  const workspace = {
    outbox,
    cancelUpload: uploads.cancel,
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
        for (const id of [...rocketWorkspaceTimers.keys()]) clearRocketWorkspaceTimer(id);
      }
    },
    async invalidateAccount(id) {
      log.info("account.invalidate", { accountId: id });
      stop(id);
      pendingRooms.delete(id);
      roomRateLimits.delete(id);
      authFailed.delete(id);
      const previous=clients.get(id);
      clients.delete(id);
      bump(id);
      if(previous)await previous.then(client=>client.close?.(),()=>{});
      const account = store.accounts().find((a) => a.id === id);
      if (account) {
        if (shouldWatch()) ensureAccountWatch(account);
        outbox.retryAuthFailed?.(id);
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
          for (const id of [...rocketWorkspaceTimers.keys()]) clearRocketWorkspaceTimer(id);
        }
      };
    },
    async rooms(account) {
      const authFailure = authFailed.get(account.id);
      if (authFailure) throw authFailure;
      const limited = roomRateLimits.get(account.id);
      if (limited?.retryAt > Date.now()) throw limited;
      roomRateLimits.delete(account.id);
      const existingPending = pendingRooms.get(account.id);
      let pending = existingPending?.promise;
      if (!pending) {
        const startedAt = Date.now();
        const entry = { promise: null };
        pending = (async () => {
          const client = await provider(account.id);
          const rawRooms = await client.rooms();
          // A newer live preview may hide a receipt for the previous head.
          if (account.source === "Rocket.Chat" && pendingRooms.get(account.id) === entry && !closed)
            store.rememberRocketRooms(account.id, rawRooms);
          const previous = store.cached(account.id, "rooms") ?? [];
          const preserved =
            account.source === "Rocket.Chat"
              ? preserveRocketThreadActivity(previous, rawRooms)
              : rawRooms;
          const rooms = mergeLiveRoomPatches(account.id, preserved, { consume: true });
          log.debug("rooms.sync", {
            accountId: account.id,
            source: account.source,
            count: rooms.length,
            ms: Date.now() - startedAt,
          });
          if (pendingRooms.get(account.id) === entry && !closed) {
            const visible = new Set(rooms.map((r) => r.id));
            for (const room of previous)
              if (!visible.has(room.id)) dropCache(account.id, "history:" + room.id);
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
          if (isAuthError(error)) authFailed.set(account.id, error);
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
      if (account.source === "Rocket.Chat") rooms = store.rocketRooms(account.id, rooms);
      const prefs=store.chatPrefsForAccount(account.id);
      const now = Date.now();
      return rooms.map((room) => {
        const id = publicChatId(account.id, room.id);
        const pref = prefs.get(id);
        const normalizedSummary = formatMessagePreview(room.lastMessage) || room.summary || "";
        return {
          ...room,
          summary: normalizedSummary,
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
            const authError = isAuthError(e);
            a.error = authError
              ? "Sign in again"
              : e.status === 403
                ? "Permission denied"
                : e.status === 429
                  ? "Temporarily rate limited"
                  : "Unable to load chats";
            if (e.status === 429 && Number.isFinite(e.retryAt)) a.retryAt = e.retryAt;
            if (authError || e.status === 403) dropCache(a.id);
            const cached = !authError && transient(e) ? store.cached(a.id, "rooms") : undefined;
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
      authFailed.delete(id);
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
      let client;
      try {
        client = await provider(id);
        await client.logout();
      } catch (e) {
        if (!isAuthError(e)) throw e;
      }
      stop(id);
      clients.delete(id);
      pendingRooms.delete(id);
      roomRateLimits.delete(id);
      authFailed.delete(id);
      bump(id);
      await client?.close?.().catch(() => {});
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
      if (action === "folderAction" || (action === "accountTools" &&
          ["join-folder-invite", "join-folder-updates"].includes(args[0]?.action))) {
        dropCachedValues(id, "folders");
      }
      if (["createRoom", "join", "folderAction", "openDirectMessage"].includes(action) ||
          (action==="accountTools" && (telegramAccountMutations.has(args[0]?.action) ||
            (args[0]?.action==="read-time-privacy" && args[0].hidden!==undefined))))
        publish("workspace", undefined, { accountId: id });
      return value;
    },
    openChat(id, { count = 50 } = {}) {
      const [account, peer] = splitChatId(id);
      const acc = store.account(account);
      const cached = store.cached(account, "history:" + peer, JSON.stringify([count, null]));
      const attachTranscriptions = (messages) => {
        if (!Array.isArray(messages) || !messages.length || typeof store.getTranscriptions !== "function") {
          return messages;
        }
        const voiceIds = messages.filter((m) => m?.kind === "voice" && m?.id).map((m) => String(m.id));
        if (!voiceIds.length) return messages;
        const map = store.getTranscriptions(id, voiceIds);
        if (!map.size) return messages;
        return messages.map((m) => {
          if (m?.kind !== "voice" || !m?.id) return m;
          const tr = map.get(String(m.id));
          return tr ? { ...m, transcription: tr } : m;
        });
      };
      return {
        history: cached
          ? {
              ...cached,
              messages: attachTranscriptions(
                mergeDeletedIntoMessages(id, acc.source, acc.source === "Rocket.Chat"
                  ? store.rocketMessages(account, id, cached.messages ?? [])
                  : cached.messages ?? [], {
                  hasRequestCursor: false,
                  hasNextCursor: Boolean(cached.cursor),
                }),
              ),
            }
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
        const { text, id: requestId, threadId, quoteMessageId } = body;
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
        args = [
          text,
          {
            id: stableId,
            threadId,
            ...(quoteMessageId ? { quoteMessageId } : {}),
            ...(body.mentions?.length && { mentions: body.mentions }),
          },
        ];
      }
      const cacheHistory = action === "history";
      const scope = "history:" + peer;
      const revision = clientRevision.get(account);
      const historyGen = cacheHistory ? currentScopeGen(account, scope) : undefined;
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
      const callArgs = [...args];
      const makeUploadProgress = (uploadId) => {
        let lastPct = -2;
        let lastStage = "";
        let lastEmit = 0;
        const onProgress = (progress, stage = "uploading") => {
          if (closed) return;
          const now = Date.now();
          const pct = progress < 0 ? -1 : Math.max(0, Math.min(100, Math.round(progress * 100)));
          if (
            stage === lastStage &&
            pct === lastPct &&
            now - lastEmit < 1000
          ) {
            return;
          }
          if (
            stage === lastStage &&
            pct > 0 &&
            pct < 100 &&
            now - lastEmit < 80
          ) {
            return;
          }
          lastPct = pct;
          lastStage = stage;
          lastEmit = now;
          publish("upload-progress", id, { uploadId, progress, stage });
        };
        publish("upload-progress", id, { uploadId, progress: 0, stage: "uploading" });
        return onProgress;
      };
      const uploadIndex = action === "upload" ? 6 : action === "uploadAlbum" ? 5 : -1;
      const uploadId = uploadIndex >= 0 ? callArgs[uploadIndex] : undefined;
      if (action === "edit" && callArgs[2] && typeof callArgs[2] === "object" && typeof callArgs[2].uploadId === "string") {
        const { uploadId, ...rest } = callArgs[2];
        callArgs[2] = { ...rest, onProgress: makeUploadProgress(uploadId) };
      }
      try {
        if (typeof uploadId === "string" && uploadId) {
          const result = await uploads.run(id, action, args, uploadId, (delivery) => {
            const progress = makeUploadProgress(uploadId);
            callArgs[uploadIndex] = (fraction, stage) => {
              if (stage === "sending") delivery.sending();
              progress(fraction, stage);
            };
            return client[action](peer, ...callArgs, delivery);
          });
          value = result.value;
          if (result.replay) {
            return value?.messages
              ? { ...value, messages: value.messages.map((m) => ({ ...m, chatId: id })) }
              : { ...value, chatId: id };
          }
        } else if (kvCacheSpec) {
          value = await dedupedCachedRead(
            account,
            kvCacheSpec.scope,
            kvCacheSpec.key,
            kvCacheSpec.ttlMs,
            () => client[action](peer, ...callArgs),
          );
        } else {
          value = await client[action](peer, ...callArgs);
        }
        if (
          cacheHistory &&
          revision === clientRevision.get(account) &&
          historyGen === currentScopeGen(account, scope) &&
          !closed
        )
          store.cache(account, scope, page, value);
      } catch (error) {
        if (error.status === 401 || error.status === 403 || error.status === 404)
          dropCache(account, scope);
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
      if (!closed && revision === clientRevision.get(account) && Array.isArray(value?.messages) &&
          store.account(account).source === "Rocket.Chat") {
        value = { ...value, messages: store.rocketMessages(account, id, value.messages) };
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
          const participatingTids = new Set();
          for (const m of value.messages) {
            const tid = m.parent || (m.raw?.tcount ? m.id : undefined);
            if (!tid) continue;
            const participating =
              m.mine ||
              m.threadParticipating ||
              (myUserId && Array.isArray(m.raw?.replies) && m.raw.replies.includes(myUserId));
            if (participating) participatingTids.add(String(tid));
          }
          if (participatingTids.size) {
            store.markThreadsParticipated(account, id, [...participatingTids]);
          }
        }
      }
      let localDeletedTombstones = [];
      if (action === "remove" && args[0] && !closed) {
        localDeletedTombstones = captureDeletedMessages(account, peer, [String(args[0])]);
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
        if (["remove", "react", "star", "pin"].includes(action)) {
          if (action === "remove" && args[0]) {
            removeCachedHistoryMessages(account, peer, [String(args[0])], localDeletedTombstones);
            liveRoomPatches.get(account)?.delete(peer);
          } else {
            dropCache(account, scope);
          }
        } else if (["send", "upload", "edit"].includes(action)) {
          if (value?.id) {
            const source = store.account(account).source;
            store.rememberMessages?.(account, id, [value]);
            upsertCachedHistory(account, peer, [value], source);
            if (action === "send" || action === "upload" || action === "edit") {
              recordLiveRoomPatch(account, peer, value, {
                isThreadReply: Boolean(source === "Rocket.Chat" && value.parent && !value.raw?.tshow),
                isEdit: action === "edit",
              });
            }
          } else {
            dropCache(account, scope);
          }
        } else if (action === "uploadAlbum" && Array.isArray(value?.messages) && value.messages.length) {
          const source = store.account(account).source;
          store.rememberMessages?.(account, id, value.messages);
          upsertCachedHistory(account, peer, value.messages, source);
          recordLiveRoomPatch(account, peer, value.messages[value.messages.length - 1], {
            isThreadReply: Boolean(
              source === "Rocket.Chat" && value.messages[0]?.parent && !value.messages[0]?.raw?.tshow,
            ),
          });
        } else if (action === "forward") {
          const toPeer = args[1]?.toPeerId;
          if (toPeer) {
            const source = store.account(account).source;
            if (value?.id) {
              store.rememberMessages?.(account, publicChatId(account, toPeer), [value]);
              upsertCachedHistory(account, toPeer, [value], source);
              recordLiveRoomPatch(account, toPeer, value);
            } else {
              dropCache(account, "history:" + toPeer);
            }
          }
        }
        if (action === "pin" || action === "remove") {
          dropCachedValues(account, "pinned:" + peer);
        }
        if (action === "star") {
          dropCachedValues(account, "starred:" + peer);
        }
        if (
          action === "read" ||
          action === "unread" ||
          action === "remove" ||
          (action === "send" && args[1]?.threadId) ||
          (action === "upload" && args[2])
        ) {
          dropCachedValues(account, "threads:" + peer);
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
                        userMentions: 0,
                        groupMentions: 0,
                        ...(args[0]?.readThreads === false ? {} : { unreadThreads: undefined }),
                      }
                    : { unreadMark: true };
                return { ...room, ...updates };
              }),
            );
          }
        }
        if (action === "pin" || action === "remove") publish("pins", id);
        if (action === "forward") {
          const toPeer = args[1]?.toPeerId;
          if (toPeer) publish("messages", publicChatId(account, toPeer));
        } else if (action !== "read" && action !== "unread") {
          publish(
            "messages",
            id,
            action === "remove" && args[0]
              ? {
                  deletedMessageIds: [String(args[0])],
                  ...(localDeletedTombstones.length ? { deletedMessages: localDeletedTombstones } : {}),
                }
              : action === "edit" && value?.id
                ? { isUpdate: true, message: { ...value, chatId: id } }
                : uploadId ? { uploadId }
                : sendRequestId ? { requestId: sendRequestId } : undefined,
          );
        }
        publish("workspace", undefined, { accountId: account });
      }
      if (value?.messages) {
        const attachTranscriptions = (messages) => {
          if (!Array.isArray(messages) || !messages.length || typeof store.getTranscriptions !== "function") {
            return messages;
          }
          const voiceIds = messages.filter((m) => m?.kind === "voice" && m?.id).map((m) => String(m.id));
          if (!voiceIds.length) return messages;
          const map = store.getTranscriptions(id, voiceIds);
          if (!map.size) return messages;
          return messages.map((m) => {
            if (m?.kind !== "voice" || !m?.id) return m;
            const tr = map.get(String(m.id));
            return tr ? { ...m, transcription: tr } : m;
          });
        };
        if (!closed && ["history", "around", "thread", "topic"].includes(action)) {
          const acc = store.account(account);
          store.rememberMessages?.(account, id, value.messages);
          const merged = mergeDeletedIntoMessages(id, acc.source, value.messages, {
            ...(action === "thread" ? { parent: args[0] } : {}),
            ...(action === "topic" ? { topicId: args[0] } : {}),
            hasRequestCursor: Boolean(
              action === "history"
                ? args[0]?.cursor
                : action === "around",
            ),
            hasNextCursor: Boolean(value.cursor),
          });
          return { ...value, messages: attachTranscriptions(merged) };
        }
        return {
          ...value,
          messages: attachTranscriptions(value.messages.map((m) => ({ ...m, chatId: id }))),
        };
      }
      if (action === "forward" && args[1]?.toPeerId && value?.id) {
        return { ...value, chatId: publicChatId(account, args[1].toPeerId) };
      }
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
      for (const id of [...rocketWorkspaceTimers.keys()]) clearRocketWorkspaceTimer(id);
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
