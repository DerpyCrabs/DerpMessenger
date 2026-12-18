import { ApiError, isAuthError } from "./store.mjs";
import { noopLogger } from "./logger.mjs";

const TRANSIENT_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const TRANSIENT_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EPIPE", "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);
const TRANSIENT_MESSAGE_RE =
  /transport is not connected|websocket (?:failed|closed)|timed out|connection (?:lost|timed out|closed)|network|offline/i;
const PERMANENT_PROVIDER_RE = /\b(PEER_ID_INVALID|CHAT_WRITE_FORBIDDEN|USER_IS_BLOCKED|MESSAGE_TOO_LONG|CHANNEL_PRIVATE|INPUT_USER_DEACTIVATED|CHAT_SEND_PLAIN_FORBIDDEN|USER_BANNED_IN_CHANNEL|MSG_ID_INVALID)\b/;

function parseFloodWaitRetryAt(message) {
  const match = /FLOOD_WAIT(?:[_\s:]*(\d+))?/i.exec(message);
  if (!match) return undefined;
  if (match[1] === undefined) return Date.now() + 5000;
  const seconds = Number(match[1]);
  return Date.now() + (Number.isFinite(seconds) ? Math.max(1, seconds) * 1000 : 5000);
}

function classifyError(error) {
  const message = String(error?.message || "");
  const status = error?.status;
  if (isAuthError(error)) {
    return { kind: "permanent", reason: "Sign in again" };
  }
  if (Number.isInteger(status)) {
    if (status === 429) {
      const retryAt = Number.isFinite(error.retryAt) && error.retryAt > Date.now()
        ? error.retryAt
        : parseFloodWaitRetryAt(message) ?? Date.now() + 5000;
      return { kind: "rate-limited", retryAt };
    }
    const floodRetryAt = parseFloodWaitRetryAt(message);
    if (floodRetryAt !== undefined) {
      return { kind: "rate-limited", retryAt: floodRetryAt };
    }
    if (status >= 400 && status < 500 && ![408, 425, 429].includes(status)) {
      return { kind: "permanent", reason: "Delivery failed (" + status + ")" };
    }
    if (TRANSIENT_STATUS.has(status)) return { kind: "transient" };
  }
  const floodRetryAt = parseFloodWaitRetryAt(message);
  if (floodRetryAt !== undefined) {
    return { kind: "rate-limited", retryAt: floodRetryAt };
  }
  if (error?.permanent === true) {
    return { kind: "permanent", reason: error.message || "Delivery failed" };
  }
  if (PERMANENT_PROVIDER_RE.test(message)) {
    return { kind: "permanent", reason: "Delivery failed (" + message.match(PERMANENT_PROVIDER_RE)[1] + ")" };
  }
  const code = error?.code || error?.cause?.code;
  if (
    TRANSIENT_CODES.has(code) ||
    error?.name === "TimeoutError" ||
    error?.name === "AbortError" ||
    error?.kind === "transport" ||
    TRANSIENT_MESSAGE_RE.test(message)
  ) {
    return { kind: "transient" };
  }
  return { kind: "unknown", reason: message ? "Delivery failed: " + message.slice(0, 160) : "Delivery failed" };
}

