import { decodeWidgetPayload } from './widgetPayload';
import { describeMessageContent } from './messageContentDiagnostic';
import { migratedSearchPage } from '../migratedSearch';
import { savedMessagesMethods, savedReaction } from './savedMessagesMethods';
import { adminLogMethods } from './adminLogMethods';
import { chatParticipantMethods } from './chatParticipantMethods';
import { chatManagementMethods } from './chatManagementMethods';
import { chatInviteMethods } from './chatInviteMethods';
import type { CreateChatRequest, ChatInvitePreview, JoinRequestOffset } from '../chatManagement';
import { forumMethods } from './forumMethods';
import { chatFolderMethods } from './chatFolderMethods';
import type { TelegramPollVotes } from '../types';
import type { TelegramStickerSearchPage } from '../types';
import type { TelegramSearchFilters } from '../types';
import type { TelegramWebAppRequest, TelegramWebApp, TelegramBotAppInfo } from '../types';
import { validWebAppUrl, validWebAppData } from '../../domain/webApp';
import { isLoginTokenUpdate, watchQrLogin as watchClientQrLogin } from './qrLogin';
import { changePrivacyRules } from '../../domain/privacy';
import type {
  TelegramPrivacyKey,
  TelegramPrivacyRule,
  TelegramPrivacySetting,
  TelegramPrivacyChange,
} from '../types';
import type { TelegramActiveSessions } from '../types';
import type { TelegramReadReceipts } from '../types';
import type { TelegramPollDraft } from '../types';
import { pollOptionKey, pollOptionBytes } from '../../domain/poll';
import type { TelegramPoll, TelegramPollResults, TelegramPollAction } from '../types';
import type { TelegramContact } from '../types';
import type { TelegramForwardOptions } from '../types';
import { SecureRandom, Digest, Kdf } from 'effect/crypto';
import { Effect, Result, FiberMap, PubSub, ScopedRef, Semaphore, Stream } from 'effect';
import * as Socket from 'effect/socket/Socket';
import { telegramPeerColor } from '../../domain/peerColor';
import { gunzipSync } from 'fflate';
import { preparePhotoUpload } from '../photoUpload';
import { decodeVoiceWaveform } from '../voiceWaveform';
import type { RichBlock, RichCaption, RichText } from '../../domain/richMessage';
import { reportDiagnostic } from '../core/diagnostics';
import type { TransportSessionStorage } from '../persistence/store';
import type {
  ChannelDifferenceResult,
  DifferenceResult,
  EditMediaOptions,
  OutgoingAttachmentMode,
  SendAlbumAttachment,
  SendAlbumOptions,
  SendFileOptions,
  SharedMediaKind,
  SyncCursor,
  TelegramBotButton,
  TelegramBotCommand,
  TelegramBotKeyboard,
  TelegramCredentials,
  TelegramActivityKind,
  TelegramChatPermissions,
  TelegramDeleteDialogAction,
  TelegramDialog,
  TelegramDownloadOptions,
  TelegramGroupMemberPage,
  TelegramLink,
  TelegramMessage,
  TelegramPeer,
  TelegramPeerSearchResult,
  TelegramReaction,
  TelegramReactionPeople,
  TelegramReplyTarget,
  TelegramSearchOffset,
  TelegramSearchPage,
  TelegramSticker,
  TelegramStickerPack,
  TelegramBaseTheme,
  TelegramTheme,
  TelegramThemeSettings,
  TelegramTextFormat,
  TelegramTransport,
  TelegramWallpaper,
  TelegramWallpaperSettings,
  TelegramUrlAuthAcceptOptions,
  TelegramUrlAuthResult,
  TransportMutationResult,
  TransportUpdate,
  TransportUpdateBatch,
} from '../types';
import {
  computePasswordSrpCheck,
  createMtprotoClient,
  telegramRpcErrorMessage,
  type MtprotoClient,
} from '../mtproto';
import { createMtprotoError, isMtprotoError, type MtprotoError } from '../mtproto/errors';
import { Api, type Tl } from '../mtproto/tl';
import { connectionStateEvent, sessionGapEvent, updateEvent } from '../mtproto/events';

type AuthResult = 'authorized' | 'password-required' | 'sign-up-required';

const MAX_MESSAGE_MEDIA_ENTRIES = 1_000;
const MAX_STICKER_DOCUMENT_ENTRIES = 512;
const MAX_ENTITY_ENTRIES = 2_000;
const CONNECTION_LOSS_GRACE_MS = 5_000;
const OPTIONAL_ENRICHMENT_DEADLINE_MS = 250;

function telegramLong(value: string | bigint) {
  return BigInt.asIntN(64, BigInt(value));
}

function sameTelegramLong(left: string | bigint, right: string | bigint) {
  return telegramLong(left) === telegramLong(right);
}

export type WebTelegramTransportDependencies = Readonly<{
  preparePhoto?: typeof preparePhotoUpload;
  readVideoMetadata?: (
    file: File,
  ) => Effect.Effect<{ duration: number; width: number; height: number }, MtprotoError>;
  optionalEnrichmentDeadlineMs?: number;
  createClient?: typeof createMtprotoClient;
}>;

export type WebTelegramTransport = TelegramTransport;

