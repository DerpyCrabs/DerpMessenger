import { SecureRandom, Digest } from 'effect/crypto';
import { Effect, Option, Stream } from 'effect';

import * as Socket from 'effect/socket/Socket';

import { createAesCtr } from '../crypto';
import { createMtprotoError } from '../errors';
import { createObfuscatedAbridgedCodec } from './abridged';
import type { PacketConnection, StreamingCipherFactory } from './types';

const DEFAULT_CLOSE_TIMEOUT_MS = 1_500;
const TERMINATE_SETTLE_TIMEOUT_MS = 250;

type TerminatableWebSocket = globalThis.WebSocket & { terminate?: () => void };

function closeGracefully(ws: TerminatableWebSocket) {
  return Effect.callback<void>((resume) => {
    if (ws.readyState === 3) {
      resume(Effect.void);
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      ws.removeEventListener('close', finish);
      resume(Effect.void);
    };
    ws.addEventListener('close', finish, { once: true });
    try {
      if (ws.readyState === 0 || ws.readyState === 1) {
        ws.close(1000);
      }
    } catch {
      // Ignore close errors on already-closing sockets.
    }
    if ((ws.readyState as number) === 3) finish();
    return Effect.sync(() => {
      ws.removeEventListener('close', finish);
    });
  });
}

function forceTerminate(ws: TerminatableWebSocket) {
  return Effect.callback<void>((resume) => {
    if (ws.readyState === 3 || typeof ws.terminate !== 'function') {
      resume(Effect.void);
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      ws.removeEventListener('close', finish);
      resume(Effect.void);
    };
    ws.addEventListener('close', finish, { once: true });
    try {
      ws.terminate();
    } catch {
      // Ignore teardown errors.
    }
    if ((ws.readyState as number) === 3) finish();
    return Effect.sync(() => {
      ws.removeEventListener('close', finish);
    });
  });
}

function closeWebSocket(ws: TerminatableWebSocket, closeTimeoutMs: number) {
  if (ws.readyState === 3) return Effect.void;
  return Effect.uninterruptible(
    Effect.gen(function* () {
      const closed = yield* closeGracefully(ws).pipe(
        Effect.as(true),
        Effect.timeoutOption(closeTimeoutMs),
      );
      if (Option.isSome(closed) || ws.readyState === 3) return;
      if (typeof ws.terminate === 'function') {
        yield* forceTerminate(ws).pipe(Effect.timeoutOption(TERMINATE_SETTLE_TIMEOUT_MS));
      }
    }),
  );
}

export function telegramWebSocketUrl(input: {
  host: string;
  port?: number;
  test?: boolean;
  premium?: boolean;
}) {
  const port = input.port ?? 443;
  const suffix = `${input.test ? '_test' : ''}${input.premium ? '_premium' : ''}`;
  return `wss://${input.host}:${port}/apiws${suffix}`;
}

export function createWebSocketPacketConnection(options: {
  url: string;
  createCipher?: StreamingCipherFactory;
  connectTimeoutMs?: number;
  closeTimeoutMs?: number;
}): PacketConnection<(SecureRandom.SecureRandom | Digest.Digest) | Socket.WebSocketConstructor> {
  const closeTimeoutMs = options.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  return {
    packets: (outgoing) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const codec = yield* createObfuscatedAbridgedCodec({
            createCipher: options.createCipher ?? createAesCtr,
          });
          const makeWs = yield* Socket.WebSocketConstructor;
          const socket = yield* Socket.fromWebSocket(
            Effect.acquireRelease(
              Effect.sync(() => makeWs(options.url, 'binary') as TerminatableWebSocket),
              (ws) => closeWebSocket(ws, closeTimeoutMs),
            ),
            {
              openTimeout: options.connectTimeoutMs ?? 10_000,
            },
          );
          return Stream.concat(
            Stream.succeed(codec.initialPacket()),
            outgoing.pipe(Stream.mapEffect((packet) => codec.encodePacket(packet))),
          ).pipe(
            Stream.pipeThroughChannelOrFail(Socket.toChannel(socket)),
            Stream.mapError((cause) =>
              createMtprotoError('transport', 'Telegram WebSocket failed.', { cause }),
            ),
            Stream.mapEffect((chunk) => codec.accept(chunk)),
            Stream.flattenIterable,
          );
        }),
      ),
  };
}