function pendingMessage(row) {
  return {
    id: "outbox:" + row.request,
    requestId: row.request,
    chatId: row.chat,
    author: "You",
    timestamp: row.created,
    mine: true,
    kind: "text",
    text: row.body.text,
    parent: row.body.threadId,
    ...(row.body.mentions?.length ? { mentions: row.body.mentions } : {}),
    delivery: row.error ? "failed" : "queued",
    ...(row.error ? { error: row.error } : {}),
  };
}
export function createOutbox(
  store,
  send,
  publish,
  { interval = 5000, maxUnknownRetries = 3, logger } = {},
) {
  const log = (logger ?? noopLogger()).child("outbox");
  const processing = new Map();
  const dirtyChats = new Set();
  const sending = new Map();
  const rateLimitedUntil = new Map();
  const unknownAttempts = new Map();
  const waiters = new Map();
  const recentDelivered = new Map();
  let stopping = false;
  function resolveWaiters(attemptKey, value) {
    recentDelivered.set(attemptKey, { message: value ?? null, at: Date.now() });
    if (recentDelivered.size > 64) {
      recentDelivered.delete(recentDelivered.keys().next().value);
    }
    const list = waiters.get(attemptKey);
    if (!list) return;
    waiters.delete(attemptKey);
    for (const resolve of list) resolve(value);
  }
  function rememberRecentDelivered(attemptKey, message) {
    recentDelivered.set(attemptKey, { message: message ?? null, at: Date.now() });
    if (recentDelivered.size > 64) {
      recentDelivered.delete(recentDelivered.keys().next().value);
    }
  }
  function deliver(chat) {
    const active = processing.get(chat);
    if (active) {
      dirtyChats.add(chat);
      return active;
    }
    dirtyChats.delete(chat);
    const job = Promise.resolve()
      .then(async () => {
        while (!stopping) {
          const until = rateLimitedUntil.get(chat);
          if (until && until > Date.now()) return;
          rateLimitedUntil.delete(chat);
          const row = store.nextQueued(chat);
          if (!row) return;
          const attemptKey = chat + "\0" + row.request;
          sending.set(chat, row.request);
          const startedAt = Date.now();
          let delivered;
          try {
            delivered = await send(chat, row.body);
          } catch (error) {
            const classification = classifyError(error);
            const ms = Date.now() - startedAt;
            if (classification.kind === "permanent") {
              unknownAttempts.delete(attemptKey);
              store.failQueued(row, classification.reason);
              log.error("deliver.permanent_failure", {
                chatId: chat,
                requestId: row.request,
                reason: classification.reason,
                ms,
                error,
              });
              publish("outbox", chat, {
                requestId: row.request,
                action: "failed",
                pendingCount: store.outbox(chat).length,
              });
              resolveWaiters(attemptKey, null);
              continue;
            }
            if (classification.kind === "rate-limited") {
              rateLimitedUntil.set(chat, classification.retryAt);
              log.warn("deliver.rate_limited", {
                chatId: chat,
                requestId: row.request,
                retryAt: classification.retryAt,
                ms,
              });
              resolveWaiters(attemptKey, null);
              return;
            }
            if (classification.kind === "unknown") {
              const attempts = (unknownAttempts.get(attemptKey) ?? 0) + 1;
              if (attempts >= maxUnknownRetries) {
                unknownAttempts.delete(attemptKey);
                store.failQueued(row, classification.reason);
                log.error("deliver.exhausted", {
                  chatId: chat,
                  requestId: row.request,
                  attempts,
                  reason: classification.reason,
                  ms,
                  error,
                });
                publish("outbox", chat, {
                  requestId: row.request,
                  action: "failed",
                  pendingCount: store.outbox(chat).length,
                });
                resolveWaiters(attemptKey, null);
                continue;
              }
              unknownAttempts.set(attemptKey, attempts);
              log.warn("deliver.unknown_retry", {
                chatId: chat,
                requestId: row.request,
                attempts,
                ms,
                error,
              });
              resolveWaiters(attemptKey, null);
              return;
            }
            log.warn("deliver.transient_retry", {
              chatId: chat,
              requestId: row.request,
              ms,
              error,
            });
            resolveWaiters(attemptKey, null);
            return;
          } finally {
            sending.delete(chat);
          }
          unknownAttempts.delete(attemptKey);
          store.clearQueued(chat, row.request);
          log.info("deliver.ok", {
            chatId: chat,
            requestId: row.request,
            messageId: delivered?.id,
            threadId: row.body?.threadId,
            ms: Date.now() - startedAt,
          });
          if (delivered) {
            rememberRecentDelivered(attemptKey, delivered);
            resolveWaiters(attemptKey, delivered);
            publish("message-delivered", chat, { requestId: row.request, message: delivered });
          } else {
            resolveWaiters(attemptKey, null);
          }
          publish("outbox", chat, {
            requestId: row.request,
            action: "delivered",
            pendingCount: store.outbox(chat).length,
          });
        }
      })
      .finally(() => {
        processing.delete(chat);
        if (!stopping && dirtyChats.delete(chat)) {
          void deliver(chat).catch(() => {});
        }
      });
    processing.set(chat, job);
    return job;
  }
  function waitFor(chat, request, timeoutMs = 800) {
    if (!chat || !request || timeoutMs <= 0) return Promise.resolve(null);
    const attemptKey = chat + "\0" + request;
    const recent = recentDelivered.get(attemptKey);
    if (recent && Date.now() - recent.at < 15_000) {
      return Promise.resolve(recent.message);
    }
    const until = rateLimitedUntil.get(chat);
    if (until && until > Date.now()) return Promise.resolve(null);
    return new Promise((resolve) => {
      let settled = false;
      const done = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        const set = waiters.get(attemptKey);
        if (set) {
          set.delete(done);
          if (!set.size) waiters.delete(attemptKey);
        }
        resolve(value);
      };
      const timeout = setTimeout(() => done(null), timeoutMs);
      timeout.unref?.();
      let set = waiters.get(attemptKey);
      if (!set) {
        set = new Set();
        waiters.set(attemptKey, set);
      }
      set.add(done);
    });
  }
  function resume() {
    return Promise.allSettled(store.queuedChats().map(deliver));
  }
  const timer = setInterval(() => void resume(), interval);
  timer.unref();
  return {
    enqueue(chat, body) {
      const row = store.enqueue(chat, body);
      log.info("enqueue", {
        chatId: chat,
        requestId: row.request,
        alreadyDelivered: Boolean(row.alreadyDelivered),
        threadId: body?.threadId,
        textLen: typeof body?.text === "string" ? body.text.length : 0,
      });
      if (row.alreadyDelivered) {
        return row.message ?? { ...pendingMessage(row), delivery: "sent" };
      }
      recentDelivered.delete(chat + "\0" + row.request);
      publish("outbox", chat, {
        requestId: row.request,
        action: "enqueued",
        pendingCount: store.outbox(chat).length,
      });
      void deliver(chat).catch(() => {});
      return pendingMessage(row);
    },
    list: (chat) => store.outbox(chat).map(pendingMessage),
    waitFor,
    async change(chat, request, retry) {
      if (sending.get(chat) === request) throw new ApiError(409, "Message delivery in progress");
      const changed = retry ? store.retryQueued(chat, request) : store.clearQueued(chat, request);
      if (!changed) throw new ApiError(404, "Queued message not found");
      log.info("change", { chatId: chat, requestId: request, action: retry ? "retry" : "cancel" });
      const attemptKey = chat + "\0" + request;
      unknownAttempts.delete(attemptKey);
      if (!retry) resolveWaiters(attemptKey, null);
      if (retry) {
        recentDelivered.delete(attemptKey);
        rateLimitedUntil.delete(chat);
      }
      publish("outbox", chat, {
        requestId: request,
        action: retry ? "retry" : "cancel",
        pendingCount: store.outbox(chat).length,
      });
      void deliver(chat).catch(() => {});
    },
    resume,
    retryAuthFailed(accountId) {
      const chats = store.retryAuthFailed?.(accountId) ?? [];
      for (const chat of chats) {
        rateLimitedUntil.delete(chat);
        publish("outbox", chat, {
          action: "retry",
          pendingCount: store.outbox(chat).length,
        });
        void deliver(chat).catch(() => {});
      }
      return chats.length;
    },
    async close() {
      stopping = true;
      clearInterval(timer);
      for (const key of [...waiters.keys()]) resolveWaiters(key, null);
      await Promise.allSettled(processing.values());
    },
  };
}
