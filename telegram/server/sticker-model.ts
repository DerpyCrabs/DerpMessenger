import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Effect, Schema, Semaphore } from 'effect';

const ModelReply = Schema.Struct({
  paused: Schema.optionalKey(Schema.String),
  ready: Schema.optionalKey(Schema.Boolean),
  embedding: Schema.optionalKey(Schema.String),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  rating: Schema.optionalKey(Schema.String),
  ocr: Schema.optionalKey(Schema.String),
  results: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.Finite]))),
  error: Schema.optionalKey(Schema.String),
});
export type ModelReply = typeof ModelReply.Type;
const decodeReply = Schema.decodeUnknownSync(Schema.fromJsonString(ModelReply));

// One in-flight operation per desktop, including model startup across accounts.
const permit = Semaphore.makeUnsafe(1);
export function stickerModel(directory: string, database: string) {
  let child: ChildProcessWithoutNullStreams | undefined;
  let idle: NodeJS.Timeout | undefined;
  let cooldown = 0;
  let reason = '';
  let closed = false;
  function stop() {
    clearTimeout(idle);
    child?.kill();
    child = undefined;
  }
  function call(request: Record<string, unknown>, signal: AbortSignal): Promise<ModelReply> {
    if (closed) return Promise.reject(new Error('Closed sticker worker'));
    if (Date.now() < cooldown) return Promise.resolve({ paused: reason });
    clearTimeout(idle);
    if (!child) {
      const file = (name: string) => fileURLToPath(new URL('../../' + name, import.meta.url));
      child = spawn(
        file('.venv-stickers/bin/python'),
        [file('scripts/sticker-search/worker.py'), directory, database],
        {
          env: {
            PATH: process.env.PATH,
            HOME: process.env.HOME,
            HF_HUB_OFFLINE: '1',
            OPENBLAS_NUM_THREADS: '1',
            OMP_THREAD_LIMIT: '1',
            TOKENIZERS_PARALLELISM: 'false',
          },
        },
      );
      const current = child;
      current.on('error', () => {});
      current.stdin.on('error', () => {});
      current.stderr.resume();
      current.once('close', () => {
        if (child === current) child = undefined;
      });
    }
    const proc = child;
    return new Promise<ModelReply>((resolve, reject) => {
      const lines = createInterface({ input: proc.stdout });
      const timer = setTimeout(fail, 90_000);
      function cleanup() {
        clearTimeout(timer);
        lines.close();
        proc.off('close', fail);
        proc.off('error', fail);
        signal.removeEventListener('abort', fail);
      }
      function fail() {
        cleanup();
        stop();
        reject(new Error('Sticker model unavailable'));
      }
      proc.once('close', fail);
      proc.once('error', fail);
      signal.addEventListener('abort', fail, { once: true });
      lines.once('line', (line) => {
        cleanup();
        try {
          const value = decodeReply(line);
          if (value.paused) {
            reason = value.paused;
            cooldown = Date.now() + 30_000;
            stop();
          } else {
            idle = setTimeout(stop, 120_000);
            idle.unref();
          }
          if (value.error) reject(new Error('Sticker model: ' + value.error));
          else resolve(value);
        } catch {
          fail();
        }
      });
      proc.stdin.write(JSON.stringify(request) + '\n');
    });
  }
  return {
    run: (request: Record<string, unknown>) =>
      Effect.tryPromise({
        try: (signal) => call(request, signal),
        catch: (cause) =>
          cause instanceof Error ? cause : new Error('Sticker model unavailable', { cause }),
      }).pipe(permit.withPermits(1)),
    close() {
      closed = true;
      stop();
    },
  };
}
