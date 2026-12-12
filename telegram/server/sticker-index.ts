import { Effect, Fiber, Queue, Schedule } from 'effect';
import type { DatabaseSync } from 'node:sqlite';
import type { TelegramSticker, TelegramStickerPack } from '../src/telegram/types';
import type { stickerModel } from './sticker-model';

const version = 'qwen3-vl-2b-wd-eva02-v3-ocr-1';
type Document = { sticker: TelegramSticker; text: string };
type Job = { generation: number; sticker: TelegramSticker };
type Dependencies = {
  packs: () => Effect.Effect<TelegramStickerPack[], unknown>;
  download: (sticker: TelegramSticker) => Effect.Effect<Blob, unknown>;
  online: () => boolean;
  model: ReturnType<typeof stickerModel>;
};

const normalize = (text: string) => text.toLowerCase().replaceAll('_', ' ').replaceAll('ё', 'е');
function floodDelay(error: unknown) {
  const err = error as { details?: { errorMessage?: string }; message?: string };
  const seconds = /(?:FLOOD(?:_PREMIUM)?_WAIT|SLOWMODE_WAIT)_(\d+)/.exec(
    err?.details?.errorMessage ?? err?.message ?? '',
  )?.[1];
  return seconds ? (Number(seconds) + 1) * 1000 : 0;
}

