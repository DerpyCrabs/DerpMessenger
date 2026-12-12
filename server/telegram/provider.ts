import { isEditableContent, messageCapabilities, permissionsForDialog } from "../../telegram/src/telegram/core/chatPermissions.ts";
import { formatMessagePreview } from "../../shared/message-preview.mjs";
import { Schema } from "effect";
import { richControls } from "./rich.ts";
import { accountTools, chatTools } from "./tools.ts";
import {
  topicAction,
  folderAction,
  botAction,
  globalSearch,
  searchCursor,
  forumCursor,
} from "./actions.ts";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import type {
  TelegramDialog,
  TelegramMessage,
  SyncCursor,
  TransportUpdateBatch,
} from "../../telegram/src/telegram/types.ts";

type Runtime = Awaited<
  ReturnType<typeof import("../../telegram/server/runtime.ts").openTelegramAccount>
>;
type AuthState =
  | { state: "phone" | "code" | "password" | "sign-up-required" }
  | { state: "authorized"; userId: string };
export interface TelegramAccount {
  id?: string;
  session: { directoryId: string };
}
export function telegramDirectory(account: TelegramAccount, directory: string) {
  const id = account.session?.directoryId;
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
  )
    throw new Error("Invalid Telegram session directory");
  return join(directory, "telegram", id);
}

