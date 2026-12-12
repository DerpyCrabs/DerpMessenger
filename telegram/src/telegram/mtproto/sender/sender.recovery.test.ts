import { BrowserCrypto } from '@effect/platform-browser';
import { type Layer, type Scope, Effect, Queue, Stream } from 'effect';
import { TestClock } from 'effect/testing';
import * as Socket from 'effect/socket/Socket';
import { describe, expect, it, vi } from 'vitest';

import type { AuthKey } from '../auth';
import {
  bigIntToBytes,
  bytesToBigInt,
  concatBytes,
  readInt32Le,
  readUint32Le,
  writeInt32Le,
} from '../bytes';
import type { PacketConnection } from '../connection';
import { aesIgeDecrypt, aesIgeEncrypt, sha256 } from '../crypto';
import { createMtprotoError, type MtprotoError } from '../errors';
import { updateEvent } from '../events';
import { decodeTl, encodeTl, resultTypeFor, type TlTypeRef } from '../tl';
import { createMtprotoSender } from './sender';
import type { TlObject } from './types';

const key: AuthKey = {
  bytes: Uint8Array.from({ length: 256 }, (_, index) => index),
  hash: new Uint8Array(20),
  auxHash: 0n,
  id: 123n,
  calculateNewNonceHash: () => Effect.succeed(0n),
};
const now = 1_700_000_000_000;
const serverId = (index: number) => (BigInt(now / 1_000) << 32n) | (BigInt(index) * 4n + 1n);
const containerId = 0x73f1f8dc;

const material = (messageKey: Uint8Array, x: number) =>
  Effect.gen(function* () {
    const first = yield* sha256(concatBytes(messageKey, key.bytes.slice(x, x + 36)));
    const second = yield* sha256(concatBytes(key.bytes.slice(40 + x, 76 + x), messageKey));
    return {
      key: concatBytes(first.slice(0, 8), second.slice(8, 24), first.slice(24, 32)),
      iv: concatBytes(second.slice(0, 8), first.slice(8, 24), second.slice(24, 32)),
    };
  });

const incomingPacket = (
  sessionId: bigint,
  messageId: bigint,
  seq: number,
  body: Uint8Array,
  serverSalt = 5n,
) =>
  Effect.gen(function* () {
    const header = concatBytes(
      bigIntToBytes(serverSalt, 8, { littleEndian: true, signed: true }),
      bigIntToBytes(sessionId, 8, { littleEndian: true, signed: true }),
      bigIntToBytes(messageId, 8, { littleEndian: true }),
      writeInt32Le(seq),
      writeInt32Le(body.length),
      body,
    );
    const padding = 12 + ((16 - ((header.length + 12) % 16)) % 16);
    const plaintext = concatBytes(header, new Uint8Array(padding));
    const hash = yield* sha256(concatBytes(key.bytes.slice(96, 128), plaintext));
    const messageKey = hash.slice(8, 24);
    const aes = yield* material(messageKey, 8);
    return concatBytes(
      bigIntToBytes(key.id, 8, { littleEndian: true }),
      messageKey,
      aesIgeEncrypt(aes.key, aes.iv, plaintext, { padding: 'none' }),
    );
  });

interface SentWireMessage {
  messageId: bigint;
  sequenceNumber: number;
  body: TlObject;
}

function outgoingMessagesWithIds(
  body: Uint8Array,
  messageId: bigint,
  sequenceNumber: number,
): SentWireMessage[] {
  const id = readUint32Le(body);
  if (id === 0xc4f9186b) return [{ messageId, sequenceNumber, body: { _: 'help.getConfig' } }];
  if (id === 0xf3427b8c) {
    return [
      {
        messageId,
        sequenceNumber,
        body: {
          _: 'ping_delay_disconnect',
          pingId: bytesToBigInt(body.slice(4, 12), { littleEndian: true, signed: true }),
        },
      },
    ];
  }
  if (id === 0xb921bd04) {
    return [
      { messageId, sequenceNumber, body: { _: 'get_future_salts', num: readInt32Le(body, 4) } },
    ];
  }
  if (id !== containerId) return [{ messageId, sequenceNumber, body: decodeTl(body) as TlObject }];
  const messages: SentWireMessage[] = [];
  let offset = 8;
  for (let index = 0; index < readInt32Le(body, 4); index += 1) {
    const childId = bytesToBigInt(body.slice(offset, offset + 8), { littleEndian: true });
    const childSeq = readInt32Le(body, offset + 8);
    const length = readInt32Le(body, offset + 12);
    messages.push(
      ...outgoingMessagesWithIds(body.slice(offset + 16, offset + 16 + length), childId, childSeq),
    );
    offset += 16 + length;
  }
  return messages;
}

