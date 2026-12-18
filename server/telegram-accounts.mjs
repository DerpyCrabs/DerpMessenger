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
      const blockCache = new Map();
      const inFlightBlocks = new Map();
      let blockCacheBytes = 0;
      const MAX_BLOCK_CACHE_BYTES = 32 * 1024 * 1024;
      const BLOCK_CACHE_TTL_MS = 60_000;
      const BLOCK_SIZE = 512 * 1024;
      const pruneBlockCache = (now) => {
        for (const [k, entry] of blockCache) {
          if (entry.expiresAt <= now) {
            blockCache.delete(k);
            blockCacheBytes -= entry.bytes.byteLength;
          }
        }
      };
      const putCachedBlock = (key, bytes) => {
        if (!bytes.byteLength || bytes.byteLength > BLOCK_SIZE) return;
        const now = Date.now();
        pruneBlockCache(now);
        const prev = blockCache.get(key);
        if (prev) {
          blockCache.delete(key);
          blockCacheBytes -= prev.bytes.byteLength;
        }
        while (blockCache.size > 0 && blockCacheBytes + bytes.byteLength > MAX_BLOCK_CACHE_BYTES) {
          const oldestKey = blockCache.keys().next().value;
          const oldest = blockCache.get(oldestKey);
          blockCache.delete(oldestKey);
          blockCacheBytes -= oldest.bytes.byteLength;
        }
        if (blockCacheBytes + bytes.byteLength <= MAX_BLOCK_CACHE_BYTES) {
          blockCache.set(key, { bytes, expiresAt: now + BLOCK_CACHE_TTL_MS });
          blockCacheBytes += bytes.byteLength;
        }
      };
      const getCachedBlock = (key) => {
        const entry = blockCache.get(key);
        if (!entry) return null;
        if (entry.expiresAt <= Date.now()) {
          blockCache.delete(key);
          blockCacheBytes -= entry.bytes.byteLength;
          return null;
        }
        blockCache.delete(key);
        blockCache.set(key, entry);
        return entry.bytes;
      };
      const evictMessageBlocks = (id, mid) => {
        const prefix = `${id}\0${mid}\0`;
        for (const [key, entry] of blockCache) {
          if (key.startsWith(prefix)) {
            blockCache.delete(key);
            blockCacheBytes -= entry.bytes.byteLength;
          }
        }
        for (const key of inFlightBlocks.keys()) {
          if (key.startsWith(prefix)) inFlightBlocks.delete(key);
        }
      };
      return {
        ...p,
        async edit(id, mid, text, opts) {
          const edited = await p.edit(id, mid, text, opts);
          evictMessageBlocks(id, String(mid));
          return edited;
        },
        async download(id, mid, fileId, range, opts) {
          const fullStream = Boolean(opts?.fullStream);
          const resource = await p.mediaResource(id, mid, fileId);
          const cachePrefix = `${id}\0${mid}\0${fileId ?? ""}\0${resource.fileName ?? ""}\0${resource.size ?? ""}`;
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
            "Cache-Control": "private, max-age=3600",
            "X-Content-Type-Options": "nosniff",
            "Content-Disposition": (isInlineMedia ? "inline" : "attachment") + encodedName,
          });
          const maxBlockIndex = size > 0 ? Math.floor((size - 1) / BLOCK_SIZE) : -1;
          const readBlock = (blockIndex) => {
            const key = `${cachePrefix}:b:${blockIndex}`;
            const cached = getCachedBlock(key);
            if (cached) return Promise.resolve(cached);
            const existing = inFlightBlocks.get(key);
            if (existing) return existing;
            const blockStart = blockIndex * BLOCK_SIZE;
            const blockEnd = Math.min(size - 1, blockStart + BLOCK_SIZE - 1);
            const expectedLen = blockEnd - blockStart + 1;
            const promise = Promise.resolve()
              .then(() => resource.read({ start: blockStart, end: blockEnd }))
              .then(async (part) => {
                const bytes = new Uint8Array(await part.arrayBuffer());
                if (bytes.byteLength !== expectedLen) {
                  throw new ApiError(502, "Telegram returned an incomplete file stream");
                }
                putCachedBlock(key, bytes);
                return bytes;
              })
              .finally(() => {
                if (inFlightBlocks.get(key) === promise) inFlightBlocks.delete(key);
              });
            inFlightBlocks.set(key, promise);
            return promise;
          };
          const prefetchBlocks = (startBlock, count, limitBlock = maxBlockIndex) => {
            const cap = Math.min(maxBlockIndex, limitBlock);
            for (let i = 0; i < count; i++) {
              const idx = startBlock + i;
              if (idx > cap) break;
              const key = `${cachePrefix}:b:${idx}`;
              if (!getCachedBlock(key) && !inFlightBlocks.has(key)) {
                readBlock(idx).catch(() => {});
              }
            }
          };
          const readRangeFromBlocks = async (startPos, endPos) => {
            const firstBlock = Math.floor(startPos / BLOCK_SIZE);
            const lastBlock = Math.floor(endPos / BLOCK_SIZE);
            const totalLen = endPos - startPos + 1;
            if (firstBlock === lastBlock) {
              const block = await readBlock(firstBlock);
              const sliceStart = startPos - firstBlock * BLOCK_SIZE;
              return block.subarray(sliceStart, sliceStart + totalLen);
            }
            const indices = [];
            for (let b = firstBlock; b <= lastBlock; b++) indices.push(b);
            const blocks = await Promise.all(indices.map((b) => readBlock(b)));
            const out = new Uint8Array(totalLen);
            let writeOff = 0;
            for (let i = 0; i < blocks.length; i++) {
              const blockIndex = firstBlock + i;
              const blockStart = blockIndex * BLOCK_SIZE;
              const sliceStart = Math.max(0, startPos - blockStart);
              const sliceEnd = Math.min(blocks[i].byteLength, endPos - blockStart + 1);
              const piece = blocks[i].subarray(sliceStart, sliceEnd);
              out.set(piece, writeOff);
              writeOff += piece.byteLength;
            }
            return out;
          };
          const streamByteRange = (from, to) => {
            let offset = from;
            let cancelled = false;
            return new ReadableStream({
              async pull(controller) {
                if (cancelled || offset > to) {
                  controller.close();
                  return;
                }
                const blockIndex = Math.floor(offset / BLOCK_SIZE);
                const blockEnd = Math.min(to, (blockIndex + 1) * BLOCK_SIZE - 1);
                const currentPromise = readRangeFromBlocks(offset, blockEnd);
                // Keep 3 blocks (1.5 MiB) prefetched in-flight ahead of fullStream readers
                // (e.g. ffmpeg ping-ponging between video and audio tracks in MP4), and 2 blocks
                // ahead of sequential downloads after the initial 0-offset probe.
                const nextBlock = blockIndex + 1;
                const prefetchCount = fullStream
                  ? from === 0 && offset === 0
                    ? 0
                    : 3
                  : from === 0 && offset === 0
                    ? 0
                    : 2;
                const limitBlock = Math.floor(to / BLOCK_SIZE);
                if (prefetchCount > 0 && nextBlock <= limitBlock) {
                  prefetchBlocks(nextBlock, prefetchCount, limitBlock);
                }
                const bytes = await currentPromise;
                if (cancelled) return;
                if (!bytes.byteLength) {
                  controller.error(new ApiError(502, "Telegram returned an incomplete file stream"));
                  return;
                }
                offset += bytes.byteLength;
                controller.enqueue(bytes);
                if (offset > to) {
                  controller.close();
                }
              },
              cancel() {
                cancelled = true;
              },
            });
          };
          if (!range) {
            headers.set("Content-Length", String(size));
            if (canStreamFull) {
              return new Response(streamByteRange(0, size - 1), { headers });
            }
            return new Response(full, { headers });
          }
          const m = /^bytes=(\d*)-(\d*)$/.exec(range);
          const start = m?.[1] ? Number(m[1]) : Math.max(0, size - Number(m?.[2]));
          const hasExplicitEnd = Boolean(m?.[1] && m[2]);
          let end = hasExplicitEnd ? Math.min(Number(m[2]), size - 1) : size - 1;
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
          // Open-ended Range requests (e.g. <video> sending `Range: bytes=0-` or `bytes=524288-`)
          // stream lazily in 512 KiB blocks all the way to EOF (`size - 1`). Never artificially cap
          // open-ended 206 ranges (e.g. to 4 MiB), because browsers such as Firefox/Gecko treat a
          // truncated open-ended 206 completion as EOF (~20s playback cutoff on MP4 videos).
          // Block 0 still skips prefetching (`prefetchCount = 0`), so header probes that abort
          // immediately after reading `ftyp`/`moov` only fetch a single 512 KiB block.
          const rangeLen = end - start + 1;
          headers.set("Content-Range", `bytes ${start}-${end}/${size}`);
          headers.set("Content-Length", String(rangeLen));
          if (full) {
            const body = full.slice(start, end + 1);
            if (body.size !== rangeLen)
              throw new ApiError(502, "Telegram returned an incomplete media range");
            return new Response(body, { headers, status: 206 });
          }
          if (rangeLen > BLOCK_SIZE) {
            return new Response(streamByteRange(start, end), { headers, status: 206 });
          }
          const bytes = await readRangeFromBlocks(start, end);
          if (bytes.byteLength !== rangeLen)
            throw new ApiError(502, "Telegram returned an incomplete media range");
          return new Response(bytes, { headers, status: 206 });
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
        updates: (_ids, cb, { signal }) => {
          const RESYNC_COOLDOWN_MS = 2_000;
          let lastResyncAt = 0;
          let pendingResyncTimer;
          const clearResyncTimer = () => {
            if (pendingResyncTimer !== undefined) {
              clearTimeout(pendingResyncTimer);
              pendingResyncTimer = undefined;
            }
          };
          signal?.addEventListener?.("abort", clearResyncTimer, { once: true });
          const emitResync = (immediate = false) => {
            if (signal?.aborted) return;
            const now = Date.now();
            const elapsed = now - lastResyncAt;
            if (immediate || elapsed >= RESYNC_COOLDOWN_MS) {
              clearResyncTimer();
              lastResyncAt = now;
              cb({ type: "resync" });
              return;
            }
            if (pendingResyncTimer === undefined) {
              pendingResyncTimer = setTimeout(() => {
                pendingResyncTimer = undefined;
                if (signal?.aborted) return;
                lastResyncAt = Date.now();
                cb({ type: "resync" });
              }, RESYNC_COOLDOWN_MS - elapsed);
              pendingResyncTimer.unref?.();
            }
          };
          return p.updates((batch) => {
            let resync = false;
            let immediateResync = false;
            let roomsChanged = false;
            const changedPeers = new Set();
            const changedPins = new Set();
            const incomingByPeer = new Map();
            const liveByPeer = new Map();
            const deletedByPeer = new Map();
            const unscopedDeleted = new Set();
            const hasNewByPeer = new Set();
            for (const update of batch.updates) {
              if (update.type === "dialog-reactions") {
                cb({ type: "dialog-reactions", roomId: update.peerId, unreadReactions: update.unreadReactions });
                continue;
              }
              if (update.type === "presence-changed") continue;
              if (update.type === "connection-state" && !update.connected) continue;
              if (update.type === "engine-sync-recovered") {
                resync = true;
                immediateResync = true;
                continue;
              }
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
                update.type === "delete-messages" &&
                Array.isArray(update.messageIds) &&
                update.messageIds.length
              ) {
                if (peerId) {
                  const deleted = deletedByPeer.get(peerId) ?? new Set();
                  for (const id of update.messageIds) {
                    const sid = String(id);
                    evictMessageBlocks(peerId, sid);
                    deleted.add(sid);
                  }
                  deletedByPeer.set(peerId, deleted);
                } else {
                  for (const id of update.messageIds) {
                    const sid = String(id);
                    if (sid) unscopedDeleted.add(sid);
                  }
                  continue;
                }
              }
              if (
                peerId &&
                (update.type === "new-message" || update.type === "edit-message") &&
                update.message
              ) {
                if (update.type === "edit-message" && update.message.id !== undefined) {
                  evictMessageBlocks(peerId, String(update.message.id));
                }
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
            if (unscopedDeleted.size) {
              cb({ type: "delete", deletedMessageIds: [...unscopedDeleted] });
            }
            for (const roomId of changedPeers) {
              const incoming = incomingByPeer.get(roomId);
              const liveMessages = liveByPeer.get(roomId);
              const deletedMessageIds = deletedByPeer.has(roomId) ? [...deletedByPeer.get(roomId)] : undefined;
              const isUpdate = Boolean(liveMessages?.length && !hasNewByPeer.has(roomId));
              if (deletedMessageIds?.length && !liveMessages?.length && !incoming) {
                cb({ type: "delete", roomId, deletedMessageIds });
              } else {
                cb({
                  type: "message",
                  roomId,
                  ...(incoming ? { incoming } : {}),
                  ...(liveMessages?.length ? { liveMessages } : {}),
                  ...(deletedMessageIds?.length ? { deletedMessageIds } : {}),
                  ...(isUpdate ? { isUpdate: true } : {}),
                });
              }
            }
            if (resync) emitResync(immediateResync);
            else if (roomsChanged && !changedPeers.size) cb({ type: "rooms" });
          }, signal);
        },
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
