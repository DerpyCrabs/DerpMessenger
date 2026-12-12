import { createWebTelegramTransport } from '../transports/webTelegramTransport';
import { BrowserCrypto, BrowserSocket } from '@effect/platform-browser';
import { Effect, Stream } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import * as senderModule from './sender';
import { createMtprotoError } from './errors';
import { createMtprotoClient } from './client';

const providePlatform = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provide(BrowserCrypto.layer),
    Effect.provide(BrowserSocket.layerWebSocketConstructor),
  );

describe('MTProto client construction', () => {
  it('follows a Telegram DC redirect during connection initialization', async () => {
    const dcs: number[] = [];
    const create = vi.spyOn(senderModule, 'createMtprotoSender').mockImplementation(({ dcId }) => {
      dcs.push(dcId);
      return Effect.succeed({
        dcId,
        connected: Effect.succeed(true),
        events: Stream.empty,
        close: Effect.void,
        invoke: <Result>() =>
          dcId === 2
            ? Effect.fail(
                createMtprotoError('rpc', 'NETWORK_MIGRATE_4 (invokeWithLayer)', {
                  code: 303,
                  details: { errorMessage: 'NETWORK_MIGRATE_4' },
                }),
              )
            : Effect.succeed({} as Result),
      });
    });
    const save = vi.fn(() => Effect.void);
    try {
      await Effect.runPromise(
        Effect.scoped(
          providePlatform(
            Effect.gen(function* () {
              const client = yield* createMtprotoClient({
                apiId: 1,
                apiHash: 'hash',
                session: { load: Effect.succeed(undefined), save, clear: Effect.void },
              });
              yield* client.connect;
              yield* client.connect;
            }),
          ),
        ),
      );
      expect(dcs).toEqual([2, 4]);
      expect(save).toHaveBeenCalledWith(expect.objectContaining({ mainDcId: 4 }));
    } finally {
      create.mockRestore();
    }
  });

  it('replaces a duplicated DC key on invokeWithLayer and reaches the sign-in check', async () => {
    const hasKey: boolean[] = [];
    const create = vi
      .spyOn(senderModule, 'createMtprotoSender')
      .mockImplementation(({ dcId, authKey }) => {
        hasKey.push(!!authKey);
        return Effect.succeed({
          dcId,
          connected: Effect.succeed(true),
          events: Stream.empty,
          close: Effect.void,
          invoke: <Result>(request: senderModule.TlObject) => {
            if (authKey)
              return Effect.fail(
                createMtprotoError('rpc', 'AUTH_KEY_DUPLICATED (invokeWithLayer)', {
                  code: 406,
                  details: { errorMessage: 'AUTH_KEY_DUPLICATED', request: 'invokeWithLayer' },
                }),
              );
            if (request._ === 'updates.getState')
              return Effect.fail(
                createMtprotoError('rpc', 'AUTH_KEY_UNREGISTERED', {
                  code: 401,
                  details: { errorMessage: 'AUTH_KEY_UNREGISTERED' },
                }),
              );
            return Effect.succeed({} as Result);
          },
        });
      });
    const otherKey = 'ac'.repeat(256);
    const save = vi.fn(() => Effect.void);
    try {
      await Effect.runPromise(
        Effect.scoped(
          providePlatform(
            Effect.gen(function* () {
              const transport = yield* createWebTelegramTransport({
                loadTransportSession: Effect.succeed({
                  mainDcId: 2,
                  keys: { 2: 'ab'.repeat(256), 4: otherKey },
                }),
                saveTransportSession: save,
              });
              yield* transport.connect({ apiId: 1, apiHash: 'hash' });
              expect(yield* transport.isAuthorized()).toBe(false);
            }),
          ),
        ),
      );
      expect(hasKey).toEqual([true, false]);
      expect(save).toHaveBeenCalledWith({ mainDcId: 2, keys: { 4: otherKey } });
    } finally {
      create.mockRestore();
    }
  });

  it('loads and normalizes its session inside the scoped module', () =>
    Effect.runPromise(
      Effect.scoped(
        providePlatform(
          Effect.gen(function* () {
            const load = vi.fn(() =>
              Effect.succeed({ mainDcId: 2, keys: { 2: 'ab'.repeat(256).toUpperCase() } }),
            );
            const client = yield* createMtprotoClient({
              apiId: 1,
              apiHash: 'hash',
              session: { load: load(), save: () => Effect.void, clear: Effect.void },
            });
            expect(client.apiId).toBe(1);
            expect(client.apiHash).toBe('hash');
            expect(load).toHaveBeenCalledOnce();
            expect(Object.keys(client)).toEqual(
              expect.arrayContaining(['connect', 'invoke', 'events']),
            );
          }),
        ),
      ),
    ));

  it('reports invalid durable session data as MtprotoError', () =>
    Effect.runPromise(
      Effect.scoped(
        providePlatform(
          Effect.gen(function* () {
            const result = yield* createMtprotoClient({
              apiId: 1,
              apiHash: 'hash',
              session: {
                load: Effect.succeed({ mainDcId: 0, keys: {} }),
                save: () => Effect.void,
                clear: Effect.void,
              },
            }).pipe(Effect.result);
            expect(result).toMatchObject({
              _tag: 'Failure',
              failure: { _tag: 'MtprotoError', kind: 'session' },
            });
          }),
        ),
      ),
    ));

  it('clears authorization keys when switching between production and test networks', () =>
    Effect.runPromise(
      Effect.scoped(
        providePlatform(
          Effect.gen(function* () {
            const saved: unknown[] = [];
            yield* createMtprotoClient({
              apiId: 1,
              apiHash: 'hash',
              isTestServer: true,
              session: {
                load: Effect.succeed({ mainDcId: 2, keys: { 2: 'ab'.repeat(256) } }),
                save: (value) =>
                  Effect.sync(() => {
                    saved.push(value);
                  }),
                clear: Effect.void,
              },
            });
            expect(saved).toEqual([{ mainDcId: 2, keys: {}, isTest: true }]);
          }),
        ),
      ),
    ));

  it('reuses the main API sender for main-DC file downloads instead of opening a duplicate media socket', async () => {
    const opened: Array<{ purpose: string | undefined; dcId: number }> = [];
    const create = vi
      .spyOn(senderModule, 'createMtprotoSender')
      .mockImplementation(({ dcId, purpose }) => {
        opened.push({ purpose, dcId });
        return Effect.succeed({
          dcId,
          connected: Effect.succeed(true),
          events: Stream.empty,
          close: Effect.void,
          invoke: <Result>(request: senderModule.TlObject) => {
            if (request._ === 'upload.getFile') {
              return Effect.succeed({
                _: 'upload.file',
                type: { _: 'storage.filePartial' },
                mtime: 0,
                bytes: new Uint8Array([1, 2, 3]),
              } as Result);
            }
            if (request._ === 'auth.exportAuthorization') {
              return Effect.succeed({
                _: 'auth.exportedAuthorization',
                id: 1n,
                bytes: new Uint8Array([9]),
              } as Result);
            }
            return Effect.succeed({} as Result);
          },
        });
      });
    try {
      await Effect.runPromise(
        Effect.scoped(
          providePlatform(
            Effect.gen(function* () {
              const client = yield* createMtprotoClient({
                apiId: 1,
                apiHash: 'hash',
                session: {
                  load: Effect.succeed({ mainDcId: 2, keys: { 2: 'ab'.repeat(256) } }),
                  save: () => Effect.void,
                  clear: Effect.void,
                },
              });
              yield* client.connect;
              const mainBytes = yield* client.downloadFile(
                { _: 'inputDocumentFileLocation' },
                { dcId: 2, fileSize: 3 },
              );
              expect(mainBytes).toEqual(new Uint8Array([1, 2, 3]));
              const remoteBytes = yield* client.downloadFile(
                { _: 'inputDocumentFileLocation' },
                { dcId: 4, fileSize: 3 },
              );
              expect(remoteBytes).toEqual(new Uint8Array([1, 2, 3]));
            }),
          ),
        ),
      );
      expect(opened).toEqual([
        { purpose: 'api', dcId: 2 },
        { purpose: 'media', dcId: 4 },
      ]);
    } finally {
      create.mockRestore();
    }
  });

  it('closes sender scopes on transport disconnect and releases api borrow after media exportAuthorization', async () => {
    const released: Array<string> = [];
    const create = vi
      .spyOn(senderModule, 'createMtprotoSender')
      .mockImplementation(({ dcId, purpose }) =>
        Effect.acquireRelease(
          Effect.succeed({
            dcId,
            connected: Effect.succeed(true),
            events: Stream.empty,
            close: Effect.void,
            invoke: <Result>(request: senderModule.TlObject) => {
              if (request._ === 'auth.exportAuthorization') {
                return Effect.succeed({
                  _: 'auth.exportedAuthorization',
                  id: 1n,
                  bytes: new Uint8Array([9]),
                } as Result);
              }
              return Effect.succeed({} as Result);
            },
          }),
          () =>
            Effect.sync(() => {
              released.push(`${purpose}:${dcId}`);
            }),
        ),
      );
    try {
      await Effect.runPromise(
        Effect.scoped(
          providePlatform(
            Effect.gen(function* () {
              const transport = yield* createWebTelegramTransport({
                loadTransportSession: Effect.succeed({
                  mainDcId: 2,
                  keys: { 2: 'ab'.repeat(256), 4: 'cd'.repeat(256) },
                }),
                saveTransportSession: () => Effect.void,
              });
              yield* transport.connect({ apiId: 1, apiHash: 'hash' });
              expect(released).toEqual([]);
              // Disconnecting transport MUST close the inner client & sender scopes immediately,
              // BEFORE the outer transport scope closes.
              yield* transport.disconnect();
              expect(released).toEqual(['api:2']);
            }),
          ),
        ),
      );
    } finally {
      create.mockRestore();
    }
  });

  it('serializes concurrent AUTH_KEY_DUPLICATED replacements so old api sender closes before new one opens', async () => {
    const timeline: string[] = [];
    let nextId = 0;
    let activeApiSenders = 0;
    let maxConcurrentApiSenders = 0;
    const create = vi.spyOn(senderModule, 'createMtprotoSender').mockImplementation(({ dcId }) => {
      const id = ++nextId;
      activeApiSenders += 1;
      maxConcurrentApiSenders = Math.max(maxConcurrentApiSenders, activeApiSenders);
      timeline.push(`open:${id}`);
      let closed = false;
      const close = Effect.gen(function* () {
        if (closed) return;
        closed = true;
        yield* Effect.sleep('15 millis');
        activeApiSenders -= 1;
        timeline.push(`close:${id}`);
      });
      return Effect.succeed({
        dcId,
        connected: Effect.succeed(true),
        events: Stream.empty,
        close,
        invoke: <Result>(request: senderModule.TlObject) => {
          if (request._ === 'invokeWithLayer') return Effect.succeed({} as Result);
          if (id === 1) {
            return Effect.sleep('5 millis').pipe(
              Effect.andThen(
                Effect.fail(
                  createMtprotoError('rpc', 'AUTH_KEY_DUPLICATED (help.getConfig)', {
                    code: 406,
                    details: { errorMessage: 'AUTH_KEY_DUPLICATED' },
                  }),
                ),
              ),
            );
          }
          return Effect.succeed({ ok: id } as Result);
        },
      });
    });
    try {
      const results = await Effect.runPromise(
        Effect.scoped(
          providePlatform(
            Effect.gen(function* () {
              const client = yield* createMtprotoClient({
                apiId: 1,
                apiHash: 'hash',
                session: {
                  load: Effect.succeed({ mainDcId: 2, keys: { 2: 'ab'.repeat(256) } }),
                  save: () => Effect.void,
                  clear: Effect.void,
                },
              });
              yield* client.connect;
              return yield* Effect.all(
                [
                  client.invoke({ _: 'help.getConfig' } as never),
                  client.invoke({ _: 'help.getConfig' } as never),
                ],
                { concurrency: 'unbounded' },
              );
            }),
          ),
        ),
      );
      expect(results).toEqual([{ ok: 2 }, { ok: 2 }]);
      expect(maxConcurrentApiSenders).toBe(1);
      // Sender 1 MUST finish closing before sender 2 opens, and fiber 2 must NOT replace sender 2.
      expect(timeline.slice(0, 3)).toEqual(['open:1', 'close:1', 'open:2']);
      expect(nextId).toBe(2);
    } finally {
      create.mockRestore();
    }
  });

  it('does not invalidate the main API sender when a main-DC file download retries after transport failure', async () => {
    const opened: Array<{ purpose: string | undefined; dcId: number }> = [];
    let closedMain = 0;
    let fileAttempts = 0;
    const create = vi
      .spyOn(senderModule, 'createMtprotoSender')
      .mockImplementation(({ dcId, purpose }) => {
        opened.push({ purpose, dcId });
        return Effect.succeed({
          dcId,
          connected: Effect.succeed(true),
          events: Stream.empty,
          close: Effect.sync(() => {
            if (purpose === 'api' && dcId === 2) closedMain += 1;
          }),
          invoke: <Result>(request: senderModule.TlObject) => {
            if (request._ === 'upload.getFile') {
              fileAttempts += 1;
              if (fileAttempts === 1) {
                return Effect.fail(createMtprotoError('transport', 'Telegram request timed out.'));
              }
              return Effect.succeed({
                _: 'upload.file',
                type: { _: 'storage.filePartial' },
                mtime: 0,
                bytes: new Uint8Array([7, 8, 9]),
              } as Result);
            }
            return Effect.succeed({} as Result);
          },
        });
      });
    try {
      await Effect.runPromise(
        Effect.scoped(
          providePlatform(
            Effect.gen(function* () {
              const client = yield* createMtprotoClient({
                apiId: 1,
                apiHash: 'hash',
                session: {
                  load: Effect.succeed({ mainDcId: 2, keys: { 2: 'ab'.repeat(256) } }),
                  save: () => Effect.void,
                  clear: Effect.void,
                },
              });
              yield* client.connect;
              const bytes = yield* client.downloadFile(
                { _: 'inputDocumentFileLocation' },
                { dcId: 2, fileSize: 3 },
              );
              expect(bytes).toEqual(new Uint8Array([7, 8, 9]));
              expect(closedMain).toBe(0);
              expect(opened).toEqual([{ purpose: 'api', dcId: 2 }]);
            }),
          ),
        ),
      );
    } finally {
      create.mockRestore();
    }
  });
});
