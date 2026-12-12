import { execFileSync } from 'node:child_process';
import { expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { createStore } = await import(
  /* @vite-ignore */ new URL('../../server/store.mjs', import.meta.url).href
);
const { createWorkspace } = await import(
  /* @vite-ignore */ new URL('../../server/workspace.mjs', import.meta.url).href
);
const { telegramAccounts } = await import(
  /* @vite-ignore */ new URL('../../server/telegram-accounts.mjs', import.meta.url).href
);
const { apiHandler } = await import(
  /* @vite-ignore */ new URL('../../server/http.mjs', import.meta.url).href
);
import { openTelegramAccount } from './runtime';
import { telegramDirectory, telegramProvider } from '../../server/telegram/provider';
import { createFixtureTelegramTransport } from '../src/telegram/transports/fixtureTransport';

it('exercises persistent login, media, bot buttons, folders and forum management through the workspace HTTP API', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-facade-'));
  const store = createStore(directory);
  vi.stubGlobal('window', { location: new URL('http://localhost/?scenario=auth') });
  const peer = { id: 'u:717', kind: 'user', accessHash: 'private-secret' };
  const attachment = {
    id: 21,
    peerId: peer.id,
    senderId: peer.id,
    text: 'Media',
    date: 1700000000,
    outgoing: false,
    media: { kind: 'file', name: 'fixture.bin', mimeType: 'application/octet-stream', size: 5 },
    botKeyboard: {
      kind: 'inline',
      rows: [
        [
          { kind: 'callback', text: 'Press', data: [1, 2], bot: peer },
          { kind: 'simple-web-app', text: 'Open', url: 'https://example.test', bot: peer },
        ],
      ],
    },
  };
  attachment.richMessage = {
    blocks: [
      {
        kind: 'buttons',
        align: 'left',
        buttons: [{ kind: 'callback', text: 'Inline', data: [5], bot: peer }],
      },
      {
        kind: 'media',
        mediaKind: 'file',
        attachment: {
          kind: 'file',
          name: 'rich.bin',
          mimeType: 'application/octet-stream',
          size: 5,
          cacheKey: 'private-key',
        },
      },
    ],
  };
  const poll = {
    id: 22,
    peerId: peer.id,
    senderId: peer.id,
    text: 'Vote',
    date: 1700000001,
    outgoing: false,
    poll: {
      id: '999',
      hash: 'private-poll',
      question: 'Yes?',
      answers: [{ option: '01', text: 'Yes' }],
      closed: false,
      publicVoters: false,
      multipleChoice: false,
      quiz: false,
      revotingDisabled: false,
      hideResultsUntilClose: false,
      results: {},
    },
  };
  const create = Effect.fn(
    function* (
      /** @type {import('../src/telegram/persistence/store').TransportSessionStorage} */ s,
    ) {
      window.location.search = (yield* s.loadTransportSession) ? '' : '?scenario=auth';
      yield* s.saveTransportSession({ test: true });
      return yield* createFixtureTelegramTransport({
        chats: [
          { peer, title: 'Fixture', color: '#445566', history: [attachment, poll] },
          {
            peer: { kind: 'channel', id: 'c:707', accessHash: '7' },
            title: 'Public news',
            color: '#445566',
            history: [],
          },
        ],
        asset: async (_media, opts) => {
          const blob = new Blob(['abcde'], { type: 'application/octet-stream' });
          return opts?.range ? blob.slice(opts.range.start, opts.range.end + 1, blob.type) : blob;
        },
      });
    },
  );
  const open = async (account) =>
    telegramProvider(
      await openTelegramAccount(
        { directory: telegramDirectory(account, directory), apiId: 42, apiHash: 'fixture' },
        create,
      ),
      account.id,
    );
  const tg = telegramAccounts(store, directory, () => {}, open, {
    invalidate: (id) => ws.invalidateAccount(id),
  });
  const ws = createWorkspace(store, { directory, telegram: tg, rocketUrl: 'http://localhost' });
  const handler = apiHandler(ws, {
    origin: 'http://localhost',
    rocketUrl: 'http://localhost',
    localSocket: true,
    telegram: { ...tg, configured: true },
  });
  const srv = createServer((req, res) => void handler(req, res, () => res.end()));
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const address = srv.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP listener');
  const origin = 'http://127.0.0.1:' + address.port;
  const request = async (path, data, method = data === undefined ? 'GET' : 'POST') => {
    const res = await fetch(origin + path, {
      method,
      ...(data !== undefined
        ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }
        : {}),
    });
    const result = await res.json();
    expect(res.status, JSON.stringify(result)).toBeLessThan(300);
    return result;
  };
  try {
    const auth = '/api/accounts/telegram/auth';
    const { flowId } = await request(auth, { phone: '+15550123456' });
    expect(await request(auth + '/' + flowId, { code: '22222' })).toMatchObject({
      state: 'password',
    });
    const { account } = await request(auth + '/' + flowId, { password: 'correct' });
    const prefix = '/api/chats/' + encodeURIComponent(account.id + ':' + peer.id);
    const forums = '/api/chats/' + encodeURIComponent(account.id + ':c:202');
    const folders = '/api/accounts/' + account.id + '/folders';
    expect((await request('/api/workspace')).chats.some((c) => c.name === 'Fixture')).toBe(true);
    const avatar = await fetch(
      origin +
        '/api/accounts/' +
        account.id +
        '/telegram-media/' +
        encodeURIComponent('avatar:u:101@fixture-u:101'),
    );
    expect(avatar.status).toBe(200);
    expect(avatar.headers.get('content-type')).toBe('image/svg+xml');
    expect(await avatar.text()).toContain('<svg');
    await request(prefix + '/typing', { active: true, threadId: '21' });
    await request(prefix + '/typing', { active: false, threadId: '21' });
    const serverEvents = await fetch(origin + '/api/events');
    const reader = serverEvents.body.getReader();
    await reader.read();
    const emit = setInterval(
      () =>
        window.__televechaFixture?.emit({
          type: 'activity',
          activity: {
            peerId: peer.id,
            senderId: 'u:103',
            senderName: 'Fixture author',
            kind: 'typing',
            topicId: 21,
          },
        }),
      15,
    );
    try {
      let event = '';
      while (!event.includes('"kind":"activity"')) {
        const part = await reader.read();
        if (part.done) throw new Error('Event stream closed');
        event += new TextDecoder().decode(part.value);
      }
      expect(event).toContain('"name":"Fixture author"');
      expect(event).toContain('"threadId":"21"');
      expect(event).toContain('"activities":["user-typing"]');
    } finally {
      clearInterval(emit);
      await reader.cancel();
    }
    const news = '/api/chats/' + encodeURIComponent(account.id + ':c:707');
    const discussion = await request(news + '/messages/965/thread');
    expect(discussion).toMatchObject({ peerId: 'c:909', rootId: '42' });
    expect(discussion.messages.length).toBeGreaterThan(0);
    const comment = await request(news + '/messages', {
      text: 'Linked discussion',
      threadId: '965',
    });
    expect(comment).toMatchObject({ peerId: 'c:909', parent: '42' });
    const accountTools = '/api/accounts/' + account.id + '/telegram';
    const tg = (action, fields = {}) => request(accountTools, { action, ...fields });
    expect((await tg('sessions')).sessions.length).toBeGreaterThan(0);
    expect(await tg('privacy', { key: 'calls' })).toHaveProperty('rules');
    expect(await tg('profile')).toBeTruthy();
    expect(await tg('saved-tags')).toHaveProperty('tags');
    expect(await tg('saved-dialogs')).toHaveProperty('dialogs');
    expect(await tg('search-peers', { query: 'Fixture' })).toHaveProperty('peers');
    expect(await tg('themes')).toHaveProperty('themes');
    expect(
      await request(forums + '/telegram', { action: 'members', filter: 'admins' }),
    ).toHaveProperty('people');
    expect(await request(forums + '/telegram', { action: 'admin-log' })).toHaveProperty('events');
    expect(await tg('resolve-username', { username: 'fixture_helper_bot' })).toHaveProperty(
      'result',
    );
    expect(await tg('folder-links', { folderId: 2 })).toHaveProperty('links');
    expect(await request(prefix + '/telegram', { action: 'shared-media-counts' })).toHaveProperty(
      'files',
    );
    expect(
      await request(prefix + '/telegram', { action: 'shared-media', kind: 'files' }),
    ).toHaveProperty('messages');
    expect(
      await request(prefix + '/telegram', { action: 'unread-notifications', kind: 'mention' }),
    ).toHaveProperty('count');
    expect(
      await request(prefix + '/telegram', {
        action: 'reaction-people',
        messageId: 21,
        emoji: '👍',
      }),
    ).toHaveProperty('people');
    expect(
      (await fetch(origin + '/api/accounts/' + account.id + '/telegram-media/emoji%3A42')).status,
    ).toBe(200);
    const catalog = await tg('stickers', { source: 'recent' });
    expect(catalog.stickers.length).toBeGreaterThan(0);
    expect(JSON.stringify(catalog)).not.toContain('fileReference');
    const sticker = catalog.stickers[0];
    expect(
      (
        await fetch(
          origin +
            '/api/accounts/' +
            account.id +
            '/telegram-media/' +
            encodeURIComponent(sticker.id),
        )
      ).status,
    ).toBe(200);
    expect(
      (await request(prefix + '/telegram', { action: 'send-sticker', stickerId: sticker.id }))
        .message.kind,
    ).toBe('sticker');
    expect((await request(prefix + '/messages')).messages.some((m) => m.kind === 'sticker')).toBe(
      true,
    );
    expect((await tg('sticker-packs')).packs.length).toBeGreaterThan(0);
    expect((await request(forums + '/telegram', { action: 'management' })).title).toBeTruthy();
    expect(await request(forums + '/telegram', { action: 'invite-links' })).toHaveProperty('links');
    expect(await request(forums + '/telegram', { action: 'join-requests' })).toHaveProperty(
      'people',
    );
    expect(
      (
        await request(prefix + '/telegram', {
          action: 'create-poll',
          question: 'Pick one',
          answers: ['One', 'Two'],
        })
      ).message.poll.question,
    ).toBe('Pick one');
    const { messages } = await request(prefix + '/messages');
    expect(
      (await request(prefix + '/search?kind=files&count=1&fromPeerId=u%3A717')).messages.map(
        (m) => m.id,
      ),
    ).toEqual(['21']);
    expect((await request(prefix + '/search?q=Media&minDate=1700000001')).messages).toEqual([]);
    expect((await fetch(origin + prefix + '/search?q=Media&cursor=broken')).status).toBe(400);
    expect(
      (await request(prefix + '/messages/21/around?count=10')).messages.some((m) => m.id === '21'),
    ).toBe(true);
    expect(
      (await request('/api/search?accountId=' + account.id + '&q=Media')).messages.some(
        (m) => m.chatId === account.id + ':' + peer.id,
      ),
    ).toBe(true);
    const file = messages.find((m) => m.id === '21');
    const app = await request(prefix + '/bot', {
      action: 'web-app',
      messageId: '21',
      row: 0,
      column: 1,
    });
    expect(app.url).toMatch(/^http/);
    expect(
      (
        await request(prefix + '/bot', {
          action: 'web-app-invoke',
          sessionId: app.sessionId,
          method: 'echo',
          params: { ok: 1 },
        })
      ).result,
    ).toEqual({ ok: 1 });
    await request(prefix + '/bot', {
      action: 'web-app-send-data',
      sessionId: app.sessionId,
      data: 'fixture',
    });
    await request(prefix + '/bot', { action: 'web-app-close', sessionId: app.sessionId });
    const inline = file.richMessage.blocks[0].buttons[0];
    expect(inline).toMatchObject({ row: 1, column: 0, text: 'Inline' });
    await request(prefix + '/bot', {
      action: 'callback',
      messageId: 21,
      row: inline.row,
      column: inline.column,
    });
    expect(await (await fetch(origin + file.richMessage.blocks[1].attachment.url)).text()).toBe(
      'abcde',
    );
    expect(JSON.stringify(file)).not.toContain('private-key');
    expect(file.attachment).toBe(prefix + '/messages/21/attachment');
    expect(JSON.stringify(file)).not.toContain('private-secret');
    const range = await fetch(origin + file.attachment, { headers: { range: 'bytes=1-3' } });
    expect(range.status).toBe(206);
    expect(range.headers.get('content-range')).toBe('bytes 1-3/5');
    expect(await range.text()).toBe('bcd');
    expect((await fetch(origin + file.attachment, { headers: { range: 'bytes=8-' } })).status).toBe(
      416,
    );
    expect(await request(prefix + '/bot', { action: 'commands' })).toHaveProperty('commands');
    await request(prefix + '/bot', { action: 'callback', messageId: 21, row: 0, column: 0 });
    await request(prefix + '/messages/21/pin', { selected: true }, 'PUT');
    expect((await request(prefix + '/pinned')).messages.some((m) => m.id === '21')).toBe(true);
    await request(prefix + '/messages/21/star', { selected: true }, 'PUT');
    expect((await request(prefix + '/messages')).messages.find((m) => m.id === '21').starred).toBe(
      true,
    );
    await request(prefix + '/messages/21/star', { selected: false }, 'PUT');
    await request(prefix + '/unread', {});
    expect(
      (await request(prefix + '/messages/21/forward', { toChatId: account.id + ':u:101' })).peerId,
    ).toBe('u:101');
    await request(prefix + '/messages/22/poll', { action: 'vote', options: ['01'] });
    const album = new FormData();
    album.append('file', new File(['a'], 'one.txt', { type: 'text/plain' }));
    album.append('file', new File(['b'], 'two.txt', { type: 'text/plain' }));
    const caption = '🚀 User files';
    const captionMentions = [{ peerId: peer.id, offset: 3, length: 4 }];
    const captionFormat = { kind: 'mentionName', userId: peer.id, offset: 3, length: 4 };
    album.set('text', caption);
    album.set('mentions', JSON.stringify(captionMentions));
    const albumResponse = await fetch(origin + prefix + '/attachments', {
      method: 'POST',
      body: album,
    });
    const albumResult = await albumResponse.json();
    expect(albumResponse.status, JSON.stringify(albumResult)).toBe(201);
    expect(albumResult.messages).toHaveLength(2);
    expect(albumResult.messages[0]).toMatchObject({ text: caption, formats: [captionFormat] });
    expect(albumResult.messages[1].formats ?? []).toHaveLength(0);
    expect(albumResult.messages[0].groupedId).toBe(albumResult.messages[1].groupedId);
    const recordings = [
      {
        kind: 'voice',
        source: 'sine=frequency=440:duration=0.15',
        args: ['-f', 'wav'],
        type: 'audio/wav',
      },
      {
        kind: 'round-video',
        source: 'color=c=red:s=40x30:d=0.15',
        args: ['-c:v', 'libvpx', '-threads', '1', '-f', 'webm'],
        type: 'video/webm',
      },
    ];
    for (const descriptor of recordings) {
      const bytes = execFileSync('ffmpeg', [
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        descriptor.source,
        ...descriptor.args,
        'pipe:1',
      ]);
      const form = new FormData();
      form.set('file', new File([new Uint8Array(bytes)], 'recording', { type: descriptor.type }));
      form.set('mediaKind', descriptor.kind);
      const delivery = await fetch(origin + prefix + '/attachments', {
        method: 'POST',
        body: form,
      });
      const msg = await delivery.json();
      expect(delivery.status, JSON.stringify(msg)).toBe(201);
      expect(msg.kind).toBe(descriptor.kind);
    }
    const body = new FormData();
    body.set('file', new File(['fixture'], 'fixture.bin', { type: 'application/octet-stream' }));
    body.set('text', caption);
    body.set('mentions', JSON.stringify(captionMentions));
    const upload = await fetch(origin + prefix + '/attachments', { method: 'POST', body });
    const payload = await upload.json();
    expect(upload.status, JSON.stringify(payload)).toBe(201);
    expect(payload.fileName).toBe('fixture.bin');
    expect(payload).toMatchObject({ text: caption, formats: [captionFormat] });
    for (const invalid of [
      '{',
      JSON.stringify([{ peerId: peer.id, offset: 1, length: 1 }]),
      JSON.stringify([{ peerId: peer.id, offset: 100, length: 1 }]),
    ]) {
      body.set('mentions', invalid);
      const invalidUpload = await fetch(origin + prefix + '/attachments', { method: 'POST', body });
      expect(invalidUpload.status).toBe(400);
    }
    await request(folders, {
      action: 'save',
      folder: { id: 11, title: 'Test folder', included: [peer.id] },
    });
    expect(await request(folders)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 11, included: [peer.id] })]),
    );
    const mentions = [{ peerId: peer.id, offset: 0, length: 4 }];
    const sentMention = await request(prefix + '/messages', { text: 'User ping', mentions });
    const editedMention = await request(
      prefix + '/messages/' + sentMention.id,
      { text: 'User pong', mentions },
      'PATCH',
    );
    for (const item of [sentMention, editedMention]) {
      expect(item.formats).toEqual([
        { kind: 'mentionName', offset: 0, length: 4, userId: peer.id },
      ]);
      expect(JSON.stringify(item)).not.toContain('private-secret');
    }
    await request(folders, { action: 'delete', id: 11 });
    await request(forums + '/topics', { action: 'create', title: 'Release' });
    const topics = await request(forums + '/topics?q=Release');
    const topic = topics.topics.find((t) => t.title === 'Release');
    expect(topic).toBeTruthy();
    await request(forums + '/topics', {
      action: 'edit',
      topicId: topic.id,
      title: 'Release notes',
    });
    expect((await request(forums + '/topics/' + topic.id)).topic.title).toBe('Release notes');
    await request(forums + '/topics', { action: 'delete', topicId: topic.id });
    const oldDirectory = store.account(account.id).session.directoryId;
    const nextFlow = await request(auth, { phone: '+15550123456' });
    await request(auth + '/' + nextFlow.flowId, { code: '22222' });
    const again = await request(auth + '/' + nextFlow.flowId, { password: 'correct' });
    expect(again.account.id).toBe(account.id);
    expect(store.account(account.id).session.directoryId).not.toBe(oldDirectory);
    expect((await request('/api/workspace')).accounts).toHaveLength(1);
  } finally {
    srv.closeAllConnections();
    await new Promise((r) => srv.close(() => r()));
    await ws.close();
    await tg.close();
    store.close();
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  }
});

