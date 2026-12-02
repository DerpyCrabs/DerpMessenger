import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { Schema } from "effect";
import { accountKey, ApiError } from "./store.mjs";
const strict = { onExcessProperty: "error" };
const decodeStep = Schema.decodeUnknownSync(Schema.Union([
  Schema.Struct({ qr: Schema.Literal(true) }),
  Schema.Struct({ code: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(32)) }),
  Schema.Struct({ password: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)) }),
]), strict);
const decodeLogin = Schema.decodeUnknownSync(Schema.Union([
  Schema.Struct({ phone: Schema.String.check(Schema.isPattern(/^\+[1-9]\d{5,14}$/)) }),
  Schema.Struct({ method: Schema.Literal("qr") }),
]), strict);
export function telegramAccounts(
  store,
  directory,
  publish,
  open = async (account) => {
    const { connectTelegram } = await import("./telegram/provider.ts");
    return connectTelegram(account, { directory });
  },
  { flowTTL = 600000, invalidate = async () => {} } = {},
) {
  const pending = new Map();
  const committing = new Map();
  const configured = Boolean(process.env.TELEGRAM_API_ID && process.env.TELEGRAM_API_HASH);
  async function discard(flowId, entry) {
    if (entry.disposal) return entry.disposal;
    pending.delete(flowId);
    clearTimeout(entry.timeout);
    return (entry.disposal = (async () => {
      try {
        await entry.provider?.close();
      } finally {
        await rm(join(directory, "telegram", entry.directoryId), { recursive: true, force: true });
      }
    })());
  }
  function ensureActive(entry) {
    if (entry.expired) throw new ApiError(404, "Sign-in attempt expired");
  }
  return {
    configured,
    async connect(account) {
      const p = await open(account);
      return {
        ...p,
        async download(id, mid, fileId, range) {
          const resource = await p.mediaResource(id, mid, fileId);
          const streamThreshold = 1024 * 1024;
          const canStreamFull =
            !range && Number.isSafeInteger(resource.size) && resource.size > streamThreshold;
          const full =
            canStreamFull || (range && Number.isSafeInteger(resource.size))
              ? undefined
              : await resource.read();
          const size = full?.size ?? resource.size;
          const isInlineMedia =
            /^(?:image\/(?:png|jpeg|webp|gif|avif)|video\/[\w.+-]+|audio\/[\w.+-]+)$/i.test(
              resource.mimeType,
            );
          const encodedName =
            typeof resource.fileName === "string" && resource.fileName.trim()
              ? "; filename*=UTF-8''" +
                encodeURIComponent(resource.fileName.trim()).replace(
                  /['()*]/g,
                  (c) => "%" + c.charCodeAt(0).toString(16),
                )
              : "";
          const headers = new Headers({
            "Content-Type": resource.mimeType || "application/octet-stream",
            "Accept-Ranges": "bytes",
            "X-Content-Type-Options": "nosniff",
            "Content-Disposition": (isInlineMedia ? "inline" : "attachment") + encodedName,
          });
          if (!range) {
            headers.set("Content-Length", String(size));
            if (canStreamFull) {
              const chunkSize = 1024 * 1024;
              let offset = 0;
              let cancelled = false;
              const stream = new ReadableStream({
                async pull(controller) {
                  if (cancelled || offset >= size) {
                    controller.close();
                    return;
                  }
                  const end = Math.min(size - 1, offset + chunkSize - 1);
                  const expected = end - offset + 1;
                  const part = await resource.read({ start: offset, end });
                  if (cancelled) return;
                  const bytes = new Uint8Array(await part.arrayBuffer());
                  if (!bytes.byteLength) {
                    controller.error(new ApiError(502, "Telegram returned an incomplete file stream"));
                    return;
                  }
                  offset += bytes.byteLength;
                  controller.enqueue(bytes);
                  if (bytes.byteLength < expected || offset >= size) {
                    controller.close();
                  }
                },
                cancel() {
                  cancelled = true;
                },
              });
              return new Response(stream, { headers });
            }
            return new Response(full, { headers });
          }
          const m = /^bytes=(\d*)-(\d*)$/.exec(range);
          const start = m?.[1] ? Number(m[1]) : Math.max(0, size - Number(m?.[2]));
          const end = m?.[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
          if (
            !m ||
            !(m[1] || m[2]) ||
            !Number.isSafeInteger(start) ||
            !Number.isSafeInteger(end) ||
            start > end ||
            start >= size
          ) {
            headers.set("Content-Range", "bytes */" + size);
            return new Response(null, { status: 416, headers });
          }
          headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
          headers.set("Content-Length", String(end - start + 1));
          const body = full ? full.slice(start, end + 1) : await resource.read({ start, end });
          if (body.size !== end - start + 1)
            throw new ApiError(502, "Telegram returned an incomplete media range");
          return new Response(body, { headers, status: 206 });
        },
        async history(id, opts) {
          const page = await p.history(id, opts);
          return {
            messages: page.messages.sort((a, b) => a.timestamp - b.timestamp),
            cursor: page.cursor?.next ?? null,
          };
        },
        async send(id, text, opts) {
          return p.send(id, text, {
            threadId: opts.threadId,
            mentions: opts.mentions,
            randomId: opts.id
              ? BigInt.asIntN(64, BigInt("0x" + opts.id.slice(0, 16))).toString()
              : undefined,
          });
        },
        updates: (_ids, cb, { signal }) =>
          p.updates((batch) => {
            let resync = false;
            let roomsChanged = false;
            const changedPeers = new Set();
            const changedPins = new Set();
            const incomingByPeer = new Map();
            const liveByPeer = new Map();
            const hasNewByPeer = new Set();
            for (const update of batch.updates) {
              if (update.type === "presence-changed") continue;
              if (
                update.type === "read-history" ||
                update.type === "dialog-unread-mark" ||
                update.type === "dialog-changed" ||
                update.type === "dialog-pinned" ||
                update.type === "mute-changed"
              ) {
                roomsChanged = true;
                continue;
              }
              const peerId = update.message?.peerId ?? update.peerId;
              if (peerId && update.type === "pinned-messages") changedPins.add(peerId);
              if (
                peerId &&
                (update.type === "new-message" || update.type === "edit-message") &&
                update.message
              ) {
                if (update.type === "new-message") hasNewByPeer.add(peerId);
                const dto = p.normalizeMessage?.(update.message);
                if (dto) {
                  const list = liveByPeer.get(peerId) ?? [];
                  list.push(dto);
                  liveByPeer.set(peerId, list);
                }
              }
              if (peerId && update.type === "new-message" && update.message && !update.message.outgoing && !update.message.service) {
                const msg = update.message;
                incomingByPeer.set(peerId, {
                  id: String(msg.id),
                  mine: false,
                  system: false,
                  author: msg.senderName || "",
                  peerTitle: msg.peerTitle || "",
                  text: msg.text || "",
                  mediaKind: msg.media?.kind,
                  mentioned: Boolean(msg.unreadMention),
                  directMention: Boolean(msg.unreadMention),
                  broadcastMention: false,
                  replyToMessageId: msg.replyToMessageId ? String(msg.replyToMessageId) : undefined,
                  threadId: msg.topicId ? String(msg.topicId) : msg.replyToMessageId ? String(msg.replyToMessageId) : undefined,
                });
              }
              if (peerId && ["new-message", "edit-message", "delete-messages", "reaction-changed",
                "read-message-contents", "poll-changed", "pinned-messages", "widget-data"].includes(update.type)) {
                changedPeers.add(peerId);
                continue;
              }
              if (update.type !== "activity" && update.type !== "activity-ended") {
                resync = true;
                continue;
              }
              const a = update.activity ?? update;
              if (a.senderId?.startsWith("u:") && accountKey("tg", "telegram", a.senderId.slice(2)) === account.id) continue;
              const kind = {
                typing: "user-typing",
                uploading: "user-uploading",
                recording: "user-recording",
                "choosing-sticker": "user-choosing-sticker",
              }[a.kind];
              cb({
                type: "activity",
                roomId: a.peerId,
                senderId: a.senderId,
                name: a.senderName || a.senderId,
                activities: kind ? [kind] : [],
                threadId: a.topicId ? String(a.topicId) : undefined,
              });
            }
            for (const roomId of changedPins) cb({ type: "pins", roomId });
            for (const roomId of changedPeers) {
              const incoming = incomingByPeer.get(roomId);
              const liveMessages = liveByPeer.get(roomId);
              const isUpdate = Boolean(liveMessages?.length && !hasNewByPeer.has(roomId));
              cb({
                type: "message",
                roomId,
                ...(incoming ? { incoming } : {}),
                ...(liveMessages?.length ? { liveMessages } : {}),
                ...(isUpdate ? { isUpdate: true } : {}),
              });
            }
            if (resync) cb({ type: "resync" });
            else if (roomsChanged && !changedPeers.size) cb({ type: "rooms" });
          }, signal),
      };
    },
    async auth(flowId, input) {
      if (!flowId) {
        const login = decodeLogin(input);
        if (pending.size >= 8) throw new ApiError(429, "Too many active sign-in attempts");
        const directoryId = randomUUID();
        flowId = randomUUID();
        const entry = { directoryId, busy: true, work: Promise.withResolvers() };
        pending.set(flowId, entry);
        entry.timeout = setTimeout(() => {
          if (entry.committing) return;
          entry.expired = true;
          if (!entry.busy) void discard(flowId, entry).catch(() => {});
        }, flowTTL);
        entry.timeout.unref();
        try {
          entry.provider = await open({ session: { directoryId } });
          ensureActive(entry);
          const status =
            "phone" in login
              ? await entry.provider.requestCode(login.phone)
              : await entry.provider.qr();
          ensureActive(entry);
          entry.busy = false;
          entry.state = status.state;
          return { flowId, ...status };
        } catch (e) {
          await discard(flowId, entry);
          throw e;
        } finally {
          entry.work.resolve();
        }
      }
      const entry = pending.get(flowId);
      if (!entry || entry.expired) throw new ApiError(404, "Sign-in attempt expired");
      if (entry.busy) throw new ApiError(409, "Sign-in is in progress");
      const data = decodeStep(input);
      if (entry.state !== ("code" in data ? "code" : "qr" in data ? "qr" : "password"))
        throw new ApiError(409, "Unexpected sign-in step");
      entry.busy = true;
      entry.work = Promise.withResolvers();
      try {
        const status =
          "code" in data
            ? await entry.provider.submitCode(data.code)
            : "qr" in data
              ? await entry.provider.qr()
              : await entry.provider.submitPassword(data.password);
        ensureActive(entry);
        entry.state = status.state;
        if (status.state !== "authorized") return { flowId, ...status };
        const id = accountKey("tg", "telegram", String(status.userId));
        const profile = await entry.provider
          .accountTools?.({ action: "profile" })
          .catch(() => undefined);
        const displayName =
          [profile?.firstName, profile?.lastName].filter(Boolean).join(" ") ||
          profile?.username ||
          String(status.userId);
        const account = { id, source: "Telegram", name: displayName };
        ensureActive(entry);
        clearTimeout(entry.timeout);
        entry.committing = true;
        await entry.provider.close();
        const commit = (committing.get(id) ?? Promise.resolve())
          .catch(() => {})
          .then(async () => {
            ensureActive(entry);
            const existing = store.accounts().find((a) => a.id === id);
            const previous = existing ? store.account(id).session.directoryId : undefined;
            store.saveAccount({ ...account, session: { directoryId: entry.directoryId } });
            pending.delete(flowId);
            // Publish only after provider invalidation so the next list/history request reopens
            // the newly committed MTProto session under the same public account id.
            if (previous) {
              await invalidate(id);
              if (
                previous !== entry.directoryId &&
                /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(previous)
              )
                await rm(join(directory, "telegram", previous), { recursive: true, force: true });
            }
            publish("workspace");
            return { state: "authorized", account };
          });
        committing.set(id, commit);
        try {
          return await commit;
        } catch (e) {
          if (pending.has(flowId)) await discard(flowId, entry);
          throw e;
        } finally {
          if (committing.get(id) === commit) committing.delete(id);
        }
      } finally {
        entry.busy = false;
        try {
          if (entry.expired) await discard(flowId, entry);
        } finally {
          entry.work.resolve();
        }
      }
    },
    async close() {
      await Promise.allSettled(
        [...pending].map(async ([id, e]) => {
          e.expired = true;
          await e.work.promise;
          await discard(id, e);
        }),
      );
    },
  };
}
