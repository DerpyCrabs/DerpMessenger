import { ApiError } from "./store.mjs";
import { noopLogger } from "./logger.mjs";

const TRANSIENT_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);
const TRANSIENT_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "EPIPE", "EHOSTUNREACH",
  "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT",
]);
const PERMANENT_PROVIDER_RE = /\b(PEER_ID_INVALID|CHAT_WRITE_FORBIDDEN|USER_IS_BLOCKED|MESSAGE_TOO_LONG|CHANNEL_PRIVATE|INPUT_USER_DEACTIVATED|CHAT_SEND_PLAIN_FORBIDDEN|USER_BANNED_IN_CHANNEL|MSG_ID_INVALID)\b/;

function classifyError(error) {
  const status = error?.status;
  if (Number.isInteger(status)) {
    if (status >= 400 && status < 500 && ![408, 425, 429].includes(status)) {
      return { kind: "permanent", reason: "Delivery failed (" + status + ")" };
    }
    if (status === 429) {
      const retryAt = Number.isFinite(error.retryAt) && error.retryAt > Date.now()
        ? error.retryAt
        : Date.now() + 5000;
      return { kind: "rate-limited", retryAt };
    }
    if (TRANSIENT_STATUS.has(status)) return { kind: "transient" };
  }
  if (error?.permanent === true) {
    return { kind: "permanent", reason: error.message || "Delivery failed" };
  }
  const message = String(error?.message || "");
  if (PERMANENT_PROVIDER_RE.test(message)) {
    return { kind: "permanent", reason: "Delivery failed (" + message.match(PERMANENT_PROVIDER_RE)[1] + ")" };
  }
  const code = error?.code || error?.cause?.code;
  if (TRANSIENT_CODES.has(code) || error?.name === "TimeoutError" || error?.name === "AbortError" || /FLOOD_WAIT/i.test(message)) {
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
  const sending = new Map();
  const rateLimitedUntil = new Map();
  const unknownAttempts = new Map();
  let stopping = false;
  function deliver(chat) {
    const active = processing.get(chat);
    if (active) return active;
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
              publish("outbox", chat);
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
                publish("outbox", chat);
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
              return;
            }
            log.warn("deliver.transient_retry", {
              chatId: chat,
              requestId: row.request,
              ms,
              error,
            });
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
            publish("message-delivered", chat, { requestId: row.request, message: delivered });
          }
          publish("outbox", chat);
        }
      })
      .finally(() => processing.delete(chat));
    processing.set(chat, job);
    return job;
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
      rateLimitedUntil.delete(chat);
      publish("outbox", chat);
      void deliver(chat).catch(() => {});
      return pendingMessage(row);
    },
    list: (chat) => store.outbox(chat).map(pendingMessage),
    async change(chat, request, retry) {
      if (sending.get(chat) === request) throw new ApiError(409, "Message delivery in progress");
      const changed = retry ? store.retryQueued(chat, request) : store.clearQueued(chat, request);
      if (!changed) throw new ApiError(404, "Queued message not found");
      log.info("change", { chatId: chat, requestId: request, action: retry ? "retry" : "cancel" });
      unknownAttempts.delete(chat + "\0" + request);
      if (retry) rateLimitedUntil.delete(chat);
      publish("outbox", chat);
      void deliver(chat).catch(() => {});
    },
    resume,
    async close() {
      stopping = true;
      clearInterval(timer);
      await Promise.allSettled(processing.values());
    },
  };
}
