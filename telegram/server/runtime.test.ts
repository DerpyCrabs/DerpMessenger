import { afterEach, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeTools } from './native-tools';
import type { MessagingEngine } from '../src/telegram/core/engine';
import type { TelegramSticker, TelegramTransport } from '../src/telegram/types';
import { openTelegramAccount } from './runtime';
import { createMtprotoError } from '../src/telegram/mtproto/errors';
import { createFixtureTelegramTransport } from '../src/telegram/transports/fixtureTransport';
import { telegramProvider } from '../../server/telegram/provider';
import type { TransportSessionStorage } from '../src/telegram/persistence/store';

const dirs: string[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
it('runs two-factor login, dialog discovery, history, sending, gap recovery and restart against the upstream test transport', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-server-test-'));
  dirs.push(directory);
  vi.stubGlobal('window', { location: new URL('http://127.0.0.1/?scenario=auth') });
  let restored: unknown;
  const deletionScopes: boolean[] = [];
  let stickerDownloads = 0;
  const fixture = Effect.fn(function* (store: TransportSessionStorage) {
    restored = yield* store.loadTransportSession;
    if (restored) window.location.search = '';
    const transport = yield* createFixtureTelegramTransport({ chats: [], asset: () => undefined });
    yield* store.saveTransportSession({ fixtureSession: true });
    return {
      ...transport,
      downloadSticker: (sticker: Parameters<typeof transport.downloadSticker>[0]) => {
        stickerDownloads++;
        return transport.downloadSticker(sticker);
      },
      deleteMessages: (...args: Parameters<typeof transport.deleteMessages>) => {
        deletionScopes.push(args[2]);
        return transport.deleteMessages(...args);
      },
    };
  });
  const options = { directory, apiId: 1, apiHash: 'fixture' };
  const runtime = await openTelegramAccount(options, fixture);
  const provider = telegramProvider(runtime);
  try {
    expect(await provider.status()).toEqual({ state: 'phone' });
    await expect(provider.rooms()).rejects.toThrow('login required');
    expect(await provider.requestCode('+15550123456')).toEqual({ state: 'code' });
    expect(await provider.submitCode('22222')).toEqual({ state: 'password' });
    expect(await provider.submitPassword('correct')).toEqual({
      state: 'authorized',
      userId: '900000001',
    });
    await provider.accountTools({ action: 'gifs' });
    const previews = await Promise.all([
      provider.stickerAsset('gif-1'),
      provider.stickerAsset('gif-1'),
    ]);
    expect(await previews[0].text()).toEqual(await previews[1].text());
    expect(stickerDownloads).toBe(1);
    expect(previews[0].headers.get('cache-control')).toContain('private');
    expect(provider.syncStatus()).toMatchObject({ phase: 'ready', online: true });
    const room = (await provider.rooms()).find((r) => r.id === 'u:101')!;
    expect(room.name).toBeTruthy();
    const search = () => provider.chatTools('u:101', { action: 'gifs', query: 'otter' });
    await Promise.all([search(), search()]);
    await search();
    expect(window.__televechaFixture?.stats.searchGifs).toBe(1);
    await provider.chatTools('g:303', { action: 'gifs', query: 'otter' });
    expect(window.__televechaFixture?.stats.searchGifs).toBe(2);

    expect(JSON.stringify(room)).not.toContain('accessHash');
    expect((await provider.history(room.id, { count: 5 })).messages).toHaveLength(5);
    const sent = await provider.send(room.id, 'hello from server', { randomId: '117' });
    expect(sent.text).toBe('hello from server');
    expect((await provider.history(room.id, { count: 5 })).messages.at(-1)?.id).toBe(sent.id);
    expect(JSON.stringify(sent)).not.toContain('accessHash');
    expect(
      (await provider.search(room.id, 'hello from server')).messages.some((m) => m.id === sent.id),
    ).toBe(true);
    expect(
      (await provider.around(room.id, sent.id, { count: 10 })).messages.some(
        (m) => m.id === sent.id,
      ),
    ).toBe(true);
    expect(
      (await provider.searchAll('hello from server', { count: 10 })).messages.some(
        (m) => m.id === sent.id && m.peerId === room.id,
      ),
    ).toBe(true);
    await expect(provider.edit(room.id, '79', 'invalid edit')).rejects.toThrow(
      'Editing is unavailable',
    );
    const edited = await provider.edit(room.id, sent.id, 'edited from server');
    expect(edited.text).toBe('edited from server');
    expect(
      (await provider.history(room.id, { count: 5 })).messages.find((m) => m.id === sent.id)?.text,
    ).toBe('edited from server');
    await provider.react(room.id, sent.id, '👍');
    expect((await provider.history(room.id, { count: 5 })).messages.at(-1)?.myEmoji).toContain(
      '👍',
    );
    await provider.remove(room.id, sent.id, false);
    const revoke = await provider.send(room.id, 'remove for everyone', { randomId: '118' });
    const replied = await provider.send(room.id, 'reply in dm', {
      randomId: '119',
      threadId: revoke.id,
    });
    expect(replied.parent).toBe(revoke.id);
    expect(replied.topicId).toBeUndefined();
    await provider.remove(room.id, revoke.id, true);
    expect(deletionScopes).toEqual([false, true]);
    expect(
      (await provider.history(room.id, { count: 5 })).messages.some((m) => m.id === sent.id),
    ).toBe(false);
    await provider.read(room.id);
    const state = await provider.state();
    expect((await provider.sync(state)).type).toBe('complete');
  } finally {
    await provider.close();
  }
  const file = await stat(join(directory, 'transport.sqlite'));
  expect(file.mode & 0o777).toBe(0o600);
  const reopened = await openTelegramAccount(options, fixture);
  try {
    expect(restored).toEqual({ fixtureSession: true });
    const restoredProvider = telegramProvider(reopened);
    await restoredProvider.accountTools({ action: 'gifs' });
    expect((await restoredProvider.stickerAsset('gif-1')).status).toBe(200);
    expect(stickerDownloads).toBe(1);
    expect((await reopened.history('u:101', 4)).messages).toHaveLength(4);
  } finally {
    await reopened.logout();
  }
});

