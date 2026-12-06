import { BrowserCrypto } from '@effect/platform-browser';
import { Effect, Exit, Fiber, Scope, Stream } from 'effect';
import * as Socket from 'effect/socket/Socket';
import { describe, expect, it, vi } from 'vitest';

import { createWebSocketPacketConnection, telegramWebSocketUrl } from './webSocket';

class FakeWebSocket extends EventTarget {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readonly CONNECTING = 0;
  readonly OPEN = 1;
  readonly CLOSING = 2;
  readonly CLOSED = 3;

  readyState = FakeWebSocket.CONNECTING;
  binaryType = 'arraybuffer';
  closeCalls = 0;
  terminateCalls = 0;
  private readonly stallOnClose: boolean;

  constructor(stallOnClose: boolean) {
    super();
    this.stallOnClose = stallOnClose;
    queueMicrotask(() => {
      if (this.readyState === FakeWebSocket.CONNECTING) {
        this.readyState = FakeWebSocket.OPEN;
        this.dispatchEvent(new Event('open'));
      }
    });
  }

  send(_data: unknown) {}

  close() {
    this.closeCalls += 1;
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSING;
    if (!this.stallOnClose) {
      setTimeout(() => {
        if (this.readyState !== FakeWebSocket.CLOSED) {
          this.readyState = FakeWebSocket.CLOSED;
          this.dispatchEvent(new Event('close'));
        }
      }, 15);
    }
  }

  terminate() {
    this.terminateCalls += 1;
    if (this.readyState !== FakeWebSocket.CLOSED) {
      this.readyState = FakeWebSocket.CLOSED;
      this.dispatchEvent(new Event('close'));
    }
  }
}

describe('Telegram WebSocket packet connection', () => {
  it('uses the expected browser endpoint suffixes', () => {
    expect(telegramWebSocketUrl({ host: 'zws2.web.telegram.org' })).toBe(
      'wss://zws2.web.telegram.org:443/apiws',
    );
    expect(
      telegramWebSocketUrl({ host: 'example.test', port: 8443, test: true, premium: true }),
    ).toBe('wss://example.test:8443/apiws_test_premium');
  });

  it('exposes one scoped packet stream instead of imperative socket lifecycle methods', () => {
    const connection = createWebSocketPacketConnection({ url: 'wss://example.test/apiws' });
    expect(Object.keys(connection)).toEqual(['packets']);
    expect(typeof connection.packets).toBe('function');
  });

  it('awaits graceful WebSocket close before releasing the connection scope', async () => {
    let created: FakeWebSocket | undefined;
    const connection = createWebSocketPacketConnection({
      url: 'wss://example.test/apiws',
      closeTimeoutMs: 200,
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const fiber = yield* connection
          .packets(Stream.never)
          .pipe(Stream.runDrain, Effect.forkIn(scope));
        yield* Effect.promise(() =>
          vi.waitFor(() => expect(created?.readyState).toBe(FakeWebSocket.OPEN)),
        );
        yield* Scope.close(scope, Exit.void);
        expect(created?.closeCalls).toBeGreaterThanOrEqual(1);
        expect(created?.terminateCalls).toBe(0);
        expect(created?.readyState).toBe(FakeWebSocket.CLOSED);
        yield* Fiber.await(fiber);
      }).pipe(
        Effect.provide(BrowserCrypto.layer),
        Effect.provideService(Socket.WebSocketConstructor, () => {
          created = new FakeWebSocket(false);
          return created as unknown as globalThis.WebSocket;
        }),
      ),
    );
  });

  it('force-terminates a WebSocket that stalls in CLOSING so reconnect never overlaps', async () => {
    let created: FakeWebSocket | undefined;
    const connection = createWebSocketPacketConnection({
      url: 'wss://example.test/apiws',
      closeTimeoutMs: 30,
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const scope = yield* Scope.make();
        const fiber = yield* connection
          .packets(Stream.never)
          .pipe(Stream.runDrain, Effect.forkIn(scope));
        yield* Effect.promise(() =>
          vi.waitFor(() => expect(created?.readyState).toBe(FakeWebSocket.OPEN)),
        );
        yield* Scope.close(scope, Exit.void);
        expect(created?.closeCalls).toBeGreaterThanOrEqual(1);
        expect(created?.terminateCalls).toBe(1);
        expect(created?.readyState).toBe(FakeWebSocket.CLOSED);
        yield* Fiber.await(fiber);
      }).pipe(
        Effect.provide(BrowserCrypto.layer),
        Effect.provideService(Socket.WebSocketConstructor, () => {
          created = new FakeWebSocket(true);
          return created as unknown as globalThis.WebSocket;
        }),
      ),
    );
  });
});