export function stickerIndex(db: DatabaseSync, deps: Dependencies) {
  const insert = db.prepare(`INSERT OR REPLACE INTO sticker_embeddings
    (document_id,version,embedding,tags,ocr,rating) VALUES (?,?,?,?,?,?)`);
  const documents = new Map<string, Document>();
  const indexed = new Map<string, string>();
  let generation = 0;
  let paused = '';
  let failed = 0;
  let refresh = true;
  let closed = false;
  let searchSequence = 0;
  const adult = new Set<string>();
  const queue = Effect.runSync(Queue.bounded<Job>(8));
  const status = () => ({ total: documents.size, indexed: indexed.size, failed, paused });
  const save = Effect.fn('StickerIndex.save')(function* (job: Job) {
    const { sticker } = job;
    if (!deps.online()) return 'offline';
    const probe = yield* deps.model.run({ op: 'probe' });
    if (probe.paused) return probe.paused;
    if (generation !== job.generation || refresh) return '';
    const blob = yield* deps.download(sticker).pipe(Effect.timeout(90_000));
    const data = yield* Effect.tryPromise({
      try: () => blob.arrayBuffer(),
      catch: (cause) => new Error('Failed to read sticker data', { cause }),
    });
    if (generation !== job.generation || refresh) return '';
    const result = yield* deps.model.run({
      op: 'index',
      mime: sticker.mimeType,
      data: Buffer.from(data).toString('base64'),
    });
    if (result.paused) return result.paused;
    if (generation !== job.generation || refresh || closed) return '';
    const vector = Buffer.from(result.embedding ?? '', 'base64');
    if (vector.length !== 4096 || !result.tags || !result.rating)
      return yield* Effect.fail(new Error('Invalid sticker embedding'));
    const tags = result.tags.join(' ');
    const ocr = result.ocr ?? '';
    const rating = result.rating;
    yield* Effect.try(() => insert.run(sticker.id, version, vector, tags, ocr, rating));
    storeTerms(sticker.id, tags, ocr, result.rating);
    return '';
  });
  const retry = {
    times: 2,
    schedule: Schedule.exponential(2000),
    while: (e: unknown) => !floodDelay(e),
  };
  const consume = Effect.gen(function* () {
    let consecutiveFailures = 0;
    while (true) {
      const job = yield* Queue.take(queue);
      while (!refresh && generation === job.generation) {
        const result = yield* save(job).pipe(Effect.retry(retry), Effect.result);
        if (result._tag === 'Failure') {
          const wait = floodDelay(result.failure);
          if (wait) {
            paused = 'Telegram';
            yield* Effect.sleep(wait);
            continue;
          }
          failed++;
          if (++consecutiveFailures >= 3) {
            paused = 'retry';
            yield* Effect.sleep(60_000);
            consecutiveFailures = 0;
          }
          break;
        }
        paused = result.success;
        if (!paused) {
          consecutiveFailures = 0;
          break;
        }
        yield* Effect.sleep(30_000);
      }
      if (!refresh && generation === job.generation) yield* Effect.sleep(750);
    }
  });
  function storeTerms(id: string, tags: string, ocr: string, rating: string) {
    if (rating === 'explicit' || rating === 'questionable') adult.add(id);
    indexed.set(id, normalize([tags, ocr, rating].join(' ')));
  }
  function sync(packs: TelegramStickerPack[]) {
    generation++;
    failed = 0;
    documents.clear();
    indexed.clear();
    adult.clear();
    for (const pack of packs) {
      for (const s of pack.stickers) {
        const text = normalize([pack.title, pack.shortName, s.title, s.emoji].join(' '));
        documents.set(s.id, { sticker: s, text });
      }
    }
    const rows = db.prepare(
      'SELECT document_id,tags,ocr,rating FROM sticker_embeddings WHERE version=?',
    );
    for (const row of rows.iterate(version)) {
      const id = String(row.document_id);
      if (documents.has(id)) storeTerms(id, String(row.tags), String(row.ocr), String(row.rating));
    }
  }
  const produce = Effect.gen(function* () {
    while (true) {
      refresh = false;
      const packs = yield* deps.packs().pipe(Effect.retry(retry), Effect.result);
      if (packs._tag === 'Failure') {
        paused = 'Telegram';
        yield* Effect.sleep(Math.max(60_000, floodDelay(packs.failure)));
        continue;
      }
      if (refresh) continue;
      sync(packs.success);
      // A partial first pass should already contain examples from every installed set.
      const offered = new Set<string>();
      const longest = packs.success.reduce((n, p) => Math.max(n, p.stickers.length), 0);
      for (let i = 0; i < longest && !refresh; i++) {
        for (const pack of packs.success) {
          if (refresh) break;
          const sticker = pack.stickers[i];
          if (!sticker || indexed.has(sticker.id) || offered.has(sticker.id)) continue;
          offered.add(sticker.id);
          yield* Queue.offer(queue, { generation, sticker });
        }
      }
      for (let n = 0; n < 360 && !refresh; n++) yield* Effect.sleep(5000);
    }
  });
  const run = Effect.gen(function* () {
    yield* Effect.forkChild(consume);
    return yield* produce;
  });
  let fiber: Fiber.Fiber<void, unknown> | undefined;
  return {
    status,
    start() {
      if (!fiber && !closed) fiber = Effect.runFork(run);
    },
    refresh() {
      refresh = true;
    },
    async search(query: string) {
      const normalized = normalize(query.trim());
      const term = normalized.replace(/(?:^|\s)(?:nsfw|18\+)(?=\s|$)/gu, ' ').trim();
      const adultOnly = normalized !== term;
      const seq = ++searchSequence;
      const scored = new Map<string, number>();
      if (term && indexed.size) {
        try {
          const result = await Effect.runPromise(
            deps.model.run({ op: 'search', query: term, version, adultOnly }),
          );
          paused = result.paused ?? '';
          for (const [id, score] of result.results ?? []) {
            if (indexed.has(id) && (!adultOnly || adult.has(id))) scored.set(id, score);
          }
        } catch {
          paused = 'model';
        }
      }
      if (closed || searchSequence !== seq) return { stickers: [], index: status() };
      const words = term.split(/\s+/);
      for (const [id, doc] of documents) {
        if (adultOnly && !adult.has(id)) continue;
        const labels = indexed.get(id) ?? '';
        const match = labels.includes(term)
          ? 2
          : doc.text.includes(term)
            ? 1
            : words.every((w) => labels.includes(w) || doc.text.includes(w))
              ? 0.8
              : 0;
        if (match) scored.set(id, match + (scored.get(id) ?? 0));
      }
      const stickers = [...scored]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 60)
        .map(([id]) => documents.get(id)!.sticker);
      return { stickers, index: status() };
    },
    async close() {
      if (closed) return;
      closed = true;
      deps.model.close();
      if (fiber) await Effect.runPromise(Fiber.interrupt(fiber));
    },
  };
}