it('shares first-page reads across callers, surfaces live updates and preserves the raw history cursor', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-server-history-'));
  dirs.push(directory);
  vi.stubGlobal('window', { location: new URL('http://127.0.0.1/') });
  const fixture = Effect.fn(function* () {
    const transport = yield* createFixtureTelegramTransport({ chats: [], asset: () => undefined });
    const original = transport.getHistory;
    return {
      ...transport,
      getHistory: (peer, limit, before) =>
        original(peer, limit, before).pipe(
          Effect.map((page) => {
            if (before || peer.id !== 'u:101') return page;
            // MTProto can include unsupported messages with IDs but no renderable body.
            return { ...page, messages: page.messages.slice(1) };
          }),
        ),
    } satisfies import('../src/telegram/types').TelegramTransport;
  });
  const runtime = await openTelegramAccount({ directory, apiId: 1, apiHash: 'fixture' }, fixture);
  try {
    const control = window.__televechaFixture!;
    const beforeReads = control.stats.readHistory;
    const beforeLoads = control.stats.getHistory;
    const [full, short] = await Promise.all([
      runtime.history('u:101'),
      runtime.history('u:101', 4),
    ]);
    expect(control.stats.getHistory).toBe(beforeLoads + 1);
    expect(full.nextBeforeMessageId).toBeLessThan(full.messages[0]!.id);
    expect(short.messages).toEqual(full.messages.slice(-4));
    expect(short.nextBeforeMessageId).toBe(short.messages[0]!.id);
    expect(short.hasOlder).toBe(true);
    const older = await runtime.history('u:101', 4, short.nextBeforeMessageId);
    expect(older.messages).toHaveLength(4);
    expect(older.messages.every((m) => m.id < short.nextBeforeMessageId!)).toBe(true);
    const loads = control.stats.getHistory;
    control.receiveMessage({ ...full.messages.at(-1)!, text: 'received after cache fill' });
    await vi.waitFor(async () => {
      expect((await runtime.history('u:101', 4)).messages.at(-1)?.text).toBe(
        'received after cache fill',
      );
    });
    expect(control.stats.getHistory).toBe(loads);
    expect(control.stats.readHistory).toBe(beforeReads);
    control.failNextHistory('g:303', 'upstream history failure');
    await expect(runtime.history('g:303')).rejects.toThrow('upstream history failure');
  } finally {
    await runtime.close();
  }
  window.location.search = '?scenario=connect-fails-once';
  const offline = await openTelegramAccount({ directory, apiId: 1, apiHash: 'fixture' }, fixture);
  try {
    expect(offline.syncStatus().online).toBe(false);
    const page = await offline.history('u:101', 4);
    expect(page.messages.at(-1)?.text).toBe('received after cache fill');
    expect(page.hasOlder).toBe(true);
    expect((await offline.history('u:101', 4, page.nextBeforeMessageId)).messages).toHaveLength(4);
    expect(window.__televechaFixture!.stats.getHistory).toBe(0);
  } finally {
    await offline.close();
  }
});

