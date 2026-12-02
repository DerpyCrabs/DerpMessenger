import { Effect, Schema } from 'effect';
import * as IndexedDb from '@effect/platform-browser/IndexedDb';
import * as Database from '@effect/platform-browser/IndexedDbDatabase';
import * as Version from '@effect/platform-browser/IndexedDbVersion';
import * as Table from '@effect/platform-browser/IndexedDbTable';

const DATABASE_NAME = 'televecha-preferences';
const STORE_NAME = 'assets';
const WALLPAPER_KEY = 'custom-wallpaper';
const TELEGRAM_WALLPAPER_KEY = 'telegram-wallpaper';
export const MAX_CUSTOM_WALLPAPER_BYTES = 12 * 1024 * 1024;

// The version-one store contains raw Blob records under out-of-line keys.
const database = Database.make(
  Version.make(Table.make({ name: STORE_NAME, schema: Schema.Struct({}) })),
  (migration) => migration.createObjectStore(STORE_NAME).pipe(Effect.asVoid),
);

const StorageOperation = Schema.Literals(['open', 'load', 'save', 'delete']);
type StorageOperation = typeof StorageOperation.Type;

export class WallpaperStorageError extends Schema.TaggedError<WallpaperStorageError>()(
  'WallpaperStorageError',
  { operation: StorageOperation, message: Schema.String, cause: Schema.Defect() },
) {}

export class WallpaperValidationError extends Schema.TaggedError<WallpaperValidationError>()(
  'WallpaperValidationError',
  { message: Schema.String },
) {}

const operationMessages: Record<StorageOperation, string> = {
  open: 'Could not open appearance storage.',
  load: 'Could not load the saved background.',
  save: 'Could not save the background.',
  delete: 'Could not delete the saved background.',
};

const storageError = (operation: StorageOperation, cause: unknown): WallpaperStorageError =>
  new WallpaperStorageError({ operation, message: operationMessages[operation], cause });

const validationError = (message: string): WallpaperValidationError =>
  new WallpaperValidationError({ message });

const withDatabase = <A>(
  operation: Exclude<StorageOperation, 'open'>,
  run: (store: IDBObjectStore) => IDBRequest<A>,
) =>
  Effect.gen(function* () {
    const { database: connection } = yield* Database.IndexedDbDatabase;
    return yield* Effect.callback<A, WallpaperStorageError>((resume) => {
      try {
        const tx = connection.current.transaction(
          STORE_NAME,
          operation === 'load' ? 'readonly' : 'readwrite',
        );
        const request = run(tx.objectStore(STORE_NAME));
        tx.oncomplete = () => resume(Effect.succeed(request.result));
        tx.onabort = () => resume(Effect.fail(storageError(operation, tx.error)));
        return Effect.sync(() => {
          try {
            tx.abort();
          } catch {
            /* already committed */
          }
        });
      } catch (cause) {
        resume(Effect.fail(storageError(operation, cause)));
        return Effect.void;
      }
    });
  }).pipe(
    Effect.provide(database.layer(DATABASE_NAME)),
    Effect.provideServiceEffect(
      IndexedDb.IndexedDb,
      Effect.try({
        try: () => IndexedDb.make({ indexedDB, IDBKeyRange }),
        catch: (cause) => storageError('open', cause),
      }),
    ),
    Effect.mapError((error) =>
      error._tag === 'WallpaperStorageError' ? error : storageError('open', error),
    ),
    Effect.catchDefect((cause) => Effect.fail(storageError('open', cause))),
  );

const loadWallpaper = (key: string) =>
  withDatabase('load', (store) => store.get(key) as IDBRequest<Blob | undefined>);

export const loadCustomWallpaper = loadWallpaper(WALLPAPER_KEY);
export const loadTelegramWallpaper = loadWallpaper(TELEGRAM_WALLPAPER_KEY);

export const saveCustomWallpaper = (
  file: File,
): Effect.Effect<void, WallpaperStorageError | WallpaperValidationError> => {
  if (!file.type.startsWith('image/')) return Effect.fail(validationError('Choose an image file.'));
  if (file.size > MAX_CUSTOM_WALLPAPER_BYTES) {
    return Effect.fail(validationError('The background image must be smaller than 12 MB.'));
  }
  return withDatabase('save', (store) => store.put(file, WALLPAPER_KEY)).pipe(Effect.asVoid);
};

export const saveTelegramWallpaper = (blob: Blob) =>
  withDatabase('save', (store) => store.put(blob, TELEGRAM_WALLPAPER_KEY)).pipe(Effect.asVoid);

export const deleteCustomWallpaper = withDatabase('delete', (store) => store.delete(WALLPAPER_KEY));
