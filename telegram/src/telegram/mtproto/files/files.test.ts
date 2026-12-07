import { Deferred, Effect, Fiber } from 'effect';
import { describe, expect, it, vi } from 'vitest';

import { downloadFile } from './download';
import { downloadMedia } from './media';
import type { FileRpc } from './types';
import { uploadFile } from './upload';
import { createMtprotoError } from '../errors';
import type { TlObject } from '../sender';

const rpcDouble = (
  invoke: (
    dcId: number,
    request: TlObject,
  ) => Effect.Effect<unknown, ReturnType<typeof createMtprotoError>>,
): FileRpc => ({
  currentDcId: Effect.succeed(2),
  randomBytes: (length) => Effect.succeed(new Uint8Array(length).fill(7)),
  invokeOnDc: ((dcId: number, request: TlObject) => invoke(dcId, request)) as FileRpc['invokeOnDc'],
  recoverDc: () => Effect.void,
});

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runPromise(effect);

describe('Telegram file transfers', () => {
  it('reconstructs stripped photo thumbnails without an RPC', () =>
    run(
      Effect.gen(function* () {
        const invoke = vi.fn(() => Effect.succeed({ _: 'upload.file', bytes: new Uint8Array() }));
        const result = yield* downloadMedia(
          rpcDouble(invoke),
          {
            _: 'photo',
            id: 1n,
            accessHash: 2n,
            fileReference: new Uint8Array(),
            dcId: 2,
            sizes: [
              { _: 'photoStrippedSize', type: 'i', bytes: new Uint8Array([1, 6, 8, 0xaa, 0xbb]) },
            ],
          },
          { sizeType: 'i' },
        );
        expect(invoke).not.toHaveBeenCalled();
        expect(result?.slice(0, 2)).toEqual(new Uint8Array([0xff, 0xd8]));
        expect(result?.slice(-2)).toEqual(new Uint8Array([0xff, 0xd9]));
      }),
    ));

  it('retries the same PNG part on a fresh media connection after transport failure', () =>
    run(
      Effect.gen(function* () {
        const requests: TlObject[] = [];
        const recoverDc = vi.fn(() => Effect.void);
        const rpc = rpcDouble((_dcId, request) =>
          Effect.suspend(() => {
            requests.push(request);
            return requests.length === 1
              ? Effect.fail(createMtprotoError('transport', 'Telegram ping timed out.'))
              : Effect.succeed(true);
          }),
        );
        const file = new Blob([new Uint8Array(55_702)], { type: 'image/png' });
        const result = yield* uploadFile({ ...rpc, recoverDc }, { file });
        expect(recoverDc).toHaveBeenCalledWith(2);
        expect(requests).toHaveLength(2);
        expect(requests[1]).toBe(requests[0]);
        expect(result).toMatchObject({ parts: 1 });
      }),
    ));

  it('uploads file parts concurrently and reports progress as Effects', () =>
    run(
      Effect.gen(function* () {
        const requests: TlObject[] = [];
        const progress: number[] = [];
        const rpc = rpcDouble((_dcId, request) =>
          Effect.sync(() => {
            requests.push(request);
            return true;
          }),
        );
        const file = new Blob([new Uint8Array(300 * 1_024)]) as Blob & { name: string };
        file.name = 'sample.bin';
        const uploaded = yield* uploadFile(rpc, {
          file,
          workers: 3,
          onProgress: (value) =>
            Effect.sync(() => {
              progress.push(value);
            }),
        });
        expect(uploaded).toMatchObject({ _: 'inputFile', name: 'sample.bin', parts: 3 });
        expect(
          requests
            .map((request) => request.filePart)
            .sort((left, right) => Number(left) - Number(right)),
        ).toEqual([0, 1, 2]);
        expect(progress[0]).toBe(0);
        expect(progress.at(-1)).toBe(1);
      }),
    ));

  it('requests aligned parts and trims the known final range', () =>
    run(
      Effect.gen(function* () {
        const requests: TlObject[] = [];
        const rpc = rpcDouble((_dcId, request) =>
          Effect.sync(() => {
            requests.push(request);
            return { _: 'upload.file', bytes: new Uint8Array(128 * 1_024).fill(9) };
          }),
        );
        const result = yield* downloadFile(
          rpc,
          { _: 'inputDocumentFileLocation' },
          { dcId: 4, fileSize: 70 * 1_024 },
        );
        expect(result).toHaveLength(70 * 1_024);
        expect(result[0]).toBe(9);
        expect(requests).toEqual([
          {
            _: 'upload.getFile',
            location: { _: 'inputDocumentFileLocation' },
            offset: 0n,
            limit: 128 * 1_024,
          },
        ]);
      }),
    ));

  it('aligns unaligned range requests down to valid MTProto boundaries and slices exact bytes', () =>
    run(
      Effect.gen(function* () {
        const requests: Array<{ offset: bigint; limit: number }> = [];
        const fileLength = 300 * 1_024;
        const backing = new Uint8Array(fileLength);
        for (let i = 0; i < fileLength; i++) backing[i] = i % 251;
        const rpc = rpcDouble((_dcId, request) =>
          Effect.sync(() => {
            const offset = Number(request.offset);
            const limit = Number(request.limit);
            requests.push({ offset: request.offset as bigint, limit });
            return { _: 'upload.file', bytes: backing.subarray(offset, offset + limit) };
          }),
        );
        const start = 133_514; // unaligned!
        const end = 299_999;   // spans across 128 KiB / 256 KiB boundaries
        const result = yield* downloadFile(
          rpc,
          { _: 'inputDocumentFileLocation' },
          { dcId: 2, fileSize: fileLength, start, end, workers: 4 },
        );
        expect(result).toEqual(backing.subarray(start, end + 1));
        for (const req of requests) {
          expect(Number(req.offset) % req.limit).toBe(0);
          expect((1_048_576 % req.limit)).toBe(0);
        }
      }),
    ));

  it('interrupts in-flight transfers through the Effect scope', () =>
    run(
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        let interrupted = false;
        const rpc = rpcDouble(() =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.sync(() => {
                interrupted = true;
              }),
            ),
          ),
        );
        const downloading = yield* downloadFile(
          rpc,
          { _: 'inputDocumentFileLocation' },
          { dcId: 2, fileSize: 4_096 },
        ).pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(downloading);
        expect(interrupted).toBe(true);
      }),
    ));

  it('does not pick document videoThumbs for still-image preview sizeTypes', () =>
    run(
      Effect.gen(function* () {
        const requests: TlObject[] = [];
        const rpc = rpcDouble((_dcId, request) =>
          Effect.sync(() => {
            requests.push(request);
            return { _: 'upload.file', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) };
          }),
        );
        const videoOnlyThumbsDoc = {
          _: 'document',
          id: 10n,
          accessHash: 20n,
          fileReference: new Uint8Array(),
          dcId: 2,
          mimeType: 'video/mp4',
          size: 50_000n,
          thumbs: [],
          videoThumbs: [{ _: 'videoSize', type: 'v', w: 320, h: 320, size: 4 }],
        };
        expect(yield* downloadMedia(rpc, videoOnlyThumbsDoc, { sizeType: 'y' })).toBeUndefined();
        expect(requests).toHaveLength(0);

        const docWithBoth = {
          ...videoOnlyThumbsDoc,
          thumbs: [{ _: 'photoSize', type: 'm', w: 320, h: 180, size: 4 }],
        };
        const stillThumb = yield* downloadMedia(rpc, docWithBoth, { sizeType: 'y' });
        expect(stillThumb).toBeInstanceOf(Uint8Array);
        expect((requests[0]?.location as TlObject)?.thumbSize).toBe('m');

        const videoThumb = yield* downloadMedia(rpc, docWithBoth, { sizeType: 'v' });
        expect(videoThumb).toBeInstanceOf(Uint8Array);
        expect((requests[1]?.location as TlObject)?.thumbSize).toBe('v');
      }),
    ));

  it('filters photoSizeEmpty and photoPathSize before ranking thumbnails', () =>
    run(
      Effect.gen(function* () {
        const requests: TlObject[] = [];
        const rpc = rpcDouble((_dcId, request) =>
          Effect.sync(() => {
            requests.push(request);
            return { _: 'upload.file', bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) };
          }),
        );
        const photoResult = yield* downloadMedia(
          rpc,
          {
            _: 'photo',
            id: 11n,
            accessHash: 21n,
            fileReference: new Uint8Array(),
            dcId: 2,
            sizes: [
              { _: 'photoSizeEmpty', type: 'y' },
              { _: 'photoPathSize', type: 'j', bytes: new Uint8Array([1, 2, 3]) },
              { _: 'photoSize', type: 'm', w: 320, h: 240, size: 4 },
            ],
          },
          { sizeType: 'y' },
        );
        expect(photoResult).toBeInstanceOf(Uint8Array);
        expect((requests[0]?.location as TlObject)?.thumbSize).toBe('m');

        const pathOnlyResult = yield* downloadMedia(
          rpc,
          {
            _: 'document',
            id: 12n,
            accessHash: 22n,
            fileReference: new Uint8Array(),
            dcId: 2,
            mimeType: 'video/mp4',
            size: 10_000n,
            thumbs: [
              { _: 'photoSizeEmpty', type: 'y' },
              { _: 'photoPathSize', type: 'j', bytes: new Uint8Array([4, 5, 6]) },
            ],
          },
          { sizeType: 'y' },
        );
        expect(pathOnlyResult).toBeUndefined();
        expect(requests).toHaveLength(1);
      }),
    ));
});