it('rejects markRead when upstream readHistory fails instead of returning a false success', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-server-read-fail-'));
  dirs.push(directory);
  vi.stubGlobal('window', { location: new URL('http://127.0.0.1/') });
  let failRead = true;
  const fixture = Effect.fn(function* () {
    const transport = yield* createFixtureTelegramTransport({ chats: [], asset: () => undefined });
    const originalRead = transport.readHistory;
    return {
      ...transport,
      readHistory: (...args: Parameters<typeof originalRead>) =>
        failRead
          ? Effect.fail(createMtprotoError('transport', 'upstream readHistory failed'))
          : originalRead(...args),
    } satisfies import('../src/telegram/types').TelegramTransport;
  });
  const runtime = await openTelegramAccount({ directory, apiId: 1, apiHash: 'fixture' }, fixture);
  try {
    const unreadDialog = (await runtime.dialogs()).dialogs.find((d) => d.unreadCount > 0);
    expect(unreadDialog).toBeDefined();
    await expect(
      runtime.markRead(unreadDialog!.peer.id, { maxMessageId: unreadDialog!.topMessageId }),
    ).rejects.toThrow(/Could not mark/);
    failRead = false;
    await runtime.markRead(unreadDialog!.peer.id, { maxMessageId: unreadDialog!.topMessageId });
    const after = (await runtime.dialogs()).dialogs.find(
      (d) => d.peer.id === unreadDialog!.peer.id,
    );
    expect(after?.unreadCount).toBe(0);
  } finally {
    await runtime.close();
  }
});

it.each(['live', 'history'])('reconciles a %s reaction missing the unread flag', async (source) => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-server-reaction-gap-'));
  dirs.push(directory);
  vi.stubGlobal('window', { location: new URL('http://127.0.0.1/') });
  const id = 'u:101';
  const reactions = [{ emoji: '👍', count: 1, chosen: false }];
  let unread: import('../src/telegram/types').TelegramMessage | undefined;
  let checks = 0;
  const fixture = Effect.fn(function* () {
    const transport = yield* createFixtureTelegramTransport({ chats: [], asset: () => undefined });
    return {
      ...transport,
      getHistory: (peer, limit, before) =>
        transport.getHistory(peer, limit, before).pipe(
          Effect.map((page) => {
            if (source !== 'history' || peer.id !== id || before) return page;
            const message = { ...page.messages.at(-1)!, outgoing: true, reactions };
            unread = { ...message, unreadReaction: true };
            return { ...page, messages: [...page.messages.slice(0, -1), message] };
          }),
        ),
      getUnreadNotifications: () =>
        Effect.sync(() => {
          checks++;
          return { count: unread ? 1 : 0, messages: unread ? [unread] : [] };
        }),
      readAllNotifications: () =>
        Effect.sync(() => {
          unread = undefined;
          return {};
        }),
    } satisfies TelegramTransport;
  });
  const runtime = await openTelegramAccount({ directory, apiId: 1, apiHash: 'fixture' }, fixture);
  const controller = new AbortController();
  const sub = runtime.updates(() => {}, controller.signal);
  try {
    if (source === 'live') {
      const sent = await telegramProvider(runtime).send(id, 'test', { randomId: '98111' });
      const message = (await runtime.history(id)).messages.find((m) => String(m.id) === sent.id)!;
      unread = { ...message, reactions, unreadReaction: true };
      window.__televechaFixture!.emit({
        type: 'reaction-changed',
        peerId: id,
        messageId: message.id,
        reactions,
        unreadReaction: false,
      });
    } else {
      await runtime.history(id);
    }
    const count = async () =>
      (await runtime.dialogs()).dialogs.find((d) => d.peer.id === id)?.unreadReactionsCount ?? 0;
    await vi.waitFor(async () => expect(await count()).toBe(1));
    expect(checks).toBe(1);
    await runtime.markRead(id);
    expect(unread).toBeUndefined();
    await runtime.history(id);
    expect(await count()).toBe(0);
    expect(checks).toBe(2);
  } finally {
    controller.abort();
    await sub.catch(() => {});
    await runtime.close();
  }
});

