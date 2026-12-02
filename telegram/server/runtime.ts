import { messageCapabilities } from "../src/telegram/core/chatPermissions";
import { preparePhoto, readVideoMetadata, prepareRecording } from './node-media';
import { richControls } from '../../server/telegram/rich';
import { Effect, Exit, Layer, Scope, Stream } from 'effect';
import * as BrowserCrypto from '@effect/platform-browser/BrowserCrypto';
import * as BrowserSocket from '@effect/platform-browser/BrowserSocket';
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
import { nativeTools } from './native-tools';
import { accountCache } from './cache';

const platform = Layer.merge(BrowserCrypto.layer, BrowserSocket.layerWebSocketConstructor);
export async function openTelegramAccount(
  options: { directory: string; apiId: number; apiHash: string },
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
  const scope = Effect.runSync(Scope.make());
  const closeScope = () => Effect.runPromise(Scope.close(scope, Exit.void));
  let transport: TelegramTransport;
  let engine: Effect.Success<ReturnType<typeof makeMessagingEngine>>;
  let active: Promise<void> | undefined;
  function startSync() {
    if (!active) {
      active = Effect.runPromise(engine.start({ apiId, apiHash }))
        .then(() => {
          const snapshot = engine.snapshot();
          if (snapshot.phase !== 'ready')
            throw new Error(snapshot.error ?? 'Telegram sync could not start');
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
    apps.clear();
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
    if (closed || !active || engine.snapshot().phase !== 'ready')
      throw new Error('Telegram login required');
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
      (!snap.online || snap.sync === 'current') &&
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
  const refreshedRichMessages = new Set<string>();
  function hasUnmappedRichMedia(message: TelegramMessage): boolean {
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
    const stale = messages.filter(
      (m) => hasUnmappedRichMedia(m) && !refreshedRichMessages.has(`${id}:${m.id}`),
    );
    if (!stale.length) return messages;
    const target = await peer(id);
    const epoch = cacheStore.currentEpoch();
    const updatedById = new Map<number, TelegramMessage>();
    for (const m of stale) {
      refreshedRichMessages.add(`${id}:${m.id}`);
      try {
        const page = await Effect.runPromise(transport.getHistory(target, 1, m.id + 1));
        const fresh = page.messages.find((item) => item.peerId === id && item.id === m.id);
        if (fresh) updatedById.set(m.id, fresh);
      } catch {}
    }
    if (!updatedById.size) return messages;
    if (!closed && cacheStore.currentEpoch() === epoch) {
      await Effect.runPromise(
        cacheStore.putMessages(
          [...updatedById.values()].map((m) => ({ ...m, cacheEpoch: epoch })),
        ),
      );
    }
    return messages.map((m) => updatedById.get(m.id) ?? m);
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
    if (!dialog) throw new Error("Telegram chat not found");
    const caps = messageCapabilities(dialog, message);
    return { target, caps };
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
    ),
    avatar: async (id: string, version?: string) =>
      Effect.runPromise(engine.downloadAvatar(await peer(id), version)),
    wallpaper: async (id: string) => {
      requireAccount();
      return Effect.runPromise(engine.downloadWallpaper(id));
    },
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
      if (
        snapshot.online &&
        before === undefined &&
        limit <= 50 &&
        snapshot.dialogs.some((dialog) => dialog.peer.id === id)
      ) {
        const view = await firstPage(id);
        if (view.historyError && view.messages.length === 0) throw new Error(view.historyError);
        const truncated = view.messages.length > limit;
        const messages = await refreshStaleRichMessages(id, view.messages.slice(-limit));
        return {
          messages,
          hasOlder: truncated || view.hasOlderMessages,
          nextBeforeMessageId: truncated ? messages[0]?.id : view.nextBeforeMessageId,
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
        return { messages, hasOlder: rows.length > limit, nextBeforeMessageId: messages[0]?.id };
      }
      const epoch = cacheStore.currentEpoch();
      const page = await Effect.runPromise(transport.getHistory(target, limit, before));
      if (!closed && cacheStore.currentEpoch() === epoch)
        await Effect.runPromise(
          cacheStore.putMessages(page.messages.map((m) => ({ ...m, cacheEpoch: epoch }))),
        );
      return page;
    },
    async send(
      id: string,
      text: string,
      randomId: string,
      mid?: number,
      mentions?: Parameters<typeof mentionFormats>[1],
    ) {
      const { target, reply } = await replyDestination(id, mid);
      return Effect.runPromise(
        transport.sendText(target, text, randomId, reply, await mentionFormats(text, mentions)),
      );
    },
    async around(id: string, mid: number, limit: number) {
      if (!transport.getHistoryAround) throw new Error('History around message unavailable');
      return Effect.runPromise(transport.getHistoryAround(await peer(id), mid, limit));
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
      return { ...page, peerId: target.id, rootId: String(reply!.messageId) };
    },
    typing: async (id: string, active: boolean, topicId?: number) =>
      Effect.runPromise(
        transport.setTyping(await peer(id), active ? 'typing' : undefined, topicId),
      ),
    markRead: async (id: string) => {
      const target = await peer(id);
      const snapDialog = engine.snapshot().dialogs.find((d) => d.peer.id === id);
      const dialog =
        snapDialog ??
        (transport.getDialog
          ? await Effect.runPromise(transport.getDialog(target))
          : (await dialogs()).dialogs.find((d) => d.peer.id === id));
      if (dialog?.unreadMark) await Effect.runPromise(engine.setUnreadMark(target, false));
      if (snapDialog) {
        await Effect.runPromise(engine.retryMarkRead(id));
      } else if (dialog?.topMessageId) {
        await Effect.runPromise(transport.readHistory(target, dialog.topMessageId));
      }
      if (dialog?.unreadReactionsCount && transport.readAllNotifications) {
        await Effect.runPromise(transport.readAllNotifications(target, 'reaction')).catch(() => {});
      }
      if (dialog?.unreadMentionsCount && transport.readAllNotifications) {
        await Effect.runPromise(transport.readAllNotifications(target, 'mention')).catch(() => {});
      }
    },
    react: async (id: string, mid: number, emoji?: string) =>
      Effect.runPromise(transport.setReaction(await peer(id), mid, emoji)),
    async edit(
      id: string,
      mid: number,
      text: string,
      mentions?: Parameters<typeof mentionFormats>[1],
    ) {
      const { target, caps } = await messageRights(id, mid);
      if (!caps.canEdit) throw new Error("Editing is unavailable for this message");
      return Effect.runPromise(transport.editMessage(target, mid, text, await mentionFormats(text, mentions)));
    },
    async remove(id: string, mid: number, revoke = true) {
      const {target, caps} = await messageRights(id, mid);
      if (!caps.canDelete || !(revoke ? caps.canDeleteForEveryone : caps.canDeleteForMe))
        throw new Error("This deletion option is unavailable for this message");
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
    ) {
      const { target, reply } = await replyDestination(id, replyId);
      const formats = await mentionFormats(caption, mentions);
      const prepared =
        kind === 'voice' || kind === 'round-video' ? await prepareRecording(file, kind) : undefined;
      return Effect.runPromise(
        transport.sendFile(target, prepared?.file ?? file, {
          caption,
          formats,
          randomId: randomBytes(8).readBigInt64LE().toString(),
          asSticker: false,
          sendAs:
            kind === 'file'
              ? 'file'
              : prepared || kind === 'media' || /^(image|video)\//.test(file.type)
                ? 'media'
                : 'file',
          recording: prepared?.recording,
          reply,
        }),
      );
    },
    async uploadAlbum(
      id: string,
      files: File[],
      caption: string,
      replyId?: number,
      mentions?: Parameters<typeof mentionFormats>[1],
      kind?: 'file' | 'media',
    ) {
      if (files.length < 2 || files.length > 10)
        throw new RangeError('An album contains 2–10 items');
      const { target, reply } = await replyDestination(id, replyId);
      return Effect.runPromise(
        transport.sendAlbum(
          target,
          files.map((file) => ({
            file,
            randomId: randomBytes(8).readBigInt64LE().toString(),
            sendAs:
              kind === 'file'
                ? 'file'
                : kind === 'media' || /^(image|video)\//.test(file.type)
                  ? 'media'
                  : 'file',
          })),
          { caption, reply, formats: await mentionFormats(caption, mentions) },
        ),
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
      await Effect.runPromise(transport.deleteDialog(await peer(id), 'leave'));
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
      return Effect.runPromise(transport.getSavedHistory(await peer(id), limit, before));
    },
    async pinned(id: string) {
      return Effect.runPromise(transport.getPinnedMessages(await peer(id)));
    },
    async pin(id: string, mid: number, selected: boolean) {
      const { target, caps } = await messageRights(id, mid);
      if (!caps.canPin) throw new Error("Pinning is unavailable for this message");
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
      const { message } = await verifiedMessage(id, mid);
      if (fileId === 'poster' && message.linkPreview?.hasPhoto) {
        const blob = await Effect.runPromise(engine.downloadMedia(message, { preview: true }));
        return {
          mimeType: blob.type,
          size: blob.size,
          read: async (range?: { start: number; end: number }) =>
            range ? blob.slice(range.start, range.end + 1, blob.type) : blob,
        };
      }
      const media =
        fileId === 'preview'
          ? message.linkPreview?.media
          : fileId && /^rich-\d+$/.test(fileId)
            ? richControls(message).assets[Number(fileId.slice(5))]
            : !fileId
              ? message.media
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
    updates: (onUpdate: (batch: unknown) => void, signal: AbortSignal) =>
      Effect.runPromise(
        transport.updates.pipe(Stream.runForEach((batch) => Effect.sync(() => onUpdate(batch)))),
        { signal },
      ),
    async logout() {
      await Effect.runPromise(transport.logOut());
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