function externalUrl(value: unknown) {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : undefined;
  } catch {
    return undefined;
  }
}
function publicContent(
  value: unknown,
  extra?: (o: object) => Record<string, unknown> | undefined,
): unknown {
  if (Array.isArray(value)) return value.map((v) => publicContent(v, extra));
  if (!value || typeof value !== "object") return value;
  return {
    ...Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key]) =>
            ![
              "accessHash",
              "cacheKey",
              "hash",
              "fileReference",
              "inlineQueryId",
              "inlineResultId",
            ].includes(key),
        )
        .map(([key, item]) => [
          key,
          key === "url" ? externalUrl(item) : publicContent(item, extra),
        ]),
    ),
    ...extra?.(value),
  };
}
function mediaPath(account: string | undefined, key: string) {
  return account
    ? "/api/accounts/" + encodeURIComponent(account) + "/telegram-media/" + encodeURIComponent(key)
    : undefined;
}
function mapMessage(message: TelegramMessage, accountId?: string) {
  const asset = accountId
    ? "/api/chats/" +
      encodeURIComponent(accountId + ":" + message.peerId) +
      "/messages/" +
      encodeURIComponent(message.id) +
      "/attachment"
    : undefined;
  const mediaFingerprint =
    message.media?.cacheKey ||
    message.media?.name ||
    message.story?.media?.cacheKey ||
    message.linkPreview?.media?.cacheKey ||
    "";
  const mediaVersion = message.editedAt
    ? mediaFingerprint
      ? `${message.editedAt}-${mediaFingerprint}`
      : String(message.editedAt)
    : undefined;
  const assetUrl = (fileId?: string, extra?: string) => {
    if (!asset) return undefined;
    const params: string[] = [];
    if (fileId) params.push("fileId=" + encodeURIComponent(fileId));
    if (mediaVersion) params.push("v=" + encodeURIComponent(mediaVersion));
    if (extra) params.push(extra);
    return params.length ? asset + "?" + params.join("&") : asset;
  };
  const rich = richControls(message);
  return {
    id: String(message.id),
    peerId: message.peerId,
    text: message.text,
    timestamp: message.date * 1000,
    mine: message.outgoing,
    editableContent: isEditableContent(message),
    senderId: message.senderId,
    savedPeerId: message.savedPeerId,
    savedReactions:
      message.savedPeerId || message.reactionsAsTags
        ? (message.reactions ?? []).map((r) =>
            r.customEmojiId ? "custom:" + r.customEmojiId : r.emoji,
          )
        : undefined,
    myEmoji: (message.reactions ?? [])
      .filter((r) => r.chosen)
      .map((r) => (r.customEmojiId ? "custom:" + r.customEmojiId : r.emoji)),
    avatar: message.senderHasAvatar
      ? mediaPath(accountId, "avatar:" + message.senderId + "@" + (message.senderAvatarId ?? ""))
      : undefined,
    author: message.senderName || (message.outgoing ? "You" : message.senderId),
    emojiCounts: Object.fromEntries((message.reactions ?? []).map((r) => [r.emoji, r.count])),
    ...(message.botKeyboard
      ? {
          botKeyboard: {
            ...message.botKeyboard,
            rows: message.botKeyboard.rows.map((row) =>
              row.map(({ bot, ...button }) => ({
                ...button,
                url: externalUrl(button.url),
                ...(bot ? { botId: bot.id } : {}),
              })),
            ),
          },
        }
      : {}),
    kind:
      message.media?.kind ??
      (message.story
        ? "story"
        : message.service
          ? "system"
          : message.poll
            ? message.poll.quiz
              ? "quiz"
              : "poll"
            : message.contact
              ? "contact"
              : message.widget
                ? "widget"
                : message.richMessage
                  ? "rich"
                  : message.linkPreview
                    ? "preview"
                    : "text"),
    attachment: message.media
      ? assetUrl()
      : message.story?.media && asset
        ? assetUrl("story")
        : message.linkPreview?.media && asset
          ? assetUrl("preview")
          : undefined,
    fileName: message.media?.name ?? message.story?.media?.name,
    pinned: !!message.pinned,
    parent: message.replyToId ? String(message.replyToId) : null,
    richMessage: publicContent(message.richMessage, (o) => {
      const address = rich.buttonAddress.get(o);
      if (address) return address;
      const id = rich.assetId.get(o);
      return id && asset ? { url: assetUrl(id) } : undefined;
    }),
    widget: message.widget,
    links: publicContent(message.links),
    linkPreview: message.linkPreview
      ? {
          ...(publicContent(message.linkPreview) as object),
          ...(message.linkPreview.hasPhoto && asset ? { poster: assetUrl("poster", "q=hd") } : {}),
        }
      : undefined,
    mediaUnread: message.mediaUnread,
    mentions: message.mentions,
    service: message.service,
    poll: publicContent(message.poll),
    contact: publicContent(message.contact),
    groupedId: message.groupedId,
    forwardedFrom: message.forwardedFrom,
    formats: publicContent(message.formats),
    replyQuote: message.replyQuote,
    comments: message.comments,

    ...(message.editedAt ? { editedAt: message.editedAt * 1000 } : {}),
    ...(message.replyToId ? { replyTo: String(message.replyToId) } : {}),
    ...(message.topicId ? { topicId: String(message.topicId) } : {}),
    ...(message.story
      ? {
          story: {
            peerId: message.story.peerId,
            id: message.story.id,
            ...(message.story.viaMention ? { viaMention: true } : {}),
            ...(message.story.authorName ? { authorName: message.story.authorName } : {}),
            ...(message.story.authorHasAvatar && message.story.authorPeerId
              ? {
                  authorAvatar: mediaPath(
                    accountId,
                    "avatar:" + message.story.authorPeerId + "@" + (message.story.authorAvatarId ?? ""),
                  ),
                }
              : {}),
            ...(message.story.forwardedFrom
              ? {
                  forwardedFrom: {
                    name: message.story.forwardedFrom.name,
                    ...(message.story.forwardedFrom.peerId ? { peerId: message.story.forwardedFrom.peerId } : {}),
                    ...(message.story.forwardedFrom.messageId !== undefined
                      ? { messageId: message.story.forwardedFrom.messageId }
                      : {}),
                    ...(message.story.forwardedFrom.username ? { username: message.story.forwardedFrom.username } : {}),
                  },
                }
              : {}),
            ...(message.story.caption ? { caption: message.story.caption } : {}),
            ...(message.story.formats?.length ? { formats: publicContent(message.story.formats) } : {}),
            ...(message.story.date ? { date: message.story.date * 1000 } : {}),
            ...(message.story.expireDate ? { expireDate: message.story.expireDate * 1000 } : {}),
            ...(message.story.expired ? { expired: true } : {}),
            ...(message.story.unavailable ? { unavailable: true } : {}),
            ...(message.story.noforwards ? { noforwards: true } : {}),
            ...(message.story.closeFriends ? { closeFriends: true } : {}),
            ...(message.story.media
              ? {
                  media: {
                    kind: message.story.media.kind,
                    name: message.story.media.name,
                    mimeType: message.story.media.mimeType,
                    size: message.story.media.size,
                    width: message.story.media.width,
                    height: message.story.media.height,
                    duration: message.story.media.duration,
                    spoiler: message.story.media.spoiler,
                  },
                }
              : {}),
          },
        }
      : {}),
    ...(message.media
      ? {
          media: {
            kind: message.media.kind,
            name: message.media.name,
            mimeType: message.media.mimeType,
            size: message.media.size,
            width: message.media.width,
            height: message.media.height,
            duration: message.media.duration,
            waveform: message.media.waveform,
            spoiler: message.media.spoiler,
          },
        }
      : {}),
  };
}
function roomDto(dialog: TelegramDialog, accountId?: string) {
  function deletion(outgoing: boolean) {
    const caps = messageCapabilities(dialog, { outgoing, text: "" });
    return { self: caps.canDelete && caps.canDeleteForMe, everyone: caps.canDelete && caps.canDeleteForEveryone };
  }
  const lastMessage = dialog.topMessage ? mapMessage(dialog.topMessage, accountId) : undefined;
  return {
    deletion: { own: deletion(true), incoming: deletion(false) },
    id: dialog.peer.id,
    name: dialog.title,
    avatar: dialog.hasAvatar
      ? mediaPath(accountId, "avatar:" + dialog.peer.id + "@" + (dialog.avatarId ?? ""))
      : undefined,
    username: dialog.username,
    presence: dialog.presence,
    pinned: dialog.pinned,
    pinnedOrder: dialog.pinnedOrder,
    permissions: permissionsForDialog(dialog),
    unreadMark: dialog.unreadMark,
    isContact: dialog.isContact,
    unreadMentions: dialog.unreadMentionsCount,
    unreadReactions: dialog.unreadReactionsCount,

    type: dialog.bot
      ? "Bot"
      : dialog.forum
        ? "Forum"
        : dialog.peer.kind === "user"
          ? "Direct message"
          : dialog.broadcast
            ? "Channel"
            : "Group",
    unread: dialog.unreadCount,
    readInboxMaxId: dialog.readInboxMaxId,
    readOutboxMaxId: dialog.readOutboxMaxId,
    summary: formatMessagePreview(lastMessage),
    muted: dialog.muted,
    archived: !!dialog.archived,
    timestamp: dialog.topMessage?.date ? dialog.topMessage.date * 1000 : undefined,
    ...(lastMessage ? { lastMessage } : {}),
  };
}

