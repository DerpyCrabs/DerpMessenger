import { resolveVideoUrl, safeLink } from "./ui/safe-link";
export { buildCompatVideoUrl, markCompatVideoUrl, resolveVideoUrl, safeLink } from "./ui/safe-link";
import { formatMessagePreview } from "../shared/message-preview.mjs";
import {albumGrid} from "./telegram-media/albums";
import type { TelegramMedia } from "./telegram-media";
import "./rocket-blocks.css";
import { rocketBlocks } from "./rocket-blocks";
import { TgsPlayer } from "./ui/TgsPlayer";
import { formatted, richDocument } from "./rich";
import { keyboard } from "./bot";
import type { Chat, Message } from "./types";
import { icon, button, tool, type ViewHelper } from "./ui/controls";
import { displayReaction, replaceEmojiShortcodes, rocketReaction } from "./emoji-shortcodes";
import {
  renderInlineMarkdown,
  renderMarkdown,
  type EmojiRenderer,
  type MentionRenderer,
} from "./markdown";
export { displayReaction, rocketReaction };
export const initials = (s: string) =>
  s
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((n) => Array.from(n)[0] || "")
    .join("")
    .toUpperCase();
export function telegramAvatar<Msg>(h: ViewHelper<Msg>, url?: string) {
  if (
    !url?.startsWith("/api/accounts/") ||
    (!url.includes("/telegram-media/avatar") && !url.includes("/rocket-avatar"))
  )
    return false;
  return h.img
    .key(url)
    .class("telegram-avatar-image")
    .attr("alt", "")
    .attr("loading", "lazy")
    .attr("decoding", "async")
    .attr("fetchpriority", "low")
    .attr("src", url);
}
export const brand = (source: string) => (source === "Telegram" ? "telegram" : "rocketchat");
const time = new Intl.DateTimeFormat(undefined, {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const fullDateTime = new Intl.DateTimeFormat(undefined, {
  dateStyle: "medium",
  timeStyle: "short",
});
function linked(
  h: any,
  text: string,
  renderMention?: MentionRenderer<any>,
  renderEmoji?: EmojiRenderer<any>,
) {
  return renderInlineMarkdown(h, text, 0, renderMention, renderEmoji);
}
function richText(
  h: any,
  text: string,
  trailing?: any,
  renderMention?: MentionRenderer<any>,
  renderEmoji?: EmojiRenderer<any>,
) {
  return renderMarkdown(h, text, trailing, renderMention, renderEmoji);
}
function isRedundantMediaAttachment(a: any, m: Message) {
  if (!a || typeof a !== "object" || !m.attachment) return false;
  if (a.text || a.author_name || (Array.isArray(a.fields) && a.fields.length > 0)) return false;
  if (a.image_url || a.title_link) {
    return a.image_url === m.attachment || a.title_link === m.attachment;
  }
  return Boolean(a.title && m.fileName && a.title === m.fileName);
}
function isProxyAttachmentUrl(raw: unknown, resolved?: string): boolean {
  if (typeof raw === "string" && /^\/api\/chats\/[^?#]+\/attachment(?:\?|$)/.test(raw)) {
    return true;
  }
  if (!resolved) return false;
  try {
    const parsed = new URL(resolved);
    return /^\/api\/chats\/[^?#]+\/attachment$/.test(parsed.pathname);
  } catch {
    return false;
  }
}
function hasVisibleProviderDocs(m: Message) {
  const raw = m.raw || {};
  const blocks = Array.isArray(raw.blocks) ? raw.blocks : [];
  if (blocks.length > 0) return true;
  const attachments = Array.isArray(raw.attachments) ? raw.attachments : [];
  return attachments.some((a: any) => {
    if (isRedundantMediaAttachment(a, m)) {
      return Boolean(a.description && a.description !== m.text);
    }
    return Boolean(
      a?.text ||
        a?.title ||
        a?.title_link ||
        a?.description ||
        a?.fields?.length ||
        a?.image_url ||
        a?.video_url ||
        a?.audio_url ||
        a?.attachments?.length,
    );
  });
}
export type ReactionPerson = {
  id?: string;
  name: string;
  avatar?: string;
};

export type RocketUserProfile = {
  id?: string;
  username: string;
  name: string;
  status?: string;
  statusText?: string;
  utcOffset?: number;
  avatar?: string;
};

let messageRenderCacheEpoch = 0;
const rocketNamesByUser = new Map<string, string>();
const cachedReactionPeople = new Map<string, { people: ReactionPerson[]; fetchedAt: number }>();
const cachedRocketUsers = new Map<string, { profile: RocketUserProfile; fetchedAt: number }>();
const cachedRocketCustomEmojis = new Map<
  string,
  { byName: Map<string, string>; fetchedAt: number }
>();

export type RocketCustomEmoji = {
  name: string;
  aliases?: string[];
  extension?: string;
};

export function rememberRocketCustomEmojis(accountId: string, emojis: readonly RocketCustomEmoji[]) {
  if (!accountId) return;
  const byName = new Map<string, string>();
  for (const item of emojis) {
    const clean = item?.name?.trim();
    if (!clean) continue;
    byName.set(clean.toLowerCase(), clean);
    if (Array.isArray(item.aliases)) {
      for (const alias of item.aliases) {
        const cleanAlias = typeof alias === "string" ? alias.trim() : "";
        if (cleanAlias) byName.set(cleanAlias.toLowerCase(), clean);
      }
    }
  }
  cachedRocketCustomEmojis.set(accountId, { byName, fetchedAt: Date.now() });
  messageRenderCacheEpoch++;
}

export function hasFreshRocketCustomEmojis(accountId: string, maxAgeMs = 6 * 3600_000): boolean {
  const entry = cachedRocketCustomEmojis.get(accountId);
  return Boolean(entry && Date.now() - entry.fetchedAt < maxAgeMs);
}

export function rocketCustomEmojiUrl(accountId: string | undefined, shortcode: string): string | undefined {
  if (!accountId || !shortcode) return undefined;
  const match = /^:([^:\s]+):$/.exec(shortcode.trim());
  if (!match) return undefined;
  const entry = cachedRocketCustomEmojis.get(accountId);
  if (!entry) return undefined;
  const canonical = entry.byName.get(match[1]!.toLowerCase());
  if (!canonical) return undefined;
  return (
    "/api/accounts/" +
    encodeURIComponent(accountId) +
    "/rocket-emoji?name=" +
    encodeURIComponent(canonical)
  );
}

export function rememberRocketName(username: string, displayName: string) {
  const key = username.trim().toLowerCase();
  const cleanName = displayName.trim();
  if (!key || !cleanName) return;
  const prev = rocketNamesByUser.get(key);
  rocketNamesByUser.delete(key);
  rocketNamesByUser.set(key, cleanName);
  if (rocketNamesByUser.size > 1000) {
    rocketNamesByUser.delete(rocketNamesByUser.keys().next().value!);
  }
  if (prev !== cleanName) messageRenderCacheEpoch++;
}

export function rememberRocketUserProfile(accountId: string, profile: RocketUserProfile) {
  if (!accountId || !profile?.username) return;
  const key = `${accountId}:${profile.username.trim().toLowerCase()}`;
  cachedRocketUsers.delete(key);
  cachedRocketUsers.set(key, { profile, fetchedAt: Date.now() });
  if (profile.name) rememberRocketName(profile.username, profile.name);
  if (cachedRocketUsers.size > 400) {
    cachedRocketUsers.delete(cachedRocketUsers.keys().next().value!);
  }
  messageRenderCacheEpoch++;
}

export function hasFreshRocketUserProfile(accountId: string, username: string) {
  const key = `${accountId}:${username.trim().toLowerCase()}`;
  const entry = cachedRocketUsers.get(key);
  return Boolean(entry && Date.now() - entry.fetchedAt < 60_000);
}

function rocketStatusMeta(status?: string): { cls: string; label: string } {
  switch ((status || "").toLowerCase()) {
    case "online":
      return { cls: "online", label: "Online" };
    case "away":
      return { cls: "away", label: "Away" };
    case "busy":
      return { cls: "busy", label: "Busy" };
    case "offline":
      return { cls: "offline", label: "Offline" };
    default:
      return { cls: "offline", label: "Offline" };
  }
}

function formatRocketLocalTime(utcOffset: number): string {
  const shifted = new Date(Date.now() + utcOffset * 3_600_000);
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  const sign = utcOffset >= 0 ? "+" : "";
  const offsetStr = Number.isInteger(utcOffset)
    ? String(utcOffset)
    : utcOffset.toFixed(1).replace(/\.0$/, "");
  return `${hh}:${mm} (UTC${sign}${offsetStr})`;
}

const SPECIAL_MENTIONS = new Set(["all", "here", "channel"]);

function rocketMentionRenderer(h: any, m: Message, chat?: Chat): MentionRenderer<any> | undefined {
  const isTelegram = chat
    ? chat.source === "Telegram"
    : Boolean(m.chatId?.startsWith("tg-"));
  if (isTelegram) return undefined;
  const accountId = chat?.accountId || (m.chatId?.split(":")[0] ?? "");
  if (!accountId) return undefined;
  const rawMentions: any[] = Array.isArray(m.raw?.mentions) ? m.raw.mentions : [];
  const byUsername = new Map<string, { username: string; name?: string }>();
  for (const entry of rawMentions) {
    if (!entry || typeof entry !== "object") continue;
    const uname = typeof entry.username === "string" ? entry.username.trim() : "";
    if (!uname || entry._id === "all" || entry._id === "here" || entry.type === "team") continue;
    const displayName = typeof entry.name === "string" ? entry.name.trim() : "";
    if (displayName) rememberRocketName(uname, displayName);
    byUsername.set(uname.toLowerCase(), { username: uname, name: displayName || undefined });
  }
  return (username: string, raw: string) => {
    const lower = username.toLowerCase();
    if (SPECIAL_MENTIONS.has(lower)) {
      return h.span.class("md-mention md-mention-special").children(raw);
    }
    const mentionDoc = byUsername.get(lower);
    const cached = cachedRocketUsers.get(`${accountId}:${lower}`)?.profile;
    const knownName = mentionDoc?.name || cached?.name || rocketNamesByUser.get(lower);
    if (!mentionDoc && !knownName) {
      return h.span.class("md-mention").children(raw);
    }
    const resolvedUsername = cached?.username || mentionDoc?.username || username;
    const displayName = knownName || "@" + resolvedUsername;
    const avatarUrl =
      cached?.avatar ||
      "/api/accounts/" +
        encodeURIComponent(accountId) +
        "/rocket-avatar?u=" +
        encodeURIComponent(resolvedUsername);
    const status = rocketStatusMeta(cached?.status);
    const statusText = cached?.statusText ? replaceEmojiShortcodes(cached.statusText) : "";
    const tone = (displayName.charCodeAt(0) || 0) % 4;
    return h.span
      .class("md-mention md-mention-user hover-people-trigger")
      .attr("tabindex", "0")
      .attr("data-rocket-user", resolvedUsername)
      .attr("data-account-id", accountId)
      .children(
        h.span.class("md-mention-label").children(displayName),
        h.span
          .class("user-card-popover")
          .attr("role", "dialog")
          .attr("aria-label", displayName)
          .children(
            h.span.class("user-card-main").children(
              h.span
                .class("user-card-avatar tone" + tone)
                .children(initials(displayName), telegramAvatar(h, avatarUrl)),
              h.span.class("user-card-info").children(
                h.span.class("user-card-title").children(
                  h.span
                    .class("user-card-dot status-" + status.cls)
                    .attr("title", status.label)
                    .attr("aria-hidden", "true"),
                  h.strong.class("user-card-name").children(displayName),
                ),
                h.span.class("user-card-handle").children("@" + resolvedUsername),
                cached
                  ? h.span.class("user-card-status").children(
                      h.span.class("user-card-status-state").children(status.label),
                      statusText && h.span.class("user-card-status-sep").children(" — "),
                      statusText && h.span.class("user-card-status-text").children(statusText),
                    )
                  : h.span.class("user-card-status user-card-loading").children("Loading status…"),
                typeof cached?.utcOffset === "number" &&
                  h.span
                    .class("user-card-time")
                    .children("Local time: " + formatRocketLocalTime(cached.utcOffset)),
              ),
            ),
            h.span.class("user-card-actions").children(
              button(
                h,
                "",
                "rocket-open-dm",
                JSON.stringify([accountId, resolvedUsername, displayName]),
                "user-card-dm-btn",
              ).children(icon(h, "message-circle"), h.span.children("Message")),
            ),
          ),
      );
  };
}

export function rememberReactionPeople(key: string, people: ReactionPerson[]) {
  cachedReactionPeople.delete(key);
  cachedReactionPeople.set(key, { people, fetchedAt: Date.now() });
  if (cachedReactionPeople.size > 300) {
    cachedReactionPeople.delete(cachedReactionPeople.keys().next().value!);
  }
  messageRenderCacheEpoch++;
}

export function hasFreshReactionPeople(key: string) {
  const entry = cachedReactionPeople.get(key);
  return Boolean(entry && Date.now() - entry.fetchedAt < 60_000);
}

function reactionPeopleFor(
  m: Message,
  emoji: string,
  count: number,
  mine: boolean,
  telegram: boolean,
  chat?: Chat,
): { people: ReactionPerson[]; loading?: boolean } {
  if (!telegram) {
    const entry = m.raw?.reactions?.[emoji];
    const usernames: string[] = Array.isArray(entry?.usernames) ? entry.usernames : [];
    const accountId = chat?.accountId || (m.chatId?.split(":")[0] ?? "");
    return {
      people: usernames.map((username) => ({
        id: username,
        name: rocketNamesByUser.get(username.toLowerCase()) || "@" + username,
        avatar: accountId
          ? "/api/accounts/" +
            encodeURIComponent(accountId) +
            "/rocket-avatar?u=" +
            encodeURIComponent(username)
          : undefined,
      })),
    };
  }
  const key = `${chat?.id || m.chatId}:${m.id}:${emoji}`;
  const cached = cachedReactionPeople.get(key);
  if (cached) return { people: cached.people };
  if (count === 1) {
    if (mine) return { people: [{ name: "You" }] };
    if (chat?.type === "Direct message") {
      return { people: [{ name: chat.name, avatar: chat.avatar }] };
    }
  }
  return { people: [], loading: true };
}

function rocketEmojiRenderer(h: any, chat?: Chat): EmojiRenderer<any> | undefined {
  if (!chat || chat.source !== "Rocket.Chat") return undefined;
  return (shortcode: string) => {
    const src = rocketCustomEmojiUrl(chat.accountId, shortcode);
    if (!src) return undefined;
    return h.img
      .class("md-custom-emoji")
      .attr("src", src)
      .attr("alt", shortcode)
      .attr("title", shortcode)
      .attr("loading", "lazy")
      .attr("decoding", "async");
  };
}

function rocketQuoteAvatarUrl(accountId: string | undefined, authorIcon: unknown): string | undefined {
  if (!accountId || typeof authorIcon !== "string") return undefined;
  const trimmed = authorIcon.trim();
  if (!trimmed) return undefined;
  const match = /(?:^|\/)avatar\/([^/?#]+)/i.exec(trimmed);
  if (match?.[1]) {
    try {
      const user = decodeURIComponent(match[1]);
      if (user) {
        return "/api/accounts/" + encodeURIComponent(accountId) + "/rocket-avatar?u=" + encodeURIComponent(user);
      }
    } catch {}
  }
  return safeLink(trimmed);
}

function formatQuoteTime(rawTs: unknown): string {
  if (!rawTs) return "";
  const ms =
    typeof rawTs === "number"
      ? rawTs
      : typeof rawTs === "string"
        ? Date.parse(rawTs)
        : typeof rawTs === "object" && rawTs !== null && "$date" in rawTs
          ? Number((rawTs as { $date?: unknown }).$date)
          : NaN;
  if (!Number.isFinite(ms)) return "";
  return time.format(ms);
}

function stripRocketQuotePrefix(text: string, hasQuoteAttachment: boolean): string {
  if (!text) return text;
  // Rocket.Chat injects invisible `[ ](https://host/.../room?msg=ID) ` links into msg text for quotes/forwards.
  const stripped = text.replace(/^\[\s*\]\(https?:\/\/[^\s)]+[?&]msg=[^\s)]+\)\s*/i, "");
  if (stripped !== text) return stripped;
  if (hasQuoteAttachment) {
    return text.replace(/^\[\s*\]\(https?:\/\/[^\s)]+\)\s*/i, "");
  }
  return text;
}

function providerDocument(
  h: any,
  m: Message,
  videoConfMeta?: any,
  renderMention?: MentionRenderer<any>,
  renderEmoji?: EmojiRenderer<any>,
  chat?: Chat,
  eagerMedia = false,
) {
  const raw = m.raw || {};
  const attachments = Array.isArray(raw.attachments) ? raw.attachments : [];
  const blocks = Array.isArray(raw.blocks) ? raw.blocks : [];
  const accountId = chat?.source === "Rocket.Chat" ? chat.accountId : undefined;
  const renderAttachment = (a: any, depth = 0): any => {
    if (!a || typeof a !== "object" || depth > 2) return false;
    if (depth === 0 && isRedundantMediaAttachment(a, m)) {
      return a.description && a.description !== m.text
        ? h.div
            .class("bubble-caption")
            .children(richText(h, a.description, undefined, renderMention, renderEmoji))
        : false;
    }
    const nested = Array.isArray(a.attachments) ? a.attachments : [];
    const imageUrl = safeLink(a.image_url);
    const videoUrl = safeLink(a.video_url);
    const audioUrl = safeLink(a.audio_url);
    const titleLink = safeLink(a.title_link);
    const hasContent = Boolean(
      a.text ||
        a.title ||
        titleLink ||
        a.description ||
        a.fields?.length ||
        imageUrl ||
        videoUrl ||
        audioUrl ||
        nested.length,
    );
    if (!hasContent) return false;
    const url = titleLink || safeLink(a.author_link);
    const isQuotedProxyFile = Boolean(
      titleLink && !imageUrl && !videoUrl && !audioUrl && isProxyAttachmentUrl(a.title_link, titleLink),
    );
    const quotedFileNode = isQuotedProxyFile
      ? (() => {
          const fileName =
            (typeof a.title === "string" && a.title.trim()) || "Attachment";
          const dlHref = titleLink! + (titleLink!.includes("?") ? "&" : "?") + "download=1";
          const extMatch = /\.([A-Za-z0-9]{1,8})$/.exec(fileName);
          const ext = extMatch ? extMatch[1]!.toUpperCase() : "";
          const subLabel = [ext, "Download"].filter(Boolean).join(" · ");
          return h.a
            .class("file")
            .attr("href", dlHref)
            .attr("download", fileName)
            .children(
              h.span.class("file-icon-badge").attr("aria-hidden", "true").children(icon(h, "file-text")),
              h.span.class("file-meta").children(
                h.span.class("file-name").children(fileName),
                h.span.class("file-sub").children(subLabel),
              ),
              icon(h, "download").class("icon file-dl-icon").attr("aria-hidden", "true"),
            );
        })()
      : false;
    const imageDims =
      a.image_dimensions &&
      Number(a.image_dimensions.width) > 0 &&
      Number(a.image_dimensions.height) > 0
        ? {
            width: Number(a.image_dimensions.width),
            height: Number(a.image_dimensions.height),
          }
        : imageUrl
          ? observedMediaDims.get(imageUrl)
          : undefined;
    const imageBox = imageDims ? fitMediaBox(imageDims.width, imageDims.height, 360, 320, 140) : undefined;
    const imagePreviewNode = imageUrl
      ? (() => {
          let imgEl = h.img
            .class("rc-attachment-img")
            .attr("src", imageUrl)
            .attr("alt", a.title || "Attachment")
            .attr("loading", eagerMedia ? "eager" : "lazy")
            .attr("decoding", "async");
          if (imageDims) {
            imgEl = imgEl
              .attr("width", String(imageDims.width))
              .attr("height", String(imageDims.height));
          }
          let btn = button(
            h,
            "",
            "image-url",
            JSON.stringify({ url: imageUrl, name: a.title || "Image" }),
            "picture rc-attachment-picture",
          )
            .attr("aria-label", "Open " + (a.title || "image"))
            .attr("data-loaded", observedMediaDims.has(imageUrl) ? "true" : undefined);
          if (imageBox && imageDims) {
            btn = btn.attr(
              "style",
              `width:${imageBox.width}px;aspect-ratio:${imageDims.width}/${imageDims.height}`,
            );
          }
          return btn.children(imgEl);
        })()
      : false;
    const quoteAuthor =
      typeof a.author_name === "string" && a.author_name.trim()
        ? rocketNamesByUser.get(a.author_name.trim().toLowerCase()) || a.author_name.trim()
        : "";
    const quoteAvatar = rocketQuoteAvatarUrl(accountId, a.author_icon);
    const quoteTime = formatQuoteTime(a.ts);
    const quoteLink = safeLink(a.message_link);
    const quoteTone = (quoteAuthor.charCodeAt(0) || 0) % 4;
    const isMessageQuote = Boolean(a.message_link || quoteAuthor || a.author_icon);
    const cleanAttachmentText =
      typeof a.text === "string"
        ? stripRocketQuotePrefix(a.text, nested.some((n: any) => Boolean(n?.message_link)))
        : "";
    return h.blockquote.class(isMessageQuote ? "rc-quote-card" : "rc-attachment-card").children(
      (quoteAuthor || quoteAvatar || quoteTime || quoteLink) &&
        h.div.class("rc-quote-head").children(
          (quoteAvatar || quoteAuthor) &&
            h.span
              .class("avatar rc-quote-avatar tone" + quoteTone)
              .children(
                h.span.children(initials(quoteAuthor || "?")),
                quoteAvatar &&
                  h.img
                    .attr("src", quoteAvatar)
                    .attr("alt", "")
                    .attr("loading", "lazy")
                    .attr("decoding", "async")
                    .attr("fetchpriority", "low"),
              ),
          quoteAuthor && h.strong.class("rc-quote-author").children(quoteAuthor),
          quoteLink
            ? h.a
                .class("rc-quote-link")
                .attr("href", quoteLink)
                .attr("title", "Jump to quoted message")
                .children(
                  quoteTime
                    ? h.time.class("rc-quote-time").children(quoteTime)
                    : h.span.class("rc-quote-time").children("Jump"),
                )
            : quoteTime && h.time.class("rc-quote-time").children(quoteTime),
        ),
      quotedFileNode,
      !quotedFileNode &&
        a.title &&
        (url
          ? h.a
              .class(imageUrl ? "rc-attachment-title" : undefined)
              .attr("href", url)
              .attr("target", "_blank")
              .attr("rel", "noopener noreferrer")
              .children(a.title)
          : h.strong.class(imageUrl ? "rc-attachment-title" : undefined).children(a.title)),
      !quotedFileNode &&
        !a.title &&
        titleLink &&
        !imageUrl &&
        !videoUrl &&
        !audioUrl &&
        h.a
          .attr("href", titleLink)
          .attr("target", "_blank")
          .attr("rel", "noopener noreferrer")
          .children(titleLink),
      imagePreviewNode,
      videoUrl &&
        h.video
          .class("rc-attachment-video")
          .attr("controls", "")
          .attr("preload", "metadata")
          .attr("playsinline", "")
          .attr("src", resolveVideoUrl(videoUrl)),
      audioUrl && h.audio.attr("controls", "").attr("preload", "none").attr("src", audioUrl),
      cleanAttachmentText &&
        h.div
          .class("rc-quote-body")
          .children(...richText(h, cleanAttachmentText, undefined, renderMention, renderEmoji)),
      a.description && h.p.children(...linked(h, a.description, renderMention, renderEmoji)),
      ...(Array.isArray(a.fields) ? a.fields : []).map((f: any) =>
        h.p.children(
          h.strong.children(f.title),
          " ",
          ...linked(h, String(f.value ?? ""), renderMention, renderEmoji),
        ),
      ),
      ...nested.map((child: any) => renderAttachment(child, depth + 1)),
    );
  };
  return [
    ...attachments.map((a: any) => renderAttachment(a, 0)),
    ...rocketBlocks(h, blocks, m.id, undefined, icon, videoConfMeta),
  ];
}
export function isSyntheticMessageId(id: string | undefined): boolean {
  return !id || id.startsWith("outbox:") || id.startsWith("upload:");
}

export function isNewerMessageRef(
  candidate: { id?: string; timestamp?: number; delivery?: string } | undefined,
  current: { id?: string; timestamp?: number; delivery?: string } | undefined,
): boolean {
  if (!candidate) return false;
  if (!current) return true;
  const candSynthetic = Boolean(candidate.delivery) || isSyntheticMessageId(candidate.id);
  const currSynthetic = Boolean(current.delivery) || isSyntheticMessageId(current.id);
  if (!candSynthetic && currSynthetic) return true;
  if (candSynthetic && !currSynthetic) return false;
  const candNum = Number(candidate.id);
  const currNum = Number(current.id);
  if (Number.isSafeInteger(candNum) && candNum > 0 && Number.isSafeInteger(currNum) && currNum > 0) {
    return candNum > currNum;
  }
  return (Number(candidate.timestamp) || 0) > (Number(current.timestamp) || 0);
}

/**
 * Single source of truth for outgoing read receipts across both the timeline
 * and the chat-list sidebar.
 */
export function isOutgoingMessageRead(
  m: Pick<Message, "id" | "delivery" | "raw"> & { timestamp?: number },
  chat?: Pick<Chat, "source" | "type" | "readOutboxMaxId" | "lastMessage">,
): boolean {
  if (m.delivery || isSyntheticMessageId(m.id)) return false;
  if (chat?.readOutboxMaxId !== undefined) {
    const id = Number(m.id);
    return Number.isFinite(id) && id > 0 && id <= chat.readOutboxMaxId;
  }
  if (
    chat?.source === "Rocket.Chat" &&
    chat.lastMessage &&
    !chat.lastMessage.delivery &&
    !isSyntheticMessageId(chat.lastMessage.id)
  ) {
    const lm = chat.lastMessage;
    if (String(lm.id) === String(m.id) && lm.raw?.unread !== true) {
      return true;
    }
    const lmTs = Number(lm.timestamp) || 0;
    const mTs = Number(m.timestamp) || 0;
    if (
      chat.type === "Direct message" &&
      lmTs > 0 &&
      mTs > 0 &&
      lmTs >= mTs &&
      (!lm.mine || lm.raw?.unread !== true)
    ) {
      return true;
    }
  }
  if (typeof m.raw?.unread === "boolean") {
    return !m.raw.unread;
  }
  // Rocket.Chat removes (`$unset`) the `unread` field once a message has been read.
  if (chat?.source === "Rocket.Chat") {
    return true;
  }
  return false;
}

export function isTimelineBehindChatHead(
  chat: Pick<Chat, "source" | "lastMessage"> | undefined,
  messages: readonly Pick<Message, "id" | "timestamp" | "delivery">[],
): boolean {
  const head = chat?.lastMessage;
  if (!head || head.delivery || isSyntheticMessageId(head.id)) return false;
  if (messages.some((m) => String(m.id) === String(head.id))) return false;
  let latestConfirmed: Pick<Message, "id" | "timestamp" | "delivery"> | undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const candidate = messages[i]!;
    if (!candidate.delivery && !isSyntheticMessageId(candidate.id)) {
      latestConfirmed = candidate;
      break;
    }
  }
  return isNewerMessageRef(head, latestConfirmed);
}

export function isRocketThreadOnly(
  chat: Pick<Chat, "source"> | undefined,
  m: Pick<Message, "parent" | "raw">,
): boolean {
  return chat?.source === "Rocket.Chat" && Boolean(m.parent) && !m.raw?.tshow;
}

export function reconcileChatWithTimelineHead(
  chat: Chat,
  head: Message | undefined,
): Chat {
  if (!head || head.delivery || isSyntheticMessageId(head.id)) return chat;
  if (isRocketThreadOnly(chat, head)) return chat;
  const current = chat.lastMessage;
  const sameId = Boolean(current?.id && String(current.id) === String(head.id));
  const headIsNewer = !current || isNewerMessageRef(head, current);
  if (!headIsNewer && !sameId) return chat;
  // Read receipts are monotonic: once Rocket.Chat rooms() clears `unread` on this message,
  // a stale cached timeline head with `raw.unread === true` must never flip it back to unread.
  const nextRaw =
    sameId && chat.source === "Rocket.Chat" && current && current.raw?.unread !== true
      ? undefined
      : typeof head.raw?.unread === "boolean"
        ? { unread: head.raw.unread }
        : undefined;
  const nextSummary =
    messagePreview(head) || head.text || head.fileName || head.kind || chat.summary;
  if (
    sameId &&
    current?.mine === head.mine &&
    current?.raw?.unread === nextRaw?.unread &&
    chat.summary === nextSummary
  ) {
    return chat;
  }
  return {
    ...chat,
    summary: nextSummary,
    timestamp: Math.max(Number(chat.timestamp) || 0, Number(head.timestamp) || 0) || chat.timestamp,
    lastMessage: {
      id: head.id,
      mine: head.mine,
      timestamp: head.timestamp,
      ...(nextRaw ? { raw: nextRaw } : {}),
    },
  };
}

function hasBubbleMeta(m: Message) {
  return Boolean(m.mine || m.pinned || m.raw?.pinned);
}
function metaBadge(h: any, m: Message, chat?: Chat, cls = "bubble-meta") {
  if (!hasBubbleMeta(m)) return false;
  const pending = m.delivery === "queued" || m.delivery === "sending";
  const read = m.mine && !m.delivery && isOutgoingMessageRead(m, chat);
  return h.span.class(cls).children(
    (m.pinned || m.raw?.pinned) && icon(h, "pin").attr("title", "Pinned"),
    m.mine &&
      (pending
        ? h.span
            .key("ticks")
            .class("read-ticks pending")
            .attr("role", "status")
            .attr("aria-label", m.delivery === "sending" ? "Sending" : "Queued")
            .attr("title", m.delivery === "sending" ? "Sending…" : "Queued")
            .children(icon(h, "loader-circle").class("icon delivery-spinner"))
        : !m.delivery &&
          h.span
            .key("ticks")
            .class(read ? "read-ticks read" : "read-ticks sent")
            .attr("aria-label", read ? "Read" : "Sent")
            .attr("title", read ? "Read" : "Sent")
            .children(icon(h, read ? "check-check" : "check"))),
  );
}
const observedMediaDims = new Map<string, { width: number; height: number }>();
export function hasObservedMediaDims(url?: string): boolean {
  return Boolean(url && observedMediaDims.has(url));
}
export function rememberMediaDims(url: string, width: number, height: number) {
  if (!url || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
  const prev = observedMediaDims.get(url);
  observedMediaDims.delete(url);
  observedMediaDims.set(url, { width, height });
  if (observedMediaDims.size > 1000) {
    observedMediaDims.delete(observedMediaDims.keys().next().value!);
  }
  if (!prev || prev.width !== width || prev.height !== height) {
    messageRenderCacheEpoch++;
  }
}
export function fitMediaBox(
  width: number,
  height: number,
  maxW = 400,
  maxH = 380,
  minW = 212,
) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return undefined;
  const scale = Math.min(1, maxW / width, maxH / height);
  let w = Math.round(width * scale);
  let h = Math.round(height * scale);
  if (w < minW && height / width < 1.75) {
    const up = Math.min(minW / Math.max(1, w), maxH / Math.max(1, h));
    w = Math.round(w * up);
    h = Math.round(h * up);
  }
  return { width: Math.max(88, Math.min(maxW, w)), height: Math.max(64, Math.min(maxH, h)) };
}
function isVisualPhoto(m: Message) {
  const kind = m.kind.toLowerCase();
  if (kind === "sticker") return false;
  const name = m.fileName || (typeof m.raw?.file?.name === "string" ? m.raw.file.name : "");
  return kind === "photo" || kind === "image" || /\.(jpg|jpeg|png|gif|webp|avif)$/i.test(name);
}
function isVisualVideo(m: Message) {
  const kind = m.kind.toLowerCase();
  return kind === "video" || kind === "animation";
}
export function messagePreview(m?: Message, album?: readonly Message[]): string {
  return formatMessagePreview(m, album);
}
function replyQuoteThumb(parent?: Message, parentAlbum?: readonly Message[]): string | undefined {
  const candidates = parentAlbum && parentAlbum.length > 0 ? parentAlbum : parent ? [parent] : [];
  for (const p of candidates) {
    const url = safeLink(p.attachment);
    if (url && isVisualPhoto(p)) return url;
    if (url && p.kind.toLowerCase() === "sticker") {
      const name = p.fileName || p.media?.name || "";
      const mime = p.media?.mimeType || "";
      if (!mime.includes("tgsticker") && !/\.tgs$/i.test(name) && !mime.startsWith("video/")) {
        return url;
      }
    }
    const poster = safeLink(p.linkPreview?.poster);
    if (poster) return poster;
  }
  return undefined;
}
function hasBlockFormat(formats?: Message["formats"]) {
  return Boolean(
    formats?.some((f) => f.kind === "pre" || f.kind === "blockquote" || f.kind === "expandableBlockquote"),
  );
}
function isNavigableForwardedPeer(peerId?: string): boolean {
  return Boolean(peerId && peerId !== "u:2666000");
}
function mergeFormatsAndLinks(
  text: string,
  formats?: Message["formats"],
  links?: Message["links"],
): NonNullable<Message["formats"]> {
  const merged: NonNullable<Message["formats"]> = formats ? [...formats] : [];
  if (!links?.length) return merged;
  for (const link of links) {
    if (
      !Number.isSafeInteger(link.offset) ||
      !Number.isSafeInteger(link.length) ||
      link.length <= 0 ||
      link.offset < 0 ||
      link.offset >= text.length
    ) {
      continue;
    }
    const alreadyCovered = merged.some(
      (f) =>
        (f.kind === "textUrl" || (f.kind as string) === "link") &&
        f.offset === link.offset &&
        f.length === link.length,
    );
    if (alreadyCovered) continue;
    const rawUrl = (link.url || text.slice(link.offset, link.offset + link.length)).trim();
    if (!rawUrl) continue;
    const resolvedUrl = /^(?:https?|tg):\/\//i.test(rawUrl)
      ? rawUrl
      : /^[a-z0-9.-]+\.[a-z]{2,}(?:[/:?#]|$)/i.test(rawUrl)
        ? "https://" + rawUrl
        : rawUrl;
    merged.push({
      kind: "textUrl",
      offset: link.offset,
      length: link.length,
      url: resolvedUrl,
    });
  }
  return merged;
}
export function messageBody(
  h: any,
  m: Message,
  telegramMedia?: TelegramMedia,
  scope = "chat",
  album?: Message[],
  inlineMeta?: { placed: boolean; render: () => any },
  chat?: Chat,
) {
  const localBlobUrl =
    m.id.startsWith("upload:") &&
    (m.delivery === "sending" || m.delivery === "failed") &&
    typeof m.attachment === "string" &&
    m.attachment.startsWith("blob:")
      ? m.attachment
      : undefined;
  const url = localBlobUrl || safeLink(m.attachment);
  const name =
    m.fileName || (typeof m.raw?.file?.name === "string" ? m.raw.file.name : "Attachment");
  const kind = m.kind.toLowerCase();
  const photo = kind === "sticker" || isVisualPhoto(m);
  const eagerMedia = scope === "thread";
  let media = album
    ? albumGrid(h, album, hasObservedMediaDims, eagerMedia)
    : localBlobUrl
      ? undefined
      : telegramMedia?.body(h, m, scope);
  if (!url && !media && !m.story && m.id.startsWith("upload:") && (m.delivery === "sending" || m.delivery === "failed")) {
    const sizeBytes =
      typeof m.media?.size === "number" && m.media.size > 0 ? m.media.size : undefined;
    const extMatch = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim());
    const ext = extMatch ? extMatch[1]!.toUpperCase() : "";
    const sizeLabel =
      sizeBytes !== undefined
        ? sizeBytes >= 1024 * 1024
          ? `${(sizeBytes / (1024 * 1024)).toFixed(sizeBytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`
          : sizeBytes >= 1024
            ? `${Math.round(sizeBytes / 1024)} KB`
            : `${sizeBytes} B`
        : "";
    const subLabel = [ext, sizeLabel, m.delivery === "failed" ? "" : "Uploading…"].filter(Boolean).join(" · ");
    media = h.div
      .class("file")
      .children(
        h.span.class("file-icon-badge").attr("aria-hidden", "true").children(icon(h, "file-text")),
        h.span
          .class("file-meta")
          .children(
            h.span.class("file-name").children(name),
            h.span.class("file-sub").children(subLabel),
          ),
      );
  }
  if (url && !media && !m.story) {
    if (kind === "sticker" && (m.media?.mimeType?.includes("tgsticker") || /\.tgs$/i.test(name)))
      media = TgsPlayer(h, { key: m.id, props: { source: url, label: name } });
    else if (kind === "sticker" && (m.media?.mimeType?.startsWith("video/") || /\.webm$/i.test(name))) {
      const dims =
        m.media?.width && m.media?.height
          ? { width: m.media.width, height: m.media.height }
          : observedMediaDims.get(url);
      const box = dims ? fitMediaBox(dims.width, dims.height, 176, 176, 96) : { width: 160, height: 160 };
      let vid = h.video
        .class("video-sticker")
        .attr("src", resolveVideoUrl(url))
        .attr("autoplay", "")
        .attr("muted", "")
        .attr("loop", "")
        .attr("playsinline", "")
        .attr("preload", "auto")
        .attr("data-auto-muted", "1")
        .attr("aria-label", name);
      if (typeof m.media?.duration === "number" && m.media.duration > 0) {
        vid = vid.attr("data-duration", String(m.media.duration));
      }
      if (box) {
        vid = vid.attr(
          "style",
          `width:${box.width}px;aspect-ratio:${dims ? `${dims.width}/${dims.height}` : `${box.width}/${box.height}`}`,
        );
      }
      media = vid;
    } else if (photo) {
      const dims =
        m.media?.width && m.media?.height
          ? { width: m.media.width, height: m.media.height }
          : observedMediaDims.get(url);
      const isSticker = kind === "sticker";
      const box = isSticker
        ? dims
          ? fitMediaBox(dims.width, dims.height, 176, 176, 96)
          : { width: 160, height: 160 }
        : dims
          ? fitMediaBox(dims.width, dims.height, 400, 380, 212)
          : undefined;
      const pictureCls = isSticker
        ? "picture sticker-picture"
        : box
          ? "picture"
          : "picture picture-pending";
      const picStyle = box
        ? `width:${box.width}px;aspect-ratio:${dims ? `${dims.width}/${dims.height}` : `${box.width}/${box.height}`}`
        : undefined;
      let img = h.img
        .attr("src", url)
        .attr("loading", eagerMedia ? "eager" : "lazy")
        .attr("decoding", "async")
        .attr("alt", name);
      if (dims) {
        img = img.attr("width", String(dims.width)).attr("height", String(dims.height));
      }
      let btn = button(h, "", "image", m.id, pictureCls)
        .attr("aria-label", "Open " + name)
        .attr("data-loaded", observedMediaDims.has(url) ? "true" : undefined);
      if (picStyle) btn = btn.attr("style", picStyle);
      media = btn.children(img);
    } else if (["audio", "voice"].includes(kind))
      media = h.audio.attr("controls", "").attr("preload", "none").attr("src", url);
    else if (kind === "animation") {
      const dims =
        m.media?.width && m.media?.height
          ? { width: m.media.width, height: m.media.height }
          : observedMediaDims.get(url);
      const box = dims ? fitMediaBox(dims.width, dims.height, 360, 340, 180) : { width: 280, height: 210 };
      let vid = h.video
        .key(url)
        .class("animation-video")
        .attr("autoplay", "")
        .attr("muted", "")
        .attr("loop", "")
        .attr("playsinline", "")
        .attr("preload", "auto")
        .attr("data-auto-muted", "1")
        .attr("src", resolveVideoUrl(url));
      if (chat?.source === "Telegram" && !/[?&]fileId=/.test(url)) {
        vid = vid.attr("poster", url + (url.includes("?") ? "&" : "?") + "fileId=thumb");
      }
      if (typeof m.media?.duration === "number" && m.media.duration > 0) {
        vid = vid.attr("data-duration", String(m.media.duration));
      }
      let btn = button(h, "", "image", m.id, "picture gif-picture").attr("aria-label", "Open GIF " + name);
      if (box) {
        btn = btn.attr(
          "style",
          `width:${box.width}px;aspect-ratio:${dims ? `${dims.width}/${dims.height}` : `${box.width}/${box.height}`}`,
        );
      }
      media = btn.children(vid, h.span.class("gif-badge").attr("aria-hidden", "true").children("GIF"));
    } else if (["video", "round"].includes(kind)) {
      const dims =
        m.media?.width && m.media?.height
          ? { width: m.media.width, height: m.media.height }
          : observedMediaDims.get(url);
      const box = dims ? fitMediaBox(dims.width, dims.height, 400, 360, 240) : { width: 360, height: 202 };
      let vid = h.video
        .key(url)
        .attr("controls", "")
        .attr("preload", "metadata")
        .attr("playsinline", "")
        .attr("src", resolveVideoUrl(url));
      if (chat?.source === "Telegram" && !/[?&]fileId=/.test(url)) {
        vid = vid.attr("poster", url + (url.includes("?") ? "&" : "?") + "fileId=thumb");
      }
      if (typeof m.media?.duration === "number" && m.media.duration > 0) {
        vid = vid.attr("data-duration", String(m.media.duration));
      }
      if (box) vid = vid.attr("style", `width:${box.width}px;aspect-ratio:${box.width}/${box.height}`);
      media = vid;
    }
    else if (kind === "preview")
      media = h.a
        .class("card")
        .attr("href", url)
        .attr("target", "_blank")
        .attr("rel", "noopener noreferrer")
        .children(
          icon(h, "message-circle"),
          m.raw?.attachments?.[0]?.title || new URL(url).hostname,
        );
    else {
      const sizeBytes =
        typeof m.media?.size === "number" && m.media.size > 0
          ? m.media.size
          : typeof m.raw?.file?.size === "number" && m.raw.file.size > 0
            ? m.raw.file.size
            : undefined;
      const extMatch = /\.([A-Za-z0-9]{1,8})$/.exec(name.trim());
      const ext = extMatch ? extMatch[1]!.toUpperCase() : "";
      const sizeLabel =
        sizeBytes !== undefined
          ? sizeBytes >= 1024 * 1024
            ? `${(sizeBytes / (1024 * 1024)).toFixed(sizeBytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`
            : sizeBytes >= 1024
              ? `${Math.round(sizeBytes / 1024)} KB`
              : `${sizeBytes} B`
          : "";
      const subLabel = [ext, sizeLabel].filter(Boolean).join(" · ") || "Download";
      const dlHref = url + (url.includes("?") ? "&" : "?") + "download=1";
      media = h.a
        .class("file")
        .attr("href", dlHref)
        .attr("download", name)
        .children(
          h.span.class("file-icon-badge").attr("aria-hidden", "true").children(icon(h, "file-text")),
          h.span.class("file-meta").children(
            h.span.class("file-name").children(name),
            h.span.class("file-sub").children(subLabel),
          ),
          icon(h, "download").class("icon file-dl-icon").attr("aria-hidden", "true"),
        );
    }
  }
  const voted = m.poll?.results.answers?.some((answer) => answer.chosen);
  const showResults =
    !!m.poll && (m.poll.closed || voted) && (!m.poll.hideResultsUntilClose || m.poll.closed);
  const system = m.raw?.t && !["message_pinned", "e2e"].includes(m.raw.t);
  const visualMedia = Boolean(
    media && (Boolean(album && !album.every((p) => p.kind === "file")) || isVisualPhoto(m) || isVisualVideo(m)),
  );
  const mediaBeforeCaption = Boolean(media && (album || visualMedia));
  const extraAlbumCaptions = Boolean(album?.slice(1).some((part) => part.text.trim()));
  const hasRichAfterText = Boolean(
    m.richMessage ||
      m.widget?.html ||
      m.contact ||
      m.story ||
      (!telegramMedia && m.linkPreview) ||
      m.poll ||
      (!mediaBeforeCaption && media) ||
      extraAlbumCaptions ||
      hasVisibleProviderDocs(m),
  );
  const canFloatTextMeta = Boolean(
    inlineMeta &&
      !inlineMeta.placed &&
      m.text &&
      !hasBlockFormat(m.formats) &&
      !hasRichAfterText,
  );
  const trailingTextMeta = canFloatTextMeta
    ? ((inlineMeta!.placed = true), inlineMeta!.render())
    : undefined;
  const canOverlayPhotoMeta = Boolean(
    inlineMeta &&
      !inlineMeta.placed &&
      visualMedia &&
      !m.text &&
      !hasRichAfterText &&
      (album ? album.every((p) => isVisualPhoto(p)) : isVisualPhoto(m)),
  );
  const renderedVisualMedia = canOverlayPhotoMeta
    ? ((inlineMeta!.placed = true),
      h.div.class("media-stage").children(media, metaBadge(h, m, chat, "media-meta-overlay")))
    : media;
  const contactName = m.contact
    ? [m.contact.firstName, m.contact.lastName].filter(Boolean).join(" ")
    : "";
  const contactMeta =
    m.contact && inlineMeta && !inlineMeta.placed && !media
      ? ((inlineMeta.placed = true), metaBadge(h, m, chat))
      : false;
  const storyMeta =
    m.story && inlineMeta && !inlineMeta.placed && !media
      ? ((inlineMeta.placed = true), metaBadge(h, m, chat))
      : false;
  const renderStoryCard = () => {
    const story = m.story;
    if (!story) return false;
    const author = story.authorName || "Story";
    const subtitle = story.viaMention
      ? "Mentioned in story"
      : story.forwardedFrom?.name
        ? `Forwarded from ${story.forwardedFrom.name}`
        : story.expired
          ? "Expired story"
          : "Story";
    const sMedia = story.media;
    const storyUrl = url;
    const isStoryVideo = Boolean(
      sMedia &&
        (sMedia.kind === "video" ||
          sMedia.kind === "animation" ||
          sMedia.mimeType?.startsWith("video/")),
    );
    const isStoryPhoto = Boolean(
      sMedia &&
        !isStoryVideo &&
        (sMedia.kind === "photo" || sMedia.mimeType?.startsWith("image/")),
    );
    let mediaEl: any = false;
    if (storyUrl && isStoryPhoto) {
      const dims =
        sMedia?.width && sMedia?.height
          ? { width: sMedia.width, height: sMedia.height }
          : observedMediaDims.get(storyUrl);
      const box =
        (dims ? fitMediaBox(dims.width, dims.height, 260, 380, 180) : undefined) ?? {
          width: 220,
          height: 320,
        };
      let img = h.img
        .attr("src", storyUrl)
        .attr("loading", eagerMedia ? "eager" : "lazy")
        .attr("decoding", "async")
        .attr("alt", story.caption || `Story by ${author}`);
      if (dims) img = img.attr("width", String(dims.width)).attr("height", String(dims.height));
      mediaEl = button(h, "", "image", m.id, "story-media story-photo")
        .attr("aria-label", `Open story by ${author}`)
        .attr("style", `width:${box.width}px;aspect-ratio:${box.width}/${box.height}`)
        .children(img);
    } else if (storyUrl && isStoryVideo) {
      const dims =
        sMedia?.width && sMedia?.height
          ? { width: sMedia.width, height: sMedia.height }
          : observedMediaDims.get(storyUrl);
      const box =
        (dims ? fitMediaBox(dims.width, dims.height, 260, 380, 180) : undefined) ?? {
          width: 220,
          height: 320,
        };
      let vid = h.video
        .class("story-video")
        .attr("controls", "")
        .attr("preload", "metadata")
        .attr("playsinline", "")
        .attr("poster", storyUrl.replace(/[?&]fileId=story\b/, (m) => m[0] + "fileId=story-thumb"))
        .attr("src", resolveVideoUrl(storyUrl))
        .attr("style", `width:${box.width}px;aspect-ratio:${box.width}/${box.height}`);
      if (typeof sMedia?.duration === "number" && sMedia.duration > 0) {
        vid = vid.attr("data-duration", String(sMedia.duration));
      }
      mediaEl = h.div.class("story-media").children(vid);
    }
    const avatarUrl = safeLink(story.authorAvatar);
    const ringCls =
      "story-ring" +
      (story.expired || story.unavailable ? " expired" : story.closeFriends ? " close-friends" : "");
    return h.div.class("story-card" + (story.expired || story.unavailable ? " is-expired" : "")).children(
      h.div.class("story-head").children(
        h.span
          .class(ringCls)
          .children(
            h.span
              .class("avatar tone" + ((author.charCodeAt(0) || 0) % 4))
              .children(
                h.span.children(initials(author)),
                avatarUrl &&
                  h.img
                    .class("telegram-avatar-image")
                    .attr("src", avatarUrl)
                    .attr("alt", "")
                    .attr("loading", "lazy"),
              ),
          ),
        h.div.class("story-meta").children(
          h.strong.children(author),
          !story.viaMention &&
            story.forwardedFrom?.name &&
            chat?.source === "Telegram" &&
            (isNavigableForwardedPeer(story.forwardedFrom.savedPeerId) ||
              isNavigableForwardedPeer(story.forwardedFrom.peerId) ||
              Boolean(story.forwardedFrom.username))
            ? button(
                h,
                `Forwarded from ${story.forwardedFrom.name}`,
                "jump-forwarded",
                m.id,
                "forwarded-label forwarded-link",
              ).attr("title", `Open ${story.forwardedFrom.name}`)
            : h.small.children(subtitle),
        ),
        !mediaEl && !story.caption && storyMeta,
      ),
      mediaEl,
      !mediaEl &&
        (story.expired || story.unavailable) &&
        h.div.class("story-empty").children(
          icon(h, story.expired ? "history" : "info"),
          h.span.children(story.expired ? "This story has expired" : "Story is unavailable"),
        ),
      story.caption &&
        h.div
          .class("story-caption")
          .children(
            story.formats?.length
              ? formatted(h, story.caption, story.formats, storyMeta || undefined)
              : richText(h, story.caption, storyMeta || undefined),
          ),
      mediaEl && !story.caption && storyMeta && h.div.class("story-foot").children(storyMeta),
    );
  };
  const pollTotal = m.poll?.results.totalVoters || 0;
  const pollMeta =
    m.poll && inlineMeta && !inlineMeta.placed && !media
      ? ((inlineMeta.placed = true), metaBadge(h, m, chat))
      : false;
  const hasVideoConfBlock = Boolean(
    m.raw?.t === "videoconf" &&
      Array.isArray(m.raw?.blocks) &&
      m.raw.blocks.some((b: any) => b?.type === "video_conf"),
  );
  const videoConfMeta =
    hasVideoConfBlock && inlineMeta && !inlineMeta.placed && !media
      ? ((inlineMeta.placed = true), metaBadge(h, m, chat))
      : false;
  const mentionRenderer = rocketMentionRenderer(h, m, chat);
  const emojiRenderer = rocketEmojiRenderer(h, chat);
  const hasRocketQuoteAttachment =
    chat?.source === "Rocket.Chat" &&
    Array.isArray(m.raw?.attachments) &&
    m.raw.attachments.some((a: any) => Boolean(a?.message_link || a?.author_name || a?.author_icon));
  const rawDisplayText =
    hasVideoConfBlock && /^conference call$/i.test((m.text || "").trim()) ? "" : m.text;
  const displayText =
    chat?.source === "Rocket.Chat"
      ? stripRocketQuotePrefix(rawDisplayText || "", hasRocketQuoteAttachment)
      : rawDisplayText;
  const textFormats = mergeFormatsAndLinks(displayText || "", m.formats, m.links);
  const captionNode =
    displayText &&
    (textFormats.length
      ? formatted(h, displayText, textFormats, trailingTextMeta)
      : richText(h, displayText, trailingTextMeta, mentionRenderer, emojiRenderer));
  const fwdOwner = m.forwardedFrom ? m : album?.find((part) => part.forwardedFrom);
  const fwd = fwdOwner?.forwardedFrom;
  const canJumpForwarded = Boolean(
    chat?.source === "Telegram" &&
      fwd &&
      (isNavigableForwardedPeer(fwd.savedPeerId) ||
        isNavigableForwardedPeer(fwd.peerId) ||
        Boolean(fwd.username) ||
        isNavigableForwardedPeer(m.savedPeerId)),
  );
  return h.div.class("real-message-content").children(
    m.service?.text && m.service.text !== m.text && h.p.children(m.service.text),
    fwd &&
      (canJumpForwarded
        ? button(
            h,
            "Forwarded from " + fwd.name,
            "jump-forwarded",
            fwdOwner!.id,
            "forwarded-label forwarded-link",
          ).attr("title", `Open ${fwd.name}`)
        : h.small.class("forwarded-label").children("Forwarded from " + fwd.name)),
    mediaBeforeCaption && renderedVisualMedia,
    mediaBeforeCaption && captionNode
      ? h.div.class("bubble-caption").children(captionNode)
      : captionNode,
    m.richMessage && richDocument(h, m.richMessage),
    m.widget?.html &&
      button(h, "", "open-widget", m.id, "widget-launch").children(
        icon(h, "layout-grid"),
        h.span.children("Open widget"),
        icon(h, "chevron-right").class("icon chevron-end"),
      ),
    m.contact &&
      h.div
        .class("contact-block")
        .children(
          h.span
            .class("avatar tone" + ((contactName.charCodeAt(0) || 0) % 4))
            .children(initials(contactName || "C")),
          h.div.class("contact-info").children(
            h.div.class("contact-info-head").children(h.strong.children(contactName), contactMeta),
            h.p.children(m.contact.phoneNumber),
          ),
        ),
    m.story && renderStoryCard(),
    !telegramMedia &&
      m.linkPreview &&
      safeLink(m.linkPreview.url) &&
      h.a
        .class("card")
        .attr("href", safeLink(m.linkPreview.url)!)
        .attr("rel", "noopener noreferrer")
        .attr("target", "_blank")
        .children(
          h.strong.children(m.linkPreview.title || m.linkPreview.siteName || m.linkPreview.url),
          m.linkPreview.description && h.p.children(m.linkPreview.description),
        ),
    m.poll &&
      h.form
        .class("live-poll")
        .attr("data-poll", m.id)
        .children(
          h.strong.children(m.poll.question),
          ...m.poll.answers.map((a) => {
            const result = m.poll!.results.answers?.find((entry) => entry.option === a.option);
            const pct =
              showResults && result && pollTotal > 0
                ? Math.round((result.voters / pollTotal) * 100)
                : 0;
            const input = h.input
              .attr("type", m.poll!.multipleChoice ? "checkbox" : "radio")
              .attr("name", "choice")
              .attr("value", a.option);
            if (m.poll!.closed || voted) input.attr("disabled", "");
            if (result?.chosen) input.attr("checked", "");
            return h.label
              .class("poll-choice" + (result?.chosen ? " chosen" : ""))
              .attr("style", showResults ? `--vote:${pct}%` : "")
              .children(
                input,
                h.span.children(a.text),
                showResults && result && h.small.children(pollTotal > 0 ? `${pct}%` : String(result.voters)),
              );
          }),
          h.div.class("poll-foot").children(
            !m.poll.closed && !voted && button(h, "Vote", "poll-vote", m.id, "poll-submit"),
            m.poll.publicVoters &&
              showResults &&
              !!pollTotal &&
              button(h, "View voters", "tg-detail-voters", m.id, "poll-submit"),
            showResults && pollTotal > 0 && h.small.children(`${pollTotal} ${pollTotal === 1 ? "vote" : "votes"}`),
            pollMeta,
          ),
          showResults && m.poll.results.solution && h.p.children(m.poll.results.solution),
        ),
    !mediaBeforeCaption && media,
    ...(album
      ?.slice(1)
      .filter((part) => part.text.trim())
      .map((part) => {
        const partFormats = mergeFormatsAndLinks(part.text, part.formats, part.links);
        return h.div
          .key(part.id)
          .class("bubble-caption")
          .children(
            partFormats.length ? formatted(h, part.text, partFormats) : richText(h, part.text),
          );
      }) || []),
    ...providerDocument(h, m, videoConfMeta, mentionRenderer, emojiRenderer, chat, eagerMedia),
    !m.text &&
      !media &&
      !m.service?.text &&
      !m.widget &&
      !m.richMessage &&
      !m.poll &&
      !m.contact &&
      !m.story &&
      !m.linkPreview &&
      !m.raw?.attachments?.length &&
      !m.raw?.blocks?.length &&
      h.small.children(
        kind === "removed" || m.raw?.t === "rm"
          ? "Message removed"
          : system
            ? String(m.raw?.t).replaceAll("_", " ")
            : m.fileName || (kind === "text" ? "Unsupported message" : kind),
      ),
  );
}
export const quickEmoji = ["👍", "❤️", "😂", "🎉", "🔥", "👀"];
export function canEditMessage(message: Message, chat?: Chat) {
  if (message.delivery) return false;
  if (chat?.source !== "Telegram") return message.mine;
  const editable = message.editableContent ?? (!message.service && !message.forwardedFrom &&
    !message.poll && !message.contact && !message.story && !["voice", "round-video", "sticker", "story"].includes(message.kind));
  return editable && (message.mine || !!chat.permissions?.canEditMessages);
}
function sameGroup(a: Message | undefined, b: Message | undefined) {
  return (
    a !== undefined &&
    b !== undefined &&
    a.mine === b.mine &&
    (a.mine || (a.senderId || a.author) === (b.senderId || b.author)) &&
    Math.abs(b.timestamp - a.timestamp) < 300000 &&
    new Date(b.timestamp).toDateString() === new Date(a.timestamp).toDateString()
  );
}
type MessageRowCacheEntry = {
  grouped: boolean;
  groupedNext: boolean;
  scope: string;
  telegram: boolean;
  parent: Message | undefined;
  parentAlbum: Message[] | undefined;
  renderKey: string | undefined;
  outgoingRead: boolean;
  canSend: boolean;
  accountId: string | undefined;
  deletedExpanded: boolean;
  epoch: number;
  view: any;
};
const messageRowCache = new WeakMap<Message, MessageRowCacheEntry>();

export function messageRow(
  h: any,
  m: Message,
  previous: Message | undefined,
  menu: string,
  scope: string,
  telegram: boolean,
  parent?: Message,
  telegramMedia?: TelegramMedia,
  album?: Message[],
  chat?: Chat,
  next?: Message,
  renderKey?: string,
  parentAlbum?: Message[],
  deletedExpanded = false,
) {
  if (!telegram && m.avatar && m.author) {
    const match = /[?&]u=([^&]+)/.exec(m.avatar);
    if (match) {
      try {
        rememberRocketName(decodeURIComponent(match[1]), m.author);
      } catch {}
    }
  }
  const menuItem = menu === m.id ? m : album?.find((part) => part.id === menu);
  const grouped = sameGroup(previous, m);
  const groupedNext = sameGroup(m, next);
  const outgoingRead = Boolean(m.mine && !m.delivery && isOutgoingMessageRead(m, chat));
  const canSend = chat?.permissions?.canSendMessages !== false;
  const accountId = chat?.accountId;
  const isRemoved = m.kind === "removed" || m.raw?.t === "rm";
  const cacheable =
    !album &&
    !menuItem &&
    !m.poll &&
    !(m.kind === "voice" || m.kind === "audio" || m.kind === "round" || m.kind === "round-video") &&
    !(m.kind === "sticker" && /\.tgs$/i.test(m.fileName || ""));
  if (cacheable) {
    const cached = messageRowCache.get(m);
    if (
      cached &&
      cached.grouped === grouped &&
      cached.groupedNext === groupedNext &&
      cached.scope === scope &&
      cached.telegram === telegram &&
      cached.parent === parent &&
      cached.parentAlbum === parentAlbum &&
      cached.renderKey === renderKey &&
      cached.outgoingRead === outgoingRead &&
      cached.canSend === canSend &&
      cached.accountId === accountId &&
      cached.deletedExpanded === deletedExpanded &&
      cached.epoch === messageRenderCacheEpoch
    ) {
      return cached.view;
    }
  }
  const tone = (m.author.charCodeAt(0) || 0) % 4;
  const reactions = Object.entries(m.emojiCounts || {});
  const threadCount = scope === "chat" ? m.comments?.count || m.raw?.tcount || 0 : 0;
  const hasReactions = reactions.length > 0;
  const canCancelUpload = m.id.startsWith("upload:") && m.delivery === "sending" && !!m.requestId && !m.uploadFinalizing;
  const hasFailedDelivery = Boolean(m.delivery === "failed" && m.requestId);
  const showMeta = hasBubbleMeta(m);
  const inlineMeta =
    showMeta && !hasReactions && !hasFailedDelivery
      ? { placed: false, render: () => metaBadge(h, m, chat, "inline-meta") }
      : undefined;
  const isMediaBubble = Boolean(
    (album && !album.every((p) => p.kind === "file")) ||
      (!album &&
        ((m.id.startsWith("upload:") && (m.delivery === "sending" || m.delivery === "failed") && m.attachment?.startsWith("blob:")) ||
          safeLink(m.attachment)) &&
        !m.linkPreview &&
        (isVisualPhoto(m) || isVisualVideo(m))),
  );
  const rowClass = [
    "message",
    m.mine ? "outgoing" : "incoming",
    grouped ? "grouped" : "group-start",
    grouped && groupedNext ? "group-mid" : "",
    !groupedNext ? "group-end" : "",
    isRemoved ? "removed-message" : "",
    isRemoved && deletedExpanded ? "removed-expanded" : "",
    !isRemoved && isMediaBubble ? "media-message" : "",
    !isRemoved && isMediaBubble && !m.text && !hasReactions && !hasFailedDelivery ? "media-only" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const content = isRemoved
    ? h.div.class("real-message-content deleted-message-content").children(
        h.div.class("deleted-message-head").children(
          icon(h, "trash-2"),
          h.small.children("Message removed"),
          m.deletedContent &&
            button(
              h,
              "",
              "toggle-deleted-content",
              m.id,
              "deleted-toggle-btn" + (deletedExpanded ? " is-open" : ""),
            )
              .attr("aria-expanded", String(deletedExpanded))
              .attr("title", deletedExpanded ? "Hide saved content" : "View saved content")
              .children(
                icon(h, "history"),
                h.span.children(deletedExpanded ? "Hide saved" : "View saved"),
              ),
        ),
        deletedExpanded &&
          m.deletedContent &&
          h.div.class("deleted-saved-box").children(
            messageBody(h, m.deletedContent, telegramMedia, scope, undefined, undefined, chat),
          ),
      )
    : messageBody(h, m, telegramMedia, scope, album, inlineMeta, chat);
  const needsBottomRow = !isRemoved && (canCancelUpload || hasReactions || hasFailedDelivery || (showMeta && !inlineMeta?.placed));
  const quoteThumb = parent ? replyQuoteThumb(parent, parentAlbum) : undefined;
  const quoteText =
    m.replyQuote || (parent ? messagePreview(parent, parentAlbum) : "") || "Replied message";
  const view = h.article
    .key(renderKey ?? m.id)
    .attr("data-message", m.id)
    .attr("data-album-ids", album && album.length > 1 ? album.map((part) => part.id).join(" ") : undefined)
    .class(rowClass)
    .children(
      h.span
        .class("avatar tone" + tone)
        .children(initials(m.author), telegramAvatar(h, m.avatar)),
      h.div
        .class("body")
        .children(
          h.header.children(
            h.strong.class("sender-tone-" + tone).children(m.author),
            h.time
              .class("header-time")
              .attr("datetime", new Date(m.timestamp).toISOString())
              .children(time.format(m.timestamp)),
          ),
          telegram &&
            m.parent &&
            m.parent !== m.topicId &&
            button(h, "", "jump-quote", m.parent, "reply-quote").children(
              h.span.class("quote-bar").attr("aria-hidden", "true"),
              quoteThumb &&
                h.img
                  .class("quote-thumb")
                  .attr("src", quoteThumb)
                  .attr("alt", "")
                  .attr("loading", "lazy")
                  .attr("decoding", "async"),
              h.span.class("quote-copy").children(
                parent?.author && h.strong.children(parent.author),
                h.span.children(quoteText),
              ),
            ),
          content,
          m.botKeyboard?.kind === "inline" && keyboard(h, m),
          needsBottomRow &&
            h.div.class("actions bubble-bottom-row").children(
              canCancelUpload && button(h, "Cancel upload", "cancel-upload", m.requestId!),
              hasFailedDelivery &&
                h.small
                  .class("delivery-error")
                  .attr("role", "status")
                  .children(m.error || "Delivery failed"),
              hasFailedDelivery && button(h, "Retry", "retry-queued", m.requestId!),
              hasFailedDelivery && button(h, "Cancel", "cancel-queued", m.requestId!),
              ...reactions.map(([emoji, count]) => {
                const mine = Boolean(m.myEmoji?.includes(emoji));
                const resolved = reactionPeopleFor(m, emoji, count, mine, telegram, chat);
                const customEmojiSrc =
                  !telegram ? rocketCustomEmojiUrl(chat?.accountId, emoji) : undefined;
                const reactionLabel = displayReaction(emoji);
                const customImg = customEmojiSrc
                  ? h.img
                      .class("reaction-custom-emoji")
                      .attr("src", customEmojiSrc)
                      .attr("alt", emoji)
                      .attr("title", emoji)
                      .attr("loading", "lazy")
                      .attr("decoding", "async")
                  : null;
                const pillBase = button(
                  h,
                  customImg ? "" : reactionLabel + " " + count,
                  "reaction",
                  JSON.stringify([m.id, emoji]),
                  "reaction-pill",
                )
                  .attr("aria-pressed", String(mine))
                  .attr("aria-label", `${reactionLabel} ${count}`)
                  .attr(
                    "data-reactors-key",
                    telegram ? JSON.stringify([chat?.id || m.chatId, m.id, emoji]) : undefined,
                  );
                const pill = customImg
                  ? pillBase.children(customImg, h.span.children(String(count)))
                  : pillBase;
                const showPopover = resolved.people.length > 0 || resolved.loading;
                if (!showPopover) return pill;
                return h.span
                  .key("react:" + emoji)
                  .class("reaction-pill-wrap hover-people-trigger")
                  .children(
                    pill,
                    h.div
                      .class("hover-people-popover")
                      .attr("role", "tooltip")
                      .children(
                        h.div
                          .class("hover-people-head")
                          .children(
                            customEmojiSrc
                              ? h.img
                                  .class("reaction-custom-emoji")
                                  .attr("src", customEmojiSrc)
                                  .attr("alt", emoji)
                              : reactionLabel,
                            ` ${count}`,
                          ),
                        resolved.people.length > 0
                          ? h.div.class("hover-people-list").children(
                              ...resolved.people.slice(0, 12).map((person, idx) => {
                                const tone = (person.name.charCodeAt(0) || 0) % 4;
                                return h.div
                                  .key(person.id || person.name || String(idx))
                                  .class("hover-people-row")
                                  .children(
                                    h.span
                                      .class("hover-people-avatar tone" + tone)
                                      .children(
                                        h.span.children(initials(person.name)),
                                        telegramAvatar(h, person.avatar),
                                      ),
                                    h.span.class("hover-people-name").children(person.name),
                                  );
                              }),
                              resolved.people.length > 12 &&
                                h.div
                                  .class("hover-people-more")
                                  .children(`+${resolved.people.length - 12} more`),
                            )
                          : h.div.class("hover-people-more").children("Loading…"),
                      ),
                  );
              }),
              !inlineMeta?.placed && metaBadge(h, m, chat),
            ),
          threadCount > 0 &&
            button(h, "", "thread", m.id, "thread-bar").children(
              icon(h, "corner-down-right"),
              h.span.children(String(threadCount) + (threadCount === 1 ? " reply" : " replies")),
              icon(h, "chevron-right").class("icon chevron-end"),
            ),
          menuItem && messageMenu(h, menuItem, telegram, scope, chat),
        ),
      (() => {
        const isPlaceholder = Boolean(m.delivery);
        const inert = (node: any) =>
          isPlaceholder ? node.attr("tabindex", "-1").attr("disabled", "") : node;
        return h.span
          .key("hover-actions")
          .class(
            isPlaceholder
              ? "message-hover-actions message-more-placeholder"
              : "message-hover-actions",
          )
          .attr("aria-hidden", isPlaceholder ? "true" : undefined)
          .children(
            !isRemoved &&
              !m.service &&
              chat?.permissions?.canSendMessages !== false &&
              inert(
                tool(
                  h,
                  "reply",
                  "Reply",
                  "reply",
                  m.id,
                  "message-more message-reply-btn",
                ),
              ),
            !isRemoved &&
              !telegram &&
              !m.service &&
              scope === "chat" &&
              chat?.permissions?.canSendMessages !== false &&
              inert(
                tool(
                  h,
                  "messages-square",
                  "Reply in thread",
                  "thread",
                  m.id,
                  "message-more message-thread-btn",
                ),
              ),
            (!isRemoved || Boolean(m.deletedContent)) &&
              inert(tool(h, "ellipsis", "Message actions", "message-menu", m.id, "message-more")),
            h.time
              .class("message-hover-time")
              .attr("datetime", new Date(m.timestamp).toISOString())
              .attr("title", fullDateTime.format(m.timestamp))
              .children(time.format(m.timestamp)),
          );
      })(),
    );
  if (cacheable) {
    messageRowCache.set(m, {
      grouped,
      groupedNext,
      scope,
      telegram,
      parent,
      parentAlbum,
      renderKey,
      outgoingRead,
      canSend,
      accountId,
      deletedExpanded,
      epoch: messageRenderCacheEpoch,
      view,
    });
  }
  return view;
}

function messageMenu(h:any,m:Message,telegram:boolean,scope:string,chat?: Chat){
  if (m.kind === "removed" || m.raw?.t === "rm") {
    return h.div
      .class("actions menu live-message-menu")
      .children(
        m.deletedContent &&
          button(h, "", "toggle-deleted-content", m.id).children(
            icon(h, "history"),
            "Toggle saved content",
          ),
        (m.deletedContent?.text || m.deletedContent?.richMessage) &&
          button(h, "", "copy-message", m.id).children(icon(h, "copy"), "Copy saved text"),
      );
  }
  const options = chat?.deletion?.[m.mine ? "own" : "incoming"];
  const canSend = chat?.permissions?.canSendMessages !== false;
  const isRocketThreadRoot =
    !telegram &&
    (scope === "thread" ? !m.parent : Boolean(!m.parent && (m.comments?.count || m.raw?.tcount)));
  return h.div
              .class("actions menu live-message-menu")
              .children(
                h.div
                  .class("quick-reactions")
                  .children(
                    ...quickEmoji.map((e) =>
                      button(h, e, "reaction", JSON.stringify([m.id, e])).attr(
                        "aria-label",
                        "React " + e,
                      ),
                    ),
                  ),
                button(h, "", "open-reactions", m.id).children(icon(h, "smile"), "More reactions"),
                (m.text || m.richMessage) && button(h, "", "copy-message", m.id).children(icon(h, "copy"), "Copy text"),
                !telegram &&
                  !m.delivery &&
                  button(h, "", "copy-message-link", m.id).children(
                    icon(h, "link"),
                    isRocketThreadRoot ? "Copy thread link" : "Copy link",
                  ),
                !m.service && canSend && button(h, "", "reply", m.id).children(icon(h, "reply"), "Reply"),
                scope === "chat" &&
                  !m.service &&
                  canSend &&
                  button(h, "", "thread", m.id).children(icon(h, "messages-square"), "Reply in thread"),
                (!telegram || (!m.service && chat?.permissions?.canPinMessages)) && button(h, "", "pin", m.id).children(
                  icon(h, "pin"),
                  m.pinned || m.raw?.pinned ? "Unpin" : "Pin",
                ),
                button(h, "", "star", m.id).children(
                  icon(h, "bookmark"),
                  m.starred ? "Remove from saved" : "Save message",
                ),
                telegram &&
                  m.mine &&
                  button(h, "", "tg-detail-receipts", m.id).children(
                    icon(h, "check"),
                    "Read receipts",
                  ),
                telegram &&
                  Object.keys(m.emojiCounts || {}).length > 0 &&
                  button(h, "", "tg-detail-reactors", m.id).children(icon(h, "heart"), "Reactions"),
                telegram &&
                  m.savedReactions &&
                  button(h, "", "tg-detail-tags", m.id).children(
                    icon(h, "bookmark"),
                    "Message tags",
                  ),
                telegram && button(h, "", "forward", m.id).children(icon(h, "forward"), "Forward"),
                canEditMessage(m, chat) && button(h, "", "edit", m.id).children(icon(h, "pencil"), "Edit"),
                (telegram ? !m.service && (options?.self || options?.everyone) : m.mine) &&
                  button(h, "", "delete-confirm", m.id, "menu-danger").children(icon(h, "trash-2"), "Delete"),
              );}