it('forwards unread reaction counts even for repeated updates to the same message', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-server-reactions-'));
  dirs.push(directory);
  vi.stubGlobal('window', { location: new URL('http://127.0.0.1/') });
  const fixture = Effect.fn(function* () {
    return yield* createFixtureTelegramTransport({ chats: [], asset: () => undefined });
  });
  const runtime = await openTelegramAccount({ directory, apiId: 1, apiHash: 'fixture' }, fixture);
  const controller = new AbortController();
  const counts: number[] = [];
  const sub = runtime.updates((batch) => {
    for (const update of (batch as {
      updates: Array<{ type: string; peerId: string; unreadReactions: number }>;
    }).updates) {
      if (update.type === 'dialog-reactions' && update.peerId === 'u:101')
        counts.push(update.unreadReactions);
    }
  }, controller.signal);
  try {
    const message = (await runtime.history('u:101', 20)).messages.at(-1)!;
    for (const unreadReaction of [true, true, false, true]) {
      window.__televechaFixture!.emit({
        type: 'reaction-changed',
        peerId: message.peerId,
        messageId: message.id,
        reactions: unreadReaction ? [{ emoji: '👍', count: 1, chosen: false }] : [],
        unreadReaction,
      });
      await vi.waitFor(() => expect(counts.at(-1)).toBe(Number(unreadReaction)));
    }
    expect(counts).toEqual([1, 0, 1]);
  } finally {
    controller.abort();
    await sub.catch(() => {});
    await runtime.close();
  }
});

it('forwards recovered updates and engine-sync-recovered after disconnect/reconnect recovery', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-server-recover-'));
  dirs.push(directory);
  vi.stubGlobal('window', { location: new URL('http://127.0.0.1/') });
  let recoveredMsg: import('../src/telegram/types').TelegramMessage | undefined;
  const fixture = Effect.fn(function* () {
    const transport = yield* createFixtureTelegramTransport({ chats: [], asset: () => undefined });
    const origGetDiff = transport.getDifference;
    return {
      ...transport,
      getDifference: () =>
        Effect.gen(function* () {
          const base = yield* origGetDiff();
          if (recoveredMsg && base.type === 'complete') {
            const msg = recoveredMsg;
            recoveredMsg = undefined;
            return {
              ...base,
              cursor: { ...base.cursor, pts: base.cursor.pts + 1 },
              updates: [
                ...base.updates,
                {
                  type: 'new-message' as const,
                  message: msg,
                  pts: base.cursor.pts + 1,
                  ptsCount: 1,
                },
              ],
            };
          }
          return base;
        }),
    } satisfies import('../src/telegram/types').TelegramTransport;
  });
  const runtime = await openTelegramAccount({ directory, apiId: 1, apiHash: 'fixture' }, fixture);
  const controller = new AbortController();
  const received: Array<{ type?: string; message?: { id?: number; text?: string } }> = [];
  const sub = runtime
    .updates((batch) => {
      const updates = (
        batch as { updates?: Array<{ type?: string; message?: { id?: number; text?: string } }> }
      )?.updates;
      if (Array.isArray(updates)) received.push(...updates);
    }, controller.signal)
    .catch(() => {});
  try {
    const first = (await runtime.dialogs()).dialogs[0]!;
    const before = await runtime.history(first.peer.id, 20);
    const nextId = Math.max(first.topMessageId, ...before.messages.map((m) => m.id)) + 1;
    recoveredMsg = {
      id: nextId,
      peerId: first.peer.id,
      senderId: first.peer.id,
      senderName: first.title,
      outgoing: false,
      date: Math.floor(Date.now() / 1000),
      text: 'recovered after websocket drop',
    };
    // Simulate a gap/reconnect recovery that runs engine.reconcileStartup(false) -> getDifference()
    window.__televechaFixture!.emit({ type: 'too-long' });
    await vi.waitFor(
      () => {
        expect(received.some((u) => u.message?.id === nextId)).toBe(true);
        expect(received.some((u) => u.type === 'engine-sync-recovered')).toBe(true);
      },
      { timeout: 4000 },
    );
    const after = await runtime.history(first.peer.id, 20);
    expect(
      after.messages.some((m) => m.id === nextId && m.text === 'recovered after websocket drop'),
    ).toBe(true);
  } finally {
    controller.abort();
    await sub;
    await runtime.close();
  }
});

