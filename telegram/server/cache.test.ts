import { DatabaseSync } from 'node:sqlite';
import { describe, it, expect } from 'vitest';
import { Effect } from 'effect';
import { accountCache } from './cache';
import type { CachedDialog, CachedMessage } from '../src/telegram/types';

describe('server sync checkpoints', () => {
  it('persists ordered history, resets its epoch on a full difference and rolls a failed checkpoint back', async () => {
    const db = new DatabaseSync(':memory:');
    const cache = accountCache(db);
    const cursor = { pts: 10, qts: 0, date: 100, seq: 1 };
    const dialog = { peer: { kind: 'group', id: 'g:1' }, title: 'Release' } as CachedDialog;
    const message = (id: number) =>
      ({ peerId: 'g:1', id, text: String(id), cacheEpoch: 1 }) as CachedMessage;
    try {
      expect(await Effect.runPromise(cache.commitLatestState({ cursor, dialogs: [dialog] }))).toBe(
        1,
      );
      await Effect.runPromise(cache.putMessages([message(3), message(1), message(2)]));
      expect(
        (await Effect.runPromise(cache.loadMessagesBefore('g:1', 3, 1))).map((m) => m.id),
      ).toEqual([2]);
      expect(
        (await Effect.runPromise(accountCache(db).loadMessages('g:1', 2))).map((m) => m.id),
      ).toEqual([2, 3]);
      await expect(
        Effect.runPromise(
          cache.commitLatestState({
            cursor: { ...cursor, pts: 99 },
            dialogs: [{ ...dialog, peer: undefined } as unknown as CachedDialog],
          }),
        ),
      ).rejects.toThrow();
      expect(await Effect.runPromise(cache.loadCursor())).toEqual(cursor);
      expect((await Effect.runPromise(cache.loadWorkspace())).epoch).toBe(1);
      expect(await Effect.runPromise(cache.loadMessage('g:1', 3))).toEqual(message(3));
      await Effect.runPromise(
        cache.commitLatestState({ cursor: { ...cursor, pts: 19 }, dialogs: [] }),
      );
      expect(await Effect.runPromise(cache.loadMessage('g:1', 3))).toBeUndefined();
      expect((await Effect.runPromise(cache.loadWorkspace())).epoch).toBe(2);
    } finally {
      db.close();
    }
  });
});