function outgoingMessages(body: Uint8Array): TlObject[] {
  return outgoingMessagesWithIds(body, 0n, 0).map(({ body: message }) => message);
}

const waitUntil = (predicate: () => boolean, label = 'predicate') =>
  Effect.promise(() => vi.waitFor(() => expect(predicate(), label).toBe(true), { interval: 1 }));

const makeServerWithClock = (getNow: () => number) =>
  Effect.gen(function* () {
    const attempts: {
      incoming: Queue.Queue<Uint8Array, MtprotoError>;
      sent: { sessionId: bigint; messages: TlObject[]; wire: SentWireMessage[] }[];
      closed: boolean;
    }[] = [];
    const connection: PacketConnection<
      | import('effect/crypto').SecureRandom.SecureRandom
      | import('effect/crypto').Digest.Digest
      | import('effect/crypto').Kdf.Kdf
    > = {
      packets: (outgoing) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const attempt: (typeof attempts)[number] = {
              incoming: yield* Queue.unbounded<Uint8Array, MtprotoError>(),
              sent: [],
              closed: false,
            };
            attempts.push(attempt);
            return Stream.merge(
              Stream.fromQueue(attempt.incoming),
              outgoing.pipe(
                Stream.mapEffect((packet) =>
                  Effect.gen(function* () {
                    const aes = yield* material(packet.slice(8, 24), 0);
                    const data = aesIgeDecrypt(aes.key, aes.iv, packet.slice(24));
                    const messageId = bytesToBigInt(data.slice(16, 24), { littleEndian: true });
                    const sequenceNumber = readInt32Le(data, 24);
                    const body = data.slice(32, 32 + readInt32Le(data, 28));
                    attempt.sent.push({
                      sessionId: bytesToBigInt(data.slice(8, 16), {
                        littleEndian: true,
                        signed: true,
                      }),
                      messages: outgoingMessages(body),
                      wire: outgoingMessagesWithIds(body, messageId, sequenceNumber),
                    });
                  }),
                ),
                Stream.drain,
              ),
            ).pipe(
              Stream.ensuring(
                Effect.sync(() => {
                  attempt.closed = true;
                }),
              ),
            );
          }),
        ),
    };
    const sender = yield* createMtprotoSender({
      dcId: 2,
      connection,
      authKey: key,
      serverSalt: 5n,
      now: getNow,
      authorize: () => Effect.fail(createMtprotoError('protocol', 'Unexpected handshake')),
      onAuthKey: () => Effect.void,
      reconnect: { retries: 1, delayMs: 10 },
      codec: {
        encode: encodeTl,
        decode: (bytes, expected) =>
          decodeTl(bytes, expected ? { expected: expected as TlTypeRef } : {}),
        resultTypeFor,
      },
    });
    const updates: unknown[] = [];
    yield* sender.events.pipe(
      Stream.runForEach((event) =>
        Effect.sync(() => {
          if (updateEvent.is(event)) updates.push(event.update);
        }),
      ),
      Effect.forkScoped({ startImmediately: true }),
    );
    yield* sender.invoke({ _: 'help.getConfig' }).pipe(Effect.forkScoped);
    yield* waitUntil(() => (attempts[0]?.sent.length ?? 0) > 0);
    return { sender, attempts, updates };
  });

const makeServer = makeServerWithClock(() => now);

const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    Layer.Success<typeof BrowserCrypto.layer> | Socket.WebSocketConstructor | Scope.Scope
  >,
) =>
  Effect.runPromise(
    Effect.scoped(effect).pipe(
      Effect.provide(BrowserCrypto.layer),
      Effect.provide(TestClock.layer()),
      Effect.provideService(Socket.WebSocketConstructor, () => {
        throw new Error('Unexpected WebSocket');
      }),
    ),
  );