it('markRead handles maxMessageId beyond snapDialog.topMessageId and clears mention/reaction badges via engine', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-server-read-max-'));
  dirs.push(directory);
  vi.stubGlobal('window', { location: new URL('http://127.0.0.1/') });
  const fixture = Effect.fn(function* () {
    const transport = yield* createFixtureTelegramTransport({ chats: [], asset: () => undefined });
    const origGetDialogs = transport.getDialogs;
    return {
      ...transport,
      getDialogs: (...args: Parameters<typeof origGetDialogs>) =>
        origGetDialogs(...args).pipe(
          Effect.map((page) => ({
            ...page,
            dialogs: page.dialogs.map((d) =>
              d.peer.id === 'u:101'
                ? { ...d, unreadCount: 3, unreadMentionsCount: 2, unreadReactionsCount: 1 }
                : d,
            ),
          })),
        ),
    } satisfies import('../src/telegram/types').TelegramTransport;
  });
  const runtime = await openTelegramAccount({ directory, apiId: 1, apiHash: 'fixture' }, fixture);
  try {
    const before = (await runtime.dialogs()).dialogs.find((d) => d.peer.id === 'u:101')!;
    expect(before.unreadCount).toBeGreaterThan(0);
    expect(before.unreadMentionsCount).toBe(2);
    expect(before.unreadReactionsCount).toBe(1);

    // Passing maxMessageId strictly greater than snapDialog.topMessageId must NOT throw a false error
    const higherMax = before.topMessageId + 50;
    await runtime.markRead('u:101', { maxMessageId: higherMax });
    const after = (await runtime.dialogs()).dialogs.find((d) => d.peer.id === 'u:101')!;
    expect(after.unreadCount).toBe(0);
    expect(after.readInboxMaxId).toBeGreaterThanOrEqual(higherMax);
    expect(after.unreadMentionsCount).toBe(0);
    expect(after.unreadReactionsCount).toBe(0);
  } finally {
    await runtime.close();
  }
});

it('routes read-notifications, mute, archive, and leave through engine so dialogs reflect state immediately', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-server-dialog-mut-'));
  dirs.push(directory);
  vi.stubGlobal('window', { location: new URL('http://127.0.0.1/') });
  const fixture = Effect.fn(function* () {
    const transport = yield* createFixtureTelegramTransport({ chats: [], asset: () => undefined });
    const origGetDialogs = transport.getDialogs;
    return {
      ...transport,
      getDialogs: (...args: Parameters<typeof origGetDialogs>) =>
        origGetDialogs(...args).pipe(
          Effect.map((page) => ({
            ...page,
            dialogs: page.dialogs.map((d) =>
              d.peer.id === 'u:101' ? { ...d, unreadMentionsCount: 4, unreadReactionsCount: 2 } : d,
            ),
          })),
        ),
    } satisfies import('../src/telegram/types').TelegramTransport;
  });
  const runtime = await openTelegramAccount({ directory, apiId: 1, apiHash: 'fixture' }, fixture);
  try {
    await runtime.chatTools('u:101', { action: 'read-notifications', kind: 'mention' });
    await runtime.chatTools('u:101', { action: 'read-notifications', kind: 'reaction' });
    let dm = (await runtime.dialogs()).dialogs.find((d) => d.peer.id === 'u:101')!;
    expect(dm.unreadMentionsCount).toBe(0);
    expect(dm.unreadReactionsCount).toBe(0);

    await runtime.chatTools('u:101', { action: 'mute', selected: true });
    dm = (await runtime.dialogs()).dialogs.find((d) => d.peer.id === 'u:101')!;
    expect(dm.muted).toBe(true);

    await runtime.chatTools('u:101', { action: 'archive', selected: true });
    dm = (await runtime.dialogs()).dialogs.find((d) => d.peer.id === 'u:101')!;
    expect(dm.archived).toBe(true);

    const groupBefore = (await runtime.dialogs()).dialogs.find((d) => d.peer.id === 'g:303');
    expect(groupBefore).toBeDefined();
    await runtime.leave('g:303');
    const groupAfter = (await runtime.dialogs()).dialogs.find((d) => d.peer.id === 'g:303');
    expect(groupAfter).toBeUndefined();
  } finally {
    await runtime.close();
  }
});