it('expires an authentication flow during an outstanding code submission and disposes its session once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-flow-'));
  const close = vi.fn(async () => {});
  const submitted = Promise.withResolvers();
  const started = Promise.withResolvers();
  const store = { accounts: () => [], saveAccount: vi.fn() };
  const manager = telegramAccounts(
    store,
    directory,
    () => {},
    async () => ({
      close,
      requestCode: async () => ({ state: 'code' }),
      submitCode: async () => {
        started.resolve();
        await submitted.promise;
        return { state: 'authorized', userId: '1' };
      },
    }),
    { flowTTL: 30 },
  );
  try {
    const { flowId } = await manager.auth(undefined, { phone: '+15550123456' });
    const result = manager.auth(flowId, { code: '1234' });
    await started.promise;
    await new Promise((r) => setTimeout(r, 60));
    submitted.resolve();
    await expect(result).rejects.toMatchObject({ status: 404 });
    await expect(manager.auth(flowId, { code: '1234' })).rejects.toMatchObject({ status: 404 });
    expect(close).toHaveBeenCalledTimes(1);
    expect(store.saveAccount).not.toHaveBeenCalled();
  } finally {
    await manager.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('accepts a rotating QR login token then persists the account only after Telegram confirms authorization', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'telegram-qr-flow-'));
  vi.stubGlobal('window', { location: new URL('http://localhost/?scenario=auth-qr-success') });
  const store = createStore(directory);
  const open = async (account) =>
    telegramProvider(
      await openTelegramAccount(
        { directory: telegramDirectory(account, directory), apiId: 1, apiHash: 'fixture' },
        () => createFixtureTelegramTransport({ chats: [], asset: () => undefined }),
      ),
      account.id,
    );
  const manager = telegramAccounts(store, directory, () => {}, open);
  try {
    const qr = await manager.auth(undefined, { method: 'qr' });
    expect(qr).toMatchObject({ state: 'qr', url: expect.stringMatching(/^tg:\/\/login\?token=/) });
    expect(store.accounts()).toHaveLength(0);
    let result = qr;
    await vi.waitFor(
      async () => {
        result = await manager.auth(qr.flowId, { qr: true });
        expect(result.state).toBe('authorized');
      },
      { timeout: 8000, interval: 100 },
    );
    expect(store.accounts()).toHaveLength(1);
  } finally {
    await manager.close();
    store.close();
    vi.unstubAllGlobals();
    await rm(directory, { recursive: true, force: true });
  }
}, 12000);
