import { Bytes, Effect, Stream } from 'effect';
import * as Zip from 'effect/encoding/Zip';

// Both callers validate the central directory, contiguous local entries and all size limits first.
export function unpackValidatedTvBug(data: Uint8Array): Record<string, Uint8Array> {
  const files: Record<string, Uint8Array> = {};
  Effect.runSync(
    Stream.make(data).pipe(
      Stream.pipeThroughChannel(Zip.decode()),
      Stream.runForEach((entry) =>
        entry.body.pipe(
          Stream.runCollect,
          Effect.map((chunks) => {
            files[entry.header.path] = Bytes.concat(chunks);
          }),
        ),
      ),
      Effect.mapError(
        (error) =>
          new Error(
            error.kind === 'SizeMismatch'
              ? `ZIP entry expands beyond its declared size or has a mismatched length: ${error.message}`
              : error.message,
          ),
      ),
    ),
  );
  return files;
}
