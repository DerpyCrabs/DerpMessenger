import { Effect } from 'effect';
import type { DatabaseSync } from 'node:sqlite';
import { serialize, deserialize } from 'node:v8';
import {
  CacheStoreError,
  type CacheStore,
  type TimedCacheValue,
} from '../src/telegram/persistence/store';
import { orderPending } from '../src/telegram/pendingOrder';
import type {
  CachedDialog,
  CachedMessage,
  PendingSend,
  TelegramDraftDetails,
  TelegramGroupMember,
  TelegramMessage,
} from '../src/telegram/types';

export function accountCache(db: DatabaseSync): CacheStore & { currentEpoch(): number } {
  db.exec(`CREATE TABLE IF NOT EXISTS cache (bucket TEXT, id TEXT, value BLOB NOT NULL, PRIMARY KEY(bucket,id));
    CREATE TABLE IF NOT EXISTS history (peer TEXT,id INTEGER,value BLOB NOT NULL, PRIMARY KEY(peer,id));
    CREATE INDEX IF NOT EXISTS history_ids ON history(id);
    CREATE TABLE IF NOT EXISTS sticker_embeddings (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, document_id TEXT NOT NULL UNIQUE,
      version TEXT NOT NULL, embedding BLOB NOT NULL, tags TEXT NOT NULL,
      ocr TEXT NOT NULL, rating TEXT NOT NULL);`);
  const read = db.prepare('SELECT value FROM cache WHERE bucket=? AND id=?');
  const entries = db.prepare('SELECT id,value FROM cache WHERE bucket=? ORDER BY rowid');
  const insert = db.prepare('INSERT OR REPLACE INTO cache VALUES (?,?,?)');
  const erase = db.prepare('DELETE FROM cache WHERE bucket=? AND id=?');
  const clear = db.prepare('DELETE FROM cache WHERE bucket=?');
  const insertMessage = db.prepare('INSERT OR REPLACE INTO history VALUES (?,?,?)');
  const decode = <T>(row: { value?: unknown } | undefined): T | undefined =>
    row ? (deserialize(row.value as Uint8Array) as T) : undefined;
  const get = <T>(bucket: string, id: string) => decode<T>(read.get(bucket, id));
  const put = (bucket: string, id: string, value: unknown) => {
    insert.run(bucket, id, serialize(value));
  };
  const all = <T>(bucket: string) =>
    entries.all(bucket).map((row) => [String(row.id), decode<T>(row)!] as const);
  const cache = <A>(fn: () => A) =>
    Effect.try({
      try: fn,
      catch: () =>
        new CacheStoreError({ operation: 'sqlite', message: 'Telegram cache operation failed' }),
    });
  function transaction<A>(fn: () => A) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
  const mutate = <A>(fn: () => A) => cache(() => transaction(fn));
  const epoch = () => get<number>('account', 'epoch') ?? 0;
  const increment = () => {
    const next = epoch() + 1;
    put('account', 'epoch', next);
    return next;
  };
  const putMessages = (messages: CachedMessage[]) => {
    for (const m of messages) insertMessage.run(m.peerId, m.id, serialize(m));
  };
  const replaceDialogs = (dialogs: CachedDialog[]) => {
    clear.run('dialogs');
    for (const d of dialogs) put('dialogs', d.peer.id, d);
  };
  const clearCache = () => {
    db.exec(
      "DELETE FROM cache WHERE bucket NOT IN ('account','drafts','outbox'); DELETE FROM history",
    );
    erase.run('account', 'cursor');
    erase.run('account', 'epoch');
  };
  const readMessages = (peer: string, before: number, limit = 500) =>
    db
      .prepare('SELECT value FROM history WHERE peer=? AND id<? ORDER BY id DESC LIMIT ?')
      .all(peer, before, Math.max(0, Math.floor(limit)))
      .reverse()
      .map((row) => decode<CachedMessage>(row)!);
  type Draft = { text: string; revision: number; details?: TelegramDraftDetails };
  const timed = <T>(bucket: string, id: string) => cache(() => get<TimedCacheValue<T>>(bucket, id));
  const saveTimed = (bucket: string, id: string, value: unknown) =>
    cache(() => put(bucket, id, { value, savedAt: Date.now() }));
  const remove = (bucket: string, id: string) =>
    cache(() => {
      erase.run(bucket, id);
    });
  return {
    currentEpoch: epoch,
    clearAccountData: () =>
      mutate(() => {
        db.exec(
          'DELETE FROM cache; DELETE FROM history; DELETE FROM peers; DELETE FROM state; DELETE FROM sticker_embeddings',
        );
      }),
    clearCacheData: () => mutate(clearCache),
    prepareOutboxWrite: () => Effect.void,
    loadAccountId: () => cache(() => get<string>('account', 'id')),
    claimAccount: (id) =>
      mutate(() => {
        put('account', 'id', id);
        for (const [key, s] of all<PendingSend>('outbox'))
          if (!s.accountId) put('outbox', key, { ...s, accountId: id });
      }),
    resetForAccount: (id) =>
      mutate(() => {
        const old = get<string>('account', 'id');
        clearCache();
        clear.run('drafts');
        db.exec('DELETE FROM peers; DELETE FROM sticker_embeddings');
        for (const [key, s] of all<PendingSend>('outbox'))
          if (!s.accountId)
            put('outbox', key, {
              ...s,
              accountId: old ?? 'legacy-unowned',
              lastError: 'Queued for a different Telegram account.',
            });
        put('account', 'id', id);
      }),
    loadCursor: () => cache(() => get('account', 'cursor')),
    saveCursor: (cursor) => cache(() => put('account', 'cursor', cursor)),
    beginNewEpoch: () => mutate(increment),
    commitLatestState: (state) =>
      mutate(() => {
        const current = increment();
        put('account', 'cursor', state.cursor);
        replaceDialogs(state.dialogs.map((d) => ({ ...d, cacheEpoch: current })));
        db.exec('DELETE FROM history');
        for (const k of state.discardMetadataKeys ?? []) erase.run('metadata', k);
        for (const k of state.discardBlobKeys ?? []) erase.run('blob', k);
        return current;
      }),
    loadWorkspace: () =>
      cache(() => {
        const drafts = all<Draft>('drafts');
        return {
          accountId: get<string>('account', 'id'),
          dialogs: all<CachedDialog>('dialogs').map(([, d]) => d),
          epoch: epoch(),
          pending: orderPending(all<PendingSend>('outbox').map(([, s]) => s)),
          drafts: Object.fromEntries(drafts.map(([k, v]) => [k, v.text])),
          draftDetails: Object.fromEntries(
            drafts.flatMap(([k, v]) => (v.details ? [[k, v.details]] : [])),
          ),
          draftRevisions: Object.fromEntries(drafts.map(([k, v]) => [k, v.revision])),
        };
      }),
    replaceDialogs: (dialogs) => mutate(() => replaceDialogs(dialogs)),
    putDialog: (d) => cache(() => put('dialogs', d.peer.id, d)),
    loadMessages: (p, n) => cache(() => readMessages(p, Number.MAX_SAFE_INTEGER, n)),
    loadMessagesBefore: (p, b, n) => cache(() => readMessages(p, b, n)),
    loadMessage: (p, id) =>
      cache(() =>
        decode<CachedMessage>(
          db.prepare('SELECT value FROM history WHERE peer=? AND id=?').get(p, id),
        ),
      ),
    replaceMessages: (p, msgs) =>
      mutate(() => {
        db.prepare('DELETE FROM history WHERE peer=?').run(p);
        putMessages(msgs);
      }),
    putMessages: (msgs) => mutate(() => putMessages(msgs)),
    putMessage: (m) => cache(() => putMessages([m])),
    findMessagePeers: (ids) =>
      cache(() => [
        ...new Set(
          ids.flatMap((id) =>
            db
              .prepare('SELECT peer FROM history WHERE id=?')
              .all(id)
              .map((row) => String(row.peer)),
          ),
        ),
      ]),
    deleteMessages: (p, ids) =>
      mutate(() => {
        const del = db.prepare('DELETE FROM history WHERE peer=? AND id=?');
        for (const id of ids) del.run(p, id);
      }),
    loadPinnedMessages: (p) => timed<TelegramMessage[]>('pinned', p),
    savePinnedMessages: (p, v) => saveTimed('pinned', p, v),
    deletePinnedMessages: (p) => remove('pinned', p),
    loadGroupMembers: (p) => timed<TelegramGroupMember[]>('members', p),
    saveGroupMembers: (p, v) => saveTimed('members', p, v),
    deleteGroupMembers: (p) => remove('members', p),
    loadMetadata: <T>(key: string) => timed<T>('metadata', key),
    saveMetadata: (k, v) => saveTimed('metadata', k, v),
    deleteMetadata: (k) => remove('metadata', k),
    saveDraft: (p, text, revision = 0, details) =>
      cache(() => {
        if (text || details) put('drafts', p, { text, revision, details });
        else erase.run('drafts', p);
      }),
    commitOutbox: (items, reservation) =>
      mutate(() => {
        const list = Array.isArray(items) ? items : [items];
        if (!list.length) return;
        for (const item of list) put('outbox', item.id, item);
        if (reservation) {
          const existing = get<Draft>('drafts', reservation.peerId);
          if (
            existing?.text === reservation.text &&
            existing.revision === (reservation.revision ?? 0)
          )
            erase.run('drafts', reservation.peerId);
        }
      }),
    deletePending: (k) => remove('outbox', k),
    loadBlob: (k) =>
      cache(() => {
        const b = get<{ bytes: Uint8Array<ArrayBuffer>; type: string }>('blob', k);
        return b ? new Blob([b.bytes], { type: b.type }) : undefined;
      }),
    saveBlob: (k, b) =>
      Effect.tryPromise({
        try: async () =>
          put('blob', k, { bytes: new Uint8Array(await b.arrayBuffer()), type: b.type }),
        catch: () =>
          new CacheStoreError({
            operation: 'saveBlob',
            message: 'Telegram attachment cache failed',
          }),
      }),
    deleteBlob: (k) => remove('blob', k),
  };
}