describe('MTProto connection recovery', () => {
  it.each(['packet', 'container', 'whole-container'] as const)(
    'acknowledges a repeated %s without delivering updates twice',
    (repeat) =>
      run(
        Effect.gen(function* () {
          const { sender, attempts, updates } = yield* makeServer;
          const first = attempts[0]!;
          const sessionId = first.sent[0]!.sessionId;
          const body = encodeTl({ _: 'updatesTooLong' });
          const initialBody =
            repeat === 'whole-container'
              ? concatBytes(
                  writeInt32Le(containerId),
                  writeInt32Le(1),
                  bigIntToBytes(serverId(0), 8, { littleEndian: true }),
                  writeInt32Le(1),
                  writeInt32Le(body.length),
                  body,
                )
              : body;
          const packet = yield* incomingPacket(
            sessionId,
            serverId(repeat === 'whole-container' ? 1 : 0),
            repeat === 'whole-container' ? 2 : 1,
            initialBody,
          );
          const ackCount = () =>
            first.sent
              .flatMap(({ messages }) => messages)
              .filter((message) => message._ === 'msgs_ack').length;
          yield* Queue.offer(first.incoming, packet);
          yield* waitUntil(() => updates.length === 1 && ackCount() === 1);
          if (repeat !== 'container') {
            yield* Queue.offer(first.incoming, packet);
          } else {
            const container = concatBytes(
              writeInt32Le(containerId),
              writeInt32Le(2),
              bigIntToBytes(serverId(0), 8, { littleEndian: true }),
              writeInt32Le(1),
              writeInt32Le(body.length),
              body,
              bigIntToBytes(serverId(1), 8, { littleEndian: true }),
              writeInt32Le(3),
              writeInt32Le(body.length),
              body,
            );
            yield* Queue.offer(
              first.incoming,
              yield* incomingPacket(sessionId, serverId(2), 4, container),
            );
          }
          yield* waitUntil(() => ackCount() === 2);
          expect(updates.length).toBe(repeat === 'container' ? 2 : 1);
          expect(attempts.length).toBe(1);
          expect(yield* sender.connected).toBe(true);
          const ack = first.sent
            .flatMap(({ messages }) => messages)
            .filter((message) => message._ === 'msgs_ack')
            .at(-1);
          expect(ack?.msgIds).toContain(serverId(0));
        }),
      ),
  );

  it('closes a silent socket on a missed pong and reconnects promptly', () =>
    run(
      Effect.gen(function* () {
        const { sender, attempts } = yield* makeServer;
        yield* TestClock.adjust('10 seconds');
        yield* waitUntil(() =>
          attempts[0]!.sent.some(({ messages }) =>
            messages.some((message) => message._ === 'ping_delay_disconnect'),
          ),
        );
        yield* TestClock.adjust('8 seconds');
        expect(attempts[0]!.closed).toBe(true);
        expect(yield* sender.connected).toBe(false);
        yield* TestClock.adjust('10 millis');
        yield* waitUntil(() => attempts.length === 2);
        expect(yield* sender.connected).toBe(true);
      }),
    ));

  it('resets retry backoff after successful traffic across repeated disconnects', () =>
    run(
      Effect.gen(function* () {
        const { sender, attempts, updates } = yield* makeServer;
        for (let index = 0; index < 4; index += 1) {
          yield* waitUntil(() => (attempts[index]?.sent.length ?? 0) > 0);
          const attempt = attempts[index]!;
          yield* Queue.offer(
            attempt.incoming,
            yield* incomingPacket(
              attempt.sent[0]!.sessionId,
              serverId(0),
              1,
              encodeTl({ _: 'updatesTooLong' }),
            ),
          );
          yield* waitUntil(() => updates.length === index + 1);
          yield* Queue.fail(attempt.incoming, createMtprotoError('transport', 'Connection lost'));
          yield* waitUntil(() => attempt.closed);
          yield* TestClock.adjust('10 millis');
          yield* waitUntil(() => attempts.length === index + 2);
          expect(yield* sender.connected).toBe(true);
        }
        expect(attempts.length).toBe(5);
      }),
    ));

  it('bounds retries when reopened sockets never receive valid traffic', () =>
    run(
      Effect.gen(function* () {
        const { sender, attempts } = yield* makeServer;
        yield* Queue.fail(
          attempts[0]!.incoming,
          createMtprotoError('transport', 'Connection lost'),
        );
        yield* waitUntil(() => attempts[0]!.closed);
        yield* TestClock.adjust('10 millis');
        yield* waitUntil(() => (attempts[1]?.sent.length ?? 0) > 0);
        yield* Queue.fail(
          attempts[1]!.incoming,
          createMtprotoError('transport', 'Connection lost'),
        );
        yield* waitUntil(() => attempts[1]!.closed);
        yield* TestClock.adjust('1 second');
        expect(attempts.length).toBe(2);
        expect(yield* sender.connected).toBe(false);
        expect(yield* sender.invoke({ _: 'help.getConfig' }).pipe(Effect.result)).toMatchObject({
          _tag: 'Failure',
          failure: { kind: 'transport' },
        });
      }),
    ));

  it('fetches future salts after ping and survives 30-minute salt rotation without reconnecting', () =>
    run(
      Effect.gen(function* () {
        let currentNow = now;
        const { sender, attempts, updates } = yield* makeServerWithClock(() => currentNow);
        const first = attempts[0]!;
        const sessionId = first.sent[0]!.sessionId;

        yield* TestClock.adjust('10 seconds');
        const findWire = (name: string) =>
          first.sent.flatMap(({ wire }) => wire).find(({ body }) => body._ === name);
        yield* waitUntil(() => findWire('ping_delay_disconnect') !== undefined, 'ping sent');
        const pingMsg = findWire('ping_delay_disconnect')!;
        expect(pingMsg.sequenceNumber & 1).toBe(0);
        yield* Queue.offer(
          first.incoming,
          yield* incomingPacket(
            sessionId,
            serverId(0),
            0,
            encodeTl({ _: 'pong', msgId: pingMsg.messageId, pingId: pingMsg.body.pingId }),
          ),
        );

        yield* waitUntil(() => findWire('get_future_salts') !== undefined, 'get_future_salts sent');
        const saltsReq = findWire('get_future_salts')!;
        expect(saltsReq.body.num).toBe(64);
        expect(saltsReq.sequenceNumber & 1).toBe(0);
        // Service messages must not consume content-related sequence numbers.
        expect(saltsReq.sequenceNumber).toBe(pingMsg.sequenceNumber);
        const baseSec = Math.floor(now / 1_000);
        const rotatedSalt = 42n;
        yield* Queue.offer(
          first.incoming,
          yield* incomingPacket(
            sessionId,
            serverId(1),
            1,
            encodeTl({
              _: 'future_salts',
              reqMsgId: saltsReq.messageId,
              now: baseSec,
              salts: [
                { _: 'future_salt', validSince: baseSec, validUntil: baseSec + 1_800, salt: 5n },
                {
                  _: 'future_salt',
                  validSince: baseSec + 1_800,
                  validUntil: baseSec + 5_400,
                  salt: rotatedSalt,
                },
              ],
            }),
          ),
        );
        yield* waitUntil(
          () =>
            first.sent
              .flatMap(({ messages }) => messages)
              .some(
                (message) =>
                  message._ === 'msgs_ack' &&
                  Array.isArray(message.msgIds) &&
                  message.msgIds.includes(serverId(1)),
              ),
          'future_salts acked',
        );

        // Advance past the 30-minute salt boundary and send a push update using the rotated salt.
        currentNow = now + 2_000_000;
        const rotatedMsgId = (BigInt(Math.floor(currentNow / 1_000)) << 32n) | 1n;
        yield* Queue.offer(
          first.incoming,
          yield* incomingPacket(
            sessionId,
            rotatedMsgId,
            3,
            encodeTl({ _: 'updatesTooLong' }),
            rotatedSalt,
          ),
        );
        yield* waitUntil(() => updates.length === 1, 'rotated update delivered');
        expect(attempts.length).toBe(1);
        expect(first.closed).toBe(false);
        expect(yield* sender.connected).toBe(true);
      }),
    ));

  it('closes the active connection before sender.close returns', () =>
    run(
      Effect.gen(function* () {
        const { sender, attempts } = yield* makeServer;
        expect(attempts[0]!.closed).toBe(false);
        yield* sender.close!;
        expect(attempts[0]!.closed).toBe(true);
        expect(yield* sender.connected).toBe(false);
      }),
    ));
});
