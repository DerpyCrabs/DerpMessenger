import { messageCapabilities } from '../src/telegram/core/chatPermissions';
import { preparePhoto, readVideoMetadata, prepareRecording } from './node-media';
import { richControls } from '../../server/telegram/rich';
import { Effect, Exit, Layer, Scope, Stream } from 'effect';
import * as BrowserCrypto from '@effect/platform-browser/BrowserCrypto';
import { layerNodeWebSocketConstructor } from './nodeWebSocket';
import { randomBytes, randomUUID } from 'node:crypto';
import type {
  BotAction,
  FolderAction,
  TopicAction,
  GlobalSearch,
  SearchOffset,
} from '../../server/telegram/actions';
import type { TelegramForumOffset } from '../src/telegram/forums';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { CacheStoreError, type TransportSessionStorage } from '../src/telegram/persistence/store';
import { createWebTelegramTransport } from '../src/telegram/transports/webTelegramTransport';
import type {
  TelegramTransport,
  TelegramMessage,
  SyncCursor,
  TelegramPeer,
  ConversationViewSnapshot,
  TelegramTextFormat,
} from '../src/telegram/types';

import { makeMessagingEngine, MessagingEngineLayer } from '../src/telegram/core/engine';
import { messageMutations } from './message-mutations';
import { stickerModel } from './sticker-model';
import { stickerIndex } from './sticker-index';
import { nativeTools } from './native-tools';
import { accountCache } from './cache';