export const createWebTelegramTransport = Effect.fn('telegram.webTransport.make')(function* (
  store: TransportSessionStorage,
  dependencies: WebTelegramTransportDependencies = {},
) {
  const secureRandom = yield* SecureRandom.SecureRandom;
  const digest = yield* Digest.Digest;
  const kdf = yield* Kdf.Kdf;
  const webSocket = yield* Socket.WebSocketConstructor;
  const provideRuntime = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provideService(SecureRandom.SecureRandom, secureRandom),
      Effect.provideService(Digest.Digest, digest),
      Effect.provideService(Kdf.Kdf, kdf),
      Effect.provideService(Socket.WebSocketConstructor, webSocket),
    );
  const optionalEnrichmentDeadlineMs =
    dependencies.optionalEnrichmentDeadlineMs ?? OPTIONAL_ENRICHMENT_DEADLINE_MS;
  if (!Number.isFinite(optionalEnrichmentDeadlineMs) || optionalEnrichmentDeadlineMs < 0) {
    return yield* Effect.fail(
      createMtprotoError(
        'configuration',
        'Optional Telegram enrichment deadline must be non-negative.',
      ),
    );
  }
  const clients = yield* ScopedRef.make<MtprotoClient | undefined>(() => undefined);
  const connectionLock = yield* Semaphore.make(1);
  const clientTasks = yield* FiberMap.make<string, void, never>();
  const updateHub = yield* PubSub.bounded<TransportUpdateBatch>(256);
  const loginHub = yield* PubSub.sliding<void>(1);
  yield* Effect.addFinalizer(() => PubSub.shutdown(loginHub));
  const state = {
    credentials: undefined as TelegramCredentials | undefined,
    phoneNumber: '',
    phoneCodeHash: '',
    messageMedia: new Map<string, Tl.TypeMessageMedia>(),
    richMessageMedia: new Map<string, Map<string, Tl.TypeMessageMedia>>(),
    stories: new Map<string, Tl.TypeStoryItem>(),
    linkPreviewPhotos: new Map<string, Tl.Photo>(),
    stickerDocuments: new Map<string, Tl.Document>(),
    wallpaperDocuments: new Map<string, Tl.Document>(),
    entities: new Map<string, Tl.TypeUser | Tl.TypeChat>(),
    migrationSources: new Map<string, TelegramPeer | undefined>(),
    channelSenderRoles: new Map<string, { label: string; kind: 'owner' | 'admin' }>(),
    channelRolesLoaded: new Set<string>(),
    notifyDefaults: new Map<'users' | 'groups' | 'channels', Tl.TypePeerNotifySettings>(),
    notifyDefaultsLoaded: false,
  };
  const getClient = ScopedRef.get(clients).pipe(
    Effect.flatMap((client) =>
      client === undefined
        ? Effect.fail(createMtprotoError('transport', 'Telegram transport is not connected.'))
        : Effect.succeed(client),
    ),
  );
  const forums = forumMethods({
    client: getClient,
    inputPeer: toInputPeer,
    message: mapMessage,
    remember: rememberEntities,
    rights: (peer) => {
      const entity = state.entities.get(peer.id);
      if (!Api.Channel.is(entity) || !entity.forum) return { canCreate: false, canManage: false };
      const canManage = Boolean(entity.creator || entity.adminRights?.manageTopics);
      return {
        canManage,
        canCreate:
          canManage ||
          (mapDialogPermissions(peer, entity).canSendMessages &&
            !entity.bannedRights?.manageTopics &&
            !entity.defaultBannedRights?.manageTopics),
      };
    },
  });
  const folders = chatFolderMethods({
    client: getClient,
    toInputPeer,
    self: () => {
      const user = [...state.entities.values()].find(
        (entity) => Api.User.is(entity) && entity.self,
      );
      return user && Api.User.is(user) ? peerFromId(`u:${user.id}`, state.entities) : undefined;
    },
    peer: (value) => mapPeer(value, state.entities),
    person: (value) => {
      const peer = mapPeer(value, state.entities);
      return peer ? peerSearchResult(peer, state.entities.get(peer.id)) : undefined;
    },
    remember: rememberEntities,
  });
  const storageError = (cause: unknown) =>
    createMtprotoError('session', 'Could not persist the Telegram authorization session.', {
      cause,
    });
  let lastReconnectTooLongAt = 0;
  const handleClientEvent = (event: import('../mtproto/events').MtprotoClientEvent) => {
    const raw: unknown = updateEvent.is(event) ? event.update : event;
    if (isLoginTokenUpdate(raw)) return PubSub.publish(loginHub, undefined).pipe(Effect.asVoid);
    if (connectionStateEvent.is(raw)) {
      if (raw.state === 'connected') {
        return Effect.gen(function* () {
          const reconnected = yield* FiberMap.has(clientTasks, 'connection-loss');
          yield* FiberMap.remove(clientTasks, 'connection-loss');
          if (reconnected) {
            lastReconnectTooLongAt = Date.now();
            yield* PubSub.publish(updateHub, { updates: [{ type: 'too-long' }] });
          }
        });
      }
      return FiberMap.run(
        clientTasks,
        'connection-loss',
        Effect.sleep(CONNECTION_LOSS_GRACE_MS).pipe(
          Effect.andThen(
            PubSub.publish(updateHub, {
              updates: [{ type: 'connection-state', connected: false }],
            }),
          ),
        ),
      ).pipe(Effect.asVoid);
    }
    if (sessionGapEvent.is(raw) && Date.now() - lastReconnectTooLongAt < 3_000) {
      return Effect.void;
    }
    const batch = mapUpdateEnvelope(raw);
    const unhydratedStories = extractUnhydratedStoryMessages(raw);
    const unresolvedForwardMessages = batch.updates.flatMap((update) => {
      if (update.type !== 'new-message' && update.type !== 'edit-message') return [];
      const fwd = update.message.forwardedFrom;
      if (
        !fwd ||
        !fwd.peerId ||
        (fwd.name !== fwd.peerId && !/^[ugc]:\d+$/u.test(fwd.name)) ||
        update.message.peerId.startsWith('c:')
      ) {
        return [];
      }
      return [{ id: update.message.id, peerId: update.message.peerId }];
    });
    const publishBatch =
      batch.updates.length === 0 &&
      batch.date === undefined &&
      batch.seq === undefined &&
      batch.seqStart === undefined
        ? Effect.void
        : PubSub.publish(updateHub, batch).pipe(Effect.asVoid);
    if (unhydratedStories.length === 0 && unresolvedForwardMessages.length === 0) return publishBatch;
    return Effect.gen(function* () {
      yield* publishBatch;
      if (unhydratedStories.length > 0) {
        const taskKey = `stories:${unhydratedStories.map((m) => `${toPeerId(m.peerId) ?? ''}:${m.id}`).join(',')}`;
        yield* FiberMap.run(
          clientTasks,
          taskKey,
          Effect.gen(function* () {
            yield* ensureStories(unhydratedStories);
            const refreshed: TransportUpdate[] = [];
            for (const rawMsg of unhydratedStories) {
              const hydrated = mapMessage(rawMsg);
              if (hydrated) {
                refreshed.push({ type: 'edit-message', pts: 0, ptsCount: 0, message: hydrated });
              }
            }
            if (refreshed.length > 0) {
              yield* PubSub.publish(updateHub, { updates: refreshed });
            }
          }).pipe(Effect.ignore),
        ).pipe(Effect.asVoid);
      }
      if (unresolvedForwardMessages.length > 0) {
        const taskKey = `fwd:${unresolvedForwardMessages.map((m) => `${m.peerId}:${m.id}`).join(',')}`;
        yield* FiberMap.run(
          clientTasks,
          taskKey,
          Effect.gen(function* () {
            const client = yield* getClient;
            const result = yield* client.invoke(
              Api.messages.GetMessages({
                id: unresolvedForwardMessages.map(({ id }) => Api.InputMessageID({ id })),
              }),
            );
            if (Api.messages.MessagesNotModified.is(result)) return;
            rememberEntities(result.users, result.chats);
            const refreshed: TransportUpdate[] = [];
            for (const rawMsg of result.messages) {
              const hydrated = mapMessage(rawMsg);
              if (
                hydrated &&
                unresolvedForwardMessages.some(
                  (target) => target.id === hydrated.id && target.peerId === hydrated.peerId,
                ) &&
                hydrated.forwardedFrom &&
                hydrated.forwardedFrom.name !== hydrated.forwardedFrom.peerId
              ) {
                refreshed.push({ type: 'edit-message', pts: 0, ptsCount: 0, message: hydrated });
              }
            }
            if (refreshed.length > 0) {
              yield* PubSub.publish(updateHub, { updates: refreshed });
            }
          }).pipe(Effect.ignore),
        ).pipe(Effect.asVoid);
      }
    });
  };
  const connect = (credentials: TelegramCredentials) =>
    Semaphore.withPermit(connectionLock)(
      Effect.gen(function* () {
        const current = yield* ScopedRef.get(clients);
        if (
          current &&
          state.credentials?.apiId === credentials.apiId &&
          state.credentials.apiHash === credentials.apiHash
        )
          return;
        yield* ScopedRef.set(
          clients,
          Effect.gen(function* () {
            const client = yield* provideRuntime(
              (dependencies.createClient ?? createMtprotoClient)({
                apiId: credentials.apiId,
                apiHash: credentials.apiHash,
                session: {
                  load: store.loadTransportSession.pipe(Effect.mapError(storageError)),
                  save: (value) =>
                    store.saveTransportSession(value).pipe(Effect.mapError(storageError)),
                  clear: store.saveTransportSession(undefined).pipe(Effect.mapError(storageError)),
                },
                clientInfo: {
                  appVersion: '0.1.0',
                  deviceModel: 'TeleVecha',
                  systemVersion: navigator.userAgent,
                  langCode: navigator.language.split('-')[0] || 'en',
                  systemLangCode: navigator.language,
                  langPack: '',
                },
                connectionRetries: 2,
                requestRetries: 5,
              }),
            );
            yield* client.connect;
            yield* client.events.pipe(
              Stream.runForEach(handleClientEvent),
              Effect.forkScoped({ startImmediately: true }),
            );
            yield* Effect.sync(() => {
              state.credentials = credentials;
            });
            return client;
          }),
        );
      }),
    );
  const disconnect = Effect.gen(function* () {
    yield* ScopedRef.set(clients, Effect.succeed(undefined));
    yield* FiberMap.clear(clientTasks);
    yield* Effect.sync(clearRuntimeCaches);
  });
  const logOut = getClient.pipe(
    Effect.flatMap((client) => client.invoke(Api.auth.LogOut())),
    Effect.andThen(disconnect),
  );
  const isAuthorized = Effect.fn('WebTelegramTransport.isAuthorized')(
    function* (): Effect.fn.Return<boolean, MtprotoError> {
      return yield* Effect.gen(function* () {
        yield* (yield* getClient).invoke(Api.updates.GetState());
        return true;
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            if (
              ['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'SESSION_EXPIRED'].includes(
                telegramRpcErrorMessage(error) ?? '',
              )
            ) {
              return false;
            }
            return yield* Effect.fail(
              isMtprotoError(error)
                ? error
                : createMtprotoError('protocol', 'Telegram operation failed.', { cause: error }),
            );
          }),
        ),
      );
    },
  );
  const getAuthorizedAccountId = Effect.fn('WebTelegramTransport.getAuthorizedAccountId')(
    function* () {
      const self = yield* (yield* getClient).getMe;
      if (!Api.User.is(self)) {
        return yield* Effect.fail(
          createMtprotoError('protocol', 'Telegram did not return the authorized account.'),
        );
      }
      rememberEntities([self], []);
      return self.id.toString();
    },
  );
  const requestCode = Effect.fn('WebTelegramTransport.requestCode')(function* (
    phoneNumber: string,
  ) {
    state.phoneNumber = phoneNumber.replace(/[^+\d]/g, '');
    const client = yield* getClient;
    const sent = yield* client.invoke(
      Api.auth.SendCode({
        phoneNumber: state.phoneNumber,
        apiId: client.apiId,
        apiHash: client.apiHash,
        settings: Api.CodeSettings(),
      }),
    );
    if (!Api.auth.SentCode.is(sent)) {
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram returned an unexpected login response.'),
      );
    }
    state.phoneCodeHash = sent.phoneCodeHash;
    return { isCodeViaApp: Api.auth.SentCodeTypeApp.is(sent.type) };
  });
  const submitCode = Effect.fn('WebTelegramTransport.submitCode')(function* (
    code: string,
  ): Effect.fn.Return<AuthResult, MtprotoError> {
    if (!state.phoneNumber || !state.phoneCodeHash) {
      return yield* Effect.fail(createMtprotoError('protocol', 'Request a login code first.'));
    }
    return yield* Effect.gen(function* () {
      const result = yield* (yield* getClient).invoke(
        Api.auth.SignIn({
          phoneNumber: state.phoneNumber,
          phoneCodeHash: state.phoneCodeHash,
          phoneCode: code.trim(),
        }),
      );
      if (Api.auth.AuthorizationSignUpRequired.is(result)) return 'sign-up-required' as const;
      return 'authorized' as const;
    }).pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          if (telegramRpcErrorMessage(error) === 'SESSION_PASSWORD_NEEDED') {
            return 'password-required' as const;
          }
          return yield* Effect.fail(
            isMtprotoError(error)
              ? error
              : createMtprotoError('protocol', 'Telegram operation failed.', { cause: error }),
          );
        }),
      ),
    );
  });
  const submitPassword = Effect.fn('WebTelegramTransport.submitPassword')(function* (
    password: string,
  ) {
    const client = yield* getClient;
    const passwordState = yield* client.invoke(Api.account.GetPassword());
    if (
      !Api.PasswordKdfAlgoSHA256SHA256PBKDF2HMACSHA512iter100000SHA256ModPow.is(
        passwordState.currentAlgo,
      )
    ) {
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram returned an unsupported password algorithm.'),
      );
    }
    const proof = yield* provideRuntime(
      computePasswordSrpCheck(
        {
          currentAlgo: passwordState.currentAlgo,
          srpB: passwordState.srpB,
          srpId: passwordState.srpId,
        },
        password,
      ),
    );
    yield* client.invoke(
      Api.auth.CheckPassword({
        password: Api.InputCheckPasswordSRP({ srpId: proof.srpId, A: proof.A, M1: proof.M1 }),
      }),
    );
  });
  const getCurrentState = Effect.fn('WebTelegramTransport.getCurrentState')(function* () {
    return mapCursor(yield* (yield* getClient).invoke(Api.updates.GetState()));
  });
  const getDifference = Effect.fn('WebTelegramTransport.getDifference')(function* (
    cursor: SyncCursor,
    totalLimit: number,
  ): Effect.fn.Return<DifferenceResult, MtprotoError> {
    const updates: TransportUpdate[] = [];
    let current = cursor;

    for (;;) {
      const result = yield* (yield* getClient).invoke(
        Api.updates.GetDifference({
          pts: current.pts,
          ptsLimit: totalLimit,
          ptsTotalLimit: totalLimit,
          date: current.date,
          qts: current.qts,
          qtsLimit: totalLimit,
        }),
      );

      if (Api.updates.DifferenceTooLong.is(result)) {
        return { type: 'too-long', cursor: yield* getCurrentState() };
      }
      if (Api.updates.DifferenceEmpty.is(result)) {
        return {
          type: 'complete',
          cursor: { ...current, date: result.date, seq: result.seq },
          updates,
        };
      }

      rememberEntities(result.users, result.chats);

      for (const update of result.otherUpdates) {
        if (Api.UpdateMessageID.is(update)) updates.push(...mapUpdate(update));
      }
      for (const message of result.newMessages) {
        const mapped = mapMessage(message);
        if (mapped) {
          updates.push({ type: 'new-message', pts: current.pts, ptsCount: 0, message: mapped });
        }
      }
      for (const update of result.otherUpdates) {
        if (!Api.UpdateMessageID.is(update)) updates.push(...mapUpdate(update));
      }

      if (updates.length > totalLimit) {
        return { type: 'too-long', cursor: yield* getCurrentState() };
      }

      if (Api.updates.DifferenceSlice.is(result)) {
        if (updates.length >= totalLimit) {
          return { type: 'too-long', cursor: yield* getCurrentState() };
        }
        current = mapCursor(result.intermediateState);
        continue;
      }
      return { type: 'complete', cursor: mapCursor(result.state), updates };
    }
  });
  const getChannelDifference = Effect.fn('WebTelegramTransport.getChannelDifference')(function* (
    peer: TelegramPeer,
    pts: number,
    totalLimit: number,
  ): Effect.fn.Return<ChannelDifferenceResult, MtprotoError> {
    if (peer.kind !== 'channel')
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Channel recovery requires a channel peer.'),
      );
    const updates: TransportUpdate[] = [];
    let currentPts = pts;

    for (let page = 0; page < 100; page += 1) {
      const remaining = totalLimit - updates.length;
      if (remaining <= 0) return { type: 'too-long', pts: currentPts };
      const result = yield* (yield* getClient).invoke(
        Api.updates.GetChannelDifference({
          force: true,
          channel: inputChannel(peer),
          filter: Api.ChannelMessagesFilterEmpty(),
          pts: currentPts,
          limit: Math.max(1, Math.min(100, remaining)),
        }),
      );

      if (Api.updates.ChannelDifferenceTooLong.is(result)) {
        const nextPts = Api.Dialog.is(result.dialog) ? result.dialog.pts : undefined;
        return { type: 'too-long', pts: nextPts ?? currentPts };
      }
      if (Api.updates.ChannelDifferenceEmpty.is(result)) {
        if (result.final || result.pts === currentPts) {
          return { type: 'complete', pts: result.pts, updates };
        }
        currentPts = result.pts;
        continue;
      }

      rememberEntities(result.users, result.chats);
      for (const update of result.otherUpdates) {
        if (Api.UpdateMessageID.is(update)) updates.push(...mapUpdate(update));
      }
      for (const message of result.newMessages) {
        const mapped = mapMessage(message);
        if (mapped) {
          updates.push({
            type: 'new-message',
            pts: result.pts,
            ptsCount: 0,
            channelScoped: true,
            message: mapped,
          });
        }
      }
      for (const update of result.otherUpdates) {
        if (!Api.UpdateMessageID.is(update)) updates.push(...mapUpdate(update));
      }
      if (updates.length > totalLimit) return { type: 'too-long', pts: result.pts };
      if (result.final || result.pts === currentPts) {
        return { type: 'complete', pts: result.pts, updates };
      }
      currentPts = result.pts;
    }

    return { type: 'too-long', pts: currentPts };
  });
  const getDialogs = Effect.fn('WebTelegramTransport.getDialogs')(function* (limit: number) {
    const pageSize = Math.max(0, Math.min(100, limit));
    if (pageSize === 0) return { dialogs: [] };
    const dialogs = new Map<string, TelegramDialog>();
    const notifySettingsByPeer = new Map<string, Tl.TypePeerNotifySettings>();
    for (const folderId of [0, 1]) {
      let offsetDate = 0;
      let offsetId = 0;
      let offsetPeer: Tl.TypeInputPeer = Api.InputPeerEmpty();
      const seenOffsets = new Set<string>();

      while (true) {
        const result = yield* (yield* getClient).invoke(
          Api.messages.GetDialogs({
            excludePinned: true,
            folderId,
            offsetDate,
            offsetId,
            offsetPeer,
            limit: pageSize,
            hash: 0n,
          }),
        );
        if (Api.messages.DialogsNotModified.is(result)) break;
        rememberEntities(result.users, result.chats);

        const messages = new Map<string, TelegramMessage>();
        for (const message of result.messages) {
          const mapped = mapMessage(message);
          if (mapped) messages.set(`${mapped.peerId}:${mapped.id}`, mapped);
        }
        const entities = entityMap(result.users, result.chats);
        const rawDialogs = result.dialogs.filter(
          (item): item is Tl.Dialog =>
            Api.Dialog.is(item) && (folderId === 1 ? item.folderId === 1 : item.folderId !== 1),
        );
        for (const item of rawDialogs) {
          const dialog = mapDialog(item, entities, messages);
          if (dialog) {
            dialogs.set(dialog.peer.id, dialog);
            notifySettingsByPeer.set(dialog.peer.id, item.notifySettings);
          }
        }
        if (!Api.messages.DialogsSlice.is(result) || result.dialogs.length < pageSize) break;

        const last = rawDialogs.at(-1);
        const peer = last ? mapPeer(last.peer, entities) : undefined;
        if (!last || !peer) break;
        const topMessage = result.messages.find(
          (message): message is Tl.Message | Tl.MessageService =>
            (Api.Message.is(message) || Api.MessageService.is(message)) &&
            message.id === last.topMessage &&
            toPeerId(message.peerId) === peer.id,
        );
        const nextOffset = `${peer.id}:${last.topMessage}:${topMessage?.date ?? 0}`;
        if (seenOffsets.has(nextOffset)) break;
        seenOffsets.add(nextOffset);
        offsetId = last.topMessage;
        offsetDate = topMessage?.date ?? 0;
        offsetPeer = toInputPeer(peer);
      }

      const pinned = yield* (yield* getClient).invoke(Api.messages.GetPinnedDialogs({ folderId }));
      if (Api.messages.PeerDialogs.is(pinned)) {
        rememberEntities(pinned.users, pinned.chats);
        const messages = new Map<string, TelegramMessage>();
        for (const message of pinned.messages) {
          const mapped = mapMessage(message);
          if (mapped) messages.set(`${mapped.peerId}:${mapped.id}`, mapped);
        }
        const entities = entityMap(pinned.users, pinned.chats);
        for (const [pinnedOrder, item] of pinned.dialogs.entries()) {
          if (!Api.Dialog.is(item)) continue;
          const dialog = mapDialog(item, entities, messages);
          if (!dialog) continue;
          const normalized: TelegramDialog = {
            ...dialog,
            archived: folderId === 1,
            pinned: true,
            pinnedOrder,
          };
          dialogs.set(normalized.peer.id, normalized);
          notifySettingsByPeer.set(normalized.peer.id, item.notifySettings);
        }
      }
    }
    yield* waitForOptionalEnrichment(ensureNotifyDefaults());
    return {
      dialogs: [...dialogs.values()].map((dialog) => ({
        ...dialog,
        muted: isMuted(
          notifySettingsByPeer.get(dialog.peer.id),
          dialog.peer,
          state.entities.get(dialog.peer.id),
        ),
      })),
    };
  });
  function peerSearchResult(
    peer: TelegramPeer,
    entity: Tl.TypeUser | Tl.TypeChat | undefined,
  ): TelegramPeerSearchResult {
    const title = entityTitle(entity) || peer.id;
    const photo = Api.User.is(entity)
      ? Api.UserProfilePhoto.is(entity.photo)
        ? entity.photo
        : undefined
      : Api.Chat.is(entity) || Api.Channel.is(entity)
        ? Api.ChatPhoto.is(entity.photo)
          ? entity.photo
          : undefined
        : undefined;
    return {
      peer,
      category: Api.User.is(entity)
        ? entity.bot
          ? 'bot'
          : 'user'
        : Api.Channel.is(entity) && entity.broadcast
          ? 'channel'
          : 'group',
      title,
      initials: initials(title),
      color: peerColor(peer.id, entity),
      username: entityUsername(entity),
      bot: Api.User.is(entity) && Boolean(entity.bot),
      isContact: Api.User.is(entity) && Boolean(entity.contact),
      hasAvatar: Boolean(photo),
      avatarId: photo?.photoId.toString(),
      permissions: mapDialogPermissions(peer, entity),
    };
  }
  const resolveUsername = Effect.fn('WebTelegramTransport.resolveUsername')(function* (
    username: string,
  ) {
    const result = yield* (yield* getClient).invoke(Api.contacts.ResolveUsername({ username }));
    rememberEntities(result.users, result.chats);
    const peer = mapPeer(result.peer, state.entities);
    return peer ? peerSearchResult(peer, state.entities.get(peer.id)) : undefined;
  });
  const getDiscussion = Effect.fn('WebTelegramTransport.getDiscussion')(function* (
    peer: TelegramPeer,
    messageId: number,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.GetDiscussionMessage({ peer: toInputPeer(peer), msgId: messageId }),
    );
    rememberEntities(result.users, result.chats);
    // Albums can contribute several forwarded messages. The oldest is the thread root.
    const roots = result.messages
      .map(mapMessage)
      .filter(
        (message): message is TelegramMessage => Boolean(message) && message?.peerId !== peer.id,
      );
    const root = roots.sort((a, b) => a.id - b.id)[0];
    return root?.peer ? { peer: root.peer, root, unreadCount: result.unreadCount } : undefined;
  });
  const getReplies = Effect.fn('WebTelegramTransport.getReplies')(function* (
    peer: TelegramPeer,
    rootId: number,
    limit: number,
    beforeMessageId?: number,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.GetReplies({
        peer: toInputPeer(peer),
        msgId: rootId,
        offsetId: beforeMessageId ?? 0,
        offsetDate: 0,
        addOffset: 0,
        limit: limit + 1,
        maxId: 0,
        minId: 0,
        hash: 0n,
      }),
    );
    if (Api.messages.MessagesNotModified.is(result)) return { messages: [], hasOlder: false };
    rememberEntities(result.users, result.chats);
    const raw = result.messages.slice(0, limit);
    return {
      messages: raw
        .map(mapMessage)
        .filter((message): message is TelegramMessage => Boolean(message)),
      hasOlder: result.messages.length > limit,
      nextBeforeMessageId: raw.length ? Math.min(...raw.map((message) => message.id)) : undefined,
    };
  });
  const searchPeers = Effect.fn('WebTelegramTransport.searchPeers')(function* (
    query: string,
    limit: number = 50,
  ) {
    const term = query.trim();
    if (!term || limit <= 0) return [];
    const result = yield* (yield* getClient).invoke(
      Api.contacts.Search({ q: term, limit, broadcasts: true, bots: true }),
    );
    rememberEntities(result.users, result.chats);
    const entities = entityMap(result.users, result.chats);
    const found: TelegramPeerSearchResult[] = [];
    const seen = new Set<string>();
    for (const candidate of [...result.myResults, ...result.results]) {
      const peer = mapPeer(candidate, entities);
      if (!peer || seen.has(peer.id)) continue;
      const entity = entities.get(peer.id);
      seen.add(peer.id);
      found.push(peerSearchResult(peer, entity));
      if (found.length >= limit) break;
    }
    return found;
  });
  const savedMessages = savedMessagesMethods({
    client: getClient,
    inputPeer: toInputPeer,
    peer: (peer) => mapPeer(peer, state.entities),
    person: (peer) => peerSearchResult(peer, state.entities.get(peer.id)),
    remember: rememberEntities,
    message: mapMessage,
  });
  const participants = chatParticipantMethods({
    client: getClient,
    inputPeer: toInputPeer,
    inputChannel,
    inputUser,
    remember: rememberEntities,
    person: (id) => peerSearchResult(peerFromId(id, state.entities), state.entities.get(id)),
  });
  const adminLog = adminLogMethods({
    client: getClient,
    inputChannel,
    inputUser,
    remember: rememberEntities,
    person: (id) => peerSearchResult(peerFromId(id, state.entities), state.entities.get(id)),
  });
  const management = chatManagementMethods({
    client: getClient,
    inputPeer: toInputPeer,
    inputChannel,
    remember: rememberEntities,
  });
  const getChatManagement = Effect.fn('WebTelegramTransport.chatManagement')(function* (
    peer: TelegramPeer,
  ) {
    const settings = yield* management.getChatManagement(peer);
    rememberBounded(state.migrationSources, peer.id, settings.migratedFrom, MAX_ENTITY_ENTRIES);
    return settings;
  });
  const migrationSource = Effect.fn('WebTelegramTransport.migrationSource')(function* (
    peer: TelegramPeer,
  ) {
    if (peer.kind !== 'channel') return undefined;
    if (state.migrationSources.has(peer.id)) return state.migrationSources.get(peer.id);
    const entity = state.entities.get(peer.id);
    if (Api.Channel.is(entity) && entity.broadcast) return undefined;
    return (yield* getChatManagement(peer)).migratedFrom;
  });
  const getJoinRequests = Effect.fn('WebTelegramTransport.getJoinRequests')(function* (
    peer: TelegramPeer,
    query: string = '',
    offset?: JoinRequestOffset,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.GetChatInviteImporters({
        peer: toInputPeer(peer),
        requested: true,
        ...(query.trim() ? { q: query.trim() } : {}),
        offsetDate: offset?.date ?? 0,
        offsetUser: offset ? inputUser(offset.user) : Api.InputUserEmpty({}),
        limit: 50,
      }),
    );
    rememberEntities(result.users, []);
    const people = result.importers.map((importer) => {
      const peer = peerFromId(`u:${importer.userId}`, state.entities);
      const person = peerSearchResult(peer, state.entities.get(peer.id));
      return { ...person, date: importer.date, about: importer.about ?? '' };
    });
    const last = result.importers.at(-1);
    return {
      people,
      count: result.count,
      nextOffset:
        last && result.importers.length === 50
          ? { date: last.date, user: peerFromId(`u:${last.userId}`, state.entities) }
          : undefined,
    };
  });
  const resolveJoinRequest = Effect.fn('WebTelegramTransport.resolveJoinRequest')(function* (
    peer: TelegramPeer,
    user: TelegramPeer,
    approved: boolean,
  ) {
    const updates = yield* (yield* getClient).invoke(
      Api.messages.HideChatJoinRequest({
        peer: toInputPeer(peer),
        userId: inputUser(user),
        ...(approved ? { approved: true } : {}),
      }),
    );
    return { updateBatches: toUpdateBatches(updates) };
  });
  const resolveAllJoinRequests = Effect.fn('WebTelegramTransport.resolveAllJoinRequests')(
    function* (peer: TelegramPeer, approved: boolean) {
      const updates = yield* (yield* getClient).invoke(
        Api.messages.HideAllChatJoinRequests({
          peer: toInputPeer(peer),
          ...(approved ? { approved: true } : {}),
        }),
      );
      return { updateBatches: toUpdateBatches(updates) };
    },
  );
  const checkChatInvite = Effect.fn('WebTelegramTransport.checkChatInvite')(function* (
    hash: string,
  ): Effect.fn.Return<ChatInvitePreview, MtprotoError> {
    const result = yield* (yield* getClient).invoke(Api.messages.CheckChatInvite({ hash }));
    if (Api.ChatInvite.is(result)) {
      rememberEntities(result.participants ?? [], []);
      return {
        title: result.title,
        about: result.about ?? '',
        participantsCount: result.participantsCount,
        broadcast: Boolean(result.broadcast),
        requestNeeded: Boolean(result.requestNeeded),
        alreadyJoined: false,
        paid: Boolean(result.subscriptionPricing),
      };
    }
    const chat = result.chat;
    rememberEntities([], [chat]);
    const peer =
      Api.Chat.is(chat) || Api.ChatForbidden.is(chat)
        ? peerFromId(`g:${chat.id}`, state.entities)
        : Api.Channel.is(chat) || Api.ChannelForbidden.is(chat)
          ? peerFromId(`c:${chat.id}`, state.entities)
          : undefined;
    return {
      title: 'title' in chat ? chat.title : 'Chat',
      about: '',
      participantsCount: 'participantsCount' in chat ? (chat.participantsCount ?? 0) : 0,
      broadcast: 'broadcast' in chat && Boolean(chat.broadcast),
      requestNeeded: false,
      alreadyJoined: Api.ChatInviteAlready.is(result),
      paid: false,
      peer,
    };
  });
  const joinChatInvite = Effect.fn('WebTelegramTransport.joinChatInvite')(function* (hash: string) {
    const result = yield* (yield* getClient).invoke(Api.messages.ImportChatInvite({ hash })).pipe(
      Effect.catch((error) => {
        if (telegramRpcErrorMessage(error) === 'INVITE_REQUEST_SENT')
          return Effect.succeed(undefined);
        return Effect.fail(error);
      }),
    );
    if (!result) return { status: 'requested' as const };
    if (!Api.messages.ChatInviteJoinResultOk.is(result))
      return yield* Effect.fail(
        createMtprotoError(
          'rpc',
          'This invitation requires a bot verification step. Open the invitation in Telegram to complete it.',
        ),
      );
    const updates = result.updates;
    if (!Api.Updates.is(updates) && !Api.UpdatesCombined.is(updates))
      return yield* Effect.fail(
        createMtprotoError(
          'protocol',
          'Telegram did not return the joined chat. Check your chat list before trying again.',
        ),
      );
    rememberEntities(updates.users, updates.chats);
    const chat = updates.chats.find((chat) => Api.Chat.is(chat) || Api.Channel.is(chat));
    const peer =
      chat && (Api.Chat.is(chat) || Api.Channel.is(chat))
        ? peerFromId(`${Api.Chat.is(chat) ? 'g' : 'c'}:${chat.id}`, state.entities)
        : undefined;
    return { status: 'joined' as const, peer, updateBatches: toUpdateBatches(updates) };
  });
  const createChat = Effect.fn('WebTelegramTransport.createChat')(function* (
    request: CreateChatRequest,
  ) {
    const client = yield* getClient;
    const result =
      request.kind === 'group'
        ? yield* client.invoke(
            Api.messages.CreateChat({ title: request.title, users: request.users.map(inputUser) }),
          )
        : yield* client.invoke(
            Api.channels.CreateChannel({
              title: request.title,
              about: request.about ?? '',
              broadcast: true,
            }),
          );
    const invited = Api.messages.InvitedUsers.is(result) ? result : undefined;
    const updates = invited ? invited.updates : (result as Tl.TypeUpdates);
    if (!Api.Updates.is(updates) && !Api.UpdatesCombined.is(updates))
      return yield* Effect.fail(
        createMtprotoError(
          'protocol',
          'Telegram created the chat without returning its details. Check your chat list before trying again.',
        ),
      );
    rememberEntities(updates.users, updates.chats);
    const chat = updates.chats.find((chat) =>
      request.kind === 'group' ? Api.Chat.is(chat) : Api.Channel.is(chat),
    );
    if (!chat || (!Api.Chat.is(chat) && !Api.Channel.is(chat)))
      return yield* Effect.fail(
        createMtprotoError(
          'protocol',
          'The created chat was not included in the Telegram response.',
        ),
      );
    const peer = peerFromId(`${Api.Chat.is(chat) ? 'g' : 'c'}:${chat.id}`, state.entities);
    return {
      peer,
      missingUserIds: invited?.missingInvitees.map((user) => `u:${user.userId}`) ?? [],
      updateBatches: toUpdateBatches(updates),
    };
  });
  const getDialog = Effect.fn('WebTelegramTransport.getDialog')(function* (peer: TelegramPeer) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.GetPeerDialogs({ peers: [Api.InputDialogPeer({ peer: toInputPeer(peer) })] }),
    );
    rememberEntities(result.users, result.chats);
    yield* waitForStoryHydration(ensureStories(result.messages));
    const messages = new Map<string, TelegramMessage>();
    for (const message of result.messages) {
      const mapped = mapMessage(message);
      if (mapped) messages.set(`${mapped.peerId}:${mapped.id}`, mapped);
    }
    const entities = entityMap(result.users, result.chats);
    const item = result.dialogs.find(
      (candidate): candidate is Tl.Dialog =>
        Api.Dialog.is(candidate) && toPeerId(candidate.peer) === peer.id,
    );
    yield* waitForOptionalEnrichment(ensureNotifyDefaults());
    return item ? mapDialog(item, entities, messages) : undefined;
  });
  const getHistory = Effect.fn('WebTelegramTransport.getHistory')(function* (
    peer: TelegramPeer,
    limit: number,
    beforeMessageId?: number,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.GetHistory({
        peer: toInputPeer(peer),
        offsetId: beforeMessageId ?? 0,
        offsetDate: 0,
        addOffset: 0,
        limit: limit + 1,
        maxId: 0,
        minId: 0,
        hash: 0n,
      }),
    );
    if (Api.messages.MessagesNotModified.is(result)) {
      return { messages: [], hasOlder: false };
    }
    rememberEntities(result.users, result.chats);
    const rawMessages = result.messages;
    const displayedRawMessages = rawMessages.slice(0, limit);
    yield* Effect.all(
      [
        waitForOptionalEnrichment(
          ensureChannelSenderRoles(
            peer,
            displayedRawMessages.flatMap((message) => {
              const senderId = 'fromId' in message ? toPeerId(message.fromId) : undefined;
              return senderId ? [senderId] : [];
            }),
          ),
        ),
        waitForStoryHydration(ensureStories(displayedRawMessages)),
      ],
      { concurrency: 'unbounded' },
    );
    const messages = displayedRawMessages
      .map((message) => mapMessage(message))
      .filter((message): message is TelegramMessage => Boolean(message));
    const ids = displayedRawMessages.flatMap((message) => ('id' in message ? [message.id] : []));
    return {
      messages,
      ...(Api.messages.ChannelMessages.is(result) ? { channelPts: result.pts } : {}),
      hasOlder: rawMessages.length > limit,
      nextBeforeMessageId: ids.length > 0 ? Math.min(...ids) : beforeMessageId,
    };
  });
  const getHistoryAround = Effect.fn('WebTelegramTransport.getHistoryAround')(function* (
    peer: TelegramPeer,
    messageId: number,
    limit: number,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.GetHistory({
        peer: toInputPeer(peer),
        offsetId: messageId,
        offsetDate: 0,
        addOffset: -Math.floor(limit / 2),
        limit,
        maxId: 0,
        minId: 0,
        hash: 0n,
      }),
    );
    if (Api.messages.MessagesNotModified.is(result)) return { messages: [] };
    rememberEntities(result.users, result.chats);
    yield* Effect.all(
      [
        waitForOptionalEnrichment(
          ensureChannelSenderRoles(
            peer,
            result.messages.flatMap((message) => {
              const senderId = 'fromId' in message ? toPeerId(message.fromId) : undefined;
              return senderId ? [senderId] : [];
            }),
          ),
        ),
        waitForStoryHydration(ensureStories(result.messages)),
      ],
      { concurrency: 'unbounded' },
    );
    return {
      messages: result.messages
        .map((candidate) => mapMessage(candidate))
        .filter((candidate): candidate is TelegramMessage => Boolean(candidate)),
      ...(Api.messages.ChannelMessages.is(result) ? { channelPts: result.pts } : {}),
    };
  });
  const getUnreadNotifications = Effect.fn('WebTelegramTransport.getUnreadNotifications')(
    function* (peer: TelegramPeer, kind: 'mention' | 'reaction') {
      const args = {
        peer: toInputPeer(peer),
        offsetId: 0,
        addOffset: 0,
        limit: 100,
        maxId: 0,
        minId: 0,
      };
      const result = yield* (yield* getClient).invoke(
        kind === 'mention'
          ? Api.messages.GetUnreadMentions(args)
          : Api.messages.GetUnreadReactions(args),
      );
      if (Api.messages.MessagesNotModified.is(result)) return { messages: [], count: 0 };
      rememberEntities(result.users, result.chats);
      return {
        messages: result.messages
          .map(mapMessage)
          .filter((message): message is TelegramMessage => Boolean(message))
          .map((message) => ({
            ...message,
            [kind === 'mention' ? 'unreadMention' : 'unreadReaction']: true,
          })),
        count: 'count' in result ? result.count : result.messages.length,
      };
    },
  );
  const readAllNotifications = Effect.fn('WebTelegramTransport.readAllNotifications')(function* (
    peer: TelegramPeer,
    kind: 'mention' | 'reaction',
  ) {
    const updateBatches: TransportUpdateBatch[] = [];
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const result = yield* (yield* getClient).invoke(
        kind === 'mention'
          ? Api.messages.ReadMentions({ peer: toInputPeer(peer) })
          : Api.messages.ReadReactions({ peer: toInputPeer(peer) }),
      );
      updateBatches.push({
        updates: [{ type: 'pts-advanced', pts: result.pts, ptsCount: result.ptsCount }],
      });
      if (result.offset <= 0) return { updateBatches };
    }
    return yield* Effect.fail(
      createMtprotoError('protocol', 'Telegram did not finish marking notifications as read.'),
    );
  });
  const readHistory = Effect.fn('WebTelegramTransport.readHistory')(function* (
    peer: TelegramPeer,
    maxMessageId: number,
  ): Effect.fn.Return<TransportMutationResult, MtprotoError> {
    if (peer.kind === 'channel') {
      yield* (yield* getClient).invoke(
        Api.channels.ReadHistory({ channel: inputChannel(peer), maxId: maxMessageId }),
      );
      return {};
    }
    const result = yield* (yield* getClient).invoke(
      Api.messages.ReadHistory({ peer: toInputPeer(peer), maxId: maxMessageId }),
    );
    return {
      updateBatches: [
        {
          updates: [
            {
              type: 'read-history',
              pts: result.pts,
              ptsCount: result.ptsCount,
              peerId: peer.id,
              maxMessageId,
              direction: 'inbox',
            },
          ],
        },
      ],
    };
  });
  const readMessageContents = Effect.fn('WebTelegramTransport.readMessageContents')(function* (
    peer: TelegramPeer,
    messageIds: number[],
  ): Effect.fn.Return<TransportMutationResult, MtprotoError> {
    if (peer.kind === 'channel') {
      yield* (yield* getClient).invoke(
        Api.channels.ReadMessageContents({ channel: inputChannel(peer), id: messageIds }),
      );
      return {};
    }
    const result = yield* (yield* getClient).invoke(
      Api.messages.ReadMessageContents({ id: messageIds }),
    );
    return {
      updateBatches: [
        {
          updates: [
            {
              type: 'read-message-contents',
              peerId: peer.id,
              messageIds,
              pts: result.pts,
              ptsCount: result.ptsCount,
            },
          ],
        },
      ],
    };
  });
  const getReadOutboxMaxId = Effect.fn('WebTelegramTransport.getReadOutboxMaxId')(function* (
    peer: TelegramPeer,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.GetPeerDialogs({ peers: [Api.InputDialogPeer({ peer: toInputPeer(peer) })] }),
    );
    const dialog = result.dialogs.find(
      (candidate): candidate is Tl.Dialog =>
        Api.Dialog.is(candidate) && toPeerId(candidate.peer) === peer.id,
    );
    return dialog?.readOutboxMaxId ?? 0;
  });
  const getSharedMediaCounts = Effect.fn('WebTelegramTransport.getSharedMediaCounts')(function* (
    peer: TelegramPeer,
  ) {
    const filters = sharedMediaFilters();
    const previous = yield* migrationSource(peer);
    const client = yield* getClient;
    const pages = yield* Effect.forEach(previous ? [peer, previous] : [peer], (target) =>
      client.invoke(
        Api.messages.GetSearchCounters({
          peer: toInputPeer(target),
          filters: Object.values(filters),
        }),
      ),
    );
    const counters = pages[0]!.map((counter, index) => ({
      ...counter,
      count: counter.count + (pages[1]?.[index]?.count ?? 0),
    }));
    return {
      photos: counters[0]?.count ?? 0,
      videos: counters[1]?.count ?? 0,
      files: counters[2]?.count ?? 0,
      audio: counters[3]?.count ?? 0,
      links: counters[4]?.count ?? 0,
      voice: counters[5]?.count ?? 0,
      gifs: counters[6]?.count ?? 0,
    };
  });
  const getSharedMedia = Effect.fn('WebTelegramTransport.getSharedMedia')(function* (
    peer: TelegramPeer,
    kind: SharedMediaKind,
    limit: number,
    offset?: TelegramSearchOffset,
  ) {
    return yield* searchMessages('', peer, limit, offset, { kind });
  });
  function sharedMediaFilters() {
    return {
      photos: Api.InputMessagesFilterPhotos(),
      videos: Api.InputMessagesFilterVideo(),
      files: Api.InputMessagesFilterDocument(),
      audio: Api.InputMessagesFilterMusic(),
      links: Api.InputMessagesFilterUrl(),
      voice: Api.InputMessagesFilterRoundVoice(),
      gifs: Api.InputMessagesFilterGif(),
    } satisfies Record<SharedMediaKind, Tl.TypeMessagesFilter>;
  }
  const searchSinglePeer = Effect.fn('WebTelegramTransport.searchSinglePeer')(function* (
    query: string,
    peer?: TelegramPeer,
    limit: number = 50,
    offset?: TelegramSearchOffset,
    filters?: TelegramSearchFilters,
  ) {
    const result = peer
      ? yield* (yield* getClient).invoke(
          Api.messages.Search({
            peer: toInputPeer(peer),
            ...(filters?.savedPeer ? { savedPeerId: toInputPeer(filters.savedPeer) } : {}),
            ...(filters?.savedReactions?.length
              ? { savedReaction: filters.savedReactions.map(savedReaction) }
              : {}),
            ...(filters?.fromPeer ? { fromId: toInputPeer(filters.fromPeer) } : {}),
            ...(filters?.topicId !== undefined ? { topMsgId: filters.topicId } : {}),
            q: query,
            filter: filters?.kind
              ? sharedMediaFilters()[filters.kind]
              : Api.InputMessagesFilterEmpty(),
            minDate: filters?.minDate ?? 0,
            maxDate: filters?.maxDate ?? 0,
            offsetId: offset?.messageId ?? 0,
            addOffset: 0,
            limit,
            maxId: 0,
            minId: 0,
            hash: 0n,
          }),
        )
      : yield* (yield* getClient).invoke(
          Api.messages.SearchGlobal({
            ...(filters?.chatType === 'users' ? { usersOnly: true } : {}),
            ...(filters?.chatType === 'groups' ? { groupsOnly: true } : {}),
            ...(filters?.chatType === 'channels' ? { broadcastsOnly: true } : {}),
            q: query,
            filter: filters?.kind
              ? sharedMediaFilters()[filters.kind]
              : Api.InputMessagesFilterEmpty(),
            minDate: filters?.minDate ?? 0,
            maxDate: filters?.maxDate ?? 0,
            offsetRate: offset?.rate ?? 0,
            offsetPeer: offset?.peer ? toInputPeer(offset.peer) : Api.InputPeerEmpty(),
            offsetId: offset?.messageId ?? 0,
            limit,
          }),
        );
    if (Api.messages.MessagesNotModified.is(result)) {
      return { messages: [], hasMore: false };
    }
    rememberEntities(result.users, result.chats);
    return mapSearchPage(result, limit, !peer, offset);
  });
  const searchMessages = Effect.fn('WebTelegramTransport.searchMessages')(function* (
    query: string,
    peer?: TelegramPeer,
    limit: number = 50,
    offset?: TelegramSearchOffset,
    filters?: TelegramSearchFilters,
  ) {
    if (
      !peer ||
      (filters?.topicId !== undefined && filters.topicId !== 1) ||
      filters?.savedPeer ||
      filters?.savedReactions?.length
    )
      return yield* searchSinglePeer(query, peer, limit, offset, filters);
    const previous = yield* migrationSource(peer);
    return yield* migratedSearchPage(peer, previous, limit, offset, (target, size, cursor) =>
      searchSinglePeer(
        query,
        target,
        size,
        cursor,
        target.id === previous?.id && filters?.topicId === 1
          ? { ...filters, topicId: undefined }
          : filters,
      ),
    );
  });

  const getPinnedMessages = Effect.fn('WebTelegramTransport.getPinnedMessages')(function* (
    peer: TelegramPeer,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.Search({
        peer: toInputPeer(peer),
        q: '',
        filter: Api.InputMessagesFilterPinned(),
        minDate: 0,
        maxDate: 0,
        offsetId: 0,
        addOffset: 0,
        limit: 50,
        maxId: 0,
        minId: 0,
        hash: 0n,
      }),
    );
    if (Api.messages.MessagesNotModified.is(result)) return [];
    rememberEntities(result.users, result.chats);
    return result.messages
      .map((message) => mapMessage(message))
      .filter((message): message is TelegramMessage => Boolean(message));
  });
  const setUnreadMark = Effect.fn('WebTelegramTransport.setUnreadMark')(function* (
    peer: TelegramPeer,
    unread: boolean,
  ) {
    yield* (yield* getClient).invoke(
      Api.messages.MarkDialogUnread({
        peer: Api.InputDialogPeer({ peer: toInputPeer(peer) }),
        ...(unread ? { unread: true as const } : {}),
      }),
    );
  });
  const setMuted = Effect.fn('WebTelegramTransport.setMuted')(function* (
    peer: TelegramPeer,
    muted: boolean,
  ) {
    yield* (yield* getClient).invoke(
      Api.account.UpdateNotifySettings({
        peer: Api.InputNotifyPeer({ peer: toInputPeer(peer) }),
        settings: Api.InputPeerNotifySettings({ muteUntil: muted ? 2_147_483_647 : 0 }),
      }),
    );
  });
  const getUserDetails = Effect.fn('WebTelegramTransport.getUserDetails')(function* (
    peer: TelegramPeer,
  ) {
    if (peer.kind !== 'user')
      return yield* Effect.fail(
        createMtprotoError('protocol', 'User details require a user peer.'),
      );
    const result = yield* (yield* getClient).invoke(Api.users.GetFullUser({ id: inputUser(peer) }));
    rememberEntities(result.users, result.chats);
    const user = result.users.find(
      (candidate): candidate is Tl.User =>
        Api.User.is(candidate) && candidate.id.toString() === peer.id.slice(2),
    );
    const menu = Api.UserFull.is(result.fullUser) ? result.fullUser.botInfo?.menuButton : undefined;
    return {
      ...(Api.BotMenuButton.is(menu) ? { botMenu: { text: menu.text, url: menu.url } } : {}),
      ...(user?.bot ? { botHasMainApp: Boolean(user.botHasMainApp) } : {}),
      firstName: user?.firstName,
      lastName: user?.lastName,
      phone: user?.phone,
      username: entityUsername(user),
      bio: Api.UserFull.is(result.fullUser) ? result.fullUser.about : undefined,
      birthday:
        Api.UserFull.is(result.fullUser) && Api.Birthday.is(result.fullUser.birthday)
          ? {
              day: result.fullUser.birthday.day,
              month: result.fullUser.birthday.month,
              ...(result.fullUser.birthday.year ? { year: result.fullUser.birthday.year } : {}),
            }
          : undefined,
      isContact: Boolean(user?.contact),
      blocked: Api.UserFull.is(result.fullUser) && Boolean(result.fullUser.blocked),
    };
  });
  const updateContact = Effect.fn('WebTelegramTransport.updateContact')(function* (
    peer: TelegramPeer,
    firstName: string,
    lastName: string,
    phone: string,
  ) {
    if (peer.kind !== 'user')
      return yield* Effect.fail(createMtprotoError('protocol', 'Only users can be contacts.'));
    yield* (yield* getClient).invoke(
      Api.contacts.AddContact({ id: inputUser(peer), firstName, lastName, phone }),
    );
  });
  const deleteContact = Effect.fn('WebTelegramTransport.deleteContact')(function* (
    peer: TelegramPeer,
  ) {
    if (peer.kind !== 'user')
      return yield* Effect.fail(createMtprotoError('protocol', 'Only users can be contacts.'));
    yield* (yield* getClient).invoke(Api.contacts.DeleteContacts({ id: [inputUser(peer)] }));
  });
  const getGroupMembers = Effect.fn('WebTelegramTransport.getGroupMembers')(function* (
    peer: TelegramPeer,
    limit: number = 50,
    offset: number = 0,
    query?: string,
  ) {
    if (peer.kind === 'user') return { members: [], totalCount: 0, hasMore: false };
    if (peer.kind === 'channel') {
      const result = yield* (yield* getClient).invoke(
        Api.channels.GetParticipants({
          channel: inputChannel(peer),
          filter:
            query === undefined
              ? Api.ChannelParticipantsRecent()
              : Api.ChannelParticipantsSearch({ q: query.trim() }),
          offset,
          limit,
          hash: 0n,
        }),
      );
      if (!Api.channels.ChannelParticipants.is(result)) {
        return { members: [], totalCount: 0, hasMore: false };
      }
      rememberEntities(result.users, result.chats);
      const users = new Map(result.users.map((user) => [user.id.toString(), user] as const));
      const members = result.participants.flatMap((participant) => {
        const user = 'userId' in participant ? users.get(participant.userId.toString()) : undefined;
        if (!Api.User.is(user)) return [];
        const role = Api.ChannelParticipantCreator.is(participant)
          ? { role: participant.rank?.trim() || 'owner', roleKind: 'owner' as const }
          : Api.ChannelParticipantAdmin.is(participant)
            ? { role: participant.rank?.trim() || 'admin', roleKind: 'admin' as const }
            : {};
        return [mapGroupMember(user, role)];
      });
      const nextOffset = offset + result.participants.length;
      return {
        members,
        totalCount: result.count,
        hasMore: result.participants.length > 0 && nextOffset < result.count,
        ...(result.participants.length > 0 && nextOffset < result.count ? { nextOffset } : {}),
      } satisfies TelegramGroupMemberPage;
    }
    const result = yield* (yield* getClient).invoke(
      Api.messages.GetFullChat({ chatId: BigInt(peer.id.slice(2)) }),
    );
    rememberEntities(result.users, result.chats);
    const participants =
      Api.ChatFull.is(result.fullChat) && Api.ChatParticipants.is(result.fullChat.participants)
        ? result.fullChat.participants.participants
        : [];
    const users = new Map(result.users.map((user) => [user.id.toString(), user] as const));
    const allMembers = participants.flatMap((participant) => {
      const user = users.get(participant.userId.toString());
      if (!Api.User.is(user)) return [];
      const role = Api.ChatParticipantCreator.is(participant)
        ? { role: participant.rank?.trim() || 'owner', roleKind: 'owner' as const }
        : Api.ChatParticipantAdmin.is(participant)
          ? { role: participant.rank?.trim() || 'admin', roleKind: 'admin' as const }
          : {};
      return [mapGroupMember(user, role)];
    });
    const term = query?.trim().toLocaleLowerCase().replace(/^@/, '') ?? '';
    const matching = term
      ? allMembers.filter((member) =>
          `${member.title} ${member.username ?? ''}`.toLocaleLowerCase().includes(term),
        )
      : allMembers;
    const members = matching.slice(offset, offset + limit);
    const totalCount = matching.length;
    const nextOffset = offset + members.length;
    return {
      members,
      totalCount,
      hasMore: nextOffset < totalCount,
      ...(nextOffset < totalCount ? { nextOffset } : {}),
    } satisfies TelegramGroupMemberPage;
  });
  const setBlocked = Effect.fn('WebTelegramTransport.setBlocked')(function* (
    peer: TelegramPeer,
    blocked: boolean,
  ) {
    if (peer.kind !== 'user')
      return yield* Effect.fail(createMtprotoError('protocol', 'Only users can be blocked.'));
    const request = blocked
      ? Api.contacts.Block({ id: toInputPeer(peer) })
      : Api.contacts.Unblock({ id: toInputPeer(peer) });
    yield* (yield* getClient).invoke(request);
  });
  const setPinnedDialog = Effect.fn('WebTelegramTransport.setPinnedDialog')(function* (
    peer: TelegramPeer,
    pinned: boolean,
  ) {
    yield* (yield* getClient).invoke(
      Api.messages.ToggleDialogPin({
        peer: Api.InputDialogPeer({ peer: toInputPeer(peer) }),
        ...(pinned ? { pinned: true as const } : {}),
      }),
    );
  });
  const setArchived = Effect.fn('WebTelegramTransport.setArchived')(function* (
    peer: TelegramPeer,
    archived: boolean,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.folders.EditPeerFolders({
        folderPeers: [Api.InputFolderPeer({ peer: toInputPeer(peer), folderId: archived ? 1 : 0 })],
      }),
    );
    return { updateBatches: toUpdateBatches(result) };
  });
  const deleteDialog = Effect.fn('WebTelegramTransport.deleteDialog')(function* (
    peer: TelegramPeer,
    action: TelegramDeleteDialogAction = peer.kind === 'user'
      ? 'clear-for-me'
      : peer.kind === 'channel'
        ? 'leave'
        : 'leave',
  ) {
    if (peer.kind === 'channel') {
      if (action !== 'leave' && action !== 'delete-channel') {
        return yield* Effect.fail(
          createMtprotoError('protocol', 'Unsupported channel deletion action.'),
        );
      }
      if (action === 'delete-channel') {
        const result = yield* (yield* getClient).invoke(
          Api.channels.DeleteChannel({ channel: inputChannel(peer) }),
        );
        return { updateBatches: toUpdateBatches(result) };
      }
      const result = yield* (yield* getClient).invoke(
        Api.channels.LeaveChannel({ channel: inputChannel(peer) }),
      );
      return { updateBatches: toUpdateBatches(result) };
    }
    if (peer.kind === 'group') {
      if (action !== 'leave' && action !== 'delete-chat') {
        return yield* Effect.fail(
          createMtprotoError('protocol', 'Unsupported group deletion action.'),
        );
      }
      if (action === 'delete-chat') {
        const updateBatches: TransportUpdateBatch[] = [];
        for (let attempt = 0; attempt < 100; attempt += 1) {
          const history = yield* (yield* getClient).invoke(
            Api.messages.DeleteHistory({ revoke: true, peer: toInputPeer(peer), maxId: 0 }),
          );
          updateBatches.push({
            updates: [{ type: 'pts-advanced', pts: history.pts, ptsCount: history.ptsCount }],
          });
          if (history.offset <= 0) break;
          if (attempt === 99) {
            return yield* Effect.fail(
              createMtprotoError('protocol', 'Telegram did not finish deleting the group history.'),
            );
          }
        }
        yield* (yield* getClient).invoke(
          Api.messages.DeleteChat({ chatId: BigInt(peer.id.slice(2)) }),
        );
        return { updateBatches };
      }
      const updateBatches: TransportUpdateBatch[] = [];
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const history = yield* (yield* getClient).invoke(
          Api.messages.DeleteHistory({ justClear: true, peer: toInputPeer(peer), maxId: 0 }),
        );
        updateBatches.push({
          updates: [{ type: 'pts-advanced', pts: history.pts, ptsCount: history.ptsCount }],
        });
        if (history.offset <= 0) break;
        if (attempt === 99) {
          return yield* Effect.fail(
            createMtprotoError('protocol', 'Telegram did not finish clearing the group history.'),
          );
        }
      }
      const result = yield* (yield* getClient).invoke(
        Api.messages.DeleteChatUser({
          chatId: BigInt(peer.id.slice(2)),
          userId: Api.InputUserSelf(),
        }),
      );
      return { updateBatches: [...updateBatches, ...toUpdateBatches(result)] };
    }
    if (action !== 'clear-for-me' && action !== 'delete-for-everyone') {
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Unsupported private-chat deletion action.'),
      );
    }
    const updateBatches: TransportUpdateBatch[] = [];
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const result = yield* (yield* getClient).invoke(
        Api.messages.DeleteHistory({
          peer: toInputPeer(peer),
          maxId: 0,
          ...(action === 'clear-for-me' ? { justClear: true as const } : { revoke: true as const }),
        }),
      );
      updateBatches.push({
        updates: [{ type: 'pts-advanced', pts: result.pts, ptsCount: result.ptsCount }],
      });
      if (result.offset <= 0) return { updateBatches };
    }
    return yield* Effect.fail(
      createMtprotoError('protocol', 'Telegram did not finish deleting the chat history.'),
    );
  });
  const setPinnedMessage = Effect.fn('WebTelegramTransport.setPinnedMessage')(function* (
    peer: TelegramPeer,
    messageId: number,
    pinned: boolean,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.UpdatePinnedMessage({
        peer: toInputPeer(peer),
        id: messageId,
        silent: true,
        ...(pinned ? {} : { unpin: true as const }),
      }),
    );
    return { updateBatches: toUpdateBatches(result) };
  });
  const queryWidget = Effect.fn('WebTelegramTransport.queryWidget')(function* (
    peer: TelegramPeer,
    messageId: number,
    data: string,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.GetBotWidgetQueryAnswer({
        peer: toInputPeer(peer),
        msgId: messageId,
        queryType: Api.WidgetQueryTypeData({}),
        data: new TextEncoder().encode(data),
      }),
    );
    return result.result;
  });
  const stopLiveDraft = Effect.fn('WebTelegramTransport.stopLiveDraft')(function* (
    peer: TelegramPeer,
    randomId: string,
    topicId?: number,
  ) {
    yield* (yield* getClient).invoke(
      Api.messages.SetTyping({
        peer: toInputPeer(peer),
        ...(topicId !== undefined ? { topMsgId: topicId } : {}),
        action: Api.SendMessageStopDraftAction({ randomId: BigInt(randomId) }),
      }),
    );
  });
  const setTyping = Effect.fn('WebTelegramTransport.setTyping')(function* (
    peer: TelegramPeer,
    kind?: TelegramActivityKind,
    topicId?: number,
  ) {
    const action = !kind
      ? Api.SendMessageCancelAction()
      : kind === 'uploading'
        ? Api.SendMessageUploadDocumentAction({ progress: 0 })
        : kind === 'recording'
          ? Api.SendMessageRecordAudioAction()
          : kind === 'choosing-sticker'
            ? Api.SendMessageChooseStickerAction()
            : Api.SendMessageTypingAction();
    yield* (yield* getClient).invoke(
      Api.messages.SetTyping({
        peer: toInputPeer(peer),
        action,
        ...(topicId && { topMsgId: topicId }),
      }),
    );
  });
  const sendText = Effect.fn('WebTelegramTransport.sendText')(function* (
    peer: TelegramPeer,
    text: string,
    randomId: string,
    reply?: TelegramReplyTarget,
    formats?: readonly TelegramTextFormat[],
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.SendMessage({
        peer: toInputPeer(peer),
        message: text,
        randomId: telegramLong(randomId),
        ...(reply ? { replyTo: inputReply(reply) } : {}),
        ...(formats?.length ? { entities: inputEntities(formats) } : {}),
      }),
    );
    if (Api.UpdateShortSentMessage.is(result)) {
      return yield* mapShortSentMessage(peer, text, randomId, result, reply, formats);
    }
    const message = messagesFromUpdates(result)
      .map((candidate) => mapMessage(candidate))
      .find((candidate): candidate is TelegramMessage => Boolean(candidate));
    if (message) {
      const sentMessage = { ...message, randomId };
      return { message: sentMessage, updateBatches: toUpdateBatches(result, [sentMessage]) };
    }
    return yield* Effect.fail(
      createMtprotoError('protocol', 'Telegram accepted the send but returned no message.'),
    );
  });
  const updatePoll = Effect.fn('WebTelegramTransport.updatePoll')(function* (
    peer: TelegramPeer,
    messageId: number,
    poll: TelegramPoll,
    action: TelegramPollAction,
    options: readonly string[],
  ) {
    const client = yield* getClient;
    const result =
      action === 'vote'
        ? yield* client.invoke(
            Api.messages.SendVote({
              peer: toInputPeer(peer),
              msgId: messageId,
              options: options.map(pollOptionBytes),
            }),
          )
        : action === 'refresh'
          ? yield* client.invoke(
              Api.messages.GetPollResults({
                peer: toInputPeer(peer),
                msgId: messageId,
                pollHash: telegramLong(poll.hash),
              }),
            )
          : yield* client.invoke(
              Api.messages.EditMessage({
                peer: toInputPeer(peer),
                id: messageId,
                media: Api.InputMediaPoll({
                  poll: Api.Poll({
                    id: telegramLong(poll.id),
                    hash: telegramLong(poll.hash),
                    closed: true,
                    question: Api.TextWithEntities({ text: poll.question, entities: [] }),
                    answers: poll.answers.map((answer) =>
                      Api.PollAnswer({
                        text: Api.TextWithEntities({ text: answer.text, entities: [] }),
                        option: pollOptionBytes(answer.option),
                      }),
                    ),
                  }),
                }),
              }),
            );
    return { updateBatches: toUpdateBatches(result) };
  });
  const sendPoll = Effect.fn('WebTelegramTransport.sendPoll')(function* (
    peer: TelegramPeer,
    draft: TelegramPollDraft,
    randomId: string,
    reply?: TelegramReplyTarget,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.SendMedia({
        peer: toInputPeer(peer),
        randomId: telegramLong(randomId),
        ...(reply ? { replyTo: inputReply(reply) } : {}),
        message: '',
        media: Api.InputMediaPoll({
          poll: Api.Poll({
            id: 0n,
            hash: 0n,
            question: Api.TextWithEntities({ text: draft.question, entities: [] }),
            answers: draft.answers.map((text, index) =>
              Api.PollAnswer({
                text: Api.TextWithEntities({ text, entities: [] }),
                option: new Uint8Array([index]),
              }),
            ),
            ...(draft.publicVoters ? { publicVoters: true as const } : {}),
            ...(draft.multipleChoice ? { multipleChoice: true as const } : {}),
            ...(draft.quiz ? { quiz: true as const } : {}),
          }),
          ...(draft.quiz && draft.correctAnswer !== undefined
            ? { correctAnswers: [draft.correctAnswer] }
            : {}),
          ...(draft.quiz && draft.solution
            ? { solution: draft.solution, solutionEntities: [] }
            : {}),
        }),
      }),
    );
    return yield* mapOutgoingSendResult(
      result,
      peer,
      randomId,
      'Telegram accepted the poll but returned no message.',
    );
  });
  const sendContact = Effect.fn('WebTelegramTransport.sendContact')(function* (
    peer: TelegramPeer,
    contact: TelegramContact,
    randomId: string,
    reply?: TelegramReplyTarget,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.SendMedia({
        peer: toInputPeer(peer),
        message: '',
        randomId: telegramLong(randomId),
        ...(reply ? { replyTo: inputReply(reply) } : {}),
        media: Api.InputMediaContact({
          phoneNumber: contact.phoneNumber,
          firstName: contact.firstName,
          lastName: contact.lastName,
          vcard: contact.vcard,
        }),
      }),
    );
    if (Api.UpdateShortSentMessage.is(result)) {
      const sent = yield* mapShortSentMessage(peer, '', randomId, result, reply);
      const message = { ...sent.message, contact };
      return { message, updateBatches: toUpdateBatches(result, [message]) };
    }
    return yield* mapOutgoingSendResult(
      result,
      peer,
      randomId,
      'Telegram accepted the contact but returned no message.',
    );
  });
  const sendFile = Effect.fn('WebTelegramTransport.sendFile')(function* (
    peer: TelegramPeer,
    file: File,
    options: SendFileOptions,
  ) {
    const media = yield* uploadInputMedia(
      file,
      options.sendAs,
      options.asSticker,
      options.onProgress,
      options.recording,
    );
    const result = yield* (yield* getClient).invoke(
      Api.messages.SendMedia({
        peer: toInputPeer(peer),
        media,
        message: options.caption,
        randomId: telegramLong(options.randomId),
        ...(options.reply ? { replyTo: inputReply(options.reply) } : {}),
        ...(options.formats?.length ? { entities: inputEntities(options.formats) } : {}),
      }),
    );
    if (Api.UpdateShortSentMessage.is(result)) {
      return yield* mapShortSentMessage(
        peer,
        options.caption,
        options.randomId,
        result,
        options.reply,
        options.formats,
      );
    }
    const message = messagesFromUpdates(result)
      .map((candidate) => mapMessage(candidate))
      .find((candidate): candidate is TelegramMessage => Boolean(candidate));
    if (!message)
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram accepted the upload but returned no message.'),
      );
    const sentMessage = { ...message, randomId: options.randomId };
    return { message: sentMessage, updateBatches: toUpdateBatches(result, [sentMessage]) };
  });
  const sendAlbum = Effect.fn('WebTelegramTransport.sendAlbum')(function* (
    peer: TelegramPeer,
    attachments: SendAlbumAttachment[],
    options: SendAlbumOptions,
  ) {
    if (attachments.length < 2 || attachments.length > 10) {
      return yield* Effect.fail(
        createMtprotoError(
          'protocol',
          'Telegram albums must contain between 2 and 10 attachments.',
        ),
      );
    }
    const inputPeer = toInputPeer(peer);
    const multiMedia: Tl.InputSingleMedia[] = [];
    for (const [index, attachment] of attachments.entries()) {
      const uploadedMedia = yield* uploadInputMedia(
        attachment.file,
        attachment.sendAs,
        false,
        options.onProgress
          ? (progress) => options.onProgress!((index + progress) / attachments.length)
          : undefined,
      );
      const media = yield* uploadAlbumMedia(inputPeer, uploadedMedia);
      multiMedia.push(
        Api.InputSingleMedia({
          media,
          randomId: telegramLong(attachment.randomId),
          message: index === 0 ? options.caption : '',
          ...(index === 0 && options.formats?.length
            ? { entities: inputEntities(options.formats) }
            : {}),
        }),
      );
    }
    const result = yield* (yield* getClient).invoke(
      Api.messages.SendMultiMedia({
        peer: inputPeer,
        multiMedia,
        ...(options.reply ? { replyTo: inputReply(options.reply) } : {}),
      }),
    );
    const messages = messagesFromUpdates(result)
      .map((candidate) => mapMessage(candidate))
      .filter((candidate): candidate is TelegramMessage => candidate?.peerId === peer.id)
      .sort((left, right) => left.id - right.id);
    if (messages.length !== attachments.length) {
      return yield* Effect.fail(
        createMtprotoError(
          'protocol',
          'Telegram accepted the album but returned an incomplete message list.',
        ),
      );
    }
    const sentMessages = messages.map((message, index) => ({
      ...message,
      randomId: attachments[index]!.randomId,
    }));
    return { messages: sentMessages, updateBatches: toUpdateBatches(result, sentMessages) };
  });
  const downloadMedia = Effect.fn('WebTelegramTransport.downloadMedia')(function* (
    message: TelegramMessage,
    options?: TelegramDownloadOptions,
  ) {
    const key = `${message.peerId}:${message.id}`;
    const richMedia = message.media?.cacheKey
      ? state.richMessageMedia.get(key)?.get(message.media.cacheKey)
      : undefined;
    const media =
      richMedia ??
      (options?.preview
        ? (state.linkPreviewPhotos.get(key) ?? state.messageMedia.get(key))
        : (state.messageMedia.get(key) ?? state.linkPreviewPhotos.get(key)));
    if (!media)
      return yield* Effect.fail(
        createMtprotoError(
          'protocol',
          'Media data is no longer in memory. Reopen the chat and retry.',
        ),
      );
    const previewSizeType =
      options?.preview && !richMedia && state.linkPreviewPhotos.has(key) ? 'y' : 'x';
    const bytes = yield* (yield* getClient).downloadMedia(media, {
      workers: options?.preview ? 1 : 4,
      ...(options?.preview ? { sizeType: previewSizeType } : {}),
      ...options?.range,
      progress: options?.progress
        ? (progress) => Effect.sync(() => options.progress!(progress))
        : undefined,
    });
    if (!bytes)
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram returned no media bytes.'),
      );
    return new Blob([bytes as BlobPart], {
      type: options?.preview
        ? 'image/jpeg'
        : message.media?.mimeType ||
          message.story?.media?.mimeType ||
          message.linkPreview?.media?.mimeType ||
          'application/octet-stream',
    });
  });
  const downloadAvatar = Effect.fn('WebTelegramTransport.downloadAvatar')(function* (
    peer: TelegramPeer,
  ) {
    let entity = state.entities.get(peer.id);
    if (!hasDownloadableAvatar(entity)) entity = yield* fetchEntity(peer);
    if (!hasDownloadableAvatar(entity)) return undefined;
    const client = yield* getClient;
    const bytes = yield* client.downloadProfilePhoto(entity as Tl.User | Tl.Chat, false);
    return bytes ? new Blob([bytes as BlobPart], { type: 'image/jpeg' }) : undefined;
  });
  const getThemes = Effect.fn('WebTelegramTransport.getThemes')(function* () {
    const result = yield* (yield* getClient).invoke(
      Api.account.GetThemes({ format: 'tdesktop', hash: 0n }),
    );
    return mapThemes(result);
  });
  const getChatThemes = Effect.fn('WebTelegramTransport.getChatThemes')(function* () {
    const result = yield* (yield* getClient).invoke(Api.account.GetChatThemes({ hash: 0n }));
    return mapThemes(result);
  });
  function mapThemes(result: Tl.account.TypeThemes): TelegramTheme[] {
    if (!Api.account.Themes.is(result)) return [];
    return result.themes.flatMap((theme) => {
      if (!Api.Theme.is(theme)) return [];
      return [
        {
          id: theme.id.toString(),
          slug: theme.slug,
          title: theme.title,
          ...(theme.emoticon ? { emoticon: theme.emoticon } : {}),
          default: Boolean(theme.default),
          forChat: Boolean(theme.forChat),
          settings: (theme.settings ?? []).flatMap((settings) =>
            Api.ThemeSettings.is(settings) ? [mapThemeSettings(settings)] : [],
          ),
        },
      ];
    });
  }
  const getChatAppearance = Effect.fn('WebTelegramTransport.getChatAppearance')(function* (
    peer: TelegramPeer,
  ) {
    let themeEmoticon: string | undefined;
    let wallpaper: TelegramWallpaper | undefined;
    let inlineTheme: TelegramTheme | undefined;

    if (peer.kind === 'user') {
      const result = yield* (yield* getClient).invoke(
        Api.users.GetFullUser({ id: inputUser(peer) }),
      );
      rememberEntities(result.users, result.chats);
      if (Api.UserFull.is(result.fullUser)) {
        if (Api.ChatTheme.is(result.fullUser.theme)) {
          themeEmoticon = result.fullUser.theme.emoticon;
        } else if (Api.ChatThemeUniqueGift.is(result.fullUser.theme)) {
          inlineTheme = {
            id: `chat-gift:${peer.id}`,
            slug: '',
            title: 'Chat theme',
            default: false,
            forChat: true,
            settings: result.fullUser.theme.themeSettings.flatMap((settings) =>
              Api.ThemeSettings.is(settings) ? [mapThemeSettings(settings)] : [],
            ),
          };
        }
        wallpaper = result.fullUser.wallpaper
          ? mapWallpaper(result.fullUser.wallpaper)[0]
          : undefined;
      }
    } else {
      const result =
        peer.kind === 'channel'
          ? yield* (yield* getClient).invoke(
              Api.channels.GetFullChannel({ channel: inputChannel(peer) }),
            )
          : yield* (yield* getClient).invoke(
              Api.messages.GetFullChat({ chatId: BigInt(peer.id.slice(2)) }),
            );
      rememberEntities(result.users, result.chats);
      if (Api.ChatFull.is(result.fullChat) || Api.ChannelFull.is(result.fullChat)) {
        themeEmoticon = result.fullChat.themeEmoticon;
        wallpaper =
          Api.ChannelFull.is(result.fullChat) && result.fullChat.wallpaper
            ? mapWallpaper(result.fullChat.wallpaper)[0]
            : undefined;
      }
    }

    const theme =
      inlineTheme ??
      (themeEmoticon
        ? (yield* getChatThemes()).find(({ emoticon }) => emoticon === themeEmoticon)
        : undefined);
    return theme || wallpaper
      ? { ...(theme ? { theme } : {}), ...(wallpaper ? { wallpaper } : {}) }
      : undefined;
  });
  const getWallpapers = Effect.fn('WebTelegramTransport.getWallpapers')(function* () {
    const client = yield* getClient;
    const request = Api.account.GetWallPapers({ hash: 0n });
    const result = yield* client.invoke(request);
    if (!Api.account.WallPapers.is(result)) return [];
    return result.wallpapers.flatMap((wallpaper) => mapWallpaper(wallpaper));
  });
  const downloadWallpaper = Effect.fn('WebTelegramTransport.downloadWallpaper')(function* (
    wallpaperId: string,
  ) {
    let document = state.wallpaperDocuments.get(wallpaperId);
    if (!document) {
      yield* getWallpapers();
      document = state.wallpaperDocuments.get(wallpaperId);
    }
    if (!document) {
      // Chat theme patterns may be absent from the account wallpaper catalog.
      yield* getChatThemes();
      document = state.wallpaperDocuments.get(wallpaperId);
    }
    if (!document)
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Reload the Telegram backgrounds and try again.'),
      );
    const bytes = yield* (yield* getClient).downloadMedia(document, { workers: 1 });
    if (!bytes)
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram returned no background image bytes.'),
      );
    if (document.mimeType === 'application/x-tgwallpattern') {
      return yield* Effect.sync(() => {
        return new Blob([gunzipSync(bytes)], { type: 'image/svg+xml' });
      }).pipe(
        Effect.catch((error) =>
          Effect.gen(function* () {
            return yield* Effect.fail(
              createMtprotoError(
                'protocol',
                'Telegram returned an invalid TGV wallpaper pattern.',
                { cause: error },
              ),
            );
          }),
        ),
      );
    }
    return new Blob([bytes as BlobPart], { type: document.mimeType || 'image/jpeg' });
  });
  function mapThemeSettings(settings: Tl.ThemeSettings): TelegramThemeSettings {
    return {
      baseTheme: mapBaseTheme(settings.baseTheme),
      accentColor: telegramColor(settings.accentColor),
      ...(settings.outboxAccentColor !== undefined
        ? { outboxAccentColor: telegramColor(settings.outboxAccentColor) }
        : {}),
      messageColors: (settings.messageColors ?? []).map((color) => telegramColor(color)),
      messageColorsAnimated: Boolean(settings.messageColorsAnimated),
      ...(settings.wallpaper ? { wallpaper: mapWallpaper(settings.wallpaper)[0] } : {}),
    };
  }
  function mapBaseTheme(theme: Tl.TypeBaseTheme): TelegramBaseTheme {
    if (Api.BaseThemeDay.is(theme)) return 'day';
    if (Api.BaseThemeNight.is(theme)) return 'night';
    if (Api.BaseThemeTinted.is(theme)) return 'tinted';
    if (Api.BaseThemeArctic.is(theme)) return 'arctic';
    return 'classic';
  }
  function mapWallpaperSettings(settings?: Tl.TypeWallPaperSettings): TelegramWallpaperSettings {
    const value = Api.WallPaperSettings.is(settings) ? settings : undefined;
    return {
      backgroundColors: [
        value?.backgroundColor,
        value?.secondBackgroundColor,
        value?.thirdBackgroundColor,
        value?.fourthBackgroundColor,
      ].flatMap((color) => (color === undefined ? [] : [telegramColor(color)])),
      blur: Boolean(value?.blur),
      motion: Boolean(value?.motion),
      ...(value?.intensity !== undefined ? { intensity: value.intensity } : {}),
      ...(value?.rotation !== undefined ? { rotation: value.rotation } : {}),
      ...(value?.emoticon ? { emoticon: value.emoticon } : {}),
    };
  }
  function mapWallpaper(wallpaper: Tl.TypeWallPaper): TelegramWallpaper[] {
    if (Api.WallPaper.is(wallpaper)) {
      if (Api.Document.is(wallpaper.document)) {
        state.wallpaperDocuments.set(wallpaper.id.toString(), wallpaper.document);
      }
      return [
        {
          id: wallpaper.id.toString(),
          slug: wallpaper.slug,
          dark: Boolean(wallpaper.dark),
          pattern: Boolean(wallpaper.pattern),
          hasFile: Api.Document.is(wallpaper.document),
          settings: mapWallpaperSettings(wallpaper.settings),
        },
      ];
    }
    if (Api.WallPaperNoFile.is(wallpaper)) {
      return [
        {
          id: wallpaper.id.toString(),
          dark: Boolean(wallpaper.dark),
          pattern: false,
          hasFile: false,
          settings: mapWallpaperSettings(wallpaper.settings),
        },
      ];
    }
    return [];
  }
  function telegramColor(color: number) {
    return `#${(color >>> 0).toString(16).padStart(8, '0').slice(-6)}`;
  }
  const searchStickers = Effect.fn('WebTelegramTransport.searchStickers')(function* (
    query: string,
    offset: number = 0,
  ) {
    const emojiOnly =
      /[\p{Extended_Pictographic}\p{Regional_Indicator}]/u.test(query) &&
      !/[\p{L}\p{N}]/u.test(query);
    const emoticon = emojiOnly
      ? Array.from(
          new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(query),
          (value) => value.segment.trim(),
        )
          .filter(Boolean)
          .join(' ')
      : '';
    const result = yield* (yield* getClient).invoke(
      Api.messages.SearchStickers({
        q: emojiOnly ? '' : query,
        emoticon,
        langCode: [],
        offset,
        limit: 50,
        hash: 0n,
      }),
    );
    if (!Api.messages.FoundStickers.is(result))
      return { stickers: [] } satisfies TelegramStickerSearchPage;
    return {
      stickers: result.stickers.flatMap((document) => mapStickerDocument(document)),
      ...(result.nextOffset !== undefined && result.nextOffset > offset
        ? { nextOffset: result.nextOffset }
        : {}),
    };
  });
  const getRecentStickers = Effect.fn('WebTelegramTransport.getRecentStickers')(function* () {
    const result = yield* (yield* getClient).invoke(Api.messages.GetRecentStickers({ hash: 0n }));
    if (!Api.messages.RecentStickers.is(result)) return [];
    return result.stickers.flatMap((document) => mapStickerDocument(document));
  });
  const getFavoriteStickers = Effect.fn('WebTelegramTransport.getFavoriteStickers')(function* () {
    const result = yield* (yield* getClient).invoke(Api.messages.GetFavedStickers({ hash: 0n }));
    return Api.messages.FavedStickers.is(result)
      ? result.stickers.flatMap((document) => mapStickerDocument(document))
      : [];
  });
  const setStickerFavorite = Effect.fn('WebTelegramTransport.setStickerFavorite')(function* (
    sticker: TelegramSticker,
    favorite: boolean,
  ) {
    return yield* (yield* getClient).invoke(
      Api.messages.FaveSticker({
        id: Api.InputDocument({
          id: BigInt(sticker.id),
          accessHash: BigInt(sticker.accessHash),
          fileReference: sticker.fileReference,
        }),
        unfave: !favorite,
      }),
    );
  });
  function mapStickerSet(
    set: Tl.StickerSet,
    documents: readonly Tl.TypeDocument[],
  ): TelegramStickerPack {
    return {
      id: set.id.toString(),
      accessHash: set.accessHash.toString(),
      shortName: set.shortName,
      title: set.title,
      installed: set.installedDate !== undefined && !set.archived,
      count: set.count,
      stickers: documents.flatMap((document) => mapStickerDocument(document)),
    };
  }
  const getStickerPack = Effect.fn('WebTelegramTransport.getStickerPack')(function* (
    shortName: string,
  ) {
    if (!/^[a-zA-Z0-9_]{1,64}$/.test(shortName))
      return yield* Effect.fail(createMtprotoError('protocol', 'Invalid sticker pack name.'));
    const result = yield* (yield* getClient).invoke(
      Api.messages.GetStickerSet({
        stickerset: Api.InputStickerSetShortName({ shortName }),
        hash: 0,
      }),
    );
    if (
      !Api.messages.StickerSet.is(result) ||
      !Api.StickerSet.is(result.set) ||
      result.set.masks ||
      result.set.emojis
    )
      return yield* Effect.fail(createMtprotoError('protocol', 'This is not a sticker pack.'));
    return mapStickerSet(result.set, result.documents);
  });
  const searchStickerPacks = Effect.fn('WebTelegramTransport.searchStickerPacks')(function* (
    query: string,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.SearchStickerSets({ q: query, hash: 0n }),
    );
    if (!Api.messages.FoundStickerSets.is(result)) return [];
    return result.sets.flatMap((covered) => {
      if (
        !('set' in covered) ||
        !Api.StickerSet.is(covered.set) ||
        covered.set.masks ||
        covered.set.emojis
      )
        return [];
      const documents =
        'documents' in covered
          ? covered.documents
          : 'covers' in covered
            ? covered.covers
            : 'cover' in covered
              ? [covered.cover]
              : [];
      return [mapStickerSet(covered.set, documents)];
    });
  });
  const setStickerPackInstalled = Effect.fn('WebTelegramTransport.setStickerPackInstalled')(
    function* (pack: TelegramStickerPack, installed: boolean) {
      if (!pack.accessHash)
        return yield* Effect.fail(
          createMtprotoError('protocol', 'The sticker pack needs to be loaded again.'),
        );
      const stickerset = Api.InputStickerSetID({
        id: BigInt(pack.id),
        accessHash: BigInt(pack.accessHash),
      });
      if (!installed)
        return yield* (yield* getClient).invoke(Api.messages.UninstallStickerSet({ stickerset }));
      yield* (yield* getClient).invoke(
        Api.messages.InstallStickerSet({ stickerset, archived: false }),
      );
      return true;
    },
  );
  const getStickerPacks = Effect.fn('WebTelegramTransport.getStickerPacks')(function* () {
    const result = yield* (yield* getClient).invoke(Api.messages.GetAllStickers({ hash: 0n }));
    if (!Api.messages.AllStickers.is(result)) return [];
    const sets = result.sets.filter(
      (set): set is Tl.StickerSet => Api.StickerSet.is(set) && !set.masks && !set.emojis,
    );
    const packs: TelegramStickerPack[] = [];
    for (let offset = 0; offset < sets.length; offset += 4) {
      const batch = yield* Effect.all(
        sets.slice(offset, offset + 4).map((set) =>
          Effect.gen(function* () {
            const contents = yield* (yield* getClient).invoke(
              Api.messages.GetStickerSet({
                stickerset: Api.InputStickerSetID({ id: set.id, accessHash: set.accessHash }),
                hash: 0,
              }),
            );
            return {
              ...mapStickerSet(set, Api.messages.StickerSet.is(contents) ? contents.documents : []),
              installed: true,
            };
          }).pipe(Effect.result),
        ),
        { concurrency: 4 },
      );
      for (const [index, loaded] of batch.entries()) {
        if (Result.isSuccess(loaded)) {
          packs.push(loaded.success);
          continue;
        }
        const set = sets[offset + index];
        reportDiagnostic({
          code: 'sticker-pack-load-failed',
          level: 'warn',
          area: 'transport',
          message: `Could not load the installed sticker pack ${set?.title ?? set?.id ?? 'unknown'}.`,
          details: { error: loaded.failure.message },
        });
      }
    }
    return packs.filter(({ stickers }) => stickers.length > 0);
  });
  const getSavedGifs = Effect.fn('WebTelegramTransport.getSavedGifs')(function* () {
    const result = yield* (yield* getClient).invoke(Api.messages.GetSavedGifs({ hash: 0n }));
    if (!Api.messages.SavedGifs.is(result)) return [];
    return result.gifs.flatMap((document) => mapGifDocument(document));
  });
  const searchGifs = Effect.fn('WebTelegramTransport.searchGifs')(function* (
    peer: TelegramPeer,
    query: string,
  ) {
    const config = yield* (yield* getClient).invoke(Api.help.GetConfig());
    const resolved = yield* (yield* getClient).invoke(
      Api.contacts.ResolveUsername({ username: config.gifSearchUsername || 'gif' }),
    );
    const bot = resolved.users.find((user): user is Tl.User => Api.User.is(user));
    if (!bot?.accessHash) return [];
    const result = yield* (yield* getClient).invoke(
      Api.messages.GetInlineBotResults({
        bot: Api.InputUser({ userId: bot.id, accessHash: bot.accessHash }),
        peer: toInputPeer(peer),
        query,
        offset: '',
      }),
    );
    if (!Api.messages.BotResults.is(result)) return [];
    return result.results.flatMap((item) => {
      if (!Api.BotInlineMediaResult.is(item) || !Api.Document.is(item.document)) return [];
      return mapGifDocument(item.document).map((gif) => ({
        ...gif,
        title: item.title || item.description || query,
        inlineQueryId: result.queryId.toString(),
        inlineResultId: item.id,
      }));
    });
  });
  const downloadSticker = Effect.fn('WebTelegramTransport.downloadSticker')(function* (
    sticker: TelegramSticker,
  ) {
    const document = state.stickerDocuments.get(sticker.id);
    let bytes: File | Uint8Array | undefined;
    if (document) {
      bytes = yield* (yield* getClient).downloadMedia(document, { workers: 1 });
    } else {
      if (sticker.dcId === undefined)
        return yield* Effect.fail(
          createMtprotoError(
            'protocol',
            'The cached sticker index is obsolete. Reopen the picker to refresh it.',
          ),
        );
      bytes = yield* (yield* getClient).downloadFile(
        Api.InputDocumentFileLocation({
          id: BigInt(sticker.id),
          accessHash: BigInt(sticker.accessHash),
          fileReference: new Uint8Array(sticker.fileReference),
          thumbSize: '',
        }),
        {
          workers: 1,
          dcId: sticker.dcId,
          ...(sticker.size !== undefined ? { fileSize: sticker.size } : {}),
        },
      );
    }
    if (!bytes)
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram returned no sticker bytes.'),
      );
    return new Blob([bytes as BlobPart], { type: sticker.mimeType });
  });
  const downloadCustomEmoji = Effect.fn('WebTelegramTransport.downloadCustomEmoji')(function* (
    documentId: string,
  ) {
    const documents = yield* (yield* getClient).invoke(
      Api.messages.GetCustomEmojiDocuments({ documentId: [BigInt(documentId)] }),
    );
    const document = documents.find((candidate): candidate is Tl.Document =>
      Api.Document.is(candidate),
    );
    if (!document)
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram returned no custom emoji document.'),
      );
    const bytes = yield* (yield* getClient).downloadMedia(document, { workers: 1 });
    if (!bytes)
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram returned no custom emoji bytes.'),
      );
    return new Blob([bytes as BlobPart], { type: document.mimeType });
  });
  const getBotApp = Effect.fn('WebTelegramTransport.getBotApp')(function* (
    bot: TelegramPeer,
    shortName: string,
  ): Effect.fn.Return<TelegramBotAppInfo, MtprotoError> {
    const result = yield* (yield* getClient).invoke(
      Api.messages.GetBotApp({
        app: Api.InputBotAppShortName({ botId: inputUser(bot), shortName }),
        hash: 0n,
      }),
    );
    if (!Api.BotApp.is(result.app))
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram returned no Mini App information.'),
      );
    return {
      id: result.app.id.toString(),
      accessHash: result.app.accessHash.toString(),
      title: result.app.title,
      description: result.app.description,
      requestWriteAccess: Boolean(result.requestWriteAccess),
    };
  });
  const requestWebApp = Effect.fn('WebTelegramTransport.requestWebApp')(function* (
    request: TelegramWebAppRequest,
  ): Effect.fn.Return<TelegramWebApp, MtprotoError> {
    if (
      request.bot.kind !== 'user' ||
      (!['main', 'app'].includes(request.mode) && !validWebAppUrl(request.url))
    )
      return yield* Effect.fail(createMtprotoError('protocol', 'This Mini App link is invalid.'));
    const client = yield* getClient;
    const common = {
      bot: inputUser(request.bot),
      platform: 'web',
      ...(request.displayMode === 'compact'
        ? { compact: true as const }
        : request.displayMode === 'fullscreen'
          ? { fullscreen: true as const }
          : {}),
      themeParams: Api.DataJSON({ data: JSON.stringify(request.theme) }),
      ...(request.startParam ? { startParam: request.startParam } : {}),
    };
    if (request.mode === 'app' && !request.app)
      return yield* Effect.fail(createMtprotoError('protocol', 'Mini App information is missing.'));
    const result =
      request.mode === 'app'
        ? yield* client.invoke(
            Api.messages.RequestAppWebView({
              peer: toInputPeer(request.peer),
              app: Api.InputBotAppID({
                id: telegramLong(request.app!.id),
                accessHash: telegramLong(request.app!.accessHash),
              }),
              platform: common.platform,
              themeParams: common.themeParams,
              ...(request.startParam ? { startParam: request.startParam } : {}),
              ...(request.writeAllowed ? { writeAllowed: true as const } : {}),
              ...(request.displayMode === 'compact'
                ? { compact: true as const }
                : request.displayMode === 'fullscreen'
                  ? { fullscreen: true as const }
                  : {}),
            }),
          )
        : request.mode === 'main'
          ? yield* client.invoke(
              Api.messages.RequestMainWebView({ ...common, peer: toInputPeer(request.peer) }),
            )
          : request.mode === 'simple'
            ? yield* client.invoke(
                Api.messages.RequestSimpleWebView({ ...common, url: request.url! }),
              )
            : yield* client.invoke(
                Api.messages.RequestWebView({
                  ...common,
                  peer: toInputPeer(request.peer),
                  url: request.url!,
                  ...(request.mode === 'menu' ? { fromBotMenu: true as const } : {}),
                }),
              );
    if (!validWebAppUrl(result.url))
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram returned an invalid Mini App URL.'),
      );
    return {
      url: result.url,
      ...(result.queryId === undefined ? {} : { queryId: result.queryId.toString() }),
      fullsize: Boolean(result.fullsize),
      fullscreen: Boolean(result.fullscreen),
    };
  });
  const prolongWebApp = Effect.fn('WebTelegramTransport.prolongWebApp')(function* (
    peer: TelegramPeer,
    bot: TelegramPeer,
    queryId: string,
  ) {
    yield* (yield* getClient).invoke(
      Api.messages.ProlongWebView({
        peer: toInputPeer(peer),
        bot: inputUser(bot),
        queryId: telegramLong(queryId),
      }),
    );
  });
  const sendWebAppData = Effect.fn('WebTelegramTransport.sendWebAppData')(function* (
    bot: TelegramPeer,
    buttonText: string,
    data: string,
    randomId: string,
  ) {
    if (!validWebAppData(data))
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Mini App data must contain between 1 and 4096 bytes.'),
      );
    const result = yield* (yield* getClient).invoke(
      Api.messages.SendWebViewData({
        bot: inputUser(bot),
        randomId: telegramLong(randomId),
        buttonText,
        data,
      }),
    );
    yield* PubSub.publish(updateHub, mapUpdateEnvelope(result));
  });
  const invokeWebAppMethod = Effect.fn('WebTelegramTransport.invokeWebAppMethod')(function* (
    bot: TelegramPeer,
    method: string,
    params: string,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.bots.InvokeWebViewCustomMethod({
        bot: inputUser(bot),
        customMethod: method,
        params: Api.DataJSON({ data: params }),
      }),
    );
    return result.data;
  });
  const getBotCommands = Effect.fn('WebTelegramTransport.getBotCommands')(function* (
    peer: TelegramPeer,
  ) {
    if (peer.kind === 'user') {
      const result = yield* (yield* getClient).invoke(
        Api.users.GetFullUser({ id: inputUser(peer) }),
      );
      rememberEntities(result.users, result.chats);
      const botInfo = Api.UserFull.is(result.fullUser) ? result.fullUser.botInfo : undefined;
      return Api.BotInfo.is(botInfo) ? mapBotCommands([botInfo], result.users, peer.id) : [];
    }
    const result =
      peer.kind === 'channel'
        ? yield* (yield* getClient).invoke(
            Api.channels.GetFullChannel({ channel: inputChannel(peer) }),
          )
        : yield* (yield* getClient).invoke(
            Api.messages.GetFullChat({ chatId: BigInt(peer.id.slice(2)) }),
          );
    rememberEntities(result.users, result.chats);
    const botInfo =
      Api.ChatFull.is(result.fullChat) || Api.ChannelFull.is(result.fullChat)
        ? (result.fullChat.botInfo ?? [])
        : [];
    return mapBotCommands(botInfo, result.users);
  });
  const startBot = Effect.fn('WebTelegramTransport.startBot')(function* (
    peer: TelegramPeer,
    startParam: string,
    randomId: string,
  ) {
    if (peer.kind !== 'user')
      return yield* Effect.fail(createMtprotoError('protocol', 'Only a user bot can be started.'));
    if (!startParam) return yield* sendText(peer, '/start', randomId);
    const result = yield* (yield* getClient).invoke(
      Api.messages.StartBot({
        bot: inputUser(peer),
        peer: toInputPeer(peer),
        randomId: telegramLong(randomId),
        startParam,
      }),
    );
    return yield* mapOutgoingSendResult(
      result,
      peer,
      randomId,
      'Telegram started the bot but returned no outgoing message.',
    );
  });
  const answerBotCallback = Effect.fn('WebTelegramTransport.answerBotCallback')(function* (
    peer: TelegramPeer,
    messageId: number,
    data: number[],
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.GetBotCallbackAnswer({
        peer: toInputPeer(peer),
        msgId: messageId,
        data: new Uint8Array(data),
      }),
    );
    return { message: result.message, alert: Boolean(result.alert), url: result.url };
  });
  const requestUrlAuth = Effect.fn('WebTelegramTransport.requestUrlAuth')(function* (
    peer: TelegramPeer,
    messageId: number,
    buttonId: number,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.RequestUrlAuth({ peer: toInputPeer(peer), msgId: messageId, buttonId }),
    );
    return mapUrlAuthResult(result);
  });
  const acceptUrlAuth = Effect.fn('WebTelegramTransport.acceptUrlAuth')(function* (
    peer: TelegramPeer,
    messageId: number,
    buttonId: number,
    acceptOptions: TelegramUrlAuthAcceptOptions = {},
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.AcceptUrlAuth({
        peer: toInputPeer(peer),
        msgId: messageId,
        buttonId,
        ...(acceptOptions.writeAllowed ? { writeAllowed: true as const } : {}),
        ...(acceptOptions.sharePhoneNumber ? { sharePhoneNumber: true as const } : {}),
        ...(acceptOptions.matchCode ? { matchCode: acceptOptions.matchCode } : {}),
      }),
    );
    return mapUrlAuthResult(result);
  });
  const sendSticker = Effect.fn('WebTelegramTransport.sendSticker')(function* (
    peer: TelegramPeer,
    sticker: TelegramSticker,
    randomId: string,
    reply?: TelegramReplyTarget,
  ) {
    if (sticker.inlineQueryId && sticker.inlineResultId) {
      const result = yield* (yield* getClient).invoke(
        Api.messages.SendInlineBotResult({
          peer: toInputPeer(peer),
          randomId: telegramLong(randomId),
          queryId: BigInt(sticker.inlineQueryId),
          id: sticker.inlineResultId,
          ...(reply ? { replyTo: inputReply(reply) } : {}),
        }),
      );
      return yield* mapOutgoingSendResult(
        result,
        peer,
        randomId,
        'Telegram accepted the GIF but returned no message.',
      );
    }
    const result = yield* (yield* getClient).invoke(
      Api.messages.SendMedia({
        peer: toInputPeer(peer),
        media: Api.InputMediaDocument({ id: inputDocument(sticker) }),
        message: '',
        randomId: telegramLong(randomId),
        ...(reply ? { replyTo: inputReply(reply) } : {}),
      }),
    );
    if (Api.UpdateShortSentMessage.is(result)) {
      return yield* mapShortSentMessage(peer, '', randomId, result, reply);
    }
    const message = messagesFromUpdates(result)
      .map((candidate) => mapMessage(candidate))
      .find((candidate): candidate is TelegramMessage => Boolean(candidate));
    if (!message)
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram accepted the sticker but returned no message.'),
      );
    const sentMessage = { ...message, randomId };
    return { message: sentMessage, updateBatches: toUpdateBatches(result, [sentMessage]) };
  });
  function privacyInputKey(key: TelegramPrivacyKey): Tl.TypeInputPrivacyKey {
    switch (key) {
      case 'phone-number':
        return Api.InputPrivacyKeyPhoneNumber();
      case 'added-by-phone':
        return Api.InputPrivacyKeyAddedByPhone();
      case 'last-seen':
        return Api.InputPrivacyKeyStatusTimestamp();
      case 'profile-photo':
        return Api.InputPrivacyKeyProfilePhoto();
      case 'about':
        return Api.InputPrivacyKeyAbout();
      case 'birthday':
        return Api.InputPrivacyKeyBirthday();
      case 'forwards':
        return Api.InputPrivacyKeyForwards();
      case 'calls':
        return Api.InputPrivacyKeyPhoneCall();
      case 'p2p':
        return Api.InputPrivacyKeyPhoneP2P();
      case 'invites':
        return Api.InputPrivacyKeyChatInvite();
      case 'voice-messages':
        return Api.InputPrivacyKeyVoiceMessages();
      case 'saved-music':
        return Api.InputPrivacyKeySavedMusic();
    }
  }
  function mapPrivacy(
    key: TelegramPrivacyKey,
    result: Tl.account.PrivacyRules,
  ): TelegramPrivacySetting {
    rememberEntities(result.users, result.chats);
    const rules: TelegramPrivacyRule[] = result.rules.map((rule) => {
      if (Api.PrivacyValueAllowAll.is(rule)) return { kind: 'allow-all' };
      if (Api.PrivacyValueDisallowAll.is(rule)) return { kind: 'deny-all' };
      if (Api.PrivacyValueAllowContacts.is(rule)) return { kind: 'allow-contacts' };
      if (Api.PrivacyValueDisallowContacts.is(rule)) return { kind: 'deny-contacts' };
      if (Api.PrivacyValueAllowPremium.is(rule)) return { kind: 'allow-premium' };
      if (Api.PrivacyValueAllowBots.is(rule)) return { kind: 'allow-bots' };
      if (Api.PrivacyValueDisallowBots.is(rule)) return { kind: 'deny-bots' };
      if (Api.PrivacyValueAllowCloseFriends.is(rule)) return { kind: 'allow-close-friends' };
      if (Api.PrivacyValueAllowUsers.is(rule) || Api.PrivacyValueDisallowUsers.is(rule))
        return {
          kind: Api.PrivacyValueAllowUsers.is(rule) ? 'allow-users' : 'deny-users',
          users: rule.users.map((id) => peerFromId(`u:${id}`, state.entities)),
        };
      if (
        Api.PrivacyValueAllowChatParticipants.is(rule) ||
        Api.PrivacyValueDisallowChatParticipants.is(rule)
      )
        return {
          kind: Api.PrivacyValueAllowChatParticipants.is(rule) ? 'allow-chats' : 'deny-chats',
          chats: rule.chats.map((id) => id.toString()),
        };
      return { kind: 'unsupported' };
    });
    const peers = [
      ...result.users.map((user) =>
        peerSearchResult(peerFromId(`u:${user.id}`, state.entities), user),
      ),
      ...result.chats.map((chat) => {
        const id = `${Api.Channel.is(chat) || Api.ChannelForbidden.is(chat) ? 'c' : 'g'}:${chat.id}`;
        return peerSearchResult(peerFromId(id, state.entities), chat);
      }),
    ];
    return { key, rules, peers };
  }
  function privacyInputRule(rule: TelegramPrivacyRule): Tl.TypeInputPrivacyRule {
    switch (rule.kind) {
      case 'allow-all':
        return Api.InputPrivacyValueAllowAll();
      case 'deny-all':
        return Api.InputPrivacyValueDisallowAll();
      case 'allow-contacts':
        return Api.InputPrivacyValueAllowContacts();
      case 'deny-contacts':
        return Api.InputPrivacyValueDisallowContacts();
      case 'allow-premium':
        return Api.InputPrivacyValueAllowPremium();
      case 'allow-bots':
        return Api.InputPrivacyValueAllowBots();
      case 'deny-bots':
        return Api.InputPrivacyValueDisallowBots();
      case 'allow-close-friends':
        return Api.InputPrivacyValueAllowCloseFriends();
      case 'allow-users':
      case 'deny-users': {
        if (rule.users.some((peer) => !peer.accessHash))
          throw new Error(
            'Telegram did not provide details for one of the existing exceptions. No settings were changed.',
          );
        const users = rule.users.map(inputUser);
        return rule.kind === 'allow-users'
          ? Api.InputPrivacyValueAllowUsers({ users })
          : Api.InputPrivacyValueDisallowUsers({ users });
      }
      case 'allow-chats':
        return Api.InputPrivacyValueAllowChatParticipants({ chats: rule.chats.map(telegramLong) });
      case 'deny-chats':
        return Api.InputPrivacyValueDisallowChatParticipants({
          chats: rule.chats.map(telegramLong),
        });
      case 'unsupported':
        throw new Error('These privacy rules are not supported yet. No settings were changed.');
    }
  }
  const getPrivacy = Effect.fn('WebTelegramTransport.getPrivacy')(function* (
    key: TelegramPrivacyKey,
  ) {
    return mapPrivacy(
      key,
      yield* (yield* getClient).invoke(Api.account.GetPrivacy({ key: privacyInputKey(key) })),
    );
  });
  const setPrivacy = Effect.fn('WebTelegramTransport.setPrivacy')(function* (
    key: TelegramPrivacyKey,
    change: TelegramPrivacyChange,
  ) {
    const current = yield* getPrivacy(key);
    const rules = yield* Effect.try({
      try: () => changePrivacyRules(current.rules, change).map(privacyInputRule),
      catch: (error) =>
        createMtprotoError(
          'protocol',
          error instanceof Error ? error.message : 'Invalid privacy rule.',
        ),
    });
    const result = yield* (yield* getClient).invoke(
      Api.account.SetPrivacy({ key: privacyInputKey(key), rules }),
    );
    return mapPrivacy(key, result);
  });
  const getReadTimePrivacy = Effect.fn('WebTelegramTransport.getReadTimePrivacy')(function* () {
    const settings = yield* (yield* getClient).invoke(Api.account.GetGlobalPrivacySettings());
    return Boolean(settings.hideReadMarks);
  });
  const setReadTimePrivacy = Effect.fn('WebTelegramTransport.setReadTimePrivacy')(function* (
    hidden: boolean,
  ) {
    const client = yield* getClient;
    const current = yield* client.invoke(Api.account.GetGlobalPrivacySettings());
    const { hideReadMarks: _previous, ...rest } = current;
    const result = yield* client.invoke(
      Api.account.SetGlobalPrivacySettings({
        settings: { ...rest, ...(hidden ? { hideReadMarks: true as const } : {}) },
      }),
    );
    return Boolean(result.hideReadMarks);
  });
  const getActiveSessions = Effect.fn('WebTelegramTransport.getActiveSessions')(
    function* (): Effect.fn.Return<TelegramActiveSessions, MtprotoError> {
      const result = yield* (yield* getClient).invoke(Api.account.GetAuthorizations());
      return {
        ttlDays: result.authorizationTtlDays,
        sessions: result.authorizations
          .map((session) => ({
            id: session.hash.toString(),
            current: Boolean(session.current),
            device: session.deviceModel,
            platform: session.platform,
            systemVersion: session.systemVersion,
            appName: session.appName,
            appVersion: session.appVersion,
            createdAt: session.dateCreated,
            activeAt: session.dateActive,
            ip: session.ip,
            country: session.country,
            region: session.region,
            passwordPending: Boolean(session.passwordPending),
            unconfirmed: Boolean(session.unconfirmed),
          }))
          .sort(
            (left, right) =>
              Number(right.current) - Number(left.current) || right.activeAt - left.activeAt,
          ),
      };
    },
  );
  function sessionMutationError(error: MtprotoError) {
    return telegramRpcErrorMessage(error) === 'FRESH_RESET_AUTHORISATION_FORBIDDEN'
      ? createMtprotoError(
          'rpc',
          'Telegram requires this device to be signed in for 24 hours before it can change other sessions. Use an older session or try later.',
          { code: error.code, details: error.details },
        )
      : error;
  }
  const terminateSession = Effect.fn('WebTelegramTransport.terminateSession')(function* (
    hash?: string,
  ) {
    const client = yield* getClient;
    const result = yield* (
      hash === undefined
        ? client.invoke(Api.auth.ResetAuthorizations())
        : client.invoke(Api.account.ResetAuthorization({ hash: telegramLong(hash) }))
    ).pipe(Effect.mapError(sessionMutationError));
    if (!result)
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram could not terminate this session.'),
      );
  });
  const setSessionTtl = Effect.fn('WebTelegramTransport.setSessionTtl')(function* (days: number) {
    const result = yield* (yield* getClient)
      .invoke(Api.account.SetAuthorizationTTL({ authorizationTtlDays: days }))
      .pipe(Effect.mapError(sessionMutationError));
    if (!result)
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram could not change the session expiry.'),
      );
  });
  const getPollVotes = Effect.fn('WebTelegramTransport.getPollVotes')(function* (
    peer: TelegramPeer,
    messageId: number,
    option?: string,
    offset?: string,
  ): Effect.fn.Return<TelegramPollVotes, MtprotoError> {
    const loaded = yield* (yield* getClient)
      .invoke(
        Api.messages.GetPollVotes({
          peer: toInputPeer(peer),
          id: messageId,
          ...(option ? { option: pollOptionBytes(option) } : {}),
          ...(offset ? { offset } : {}),
          limit: 50,
        }),
      )
      .pipe(Effect.result);
    if (loaded._tag === 'Failure') {
      const states: Record<string, NonNullable<TelegramPollVotes['unavailable']>> = {
        BROADCAST_FORBIDDEN: 'broadcast',
        POLL_VOTE_REQUIRED: 'vote-required',
        MSG_ID_INVALID: 'deleted',
        MESSAGE_ID_INVALID: 'deleted',
      };
      const unavailable = states[telegramRpcErrorMessage(loaded.failure) ?? ''];
      if (unavailable) return { unavailable, people: [], count: 0 };
      return yield* Effect.fail(loaded.failure);
    }
    const result = loaded.success;
    rememberEntities(result.users, result.chats);
    return {
      count: result.count,
      nextOffset:
        result.votes.length && result.nextOffset && result.nextOffset !== offset
          ? result.nextOffset
          : undefined,
      people: result.votes.flatMap((vote) => {
        const voter = mapPeer(vote.peer, state.entities);
        if (!voter) return [];
        const entity = state.entities.get(voter.id);
        const title = entityTitle(entity) || 'Deleted account';
        return [
          {
            id: voter.id,
            peer: voter,
            name: Api.User.is(entity) && entity.self ? 'You' : title,
            initials: initials(title),
            ...peerAvatar(voter.id, entity),
            date: vote.date,
            options:
              'options' in vote
                ? vote.options.map(pollOptionKey)
                : 'option' in vote
                  ? [pollOptionKey(vote.option)]
                  : option
                    ? [option]
                    : [],
          },
        ];
      }),
    };
  });
  const getMessageReadReceipts = Effect.fn('WebTelegramTransport.getMessageReadReceipts')(
    function* (
      peer: TelegramPeer,
      messageId: number,
    ): Effect.fn.Return<TelegramReadReceipts, MtprotoError> {
      const client = yield* getClient;
      const loaded = yield* Effect.gen(function* () {
        if (peer.kind === 'user') {
          const result = yield* client.invoke(
            Api.messages.GetOutboxReadDate({ peer: toInputPeer(peer), msgId: messageId }),
          );
          return [{ userId: BigInt(peer.id.slice(2)), date: result.date }];
        }
        return yield* client.invoke(
          Api.messages.GetMessageReadParticipants({ peer: toInputPeer(peer), msgId: messageId }),
        );
      }).pipe(Effect.result);
      if (loaded._tag === 'Failure') {
        const status: Record<string, TelegramReadReceipts['state']> = {
          MESSAGE_NOT_READ_YET: 'unread',
          MESSAGE_TOO_OLD: 'expired',
          MSG_TOO_OLD: 'expired',
          USER_PRIVACY_RESTRICTED: 'privacy',
          YOUR_PRIVACY_RESTRICTED: 'own-privacy',
          CHAT_TOO_BIG: 'too-large',
          BROADCAST_FORBIDDEN: 'unavailable',
          MESSAGE_ID_INVALID: 'unavailable',
          MSG_ID_INVALID: 'unavailable',
        };
        const state = status[telegramRpcErrorMessage(loaded.failure) ?? ''];
        if (state) return { state, people: [] };
        return yield* Effect.fail(loaded.failure);
      }
      const dates = loaded.success.filter((item) => item.date > 0);
      if (!dates.length) return { state: 'unread', people: [] };
      if (dates.some((item) => !state.entities.has(`u:${item.userId}`))) {
        yield* (
          peer.kind === 'user'
            ? fetchEntity(peer).pipe(Effect.asVoid)
            : getGroupMembers(peer, 200).pipe(Effect.asVoid)
        ).pipe(Effect.catch(() => Effect.void));
      }
      return {
        state: 'available',
        people: dates
          .map((item) => {
            const id = `u:${item.userId}`,
              entity = state.entities.get(id),
              title = entityTitle(entity) || 'Unknown user';
            return {
              id,
              peer: Api.User.is(entity)
                ? (mapPeer(Api.PeerUser({ userId: item.userId }), state.entities) ?? {
                    id,
                    kind: 'user' as const,
                  })
                : { id, kind: 'user' as const },
              name: title,
              initials: initials(title),
              ...peerAvatar(id, entity),
              readAt: item.date,
            };
          })
          .sort((left, right) => right.readAt - left.readAt),
      };
    },
  );
  const getReactionPeople = Effect.fn('WebTelegramTransport.getReactionPeople')(function* (
    peer: TelegramPeer,
    messageId: number,
    emoji: string,
  ): Effect.fn.Return<TelegramReactionPeople, MtprotoError> {
    const customEmojiId = emoji.startsWith('custom:') ? emoji.slice('custom:'.length) : undefined;
    const result = yield* (yield* getClient)
      .invoke(
        Api.messages.GetMessageReactionsList({
          peer: toInputPeer(peer),
          id: messageId,
          reaction: customEmojiId
            ? Api.ReactionCustomEmoji({ documentId: BigInt(customEmojiId) })
            : Api.ReactionEmoji({ emoticon: emoji }),
          limit: 50,
        }),
      )
      .pipe(
        Effect.catch((error) =>
          telegramRpcErrorMessage(error) === 'BROADCAST_FORBIDDEN'
            ? Effect.succeed(undefined)
            : Effect.fail(error),
        ),
      );
    if (!result) return { people: [], count: 0, anonymous: true };
    rememberEntities(result.users, result.chats);
    return {
      people: result.reactions.flatMap((reaction) => {
        const peer = mapPeer(reaction.peerId, state.entities);
        if (!peer) return [];
        const entity = state.entities.get(peer.id);
        const title = entityTitle(entity) || 'Deleted account';
        return [
          {
            id: peer.id,
            peer,
            name: Api.User.is(entity) && entity.self ? 'You' : title,
            initials: initials(title),
            ...peerAvatar(peer.id, entity),
          },
        ];
      }),
      count: result.count,
    };
  });
  const setReaction = Effect.fn('WebTelegramTransport.setReaction')(function* (
    peer: TelegramPeer,
    messageId: number,
    emoji?: string,
  ) {
    const customEmojiId = emoji?.startsWith('custom:') ? emoji.slice('custom:'.length) : undefined;
    const result = yield* (yield* getClient).invoke(
      Api.messages.SendReaction({
        peer: toInputPeer(peer),
        msgId: messageId,
        reaction: customEmojiId
          ? [Api.ReactionCustomEmoji({ documentId: BigInt(customEmojiId) })]
          : emoji
            ? [Api.ReactionEmoji({ emoticon: emoji })]
            : [],
        addToRecent: true,
      }),
    );
    return { updateBatches: toUpdateBatches(result) };
  });
  const deleteMessages = Effect.fn('WebTelegramTransport.deleteMessages')(function* (
    peer: TelegramPeer,
    messageIds: number[],
    revoke: boolean,
  ): Effect.fn.Return<TransportMutationResult, MtprotoError> {
    let result: Tl.messages.AffectedMessages;
    if (peer.kind === 'channel') {
      if (!revoke) {
        return yield* Effect.fail(
          createMtprotoError('protocol', 'Channel messages can only be deleted for everyone.'),
        );
      }
      result = yield* (yield* getClient).invoke(
        Api.channels.DeleteMessages({ channel: inputChannel(peer), id: messageIds }),
      );
      for (const messageId of messageIds) forgetMessageMedia(peer.id, messageId);
    } else {
      result = yield* (yield* getClient).invoke(
        Api.messages.DeleteMessages({ id: messageIds, ...(revoke ? { revoke: true } : {}) }),
      );
      for (const messageId of messageIds) forgetMessageMedia(peer.id, messageId);
    }
    return {
      updateBatches: [
        {
          updates: [
            {
              type: 'delete-messages',
              pts: result.pts,
              ptsCount: result.ptsCount,
              ...(peer.kind === 'channel' ? { channelScoped: true as const } : {}),
              peerId: peer.id,
              messageIds,
            },
          ],
        },
      ],
    };
  });
  const editMessage = Effect.fn('WebTelegramTransport.editMessage')(function* (
    peer: TelegramPeer,
    messageId: number,
    text: string,
    formats?: readonly TelegramTextFormat[],
    replacement?: EditMediaOptions,
  ) {
    const media = replacement
      ? yield* uploadInputMedia(replacement.file, replacement.sendAs, false, replacement.onProgress)
      : undefined;
    const result = yield* (yield* getClient)
      .invoke(
        Api.messages.EditMessage({
          peer: toInputPeer(peer),
          id: messageId,
          message: text,
          ...(formats?.length ? { entities: inputEntities(formats) } : {}),
          ...(media ? { media } : {}),
        }),
      )
      .pipe(
        Effect.catch((error) =>
          // The requested content is already on the server, including when an
          // earlier edit succeeded but its response never reached this client.
          telegramRpcErrorMessage(error) === 'MESSAGE_NOT_MODIFIED'
            ? Effect.succeed(undefined)
            : Effect.fail(error),
        ),
      );
    const message = (result ? messagesFromUpdates(result) : [])
      .map((candidate) => mapMessage(candidate))
      .find((candidate): candidate is TelegramMessage => Boolean(candidate));
    const updateBatches = result ? toUpdateBatches(result) : [];
    if (message) return { message, updateBatches };
    const history = yield* getHistoryAround(peer, messageId, 3);
    const fallback = history.messages.find(({ id }) => id === messageId);
    if (!fallback)
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram accepted the edit but returned no message.'),
      );
    return { message: fallback, updateBatches };
  });
  const forwardMessages = Effect.fn('WebTelegramTransport.forwardMessages')(function* (
    fromPeer: TelegramPeer,
    toPeer: TelegramPeer,
    messages: readonly { messageId: number; randomId: string }[],
    options?: TelegramForwardOptions,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.ForwardMessages({
        ...(options?.hideAuthor || options?.hideCaption ? { dropAuthor: true as const } : {}),
        ...(options?.hideCaption ? { dropMediaCaptions: true as const } : {}),
        fromPeer: toInputPeer(fromPeer),
        id: messages.map(({ messageId }) => messageId),
        randomId: messages.map(({ randomId }) => telegramLong(randomId)),
        toPeer: toInputPeer(toPeer),
        ...(options?.topMessageId !== undefined ? { topMsgId: options.topMessageId } : {}),
      }),
    );
    const returned = messagesFromUpdates(result)
      .map((message) => mapMessage(message))
      .filter(
        (message): message is TelegramMessage => message?.peerId === toPeer.id && message.outgoing,
      )
      .sort((a, b) => a.id - b.id);
    const assigned =
      Api.Updates.is(result) || Api.UpdatesCombined.is(result)
        ? new Map(
            result.updates.flatMap((update) =>
              Api.UpdateMessageID.is(update)
                ? [[update.randomId.toString(), update.id] as const]
                : [],
            ),
          )
        : new Map<string, number>();
    const sentMessages = yield* Effect.forEach(messages, ({ randomId }, index) =>
      Effect.gen(function* () {
        const id = assigned.get(randomId);
        const message =
          id !== undefined
            ? (returned.find((message) => message.id === id) ?? (yield* getMessageById(toPeer, id)))
            : returned.length === messages.length
              ? returned[index]
              : undefined;
        if (!message)
          return yield* Effect.fail(
            createMtprotoError(
              'protocol',
              'Telegram accepted the forward but returned an incomplete message list.',
            ),
          );
        return { ...message, randomId };
      }),
    );
    return { messages: sentMessages, updateBatches: toUpdateBatches(result, sentMessages) };
  });
  const forwardMessage = Effect.fn('WebTelegramTransport.forwardMessage')(function* (
    fromPeer: TelegramPeer,
    toPeer: TelegramPeer,
    messageId: number,
    randomId: string,
    options?: TelegramForwardOptions,
  ) {
    const result = yield* (yield* getClient).invoke(
      Api.messages.ForwardMessages({
        ...(options?.hideAuthor || options?.hideCaption ? { dropAuthor: true as const } : {}),
        ...(options?.hideCaption ? { dropMediaCaptions: true as const } : {}),
        fromPeer: toInputPeer(fromPeer),
        id: [messageId],
        randomId: [telegramLong(randomId)],
        toPeer: toInputPeer(toPeer),
        ...(options?.topMessageId !== undefined ? { topMsgId: options.topMessageId } : {}),
      }),
    );
    return yield* mapOutgoingSendResult(
      result,
      toPeer,
      randomId,
      'Telegram accepted the forward but returned no message.',
    );
  });
  function mapUpdateEnvelope(raw: unknown): TransportUpdateBatch {
    if (sessionGapEvent.is(raw)) return { updates: [{ type: 'too-long' }] };
    if (connectionStateEvent.is(raw)) {
      return {
        updates: raw.state === 'connected' ? [] : [{ type: 'connection-state', connected: false }],
      };
    }
    if (Api.UpdatesTooLong.is(raw)) return { updates: [{ type: 'too-long' }] };
    if (Api.UpdateShortMessage.is(raw)) {
      const peerId = `u:${raw.userId}`;
      const entity = state.entities.get(peerId);
      const saved = Api.User.is(entity) && entity.self;
      return {
        date: raw.date,
        updates: [
          {
            type: 'new-message',
            pts: raw.pts,
            ptsCount: raw.ptsCount,
            message: {
              id: raw.id,
              peerId,
              senderId: saved ? peerId : raw.out ? 'self' : peerId,
              savedPeerId: saved
                ? (toPeerId(raw.fwdFrom?.savedFromPeer) ??
                  (raw.fwdFrom?.fromId ? peerId : raw.fwdFrom?.fromName ? 'u:2666000' : peerId))
                : undefined,
              text: raw.message,
              date: raw.date,
              outgoing: Boolean(raw.out),
              mediaUnread: Boolean(raw.mediaUnread),
              unreadMention: Boolean(raw.mentioned && raw.mediaUnread),
              topicId:
                Api.MessageReplyHeader.is(raw.replyTo) && raw.replyTo.forumTopic
                  ? (raw.replyTo.replyToTopId ?? raw.replyTo.replyToMsgId)
                  : undefined,
              replyToId: Api.MessageReplyHeader.is(raw.replyTo)
                ? raw.replyTo.replyToMsgId
                : undefined,
              replyQuote: Api.MessageReplyHeader.is(raw.replyTo)
                ? raw.replyTo.quoteText
                : undefined,
              mentions: mapMentions(raw.entities),
              links: mapLinks(raw.entities),
              formats: mapFormats(raw.entities),
              forwardedFrom: mapForwardedFrom(raw.fwdFrom),
            },
          },
        ],
      };
    }
    if (Api.UpdateShortChatMessage.is(raw)) {
      return {
        date: raw.date,
        updates: [
          {
            type: 'new-message',
            pts: raw.pts,
            ptsCount: raw.ptsCount,
            message: {
              id: raw.id,
              peerId: `g:${raw.chatId}`,
              senderId: raw.out ? 'self' : `u:${raw.fromId}`,
              text: raw.message,
              date: raw.date,
              outgoing: Boolean(raw.out),
              mediaUnread: Boolean(raw.mediaUnread),
              unreadMention: Boolean(raw.mentioned && raw.mediaUnread),
              topicId:
                Api.MessageReplyHeader.is(raw.replyTo) && raw.replyTo.forumTopic
                  ? (raw.replyTo.replyToTopId ?? raw.replyTo.replyToMsgId)
                  : undefined,
              replyToId: Api.MessageReplyHeader.is(raw.replyTo)
                ? raw.replyTo.replyToMsgId
                : undefined,
              replyQuote: Api.MessageReplyHeader.is(raw.replyTo)
                ? raw.replyTo.quoteText
                : undefined,
              mentions: mapMentions(raw.entities),
              links: mapLinks(raw.entities),
              formats: mapFormats(raw.entities),
              forwardedFrom: mapForwardedFrom(raw.fwdFrom),
            },
          },
        ],
      };
    }
    if (Api.UpdatesCombined.is(raw)) {
      rememberEntities(raw.users, raw.chats);
      const randomIds = randomIdsByMessageId(raw.updates);
      return {
        updates: raw.updates.flatMap((update) => mapUpdate(update, randomIds)),
        date: raw.date,
        seqStart: raw.seqStart,
        seq: raw.seq,
      };
    }
    if (Api.Updates.is(raw)) {
      rememberEntities(raw.users, raw.chats);
      const randomIds = randomIdsByMessageId(raw.updates);
      return {
        updates: raw.updates.flatMap((update) => mapUpdate(update, randomIds)),
        date: raw.date,
        seq: raw.seq,
      };
    }
    if (Api.UpdateShort.is(raw)) {
      return { updates: mapUpdate(raw.update), date: raw.date };
    }
    if (Api.UpdateShortSentMessage.is(raw)) return { updates: [], date: raw.date };
    return { updates: mapUpdate(raw as Tl.TypeUpdate) };
  }
  function mapUpdate(
    update: Tl.TypeUpdate,
    randomIds: ReadonlyMap<number, string> = new Map(),
  ): TransportUpdate[] {
    if (Api.UpdateMessageID.is(update)) {
      return [
        { type: 'message-id-assigned', messageId: update.id, randomId: update.randomId.toString() },
      ];
    }
    if (Api.UpdatePtsChanged.is(update)) return [{ type: 'too-long' }];
    if (Api.UpdateNewMessage.is(update) || Api.UpdateNewChannelMessage.is(update)) {
      const message = mapMessage(update.message);
      const randomId = message ? randomIds.get(message.id) : undefined;
      return message
        ? [
            {
              type: 'new-message',
              pts: update.pts,
              ptsCount: update.ptsCount,
              channelScoped: Api.UpdateNewChannelMessage.is(update),
              message: randomId ? { ...message, randomId } : message,
            },
          ]
        : [];
    }
    if (Api.UpdateEditMessage.is(update) || Api.UpdateEditChannelMessage.is(update)) {
      const message = mapMessage(update.message);
      return message
        ? [
            {
              type: 'edit-message',
              pts: update.pts,
              ptsCount: update.ptsCount,
              channelScoped: Api.UpdateEditChannelMessage.is(update),
              message,
            },
          ]
        : [];
    }
    if (update._ === 'updateWebPage' || update._ === 'updateChannelWebPage') {
      const webpageUpdate = update as Tl.UpdateWebPage | Tl.UpdateChannelWebPage;
      if (!Api.WebPage.is(webpageUpdate.webpage)) {
        return [
          {
            type: 'pts-advanced',
            pts: webpageUpdate.pts,
            ptsCount: webpageUpdate.ptsCount,
            ...(update._ === 'updateChannelWebPage' ? { channelScoped: true } : {}),
          },
        ];
      }
      const linkPreview = refreshRememberedWebPage(webpageUpdate.webpage);
      return linkPreview
        ? [
            {
              type: 'web-page-updated',
              pts: webpageUpdate.pts,
              ptsCount: webpageUpdate.ptsCount,
              ...(update._ === 'updateChannelWebPage'
                ? {
                    channelScoped: true,
                    peerId: `c:${(webpageUpdate as Tl.UpdateChannelWebPage).channelId}`,
                  }
                : {}),
              webPageId: webpageUpdate.webpage.id.toString(),
              linkPreview,
            },
          ]
        : [];
    }
    if (Api.UpdateDeleteMessages.is(update)) {
      return [
        {
          type: 'delete-messages',
          pts: update.pts,
          ptsCount: update.ptsCount,
          messageIds: [...update.messages],
        },
      ];
    }
    if (Api.UpdateDeleteChannelMessages.is(update)) {
      return [
        {
          type: 'delete-messages',
          pts: update.pts,
          ptsCount: update.ptsCount,
          channelScoped: true,
          peerId: `c:${update.channelId}`,
          messageIds: [...update.messages],
        },
      ];
    }
    if (Api.UpdateReadHistoryInbox.is(update)) {
      const peerId = toPeerId(update.peer);
      return peerId
        ? [
            {
              type: 'read-history',
              pts: update.pts,
              ptsCount: update.ptsCount,
              peerId,
              maxMessageId: update.maxId,
              direction: 'inbox',
              stillUnreadCount: update.stillUnreadCount,
            },
          ]
        : [];
    }
    if (Api.UpdateReadMessagesContents.is(update)) {
      return [
        {
          type: 'read-message-contents',
          messageIds: [...update.messages],
          pts: update.pts,
          ptsCount: update.ptsCount,
        },
      ];
    }
    if (Api.UpdateChannelReadMessagesContents.is(update)) {
      return [
        {
          type: 'read-message-contents',
          peerId: `c:${update.channelId}`,
          messageIds: [...update.messages],
          pts: 0,
          ptsCount: 0,
          channelScoped: true,
        },
      ];
    }
    if (Api.UpdateReadHistoryOutbox.is(update)) {
      const peerId = toPeerId(update.peer);
      return peerId
        ? [
            {
              type: 'read-history',
              pts: update.pts,
              ptsCount: update.ptsCount,
              peerId,
              maxMessageId: update.maxId,
              direction: 'outbox',
            },
          ]
        : [];
    }
    if (
      Api.UpdateReadChannelDiscussionInbox.is(update) ||
      Api.UpdateReadChannelDiscussionOutbox.is(update)
    ) {
      return [{ type: 'forum-topics-invalidated', peerId: `c:${update.channelId}`, read: true }];
    }
    if (Api.UpdateReadChannelInbox.is(update)) {
      return [
        {
          type: 'read-history',
          pts: update.pts,
          ptsCount: 0,
          channelScoped: true,
          peerId: `c:${update.channelId}`,
          maxMessageId: update.maxId,
          direction: 'inbox',
          stillUnreadCount: update.stillUnreadCount,
        },
      ];
    }
    if (Api.UpdateReadChannelOutbox.is(update)) {
      return [
        {
          type: 'read-history',
          pts: 0,
          ptsCount: 0,
          channelScoped: true,
          peerId: `c:${update.channelId}`,
          maxMessageId: update.maxId,
          direction: 'outbox',
        },
      ];
    }
    if (Api.UpdateMessagePoll.is(update))
      return [
        {
          type: 'poll-changed',
          pollId: update.pollId.toString(),
          peerId: update.peer ? toPeerId(update.peer) : undefined,
          messageId: update.msgId,
          poll: update.poll ? mapPoll(update.poll, update.results) : undefined,
          results: mapPollResults(update.results),
        },
      ];
    if (Api.UpdateMessageReactions.is(update)) {
      const peerId = toPeerId(update.peer);
      return peerId
        ? [
            {
              type: 'reaction-changed',
              peerId,
              messageId: update.msgId,
              reactions: mapReactions(update.reactions),
              reactionsAsTags: Boolean(update.reactions.reactionsAsTags),
              unreadReaction: Boolean(
                update.reactions.recentReactions?.some(
                  (reaction) => reaction.unread && !reaction.my,
                ),
              ),
            },
          ]
        : [];
    }
    if (Api.UpdateMessageWidgetData.is(update)) {
      const peerId = toPeerId(update.peer);
      return peerId
        ? [
            {
              type: 'widget-data',
              peerId,
              messageId: update.msgId,
              publicData: update.publicData,
              chatData: update.chatData,
              pts: update.pts,
              ptsCount: update.ptsCount,
            },
          ]
        : [];
    }
    if (Api.UpdatePendingJoinRequests.is(update)) {
      const peerId = toPeerId(update.peer);
      return peerId ? [{ type: 'join-requests-invalidated', peerId }] : [];
    }
    if (
      Api.UpdatePinnedForumTopic.is(update) ||
      Api.UpdatePinnedForumTopics.is(update) ||
      Api.UpdateEditForumTopic.is(update)
    ) {
      const peerId = toPeerId(update.peer);
      return peerId ? [{ type: 'forum-topics-invalidated', peerId }] : [];
    }
    if (Api.UpdateUserTyping.is(update)) {
      const action = update.action;
      if (Api.SendMessageStopDraftAction.is(action)) {
        return [
          {
            type: 'live-draft-stopped',
            id: `u:${update.userId}:${update.topMsgId ?? 0}:${action.randomId}`,
          },
        ];
      }
      if (
        Api.SendMessageTextDraftAction.is(action) ||
        Api.SendMessageRichMessageDraftAction.is(action)
      ) {
        const peerId = `u:${update.userId}`;
        return [
          {
            type: 'live-draft',
            draft: {
              id: `${peerId}:${update.topMsgId ?? 0}:${action.randomId}`,
              peerId,
              topicId: update.topMsgId,
              canStop: Boolean(action.canStop),
              keepOnStop: Boolean(action.keepOnStop),
              text: Api.SendMessageTextDraftAction.is(action) ? action.text.text : '',
              formats: Api.SendMessageTextDraftAction.is(action)
                ? mapFormats(action.text.entities)
                : undefined,
              links: Api.SendMessageTextDraftAction.is(action)
                ? mapLinks(action.text.entities)
                : undefined,
              richMessage: Api.SendMessageRichMessageDraftAction.is(action)
                ? mapRichMessage(action.richMessage)
                : undefined,
            },
          },
        ];
      }
      return [
        activityUpdate(`u:${update.userId}`, `u:${update.userId}`, update.action, update.topMsgId),
      ];
    }
    if (Api.UpdateChatUserTyping.is(update)) {
      return [
        activityUpdate(`g:${update.chatId}`, toPeerId(update.fromId) ?? 'unknown', update.action),
      ];
    }
    if (Api.UpdateChannelUserTyping.is(update)) {
      return [
        activityUpdate(
          `c:${update.channelId}`,
          toPeerId(update.fromId) ?? 'unknown',
          update.action,
          update.topMsgId,
        ),
      ];
    }
    if (Api.UpdateUserStatus.is(update)) {
      return [
        {
          type: 'presence-changed',
          peerId: `u:${update.userId}`,
          ...mapUserPresence(update.status),
        },
      ];
    }
    if (update._ === 'updateUserName') {
      return [
        { type: 'peer-metadata-changed', peerId: `u:${(update as Tl.UpdateUserName).userId}` },
      ];
    }
    if (update._ === 'updatePeerBlocked') {
      const peerId = toPeerId((update as Tl.UpdatePeerBlocked).peerId);
      return peerId ? [{ type: 'peer-metadata-changed', peerId }] : [];
    }
    if (
      Api.UpdateNotifySettings.is(update) &&
      Api.NotifyPeer.is(update.peer) &&
      Api.PeerNotifySettings.is(update.notifySettings)
    ) {
      const peerId = toPeerId(update.peer.peer);
      return peerId
        ? [
            {
              type: 'mute-changed',
              peerId,
              muted: isMuted(
                update.notifySettings,
                mapPeer(update.peer.peer, state.entities),
                state.entities.get(peerId),
              ),
            },
          ]
        : [];
    }
    if (Api.UpdateNotifySettings.is(update) && Api.PeerNotifySettings.is(update.notifySettings)) {
      const kind = Api.NotifyUsers.is(update.peer)
        ? 'users'
        : Api.NotifyChats.is(update.peer)
          ? 'groups'
          : Api.NotifyBroadcasts.is(update.peer)
            ? 'channels'
            : undefined;
      if (kind) {
        state.notifyDefaults.set(kind, update.notifySettings);
        state.notifyDefaultsLoaded = true;
        return [{ type: 'dialog-list-invalidated' }];
      }
    }
    if (
      Api.UpdateDialogFilter.is(update) ||
      Api.UpdateDialogFilters.is(update) ||
      Api.UpdateDialogFilterOrder.is(update)
    )
      return [{ type: 'chat-folders-invalidated' }];
    if (Api.UpdateDialogUnreadMark.is(update) && Api.DialogPeer.is(update.peer)) {
      const peerId = toPeerId(update.peer.peer);
      return peerId ? [{ type: 'dialog-unread-mark', peerId, unread: Boolean(update.unread) }] : [];
    }
    if (Api.UpdateDialogPinned.is(update) || Api.UpdatePinnedDialogs.is(update)) {
      return [{ type: 'dialog-list-invalidated' }];
    }
    if (Api.UpdateFolderPeers.is(update)) {
      return [
        {
          type: 'dialog-folders-changed',
          pts: update.pts,
          ptsCount: update.ptsCount,
          folders: update.folderPeers.flatMap(({ peer, folderId }) => {
            const peerId = toPeerId(peer);
            return peerId ? [{ peerId, folderId }] : [];
          }),
        },
      ];
    }
    if (
      Api.UpdateSavedReactionTags.is(update) ||
      Api.UpdateSavedDialogPinned.is(update) ||
      Api.UpdatePinnedSavedDialogs.is(update)
    )
      return [{ type: 'saved-messages-invalidated' }];
    if (Api.UpdateSavedGifs.is(update)) {
      return [{ type: 'expression-index-changed', kind: 'gifs' }];
    }
    if (
      Api.UpdateNewStickerSet.is(update) ||
      Api.UpdateStickerSetsOrder.is(update) ||
      Api.UpdateStickerSets.is(update) ||
      Api.UpdateRecentStickers.is(update) ||
      Api.UpdateFavedStickers.is(update) ||
      Api.UpdateMoveStickerSetToTop.is(update)
    ) {
      return [{ type: 'expression-index-changed', kind: 'stickers' }];
    }
    if (Api.UpdatePinnedMessages.is(update)) {
      const peerId = toPeerId(update.peer);
      return peerId
        ? [
            {
              type: 'pinned-messages',
              pts: update.pts,
              ptsCount: update.ptsCount,
              peerId,
              messageIds: [...update.messages],
              pinned: Boolean(update.pinned),
            },
          ]
        : [];
    }
    if (Api.UpdatePinnedChannelMessages.is(update)) {
      return [
        {
          type: 'pinned-messages',
          pts: update.pts,
          ptsCount: update.ptsCount,
          channelScoped: true,
          peerId: `c:${update.channelId}`,
          messageIds: [...update.messages],
          pinned: Boolean(update.pinned),
        },
      ];
    }
    if (Api.UpdateChannelTooLong.is(update)) {
      return [{ type: 'channel-too-long', peerId: `c:${update.channelId}` }];
    }
    if (Api.UpdateWebViewResultSent.is(update))
      return [{ type: 'web-app-result', queryId: update.queryId.toString() }];
    if (Api.UpdateBotCommands.is(update)) {
      const peerId = toPeerId(update.peer);
      return peerId ? [{ type: 'bot-commands-changed', peerId, botId: `u:${update.botId}` }] : [];
    }
    return [];
  }
  function mapCursor(state: Tl.updates.State): SyncCursor {
    return { pts: state.pts, qts: state.qts, date: state.date, seq: state.seq };
  }
  function mapActivity(action: Tl.TypeSendMessageAction): TelegramActivityKind {
    if (
      Api.SendMessageUploadPhotoAction.is(action) ||
      Api.SendMessageUploadVideoAction.is(action) ||
      Api.SendMessageUploadDocumentAction.is(action) ||
      Api.SendMessageUploadAudioAction.is(action) ||
      Api.SendMessageUploadRoundAction.is(action)
    ) {
      return 'uploading';
    }
    if (
      Api.SendMessageRecordAudioAction.is(action) ||
      Api.SendMessageRecordVideoAction.is(action) ||
      Api.SendMessageRecordRoundAction.is(action)
    ) {
      return 'recording';
    }
    if (Api.SendMessageChooseStickerAction.is(action)) return 'choosing-sticker';
    return 'typing';
  }
  function activityUpdate(
    peerId: string,
    senderId: string,
    action: Tl.TypeSendMessageAction,
    topicId?: number,
  ): TransportUpdate {
    const senderName = entityTitle(state.entities.get(senderId));
    const info = {
      peerId,
      senderId,
      ...(senderName && { senderName }),
      ...(topicId && { topicId }),
    };
    return Api.SendMessageCancelAction.is(action)
      ? { type: 'activity-ended', ...info }
      : { type: 'activity', activity: { ...info, kind: mapActivity(action) } };
  }
  function mapMessage(message: Tl.TypeMessage): TelegramMessage | undefined {
    if (Api.MessageService.is(message)) {
      const peerId = toPeerId(message.peerId);
      if (!peerId) return undefined;
      const peer = peerFromId(peerId, state.entities);
      const peerEntity = state.entities.get(peerId);
      const senderId = toPeerId(message.fromId) ?? (message.out ? 'self' : peerId);
      const sender = state.entities.get(senderId);
      const senderName = entityTitle(sender);
      const service = mapServiceAction(message.action, senderId);
      return {
        id: message.id,
        peerId,
        ...(peer ? { peer } : {}),
        ...(entityTitle(peerEntity) ? { peerTitle: entityTitle(peerEntity) } : {}),
        ...(peer ? { permissions: mapDialogPermissions(peer, peerEntity) } : {}),
        senderId,
        ...(senderName ? { senderName } : {}),
        ...senderAvatar(senderId, sender),
        ...senderRole(peerId, senderId),
        text: service.text,
        date: message.date,
        outgoing: Boolean(message.out),
        mediaUnread: Boolean(message.mediaUnread),
        unreadMention: Boolean(message.mentioned && message.mediaUnread),
        unreadReaction: Boolean(
          message.reactions?.recentReactions?.some((reaction) => reaction.unread && !reaction.my),
        ),
        topicId:
          Api.MessageReplyHeader.is(message.replyTo) && message.replyTo.forumTopic
            ? (message.replyTo.replyToTopId ?? message.replyTo.replyToMsgId)
            : undefined,
        replyToId: Api.MessageReplyHeader.is(message.replyTo)
          ? message.replyTo.replyToMsgId
          : undefined,
        reactions: mapReactions(message.reactions),
        service,
      };
    }
    if (!Api.Message.is(message)) return undefined;
    const peerId = toPeerId(message.peerId);
    if (!peerId) return undefined;
    const peer = peerFromId(peerId, state.entities);
    const mediaKey = `${peerId}:${message.id}`;
    if (message.richMessage) {
      const richMedia = new Map<string, Tl.TypeMessageMedia>();
      for (const photo of message.richMessage.photos) {
        if (Api.Photo.is(photo))
          richMedia.set(`photo:${photo.id}`, Api.MessageMediaPhoto({ photo }));
      }
      for (const document of message.richMessage.documents) {
        if (Api.Document.is(document))
          richMedia.set(`document:${document.id}`, Api.MessageMediaDocument({ document }));
      }
      rememberBounded(state.richMessageMedia, mediaKey, richMedia, MAX_MESSAGE_MEDIA_ENTRIES);
    } else {
      state.richMessageMedia.delete(mediaKey);
    }

    if (message.media) {
      if (Api.MessageMediaStory.is(message.media)) {
        const storyItem = resolveStoryItem(message.media);
        if (Api.StoryItem.is(storyItem) && storyItem.media) {
          rememberBounded(state.messageMedia, mediaKey, storyItem.media, MAX_MESSAGE_MEDIA_ENTRIES);
        } else {
          rememberBounded(state.messageMedia, mediaKey, message.media, MAX_MESSAGE_MEDIA_ENTRIES);
        }
      } else {
        rememberBounded(state.messageMedia, mediaKey, message.media, MAX_MESSAGE_MEDIA_ENTRIES);
      }
    } else {
      state.messageMedia.delete(mediaKey);
    }
    if (
      Api.MessageMediaWebPage.is(message.media) &&
      Api.WebPage.is(message.media.webpage) &&
      Api.Photo.is(message.media.webpage.photo)
    ) {
      rememberBounded(
        state.linkPreviewPhotos,

        mediaKey,
        message.media.webpage.photo,
        MAX_MESSAGE_MEDIA_ENTRIES,
      );
    } else {
      state.linkPreviewPhotos.delete(mediaKey);
    }
    const links = mapLinks(message.entities);
    const senderId = toPeerId(message.fromId) ?? (message.out ? 'self' : peerId);
    const sender = state.entities.get(senderId);
    const peerEntity = state.entities.get(peerId);
    const senderName = entityTitle(sender);
    const keyboardBot = state.entities.get(
      message.viaBotId !== undefined ? `u:${message.viaBotId}` : senderId,
    );
    const botUsername =
      Api.User.is(keyboardBot) && keyboardBot.bot ? keyboardBot.username : undefined;
    const mapped: TelegramMessage = {
      id: message.id,
      peerId,
      ...(peer ? { peer } : {}),
      ...(entityTitle(peerEntity) ? { peerTitle: entityTitle(peerEntity) } : {}),
      ...(peer ? { permissions: mapDialogPermissions(peer, peerEntity) } : {}),
      senderId,
      ...(senderName ? { senderName } : {}),
      ...senderAvatar(senderId, sender),
      ...senderRole(peerId, senderId, message.postAuthor),
      text: message.message,
      date: message.date,
      outgoing: Boolean(message.out),
      mediaUnread: Boolean(message.mediaUnread),
      unreadMention: Boolean(message.mentioned && message.mediaUnread),
      unreadReaction: Boolean(
        message.reactions?.recentReactions?.some((reaction) => reaction.unread && !reaction.my),
      ),
      protected: Boolean(
        message.noforwards ||
        ((Api.Chat.is(peerEntity) || Api.Channel.is(peerEntity)) && peerEntity.noforwards),
      ),
      editedAt: message.editDate,
      groupedId: message.groupedId?.toString(),
      forwardedFrom: mapForwardedFrom(message.fwdFrom),
      savedPeerId:
        toPeerId(message.savedPeerId) ??
        (Api.User.is(peerEntity) && peerEntity.self
          ? (toPeerId(message.fwdFrom?.savedFromPeer) ??
            (message.fwdFrom?.fromId ? peerId : message.fwdFrom?.fromName ? 'u:2666000' : peerId))
          : undefined),
      reactionsAsTags: Boolean(message.reactions?.reactionsAsTags),
      topicId:
        Api.MessageReplyHeader.is(message.replyTo) && message.replyTo.forumTopic
          ? (message.replyTo.replyToTopId ?? message.replyTo.replyToMsgId)
          : undefined,
      replyToId: Api.MessageReplyHeader.is(message.replyTo)
        ? message.replyTo.replyToMsgId
        : undefined,
      replyQuote: Api.MessageReplyHeader.is(message.replyTo)
        ? (message.replyTo.quoteText ?? message.replyTo.quoteRich?.map(richTextValue).join(''))
        : undefined,
      comments:
        message.replies?.comments && message.replies.channelId !== undefined
          ? { count: message.replies.replies, channelId: `c:${message.replies.channelId}` }
          : undefined,
      botKeyboard: mapBotKeyboard(
        message.replyMarkup,
        botUsername,
        Api.User.is(keyboardBot) && keyboardBot.bot
          ? peerFromId(`u:${keyboardBot.id}`, state.entities)
          : undefined,
      ),
      widget: Api.MessageMediaWidget.is(message.media)
        ? {
            html: (() => {
              try {
                return decodeWidgetPayload(message.media.payload);
              } catch {
                return '';
              }
            })(),
            width: message.media.width,
            height: message.media.height,
            canQuery: Boolean(message.media.canQuery),
            isCopy: Boolean(message.media.isCopy),
            backgroundQuery: Boolean(message.media.backgroundQuery),
            ...(message.media.chatData !== undefined ? { chatData: message.media.chatData } : {}),
            ...(message.media.publicData !== undefined
              ? { publicData: message.media.publicData }
              : {}),
          }
        : undefined,
      media: mapMedia(message.media),
      story: mapStory(message.media),
      contact: mapContact(message.media),
      poll: Api.MessageMediaPoll.is(message.media)
        ? mapPoll(message.media.poll, message.media.results)
        : undefined,
      reactions: mapReactions(message.reactions),
      mentions: mapMentions(message.entities),
      links,
      linkPreview: mapLinkPreview(message.media),
      formats: mapFormats(message.entities),
      richMessage: mapRichMessage(message.richMessage),
      pinned: message.pinned,
    };
    return { ...mapped, contentDiagnostic: describeMessageContent(message, mapped) };
  }
  function mapForwardedFrom(
    header: Tl.TypeMessageFwdHeader | undefined,
  ): TelegramMessage['forwardedFrom'] {
    if (!header) return undefined;
    const source = header.fromId ?? header.savedFromId ?? header.savedFromPeer;
    const peerId = toPeerId(source);
    const savedPeerId = toPeerId(header.savedFromPeer);
    const name =
      header.fromName ||
      (peerId ? entityTitle(state.entities.get(peerId)) : '') ||
      header.savedFromName ||
      header.postAuthor ||
      peerId;
    if (!name) return undefined;
    const messageId = header.channelPost ?? header.savedFromMsgId;
    const entity = peerId ? state.entities.get(peerId) : undefined;
    const jumpPeerId = header.channelPost !== undefined ? peerId : (savedPeerId ?? peerId);
    const username = entityUsername(jumpPeerId ? state.entities.get(jumpPeerId) : undefined);
    const avatar = peerId ? peerAvatar(peerId, entity) : undefined;
    return {
      name,
      ...(peerId ? { peerId } : {}),
      ...(header.channelPost === undefined && savedPeerId && savedPeerId !== peerId
        ? { savedPeerId }
        : {}),
      ...(messageId !== undefined ? { messageId } : {}),
      ...(username ? { username } : {}),
      ...avatar,
    };
  }
  function peerAvatar(peerId: string, entity: Tl.TypeUser | Tl.TypeChat | undefined) {
    const photo = Api.User.is(entity)
      ? Api.UserProfilePhoto.is(entity.photo)
        ? entity.photo
        : undefined
      : Api.Chat.is(entity) || Api.Channel.is(entity)
        ? Api.ChatPhoto.is(entity.photo)
          ? entity.photo
          : undefined
        : undefined;
    return {
      hasAvatar: Boolean(photo),
      ...(photo ? { avatarId: photo.photoId.toString() } : {}),
      color: peerColor(peerId, entity),
    };
  }
  function mapServiceAction(
    action: Tl.TypeMessageAction,
    actorId: string,
  ): NonNullable<TelegramMessage['service']> {
    const actor = servicePeerName(actorId);
    const base = { actorId };
    if (Api.MessageActionChatCreate.is(action)) {
      return {
        ...base,
        kind: 'chat-created',
        title: action.title,
        text: `${actor} created the group "${action.title}"`,
      };
    }
    if (Api.MessageActionChannelCreate.is(action)) {
      return {
        ...base,
        kind: 'chat-created',
        title: action.title,
        text: `${actor} created the channel "${action.title}"`,
      };
    }
    if (Api.MessageActionChatEditTitle.is(action)) {
      return {
        ...base,
        kind: 'title-changed',
        title: action.title,
        text: `${actor} changed the chat name to "${action.title}"`,
      };
    }
    if (Api.MessageActionChatEditPhoto.is(action)) {
      return { ...base, kind: 'photo-changed', text: `${actor} changed the chat photo` };
    }
    if (Api.MessageActionChatDeletePhoto.is(action)) {
      return { ...base, kind: 'photo-removed', text: `${actor} removed the chat photo` };
    }
    if (Api.MessageActionChatAddUser.is(action)) {
      const users = action.users.map((id) => serviceUser(id));
      const targetUserIds = users.map(({ id }) => id);
      const targets = serviceNameList(users.map(({ name }) => name));
      const joined = targetUserIds.length === 1 && targetUserIds[0] === actorId;
      return {
        ...base,
        kind: 'users-added',
        targetUserIds,
        text: joined ? `${actor} joined the group` : `${actor} added ${targets}`,
      };
    }
    if (Api.MessageActionChatDeleteUser.is(action)) {
      const target = serviceUser(action.userId);
      return {
        ...base,
        kind: 'user-removed',
        targetUserIds: [target.id],
        text: target.id === actorId ? `${actor} left the group` : `${actor} removed ${target.name}`,
      };
    }
    if (Api.MessageActionChatJoinedByLink.is(action)) {
      return { ...base, kind: 'joined-by-link', text: `${actor} joined via an invite link` };
    }
    if (Api.MessageActionChatJoinedByRequest.is(action)) {
      return {
        ...base,
        kind: 'joined-by-request',
        text: `${actor} joined after their request was approved`,
      };
    }
    if (Api.MessageActionPinMessage.is(action)) {
      return { ...base, kind: 'message-pinned', text: `${actor} pinned a message` };
    }
    if (Api.MessageActionHistoryClear.is(action)) {
      return { ...base, kind: 'history-cleared', text: `${actor} cleared the chat history` };
    }
    if (Api.MessageActionSetMessagesTTL.is(action)) {
      return {
        ...base,
        kind: 'auto-delete-changed',
        text:
          action.period === 0
            ? `${actor} turned off auto-delete`
            : `${actor} set messages to auto-delete after ${serviceDuration(action.period)}`,
      };
    }
    if (Api.MessageActionTopicCreate.is(action)) {
      return {
        ...base,
        kind: 'topic-created',
        title: action.title,
        text: `${actor} created the topic "${action.title}"`,
      };
    }
    if (Api.MessageActionTopicEdit.is(action)) {
      const text = action.title
        ? `${actor} renamed the topic to "${action.title}"`
        : action.closed === true
          ? `${actor} closed the topic`
          : action.closed === false
            ? `${actor} reopened the topic`
            : action.hidden === true
              ? `${actor} hid the topic`
              : action.hidden === false
                ? `${actor} made the topic visible`
                : `${actor} changed the topic`;
      return {
        ...base,
        kind: 'topic-changed',
        ...(action.title ? { title: action.title } : {}),
        text,
      };
    }
    if (Api.MessageActionScreenshotTaken.is(action)) {
      return { ...base, kind: 'screenshot-taken', text: `${actor} took a screenshot` };
    }
    if (Api.MessageActionCustomAction.is(action)) {
      return { ...base, kind: 'custom', text: action.message };
    }
    if (Api.MessageActionContactSignUp.is(action)) {
      return { ...base, kind: 'other', text: `${actor} joined Telegram` };
    }
    if (
      Api.MessageActionChatMigrateTo.is(action) ||
      Api.MessageActionChannelMigrateFrom.is(action)
    ) {
      return { ...base, kind: 'other', text: 'This group was upgraded to a channel' };
    }
    if (Api.MessageActionGroupCallScheduled.is(action)) {
      const when = new Intl.DateTimeFormat(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(new Date(action.scheduleDate * 1000));
      return { ...base, kind: 'other', text: `${actor} scheduled a group call for ${when}` };
    }
    if (Api.MessageActionGroupCall.is(action)) {
      return {
        ...base,
        kind: 'other',
        text: action.duration
          ? `Group call ended after ${serviceDuration(action.duration)}`
          : `${actor} started a group call`,
      };
    }
    if (Api.MessageActionInviteToGroupCall.is(action)) {
      const users = action.users.map((id) => serviceUser(id));
      return {
        ...base,
        kind: 'other',
        targetUserIds: users.map(({ id }) => id),
        text: `${actor} invited ${serviceNameList(users.map(({ name }) => name))} to a group call`,
      };
    }
    if (Api.MessageActionGameScore.is(action)) {
      return { ...base, kind: 'other', text: `${actor} scored ${action.score} in a game` };
    }
    return { ...base, kind: 'other', text: 'Telegram service event' };
  }
  function serviceUser(userId: bigint) {
    const id = `u:${userId}`;
    return { id, name: servicePeerName(id) };
  }
  function servicePeerName(peerId: string) {
    if (peerId === 'self') return 'You';
    return entityTitle(state.entities.get(peerId)) || 'Someone';
  }
  function serviceNameList(names: readonly string[]) {
    if (names.length <= 1) return names[0] ?? 'someone';
    if (names.length === 2) return `${names[0]} and ${names[1]}`;
    return `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`;
  }
  function serviceDuration(seconds: number) {
    if (seconds % 86_400 === 0) {
      const days = seconds / 86_400;
      return `${days} day${days === 1 ? '' : 's'}`;
    }
    if (seconds % 3_600 === 0) {
      const hours = seconds / 3_600;
      return `${hours} hour${hours === 1 ? '' : 's'}`;
    }
    if (seconds % 60 === 0) {
      const minutes = seconds / 60;
      return `${minutes} minute${minutes === 1 ? '' : 's'}`;
    }
    return `${seconds} second${seconds === 1 ? '' : 's'}`;
  }
  function mapReactions(reactions: Tl.TypeMessageReactions | undefined): TelegramReaction[] {
    if (!Api.MessageReactions.is(reactions)) return [];
    return reactions.results.flatMap((result) => {
      if (Api.ReactionEmoji.is(result.reaction)) {
        return [
          {
            emoji: result.reaction.emoticon,
            count: result.count,
            chosen: result.chosenOrder !== undefined,
          },
        ];
      }
      if (Api.ReactionCustomEmoji.is(result.reaction)) {
        const customEmojiId = result.reaction.documentId.toString();
        return [
          {
            emoji: `custom:${customEmojiId}`,
            customEmojiId,
            count: result.count,
            chosen: result.chosenOrder !== undefined,
          },
        ];
      }
      return [];
    });
  }
  function mapBotCommands(
    botInfo: readonly Tl.BotInfo[],
    users: readonly Tl.TypeUser[],
    fallbackBotId?: string,
  ): TelegramBotCommand[] {
    const userById = new Map(
      users
        .filter((user): user is Tl.User => Api.User.is(user))
        .map((user) => [`u:${user.id}`, user]),
    );
    return botInfo.flatMap((info) => {
      const botId = info.userId !== undefined ? `u:${info.userId}` : fallbackBotId;
      const bot = botId ? userById.get(botId) : undefined;
      const botName = bot
        ? [bot.firstName, bot.lastName].filter(Boolean).join(' ') || bot.username
        : undefined;
      return (info.commands ?? []).map(({ command, description }) => ({
        command,
        description,
        ...(botId ? { botId } : {}),
        ...(bot?.username ? { botUsername: bot.username } : {}),
        ...(botName ? { botName } : {}),
      }));
    });
  }
  function mapBotKeyboard(
    markup: Tl.TypeReplyMarkup | undefined,
    botUsername?: string,
    bot?: TelegramPeer,
  ): TelegramBotKeyboard | undefined {
    if (Api.ReplyKeyboardHide.is(markup)) {
      return { kind: 'reply', rows: [], hidden: true };
    }
    if (Api.ReplyKeyboardForceReply.is(markup)) {
      return {
        kind: 'reply',
        rows: [],
        forceReply: true,
        singleUse: Boolean(markup.singleUse),
        placeholder: markup.placeholder,
      };
    }
    if (Api.ReplyKeyboardMarkup.is(markup)) {
      return {
        kind: 'reply',
        forceReply: Boolean(markup.forceReply),
        rows: markup.rows.map((row) =>
          row.buttons.map((button) => mapBotButton(button, botUsername, bot)),
        ),
        singleUse: Boolean(markup.singleUse),
        persistent: Boolean(markup.persistent),
        placeholder: markup.placeholder,
      };
    }
    if (Api.ReplyInlineMarkup.is(markup)) {
      return {
        kind: 'inline',
        forceReply: Boolean(markup.forceReply),
        rows: markup.rows.map((row) =>
          row.buttons.map((button) => mapBotButton(button, botUsername, bot)),
        ),
      };
    }
    return undefined;
  }
  function mapBotButton(
    button: Tl.TypeKeyboardButton | Tl.TypeKeyboardInlineButton,
    botUsername?: string,
    bot?: TelegramPeer,
  ): TelegramBotButton {
    const type = button.type;
    if (Api.InlineButtonTypeDisabled.is(type)) return { kind: 'disabled', text: button.text };
    if (Api.InlineButtonTypeWebView.is(type) || Api.ButtonTypeSimpleWebView.is(type)) {
      return {
        kind: Api.ButtonTypeSimpleWebView.is(type) ? 'simple-web-app' : 'web-app',
        text: button.text,
        url: type.url,
        ...(bot ? { bot } : {}),
        ...(botUsername ? { botUsername } : {}),
      };
    }
    if (Api.ButtonTypeDefault.is(type)) return { kind: 'text', text: button.text };
    if (Api.InlineButtonTypeUrl.is(type)) {
      return { kind: 'url', text: button.text, url: type.url };
    }
    if (Api.InlineButtonTypeUrlAuth.is(type)) {
      return { kind: 'url-auth', text: button.text, url: type.url, buttonId: type.buttonId };
    }
    if (Api.InlineButtonTypeCallback.is(type)) {
      return { kind: 'callback', text: button.text, data: [...type.data] };
    }
    if (Api.InlineButtonTypeCopy.is(type)) {
      return { kind: 'copy', text: button.text, copyText: type.copyText };
    }
    if (Api.InlineButtonTypeSwitchInline.is(type)) {
      return {
        kind: 'switch-inline',
        text: button.text,
        query: type.query,
        samePeer: Boolean(type.samePeer),
        ...(botUsername ? { botUsername } : {}),
      };
    }
    if (Api.InlineButtonTypeUserProfile.is(type)) {
      return { kind: 'url', text: button.text, url: `tg://user?id=${type.userId}` };
    }
    return { kind: 'unsupported', text: button.text };
  }
  function mapUrlAuthResult(result: Tl.TypeUrlAuthResult): TelegramUrlAuthResult {
    if (Api.UrlAuthResultAccepted.is(result)) {
      return { kind: 'accepted', url: result.url };
    }
    if (Api.UrlAuthResultDefault.is(result)) return { kind: 'default' };
    const botTitle = entityTitle(result.bot) || 'Telegram bot';
    rememberEntities([result.bot], []);
    return {
      kind: 'request',
      botTitle,
      domain: result.domain,
      requestWriteAccess: Boolean(result.requestWriteAccess),
      requestPhoneNumber: Boolean(result.requestPhoneNumber),
      matchCodesFirst: Boolean(result.matchCodesFirst),
      isApp: Boolean(result.isApp),
      matchCodes: result.matchCodes ? [...result.matchCodes] : undefined,
      verifiedAppName: result.verifiedAppName,
    };
  }
  function mapMentions(entities: readonly Tl.TypeMessageEntity[] | undefined) {
    return (entities ?? []).flatMap((entity) => {
      if (Api.MessageEntityMention.is(entity)) {
        return [{ offset: entity.offset, length: entity.length }];
      }
      if (Api.MessageEntityMentionName.is(entity)) {
        return [{ offset: entity.offset, length: entity.length, userId: `u:${entity.userId}` }];
      }
      return [];
    });
  }
  function mapLinks(entities: readonly Tl.TypeMessageEntity[] | undefined): TelegramLink[] {
    return (entities ?? []).flatMap((entity) => {
      if (Api.MessageEntityUrl.is(entity)) {
        return [{ offset: entity.offset, length: entity.length }];
      }
      if (Api.MessageEntityTextUrl.is(entity)) {
        return [{ offset: entity.offset, length: entity.length, url: entity.url }];
      }
      return [];
    });
  }
  function mapLinkPreview(media: Tl.TypeMessageMedia | undefined) {
    if (!Api.MessageMediaWebPage.is(media)) return undefined;
    if (Api.WebPage.is(media.webpage)) {
      const webpage = media.webpage;
      const hasPhoto = Api.Photo.is(webpage.photo);
      const hasMetadata = Boolean(
        webpage.siteName || webpage.title || webpage.description || webpage.author,
      );
      const isVideoPage =
        webpage.type === 'video' || webpage.type === 'gif' || Boolean(webpage.embedUrl);
      const defaultsToSmall = Boolean(
        hasPhoto &&
        hasMetadata &&
        !webpage.document &&
        !isVideoPage &&
        !['photo', 'document', 'story'].includes(webpage.type ?? '') &&
        !['twitter', 'x', 'x (formerly twitter)', 'facebook'].includes(
          webpage.siteName?.trim().toLowerCase() ?? '',
        ) &&
        !webpage.cachedPage,
      );
      const photoSize = media.forceLargeMedia
        ? ('large' as const)
        : media.forceSmallMedia
          ? ('small' as const)
          : defaultsToSmall
            ? ('small' as const)
            : ('large' as const);
      const document = Api.Document.is(webpage.document) ? webpage.document : undefined;
      const videoAttribute = document?.attributes.find(
        (attribute): attribute is Tl.DocumentAttributeVideo =>
          Api.DocumentAttributeVideo.is(attribute),
      );
      const filename = document?.attributes.find(
        (attribute): attribute is Tl.DocumentAttributeFilename =>
          Api.DocumentAttributeFilename.is(attribute),
      );
      const animated = document?.attributes.some((attribute) =>
        Api.DocumentAttributeAnimated.is(attribute),
      );
      const previewMedia =
        document && (videoAttribute || animated)
          ? {
              kind: animated ? ('animation' as const) : ('video' as const),
              name: filename?.fileName ?? `web-video-${document.id}.mp4`,
              mimeType: document.mimeType,
              size: Number(document.size),
              ...(videoAttribute
                ? {
                    width: videoAttribute.w,
                    height: videoAttribute.h,
                    duration: videoAttribute.duration,
                  }
                : {}),
              cacheKey: `document:${document.id}`,
            }
          : undefined;
      return {
        url: webpage.url,
        webPageId: webpage.id.toString(),
        ...(webpage.type ? { type: webpage.type } : {}),
        ...(webpage.embedUrl ? { hasEmbed: true } : {}),
        siteName: webpage.siteName,
        title: webpage.title,
        description: webpage.description,
        hasPhoto,
        ...(hasPhoto ? { photoSize } : {}),
        ...(previewMedia ? { media: previewMedia } : {}),
      };
    }
    return undefined;
  }
  function refreshRememberedWebPage(webpage: Tl.WebPage) {
    let previewMedia: Tl.MessageMediaWebPage = Api.MessageMediaWebPage({ webpage });
    for (const [key, media] of state.messageMedia) {
      if (
        !Api.MessageMediaWebPage.is(media) ||
        !Api.WebPage.is(media.webpage) ||
        !sameTelegramLong(media.webpage.id, webpage.id)
      ) {
        continue;
      }
      const refreshed: Tl.MessageMediaWebPage = { ...media, webpage };
      state.messageMedia.set(key, refreshed);
      previewMedia = refreshed;
      if (Api.Photo.is(webpage.photo)) {
        rememberBounded(state.linkPreviewPhotos, key, webpage.photo, MAX_MESSAGE_MEDIA_ENTRIES);
      } else {
        state.linkPreviewPhotos.delete(key);
      }
    }
    return mapLinkPreview(previewMedia);
  }
  function mapFormats(entities: readonly Tl.TypeMessageEntity[] | undefined) {
    return (entities ?? []).flatMap((entity): TelegramTextFormat[] => {
      if (Api.MessageEntityBotCommand.is(entity))
        return [{ offset: entity.offset, length: entity.length, kind: 'botCommand' }];
      if (Api.MessageEntityMention.is(entity))
        return [{ offset: entity.offset, length: entity.length, kind: 'mention' }];
      if (Api.MessageEntityMentionName.is(entity))
        return [
          {
            offset: entity.offset,
            length: entity.length,
            kind: 'mentionName',
            userId: `u:${entity.userId}`,
            accessHash: mapPeer(Api.PeerUser({ userId: entity.userId }), state.entities)
              ?.accessHash,
          },
        ];
      const kind = Api.MessageEntityBold.is(entity)
        ? ('bold' as const)
        : Api.MessageEntityItalic.is(entity)
          ? ('italic' as const)
          : Api.MessageEntityUnderline.is(entity)
            ? ('underline' as const)
            : Api.MessageEntityStrike.is(entity)
              ? ('strike' as const)
              : Api.MessageEntityCode.is(entity)
                ? ('code' as const)
                : Api.MessageEntityPre.is(entity)
                  ? ('pre' as const)
                  : Api.MessageEntitySpoiler.is(entity)
                    ? ('spoiler' as const)
                    : Api.MessageEntityBlockquote.is(entity)
                      ? entity.collapsed
                        ? ('expandableBlockquote' as const)
                        : ('blockquote' as const)
                      : Api.MessageEntityCustomEmoji.is(entity)
                        ? ('customEmoji' as const)
                        : Api.MessageEntityFormattedDate.is(entity)
                          ? ('formattedDate' as const)
                          : Api.MessageEntityDiffInsert.is(entity)
                            ? ('diffInsert' as const)
                            : Api.MessageEntityDiffReplace.is(entity)
                              ? ('diffReplace' as const)
                              : Api.MessageEntityDiffDelete.is(entity)
                                ? ('diffDelete' as const)
                                : undefined;
      if (!kind) return [];
      return [
        {
          offset: entity.offset,
          length: entity.length,
          kind,
          ...(Api.MessageEntityCustomEmoji.is(entity)
            ? { customEmojiId: entity.documentId.toString() }
            : {}),
          ...(Api.MessageEntityFormattedDate.is(entity) ? { timestamp: entity.date } : {}),
          ...(Api.MessageEntityDiffReplace.is(entity) ? { oldText: entity.oldText } : {}),
        },
      ];
    });
  }
  function mapRichMessage(message: Tl.TypeRichMessage | undefined) {
    if (!Api.RichMessage.is(message)) return undefined;
    return {
      blocks: message.blocks.flatMap((block) =>
        mapRichBlock(block, message.documents, message.photos),
      ),
      rtl: Boolean(message.rtl),
      partial: Boolean(message.part),
    };
  }
  function richTextValue(text: Tl.TypeRichText): string {
    if (Api.TextPlain.is(text)) return text.text;
    if (Api.TextConcat.is(text)) return text.texts.map((part) => richTextValue(part)).join('');
    if (Api.TextCustomEmoji.is(text)) return text.alt;
    if (Api.TextMath.is(text)) return text.source;
    if (Api.TextImage.is(text)) return '\ufffc';
    if ('text' in text && text.text) return richTextValue(text.text);
    return '';
  }
  function mapRichText(text: Tl.TypeRichText): RichText {
    if (Api.TextButton.is(text))
      return {
        kind: 'button',
        child: mapRichText(text.text),
        button: mapBotButton(
          Api.KeyboardInlineButton({ text: richTextValue(text.text), type: text.type }),
        ),
      };
    if (Api.TextTonAddress.is(text))
      return {
        kind: 'link',
        child: mapRichText(text.text),
        url: `ton://transfer/${richTextValue(text.text)}`,
      };
    if (Api.TextPlain.is(text)) return { kind: 'text', text: text.text };
    if (Api.TextEmpty.is(text)) return { kind: 'text', text: '' };
    if (Api.TextConcat.is(text)) {
      return { kind: 'concat', children: text.texts.map((part) => mapRichText(part)) };
    }
    if (Api.TextBold.is(text)) return { kind: 'bold', child: mapRichText(text.text) };
    if (Api.TextItalic.is(text)) return { kind: 'italic', child: mapRichText(text.text) };
    if (Api.TextUnderline.is(text)) return { kind: 'underline', child: mapRichText(text.text) };
    if (Api.TextStrike.is(text)) return { kind: 'strike', child: mapRichText(text.text) };
    if (Api.TextFixed.is(text)) return { kind: 'code', child: mapRichText(text.text) };
    if (Api.TextSubscript.is(text)) return { kind: 'subscript', child: mapRichText(text.text) };
    if (Api.TextSuperscript.is(text)) return { kind: 'superscript', child: mapRichText(text.text) };
    if (Api.TextMarked.is(text)) return { kind: 'marked', child: mapRichText(text.text) };
    if (Api.TextSpoiler.is(text)) return { kind: 'spoiler', child: mapRichText(text.text) };
    if (Api.TextBotCommand.is(text))
      return { kind: 'command', command: richTextValue(text.text), child: mapRichText(text.text) };
    if (Api.TextUrl.is(text)) {
      return { kind: 'link', child: mapRichText(text.text), url: text.url };
    }
    if (Api.TextEmail.is(text)) {
      return { kind: 'link', child: mapRichText(text.text), url: `mailto:${text.email}` };
    }
    if (Api.TextPhone.is(text)) {
      return { kind: 'link', child: mapRichText(text.text), url: `tel:${text.phone}` };
    }
    if (Api.TextAutoUrl.is(text)) {
      return { kind: 'link', child: mapRichText(text.text), url: richTextValue(text.text) };
    }
    if (Api.TextAutoEmail.is(text)) {
      return {
        kind: 'link',
        child: mapRichText(text.text),
        url: `mailto:${richTextValue(text.text)}`,
      };
    }
    if (Api.TextAutoPhone.is(text)) {
      return {
        kind: 'link',
        child: mapRichText(text.text),
        url: `tel:${richTextValue(text.text)}`,
      };
    }
    if (Api.TextMentionName.is(text)) {
      return { kind: 'link', child: mapRichText(text.text), url: `tg://user?id=${text.userId}` };
    }
    if (Api.TextMention.is(text)) {
      const value = richTextValue(text.text);
      return {
        kind: 'link',
        child: mapRichText(text.text),
        url: value.startsWith('@') ? `https://t.me/${value.slice(1)}` : value,
      };
    }
    if (Api.TextCustomEmoji.is(text)) {
      return { kind: 'customEmoji', alt: text.alt, documentId: text.documentId.toString() };
    }
    if (Api.TextImage.is(text)) {
      return { kind: 'customEmoji', alt: '\ufffc', documentId: text.documentId.toString() };
    }
    if (Api.TextMath.is(text)) return { kind: 'math', source: text.source };
    if (Api.TextAnchor.is(text)) {
      return { kind: 'anchor', child: mapRichText(text.text), name: text.name };
    }
    if (Api.TextDate.is(text)) {
      return { kind: 'date', child: mapRichText(text.text), timestamp: text.date };
    }
    if (Api.TextDiff.is(text)) {
      return { kind: 'diff', child: mapRichText(text.text), oldText: mapRichText(text.oldText) };
    }
    if ('text' in text && text.text) return mapRichText(text.text);
    return { kind: 'text', text: '' };
  }
  function mapRichCaption(caption: Tl.TypePageCaption): RichCaption {
    return {
      text: mapRichText(caption.text),
      ...(Api.TextEmpty.is(caption.credit) ? {} : { credit: mapRichText(caption.credit) }),
    };
  }
  function mapRichBlock(
    block: Tl.TypePageBlock,
    documents: readonly Tl.TypeDocument[] = [],
    photos: readonly Tl.TypePhoto[] = [],
  ): RichBlock[] {
    if (Api.PageBlockButtonRow.is(block))
      return [
        {
          kind: 'buttons',
          align: block.alignRight ? 'right' : block.alignCenter ? 'center' : 'left',
          buttons: block.buttons.map((button) =>
            mapBotButton(
              Api.KeyboardInlineButton({ text: richTextValue(button.text), type: button.type }),
            ),
          ),
        },
      ];
    if (Api.PageBlockDocument.is(block)) {
      const document = documents.find((item) => item.id === block.documentId);
      const media = document ? mapMedia(Api.MessageMediaDocument({ document })) : undefined;
      return [
        {
          kind: 'media',
          mediaKind: 'file',
          id: block.documentId.toString(),
          ...(media ? { attachment: { ...media, kind: 'file' as const } } : {}),
          caption: mapRichCaption(block.caption),
        },
      ];
    }
    const textRole = Api.PageBlockTitle.is(block)
      ? ('title' as const)
      : Api.PageBlockSubtitle.is(block)
        ? ('subtitle' as const)
        : Api.PageBlockHeader.is(block)
          ? ('header' as const)
          : Api.PageBlockSubheader.is(block)
            ? ('subheader' as const)
            : Api.PageBlockParagraph.is(block)
              ? ('paragraph' as const)
              : Api.PageBlockFooter.is(block)
                ? ('footer' as const)
                : Api.PageBlockKicker.is(block)
                  ? ('kicker' as const)
                  : Api.PageBlockThinking.is(block)
                    ? ('thinking' as const)
                    : undefined;
    if (textRole && 'text' in block) {
      return [{ kind: 'text', role: textRole, text: mapRichText(block.text) }];
    }
    const heading = Api.PageBlockHeading1.is(block)
      ? 1
      : Api.PageBlockHeading2.is(block)
        ? 2
        : Api.PageBlockHeading3.is(block)
          ? 3
          : Api.PageBlockHeading4.is(block)
            ? 4
            : Api.PageBlockHeading5.is(block)
              ? 5
              : Api.PageBlockHeading6.is(block)
                ? 6
                : undefined;
    if (heading && 'text' in block) {
      return [
        { kind: 'heading', level: heading as 1 | 2 | 3 | 4 | 5 | 6, text: mapRichText(block.text) },
      ];
    }
    if (Api.PageBlockPreformatted.is(block)) {
      return [
        { kind: 'pre', text: mapRichText(block.text), language: block.language || undefined },
      ];
    }
    if (Api.PageBlockDivider.is(block)) return [{ kind: 'divider' }];
    if (Api.PageBlockAnchor.is(block)) return [{ kind: 'anchor', name: block.name }];
    if (Api.PageBlockMath.is(block)) return [{ kind: 'math', source: block.source }];
    if (Api.PageBlockAuthorDate.is(block)) {
      return [
        { kind: 'author', author: mapRichText(block.author), publishedAt: block.publishedDate },
      ];
    }
    if (Api.PageBlockList.is(block) || Api.PageBlockOrderedList.is(block)) {
      return [
        {
          kind: 'list',
          ordered: Api.PageBlockOrderedList.is(block),
          ...(Api.PageBlockOrderedList.is(block)
            ? { reversed: Boolean(block.reversed), start: block.start }
            : {}),
          items: block.items.map((item) => ({
            ...('checkbox' in item
              ? { checkbox: Boolean(item.checkbox), checked: Boolean(item.checked) }
              : {}),
            ...('num' in item && item.num ? { marker: item.num } : {}),
            ...('value' in item && item.value !== undefined ? { value: item.value } : {}),
            ...('text' in item
              ? { text: mapRichText(item.text) }
              : 'blocks' in item
                ? { blocks: item.blocks.flatMap((child) => mapRichBlock(child, documents, photos)) }
                : {}),
          })),
        },
      ];
    }
    if (Api.PageBlockBlockquote.is(block)) {
      return [
        {
          kind: 'quote',
          blocks: [{ kind: 'text', role: 'paragraph', text: mapRichText(block.text) }],
          expandable: Boolean(block.collapsed),
          ...(Api.TextEmpty.is(block.caption) ? {} : { caption: mapRichText(block.caption) }),
        },
      ];
    }
    if (Api.PageBlockPullquote.is(block)) {
      return [
        {
          kind: 'quote',
          pull: true,
          blocks: [{ kind: 'text', role: 'paragraph', text: mapRichText(block.text) }],
          ...(Api.TextEmpty.is(block.caption) ? {} : { caption: mapRichText(block.caption) }),
        },
      ];
    }
    if (Api.PageBlockBlockquoteBlocks.is(block)) {
      return [
        {
          kind: 'quote',
          expandable: true,
          blocks: block.blocks.flatMap((child) => mapRichBlock(child, documents, photos)),
          ...(Api.TextEmpty.is(block.caption) ? {} : { caption: mapRichText(block.caption) }),
        },
      ];
    }
    if (Api.PageBlockDetails.is(block)) {
      return [
        {
          kind: 'details',
          title: mapRichText(block.title),
          blocks: block.blocks.flatMap((child) => mapRichBlock(child, documents, photos)),
          open: Boolean(block.open),
        },
      ];
    }
    if (Api.PageBlockTable.is(block)) {
      return [
        {
          kind: 'table',
          ...(Api.TextEmpty.is(block.title) ? {} : { title: mapRichText(block.title) }),
          compact: Boolean(block.compact),
          bordered: Boolean(block.bordered),
          striped: Boolean(block.striped),
          rows: block.rows.map((row) =>
            row.cells.map((cell) => ({
              ...(cell.text ? { text: mapRichText(cell.text) } : {}),
              header: Boolean(cell.header),
              align: cell.alignRight ? 'right' : cell.alignCenter ? 'center' : 'left',
              verticalAlign: cell.valignBottom ? 'bottom' : cell.valignMiddle ? 'middle' : 'top',
              colSpan: cell.colspan,
              rowSpan: cell.rowspan,
            })),
          ),
        },
      ];
    }
    if (Api.PageBlockCover.is(block)) {
      return [{ kind: 'group', mode: 'cover', blocks: mapRichBlock(block.cover, documents, photos) }];
    }
    if (Api.PageBlockCollage.is(block) || Api.PageBlockSlideshow.is(block)) {
      return [
        {
          kind: 'group',
          mode: Api.PageBlockCollage.is(block) ? 'collage' : 'slideshow',
          blocks: block.items.flatMap((child) => mapRichBlock(child, documents, photos)),
          caption: mapRichCaption(block.caption),
        },
      ];
    }
    if (
      Api.PageBlockPhoto.is(block) ||
      Api.PageBlockVideo.is(block) ||
      Api.PageBlockAudio.is(block)
    ) {
      const mediaKind = Api.PageBlockPhoto.is(block)
        ? ('photo' as const)
        : Api.PageBlockVideo.is(block)
          ? ('video' as const)
          : ('audio' as const);
      const id = Api.PageBlockPhoto.is(block)
        ? block.photoId
        : Api.PageBlockVideo.is(block)
          ? block.videoId
          : block.audioId;
      const attachment = Api.PageBlockPhoto.is(block)
        ? (() => {
            const photo = photos.find((item) => item.id === block.photoId);
            return photo ? mapMedia(Api.MessageMediaPhoto({ photo })) : undefined;
          })()
        : (() => {
            const document = documents.find((item) => item.id === id);
            return document ? mapMedia(Api.MessageMediaDocument({ document })) : undefined;
          })();
      return [
        {
          kind: 'media',
          mediaKind,
          id: id.toString(),
          ...(attachment ? { attachment } : {}),
          caption: mapRichCaption(block.caption),
          ...('spoiler' in block ? { spoiler: Boolean(block.spoiler) } : {}),
        },
      ];
    }
    if (Api.PageBlockEmbed.is(block)) {
      return [
        {
          kind: 'media',
          mediaKind: 'embed',
          url: block.url,
          caption: mapRichCaption(block.caption),
        },
      ];
    }
    if (Api.PageBlockMap.is(block)) {
      const url = Api.GeoPoint.is(block.geo)
        ? `https://www.openstreetmap.org/?mlat=${block.geo.lat}&mlon=${block.geo.long}`
        : undefined;
      return [{ kind: 'media', mediaKind: 'map', url, caption: mapRichCaption(block.caption) }];
    }
    if (Api.PageBlockEmbedPost.is(block)) {
      return [
        {
          kind: 'quote',
          blocks: block.blocks.flatMap((child) => mapRichBlock(child, documents, photos)),
          caption: { kind: 'link', child: { kind: 'text', text: block.author }, url: block.url },
        },
      ];
    }
    if (Api.PageBlockChannel.is(block)) {
      return [
        {
          kind: 'text',
          role: 'paragraph',
          text: { kind: 'text', text: 'title' in block.channel ? block.channel.title : 'Channel' },
        },
      ];
    }
    if (Api.PageBlockRelatedArticles.is(block)) {
      return [
        { kind: 'text', role: 'subheader', text: mapRichText(block.title) },
        {
          kind: 'list',
          ordered: false,
          items: block.articles.map((article) => ({
            text: {
              kind: 'link',
              child: { kind: 'text', text: article.title || article.description || article.url },
              url: article.url,
            },
          })),
        },
      ];
    }
    return [];
  }
  function inputDocument(sticker: TelegramSticker) {
    return Api.InputDocument({
      id: BigInt(sticker.id),
      accessHash: BigInt(sticker.accessHash),
      fileReference: new Uint8Array(sticker.fileReference),
    });
  }
  function inputEntities(formats: readonly TelegramTextFormat[]): Tl.TypeMessageEntity[] {
    return formats.map((format): Tl.TypeMessageEntity => {
      const base = { offset: format.offset, length: format.length };
      if (format.kind === 'botCommand') return Api.MessageEntityBotCommand(base);
      if (format.kind === 'mention') return Api.MessageEntityMention(base);
      if (format.kind === 'mentionName' && format.userId) {
        return Api.InputMessageEntityMentionName({
          ...base,
          userId: inputUser({ id: format.userId, kind: 'user', accessHash: format.accessHash }),
        });
      }
      if (format.kind === 'bold') return Api.MessageEntityBold(base);
      if (format.kind === 'italic') return Api.MessageEntityItalic(base);
      if (format.kind === 'underline') return Api.MessageEntityUnderline(base);
      if (format.kind === 'strike') return Api.MessageEntityStrike(base);
      if (format.kind === 'code') return Api.MessageEntityCode(base);
      if (format.kind === 'pre') return Api.MessageEntityPre({ ...base, language: '' });
      if (format.kind === 'spoiler') return Api.MessageEntitySpoiler(base);
      if (format.kind === 'blockquote') return Api.MessageEntityBlockquote(base);
      if (format.kind === 'expandableBlockquote') {
        return Api.MessageEntityBlockquote({ ...base, collapsed: true });
      }
      if (format.kind === 'textUrl') {
        return Api.MessageEntityTextUrl({ ...base, url: format.url ?? '' });
      }
      if (format.kind === 'customEmoji') {
        return Api.MessageEntityCustomEmoji({
          ...base,
          documentId: BigInt(format.customEmojiId ?? 0),
        });
      }
      if (format.kind === 'formattedDate') {
        return Api.MessageEntityFormattedDate({ ...base, date: format.timestamp ?? 0 });
      }
      if (format.kind === 'diffInsert') return Api.MessageEntityDiffInsert(base);
      if (format.kind === 'diffReplace') {
        return Api.MessageEntityDiffReplace({ ...base, oldText: format.oldText ?? '' });
      }
      return Api.MessageEntityDiffDelete(base);
    });
  }
  const uploadAlbumMedia = Effect.fn('WebTelegramTransport.uploadAlbumMedia')(function* (
    peer: Tl.TypeInputPeer,
    media: Tl.TypeInputMedia,
  ) {
    const uploaded = yield* (yield* getClient).invoke(Api.messages.UploadMedia({ peer, media }));
    if (Api.MessageMediaPhoto.is(uploaded) && Api.Photo.is(uploaded.photo)) {
      return Api.InputMediaPhoto({
        id: Api.InputPhoto({
          id: uploaded.photo.id,
          accessHash: uploaded.photo.accessHash,
          fileReference: uploaded.photo.fileReference,
        }),
      });
    }
    if (Api.MessageMediaDocument.is(uploaded) && Api.Document.is(uploaded.document)) {
      return Api.InputMediaDocument({
        id: Api.InputDocument({
          id: uploaded.document.id,
          accessHash: uploaded.document.accessHash,
          fileReference: uploaded.document.fileReference,
        }),
      });
    }
    return yield* Effect.fail(
      createMtprotoError('protocol', 'Telegram could not prepare an album attachment.'),
    );
  });
  const uploadInputMedia = Effect.fn('WebTelegramTransport.uploadInputMedia')(function* (
    file: File,
    sendAs: OutgoingAttachmentMode,
    asSticker: boolean,
    onProgress?: (progress: number) => Effect.Effect<void>,
    recording?: SendFileOptions['recording'],
  ) {
    const isPlainPhoto =
      sendAs === 'media' &&
      file.type.startsWith('image/') &&
      !asSticker &&
      file.type !== 'image/gif';
    const photo = isPlainPhoto
      ? yield* (dependencies.preparePhoto ?? preparePhotoUpload)(file).pipe(
          Effect.mapError((cause) =>
            createMtprotoError(
              'protocol',
              cause instanceof Error ? cause.message : 'Could not prepare the photo.',
            ),
          ),
        )
      : undefined;
    const uploaded = yield* (yield* getClient).uploadFile({
      file: photo ?? file,
      workers: 2,
      ...(onProgress ? { onProgress } : {}),
    });
    if (photo) return Api.InputMediaUploadedPhoto({ file: uploaded });
    const attributes: Tl.TypeDocumentAttribute[] = [
      Api.DocumentAttributeFilename({ fileName: file.name }),
    ];

    if (recording?.kind === 'voice') {
      attributes.push(
        Api.DocumentAttributeAudio({ voice: true, duration: Math.ceil(recording.duration) }),
      );
    } else if (recording?.kind === 'round-video') {
      attributes.push(
        Api.DocumentAttributeVideo({
          roundMessage: true,
          supportsStreaming: true,
          duration: recording.duration,
          w: recording.width ?? 384,
          h: recording.height ?? 384,
        }),
      );
    } else if (asSticker) {
      attributes.push(
        Api.DocumentAttributeSticker({ alt: '🙂', stickerset: Api.InputStickerSetEmpty() }),
      );
    } else if (sendAs === 'media' && file.type === 'image/gif') {
      attributes.push(Api.DocumentAttributeAnimated());
    } else if (sendAs === 'media' && file.type.startsWith('video/')) {
      const metadata = yield* (dependencies.readVideoMetadata ?? readVideoMetadata)(file);
      attributes.push(
        Api.DocumentAttributeVideo({
          duration: metadata.duration,
          w: metadata.width,
          h: metadata.height,
          supportsStreaming: true,
        }),
      );
    }
    return Api.InputMediaUploadedDocument({
      file: uploaded,
      mimeType: file.type || 'application/octet-stream',
      attributes,
      ...(asSticker || sendAs === 'file' || isPlainPhoto ? { forceFile: true as const } : {}),
    });
  });
  const readVideoMetadata = Effect.fn('WebTelegramTransport.readVideoMetadata')(function* (
    file: File,
  ) {
    if (
      typeof document === 'undefined' ||
      typeof URL === 'undefined' ||
      typeof URL.createObjectURL !== 'function'
    ) {
      return yield* Effect.fail(
        createMtprotoError('configuration', 'Video metadata is unavailable in this browser.'),
      );
    }
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => URL.createObjectURL(file)),
      (url) =>
        Effect.callback<{ duration: number; width: number; height: number }, MtprotoError>(
          (resume) => {
            const video = document.createElement('video');
            let settled = false;
            const finish = (
              result?: { duration: number; width: number; height: number },
              error?: MtprotoError,
            ) => {
              if (settled) return;
              settled = true;
              video.onloadedmetadata = null;
              video.onerror = null;
              video.removeAttribute('src');
              video.load();
              if (error) resume(Effect.fail(error));
              else if (result) resume(Effect.succeed(result));
            };
            video.preload = 'metadata';
            video.onloadedmetadata = () => {
              const duration = video.duration;
              const width = video.videoWidth;
              const height = video.videoHeight;
              if (!Number.isFinite(duration) || duration <= 0 || width <= 0 || height <= 0) {
                finish(
                  undefined,
                  createMtprotoError('configuration', 'The selected video has invalid metadata.'),
                );
                return;
              }
              finish({ duration, width, height });
            };
            video.onerror = () => {
              finish(
                undefined,
                createMtprotoError('transport', 'Could not read the selected video.'),
              );
            };
            video.src = url;
            return Effect.sync(() => finish());
          },
        ).pipe(
          Effect.timeoutOrElse({
            duration: 15_000,
            orElse: () =>
              Effect.fail(
                createMtprotoError('transport', 'Timed out while reading video metadata.'),
              ),
          }),
        ),
      (url) => Effect.sync(() => URL.revokeObjectURL(url)),
    );
  });
  function mapStickerDocument(document: Tl.TypeDocument): TelegramSticker[] {
    if (!Api.Document.is(document)) return [];
    rememberBounded(
      state.stickerDocuments,

      document.id.toString(),
      document,
      MAX_STICKER_DOCUMENT_ENTRIES,
    );
    const attribute = document.attributes.find(
      (candidate): candidate is Tl.DocumentAttributeSticker =>
        Api.DocumentAttributeSticker.is(candidate),
    );
    return [
      {
        id: document.id.toString(),
        accessHash: document.accessHash.toString(),
        fileReference: document.fileReference,
        emoji: attribute?.alt || '🙂',
        mimeType: document.mimeType,
        dcId: document.dcId,
        size: Number(document.size),
      },
    ];
  }
  function mapGifDocument(document: Tl.TypeDocument): TelegramSticker[] {
    if (!Api.Document.is(document)) return [];
    rememberBounded(
      state.stickerDocuments,

      document.id.toString(),
      document,
      MAX_STICKER_DOCUMENT_ENTRIES,
    );
    return [
      {
        id: document.id.toString(),
        accessHash: document.accessHash.toString(),
        fileReference: document.fileReference,
        emoji: 'GIF',
        mimeType: document.mimeType,
        dcId: document.dcId,
        size: Number(document.size),
      },
    ];
  }
  function inputReply(reply: TelegramReplyTarget) {
    return Api.InputReplyToMessage({
      replyToMsgId: reply.messageId,
      ...(reply.topMessageId !== undefined ? { topMsgId: reply.topMessageId } : {}),
      ...(reply.quoteText ? { quoteText: reply.quoteText } : {}),
    });
  }
  function mapPollResults(results: Tl.TypePollResults): TelegramPollResults {
    return {
      min: Boolean(results.min),
      totalVoters: results.totalVoters,
      solution: results.solution,
      answers: results.results?.map((answer) => ({
        option: pollOptionKey(answer.option),
        voters: answer.voters ?? 0,
        chosen: Boolean(answer.chosen),
        correct: Boolean(answer.correct),
      })),
    };
  }
  function mapPoll(poll: Tl.TypePoll, results: Tl.TypePollResults): TelegramPoll {
    return {
      id: poll.id.toString(),
      hash: poll.hash.toString(),
      question: poll.question.text,
      answers: poll.answers.flatMap((answer) =>
        Api.PollAnswer.is(answer)
          ? [{ option: pollOptionKey(answer.option), text: answer.text.text }]
          : [],
      ),
      closed: Boolean(poll.closed),
      publicVoters: Boolean(poll.publicVoters),
      multipleChoice: Boolean(poll.multipleChoice),
      quiz: Boolean(poll.quiz),
      revotingDisabled: Boolean(poll.revotingDisabled),
      hideResultsUntilClose: Boolean(poll.hideResultsUntilClose),
      closeDate: poll.closeDate,
      results: mapPollResults(results),
    };
  }
  function mapContact(media: Tl.TypeMessageMedia | undefined): TelegramContact | undefined {
    if (!Api.MessageMediaContact.is(media)) return undefined;
    const user = state.entities.get(`u:${media.userId}`);
    const peer =
      media.userId > 0n && Api.User.is(user) && user.accessHash !== undefined
        ? { id: `u:${media.userId}`, kind: 'user' as const, accessHash: user.accessHash.toString() }
        : undefined;
    return {
      phoneNumber: media.phoneNumber,
      firstName: media.firstName,
      lastName: media.lastName,
      vcard: media.vcard,
      peer,
      hasAvatar: Api.User.is(user) && Api.UserProfilePhoto.is(user.photo),
      avatarId:
        Api.User.is(user) && Api.UserProfilePhoto.is(user.photo)
          ? user.photo.photoId.toString()
          : undefined,
    };
  }
  function mapMedia(media: Tl.TypeMessageMedia | undefined) {
    if (Api.MessageMediaPhoto.is(media) && Api.Photo.is(media.photo)) {
      const dimensions = [...media.photo.sizes]
        .reverse()
        .find((size): size is typeof size & { w: number; h: number } => 'w' in size && 'h' in size);
      return {
        kind: 'photo' as const,
        name: `photo-${media.photo.id}.jpg`,
        mimeType: 'image/jpeg',
        cacheKey: `photo:${media.photo.id}`,
        ...(media.spoiler ? { spoiler: true } : {}),
        ...(dimensions ? { width: dimensions.w, height: dimensions.h } : {}),
      };
    }
    if (!Api.MessageMediaDocument.is(media) || !Api.Document.is(media.document)) {
      return undefined;
    }
    const document = media.document;
    const filename = document.attributes.find(
      (attribute): attribute is Tl.DocumentAttributeFilename =>
        Api.DocumentAttributeFilename.is(attribute),
    );
    const sticker = document.attributes.some((attribute) =>
      Api.DocumentAttributeSticker.is(attribute),
    );
    const videoAttribute = document.attributes.find(
      (attribute): attribute is Tl.DocumentAttributeVideo =>
        Api.DocumentAttributeVideo.is(attribute),
    );
    const audioAttribute = document.attributes.find(
      (attribute): attribute is Tl.DocumentAttributeAudio =>
        Api.DocumentAttributeAudio.is(attribute),
    );
    const imageAttribute = document.attributes.find(
      (attribute): attribute is Tl.DocumentAttributeImageSize =>
        Api.DocumentAttributeImageSize.is(attribute),
    );
    const animated = document.attributes.some((attribute) =>
      Api.DocumentAttributeAnimated.is(attribute),
    );
    const voice = Boolean(audioAttribute?.voice);
    const roundVideo = Boolean(videoAttribute?.roundMessage);
    return {
      kind: sticker
        ? ('sticker' as const)
        : voice
          ? ('voice' as const)
          : roundVideo
            ? ('round-video' as const)
            : animated
              ? ('animation' as const)
              : videoAttribute
                ? ('video' as const)
                : ('file' as const),
      name:
        filename?.fileName ??
        (voice
          ? `voice-${document.id}.ogg`
          : roundVideo
            ? `round-video-${document.id}.mp4`
            : `file-${document.id}`),
      mimeType: document.mimeType,
      size: Number(document.size),
      ...(videoAttribute
        ? { width: videoAttribute.w, height: videoAttribute.h }
        : imageAttribute
          ? { width: imageAttribute.w, height: imageAttribute.h }
          : sticker
            ? { width: 512, height: 512 }
            : {}),
      ...(audioAttribute
        ? { duration: audioAttribute.duration }
        : videoAttribute
          ? { duration: videoAttribute.duration }
          : {}),
      cacheKey: `document:${document.id}`,
      ...(voice && audioAttribute?.waveform
        ? { waveform: decodeVoiceWaveform(audioAttribute.waveform) }
        : {}),
      ...(media.spoiler ? { spoiler: true } : {}),
    };
  }
  function resolveStoryItem(media: Tl.MessageMediaStory): Tl.TypeStoryItem | undefined {
    const peerId = toPeerId(media.peer);
    const key = peerId ? `${peerId}:${media.id}` : '';
    if (Api.StoryItem.is(media.story) || Api.StoryItemDeleted.is(media.story)) {
      if (key) rememberBounded(state.stories, key, media.story, 500);
      return media.story;
    }
    const cached = key ? state.stories.get(key) : undefined;
    if (cached) return cached;
    return media.story;
  }
  function mapStory(media: Tl.TypeMessageMedia | undefined): TelegramMessage['story'] {
    if (!Api.MessageMediaStory.is(media)) return undefined;
    const storyPeerId = toPeerId(media.peer) ?? '';
    const resolved = resolveStoryItem(media);
    const authorPeerId =
      (Api.StoryItem.is(resolved) && resolved.fromId ? toPeerId(resolved.fromId) : undefined) ??
      (storyPeerId || undefined);
    const authorEntity = authorPeerId ? state.entities.get(authorPeerId) : undefined;
    const authorPeer = authorPeerId ? peerFromId(authorPeerId, state.entities) : undefined;
    const authorName = entityTitle(authorEntity) || authorPeerId || undefined;
    const avatar = authorPeerId ? peerAvatar(authorPeerId, authorEntity) : undefined;
    const base = {
      peerId: storyPeerId,
      id: media.id,
      ...(media.viaMention ? { viaMention: true } : {}),
      ...(authorName ? { authorName } : {}),
      ...(authorPeerId ? { authorPeerId } : {}),
      ...(authorPeer ? { authorPeer } : {}),
      ...(avatar
        ? {
            authorHasAvatar: avatar.hasAvatar,
            ...(avatar.avatarId ? { authorAvatarId: avatar.avatarId } : {}),
            authorColor: avatar.color,
          }
        : {}),
    };
    if (Api.StoryItemDeleted.is(resolved)) {
      return { ...base, expired: true };
    }
    if (!Api.StoryItem.is(resolved)) {
      return {
        ...base,
        ...(Api.StoryItemSkipped.is(resolved)
          ? {
              date: resolved.date,
              expireDate: resolved.expireDate,
              ...(resolved.closeFriends ? { closeFriends: true } : {}),
            }
          : {}),
        unavailable: true,
      };
    }
    const storyMedia = mapMedia(resolved.media);
    const fwd = resolved.fwdFrom;
    const fwdPeerId = fwd?.from ? toPeerId(fwd.from) : undefined;
    const fwdEntity = fwdPeerId ? state.entities.get(fwdPeerId) : undefined;
    const fwdName =
      fwd?.fromName || (fwdPeerId ? entityTitle(fwdEntity) : '') || fwdPeerId || undefined;
    const fwdUsername = entityUsername(fwdEntity);
    const fwdAvatar = fwdPeerId ? peerAvatar(fwdPeerId, fwdEntity) : undefined;
    const forwardedFrom = fwdName
      ? {
          name: fwdName,
          ...(fwdPeerId ? { peerId: fwdPeerId } : {}),
          ...(fwd?.storyId !== undefined ? { messageId: fwd.storyId } : {}),
          ...(fwdUsername ? { username: fwdUsername } : {}),
          ...fwdAvatar,
        }
      : undefined;
    const formats = resolved.entities ? mapFormats(resolved.entities) : undefined;
    return {
      ...base,
      ...(forwardedFrom ? { forwardedFrom } : {}),
      ...(resolved.caption ? { caption: resolved.caption } : {}),
      ...(formats?.length ? { formats } : {}),
      date: resolved.date,
      expireDate: resolved.expireDate,
      ...(resolved.noforwards ? { noforwards: true } : {}),
      ...(resolved.closeFriends ? { closeFriends: true } : {}),
      ...(storyMedia ? { media: storyMedia } : {}),
      ...(!storyMedia && !resolved.caption ? { unavailable: true } : {}),
    };
  }
  function extractUnhydratedStoryMessages(raw: unknown): Tl.Message[] {
    const rawUpdates: Tl.TypeUpdate[] = Api.UpdatesCombined.is(raw) || Api.Updates.is(raw)
      ? [...raw.updates]
      : Api.UpdateShort.is(raw)
        ? [raw.update]
        : typeof raw === 'object' && raw !== null && '_' in raw
          ? [raw as Tl.TypeUpdate]
          : [];
    const out: Tl.Message[] = [];
    for (const u of rawUpdates) {
      const msg =
        Api.UpdateNewMessage.is(u) ||
        Api.UpdateNewChannelMessage.is(u) ||
        Api.UpdateEditMessage.is(u) ||
        Api.UpdateEditChannelMessage.is(u)
          ? u.message
          : undefined;
      if (!Api.Message.is(msg) || !Api.MessageMediaStory.is(msg.media)) continue;
      if (Api.StoryItem.is(msg.media.story) || Api.StoryItemDeleted.is(msg.media.story)) continue;
      const peerId = toPeerId(msg.media.peer);
      if (peerId && state.stories.has(`${peerId}:${msg.media.id}`)) continue;
      out.push(msg);
    }
    return out;
  }
  const ensureStories = Effect.fn('WebTelegramTransport.ensureStories')(function* (
    rawMessages: readonly Tl.TypeMessage[],
  ) {
    const missingByPeer = new Map<string, Set<number>>();
    for (const msg of rawMessages) {
      if (!Api.Message.is(msg) || !Api.MessageMediaStory.is(msg.media)) continue;
      const storyPeerId = toPeerId(msg.media.peer);
      if (!storyPeerId) continue;
      const key = `${storyPeerId}:${msg.media.id}`;
      if (Api.StoryItem.is(msg.media.story) || Api.StoryItemDeleted.is(msg.media.story)) {
        rememberBounded(state.stories, key, msg.media.story, 500);
        continue;
      }
      if (state.stories.has(key)) continue;
      const bucket = missingByPeer.get(storyPeerId) ?? new Set<number>();
      bucket.add(msg.media.id);
      missingByPeer.set(storyPeerId, bucket);
    }
    if (missingByPeer.size === 0) return;
    const client = yield* getClient;
    for (const [storyPeerId, idSet] of missingByPeer) {
      const peer = peerFromId(storyPeerId, state.entities);
      if (!peer) continue;
      const ids = [...idSet];
      const fetched = yield* client
        .invoke(
          Api.stories.GetStoriesByID({
            peer: toInputPeer(peer),
            id: ids,
          }),
        )
        .pipe(Effect.catch(() => Effect.succeed(undefined)));
      if (!fetched || !Api.stories.Stories.is(fetched)) continue;
      rememberEntities(fetched.users, fetched.chats);
      const returnedIds = new Set<number>();
      for (const story of fetched.stories) {
        returnedIds.add(story.id);
        rememberBounded(state.stories, `${storyPeerId}:${story.id}`, story, 500);
      }
      for (const requestedId of ids) {
        if (!returnedIds.has(requestedId)) {
          rememberBounded(
            state.stories,
            `${storyPeerId}:${requestedId}`,
            Api.StoryItemDeleted({ id: requestedId }),
            500,
          );
        }
      }
    }
  });
  function entityMap(users: readonly Tl.TypeUser[], chats: readonly Tl.TypeChat[]) {
    const entities = new Map<string, Tl.TypeUser | Tl.TypeChat>();
    for (const user of users) entities.set(`u:${user.id}`, user);
    for (const chat of chats) {
      const prefix = Api.Channel.is(chat) || Api.ChannelForbidden.is(chat) ? 'c' : 'g';
      entities.set(`${prefix}:${chat.id}`, chat);
    }
    return entities;
  }
  function mapDialog(
    item: Tl.Dialog,
    entities: Map<string, Tl.TypeUser | Tl.TypeChat>,
    messages: Map<string, TelegramMessage>,
  ): TelegramDialog | undefined {
    const peer = mapPeer(item.peer, entities);
    if (!peer) return undefined;
    const entity = entities.get(peer.id);
    const title =
      Api.User.is(entity) && entity.self ? 'Saved Messages' : entityTitle(entity) || peer.id;
    const presence = Api.User.is(entity)
      ? mapUserPresence(entity.status)
      : { presence: 'offline' as const };
    return {
      peer,
      ...(Api.Channel.is(entity) && entity.left ? { transient: true } : {}),
      ...(peer.kind === 'channel' && item.pts !== undefined ? { channelPts: item.pts } : {}),
      title,
      initials: initials(title),
      color: peerColor(peer.id, entity),
      username: entityUsername(entity),
      bot: Api.User.is(entity) && Boolean(entity.bot),
      isContact: Api.User.is(entity) && Boolean(entity.contact),
      broadcast: Api.Channel.is(entity) && Boolean(entity.broadcast),
      forum: Api.Channel.is(entity) && Boolean(entity.forum),
      protectedContent:
        (Api.Channel.is(entity) || Api.Chat.is(entity)) && Boolean(entity.noforwards),
      archived: item.folderId === 1,
      topMessageId: item.topMessage,
      topMessage: messages.get(`${peer.id}:${item.topMessage}`),
      unreadCount: item.unreadCount,
      unreadMark: Boolean(item.unreadMark),
      unreadMentionsCount: item.unreadMentionsCount,
      unreadReactionsCount: item.unreadReactionsCount,
      readInboxMaxId: item.readInboxMaxId,
      readOutboxMaxId: item.readOutboxMaxId,
      muted: isMuted(item.notifySettings, peer, entity),
      pinned: Boolean(item.pinned),
      permissions: mapDialogPermissions(peer, entity),
      hasAvatar: Api.User.is(entity)
        ? Api.UserProfilePhoto.is(entity.photo)
        : Api.Chat.is(entity) || Api.Channel.is(entity)
          ? Api.ChatPhoto.is(entity.photo)
          : false,
      avatarId:
        Api.User.is(entity) && Api.UserProfilePhoto.is(entity.photo)
          ? entity.photo.photoId.toString()
          : (Api.Chat.is(entity) || Api.Channel.is(entity)) && Api.ChatPhoto.is(entity.photo)
            ? entity.photo.photoId.toString()
            : undefined,
      ...presence,
    };
  }
  function mapDialogPermissions(
    peer: TelegramPeer,
    entity: Tl.TypeUser | Tl.TypeChat | undefined,
  ): TelegramChatPermissions {
    if (peer.kind === 'user' || Api.User.is(entity)) {
      return {
        canSendMessages: true,
        canSendMedia: true,
        canSendStickers: true,
        canSendPolls: true,
        canSendGifs: true,
        canPinMessages: true,
        canEditMessages: false,
        canDeleteMessages: false,
        canDeleteForEveryone: true,
        canDeleteChat: false,
        canDeleteChannel: false,
        canLeave: false,
        canViewMembers: false,
      };
    }
    const manageableEntity = Api.Channel.is(entity) || Api.Chat.is(entity) ? entity : undefined;
    if (!manageableEntity) {
      return {
        canSendMessages: false,
        canSendMedia: false,
        canSendStickers: false,
        canSendPolls: false,
        canSendGifs: false,
        canPinMessages: false,
        canEditMessages: false,
        canDeleteMessages: false,
        canDeleteForEveryone: false,
        canDeleteChat: false,
        canDeleteChannel: false,
        canLeave: true,
        canViewMembers: false,
      };
    }
    if (Api.Chat.is(entity) && (entity.deactivated || entity.migratedTo))
      return { ...groupFallbackPermissions(), canLeave: false };
    const creator = Boolean(manageableEntity?.creator);
    const rights = manageableEntity?.adminRights;
    const currentBanned = Api.Channel.is(entity) ? entity.bannedRights : undefined;
    const banned = currentBanned ?? manageableEntity?.defaultBannedRights;
    const canManageMessages = creator || Boolean(rights?.deleteMessages);
    const canPinMessages = creator || Boolean(rights?.pinMessages);
    const canEditMessages = creator || Boolean(rights?.editMessages);
    const base = {
      canSendMessages: !manageableEntity?.left && !banned?.sendMessages,
      canSendMedia: !banned?.sendMedia,
      canSendStickers: !banned?.sendStickers,
      canSendPolls: creator || Boolean(rights) || !banned?.sendPolls,
      canSendGifs: !banned?.sendGifs,
      canPinMessages,
      canEditMessages,
      canDeleteMessages: canManageMessages,
      canDeleteForEveryone: canManageMessages,
      canLeave: !creator,
      canViewMembers: true,
      canManageInvites: creator || Boolean(rights?.inviteUsers),
      canManageChat: creator || Boolean(rights),
    } satisfies Omit<TelegramChatPermissions, 'canDeleteChat' | 'canDeleteChannel' | 'memberCount'>;
    if (Api.Channel.is(entity)) {
      return {
        ...base,
        canSendMessages:
          base.canSendMessages &&
          (!entity.broadcast ||
            creator ||
            Boolean(rights?.postMessages) ||
            Boolean(entity.broadcastMessagesAllowed)),
        canDeleteChat: false,
        canDeleteChannel: creator,
        canViewMembers: !entity.broadcast,
        ...(entity.participantsCount === undefined
          ? {}
          : { memberCount: entity.participantsCount }),
      };
    }
    if (Api.Chat.is(entity)) {
      return {
        ...base,
        canDeleteChat: creator,
        canDeleteChannel: false,
        ...(entity.participantsCount === undefined
          ? {}
          : { memberCount: entity.participantsCount }),
      };
    }
    return { ...groupFallbackPermissions(), canLeave: true };
  }
  function groupFallbackPermissions(): TelegramChatPermissions {
    return {
      canSendMessages: false,
      canSendMedia: false,
      canSendStickers: false,
      canSendPolls: false,
      canSendGifs: false,
      canPinMessages: false,
      canEditMessages: false,
      canDeleteMessages: false,
      canDeleteForEveryone: false,
      canDeleteChat: false,
      canDeleteChannel: false,
      canLeave: true,
      canViewMembers: false,
    };
  }
  function mapUserPresence(status: Tl.TypeUserStatus | undefined): {
    presence: 'online' | 'recently' | 'offline';
    lastSeenAt?: number | undefined;
  } {
    if (Api.UserStatusOnline.is(status) && status.expires > Date.now() / 1000) {
      return { presence: 'online' };
    }
    if (Api.UserStatusOffline.is(status)) {
      return { presence: 'offline', lastSeenAt: status.wasOnline };
    }
    if (Api.UserStatusRecently.is(status)) return { presence: 'recently' };
    return { presence: 'offline' };
  }
  function mapPeer(
    peer: Tl.TypePeer,
    entities: Map<string, Tl.TypeUser | Tl.TypeChat>,
  ): TelegramPeer | undefined {
    const id = toPeerId(peer);
    if (!id) return undefined;
    const entity = entities.get(id);
    const accessHash =
      entity && 'accessHash' in entity && entity.accessHash !== undefined
        ? entity.accessHash.toString()
        : undefined;
    return { id, kind: peerKind(id), accessHash };
  }
  function peerFromId(id: string, entities: Map<string, Tl.TypeUser | Tl.TypeChat>): TelegramPeer {
    const entity = entities.get(id);
    const accessHash =
      entity && 'accessHash' in entity && entity.accessHash !== undefined
        ? entity.accessHash.toString()
        : undefined;
    return { id, kind: peerKind(id), accessHash };
  }
  function peerKind(id: string): TelegramPeer['kind'] {
    return id.startsWith('u:') ? 'user' : id.startsWith('c:') ? 'channel' : 'group';
  }
  function toPeerId(peer: Tl.TypePeer | undefined) {
    if (Api.PeerUser.is(peer)) return `u:${peer.userId}`;
    if (Api.PeerChat.is(peer)) return `g:${peer.chatId}`;
    if (Api.PeerChannel.is(peer)) return `c:${peer.channelId}`;
    return undefined;
  }
  function toInputPeer(peer: TelegramPeer): Tl.TypeInputPeer {
    const id = BigInt(peer.id.slice(2));
    const entity = state.entities.get(peer.id);
    const accessHash =
      peer.accessHash ??
      (entity && 'accessHash' in entity && entity.accessHash !== undefined
        ? entity.accessHash.toString()
        : '0');
    if (peer.kind === 'user') {
      if (Api.User.is(entity) && entity.self) return Api.InputPeerSelf();
      return Api.InputPeerUser({ userId: id, accessHash: BigInt(accessHash) });
    }
    if (peer.kind === 'channel') {
      return Api.InputPeerChannel({ channelId: id, accessHash: BigInt(accessHash) });
    }
    return Api.InputPeerChat({ chatId: id });
  }
  function inputChannel(peer: TelegramPeer) {
    if (peer.kind !== 'channel') throw new Error('Expected a channel peer.');
    const entity = state.entities.get(peer.id);
    const accessHash =
      peer.accessHash ??
      (entity && 'accessHash' in entity && entity.accessHash !== undefined
        ? entity.accessHash.toString()
        : '0');
    return Api.InputChannel({
      channelId: BigInt(peer.id.slice(2)),
      accessHash: BigInt(accessHash),
    });
  }
  function inputUser(peer: TelegramPeer) {
    if (peer.kind !== 'user') throw new Error('Expected a user peer.');
    const input = toInputPeer(peer);
    if (Api.InputPeerSelf.is(input)) return Api.InputUserSelf();
    if (!Api.InputPeerUser.is(input)) throw new Error('Expected a user peer.');
    return Api.InputUser({ userId: input.userId, accessHash: input.accessHash });
  }
  function entityUsername(entity: Tl.TypeUser | Tl.TypeChat | undefined): string | undefined {
    if (!Api.User.is(entity) && !Api.Channel.is(entity)) return undefined;
    if (entity.username) return entity.username;
    const list = entity.usernames;
    if (!Array.isArray(list) || !list.length) return undefined;
    const active = list.find(
      (u): u is { active?: boolean; username: string } =>
        Boolean(u && typeof u === 'object' && 'username' in u && typeof u.username === 'string' && u.username && 'active' in u && u.active),
    );
    if (active) return active.username;
    const first = list.find(
      (u): u is { username: string } =>
        Boolean(u && typeof u === 'object' && 'username' in u && typeof u.username === 'string' && u.username),
    );
    return first?.username;
  }
  function entityTitle(entity: Tl.TypeUser | Tl.TypeChat | undefined) {
    if (Api.User.is(entity)) {
      return (
        [entity.firstName, entity.lastName].filter(Boolean).join(' ') ||
        entityUsername(entity) ||
        (entity.deleted ? 'Deleted Account' : '')
      );
    }
    if (entity && 'title' in entity) return entity.title;
    return '';
  }
  function messagesFromUpdates(updates: Tl.TypeUpdates) {
    if (Api.Updates.is(updates) || Api.UpdatesCombined.is(updates)) {
      rememberEntities(updates.users, updates.chats);
      return updates.updates.flatMap((update) =>
        Api.UpdateNewMessage.is(update) || Api.UpdateNewChannelMessage.is(update)
          ? [update.message]
          : [],
      );
    }
    return [];
  }
  const mapShortSentMessage = Effect.fn('telegram.webTransport.shortSent')(function* (
    peer: TelegramPeer,
    text: string,
    randomId: string,
    result: Tl.UpdateShortSentMessage,
    reply?: TelegramReplyTarget,
    formats?: readonly TelegramTextFormat[],
  ) {
    const peerId =
      peer.kind === 'user'
        ? Api.PeerUser({ userId: BigInt(peer.id.slice(2)) })
        : peer.kind === 'channel'
          ? Api.PeerChannel({ channelId: BigInt(peer.id.slice(2)) })
          : Api.PeerChat({ chatId: BigInt(peer.id.slice(2)) });
    const message = mapMessage(
      Api.Message({
        id: result.id,
        out: true,
        peerId,
        date: result.date,
        message: text,
        ...(result.media ? { media: result.media } : {}),
        ...(result.entities
          ? { entities: result.entities }
          : formats?.length
            ? { entities: inputEntities(formats) }
            : {}),
        ...(reply
          ? {
              replyTo: Api.MessageReplyHeader({
                replyToMsgId: reply.messageId,
                ...(reply.topMessageId !== undefined
                  ? { replyToTopId: reply.topMessageId, forumTopic: true as const }
                  : {}),
                ...(reply.quoteText ? { quoteText: reply.quoteText } : {}),
              }),
            }
          : {}),
      }),
    );
    if (!message)
      return yield* Effect.fail(
        createMtprotoError('protocol', 'Telegram accepted the send but returned no message.'),
      );
    const sentMessage = { ...message, randomId };
    return { message: sentMessage, updateBatches: shortSentUpdateBatches(result, sentMessage) };
  });
  const mapOutgoingSendResult = Effect.fn('WebTelegramTransport.mapOutgoingSendResult')(function* (
    result: Tl.TypeUpdates,
    peer: TelegramPeer,
    randomId: string,
    failureMessage: string,
  ) {
    const rawFromUpdates = Api.UpdateShortSentMessage.is(result) ? [] : messagesFromUpdates(result);
    if (rawFromUpdates.length > 0) {
      yield* waitForStoryHydration(ensureStories(rawFromUpdates));
    }
    let message = rawFromUpdates
      .map((candidate) => mapMessage(candidate))
      .find(
        (candidate): candidate is TelegramMessage =>
          candidate?.peerId === peer.id && candidate.outgoing,
      );
    const returnedMessageId = Api.UpdateShortSentMessage.is(result)
      ? result.id
      : Api.Updates.is(result) || Api.UpdatesCombined.is(result)
        ? result.updates.find(
            (update): update is Tl.UpdateMessageID =>
              Api.UpdateMessageID.is(update) && sameTelegramLong(update.randomId, randomId),
          )?.id
        : undefined;
    if (!message && returnedMessageId !== undefined) {
      message = yield* getMessageById(peer, returnedMessageId);
    }
    if (!message) return yield* Effect.fail(createMtprotoError('protocol', failureMessage));
    const sentMessage = { ...message, randomId };
    return {
      message: sentMessage,
      updateBatches: Api.UpdateShortSentMessage.is(result)
        ? shortSentUpdateBatches(result, sentMessage)
        : toUpdateBatches(result, [sentMessage]),
    };
  });
  const getMessageById = Effect.fn('WebTelegramTransport.getMessageById')(function* (
    peer: TelegramPeer,
    messageId: number,
  ) {
    const id = [Api.InputMessageID({ id: messageId })];
    const result =
      peer.kind === 'channel'
        ? yield* (yield* getClient).invoke(
            Api.channels.GetMessages({ channel: inputChannel(peer), id }),
          )
        : yield* (yield* getClient).invoke(Api.messages.GetMessages({ id }));
    if (Api.messages.MessagesNotModified.is(result)) return undefined;
    rememberEntities(result.users, result.chats);
    yield* waitForStoryHydration(ensureStories(result.messages));
    return result.messages
      .map((candidate) => mapMessage(candidate))
      .find(
        (candidate): candidate is TelegramMessage =>
          candidate?.id === messageId && candidate.peerId === peer.id,
      );
  });
  function shortSentUpdateBatches(
    result: Tl.UpdateShortSentMessage,
    message: TelegramMessage,
  ): TransportUpdateBatch[] {
    return [
      {
        updates: [{ type: 'new-message', pts: result.pts, ptsCount: result.ptsCount, message }],

        date: result.date,
      },
    ];
  }
  function randomIdsByMessageId(updates: readonly Tl.TypeUpdate[]) {
    return new Map(
      updates.flatMap((update) =>
        Api.UpdateMessageID.is(update) ? [[update.id, update.randomId.toString()] as const] : [],
      ),
    );
  }
  function toUpdateBatches(
    updates: Tl.TypeUpdates,
    sentMessages: TelegramMessage[] = [],
  ): TransportUpdateBatch[] {
    const batch = mapUpdateEnvelope(updates);
    const sentByMessage = new Map(
      sentMessages
        .filter((message) => message.randomId !== undefined)
        .map((message) => [`${message.peerId}:${message.id}`, message]),
    );
    const correlatedBatch =
      sentByMessage.size === 0
        ? batch
        : {
            ...batch,
            updates: batch.updates.map((update) => {
              if (update.type !== 'new-message') return update;
              const sent = sentByMessage.get(`${update.message.peerId}:${update.message.id}`);
              return sent?.randomId
                ? { ...update, message: { ...update.message, randomId: sent.randomId } }
                : update;
            }),
          };
    return batch.updates.length > 0 ||
      batch.date !== undefined ||
      batch.seq !== undefined ||
      batch.seqStart !== undefined
      ? [correlatedBatch]
      : [];
  }
  function mapSearchPage(
    result: Tl.messages.Messages | Tl.messages.MessagesSlice | Tl.messages.ChannelMessages,
    limit: number,
    global: boolean,
    offset?: TelegramSearchOffset,
  ): TelegramSearchPage {
    const rawMessages = result.messages.slice(0, limit);
    const messages = rawMessages
      .map((message) => mapMessage(message))
      .filter((message): message is TelegramMessage => Boolean(message));
    const channelPts = Api.messages.ChannelMessages.is(result) ? result.pts : undefined;
    if (global && !(Api.messages.MessagesSlice.is(result) && result.nextRate !== undefined)) {
      return { messages, hasMore: false, ...(channelPts === undefined ? {} : { channelPts }) };
    }

    let last: Tl.Message | Tl.MessageService | undefined;
    for (let index = rawMessages.length - 1; index >= 0; index -= 1) {
      const candidate = rawMessages[index];
      if (Api.Message.is(candidate) || Api.MessageService.is(candidate)) {
        last = candidate;
        break;
      }
    }
    if (!last || (!global && offset?.messageId && last.id >= offset.messageId)) {
      return { messages, hasMore: false, ...(channelPts === undefined ? {} : { channelPts }) };
    }
    const nextPeer = global ? mapPeer(last.peerId, state.entities) : undefined;
    if (global && !nextPeer) {
      return { messages, hasMore: false, ...(channelPts === undefined ? {} : { channelPts }) };
    }
    const nextOffset: TelegramSearchOffset = {
      messageId: last.id,
      ...(nextPeer ? { peer: nextPeer } : {}),
      ...(global
        ? { rate: Api.messages.MessagesSlice.is(result) ? (result.nextRate ?? 0) : 0 }
        : {}),
    };
    return {
      messages,
      hasMore: true,
      nextOffset,
      ...(channelPts === undefined ? {} : { channelPts }),
    };
  }
  function rememberEntities(users: readonly Tl.TypeUser[], chats: readonly Tl.TypeChat[]) {
    for (const user of users) {
      rememberBounded(state.entities, `u:${user.id}`, user, MAX_ENTITY_ENTRIES);
    }
    for (const chat of chats) {
      const prefix = Api.Channel.is(chat) || Api.ChannelForbidden.is(chat) ? 'c' : 'g';
      rememberBounded(state.entities, `${prefix}:${chat.id}`, chat, MAX_ENTITY_ENTRIES);
    }
  }
  const fetchEntity = Effect.fn('WebTelegramTransport.fetchEntity')(function* (peer: TelegramPeer) {
    if (peer.kind === 'user') {
      const users = yield* (yield* getClient).invoke(Api.users.GetUsers({ id: [inputUser(peer)] }));
      rememberEntities(users, []);
      return users.find((user) => `u:${user.id}` === peer.id);
    }
    const result =
      peer.kind === 'channel'
        ? yield* (yield* getClient).invoke(Api.channels.GetChannels({ id: [inputChannel(peer)] }))
        : yield* (yield* getClient).invoke(
            Api.messages.GetChats({ id: [BigInt(peer.id.slice(2))] }),
          );
    rememberEntities([], result.chats);
    return result.chats.find((chat) => {
      const prefix = Api.Channel.is(chat) || Api.ChannelForbidden.is(chat) ? 'c' : 'g';
      return `${prefix}:${chat.id}` === peer.id;
    });
  });
  function hasDownloadableAvatar(entity: Tl.TypeUser | Tl.TypeChat | undefined) {
    if (Api.User.is(entity)) return Api.UserProfilePhoto.is(entity.photo);
    if (Api.Chat.is(entity) || Api.Channel.is(entity)) {
      return Api.ChatPhoto.is(entity.photo);
    }
    return false;
  }
  function rememberBounded<Key, Value>(
    cache: Map<Key, Value>,
    key: Key,
    value: Value,
    limit: number,
  ) {
    cache.delete(key);
    cache.set(key, value);
    while (cache.size > limit) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }
  function forgetMessageMedia(peerId: string, messageId: number) {
    const key = `${peerId}:${messageId}`;
    state.messageMedia.delete(key);
    state.linkPreviewPhotos.delete(key);
  }
  function clearRuntimeCaches() {
    state.messageMedia.clear();
    state.richMessageMedia.clear();
    state.stories.clear();
    state.linkPreviewPhotos.clear();
    state.stickerDocuments.clear();
    state.wallpaperDocuments.clear();
    state.entities.clear();
    state.migrationSources.clear();
    state.channelSenderRoles.clear();
    state.channelRolesLoaded.clear();
    state.notifyDefaults.clear();
    state.notifyDefaultsLoaded = false;
    state.phoneNumber = '';
    state.phoneCodeHash = '';
  }
  function waitForOptionalEnrichment(operation: Effect.Effect<unknown, unknown>) {
    return optionalEnrichmentDeadlineMs === 0
      ? operation.pipe(Effect.ignore)
      : operation.pipe(Effect.timeout(optionalEnrichmentDeadlineMs), Effect.ignore);
  }
  function waitForStoryHydration(operation: Effect.Effect<unknown, unknown>) {
    return operation.pipe(Effect.timeout(8_000), Effect.ignore);
  }
  const ensureNotifyDefaults = Effect.fn('WebTelegramTransport.ensureNotifyDefaults')(function* () {
    if (state.notifyDefaultsLoaded) return;
    const client = yield* getClient;
    const requests = [
      ['users', Api.InputNotifyUsers()],
      ['groups', Api.InputNotifyChats()],
      ['channels', Api.InputNotifyBroadcasts()],
    ] as const;
    const results = yield* Effect.all(
      requests.map(([, peer]) =>
        client.invoke(Api.account.GetNotifySettings({ peer })).pipe(Effect.result),
      ),
      { concurrency: 3 },
    );
    results.forEach((result, index) => {
      if (Result.isSuccess(result) && Api.PeerNotifySettings.is(result.success)) {
        state.notifyDefaults.set(requests[index]![0], result.success);
      }
    });
    state.notifyDefaultsLoaded = true;
  });
  function isMuted(
    settings: Tl.TypePeerNotifySettings | undefined,
    peer?: TelegramPeer,
    entity?: Tl.TypeUser | Tl.TypeChat,
  ) {
    const kind =
      Api.User.is(entity) || peer?.kind === 'user'
        ? 'users'
        : Api.Channel.is(entity) && entity.broadcast
          ? 'channels'
          : 'groups';
    const defaultSettings = state.notifyDefaults.get(kind);
    const muteUntil = Number(
      settings && 'muteUntil' in settings && settings.muteUntil !== undefined
        ? settings.muteUntil
        : defaultSettings && 'muteUntil' in defaultSettings
          ? defaultSettings.muteUntil
          : 0,
    );
    return muteUntil < 0 || muteUntil > Date.now() / 1000;
  }
  function initials(title: string) {
    return title
      .split(/\s+/)
      .slice(0, 2)
      .map((part) => part[0]?.toLocaleUpperCase())
      .join('');
  }
  function senderAvatar(senderId: string, sender: Tl.TypeUser | Tl.TypeChat | undefined) {
    if (!sender) return { senderColor: peerColor(senderId) };
    const photo = Api.User.is(sender)
      ? Api.UserProfilePhoto.is(sender.photo)
        ? sender.photo
        : undefined
      : Api.Chat.is(sender) || Api.Channel.is(sender)
        ? Api.ChatPhoto.is(sender.photo)
          ? sender.photo
          : undefined
        : undefined;
    return {
      senderHasAvatar: Boolean(photo),
      senderAvatarId: photo?.photoId.toString(),
      senderColor: peerColor(senderId, sender),
      senderColorVersion: 2,
    };
  }
  function mapGroupMember(user: Tl.User, role: { role?: string; roleKind?: 'owner' | 'admin' }) {
    const peer = mapPeer(Api.PeerUser({ userId: user.id }), state.entities)!;
    const title = entityTitle(user) || peer.id;
    const photo = Api.UserProfilePhoto.is(user.photo) ? user.photo : undefined;
    return {
      peer,
      title,
      initials: initials(title),
      color: peerColor(peer.id, user),
      username: entityUsername(user),
      firstName: user.firstName,
      isSelf: Boolean(user.self),
      ...role,
      hasAvatar: Boolean(photo),
      avatarId: photo?.photoId.toString(),
      ...mapUserPresence(user.status),
    };
  }
  function senderRole(peerId: string, senderId: string, postAuthor?: string) {
    const role = state.channelSenderRoles.get(`${peerId}:${senderId}`);
    const label = postAuthor?.trim() || role?.label;
    if (!label) return {};
    const ownerLabel = /^(owner|creator|владелец)$/iu.test(label);
    return { senderRole: label, senderRoleKind: role?.kind ?? (ownerLabel ? 'owner' : 'admin') };
  }
  const ensureChannelSenderRoles = Effect.fn('WebTelegramTransport.ensureChannelSenderRoles')(
    function* (peer: TelegramPeer, senderIds: readonly string[]) {
      if (peer.kind !== 'channel' || state.channelRolesLoaded.has(peer.id)) return;
      const client = yield* getClient;
      const result = yield* client
        .invoke(
          Api.channels.GetParticipants({
            channel: inputChannel(peer),
            filter: Api.ChannelParticipantsAdmins(),
            offset: 0,
            limit: 200,
            hash: 0n,
          }),
        )
        .pipe(Effect.result);
      if (Result.isSuccess(result) && Api.channels.ChannelParticipants.is(result.success)) {
        rememberEntities(result.success.users, result.success.chats);
        for (const participant of result.success.participants) {
          if (Api.ChannelParticipantCreator.is(participant)) {
            state.channelSenderRoles.set(`${peer.id}:u:${participant.userId}`, {
              label: participant.rank?.trim() || 'owner',
              kind: 'owner',
            });
          } else if (Api.ChannelParticipantAdmin.is(participant)) {
            state.channelSenderRoles.set(`${peer.id}:u:${participant.userId}`, {
              label: participant.rank?.trim() || 'admin',
              kind: 'admin',
            });
          }
        }
      } else {
        yield* fetchVisibleChannelSenderRoles(peer, senderIds, client);
      }
      state.channelRolesLoaded.add(peer.id);
    },
  );
  const fetchVisibleChannelSenderRoles = Effect.fn(
    'WebTelegramTransport.fetchVisibleChannelSenderRoles',
  )(function* (peer: TelegramPeer, senderIds: readonly string[], client: MtprotoClient) {
    const userIds = [...new Set(senderIds.filter((senderId) => senderId.startsWith('u:')))].slice(
      0,
      20,
    );
    const results = yield* Effect.all(
      userIds.map((senderId) =>
        client
          .invoke(
            Api.channels.GetParticipant({
              channel: inputChannel(peer),
              participant: toInputPeer({ id: senderId, kind: 'user' }),
            }),
          )
          .pipe(Effect.result),
      ),
      { concurrency: 4 },
    );
    results.forEach((result, index) => {
      if (!Result.isSuccess(result) || !Api.channels.ChannelParticipant.is(result.success)) return;
      rememberEntities(result.success.users, result.success.chats);
      const participant = result.success.participant;
      if (Api.ChannelParticipantCreator.is(participant)) {
        state.channelSenderRoles.set(`${peer.id}:${userIds[index]}`, {
          label: participant.rank?.trim() || 'owner',
          kind: 'owner',
        });
      } else if (Api.ChannelParticipantAdmin.is(participant)) {
        state.channelSenderRoles.set(`${peer.id}:${userIds[index]}`, {
          label: participant.rank?.trim() || 'admin',
          kind: 'admin',
        });
      }
    });
  });
  function peerColor(peerId: string, entity?: Tl.TypeUser | Tl.TypeChat) {
    const color = entity && 'color' in entity ? entity.color : undefined;
    if (Api.PeerColorCollectible.is(color)) {
      const value = color.darkAccentColor ?? color.accentColor;
      return `#${(value & 0xffffff).toString(16).padStart(6, '0')}`;
    }
    return telegramPeerColor(peerId, Api.PeerColor.is(color) ? color.color : undefined);
  }
  return {
    connect,
    disconnect: () => disconnect,
    logOut: () => logOut,
    isAuthorized,
    getAuthorizedAccountId,
    requestCode,
    watchQrLogin: () =>
      Stream.unwrap(getClient.pipe(Effect.map((client) => watchClientQrLogin(client, loginHub)))),
    submitCode,
    submitPassword,
    getCurrentState,
    getDifference,
    getChannelDifference,
    getDialogs,
    resolveUsername,
    getDiscussion,
    getReplies,
    searchPeers,
    getDialog,
    createChat,
    checkChatInvite,
    getManagedParticipants: participants.getManagedParticipants,
    addChatMember: (peer, user) =>
      participants
        .addChatMember(peer, user)
        .pipe(
          Effect.map((result) => ({
            missingUserIds: result.missingUserIds,
            updateBatches: toUpdateBatches(result.updates),
          })),
        ),
    editChatParticipant: (peer, user, change) =>
      participants
        .editChatParticipant(peer, user, change)
        .pipe(
          Effect.map((updates) => ({ updateBatches: updates ? toUpdateBatches(updates) : [] })),
        ),
    upgradeChat: (peer) =>
      management
        .upgradeChat(peer)
        .pipe(
          Effect.map((result) => ({
            peer: result.peer,
            title: result.title,
            updateBatches: result.updates ? toUpdateBatches(result.updates) : [],
          })),
        ),
    ...savedMessages,
    setSavedMessageTags: (messageId, reactions) =>
      savedMessages
        .setSavedMessageTags(messageId, reactions)
        .pipe(Effect.map((updates) => ({ updateBatches: toUpdateBatches(updates) }))),
    getChatManagement,
    getAdminLog: adminLog.getAdminLog,
    setChatSetting: (peer, change) =>
      management
        .setChatSetting(peer, change)
        .pipe(
          Effect.map((updates) => ({ updateBatches: updates ? toUpdateBatches(updates) : [] })),
        ),
    ...chatInviteMethods({ client: getClient, inputPeer: toInputPeer, remember: rememberEntities }),
    getJoinRequests,
    resolveJoinRequest,
    resolveAllJoinRequests,
    joinChatInvite,
    getHistory,
    getHistoryAround,
    readHistory,
    ...forums,
    createForumTopic: (...args) =>
      forums
        .createForumTopic(...args)
        .pipe(Effect.map((result) => ({ updateBatches: toUpdateBatches(result) }))),
    editForumTopic: (...args) =>
      forums
        .editForumTopic(...args)
        .pipe(Effect.map((result) => ({ updateBatches: toUpdateBatches(result) }))),
    pinForumTopic: (...args) =>
      forums
        .pinForumTopic(...args)
        .pipe(Effect.map((result) => ({ updateBatches: toUpdateBatches(result) }))),
    ...folders,
    joinFolderUpdates: (id, peers) =>
      folders
        .joinFolderUpdates(id, peers)
        .pipe(Effect.map((result) => ({ updateBatches: toUpdateBatches(result) }))),
    joinFolderInvite: (slug, peers) =>
      folders
        .joinFolderInvite(slug, peers)
        .pipe(Effect.map((result) => ({ updateBatches: toUpdateBatches(result) }))),
    getUnreadNotifications,
    readAllNotifications,
    readMessageContents,
    getReadOutboxMaxId,
    getSharedMediaCounts,
    getSharedMedia,
    searchMessages,
    getPinnedMessages,
    setUnreadMark,
    setMuted,
    getUserDetails,
    updateContact,
    deleteContact,
    getGroupMembers,
    setBlocked,
    setPinnedDialog,
    setArchived,
    deleteDialog,
    setPinnedMessage,
    setTyping,
    stopLiveDraft,
    queryWidget,
    sendText,
    sendContact,
    sendPoll,
    updatePoll,
    sendFile,
    sendAlbum,
    downloadMedia,
    downloadAvatar,
    getThemes,
    getChatAppearance,
    getWallpapers,
    downloadWallpaper,
    getRecentStickers,
    searchStickers,
    getFavoriteStickers,
    setStickerFavorite,
    getStickerPacks,
    getStickerPack,
    searchStickerPacks,
    setStickerPackInstalled,
    getSavedGifs,
    searchGifs,
    downloadSticker,
    downloadCustomEmoji,
    getBotApp,
    requestWebApp,
    prolongWebApp,
    sendWebAppData,
    invokeWebAppMethod,
    getBotCommands,
    startBot,
    answerBotCallback,
    requestUrlAuth,
    acceptUrlAuth,
    sendSticker,
    getReactionPeople,
    getMessageReadReceipts,
    getPollVotes,
    getActiveSessions,
    getPrivacy,
    setPrivacy,
    getReadTimePrivacy,
    setReadTimePrivacy,
    terminateSession,
    setSessionTtl,
    setReaction,
    deleteMessages,
    editMessage,
    forwardMessage,
    forwardMessages,
    updates: Stream.fromPubSub(updateHub),
  } satisfies TelegramTransport;
});
