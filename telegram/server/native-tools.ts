import { ExpressionCache } from '../../shared/expression-cache';
import { Effect } from 'effect';
import { randomBytes } from 'node:crypto';
import type {
  TelegramMessage,
  TelegramTransport,
  TelegramPeer,
  TelegramSticker,
  TelegramStickerPack,
} from '../src/telegram/types';
import type { MessagingEngine } from '../src/telegram/core/engine';
import type { AccountTools, ChatTools } from '../../server/telegram/tools';
const randomId = () => randomBytes(8).readBigInt64LE().toString();
export function nativeTools(
  transport: TelegramTransport,
  expressions: () => MessagingEngine,
  peer: (id: string) => Promise<TelegramPeer>,
  remember: (p: TelegramPeer) => void,
  requireAccount: () => void,
  rememberMessages?: (messages: readonly TelegramMessage[]) => void,
  index?: ReturnType<typeof import('./sticker-index').stickerIndex>,
) {
  const stickers = new Map<string, TelegramSticker>();
  // An installed collection may itself exceed the transient search cache.
  const installed = new Map<string, TelegramSticker>();
  function describe(s: TelegramSticker, id: string) {
    const { emoji, mimeType, size, title } = s;
    return { id, emoji, mimeType, size, title };
  }
  function installedItem(s: TelegramSticker) {
    installed.set(s.id, s);
    return describe(s, s.id);
  }
  function item(s: TelegramSticker) {
    // Inline results for the same document can refer to different bot searches.
    const id = s.inlineQueryId ? s.id + ':' + s.inlineQueryId : s.id;
    stickers.delete(id);
    stickers.set(id, s);
    if (stickers.size > 10000) stickers.delete(stickers.keys().next().value!);
    return describe(s, id);
  }
  function known(id: string) {
    const found = stickers.get(id) ?? installed.get(id);
    if (!found) throw new Error('Open the sticker catalog to load this document');
    return found;
  }
  const pack = (p: TelegramStickerPack, mapSticker = item) => ({
    id: p.id,
    title: p.title,
    shortName: p.shortName,
    installed: p.installed,
    count: p.count,
    stickers: p.stickers.map(mapSticker),
  });
  const run = Effect.runPromise;
  // Recent stickers and saved GIFs already have a persistent index in the engine.
  // Keep the remaining catalogs local to this account, including peer-scoped GIF searches.
  const catalogs = new ExpressionCache<unknown>(48, 60_000);
  function catalog<T>(key: unknown[], load: () => Promise<T>) {
    return catalogs.read(JSON.stringify(key), load) as Promise<T>;
  }
  const unavailable = () => {
    throw new Error('Telegram operation unavailable');
  };
  const ok = { ok: true };
  return {
    async accountTools(a: AccountTools) {
      requireAccount();
      switch (a.action) {
        case 'resolve-username': {
          if (!transport.resolveUsername) return unavailable();
          const result = await run(transport.resolveUsername(a.username.replace(/^@/, '')));
          if (result) remember(result.peer);
          return { result };
        }
        case 'folder-updates':
        case 'check-folder-invite': {
          const r =
            a.action === 'folder-updates' && transport.getFolderUpdates
              ? await run(transport.getFolderUpdates(a.folderId))
              : a.action === 'check-folder-invite' && transport.checkFolderInvite
                ? await run(transport.checkFolderInvite(a.slug))
                : unavailable();
          for (const info of r.peers) remember(info.peer);
          return r;
        }
        case 'folder-links': {
          if (!transport.getFolderLinks) return unavailable();
          const links = await run(transport.getFolderLinks(a.folderId));
          for (const link of links) link.peers.forEach(remember);
          return { links };
        }
        case 'join-folder-updates':
          if (!transport.joinFolderUpdates) return unavailable();
          await run(transport.joinFolderUpdates(a.folderId, await Promise.all(a.peers.map(peer))));
          return ok;
        case 'export-folder-link':
          return transport.exportFolderLink
            ? run(
                transport.exportFolderLink(
                  a.folderId,
                  a.title,
                  await Promise.all(a.peers.map(peer)),
                ),
              )
            : unavailable();
        case 'delete-folder-link':
          if (!transport.deleteFolderLink) return unavailable();
          await run(transport.deleteFolderLink(a.folderId, a.slug));
          return ok;
        case 'join-folder-invite':
          if (!transport.joinFolderInvite) return unavailable();
          await run(transport.joinFolderInvite(a.slug, await Promise.all(a.peers.map(peer))));
          return ok;
        case 'themes':
          return transport.getThemes ? { themes: await run(transport.getThemes()) } : unavailable();
        case 'wallpapers':
          return transport.getWallpapers
            ? { wallpapers: await run(transport.getWallpapers()) }
            : unavailable();
        case 'saved-dialogs': {
          if (!transport.getSavedDialogs) return unavailable();
          const r = await run(
            transport.getSavedDialogs(
              a.offset
                ? {
                    peer: await peer(a.offset.peerId),
                    messageId: a.offset.messageId,
                    date: a.offset.date,
                  }
                : undefined,
            ),
          );
          const self = transport.getSavedMessagesInfo
            ? await run(transport.getSavedMessagesInfo())
            : undefined;
          if (self) remember(self.peer);
          for (const d of r.dialogs) remember(d.peer);
          if (r.nextOffset) remember(r.nextOffset.peer);
          return {
            ...r,
            selfPeerId: self?.peer.id,
            nextOffset: r.nextOffset
              ? {
                  peerId: r.nextOffset.peer.id,
                  date: r.nextOffset.date,
                  messageId: r.nextOffset.messageId,
                }
              : undefined,
          };
        }
        case 'search-peers': {
          const entries = await run(transport.searchPeers(a.query, a.count));
          for (const e of entries) remember(e.peer);
          return { peers: entries };
        }
        case 'create-chat': {
          if (!transport.createChat) return unavailable();
          const { peer: created, missingUserIds } = await run(
            transport.createChat({
              kind: a.kind,
              title: a.title,
              about: a.about,
              users: await Promise.all(a.users.map(peer)),
            }),
          );
          remember(created);
          return { peerId: created.id, missingUserIds };
        }
        case 'check-invite':
        case 'join-invite': {
          if (a.action === 'check-invite' && transport.checkChatInvite) {
            const result = await run(transport.checkChatInvite(a.hash));
            if (result.peer) remember(result.peer);
            return result;
          }
          if (a.action === 'join-invite' && transport.joinChatInvite) {
            const result = await run(transport.joinChatInvite(a.hash));
            if (result.peer) remember(result.peer);
            return { status: result.status, peerId: result.peer?.id };
          }
          return unavailable();
        }
        case 'sessions':
          return transport.getActiveSessions ? run(transport.getActiveSessions()) : unavailable();
        case 'terminate-session':
          if (!transport.terminateSession) return unavailable();
          await run(transport.terminateSession(a.sessionId));
          return ok;
        case 'session-ttl':
          if (!transport.setSessionTtl) return unavailable();
          await run(transport.setSessionTtl(a.days));
          return ok;
        case 'read-time-privacy':
          if (a.hidden !== undefined && transport.setReadTimePrivacy)
            return { hidden: await run(transport.setReadTimePrivacy(a.hidden)) };
          return transport.getReadTimePrivacy
            ? { hidden: await run(transport.getReadTimePrivacy()) }
            : unavailable();
        case 'privacy':
        case 'set-privacy': {
          const res =
            a.action === 'privacy' && transport.getPrivacy
              ? await run(transport.getPrivacy(a.key))
              : a.action === 'set-privacy' && transport.setPrivacy
                ? await run(
                    transport.setPrivacy(a.key, {
                      audience: a.audience,
                      exceptions: await Promise.all(
                        (a.exceptions ?? []).map(async (e) => ({
                          ...e,
                          peer: await peer(e.peerId),
                        })),
                      ),
                    }),
                  )
                : unavailable();
          for (const entry of res.peers) remember(entry.peer);
          return res;
        }
        case 'profile': {
          if (!transport.getSavedMessagesInfo) return unavailable();
          const { peer: self } = await run(transport.getSavedMessagesInfo());
          remember(self);
          return run(transport.getUserDetails(self));
        }
        case 'saved-tags':
          return transport.getSavedTags
            ? run(transport.getSavedTags(a.peerId ? await peer(a.peerId) : undefined))
            : unavailable();
        case 'rename-saved-tag':
          if (!transport.renameSavedTag) return unavailable();
          await run(transport.renameSavedTag(a.reaction, a.title));
          return ok;
        case 'tag-saved-message':
          if (!transport.setSavedMessageTags) return unavailable();
          await run(transport.setSavedMessageTags(a.messageId, a.reactions));
          return ok;
        case 'pin-saved-dialog':
          if (!transport.pinSavedDialog) return unavailable();
          await run(transport.pinSavedDialog(await peer(a.peerId), a.pinned));
          return ok;
        case 'stickers': {
          if (a.source === 'favorites')
            return transport.getFavoriteStickers
              ? {
                  stickers: (
                    await catalog(['favorites'], () => run(expressions().getFavoriteStickers()))
                  ).map(item),
                }
              : unavailable();
          if (a.source === 'search' || a.query) {
            if (!transport.searchStickers) return unavailable();
            const r = await catalog(['search', a.query, a.offset], () =>
              run(expressions().searchStickers(a.query ?? '', a.offset)),
            );
            return { ...r, stickers: r.stickers.map(item) };
          }
          return { stickers: (await run(expressions().getRecentStickers())).map(item) };
        }
        case 'local-stickers': {
          if (!index || !a.query.trim()) return { stickers: [] };
          const result = await index.search(a.query);
          return { ...result, stickers: result.stickers.map(item) };
        }
        case 'sticker-packs': {
          if (a.query && transport.searchStickerPacks) {
            const matches = await catalog(['packs', a.query], () =>
              run(expressions().searchStickerPacks(a.query!)),
            );
            return { packs: matches.map((p) => pack(p)) };
          }
          const packs = await catalog(['installed'], () => run(expressions().getStickerPacks()));
          installed.clear();
          return { packs: packs.map((p) => pack(p, installedItem)), index: index?.status() };
        }
        case 'sticker-pack':
          return transport.getStickerPack
            ? pack(
                await catalog(['pack', a.shortName], () =>
                  run(expressions().getStickerPack(a.shortName)),
                ),
              )
            : unavailable();
        case 'install-sticker-pack':
          if (!transport.getStickerPack || !transport.setStickerPackInstalled) return unavailable();
          await run(
            expressions().setStickerPackInstalled(
              await run(expressions().getStickerPack(a.shortName)),
              a.installed,
            ),
          );
          catalogs.clear();
          index?.refresh();
          return { installed: true };
        case 'favorite-sticker':
          if (!transport.setStickerFavorite) return unavailable();
          await run(expressions().setStickerFavorite(known(a.stickerId), a.favorite));
          catalogs.clear();
          return { favorite: true };
        case 'gifs':
          return { stickers: (await run(expressions().getSavedGifs())).map(item) };
      }
    },
    async stickerAsset(id: string) {
      requireAccount();
      return run(expressions().downloadSticker(known(id)));
    },
    async chatTools(id: string, a: ChatTools) {
      const target = await peer(id);
      switch (a.action) {
        case 'profile':
          return run(transport.getUserDetails(target));
        case 'upgrade': {
          if (!transport.upgradeChat) return unavailable();
          const result = await run(transport.upgradeChat(target));
          remember(result.peer);
          return { peerId: result.peer.id, title: result.title };
        }
        case 'mute': {
          const eng = expressions();
          const changed = await run(eng.setMuted(target, a.selected));
          if (!changed) {
            const snap = eng.snapshot();
            throw new Error(
              snap.operationError || snap.error || 'Could not update notification settings',
            );
          }
          return ok;
        }
        case 'archive': {
          const eng = expressions();
          const changed = await run(eng.setArchived(target, a.selected));
          if (!changed) {
            const snap = eng.snapshot();
            throw new Error(snap.operationError || snap.error || 'Could not update archive status');
          }
          return ok;
        }
        case 'pin-dialog': {
          const eng = expressions();
          const changed = await run(eng.setPinnedDialog(target, a.selected));
          if (!changed) {
            const snap = eng.snapshot();
            throw new Error(snap.operationError || snap.error || 'Could not update pinned chat');
          }
          return ok;
        }
        case 'unread-notifications':
          return transport.getUnreadNotifications
            ? run(transport.getUnreadNotifications(target, a.kind))
            : unavailable();
        case 'read-notifications': {
          if (!transport.readAllNotifications) return unavailable();
          const eng = expressions();
          await run(
            eng.markAllNotificationsRead
              ? eng.markAllNotificationsRead(target, a.kind)
              : transport.readAllNotifications(target, a.kind),
          );
          return ok;
        }
        case 'read-contents':
          await run(transport.readMessageContents(target, [...a.messageIds]));
          return ok;
        case 'read-outbox':
          return transport.getReadOutboxMaxId
            ? { maxId: await run(transport.getReadOutboxMaxId(target)) }
            : unavailable();
        case 'shared-media-counts':
          return run(transport.getSharedMediaCounts(target));
        case 'search-saved-tag':
        case 'shared-media': {
          const offset = a.offset
            ? {
                messageId: a.offset.messageId,
                rate: a.offset.rate,
                peer: a.offset.peerId ? await peer(a.offset.peerId) : undefined,
              }
            : undefined;
          const r =
            a.action === 'shared-media'
              ? await run(transport.getSharedMedia(target, a.kind, a.count, offset))
              : await run(
                  transport.searchMessages('', target, a.count, offset, {
                    savedPeer: a.source ? await peer(a.source) : undefined,
                    savedReactions: [a.reaction],
                  }),
                );
          if (r.nextOffset?.peer) remember(r.nextOffset.peer);
          rememberMessages?.(r.messages);
          return {
            messages: r.messages,
            hasMore: r.hasMore,
            nextOffset: r.nextOffset
              ? {
                  messageId: r.nextOffset.messageId,
                  rate: r.nextOffset.rate,
                  peerId: r.nextOffset.peer?.id,
                }
              : undefined,
          };
        }
        case 'poll-votes': {
          if (!transport.getPollVotes) return unavailable();
          const result = await run(transport.getPollVotes(target, a.messageId, a.option, a.offset));
          for (const person of result.people) remember(person.peer);
          return result;
        }
        case 'read-receipts': {
          if (!transport.getMessageReadReceipts) return unavailable();
          const result = await run(transport.getMessageReadReceipts(target, a.messageId));
          for (const person of result.people) remember(person.peer);
          return result;
        }
        case 'reaction-people': {
          if (!transport.getReactionPeople) return unavailable();
          const result = await run(transport.getReactionPeople(target, a.messageId, a.emoji));
          for (const person of result.people) remember(person.peer);
          return result;
        }
        case 'stop-live-draft':
          if (!transport.stopLiveDraft) return unavailable();
          await run(transport.stopLiveDraft(target, a.randomId, a.topicId));
          return ok;
        case 'send-contact': {
          if (!transport.sendContact) return unavailable();
          const { action: _, messageId, ...contact } = a;
          const { message } = await run(
            transport.sendContact(
              target,
              contact,
              randomId(),
              messageId ? { messageId } : undefined,
            ),
          );
          return { message };
        }
        case 'bot-app':
          return transport.getBotApp
            ? run(transport.getBotApp(target, a.shortName))
            : unavailable();
        case 'forward-many': {
          if (!transport.forwardMessages) return unavailable();
          const dest = await peer(a.toPeerId);
          const { messages } = await run(
            transport.forwardMessages(
              target,
              dest,
              a.messageIds.map((messageId) => ({ messageId, randomId: randomId() })),
              {
                topMessageId: a.topMessageId,
                hideAuthor: a.hideAuthor,
                hideCaption: a.hideCaption,
              },
            ),
          );
          return { messages };
        }
        case 'appearance':
          return transport.getChatAppearance
            ? run(transport.getChatAppearance(target))
            : unavailable();
        case 'block':
          await run(transport.setBlocked(target, a.selected));
          return ok;
        case 'set-contact':
          if (!transport.updateContact) return unavailable();
          await run(transport.updateContact(target, a.firstName, a.lastName, a.phone));
          return ok;
        case 'delete-contact':
          if (!transport.deleteContact) return unavailable();
          await run(transport.deleteContact(target));
          return ok;
        case 'members': {
          if (!transport.getManagedParticipants) return unavailable();
          const page = await run(
            transport.getManagedParticipants(target, a.filter, a.query, a.offset),
          );
          for (const p of page.people) remember(p.peer);
          return page;
        }
        case 'edit-member':
          if (!transport.editChatParticipant) return unavailable();
          await run(transport.editChatParticipant(target, await peer(a.userId), a.change));
          return ok;
        case 'admin-log': {
          if (!transport.getAdminLog) return unavailable();
          const page = await run(
            transport.getAdminLog(target, {
              ...(a.query && { query: a.query }),
              ...(a.filter && { filter: a.filter }),
              ...(a.beforeId && { beforeId: a.beforeId }),
              ...(a.actorId && { actor: await peer(a.actorId) }),
            }),
          );
          for (const event of page.events) remember(event.actor.peer);
          return page;
        }
        case 'management':
          return transport.getChatManagement
            ? run(transport.getChatManagement(target))
            : unavailable();
        case 'chat-setting':
          if (!transport.setChatSetting) return unavailable();
          await run(transport.setChatSetting(target, a.change));
          return ok;
        case 'invite-links':
          return transport.getChatInviteLinks
            ? run(transport.getChatInviteLinks(target, a.revoked, a.offset))
            : unavailable();
        case 'create-invite':
          return transport.exportChatInviteLink
            ? run(transport.exportChatInviteLink(target, a.draft))
            : unavailable();
        case 'edit-invite':
          if (!transport.editChatInviteLink) return unavailable();
          await run(transport.editChatInviteLink(target, a.url, a.draft));
          return ok;
        case 'revoke-invite':
          if (!transport.revokeChatInviteLink) return unavailable();
          await run(transport.revokeChatInviteLink(target, a.url));
          return ok;
        case 'delete-invite':
          if (!transport.deleteChatInviteLink) return unavailable();
          await run(transport.deleteChatInviteLink(target, a.url));
          return ok;
        case 'join-requests': {
          if (!transport.getJoinRequests) return unavailable();
          const r = await run(
            transport.getJoinRequests(
              target,
              a.query,
              a.offset ? { date: a.offset.date, user: await peer(a.offset.userId) } : undefined,
            ),
          );
          for (const p of r.people) remember(p.peer);
          if (r.nextOffset) remember(r.nextOffset.user);
          return {
            ...r,
            nextOffset: r.nextOffset
              ? { date: r.nextOffset.date, userId: r.nextOffset.user.id }
              : undefined,
          };
        }
        case 'resolve-join-request':
          if (!transport.resolveJoinRequest) return unavailable();
          await run(transport.resolveJoinRequest(target, await peer(a.userId), a.approved));
          return ok;
        case 'resolve-all-join-requests':
          if (!transport.resolveAllJoinRequests) return unavailable();
          await run(transport.resolveAllJoinRequests(target, a.approved));
          return ok;
        case 'gifs':
          return transport.searchGifs
            ? {
                stickers: (
                  await catalog(['gifs', target.id, a.query], () =>
                    run(expressions().searchGifs(target, a.query)),
                  )
                ).map(item),
              }
            : unavailable();
        case 'send-sticker':
          return {
            message: (
              await run(
                transport.sendSticker(
                  target,
                  known(a.stickerId),
                  randomId(),
                  a.messageId
                    ? { messageId: a.messageId, topMessageId: a.topMessageId }
                    : undefined,
                ),
              )
            ).message,
          };
        case 'create-poll': {
          if (!transport.sendPoll) return unavailable();
          if (a.quiz && (a.correctAnswer === undefined || a.correctAnswer >= a.answers.length))
            throw new RangeError('Quiz requires a valid correct answer');
          const { action: _, messageId, ...draft } = a;
          return {
            message: (
              await run(
                transport.sendPoll(
                  target,
                  draft,
                  randomId(),
                  messageId ? { messageId } : undefined,
                ),
              )
            ).message,
          };
        }
      }
    },
  };
}