it('preserves story.forwardedFrom peerId, messageId, and username in telegramProvider', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'tg-server-story-fwd-'));
  dirs.push(directory);
  vi.stubGlobal('window', { location: new URL('http://127.0.0.1/') });
  const fixture = Effect.fn(function* () {
    const transport = yield* createFixtureTelegramTransport({ chats: [], asset: () => undefined });
    const origGetHistory = transport.getHistory;
    return {
      ...transport,
      getHistory: (peer, limit, before) =>
        origGetHistory(peer, limit, before).pipe(
          Effect.map((page) =>
            peer.id === 'u:101' && !before
              ? {
                  ...page,
                  messages: [
                    ...page.messages,
                    {
                      id: 9999,
                      peerId: 'u:101',
                      senderId: 'u:101',
                      outgoing: false,
                      date: 1_700_000_200,
                      text: '',
                      story: {
                        peerId: 'u:101',
                        id: 55,
                        caption: 'story caption',
                        forwardedFrom: {
                          name: 'Original Author',
                          peerId: 'u:888',
                          messageId: 19,
                          username: 'orig_author',
                        },
                      },
                    },
                  ],
                }
              : page,
          ),
        ),
    } satisfies import('../src/telegram/types').TelegramTransport;
  });
  const runtime = await openTelegramAccount({ directory, apiId: 1, apiHash: 'fixture' }, fixture);
  const provider = telegramProvider(runtime);
  try {
    const history = await provider.history('u:101', { count: 20 });
    const storyMsg = history.messages.find((m) => m.id === '9999');
    expect(storyMsg?.story?.forwardedFrom).toEqual({
      name: 'Original Author',
      peerId: 'u:888',
      messageId: 19,
      username: 'orig_author',
    });
  } finally {
    await provider.close();
  }
});

it('forwards deletedMessageIds on peer-scoped Telegram delete-messages updates', async () => {
  const { telegramAccounts } = await import('../../server/telegram-accounts.mjs');
  let emit: ((batch: unknown) => void) | undefined;
  const manager = telegramAccounts({}, '', () => {}, (async () => ({
    updates: (listener: (batch: unknown) => void) => {
      emit = listener;
    },
  })) as unknown as Parameters<typeof telegramAccounts>[3]);
  const client = await manager.connect({ id: 'tg:1' });
  const events: unknown[] = [];
  const ac = new AbortController();
  const listening = client.updates([], (ev: unknown) => events.push(ev), { signal: ac.signal });
  emit!({ updates: [{ type: 'delete-messages', peerId: 'c:202', messageIds: [11, 12] }] });
  expect(events).toEqual([{ type: 'delete', roomId: 'c:202', deletedMessageIds: ['11', '12'] }]);
  ac.abort();
  await listening;
});

it('keeps early installed stickers available beyond the transient document limit', async () => {
  const stickers = Array.from({ length: 10_001 }, (_, i) => ({
    id: String(i),
    accessHash: '1',
    fileReference: new Uint8Array(),
    emoji: '⭐',
    mimeType: 'image/webp',
  }));
  const getStickerPacks = vi.fn(() => Effect.succeed([{ id: 'pack', title: 'Stars', stickers }]));
  const engine = {
    getStickerPacks,
    downloadSticker: (sticker: TelegramSticker) => Effect.succeed(new Blob([sticker.id])),
  };
  const tools = nativeTools(
    {} as TelegramTransport,
    () => engine as unknown as MessagingEngine,
    vi.fn(),
    vi.fn(),
    vi.fn(),
  );
  const load = () => tools.accountTools({ action: 'sticker-packs' });
  await Promise.all([load(), load()]);
  expect(getStickerPacks).toHaveBeenCalledOnce();
  expect(await (await tools.stickerAsset('0')).text()).toBe('0');
  expect(await (await tools.stickerAsset('10000')).text()).toBe('10000');
});
