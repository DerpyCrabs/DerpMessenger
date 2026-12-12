import {
  commands,
  respond,
  title as studioName,
  botUsername,
} from '../../demos/derpdesign/telegram/studio-bot';
import { chats as galleryChats } from '../../demos/derpdesign/telegram/gallery-data';
import { basename } from 'node:path';
import { readFile, readdir } from 'node:fs/promises';
import { Effect } from 'effect';
import { createFixtureTelegramTransport } from '../src/telegram/transports/fixtureTransport';
import type { TransportSessionStorage } from '../src/telegram/persistence/store';
import { openTelegramAccount } from './runtime';
export function openFixture(directory: string, origin = 'http://localhost') {
  const location = new URL(origin);
  location.searchParams.set(
    'scenario',
    process.env.DERP_TEST_QR === '1' ? 'auth-qr-success' : 'auth+forums',
  );
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location } });
  const factory = Effect.fn(function* (store: TransportSessionStorage) {
    if (yield* store.loadTransportSession) location.search = '?scenario=forums';
    yield* store.saveTransportSession({ fixture: true });
    const bot = { id: 'u:606', kind: 'user' as const, accessHash: '6' };
    const stickerAsset = async (second: boolean) =>
      new Blob(
        [
          new Uint8Array(
            await readFile(
              new URL(
                second
                  ? '../../demos/derpdesign/public/stickers/diamond.webp'
                  : '../../demos/derpdesign/public/stickers/star.webp',
                import.meta.url,
              ),
            ),
          ),
        ],
        { type: 'image/webp' },
      );
    const mediaDirectory = new URL('../server/fixture-media/', import.meta.url);
    const designAssets = new Set(yield* Effect.promise(() => readdir(mediaDirectory)));
    const transport: import('../src/telegram/types').TelegramTransport =
      yield* createFixtureTelegramTransport({
        chats: [
          ...(process.env.DERP_DESIGN_DEMO
            ? galleryChats
            : galleryChats.filter((chat) => chat.peer.id === 'g:812')),
          {
            peer: bot,
            title: process.env.DERP_DESIGN_DEMO ? studioName : 'Fixture Helper Bot',
            color: '#668899',
            history: [
              {
                id: 1,
                peerId: bot.id,
                senderId: bot.id,
                senderName: process.env.DERP_DESIGN_DEMO ? studioName : 'Fixture Helper Bot',
                date: 1700000000,
                text: 'Choose an action',
                unreadMention: true,
                outgoing: false,
                botKeyboard: {
                  kind: 'inline',
                  rows: [[{ kind: 'callback', text: 'Status', data: [1], bot }]],
                },
              },
              {
                id: 2,
                peerId: bot.id,
                senderId: bot.id,
                senderName: process.env.DERP_DESIGN_DEMO ? studioName : 'Fixture Helper Bot',
                date: 1700000001,
                text: '',
                outgoing: false,
                widget: {
                  width: 320,
                  height: 160,
                  isCopy: false,
                  canQuery: true,
                  backgroundQuery: false,
                  html: '<html><body><div id="value">Count: 0</div><button id="add">Add</button><button id="query">Ask bot</button><div id="answer"></div><div id="state"></div><script>TelegramWidget.onEvent("publicDataChanged",()=>{document.getElementById("state").textContent=TelegramWidget.publicData});let n=0;document.getElementById("add").addEventListener("click",()=>{document.getElementById("value").textContent="Count: "+(++n)});document.getElementById("query").addEventListener("click",()=>{TelegramWidget.request("ping").then(r=>{document.getElementById("answer").textContent=r.result})});</script></body></html>',
                },
              },
              {
                id: 3,
                peerId: bot.id,
                senderId: bot.id,
                senderName: process.env.DERP_DESIGN_DEMO ? studioName : 'Fixture Helper Bot',
                date: 1700000002,
                text: 'Open an application',
                unreadReaction: true,
                outgoing: false,
                botKeyboard: {
                  kind: 'inline',
                  rows: [
                    [
                      {
                        kind: 'simple-web-app',
                        text: 'Open Mini App',
                        url: new URL('/test-mini-app.html', origin).href,
                        bot,
                      },
                    ],
                  ],
                },
              },
            ],
          },
          {
            peer: { kind: 'group', id: 'g:408', accessHash: '1' },
            title: 'Media notes',
            color: '#466348',
            history: [
              ...(['voice', 'round-video'] as const).map((kind, index) => ({
                id: 4 + index,
                peerId: 'g:408',
                senderId: bot.id,
                senderName: 'Fixture Author',
                date: 1700000003 + index,
                text: '',
                outgoing: false,
                mediaUnread: true,
                media: {
                  kind,
                  name: kind === 'voice' ? 'voice.wav' : 'round.mp4',
                  mimeType: kind === 'voice' ? 'audio/wav' : 'video/mp4',
                  duration: 12,
                  ...(kind === 'voice'
                    ? { waveform: [3, 9, 4, 12, 30, 22, 8, 16, 19, 6] }
                    : { width: 128, height: 128 }),
                },
              })),
              {
                id: 6,
                peerId: 'g:408',
                senderId: bot.id,
                senderName: 'Fixture Author',
                date: 1700000005,
                text: 'Fixture clip',
                outgoing: false,
                linkPreview: {
                  url: 'https://example.org/clip',
                  title: 'Fixture film',
                  siteName: 'Fixture studio',
                  description: 'A short clip.',
                  hasPhoto: true,
                  type: 'video',
                  media: {
                    kind: 'video',
                    name: 'clip.mp4',
                    mimeType: 'video/mp4',
                    width: 320,
                    height: 90,
                  },
                },
              },
            ],
          },
        ],
        afterSend(message) {
          if (!process.env.DERP_DESIGN_DEMO) return;
          if (message.peerId === bot.id) respond(message, origin);
          if (message.peerId === 'g:813')
            window.__televechaFixture?.receiveMessage({
              peerId: message.peerId,
              senderId: 'u:101',
              senderName: 'Alice',
              text: 'Tracking acquired.',
              outgoing: false,
              date: Math.floor(Date.now() / 1000),
            });
        },
        asset: (media, options) => {
          if (
            media.kind === 'sticker' &&
            media.mimeType === 'image/webp' &&
            !designAssets.has(media.name)
          )
            return stickerAsset(media.name.includes('sticker-2'));
          if (basename(media.name) !== media.name || !designAssets.has(media.name))
            return undefined;
          const poster = options?.preview && media.mimeType.startsWith('video/');
          const name = poster ? media.name.replace(/\.webm$/, '-poster.jpg') : media.name;
          return readFile(new URL(encodeURIComponent(name), mediaDirectory)).then((bytes) => {
            const file = new Blob([new Uint8Array(bytes)], {
              type: poster ? 'image/jpeg' : media.mimeType,
            });
            return options?.range
              ? file.slice(options.range.start, options.range.end + 1, file.type)
              : file;
          });
        },
      });
    return {
      ...transport,
      getBotCommands: (target: import('../src/telegram/types').TelegramPeer) =>
        process.env.DERP_DESIGN_DEMO && target.id === bot.id
          ? Effect.succeed(
              Object.entries(commands).map(([command, description]) => ({
                command,
                description,
                botId: bot.id,
                botName: studioName,
                botUsername,
              })),
            )
          : transport.getBotCommands!(target),
      requestWebApp: (request: import('../src/telegram/types').TelegramWebAppRequest) =>
        transport.requestWebApp!(request).pipe(
          Effect.map((response) => ({
            ...response,
            url: new URL('/test-mini-app.html', origin).href,
          })),
        ),

      downloadSticker: (sticker: import('../src/telegram/types').TelegramSticker) =>
        sticker.mimeType === 'image/webp'
          ? Effect.promise(() => stickerAsset(sticker.id === 'sticker-2'))
          : transport.downloadSticker(sticker),
      getDialogs: (limit: number): ReturnType<typeof transport.getDialogs> =>
        transport
          .getDialogs(limit)
          .pipe(
            Effect.map((page) => ({
              ...page,
              dialogs: [
                ...page.dialogs.map((d) => (d.peer.id === bot.id ? { ...d, bot: true } : d)),
                ...(process.env.DERP_TEST_LARGE_INBOX === '1' && page.dialogs[0]
                  ? Array.from({ length: 1997 }, (_, index) => ({
                      ...page.dialogs[0]!,
                      peer: {
                        id: 'u:' + String(100000 + index),
                        kind: 'user' as const,
                        accessHash: '1',
                      },
                      title: 'Virtual chat ' + (index + 1),
                      bot: false,
                      forum: false,
                      archived: false,
                      unreadCount: 0,
                    }))
                  : []),
              ],
            })),
          ),
    };
  });
  return openTelegramAccount({ directory, apiId: 1, apiHash: 'fixture' }, factory);
}
