import { DatabaseSync } from 'node:sqlite';
import { Effect } from 'effect';
import { expect, it, vi } from 'vitest';
import { accountCache } from './cache';
import { stickerIndex } from './sticker-index';
import type { ModelReply } from './sticker-model';

const sticker = {
  id: 'a',
  accessHash: '1',
  fileReference: new Uint8Array(),
  emoji: '⭐',
  mimeType: 'image/webp',
};
function setup(paused = '') {
  const db = new DatabaseSync(':memory:');
  accountCache(db);
  const download = vi.fn((): Effect.Effect<Blob, Error> => Effect.succeed(new Blob()));
  const model = {
    run: (req: Record<string, unknown>) =>
      Effect.succeed<ModelReply>(
        paused
          ? { paused }
          : req.op === 'index'
            ? {
                embedding: Buffer.alloc(4096).toString('base64'),
                rating: 'general',
                tags: ['star'],
                ocr: 'привет',
              }
            : req.op === 'search'
              ? { results: [['a', 0.9]] }
              : { ready: true },
      ),
    close: vi.fn(),
  };
  const make = () =>
    stickerIndex(db, {
      model,
      download,
      online: () => true,
      packs: () => Effect.succeed([{ id: 'p', title: 'Stars', stickers: [sticker, sticker] }]),
    });
  return { db, download, make };
}

it('pauses before downloading or writing a sticker', async () => {
  const { db, download, make } = setup('VRAM');
  const index = make();
  try {
    index.start();
    await vi.waitFor(() => expect(index.status().paused).toBe('VRAM'));
    expect(index.status().indexed).toBe(0);
    expect(download).not.toHaveBeenCalled();
  } finally {
    await index.close();
    db.close();
  }
});

it('retries a transient failure, filters by rating and resumes from SQLite', async () => {
  const { db, download, make } = setup();
  download.mockImplementationOnce(() => Effect.fail(new Error('offline')));
  let index = make();
  try {
    index.start();
    await vi.waitFor(() => expect(index.status().indexed).toBe(1), { timeout: 4000 });
    expect((await index.search('nsfw star')).stickers).toEqual([]);
    expect((await index.search('18+')).stickers).toEqual([]);
    await index.close();
    index = make();
    index.start();
    await vi.waitFor(() => expect(index.status().indexed).toBe(1));
    expect((await index.search('привет')).stickers).toEqual([sticker]);
    expect(download).toHaveBeenCalledTimes(2);
  } finally {
    await index.close();
    db.close();
  }
});