function messageId(value: string) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 2147483647)
    throw new RangeError("Invalid Telegram message id");
  return n;
}

export function telegramProvider(runtime: Runtime, accountId?: string) {
  const messageDto = (message: TelegramMessage) => ({
    ...mapMessage(message, accountId),
    starred: runtime.isStarred(message.peerId, message.id),
  });
  let pending: AuthState = { state: "phone" };
  const status = async (): Promise<AuthState> => {
    const login = await runtime.status();
    return login.state === "authorized" ? login : pending;
  };
  function count(n = 50) {
    if (!Number.isSafeInteger(n) || n < 1 || n > 100)
      throw new RangeError("Telegram page size must be 1–100");
    return n;
  }
  async function search(query: string, input: unknown = {}, id?: string) {
    const opts = Schema.decodeUnknownSync(globalSearch)(input);
    const cursor = opts.cursor ? Schema.decodeUnknownSync(searchCursor, { onExcessProperty: "error" })(opts.cursor) : undefined;
    const result = await runtime.search(query, opts, cursor, id);
    return {
      ...result,
      messages: result.messages.map((m) => ({
        ...messageDto(m),
        chatId: accountId ? accountId + ":" + m.peerId : undefined,
      })),
    };
  }
  return {
    qr: runtime.qr,
    status,
    async requestCode(phone: string) {
      await runtime.requestCode(phone);
      pending = { state: "code" };
      return pending;
    },
    async submitCode(code: string) {
      const stage = await runtime.submitCode(code);
      if (stage === "authorized") return status();
      pending = { state: stage === "password-required" ? "password" : "sign-up-required" };
      return pending;
    },
    async submitPassword(password: string) {
      await runtime.submitPassword(password);
      return status();
    },
    async rooms() {
      return (await runtime.dialogs()).dialogs.map((d) => roomDto(d, accountId));
    },
    async history(peerId: string, options: { count?: number; cursor?: string } = {}) {
      const before = options.cursor === undefined ? undefined : Number(options.cursor);
      if (before !== undefined && (!Number.isSafeInteger(before) || before <= 0))
        throw new RangeError("Invalid Telegram history cursor");
      const page = await runtime.history(peerId, count(options.count), before);
      return {
        messages: page.messages.map(messageDto),
        cursor: {
          next: page.hasOlder && page.nextBeforeMessageId ? String(page.nextBeforeMessageId) : null,
          previous: null,
        },
      };
    },
    async send(
      peerId: string,
      text: string,
      options: {
        randomId?: string;
        threadId?: string;
        mentions?: { peerId: string; offset: number; length: number }[];
      } = {},
    ) {
      const id = options.randomId ?? randomBytes(8).readBigInt64LE().toString();
      if (!/^-?\d{1,20}$/.test(id) || BigInt.asIntN(64, BigInt(id)) !== BigInt(id))
        throw new RangeError("Invalid Telegram random ID");
      return messageDto(
        (
          await runtime.send(
            peerId,
            text,
            id,
            options.threadId ? messageId(options.threadId) : undefined,
            options.mentions,
          )
        ).message,
      );
    },
    async thread(id: string, mid: string, opts: { count?: number; cursor?: string } = {}) {
      const p = await runtime.thread(
        id,
        messageId(mid),
        count(opts.count),
        opts.cursor ? messageId(opts.cursor) : undefined,
      );
      return {
        peerId: p.peerId,
        rootId: p.rootId,
        messages: p.messages.map(messageDto),
        cursor: p.hasOlder && p.nextBeforeMessageId ? String(p.nextBeforeMessageId) : null,
      };
    },
    async around(id: string, mid: string, options: { count?: number } = {}) {
      return {
        messages: (await runtime.around(id, messageId(mid), count(options.count))).messages.map(
          messageDto,
        ),
      };
    },
    searchAll: search,
    search: (id: string, query: string, filters: unknown = {}) => search(query, filters, id),
    async edit(
      id: string,
      mid: string,
      text: string,
      opts: {
        mentions?: { peerId: string; offset: number; length: number }[];
        file?: File;
        mediaKind?: "file" | "media";
        onProgress?: (progress: number) => void;
      } = {},
    ) {
      const replacement = opts.file
        ? {
            file: opts.file,
            ...(opts.mediaKind !== undefined ? { mediaKind: opts.mediaKind } : {}),
            ...(opts.onProgress !== undefined ? { onProgress: opts.onProgress } : {}),
          }
        : undefined;
      return messageDto((await runtime.edit(id, messageId(mid), text, opts.mentions, replacement)).message);
    },
    async remove(id: string, mid: string, revoke = true) {
      await runtime.remove(id, messageId(mid), revoke);
    },
    read: (id: string, opts?: { maxMessageId?: string | number }) => {
      const raw = opts?.maxMessageId;
      const maxMessageId =
        typeof raw === "number"
          ? raw
          : typeof raw === "string" && /^[1-9]\d*$/.test(raw)
            ? Number(raw)
            : undefined;
      return runtime.markRead(
        id,
        maxMessageId && Number.isSafeInteger(maxMessageId) && maxMessageId > 0
          ? { maxMessageId }
          : undefined,
      );
    },
    typing: (id: string, active: boolean, threadId?: string) =>
      runtime.typing(id, active, threadId ? messageId(threadId) : undefined),
    async react(id: string, mid: string, emoji: string, react = true) {
      await runtime.react(id, messageId(mid), react ? emoji : undefined);
    },
    accountTools: async (input: unknown) =>
      publicContent(await runtime.accountTools(Schema.decodeUnknownSync(accountTools, { onExcessProperty: "error" })(input))),
    async chatTools(id: string, input: unknown) {
      const result = await runtime.chatTools(id, Schema.decodeUnknownSync(chatTools, { onExcessProperty: "error" })(input));
      if (result && "message" in result && result.message) return { message: messageDto(result.message) };
      if (result && "messages" in result && result.messages)
        return { ...result, messages: result.messages.map(messageDto) };
      return publicContent(result);
    },
    async stickerAsset(id: string) {
      const avatar = /^avatar:([ugc]:\d+)@([\w:-]{0,100})$/.exec(id);
      const wallpaper = /^wallpaper:([\w-]{1,100})$/.exec(id);
      const emoji = /^emoji:([0-9]{1,20})$/.exec(id);
      const blob = avatar
        ? await runtime.avatar(avatar[1]!, avatar[2])
        : wallpaper
          ? await runtime.wallpaper(wallpaper[1]!)
          : emoji
            ? await runtime.customEmoji(emoji[1]!)
            : await runtime.stickerAsset(id);
      if (!blob) return new Response(null, { status: 404 });

      return new Response(blob, {
        headers: {
          ...(!avatar && !wallpaper && { "Cache-Control": "private, max-age=86400" }),
          "Content-Type": blob.type || "application/octet-stream",
          "Content-Length": String(blob.size),
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "sandbox; default-src 'none'",
        },
      });
    },
    topicAction: (id: string, input: unknown) => runtime.topicAction(id, Schema.decodeUnknownSync(topicAction, { onExcessProperty: "error" })(input)),
    folders: runtime.folders,
    folderAction: (input: unknown) => runtime.folderAction(Schema.decodeUnknownSync(folderAction, { onExcessProperty: "error" })(input)),
    botAction: async (id: string, input: unknown) =>
      publicContent(await runtime.botAction(id, Schema.decodeUnknownSync(botAction, { onExcessProperty: "error" })(input))),
    async upload(
      id: string,
      file: File,
      text = "",
      threadId?: string,
      kind?: "file" | "media" | "voice" | "round-video",
      mentions?: { peerId: string; offset: number; length: number }[],
      _quoteMessageId?: string,
      onProgress?: (progress: number, stage?: string) => void,
      delivery?: { randomIds: string[]; signal: AbortSignal },
    ) {
      return messageDto(
        (
          await runtime.upload(
            id,
            file,
            text,
            threadId ? messageId(threadId) : undefined,
            kind,
            mentions,
            onProgress ? (p: number) => onProgress(p, p >= 1 ? "sending" : "uploading") : undefined,
            delivery,
          )
        ).message,
      );
    },
    async uploadAlbum(
      id: string,
      files: File[],
      text = "",
      threadId?: string,
      mentions?: { peerId: string; offset: number; length: number }[],
      kind?: "file" | "media",
      onProgress?: (progress: number, stage?: string) => void,
      delivery?: { randomIds: string[]; signal: AbortSignal },
    ) {
      return {
        messages: (
          await runtime.uploadAlbum(
            id,
            files,
            text,
            threadId ? messageId(threadId) : undefined,
            mentions,
            kind,
            onProgress ? (p: number) => onProgress(p, p >= 1 ? "sending" : "uploading") : undefined,
            delivery,
          )
        ).messages.map(messageDto),
      };
    },
    async topics(id: string, opts: { query?: string; cursor?: string } = {}) {
      const offset = opts.cursor ? Schema.decodeUnknownSync(forumCursor, { onExcessProperty: "error" })(opts.cursor) : undefined;
      const { messages, nextOffset, ...page } = await runtime.topics(id, opts.query, offset);
      return {
        ...page,
        messages: messages.map(messageDto),
        cursor: nextOffset ? JSON.stringify(nextOffset) : null,
      };
    },
    async topic(id: string, tid: string, opts: { count?: number; cursor?: string } = {}) {
      const n = messageId(tid);
      const info = await runtime.topicInfo(id, n);
      if (!info) throw new Error("Topic unavailable");
      const page = await runtime.thread(
        id,
        n,
        count(opts.count),
        opts.cursor ? messageId(opts.cursor) : undefined,
      );
      return {
        topic: info,
        messages: page.messages.map(messageDto),
        cursor: page.hasOlder && page.nextBeforeMessageId ? String(page.nextBeforeMessageId) : null,
      };
    },
    async forward(id: string, mid: string, { toPeerId }: { toPeerId: string }) {
      return messageDto((await runtime.forward(id, messageId(mid), toPeerId)).message);
    },
    members: (id: string, opts: { count?: number; offset?: number } = {}) =>
      runtime.members(id, count(opts.count), opts.offset ?? 0),
    invite: runtime.invite,
    kick: runtime.kick,
    leave: runtime.leave,
    star: (id: string, mid: string, selected: boolean) =>
      runtime.star(id, messageId(mid), selected),
    async starred(id: string, opts: { count?: number; cursor?: string } = {}) {
      const page = await runtime.saved(
        id,
        count(opts.count),
        opts.cursor ? messageId(opts.cursor) : undefined,
      );
      return {
        messages: page.messages.map(messageDto),
        cursor:
          page.hasOlder && page.messages.length
            ? String(Math.min(...page.messages.map((m) => m.id)))
            : null,
      };
    },
    async pinned(id: string, opts: { offset?: number; count?: number } = {}) {
      const list = await runtime.pinned(id);
      const offset = opts.offset ?? 0;
      return {
        messages: list.slice(offset, offset + count(opts.count)).map(messageDto),
        total: list.length,
      };
    },
    pin: (id: string, mid: string, selected: boolean) => runtime.pin(id, messageId(mid), selected),
    unread: runtime.unread,
    async poll(
      id: string,
      mid: string,
      { action, options = [] }: { action: "vote" | "refresh" | "close"; options?: string[] },
    ) {
      if (
        !["vote", "refresh", "close"].includes(action) ||
        !Array.isArray(options) ||
        !options.every((x) => typeof x === "string")
      )
        throw new Error("Invalid poll action");
      await runtime.poll(id, messageId(mid), action, options);
    },
    mediaResource: (id: string, mid: string, fileId?: string) =>
      runtime.mediaResource(id, messageId(mid), fileId),
    media: async (id: string, mid: string) =>
      (await runtime.mediaResource(id, messageId(mid))).read(),
    botCallback: (id: string, mid: string, data: number[]) =>
      runtime.botCallback(id, messageId(mid), data).then(publicContent),
    syncStatus: runtime.syncStatus,
    state: runtime.state,
    sync: (cursor: SyncCursor, limit = 100) => runtime.sync(cursor, count(limit)),
    normalizeMessage: (message: TelegramMessage) => messageDto(message),
    updates: (callback: (batch: TransportUpdateBatch) => void, signal: AbortSignal) =>
      runtime.updates((batch) => callback(batch as TransportUpdateBatch), signal),
    channelSync: runtime.channelSync,
    close: runtime.close,
    logout: runtime.logout,
  };
}

export async function connectTelegram(account: TelegramAccount, options: { directory: string }) {
  const directory = telegramDirectory(account, options.directory);
  const apiId = Number(process.env.TELEGRAM_API_ID),
    apiHash = process.env.TELEGRAM_API_HASH;
  if (!Number.isSafeInteger(apiId) || apiId <= 0 || !apiHash || !/^[0-9a-f]{32}$/i.test(apiHash))
    throw new Error("Configure TELEGRAM_API_ID and TELEGRAM_API_HASH");
  const { openTelegramAccount } = await import("../../telegram/dist-server/runtime.mjs");
  return telegramProvider(await openTelegramAccount({ directory, apiId, apiHash, stickerModels: process.env.DERP_STICKER_MODELS }), account.id);
}