const platform = Layer.merge(BrowserCrypto.layer, layerNodeWebSocketConstructor);
export async function openTelegramAccount(
  options: {
    directory: string;
    apiId: number;
    apiHash: string;
    stickerModels?: string | undefined;
  },
  factory: (
    store: TransportSessionStorage,
  ) => Effect.Effect<
    TelegramTransport,
    unknown,
    Effect.Services<ReturnType<typeof createWebTelegramTransport>>
  > = (storage) => createWebTelegramTransport(storage, { preparePhoto, readVideoMetadata }),
) {
  const { directory, apiId, apiHash } = options;
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !apiHash)
    throw new Error('Telegram app credentials are required');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = join(directory, 'transport.sqlite');
  const db = new DatabaseSync(filename);
  chmodSync(filename, 0o600);
  db.exec(
    'PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS state (k TEXT PRIMARY KEY,v TEXT NOT NULL); CREATE TABLE IF NOT EXISTS peers (id TEXT PRIMARY KEY,data TEXT NOT NULL)',
  );
  const put = db.prepare('INSERT OR REPLACE INTO state VALUES (?,?)');
  const get = db.prepare('SELECT v FROM state WHERE k=?');
  const del = db.prepare('DELETE FROM state WHERE k=?');
  const set = (k: string, value: unknown) =>
    value === undefined ? del.run(k) : put.run(k, JSON.stringify(value));
  const read = <T = unknown>(k: string): T | undefined => {
    const result = get.get(k);
    return result ? (JSON.parse(String(result.v)) as T) : undefined;
  };
  const cache = <A>(operation: string, fn: () => A) =>
    Effect.try({
      try: fn,
      catch: () => new CacheStoreError({ operation, message: 'Telegram storage failed' }),
    });
  const cacheStore = accountCache(db);
  const storage = {
    loadTransportSession: cache('load', () => read('session')),
    saveTransportSession: (value: unknown) =>
      cache('save', () => {
        set('session', value);
      }),
  };
  const scope = Scope.makeUnsafe();
  const closeScope = () => Effect.runPromise(Scope.close(scope, Exit.void));
  let transport: TelegramTransport;
  let engine: Effect.Success<ReturnType<typeof makeMessagingEngine>>;
  let active: Promise<void> | undefined;
  const models = options.stickerModels;
  const index = models
    ? stickerIndex(db, {
        model: stickerModel(models, filename),
        online: () => engine.snapshot().online,
        packs: () => engine.getStickerPacks(),
        download: (sticker) =>
          cacheStore
            .loadBlob('sticker:' + sticker.id)
            .pipe(
              Effect.flatMap((blob) =>
                blob ? Effect.succeed(blob) : transport.downloadSticker(sticker),
              ),
            ),
      })
    : undefined;
  function authRequiredError(message = 'Telegram login required') {
    const error = new Error(message) as Error & { status?: number };
    error.status = 401;
    return error;
  }
  function startSync() {
    if (!active) {
      active = Effect.runPromise(engine.start({ apiId, apiHash }))
        .then(() => {
          const snapshot = engine.snapshot();
          if (snapshot.phase === 'unauthorized') throw authRequiredError();
          if (snapshot.phase !== 'ready')
            throw new Error(snapshot.error ?? 'Telegram sync could not start');
          index?.start();
        })
        .catch((error) => {
          active = undefined;
          throw error;
        });
    }
    return active;
  }
  try {
    const context = await Effect.runPromise(
      Layer.buildWithScope(Layer.merge(platform, MessagingEngineLayer), scope),
    );
    transport = await Effect.runPromise(
      factory(storage).pipe(Effect.provideContext(context), Scope.provide(scope)),
    );
    engine = await Effect.runPromise(
      makeMessagingEngine(transport, cacheStore, { manageTabLease: false }).pipe(
        Effect.provideContext(context),
        Scope.provide(scope),
      ),
    );
    transport = messageMutations(transport, engine.reconcileMessageMutation);
    if (await Effect.runPromise(cacheStore.loadAccountId())) {
      await startSync();
    } else {
      await Effect.runPromise(transport.connect({ apiId, apiHash }));
      if (await Effect.runPromise(transport.isAuthorized())) await startSync();
    }
  } catch (e) {
    try {
      await closeScope();
    } finally {
      db.close();
    }
    throw e;
  }
  const apps = new Map<
    string,
    {
      chatId: string;
      peer: TelegramPeer;
      bot: TelegramPeer;
      queryId?: string | undefined;
      simple: boolean;
      buttonText: string;
      randomId: string;
      sent: boolean;
      expires: number;
    }
  >();
  async function launchApp(
    request: import('../src/telegram/types').TelegramWebAppRequest,
    buttonText: string,
  ) {
    if (!transport.requestWebApp) throw new Error('Mini Apps unavailable');
    const result = await Effect.runPromise(transport.requestWebApp(request));
    for (const [key, app] of apps) if (app.expires < Date.now()) apps.delete(key);
    if (apps.size >= 64) apps.delete(apps.keys().next().value!);
    const sessionId = randomUUID();
    apps.set(sessionId, {
      chatId: request.peer.id,
      peer: request.peer,
      bot: request.bot,
      queryId: result.queryId,
      buttonText,
      simple: request.mode === 'simple',
      randomId: randomBytes(8).readBigInt64LE().toString(),
      sent: false,
      expires: Date.now() + 15 * 60000,
    });
    return { ...result, sessionId };
  }
  let closed = false;
  let qrController: AbortController | undefined, qrTask: Promise<void> | undefined;
  let qrError: unknown, qrEvent: import('../src/telegram/types').TelegramQrLogin | undefined;
  const qrReady = Promise.withResolvers<void>();
  async function qr() {
    if (closed || !transport.watchQrLogin) throw new Error('QR login unavailable');
    if (!qrTask) {
      qrController = new AbortController();
      qrTask = Effect.runPromise(
        transport.watchQrLogin().pipe(
          Stream.runForEach((event) =>
            Effect.sync(() => {
              qrEvent = event;
              qrReady.resolve();
            }),
          ),
        ),
        { signal: qrController.signal },
      )
        .then(
          () => {
            if (!qrEvent) qrError = new Error('QR login ended');
          },
          (error) => {
            qrError = error;
          },
        )
        .finally(() => qrReady.resolve());
    }
    await qrReady.promise;
    if (qrError) throw qrError;
    if (qrEvent?.type === 'authorized') {
      if (!active) await startSync();
      return status();
    }
    if (qrEvent?.type === 'password-required') return { state: 'password' as const };
    if (qrEvent?.type === 'token')
      return { state: 'qr' as const, url: qrEvent.url, expires: qrEvent.expires };
    throw new Error('QR login has no challenge');
  }
  async function close() {
    if (closed) return;
    closed = true;
    await index?.close();
    apps.clear();
    refreshedRichMessages.clear();
    verifiedMediaCache.clear();
    thumbBlobCache.clear();
    thumbBlobBytes = 0;
    inFlightThumbs.clear();
    qrController?.abort();
    await qrTask;
    try {
      if (active) await Effect.runPromise(engine.stop());
      else await Effect.runPromise(transport.disconnect());
    } finally {
      try {
        await closeScope();
      } finally {
        db.close();
      }
    }
  }
  async function status() {
    if (active) {
      const userId = await Effect.runPromise(cacheStore.loadAccountId());
      if (userId && engine.snapshot().phase === 'ready')
        return { state: 'authorized' as const, userId };
    }
    return { state: 'phone' as const };
  }
  function requireAccount() {
    if (closed || !active || engine.snapshot().phase !== 'ready') throw authRequiredError();
  }
  const peerById = db.prepare('SELECT data FROM peers WHERE id=?');
  const savePeer = db.prepare('INSERT OR REPLACE INTO peers VALUES (?,?)');
  const savedPeers = new Map<string, string>();
  function cachePeers(list: readonly { peer: TelegramPeer }[]) {
    const pending: [string, string][] = [];
    for (const dialog of list) {
      const json = JSON.stringify(dialog.peer);
      if (savedPeers.get(dialog.peer.id) !== json) {
        savedPeers.set(dialog.peer.id, json);
        pending.push([dialog.peer.id, json]);
      }
    }
    if (!pending.length) return;
    db.exec('BEGIN');
    try {
      for (const [id, json] of pending) savePeer.run(id, json);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
  async function dialogs(limit = 100) {
    requireAccount();
    const snap = engine.snapshot();
    const useLiveSnapshot =
      active &&
      snap.dialogs.length > 0 &&
      (!snap.online || snap.sync === 'current' || snap.sync === 'recovering') &&
      limit <= Math.max(100, snap.dialogs.length);
    const result = useLiveSnapshot
      ? { dialogs: snap.dialogs }
      : await Effect.runPromise(transport.getDialogs(limit));
    cachePeers(result.dialogs);
    return result;
  }
  async function peer(id: string): Promise<TelegramPeer> {
    requireAccount();
    let row = peerById.get(id);
    if (!row) {
      await dialogs();
      row = peerById.get(id);
    }
    if (!row) throw new Error('Telegram chat not found');
    return JSON.parse(String(row.data)) as TelegramPeer;
  }
  const MAX_CONCURRENT_THUMB_DOWNLOADS = 3;
  const THUMB_DOWNLOAD_TIMEOUT_MS = 8_000;
  const MAX_THUMB_CACHE_ENTRIES = 400;
  const MAX_THUMB_CACHE_BYTES = 16 * 1024 * 1024;
  let activeThumbDownloads = 0;
  const thumbWaiters: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  const thumbBlobCache = new Map<string, Blob>();
  let thumbBlobBytes = 0;
  const inFlightThumbs = new Map<string, Promise<Blob>>();
  function rememberThumbBlob(key: string, blob: Blob) {
    if (blob.size <= 0 || blob.size > 2 * 1024 * 1024) return;
    const existing = thumbBlobCache.get(key);
    if (existing) {
      thumbBlobBytes -= existing.size;
      thumbBlobCache.delete(key);
    }
    thumbBlobCache.set(key, blob);
    thumbBlobBytes += blob.size;
    while (
      thumbBlobCache.size > MAX_THUMB_CACHE_ENTRIES ||
      thumbBlobBytes > MAX_THUMB_CACHE_BYTES
    ) {
      const oldestKey = thumbBlobCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = thumbBlobCache.get(oldestKey);
      if (oldest) thumbBlobBytes -= oldest.size;
      thumbBlobCache.delete(oldestKey);
    }
  }
  function withDeadline<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      promise.finally(() => {
        if (timer !== undefined) clearTimeout(timer);
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), ms);
      }),
    ]);
  }
  async function withThumbSlot<T>(fn: () => Promise<T>, deadlineAt: number): Promise<T> {
    if (activeThumbDownloads >= MAX_CONCURRENT_THUMB_DOWNLOADS) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) throw new Error('Telegram thumbnail download timed out');
      await new Promise<void>((resolve, reject) => {
        const waiter = {
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
          reject: (err: Error) => {
            clearTimeout(timer);
            reject(err);
          },
        };
        const timer = setTimeout(() => {
          const idx = thumbWaiters.indexOf(waiter);
          if (idx >= 0) thumbWaiters.splice(idx, 1);
          reject(new Error('Telegram thumbnail download timed out'));
        }, remaining);
        thumbWaiters.push(waiter);
      });
    }
    activeThumbDownloads++;
    try {
      return await fn();
    } finally {
      activeThumbDownloads--;
      const next = thumbWaiters.shift();
      if (next) next.resolve();
    }
  }
  async function downloadPreviewByKey(
    cacheKey: string,
    loadMessage: () => Promise<TelegramMessage>,
  ): Promise<Blob> {
    const cached = thumbBlobCache.get(cacheKey);
    if (cached) {
      thumbBlobCache.delete(cacheKey);
      thumbBlobCache.set(cacheKey, cached);
      return cached;
    }
    const existing = inFlightThumbs.get(cacheKey);
    if (existing) {
      return withDeadline(
        existing,
        THUMB_DOWNLOAD_TIMEOUT_MS,
        'Telegram thumbnail download timed out',
      );
    }
    const deadlineAt = Date.now() + THUMB_DOWNLOAD_TIMEOUT_MS;
    const task = withThumbSlot(async () => {
      const remaining = Math.max(1_000, deadlineAt - Date.now());
      const message = await withDeadline(
        loadMessage(),
        remaining,
        'Telegram thumbnail download timed out',
      );
      const dlRemaining = Math.max(1_000, deadlineAt - Date.now());
      const blob = await withDeadline(
        Effect.runPromise(
          engine
            .downloadMedia(message, { preview: true })
            .pipe(
              Effect.timeoutOrElse({
                duration: dlRemaining,
                orElse: () => Effect.fail(new Error('Telegram thumbnail download timed out')),
              }),
            ),
        ),
        dlRemaining + 250,
        'Telegram thumbnail download timed out',
      );
      rememberThumbBlob(cacheKey, blob);
      return blob;
    }, deadlineAt).finally(() => {
      if (inFlightThumbs.get(cacheKey) === task) inFlightThumbs.delete(cacheKey);
    });
    inFlightThumbs.set(cacheKey, task);
    return task;
  }
  const MAX_REFRESHED_RICH_MESSAGES = 500;
  const RICH_REFRESH_RETRY_MS = 60_000;
  const MAX_RICH_REFRESH_PER_CALL = 5;
  const RICH_REFRESH_CONCURRENCY = 3;
  const refreshedRichMessages = new Map<
    string,
    { retryAfterMs: number; message?: TelegramMessage }
  >();
  function recordRichRefresh(key: string, retryAfterMs: number, message?: TelegramMessage) {
    refreshedRichMessages.delete(key);
    refreshedRichMessages.set(key, message ? { retryAfterMs, message } : { retryAfterMs });
    while (refreshedRichMessages.size > MAX_REFRESHED_RICH_MESSAGES) {
      refreshedRichMessages.delete(refreshedRichMessages.keys().next().value!);
    }
  }
  function persistStoryAuthorPeers(messages: readonly TelegramMessage[]) {
    for (const m of messages) {
      const p = m.story?.authorPeer;
      if (p?.id) {
        savePeer.run(p.id, JSON.stringify(p));
      }
    }
  }
  function hasUnresolvedPeerName(name: string | undefined, peerId: string | undefined): boolean {
    return Boolean(name && (name === peerId || /^[ugc]:\d+$/u.test(name)));
  }
  function hasUnmappedRichMedia(message: TelegramMessage): boolean {
    if (
      (message.contentDiagnostic?.outcome === 'unmapped-media' &&
        message.contentDiagnostic.mediaConstructor === 0x68cb6283) ||
      Boolean(message.story?.unavailable) ||
      Boolean(
        message.story?.authorHasAvatar &&
        message.story.authorPeerId &&
        !peerById.get(message.story.authorPeerId),
      ) ||
      hasUnresolvedPeerName(message.forwardedFrom?.name, message.forwardedFrom?.peerId) ||
      hasUnresolvedPeerName(
        message.story?.forwardedFrom?.name,
        message.story?.forwardedFrom?.peerId,
      )
    ) {
      return true;
    }
    if (!message.richMessage?.blocks?.length) return false;
    const visit = (blocks: readonly unknown[]): boolean => {
      for (const b of blocks) {
        if (!b || typeof b !== 'object') continue;
        const rec = b as Record<string, unknown>;
        if (
          rec.kind === 'media' &&
          (rec.mediaKind === 'photo' || rec.mediaKind === 'video' || rec.mediaKind === 'audio') &&
          rec.id &&
          !rec.attachment
        ) {
          return true;
        }
        if (Array.isArray(rec.blocks) && visit(rec.blocks)) return true;
        if (Array.isArray(rec.items)) {
          for (const item of rec.items as Array<Record<string, unknown>>) {
            if (Array.isArray(item?.blocks) && visit(item.blocks)) return true;
          }
        }
      }
      return false;
    };
    return visit(message.richMessage.blocks);
  }
  async function refreshStaleRichMessages(id: string, messages: TelegramMessage[]) {
    const now = Date.now();
    const updatedById = new Map<number, TelegramMessage>();
    const stale: TelegramMessage[] = [];
    for (const m of messages) {
      if (!hasUnmappedRichMedia(m)) continue;
      const entry = refreshedRichMessages.get(`${id}:${m.id}`);
      if (entry?.message) {
        updatedById.set(m.id, entry.message);
        continue;
      }
      if (entry === undefined || entry.retryAfterMs <= now) {
        stale.push(m);
      }
    }
    const toFetch = stale.slice(-MAX_RICH_REFRESH_PER_CALL);
    if (toFetch.length) {
      const target = await peer(id);
      const epoch = cacheStore.currentEpoch();
      const fetchedById = new Map<number, TelegramMessage>();
      let cursor = 0;
      const workerCount = Math.min(RICH_REFRESH_CONCURRENCY, toFetch.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < toFetch.length && !closed) {
            const m = toFetch[cursor++];
            if (!m) continue;
            const key = `${id}:${m.id}`;
            try {
              const page = await Effect.runPromise(transport.getHistory(target, 1, m.id + 1));
              const fresh = page.messages.find((item) => item.peerId === id && item.id === m.id);
              if (fresh) {
                fetchedById.set(m.id, fresh);
                updatedById.set(m.id, fresh);
              }
              recordRichRefresh(key, Number.POSITIVE_INFINITY, fresh);
            } catch {
              recordRichRefresh(key, Date.now() + RICH_REFRESH_RETRY_MS);
            }
          }
        }),
      );
      if (fetchedById.size && !closed && cacheStore.currentEpoch() === epoch) {
        await Effect.runPromise(
          cacheStore.putMessages(
            [...fetchedById.values()].map((m) => ({ ...m, cacheEpoch: epoch })),
          ),
        );
      }
    }
    persistStoryAuthorPeers(messages);
    if (!updatedById.size) return messages;
    const out = messages.map((m) => updatedById.get(m.id) ?? m);
    persistStoryAuthorPeers(out);
    return out;
  }
  const MAX_VERIFIED_MEDIA_CACHE = 2500;
  const VERIFIED_MEDIA_TTL_MS = 15 * 60_000;
  const verifiedMediaCache = new Map<string, { message: TelegramMessage; expiresAt: number }>();
  const latestPeerMessageId = new Map<string, number>();
  function noteLatestPeerMessage(peerId: string, mid: number) {
    if (!peerId || !Number.isSafeInteger(mid) || mid <= 0) return;
    const prev = latestPeerMessageId.get(peerId) ?? 0;
    if (mid > prev) {
      latestPeerMessageId.delete(peerId);
      latestPeerMessageId.set(peerId, mid);
      if (latestPeerMessageId.size > MAX_VERIFIED_MEDIA_CACHE) {
        latestPeerMessageId.delete(latestPeerMessageId.keys().next().value!);
      }
    }
  }
  function invalidateMessageMediaCaches(peerId: string, mid: number) {
    const base = `${peerId}:${mid}`;
    verifiedMediaCache.delete(base);
    for (const fileId of ['poster', 'thumb', 'story-thumb']) {
      const key = `${base}:${fileId}`;
      thumbBlobCache.delete(key);
      inFlightThumbs.delete(key);
    }
  }
  function rememberVerifiedMedia(messages: readonly TelegramMessage[]) {
    const now = Date.now();
    for (const message of messages) {
      if (!message.peerId || !message.id) continue;
      const key = `${message.peerId}:${message.id}`;
      const hasDownloadable = Boolean(
        message.media ||
        message.story?.media ||
        message.linkPreview?.media ||
        message.linkPreview?.hasPhoto ||
        message.richMessage,
      );
      if (!hasDownloadable) {
        verifiedMediaCache.delete(key);
        continue;
      }
      verifiedMediaCache.delete(key);
      verifiedMediaCache.set(key, { message, expiresAt: now + VERIFIED_MEDIA_TTL_MS });
      if (verifiedMediaCache.size > MAX_VERIFIED_MEDIA_CACHE) {
        verifiedMediaCache.delete(verifiedMediaCache.keys().next().value!);
      }
    }
  }
  async function verifiedMediaMessage(id: string, mid: number) {
    const key = `${id}:${mid}`;
    const now = Date.now();
    const cached = verifiedMediaCache.get(key);
    if (cached && cached.expiresAt > now) return cached.message;
    const { message } = await verifiedMessage(id, mid);
    persistStoryAuthorPeers([message]);
    rememberVerifiedMedia([message]);
    return message;
  }
  async function verifiedMessage(id: string, mid: number) {
    const target = await peer(id);
    const page = await Effect.runPromise(transport.getHistory(target, 1, mid + 1));
    const message = page.messages.find((m) => m.peerId === id && m.id === mid);
    if (!message) throw new Error('Message not found in Telegram chat');
    return { target, message };
  }
  async function messageRights(id: string, mid: number) {
    const { target, message } = await verifiedMessage(id, mid);
    const dialog = transport.getDialog
      ? await Effect.runPromise(transport.getDialog(target))
      : (await dialogs()).dialogs.find((item) => item.peer.id === id);
    if (!dialog) throw new Error('Telegram chat not found');
    const caps = messageCapabilities(dialog, message);
    return { target, message, caps };
  }
  async function ensureConnected() {
    requireAccount();
    if (!engine.snapshot().online) {
      await Effect.runPromise(engine.retrySync());
    }
  }
  async function replyDestination(id: string, mid?: number) {
    const target = await peer(id);
    if (!mid) return { target, reply: undefined };
    let root = mid,
      destination = target,
      includeTop = false;
    if (target.kind === 'channel' && transport.getDiscussion) {
      const page = await Effect.runPromise(transport.getHistory(target, 1, mid + 1));
      const post = page.messages.find((m) => m.id === mid && m.peerId === id);
      if (post?.comments && post.comments.channelId !== id) {
        const discussion = await Effect.runPromise(transport.getDiscussion(target, mid));
        if (!discussion) throw new Error('Discussion unavailable');
        destination = discussion.peer;
        root = discussion.root.id;
        includeTop = true;
        savePeer.run(destination.id, JSON.stringify(destination));
      }
    }
    if (!includeTop && destination.kind === 'channel') {
      const dialog =
        engine.snapshot().dialogs.find((d) => d.peer.id === destination.id) ??
        (transport.getDialog
          ? await Effect.runPromise(transport.getDialog(destination)).catch(() => undefined)
          : undefined);
      if (dialog?.forum) includeTop = true;
    }
    return {
      target: destination,
      reply: includeTop ? { messageId: root, topMessageId: root } : { messageId: root },
    };
  }
  // Telegram can send the reaction totals without recentReactions (and thus
  // without the unread flag). Check the actual inbox before treating it as read.
  const seenReactions = new Map<string, string>();
  const checkingReactions = new Set<string>();
  const pendingReactions = new Set<string>();
  function reconcileReactions(id: string, messages: readonly TelegramMessage[]) {
    if (closed || !transport.getUnreadNotifications || !engine.snapshot().online) return;
    let changed = false;
    for (const message of messages) {
      if (!message.outgoing || message.reactionsAsTags) continue;
      const key = id + ':' + message.id;
      const incoming = message.reactions?.filter((r) => r.count > Number(r.chosen));
      if (!incoming?.length) {
        seenReactions.delete(key);
        continue;
      }
      const signature = JSON.stringify(incoming.map((r) => [
        r.customEmojiId ?? r.emoji, r.count - Number(r.chosen),
      ]));
      if (seenReactions.get(key) === signature) continue;
      seenReactions.set(key, signature);
      if (seenReactions.size > 2000) seenReactions.delete(seenReactions.keys().next().value!);
      changed = true;
    }
    if (!changed) return;
    const dialog = engine.snapshot().dialogs.find((d) => d.peer.id === id);
    if (!dialog || dialog.unreadReactionsCount) return;
    if (checkingReactions.has(id)) {
      pendingReactions.add(id);
      return;
    }
    checkingReactions.add(id);
    const check = async () => {
      try {
        do {
          pendingReactions.delete(id);
          await Effect.runPromise(engine.getUnreadNotifications(dialog.peer, 'reaction'));
        } while (!closed && pendingReactions.has(id));
      } catch {
        // Allow a later history load to retry a failed inbox lookup.
        for (const key of seenReactions.keys()) {
          if (key.startsWith(id + ':')) seenReactions.delete(key);
        }
      } finally {
        checkingReactions.delete(id);
        pendingReactions.delete(id);
      }
    };
    void check();
  }
  const firstPageLoads = new Map<string, Promise<ConversationViewSnapshot>>();
  function firstPage(id: string) {
    const pending = firstPageLoads.get(id);
    if (pending) return pending;
    // An update or send acknowledgement can seed a previously unopened chat with
    // just one cached message. HTTP history callers need its full first page.
    const request = Effect.runPromise(engine.loadConversationView(id, 50)).finally(() => {
      firstPageLoads.delete(id);
    });
    firstPageLoads.set(id, request);
    return request;
  }
  const saving = new Map<string, Promise<void>>();
  const starKey = (id: string, mid: number) => JSON.stringify(['saved', id, mid]);
  async function updateSaved(id: string, mid: number, selected: boolean) {
    if (!transport.getSavedMessagesInfo) throw new Error('Saved Messages unavailable');
    const target = await peer(id);
    const self = (await Effect.runPromise(transport.getSavedMessagesInfo())).peer;
    const key = starKey(id, mid);
    const entry = read(key) as { randomId: string; savedId?: number } | undefined;
    if (selected) {
      if (entry?.savedId) return;
      await verifiedMessage(id, mid);
      const randomId = entry?.randomId ?? randomBytes(8).readBigInt64LE().toString();
      set(key, { randomId });
      const { message } = await Effect.runPromise(
        transport.forwardMessage(target, self, mid, randomId),
      );
      set(key, { randomId, savedId: message.id });
    } else if (entry?.savedId) {
      await Effect.runPromise(transport.deleteMessages(self, [entry.savedId], true));
      set(key, undefined);
    }
  }
  const mentionFormats = async (
    text: string,
    mentions?: readonly { peerId: string; offset: number; length: number }[],
  ): Promise<TelegramTextFormat[] | undefined> => {
    if (!mentions?.length) return undefined;
    let end = 0;
    return Promise.all(
      mentions.map(async (m) => {
        if (
          !/^u:\d+$/.test(m.peerId) ||
          !Number.isSafeInteger(m.offset) ||
          !Number.isSafeInteger(m.length) ||
          m.length < 1 ||
          m.offset < end ||
          m.offset + m.length > text.length
        )
          throw new RangeError('Invalid mention range or user');
        end = m.offset + m.length;
        const user = await peer(m.peerId);
        return {
          kind: 'mentionName' as const,
          offset: m.offset,
          length: m.length,
          userId: user.id,
          accessHash: user.accessHash,
        };
      }),
    );
  };
  return {
    ...nativeTools(
      transport,
      () => engine,
      peer,
      (p) => {
        savePeer.run(p.id, JSON.stringify(p));
      },
      requireAccount,
      rememberVerifiedMedia,
      index,
    ),
    avatar: async (id: string, version?: string) =>
      Effect.runPromise(engine.downloadAvatar(await peer(id), version)),
    customEmoji: async (id: string) => {
      requireAccount();
      return Effect.runPromise(engine.downloadCustomEmoji(id));
    },
    qr,
    status,
    dialogs,
    close,
    syncStatus: () => ({
      phase: engine.snapshot().phase,
      online: engine.snapshot().online,
      sync: engine.snapshot().sync,
    }),
    requestCode: (phone: string) => Effect.runPromise(transport.requestCode(phone)),
    async submitCode(code: string) {
      const stage = await Effect.runPromise(transport.submitCode(code));
      if (stage === 'authorized') await startSync();
      return stage;
    },
    async submitPassword(password: string) {
      await Effect.runPromise(transport.submitPassword(password));
      await startSync();
    },
    async history(id: string, limit = 50, before?: number) {
      requireAccount();
      // Only the engine's known dialogs have a conversation view. Linked discussions and
      // peers found in search can still be read directly before they appear in the inbox.
      const snapshot = engine.snapshot();
      const dialog = snapshot.dialogs.find((candidate) => candidate.peer.id === id);
      let staleFallback:
        | {
            messages: TelegramMessage[];
            hasOlder: boolean;
            nextBeforeMessageId: number | undefined;
          }
        | undefined;
      if (snapshot.online && before === undefined && limit <= 50 && dialog) {
        const view = await firstPage(id);
        if (view.historyError && view.messages.length === 0) throw new Error(view.historyError);
        const truncated = view.messages.length > limit;
        const missingTop =
          dialog.topMessageId > 0 &&
          !view.messages.some((message) => message.id === dialog.topMessageId);
        if (!missingTop) {
          const messages = await refreshStaleRichMessages(id, view.messages.slice(-limit));
          reconcileReactions(id, messages);
          return {
            messages,
            hasOlder: truncated || view.hasOlderMessages,
            nextBeforeMessageId: truncated ? messages[0]?.id : view.nextBeforeMessageId,
          };
        }
        const slice = view.messages.slice(-limit);
        staleFallback = {
          messages: slice,
          hasOlder: truncated || view.hasOlderMessages,
          nextBeforeMessageId: truncated ? slice[0]?.id : view.nextBeforeMessageId,
        };
      }
      const target = await peer(id);
      if (active && !engine.snapshot().online) {
        const rows = await Effect.runPromise(
          before
            ? cacheStore.loadMessagesBefore(id, before, limit + 1)
            : cacheStore.loadMessages(id, limit + 1),
        );
        const messages = rows.slice(-limit);
        rememberVerifiedMedia(messages);
        return { messages, hasOlder: rows.length > limit, nextBeforeMessageId: messages[0]?.id };
      }
      const epoch = cacheStore.currentEpoch();
      let page;
      try {
        page = await Effect.runPromise(transport.getHistory(target, limit, before));
      } catch (error) {
        if (staleFallback && staleFallback.messages.length > 0) return staleFallback;
        throw error;
      }
      rememberVerifiedMedia(page.messages);
      if (!closed && cacheStore.currentEpoch() === epoch)
        await Effect.runPromise(
          cacheStore.putMessages(page.messages.map((m) => ({ ...m, cacheEpoch: epoch }))),
        );
      const messages = await refreshStaleRichMessages(id, page.messages);
      reconcileReactions(id, messages);
      return { ...page, messages };
    },
    async send(
      id: string,
      text: string,
      randomId: string,
      mid?: number,
      mentions?: Parameters<typeof mentionFormats>[1],
    ) {
      await ensureConnected();
      const { target, reply } = await replyDestination(id, mid);
      return Effect.runPromise(
        transport.sendText(target, text, randomId, reply, await mentionFormats(text, mentions)),
      );
    },
    async around(id: string, mid: number, limit: number) {
      if (!transport.getHistoryAround) throw new Error('History around message unavailable');
      const page = await Effect.runPromise(transport.getHistoryAround(await peer(id), mid, limit));
      rememberVerifiedMedia(page.messages);
      return page;
    },
    async search(query: string, options: GlobalSearch, cursor?: SearchOffset, id?: string) {
      requireAccount();
      const { count, fromPeerId, kind, chatType, minDate, maxDate } = options;
      const offset = cursor && {
        messageId: cursor.messageId,
        rate: cursor.rate,
        peer: cursor.peerId ? await peer(cursor.peerId) : undefined,
      };
      const result = await Effect.runPromise(
        transport.searchMessages(query, id ? await peer(id) : undefined, count, offset, {
          kind,
          chatType,
          minDate,
          maxDate,
          fromPeer: fromPeerId ? await peer(fromPeerId) : undefined,
        }),
      );
      for (const msg of result.messages)
        if (msg.peer) savePeer.run(msg.peer.id, JSON.stringify(msg.peer));
      rememberVerifiedMedia(result.messages);
      const next = result.nextOffset;
      if (next?.peer) savePeer.run(next.peer.id, JSON.stringify(next.peer));
      return {
        messages: result.messages,
        cursor:
          next && result.hasMore
            ? JSON.stringify({ messageId: next.messageId, rate: next.rate, peerId: next.peer?.id })
            : null,
      };
    },
    thread: async (id: string, message: number, count: number, before?: number) => {
      if (!transport.getReplies) throw new Error('Telegram replies are unavailable');
      const { target, reply } = await replyDestination(id, message);
      const page = await Effect.runPromise(
        transport.getReplies(target, reply!.messageId, count, before),
      );
      rememberVerifiedMedia(page.messages);
      return { ...page, peerId: target.id, rootId: String(reply!.messageId) };
    },
    typing: (() => {
      const lastTypingSent = new Map<string, number>();
      const typingInFlight = new Set<string>();
      return async (id: string, active: boolean, topicId?: number) => {
        // Telegram auto-expires typing actions after ~5s and clears them on sendMessage.
        // Sending cancel actions on pauses/sends adds unnecessary RPC load.
        if (!active) return;
        const key = topicId ? `${id}:${topicId}` : id;
        const now = Date.now();
        if (typingInFlight.has(key) || now - (lastTypingSent.get(key) ?? 0) < 4500) return;
        typingInFlight.add(key);
        lastTypingSent.set(key, now);
        if (lastTypingSent.size > 200) lastTypingSent.delete(lastTypingSent.keys().next().value!);
        try {
          await Effect.runPromise(transport.setTyping(await peer(id), 'typing', topicId));
        } finally {
          typingInFlight.delete(key);
        }
      };
    })(),
    markRead: async (id: string, opts?: { maxMessageId?: number }) => {
      const target = await peer(id);
      const snapDialog = engine.snapshot().dialogs.find((d) => d.peer.id === id);
      const dialog =
        snapDialog ??
        (transport.getDialog
          ? await Effect.runPromise(transport.getDialog(target))
          : (await dialogs()).dialogs.find((d) => d.peer.id === id));
      if (dialog?.unreadMark) await Effect.runPromise(engine.setUnreadMark(target, false));
      const requestedMax =
        typeof opts?.maxMessageId === 'number' &&
        Number.isSafeInteger(opts.maxMessageId) &&
        opts.maxMessageId > 0
          ? opts.maxMessageId
          : 0;
      const knownMax = Math.max(
        dialog?.topMessageId ?? 0,
        latestPeerMessageId.get(id) ?? 0,
        requestedMax,
      );
      if (snapDialog) {
        if (knownMax > snapDialog.topMessageId) {
          const result = await Effect.runPromise(transport.readHistory(target, knownMax));
          await Effect.runPromise(
            engine.reconcileMessageMutation(result.updateBatches, [
              {
                type: 'read-history',
                peerId: id,
                maxMessageId: knownMax,
                direction: 'inbox',
                pts: 0,
                ptsCount: 0,
              },
            ]),
          );
          if (engine.snapshot().operationError?.startsWith('Could not mark ')) {
            await Effect.runPromise(engine.clearOperationError());
          }
        } else if (snapDialog.unreadCount > 0 || knownMax > snapDialog.readInboxMaxId) {
          await Effect.runPromise(engine.retryMarkRead(id));
          const after = engine.snapshot().dialogs.find((d) => d.peer.id === id);
          const markedUpToKnown =
            !after ||
            (knownMax > 0
              ? after.readInboxMaxId >= knownMax &&
                (after.unreadCount === 0 || after.topMessageId > knownMax)
              : after.unreadCount === 0);
          if (!markedUpToKnown) {
            const errMsg = engine.snapshot().operationError;
            throw new Error(
              errMsg && errMsg.startsWith('Could not mark ')
                ? errMsg
                : 'Could not mark Telegram chat as read',
            );
          }
        }
      } else if (knownMax > 0) {
        const result = await Effect.runPromise(transport.readHistory(target, knownMax));
        await Effect.runPromise(engine.reconcileMessageMutation(result.updateBatches, []));
      }
      if (dialog?.unreadReactionsCount && transport.readAllNotifications) {
        await Effect.runPromise(
          engine.markAllNotificationsRead
            ? engine.markAllNotificationsRead(target, 'reaction')
            : transport.readAllNotifications(target, 'reaction'),
        ).catch(() => {});
      }
      if (dialog?.unreadMentionsCount && transport.readAllNotifications) {
        await Effect.runPromise(
          engine.markAllNotificationsRead
            ? engine.markAllNotificationsRead(target, 'mention')
            : transport.readAllNotifications(target, 'mention'),
        ).catch(() => {});
      }
    },
    react: async (id: string, mid: number, emoji?: string) => {
      await ensureConnected();
      return Effect.runPromise(transport.setReaction(await peer(id), mid, emoji));
    },
    async edit(
      id: string,
      mid: number,
      text: string,
      mentions?: Parameters<typeof mentionFormats>[1],
      replacement?: {
        file: File;
        mediaKind?: 'file' | 'media';
        onProgress?: (progress: number) => void;
      },
    ) {
      await ensureConnected();
      const { target, message, caps } = await messageRights(id, mid);
      if (!caps.canEdit) throw new Error('Editing is unavailable for this message');
      if (replacement && !message.media) {
        throw new Error('Media can only be replaced on messages that already contain media');
      }
      if (!replacement && !message.media && !text.trim()) {
        throw new Error('Enter a message');
      }
      const replacementOpts = replacement
        ? {
            file: replacement.file,
            sendAs: (replacement.mediaKind === 'file'
              ? 'file'
              : replacement.mediaKind === 'media' || /^(image|video)\//.test(replacement.file.type)
                ? 'media'
                : 'file') as 'file' | 'media',
            ...(replacement.onProgress
              ? {
                  onProgress: (progress: number) =>
                    Effect.sync(() => replacement.onProgress!(progress)),
                }
              : {}),
          }
        : undefined;
      const edited = await Effect.runPromise(
        transport.editMessage(
          target,
          mid,
          text,
          await mentionFormats(text, mentions),
          replacementOpts,
        ),
      );
      invalidateMessageMediaCaches(edited.message.peerId, edited.message.id);
      rememberVerifiedMedia([edited.message]);
      return edited;
    },
    async remove(id: string, mid: number, revoke = true) {
      await ensureConnected();
      const { target, caps } = await messageRights(id, mid);
      if (!caps.canDelete || !(revoke ? caps.canDeleteForEveryone : caps.canDeleteForMe))
        throw new Error('This deletion option is unavailable for this message');
      await Effect.runPromise(transport.deleteMessages(target, [mid], revoke));
    },
    async topicAction(id: string, action: TopicAction) {
      const target = await peer(id);
      if (action.action === 'create' && transport.createForumTopic)
        await Effect.runPromise(
          transport.createForumTopic(
            target,
            action.title,
            action.iconColor,
            randomBytes(8).readBigInt64LE().toString(),
            action.iconEmojiId,
          ),
        );
      else if (action.action === 'edit' && transport.editForumTopic) {
        const { action: _, topicId, ...edit } = action;
        await Effect.runPromise(
          transport.editForumTopic(
            target,
            topicId,
            Object.fromEntries(Object.entries(edit).filter(([, v]) => v !== undefined)),
          ),
        );
      } else if (action.action === 'pin' && transport.pinForumTopic)
        await Effect.runPromise(transport.pinForumTopic(target, action.topicId, action.pinned));
      else if (action.action === 'read' && transport.readForumTopic)
        await Effect.runPromise(
          transport.readForumTopic(target, action.topicId, action.maxMessageId),
        );
      else if (action.action === 'delete' && transport.deleteForumTopic)
        await Effect.runPromise(transport.deleteForumTopic(target, action.topicId));
      else throw new Error('Topic action unavailable');
      return { ok: true };
    },
    async folders() {
      requireAccount();
      if (!transport.getChatFolders) throw new Error('Chat folders unavailable');
      const folders = await Effect.runPromise(transport.getChatFolders());
      const ids = (items: TelegramPeer[]) =>
        items.map((p) => {
          savePeer.run(p.id, JSON.stringify(p));
          return p.id;
        });
      return folders.map((f) => ({
        ...f,
        pinned: ids(f.pinned),
        included: ids(f.included),
        excluded: ids(f.excluded),
      }));
    },
    async folderAction(input: FolderAction) {
      requireAccount();
      if (input.action === 'delete' && transport.deleteChatFolder)
        await Effect.runPromise(transport.deleteChatFolder(input.id));
      else if (input.action === 'reorder' && transport.reorderChatFolders)
        await Effect.runPromise(transport.reorderChatFolders(input.ids));
      else if (input.action === 'save' && transport.saveChatFolder) {
        const f = input.folder;
        const [pinned, included, excluded] = await Promise.all(
          [f.pinned, f.included, f.excluded].map((list) => Promise.all(list.map(peer))),
        );
        await Effect.runPromise(
          transport.saveChatFolder({
            ...f,
            pinned: pinned!,
            included: included!,
            excluded: excluded!,
          }),
        );
      } else throw new Error('Folder action unavailable');
      return { ok: true };
    },
    async botAction(id: string, input: BotAction) {
      const target = await peer(id);
      if ('sessionId' in input) {
        const app = apps.get(input.sessionId);
        if (!app || app.chatId !== id || app.expires < Date.now())
          throw new Error('Mini App session expired');
        if (input.action === 'web-app-close') {
          apps.delete(input.sessionId);
          return { ok: true };
        }
        if (input.action === 'web-app-prolong' && app.queryId && transport.prolongWebApp) {
          await Effect.runPromise(transport.prolongWebApp(app.peer, app.bot, app.queryId));
          app.expires = Date.now() + 15 * 60000;
          return { ok: true };
        }
        if (input.action === 'web-app-invoke' && transport.invokeWebAppMethod) {
          const response = await Effect.runPromise(
            transport.invokeWebAppMethod(app.bot, input.method, JSON.stringify(input.params)),
          );
          return { result: JSON.parse(response) as unknown };
        }
        if (
          input.action === 'web-app-send-data' &&
          app.simple &&
          !app.sent &&
          transport.sendWebAppData
        ) {
          if (Buffer.byteLength(input.data) > 4096) throw new RangeError('Mini App data too large');
          app.sent = true;
          try {
            await Effect.runPromise(
              transport.sendWebAppData(app.bot, app.buttonText, input.data, app.randomId),
            );
          } catch (e) {
            app.sent = false;
            throw e;
          }
          return { ok: true };
        }
        throw new Error('Action unavailable in this Mini App session');
      }
      if (input.action === 'web-app-launch') {
        const info = await Effect.runPromise(transport.getUserDetails(target));
        const common = {
          peer: target,
          bot: target,
          theme: {},
          startParam: input.startParam,
          displayMode: input.displayMode,
        };
        if (input.mode === 'menu' && info.botMenu)
          return launchApp({ ...common, mode: 'menu', url: info.botMenu.url }, info.botMenu.text);
        if (input.mode === 'main' && info.botHasMainApp)
          return launchApp({ ...common, mode: 'main' }, '');
        if (input.mode === 'app' && input.shortName && transport.getBotApp) {
          const app = await Effect.runPromise(transport.getBotApp(target, input.shortName));
          return launchApp(
            {
              ...common,
              mode: 'app',
              app: { id: app.id, accessHash: app.accessHash },
              writeAllowed: input.writeAllowed === true,
            },
            app.title,
          );
        }
        throw new Error('Mini App not available');
      }
      if (input.action === 'start' && transport.startBot) {
        const result = await Effect.runPromise(
          transport.startBot(target, input.startParam, randomBytes(8).readBigInt64LE().toString()),
        );
        return { messageId: String(result.message.id) };
      }
      if (input.action === 'commands' && transport.getBotCommands)
        return { commands: await Effect.runPromise(transport.getBotCommands(target)) };
      if (!('messageId' in input)) throw new Error('Bot action unavailable');
      const { message } = await verifiedMessage(id, input.messageId);
      if (input.action === 'widget-query') {
        if (!message.widget?.canQuery || !transport.queryWidget)
          throw new Error('Widget cannot query');
        return {
          data: await Effect.runPromise(transport.queryWidget(target, message.id, input.data)),
        };
      }
      const button = richControls(message).rows[input.row]?.[input.column];
      if (!button) throw new Error('Bot button unavailable');
      if (
        input.action === 'callback' &&
        button.kind === 'callback' &&
        button.data &&
        transport.answerBotCallback
      )
        return Effect.runPromise(transport.answerBotCallback(target, message.id, [...button.data]));
      if (
        input.action === 'url-auth-accept' &&
        button.kind === 'url-auth' &&
        button.buttonId !== undefined &&
        transport.acceptUrlAuth
      ) {
        return Effect.runPromise(
          transport.acceptUrlAuth(target, message.id, button.buttonId, {
            writeAllowed: input.writeAllowed,
            sharePhoneNumber: input.sharePhoneNumber,
            matchCode: input.matchCode,
          }),
        );
      }
      if (
        input.action === 'url-auth' &&
        button.kind === 'url-auth' &&
        button.buttonId !== undefined &&
        transport.requestUrlAuth
      )
        return Effect.runPromise(transport.requestUrlAuth(target, message.id, button.buttonId));
      if (
        input.action === 'web-app' &&
        (button.kind === 'web-app' || button.kind === 'simple-web-app') &&
        transport.requestWebApp
      ) {
        const bot = button.bot ?? (await peer(message.senderId));
        return launchApp(
          {
            peer: target,
            bot,
            mode: button.kind === 'simple-web-app' ? 'simple' : 'inline',
            url: button.url,
            theme: {},
          },
          button.text,
        );
      }
      throw new Error('Bot button does not support this action');
    },
    async upload(
      id: string,
      file: File,
      caption: string,
      replyId?: number,
      kind?: 'file' | 'media' | 'voice' | 'round-video',
      mentions?: Parameters<typeof mentionFormats>[1],
      onProgress?: (progress: number) => void,
      delivery?: { randomIds: string[]; signal: AbortSignal },
    ) {
      await ensureConnected();
      const { target, reply } = await replyDestination(id, replyId);
      const formats = await mentionFormats(caption, mentions);
      const prepared =
        kind === 'voice' || kind === 'round-video' ? await prepareRecording(file, kind) : undefined;
      return Effect.runPromise(
        transport.sendFile(target, prepared?.file ?? file, {
          caption,
          formats,
          randomId: delivery?.randomIds[0] ?? randomBytes(8).readBigInt64LE().toString(),
          asSticker: false,
          sendAs:
            kind === 'file'
              ? 'file'
              : prepared || kind === 'media' || /^(image|video)\//.test(file.type)
                ? 'media'
                : 'file',
          recording: prepared?.recording,
          reply,
          ...(onProgress
            ? { onProgress: (progress: number) => Effect.sync(() => onProgress(progress)) }
            : {}),
        }),
        delivery ? { signal: delivery.signal } : undefined,
      );
    },
    async uploadAlbum(
      id: string,
      files: File[],
      caption: string,
      replyId?: number,
      mentions?: Parameters<typeof mentionFormats>[1],
      kind?: 'file' | 'media',
      onProgress?: (progress: number) => void,
      delivery?: { randomIds: string[]; signal: AbortSignal },
    ) {
      if (files.length < 2 || files.length > 10)
        throw new RangeError('An album contains 2–10 items');
      await ensureConnected();
      const { target, reply } = await replyDestination(id, replyId);
      return Effect.runPromise(
        transport.sendAlbum(
          target,
          files.map((file, index) => ({
            file,
            randomId: delivery?.randomIds[index] ?? randomBytes(8).readBigInt64LE().toString(),
            sendAs:
              kind === 'file'
                ? 'file'
                : kind === 'media' || /^(image|video)\//.test(file.type)
                  ? 'media'
                  : 'file',
          })),
          {
            caption,
            reply,
            formats: await mentionFormats(caption, mentions),
            ...(onProgress
              ? { onProgress: (progress: number) => Effect.sync(() => onProgress(progress)) }
              : {}),
          },
        ),
        delivery ? { signal: delivery.signal } : undefined,
      );
    },
    async topics(id: string, query?: string, offset?: TelegramForumOffset) {
      if (!transport.getForumTopics) throw new Error('Forum topics unavailable');
      return Effect.runPromise(transport.getForumTopics(await peer(id), query, offset));
    },
    async topicInfo(id: string, topicId: number) {
      if (!transport.getForumTopic) throw new Error('Forum topic unavailable');
      return Effect.runPromise(transport.getForumTopic(await peer(id), topicId));
    },
    async forward(id: string, mid: number, dest: string) {
      await ensureConnected();
      const { target } = await verifiedMessage(id, mid);
      return Effect.runPromise(
        transport.forwardMessage(
          target,
          await peer(dest),
          mid,
          randomBytes(8).readBigInt64LE().toString(),
        ),
      );
    },
    async members(id: string, limit: number, offset: number) {
      if (!transport.getGroupMembers) throw new Error('Member list unavailable');
      const result = await Effect.runPromise(
        transport.getGroupMembers(await peer(id), limit, offset),
      );
      return {
        ...result,
        members: result.members.map(({ peer: member, title, ...metadata }) => {
          savePeer.run(member.id, JSON.stringify(member));
          return { ...metadata, id: member.id, name: title };
        }),
      };
    },
    async invite(id: string, user: string) {
      if (!transport.addChatMember) throw new Error('Member invitation unavailable');
      const result = await Effect.runPromise(
        transport.addChatMember(await peer(id), await peer(user)),
      );
      return { missingUserIds: result.missingUserIds };
    },
    async kick(id: string, user: string) {
      if (!transport.editChatParticipant) throw new Error('Member management unavailable');
      await Effect.runPromise(
        transport.editChatParticipant(await peer(id), await peer(user), { kind: 'remove' }),
      );
    },
    async leave(id: string) {
      const target = await peer(id);
      const changed = await Effect.runPromise(engine.deleteDialog(target, 'leave'));
      if (!changed) {
        const snap = engine.snapshot();
        throw new Error(snap.operationError || snap.error || 'Could not leave Telegram chat');
      }
    },
    isStarred: (id: string, mid: number) => !!read<{ savedId?: number }>(starKey(id, mid))?.savedId,
    async star(id: string, mid: number, selected: boolean) {
      const key = starKey(id, mid);
      const change = (saving.get(key) ?? Promise.resolve())
        .catch(() => {})
        .then(() => updateSaved(id, mid, selected));
      saving.set(key, change);
      try {
        await change;
      } finally {
        if (saving.get(key) === change) saving.delete(key);
      }
    },
    async saved(id: string, limit: number, before?: number) {
      if (!transport.getSavedHistory) throw new Error('Saved history unavailable');
      const page = await Effect.runPromise(
        transport.getSavedHistory(await peer(id), limit, before),
      );
      rememberVerifiedMedia(page.messages);
      return page;
    },
    async pinned(id: string) {
      const messages = await Effect.runPromise(transport.getPinnedMessages(await peer(id)));
      rememberVerifiedMedia(messages);
      return messages;
    },
    async pin(id: string, mid: number, selected: boolean) {
      await ensureConnected();
      const { target, caps } = await messageRights(id, mid);
      if (!caps.canPin) throw new Error('Pinning is unavailable for this message');
      await Effect.runPromise(transport.setPinnedMessage(target, mid, selected));
    },
    async unread(id: string) {
      await Effect.runPromise(engine.setUnreadMark(await peer(id), true));
    },
    async poll(id: string, mid: number, action: 'vote' | 'refresh' | 'close', options: string[]) {
      const { target, message } = await verifiedMessage(id, mid);
      if (!message.poll || !transport.updatePoll) throw new Error('Poll unavailable');
      await Effect.runPromise(transport.updatePoll(target, mid, message.poll, action, options));
    },
    async mediaResource(id: string, mid: number, fileId?: string) {
      if (fileId === 'poster' || fileId === 'thumb' || fileId === 'story-thumb') {
        const cacheKey = `${id}:${mid}:${fileId}`;
        const blob = await downloadPreviewByKey(cacheKey, async () => {
          const message = await verifiedMediaMessage(id, mid);
          if (fileId === 'poster') {
            if (!message.linkPreview?.hasPhoto) throw new Error('Telegram attachment not found');
            return message;
          }
          const targetMedia = fileId === 'story-thumb' ? message.story?.media : message.media;
          if (!targetMedia) throw new Error('Telegram attachment not found');
          return { ...message, media: targetMedia };
        });
        return {
          mimeType: blob.type || 'image/jpeg',
          size: blob.size,
          read: async (range?: { start: number; end: number }) =>
            range ? blob.slice(range.start, range.end + 1, blob.type) : blob,
        };
      }
      const message = await verifiedMediaMessage(id, mid);
      const media =
        fileId === 'preview'
          ? message.linkPreview?.media
          : fileId === 'story'
            ? message.story?.media
            : fileId && /^rich-\d+$/.test(fileId)
              ? richControls(message).assets[Number(fileId.slice(5))]
              : !fileId
                ? (message.media ?? message.story?.media)
                : undefined;
      if (!media) throw new Error('Telegram attachment not found');
      return {
        mimeType: media.mimeType,
        size: media.size,
        fileName: media.name,
        read: (range?: { start: number; end: number }) =>
          Effect.runPromise(engine.downloadMedia({ ...message, media }, { range })),
      };
    },
    async botCallback(id: string, mid: number, data: number[]) {
      if (!transport.answerBotCallback) throw new Error('Telegram bot callbacks unavailable');
      const { target, message } = await verifiedMessage(id, mid);
      if (
        !richControls(message).rows.some((row) =>
          row.some(
            (b) =>
              b.kind === 'callback' &&
              b.data?.length === data.length &&
              b.data.every((v, i) => v === data[i]),
          ),
        )
      )
        throw new Error('Callback not present on message');
      return Effect.runPromise(transport.answerBotCallback(target, mid, data));
    },
    state: () => Effect.runPromise(transport.getCurrentState()),
    sync: (cursor: SyncCursor, limit = 100) =>
      Effect.runPromise(transport.getDifference(cursor, limit)),
    channelSync: async (id: string, pts: number, limit = 100) =>
      Effect.runPromise(transport.getChannelDifference(await peer(id), pts, limit)),
    updates: async (onUpdate: (batch: unknown) => void, signal: AbortSignal) => {
      const DEDUP_TTL_MS = 10_000;
      const MAX_DEDUP = 500;
      const recentForwarded = new Map<string, number>();
      const markForwarded = (key: string) => {
        const now = Date.now();
        recentForwarded.delete(key);
        recentForwarded.set(key, now);
        if (recentForwarded.size > MAX_DEDUP) {
          for (const [entryKey, ts] of recentForwarded) {
            if (now - ts > DEDUP_TTL_MS || recentForwarded.size > MAX_DEDUP) {
              recentForwarded.delete(entryKey);
            } else {
              break;
            }
          }
        }
      };
      const wasRecentlyForwarded = (key: string) => {
        const ts = recentForwarded.get(key);
        if (ts === undefined) return false;
        if (Date.now() - ts > DEDUP_TTL_MS) {
          recentForwarded.delete(key);
          return false;
        }
        return true;
      };
      const unsubscribeConv = Effect.runSync(
        engine.subscribeConversationEvents((event) => {
          if (signal.aborted) return;
          if (event.type === 'message-upsert') {
            const msg = event.message;
            reconcileReactions(msg.peerId, [msg]);
            const key = `msg:${msg.peerId}:${msg.id}:${msg.editedAt ?? 0}`;
            if (wasRecentlyForwarded(key)) return;
            markForwarded(key);
            noteLatestPeerMessage(msg.peerId, msg.id);
            rememberVerifiedMedia([msg]);
            const isRecentNew = !msg.editedAt && Date.now() / 1000 - msg.date < 180;
            onUpdate({
              updates: [{ type: isRecentNew ? 'new-message' : 'edit-message', message: msg }],
            });
            return;
          }
          if (event.type === 'messages-delete') {
            const key = `del:${event.peerId ?? ''}:${event.messageIds.join(',')}`;
            if (wasRecentlyForwarded(key)) return;
            markForwarded(key);
            onUpdate({
              updates: [
                { type: 'delete-messages', peerId: event.peerId, messageIds: event.messageIds },
              ],
            });
            return;
          }
          if (event.type === 'pinned-messages') {
            const key = `pin:${event.peerId}`;
            if (wasRecentlyForwarded(key)) return;
            markForwarded(key);
            onUpdate({ updates: [{ type: 'pinned-messages', peerId: event.peerId }] });
            return;
          }
          if (event.type === 'history-reset') {
            onUpdate({
              updates: [
                event.peerId
                  ? { type: 'channel-too-long', peerId: event.peerId }
                  : { type: 'too-long' },
              ],
            });
          }
        }),
      );
      // A reaction changes neither the message ID nor editedAt, so the message
      // deduplication above cannot be used to deliver its unread state.
      let prevDialogs = engine.snapshot().dialogs;
      const reactionCounts = new Map<string, number>();
      for (const dialog of prevDialogs) {
        if (dialog.unreadReactionsCount)
          reactionCounts.set(dialog.peer.id, dialog.unreadReactionsCount);
      }
      let prevSync = engine.snapshot().sync;
      let prevOnline = engine.snapshot().online;
      const unsubscribeSnap = Effect.runSync(
        engine.subscribe(() => {
          if (signal.aborted) return;
          const snap = engine.snapshot();
          if (snap.dialogs !== prevDialogs) {
            prevDialogs = snap.dialogs;
            for (const dialog of snap.dialogs) {
              const peerId = dialog.peer.id;
              const unreadReactions = dialog.unreadReactionsCount ?? 0;
              if ((reactionCounts.get(peerId) ?? 0) === unreadReactions) continue;
              if (unreadReactions) reactionCounts.set(peerId, unreadReactions);
              else reactionCounts.delete(peerId);
              onUpdate({ updates: [{ type: 'dialog-reactions', peerId, unreadReactions }] });
            }
          }
          const recovered =
            (prevSync === 'recovering' && snap.sync === 'current') ||
            (!prevOnline && snap.online && snap.sync === 'current');
          prevSync = snap.sync;
          prevOnline = snap.online;
          if (recovered) {
            onUpdate({ updates: [{ type: 'engine-sync-recovered' }] });
          }
        }),
      );
      try {
        await Effect.runPromise(
          transport.updates.pipe(
            Stream.runForEach((batch) =>
              Effect.sync(() => {
                for (const update of batch.updates) {
                  if (update.type === 'expression-index-changed' && update.kind !== 'gifs')
                    index?.refresh();
                  if (
                    update?.type === 'new-message' &&
                    update.message?.peerId &&
                    update.message.id
                  ) {
                    noteLatestPeerMessage(update.message.peerId, update.message.id);
                    markForwarded(
                      `msg:${update.message.peerId}:${update.message.id}:${update.message.editedAt ?? 0}`,
                    );
                  } else if (
                    update?.type === 'edit-message' &&
                    update.message?.peerId &&
                    update.message.id
                  ) {
                    invalidateMessageMediaCaches(update.message.peerId, update.message.id);
                    rememberVerifiedMedia([update.message]);
                    markForwarded(
                      `msg:${update.message.peerId}:${update.message.id}:${update.message.editedAt ?? 0}`,
                    );
                  } else if (update?.type === 'delete-messages') {
                    markForwarded(
                      `del:${update.peerId ?? ''}:${(update.messageIds ?? []).join(',')}`,
                    );
                  } else if (update?.type === 'pinned-messages' && update.peerId) {
                    markForwarded(`pin:${update.peerId}`);
                  }
                }
                onUpdate(batch);
              }),
            ),
          ),
          { signal },
        );
      } finally {
        Effect.runSync(unsubscribeConv);
        Effect.runSync(unsubscribeSnap);
      }
    },
    async logout() {
      await Effect.runPromise(transport.logOut());
      await index?.close();
      try {
        if (active) {
          await Effect.runPromise(engine.stop());
          active = undefined;
        }
        await Effect.runPromise(cacheStore.clearAccountData());
      } finally {
        await close();
      }
    },
  };
}
