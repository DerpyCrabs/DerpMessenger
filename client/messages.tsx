import { keyedContent, type Content } from "./ui/component";
import { sequence, list } from "effectweb";
import { resolveVideoUrl, safeLink } from "./ui/safe-link";
export { buildCompatVideoUrl, markCompatVideoUrl, resolveVideoUrl, safeLink } from "./ui/safe-link";
import { formatMessagePreview } from "../shared/message-preview.mjs";
import { albumGrid, fileSubtitle } from "./telegram-media/albums";
import type { TelegramMedia } from "./telegram-media";
import "./rocket-blocks.css";
import { rocketBlocks } from "./rocket-blocks";
import { TgsPlayer } from "./ui/TgsPlayer";
import { formatted, richDocument } from "./rich";
import { keyboard } from "./bot";
import type { Chat, Message } from "./types";
import { icon, button, tool } from "./ui/controls";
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
export function telegramAvatar(url?: string) {
  if (
    !url?.startsWith("/api/accounts/") ||
    (!url.includes("/telegram-media/avatar") && !url.includes("/rocket-avatar"))
  )
    return false;
  return keyedContent(
    url,
    <img
      class="telegram-avatar-image"
      alt=""
      loading="lazy"
      decoding="async"
      fetchpriority="low"
      src={url}
    />,
  );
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
function linked(text: string, renderMention?: MentionRenderer, renderEmoji?: EmojiRenderer) {
  return renderInlineMarkdown(text, 0, renderMention, renderEmoji);
}
function richText(
  text: string,
  trailing?: Content,
  renderMention?: MentionRenderer,
  renderEmoji?: EmojiRenderer,
) {
  return renderMarkdown(text, trailing, renderMention, renderEmoji);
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
  bio?: string;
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

export function rememberRocketCustomEmojis(
  accountId: string,
  emojis: readonly RocketCustomEmoji[],
) {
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

export function rocketEmojiNames(accountId: string) {
  return [...new Set(cachedRocketCustomEmojis.get(accountId)?.byName.values())].map(
    (name) => ":" + name + ":",
  );
}

export function hasFreshRocketCustomEmojis(accountId: string, maxAgeMs = 6 * 3600_000): boolean {
  const entry = cachedRocketCustomEmojis.get(accountId);
  return Boolean(entry && Date.now() - entry.fetchedAt < maxAgeMs);
}

export function rocketCustomEmojiUrl(
  accountId: string | undefined,
  shortcode: string,
): string | undefined {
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

export function rocketUserProfile(accountId: string, username: string) {
  return cachedRocketUsers.get(accountId + ":" + username.toLowerCase())?.profile;
}

export function rocketStatusMeta(status?: string): { cls: string; label: string } {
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
      return { cls: "offline", label: "Status unavailable" };
  }
}

export function formatRocketLocalTime(utcOffset: number): string {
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

function rocketMentionRenderer(m: Message, chat?: Chat): MentionRenderer | undefined {
  const isTelegram = chat ? chat.source === "Telegram" : Boolean(m.chatId?.startsWith("tg-"));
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
      return <span class="md-mention md-mention-special">{raw}</span>;
    }
    const mentionDoc = byUsername.get(lower);
    const cached = cachedRocketUsers.get(`${accountId}:${lower}`)?.profile;
    const knownName = mentionDoc?.name || cached?.name || rocketNamesByUser.get(lower);
    if (!mentionDoc && !knownName) {
      return <span class="md-mention">{raw}</span>;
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
    return (
      <span
        class="md-mention md-mention-user hover-people-trigger"
        tabindex={0}
        data-rocket-user={resolvedUsername}
        data-account-id={accountId}
      >
        <span class="md-mention-label">{displayName}</span>
        <span class="user-card-popover" role="dialog" aria-label={displayName}>
          <span class="user-card-main">
            <span class={"user-card-avatar tone" + tone}>
              {initials(displayName)}
              {telegramAvatar(avatarUrl)}
            </span>
            <span class="user-card-info">
              <span class="user-card-title">
                <span
                  class={"user-card-dot status-" + status.cls}
                  title={status.label}
                  aria-hidden="true"
                />
                <strong class="user-card-name">{displayName}</strong>
              </span>
              <span class="user-card-handle">{"@" + resolvedUsername}</span>
              {cached ? (
                <span class="user-card-status">
                  <span class="user-card-status-state">{status.label}</span>
                  {statusText && <span class="user-card-status-sep">{" — "}</span>}
                  {statusText && <span class="user-card-status-text">{statusText}</span>}
                </span>
              ) : (
                <span class="user-card-status user-card-loading">{"Loading status…"}</span>
              )}
              {typeof cached?.utcOffset === "number" && (
                <span class="user-card-time">
                  {"Local time: " + formatRocketLocalTime(cached.utcOffset)}
                </span>
              )}
            </span>
          </span>
          <span class="user-card-actions">
            <button
              type="button"
              data-action="rocket-open-dm"
              data-value={JSON.stringify([accountId, resolvedUsername, displayName])}
              class="user-card-dm-btn"
            >
              {icon("message-circle")}
              <span>Message</span>
            </button>
          </span>
        </span>
      </span>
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

function rocketEmojiRenderer(chat?: Chat): EmojiRenderer | undefined {
  if (!chat || chat.source !== "Rocket.Chat") return undefined;
  return (shortcode: string) => {
    const src = rocketCustomEmojiUrl(chat.accountId, shortcode);
    if (!src) return undefined;
    return (
      <img
        class="md-custom-emoji"
        src={src}
        alt={shortcode}
        title={shortcode}
        loading="lazy"
        decoding="async"
      />
    );
  };
}

function rocketQuoteAvatarUrl(
  accountId: string | undefined,
  authorIcon: unknown,
): string | undefined {
  if (!accountId || typeof authorIcon !== "string") return undefined;
  const trimmed = authorIcon.trim();
  if (!trimmed) return undefined;
  const match = /(?:^|\/)avatar\/([^/?#]+)/i.exec(trimmed);
  if (match?.[1]) {
    try {
      const user = decodeURIComponent(match[1]);
      if (user) {
        return (
          "/api/accounts/" +
          encodeURIComponent(accountId) +
          "/rocket-avatar?u=" +
          encodeURIComponent(user)
        );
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
  m: Message,
  videoConfMeta?: Content,
  renderMention?: MentionRenderer,
  renderEmoji?: EmojiRenderer,
  chat?: Chat,
  eagerMedia = false,
) {
  const raw = m.raw || {};
  const attachments = Array.isArray(raw.attachments) ? raw.attachments : [];
  const blocks = Array.isArray(raw.blocks) ? raw.blocks : [];
  const accountId = chat?.source === "Rocket.Chat" ? chat.accountId : undefined;
  const renderAttachment = (a: any, depth = 0): Content => {
    if (!a || typeof a !== "object" || depth > 2) return false;
    if (depth === 0 && isRedundantMediaAttachment(a, m)) {
      return a.description && a.description !== m.text ? (
        <div class="bubble-caption">
          {richText(a.description, undefined, renderMention, renderEmoji)}
        </div>
      ) : (
        false
      );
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
      titleLink &&
      !imageUrl &&
      !videoUrl &&
      !audioUrl &&
      isProxyAttachmentUrl(a.title_link, titleLink),
    );
    const quotedFileNode = isQuotedProxyFile
      ? (() => {
          const fileName = (typeof a.title === "string" && a.title.trim()) || "Attachment";
          const dlHref = titleLink! + (titleLink!.includes("?") ? "&" : "?") + "download=1";
          const extMatch = /\.([A-Za-z0-9]{1,8})$/.exec(fileName);
          const ext = extMatch ? extMatch[1]!.toUpperCase() : "";
          const subLabel = [ext, "Download"].filter(Boolean).join(" · ");
          return (
            <a class="file" href={dlHref} download={fileName}>
              <span class="file-icon-badge" aria-hidden="true">
                {icon("file-text")}
              </span>
              <span class="file-meta">
                <span class="file-name">{fileName}</span>
                <span class="file-sub">{subLabel}</span>
        {!url && m.delivery === "sending" && <span class="file-upload-status">Uploading…</span>}
              </span>
              {icon("download", "file-dl-icon")}
            </a>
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
    const imageBox = imageDims
      ? fitMediaBox(imageDims.width, imageDims.height, 360, 320, 140)
      : undefined;
    const imagePreviewNode = imageUrl
      ? (() => {
          const imgEl = (
            <img
              class="rc-attachment-img"
              src={imageUrl}
              alt={a.title || "Attachment"}
              loading={eagerMedia ? "eager" : "lazy"}
              decoding="async"
              width={imageDims?.width}
              height={imageDims?.height}
            />
          );
          return (
            <button
              type="button"
              data-action="image-url"
              data-value={JSON.stringify({ url: imageUrl, name: a.title || "Image" })}
              class={
                imageBox
                  ? "picture rc-attachment-picture"
                  : "picture rc-attachment-picture picture-pending"
              }
              aria-label={"Open " + (a.title || "image")}
              data-loaded={observedMediaDims.has(imageUrl) ? "true" : undefined}
              style={
                imageBox && imageDims
                  ? {
                      width: imageBox.width,
                      aspectRatio: mediaAspectRatio(imageDims, imageBox, 320),
                    }
                  : undefined
              }
            >
              {imgEl}
            </button>
          );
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
        ? stripRocketQuotePrefix(
            a.text,
            nested.some((n: any) => Boolean(n?.message_link)),
          )
        : "";
    return (
      <blockquote class={isMessageQuote ? "rc-quote-card" : "rc-attachment-card"}>
        {(quoteAuthor || quoteAvatar || quoteTime || quoteLink) && (
          <div class="rc-quote-head">
            {(quoteAvatar || quoteAuthor) && (
              <span class={"avatar rc-quote-avatar tone" + quoteTone}>
                <span>{initials(quoteAuthor || "?")}</span>
                {quoteAvatar && (
                  <img
                    src={quoteAvatar}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    fetchpriority="low"
                  />
                )}
              </span>
            )}
            {quoteAuthor && <strong class="rc-quote-author">{quoteAuthor}</strong>}
            {quoteLink ? (
              <a class="rc-quote-link" href={quoteLink} title="Jump to quoted message">
                {quoteTime ? (
                  <time class="rc-quote-time">{quoteTime}</time>
                ) : (
                  <span class="rc-quote-time">Jump</span>
                )}
              </a>
            ) : (
              quoteTime && <time class="rc-quote-time">{quoteTime}</time>
            )}
          </div>
        )}
        {quotedFileNode}
        {!quotedFileNode &&
          a.title &&
          (url ? (
            <a
              class={imageUrl ? "rc-attachment-title" : undefined}
              href={url}
              target="_blank"
              rel="noopener noreferrer"
            >
              {a.title}
            </a>
          ) : (
            <strong class={imageUrl ? "rc-attachment-title" : undefined}>{a.title}</strong>
          ))}
        {!quotedFileNode && !a.title && titleLink && !imageUrl && !videoUrl && !audioUrl && (
          <a href={titleLink} target="_blank" rel="noopener noreferrer">
            {titleLink}
          </a>
        )}
        {imagePreviewNode}
        {videoUrl && (
          <video
            class="rc-attachment-video"
            controls={true}
            preload="metadata"
            playsinline={true}
            src={resolveVideoUrl(videoUrl)}
          />
        )}
        {audioUrl && <audio controls={true} preload="none" src={audioUrl} />}
        {cleanAttachmentText && (
          <div class="rc-quote-body">
            {richText(cleanAttachmentText, undefined, renderMention, renderEmoji)}
          </div>
        )}
        {a.description && <p>{linked(a.description, renderMention, renderEmoji)}</p>}
        {list(sequence(Array.isArray(a.fields) ? a.fields : []), (f: any) => (
          <p>
            <strong>{f.title}</strong> {linked(String(f.value ?? ""), renderMention, renderEmoji)}
          </p>
        ))}
        {nested.map((child: any) => renderAttachment(child, depth + 1))}
      </blockquote>
    );
  };
  return [
    ...attachments.map((a: any) => renderAttachment(a, 0)),
    rocketBlocks(blocks, m.id, undefined, icon, videoConfMeta),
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
  if (
    Number.isSafeInteger(candNum) &&
    candNum > 0 &&
    Number.isSafeInteger(currNum) &&
    currNum > 0
  ) {
    return candNum > currNum;
  }
  return (Number(candidate.timestamp) || 0) > (Number(current.timestamp) || 0);
}

// A newer send replaces lastMessage while cached history can still say unread.
function rocketReadThrough(chat: Chat): Chat["rocketReadThrough"] {
  if (chat.source !== "Rocket.Chat" || chat.type !== "Direct message") return;
  const last = chat.lastMessage;
  const previous = chat.rocketReadThrough;
  if (
    !last?.timestamp ||
    last.delivery ||
    isSyntheticMessageId(last.id) ||
    (last.mine && last.raw?.unread === true) ||
    (previous && previous.timestamp >= last.timestamp)
  ) {
    return previous;
  }
  return { id: last.id, timestamp: last.timestamp };
}

// Keep receipts visible while an older history page or a local send is in flight.
export function rocketReceipts(chat: Chat, next?: Chat): Pick<Chat, "rocketReadThrough" | "rocketReadIds"> {
  if (chat.source !== "Rocket.Chat") return {};
  if (chat.type === "Direct message") {
    const before = rocketReadThrough(chat);
    const after = next && rocketReadThrough(next);
    return { rocketReadThrough: after && (!before || after.timestamp > before.timestamp) ? after : before };
  }
  let ids = chat.rocketReadIds;
  for (const last of [chat.lastMessage, next?.lastMessage]) {
    if (last?.mine && !last.delivery && !isSyntheticMessageId(last.id) &&
        last.raw?.unread !== true && !ids?.has(last.id)) {
      ids = new Set(ids).add(last.id);
    }
  }
  return { rocketReadIds: ids };
}

/**
 * Single source of truth for outgoing read receipts across both the timeline
 * and the chat-list sidebar.
 */
export function isOutgoingMessageRead(
  m: Pick<Message, "id" | "delivery" | "raw"> & { timestamp?: number },
  chat?: Pick<Chat, "source" | "type" | "readOutboxMaxId" | "lastMessage" | "rocketReadThrough" | "rocketReadIds">,
): boolean {
  if (m.delivery || isSyntheticMessageId(m.id)) return false;
  if (chat?.readOutboxMaxId !== undefined) {
    const id = Number(m.id);
    return Number.isFinite(id) && id > 0 && id <= chat.readOutboxMaxId;
  }
  const through = chat?.rocketReadThrough;
  if (chat?.rocketReadIds?.has(m.id)) return true;
  if (
    chat?.source === "Rocket.Chat" &&
    chat.type === "Direct message" &&
    through &&
    (through.id === m.id || (m.timestamp && m.timestamp > 0 && m.timestamp < through.timestamp))
  ) {
    return true;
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
      lmTs > mTs &&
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

export function reconcileChatWithTimelineHead(chat: Chat, head: Message | undefined): Chat {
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
    ...rocketReceipts(chat),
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
function metaBadge(m: Message, chat?: Chat, cls = "bubble-meta") {
  if (!hasBubbleMeta(m)) return false;
  const pending = m.delivery === "queued" || m.delivery === "sending";
  const read = m.mine && !m.delivery && isOutgoingMessageRead(m, chat);
  return (
    <span class={cls}>
      {(m.pinned || m.raw?.pinned) && icon("pin", "", "Pinned")}
      {m.mine &&
        (pending ? (
          <span
            class="read-ticks pending"
            role="status"
            aria-label={m.delivery === "sending" ? "Sending" : "Queued"}
            title={m.delivery === "sending" ? "Sending…" : "Queued"}
          >
            {icon("loader-circle", "delivery-spinner")}
            {m.id.startsWith("upload:") && m.delivery === "sending" && m.requestId && !m.uploadFinalizing && (
              <button
                type="button"
                class="upload-cancel"
                data-action="cancel-upload"
                data-value={m.requestId}
                aria-label="Cancel upload"
                title="Cancel upload"
              >
                {icon("x")}
              </button>
            )}
          </span>
        ) : (
          !m.delivery && (
            <span
              class={read ? "read-ticks read" : "read-ticks sent"}
              aria-label={read ? "Read" : "Sent"}
              title={read ? "Read" : "Sent"}
            >
              {icon(read ? "check-check" : "check")}
            </span>
          )
        ))}
    </span>
  );
}
const observedMediaDims = new Map<string, { width: number; height: number }>();
export function observedImageSize(url?: string) {
  return url ? observedMediaDims.get(url) : undefined;
}
export function hasObservedMediaDims(url?: string): boolean {
  return Boolean(url && observedMediaDims.has(url));
}
export function rememberMediaDims(url: string, width: number, height: number) {
  if (!url || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
    return;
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
export function fitMediaBox(width: number, height: number, maxW = 400, maxH = 380, minW = 212) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0)
    return undefined;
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
export function mediaAspectRatio(
  dims: { width: number; height: number } | undefined,
  box: { width: number; height: number },
  maxH: number,
  minH = 64,
): string {
  if (!dims) return `${box.width}/${box.height}`;
  const naturalH = (box.width * dims.height) / dims.width;
  if (naturalH > maxH + 1 || naturalH < minH - 1) return `${box.width}/${box.height}`;
  return `${dims.width}/${dims.height}`;
}
function isVisualPhoto(m: Message) {
  const kind = m.kind.toLowerCase();
  if (kind === "sticker") return false;
  const name = m.fileName || (typeof m.raw?.file?.name === "string" ? m.raw.file.name : "");
  return kind === "photo" || kind === "image" || /\.(jpg|jpeg|png|gif|webp|avif)$/i.test(name);
}
function isVisualVideo(m: Message) {
  const kind = m.kind.toLowerCase();
  if (kind === "sticker" || kind === "voice" || kind === "audio" || kind === "preview")
    return false;
  const name = m.fileName || (typeof m.raw?.file?.name === "string" ? m.raw.file.name : "");
  const mime = m.media?.mimeType || "";
  return (
    kind === "video" ||
    kind === "animation" ||
    mime.startsWith("video/") ||
    /\.(mp4|m4v|mov|webm|ogv|mkv|3gp)$/i.test(name)
  );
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
    formats?.some(
      (f) => f.kind === "pre" || f.kind === "blockquote" || f.kind === "expandableBlockquote",
    ),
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
function fileCard(m: Message, name: string, url?: string) {
  const subLabel = fileSubtitle(m, name);
  const dlHref = url ? url + (url.includes("?") ? "&" : "?") + "download=1" : undefined;
  return (
    <a class="file" href={dlHref} download={url ? name : undefined}>
      <span class="file-icon-badge" aria-hidden="true">
        {icon("file-text")}
      </span>
      <span class="file-meta">
        <span class="file-name">{name}</span>
        <span class="file-sub">{subLabel}</span>
        {!url && m.delivery === "sending" && <span class="file-upload-status">Uploading…</span>}
      </span>
      {icon("download", "file-dl-icon")}
    </a>
  );
}
export function messageBody(
  m: Message,
  telegramMedia?: TelegramMedia,
  scope = "chat",
  album?: Message[],
  inlineMeta?: { placed: boolean; render: () => Content },
  chat?: Chat,
) {
  const uploading = m.id.startsWith("upload:") && !!m.delivery;
  const preview = uploading ? m.attachment : m.uploadPreview;
  const localBlobUrl = preview?.startsWith("blob:") ? preview : undefined;
  const url = localBlobUrl || safeLink(m.attachment);
  const name =
    m.fileName || (typeof m.raw?.file?.name === "string" ? m.raw.file.name : "Attachment");
  const kind = m.kind.toLowerCase();
  const photo = kind === "sticker" || isVisualPhoto(m);
  const eagerMedia = scope === "thread";
  let media = album
    ? albumGrid(album, hasObservedMediaDims, eagerMedia, observedImageSize)
    : telegramMedia?.body(m, scope);
  if (!media && !m.story && (url || uploading)) {
    if (!url) {
      media = fileCard(m, name);
    } else if (
      kind === "sticker" &&
      (m.media?.mimeType?.includes("tgsticker") || /\.tgs$/i.test(name))
    )
      media = <TgsPlayer data={{ source: url, label: name }} />;
    else if (
      kind === "sticker" &&
      (m.media?.mimeType?.startsWith("video/") || /\.webm$/i.test(name))
    ) {
      const dims =
        m.media?.width && m.media?.height
          ? { width: m.media.width, height: m.media.height }
          : observedMediaDims.get(url);
      const box = dims
        ? fitMediaBox(dims.width, dims.height, 176, 176, 96)
        : { width: 160, height: 160 };
      media = (
        <video
          class="video-sticker"
          src={resolveVideoUrl(url)}
          autoplay={true}
          muted={true}
          loop={true}
          playsinline={true}
          preload="auto"
          data-auto-muted="1"
          aria-label={name}
          data-duration={m.media?.duration && m.media.duration > 0 ? m.media.duration : undefined}
          style={
            box && {
              width: box.width,
              aspectRatio: mediaAspectRatio(dims, box, 176),
            }
          }
        />
      );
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
        ? `width:${box.width}px;aspect-ratio:${mediaAspectRatio(dims, box, isSticker ? 176 : 380)}`
        : undefined;
      const img = (
        <img
          width={dims?.width}
          height={dims?.height}
          src={url}
          loading={eagerMedia ? "eager" : "lazy"}
          decoding="async"
          alt={name}
        />
      );
      media = (
        <button
          type="button"
          data-action="image"
          data-value={m.id}
          class={pictureCls}
          aria-label={"Open " + name}
          data-loaded={observedMediaDims.has(url) ? "true" : undefined}
          style={picStyle}
        >
          {img}
        </button>
      );
    } else if (["audio", "voice"].includes(kind))
      media = <audio controls={true} preload="none" src={url} />;
    else if (kind === "animation") {
      const dims =
        m.media?.width && m.media?.height
          ? { width: m.media.width, height: m.media.height }
          : observedMediaDims.get(url);
      const box = dims
        ? fitMediaBox(dims.width, dims.height, 400, 380, 212)
        : { width: 280, height: 210 };
      let vid = keyedContent(
        url,
        <video
          class="animation-video"
          autoplay={true}
          muted={true}
          loop={true}
          playsinline={true}
          preload="auto"
          data-auto-muted="1"
          src={resolveVideoUrl(url)}
          poster={
            chat?.source === "Telegram" && !/[?&]fileId=/.test(url)
              ? url + (url.includes("?") ? "&" : "?") + "fileId=thumb"
              : undefined
          }
          data-duration={m.media?.duration && m.media.duration > 0 ? m.media.duration : undefined}
        />,
      );
      media = (
        <button
          type="button"
          data-action="image"
          data-value={m.id}
          class="picture gif-picture"
          aria-label={"Open GIF " + name}
          style={
            box && {
              width: box.width,
              aspectRatio: mediaAspectRatio(dims, box, 380),
            }
          }
        >
          {vid}
          <span class="gif-badge" aria-hidden="true">
            GIF
          </span>
        </button>
      );
    } else if (["video", "round"].includes(kind) || isVisualVideo(m)) {
      const dims =
        m.media?.width && m.media?.height
          ? { width: m.media.width, height: m.media.height }
          : observedMediaDims.get(url);
      const box = dims
        ? fitMediaBox(dims.width, dims.height, 400, 360, 240)
        : { width: 360, height: 202 };
      media = keyedContent(
        url,
        <video
          controls
          preload="metadata"
          playsinline
          src={resolveVideoUrl(url)}
          poster={
            !localBlobUrl &&
            chat?.source === "Telegram" &&
            ["video", "round"].includes(kind) &&
            !/[?&]fileId=/.test(url)
              ? url + (url.includes("?") ? "&" : "?") + "fileId=thumb"
              : undefined
          }
          data-duration={m.media?.duration && m.media.duration > 0 ? m.media.duration : undefined}
          data-video-pending={!dims ? "true" : undefined}
          style={box && { width: box.width, aspectRatio: box.width + "/" + box.height }}
        />,
      );
    } else if (kind === "preview")
      media = (
        <a class="card" href={url} target="_blank" rel="noopener noreferrer">
          {icon("message-circle")}
          {m.raw?.attachments?.[0]?.title || new URL(url).hostname}
        </a>
      );
    else media = fileCard(m, name, safeLink(m.attachment));
  }
  const voted = m.poll?.results.answers?.some((answer) => answer.chosen);
  const showResults =
    !!m.poll && (m.poll.closed || voted) && (!m.poll.hideResultsUntilClose || m.poll.closed);
  const system = m.raw?.t && !["message_pinned", "e2e"].includes(m.raw.t);
  const visualMedia = Boolean(
    media &&
    (Boolean(album && !album.every((p) => p.kind === "file")) ||
      isVisualPhoto(m) ||
      isVisualVideo(m)),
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
    inlineMeta && !inlineMeta.placed && m.text && !hasBlockFormat(m.formats) && !hasRichAfterText,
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
    (album
      ? album.every((p) => isVisualPhoto(p) || p.kind === "animation")
      : isVisualPhoto(m) || m.kind === "animation"),
  );
  const renderedVisualMedia = canOverlayPhotoMeta
    ? ((inlineMeta!.placed = true),
      (
        <div class="media-stage">
          {media}
          {metaBadge(m, chat, "media-meta-overlay")}
        </div>
      ))
    : media;
  const contactName = m.contact
    ? [m.contact.firstName, m.contact.lastName].filter(Boolean).join(" ")
    : "";
  const contactMeta =
    m.contact && inlineMeta && !inlineMeta.placed && !media
      ? ((inlineMeta.placed = true), metaBadge(m, chat))
      : false;
  const storyMeta =
    m.story && inlineMeta && !inlineMeta.placed && !media
      ? ((inlineMeta.placed = true), metaBadge(m, chat))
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
      sMedia && !isStoryVideo && (sMedia.kind === "photo" || sMedia.mimeType?.startsWith("image/")),
    );
    let mediaEl: Content = false;
    if (storyUrl && isStoryPhoto) {
      const dims =
        sMedia?.width && sMedia?.height
          ? { width: sMedia.width, height: sMedia.height }
          : observedMediaDims.get(storyUrl);
      const box = (dims ? fitMediaBox(dims.width, dims.height, 260, 380, 180) : undefined) ?? {
        width: 220,
        height: 320,
      };
      let img = (
        <img
          width={dims?.width}
          height={dims?.height}
          src={storyUrl}
          loading={eagerMedia ? "eager" : "lazy"}
          decoding="async"
          alt={story.caption || `Story by ${author}`}
        />
      );

      mediaEl = (
        <button
          type="button"
          data-action="image"
          data-value={m.id}
          class="story-media story-photo"
          aria-label={`Open story by ${author}`}
          style={`width:${box.width}px;aspect-ratio:${box.width}/${box.height}`}
        >
          {img}
        </button>
      );
    } else if (storyUrl && isStoryVideo) {
      const dims =
        sMedia?.width && sMedia?.height
          ? { width: sMedia.width, height: sMedia.height }
          : observedMediaDims.get(storyUrl);
      const box = (dims ? fitMediaBox(dims.width, dims.height, 260, 380, 180) : undefined) ?? {
        width: 220,
        height: 320,
      };
      let vid = (
        <video
          class="story-video"
          controls={true}
          preload="metadata"
          playsinline={true}
          poster={storyUrl.replace(/[?&]fileId=story\b/, (m) => m[0] + "fileId=story-thumb")}
          src={resolveVideoUrl(storyUrl)}
          style={`width:${box.width}px;aspect-ratio:${box.width}/${box.height}`}
          data-duration={sMedia?.duration && sMedia.duration > 0 ? sMedia.duration : undefined}
        />
      );
      mediaEl = <div class="story-media">{vid}</div>;
    }
    const avatarUrl = safeLink(story.authorAvatar);
    const ringCls =
      "story-ring" +
      (story.expired || story.unavailable
        ? " expired"
        : story.closeFriends
          ? " close-friends"
          : "");
    return (
      <div class={"story-card" + (story.expired || story.unavailable ? " is-expired" : "")}>
        <div class="story-head">
          <span class={ringCls}>
            <span class={"avatar tone" + ((author.charCodeAt(0) || 0) % 4)}>
              <span>{initials(author)}</span>
              {avatarUrl && (
                <img class="telegram-avatar-image" src={avatarUrl} alt="" loading="lazy" />
              )}
            </span>
          </span>
          <div class="story-meta">
            <strong>{author}</strong>
            {!story.viaMention &&
            story.forwardedFrom?.name &&
            chat?.source === "Telegram" &&
            (isNavigableForwardedPeer(story.forwardedFrom.savedPeerId) ||
              isNavigableForwardedPeer(story.forwardedFrom.peerId) ||
              Boolean(story.forwardedFrom.username)) ? (
              <button
                type="button"
                data-action="jump-forwarded"
                data-value={m.id}
                class="forwarded-label forwarded-link"
                title={`Open ${story.forwardedFrom.name}`}
              >{`Forwarded from ${story.forwardedFrom.name}`}</button>
            ) : (
              <small>{subtitle}</small>
            )}
          </div>
          {!mediaEl && !story.caption && storyMeta}
        </div>
        {mediaEl}
        {!mediaEl && (story.expired || story.unavailable) && (
          <div class="story-empty">
            {icon(story.expired ? "history" : "info")}
            <span>{story.expired ? "This story has expired" : "Story is unavailable"}</span>
          </div>
        )}
        {story.caption && (
          <div class="story-caption">
            {story.formats?.length
              ? formatted(story.caption, story.formats, storyMeta || undefined)
              : richText(story.caption, storyMeta || undefined)}
          </div>
        )}
        {mediaEl && !story.caption && storyMeta && <div class="story-foot">{storyMeta}</div>}
      </div>
    );
  };
  const pollTotal = m.poll?.results.totalVoters || 0;
  const pollMeta =
    m.poll && inlineMeta && !inlineMeta.placed && !media
      ? ((inlineMeta.placed = true), metaBadge(m, chat))
      : false;
  const hasVideoConfBlock = Boolean(
    m.raw?.t === "videoconf" &&
    Array.isArray(m.raw?.blocks) &&
    m.raw.blocks.some((b: any) => b?.type === "video_conf"),
  );
  const videoConfMeta =
    hasVideoConfBlock && inlineMeta && !inlineMeta.placed && !media
      ? ((inlineMeta.placed = true), metaBadge(m, chat))
      : false;
  const mentionRenderer = rocketMentionRenderer(m, chat);
  const emojiRenderer = rocketEmojiRenderer(chat);
  const hasRocketQuoteAttachment =
    chat?.source === "Rocket.Chat" &&
    Array.isArray(m.raw?.attachments) &&
    m.raw.attachments.some((a: any) =>
      Boolean(a?.message_link || a?.author_name || a?.author_icon),
    );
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
      ? formatted(displayText, textFormats, trailingTextMeta)
      : richText(displayText, trailingTextMeta, mentionRenderer, emojiRenderer));
  const fwdOwner = m.forwardedFrom ? m : album?.find((part) => part.forwardedFrom);
  const fwd = fwdOwner?.forwardedFrom;
  // Ordinary text needs no media, document or album slots. Keep the same
  // formatter and inline status used by captions, including links and mentions.
  if (
    displayText &&
    !media &&
    !hasRichAfterText &&
    !fwd &&
    !m.service?.text &&
    !m.raw?.attachments?.length &&
    !m.raw?.blocks?.length
  ) {
    return <div class="real-message-content">{captionNode}</div>;
  }
  const canJumpForwarded = Boolean(
    chat?.source === "Telegram" &&
    fwd &&
    (isNavigableForwardedPeer(fwd.savedPeerId) ||
      isNavigableForwardedPeer(fwd.peerId) ||
      Boolean(fwd.username) ||
      isNavigableForwardedPeer(m.savedPeerId)),
  );
  return (
    <div class="real-message-content">
      {m.service?.text && m.service.text !== m.text && <p>{m.service.text}</p>}
      {fwd &&
        (canJumpForwarded ? (
          <button
            type="button"
            data-action="jump-forwarded"
            data-value={fwdOwner!.id}
            class="forwarded-label forwarded-link"
            title={`Open ${fwd.name}`}
          >
            {"Forwarded from " + fwd.name}
          </button>
        ) : (
          <small class="forwarded-label">{"Forwarded from " + fwd.name}</small>
        ))}
      {mediaBeforeCaption && renderedVisualMedia}
      {mediaBeforeCaption && captionNode ? (
        <div class="bubble-caption">{captionNode}</div>
      ) : (
        captionNode
      )}
      {m.richMessage && richDocument(m.richMessage)}
      {m.widget?.html && (
        <button type="button" data-action="open-widget" data-value={m.id} class="widget-launch">
          {icon("layout-grid")}
          <span>Open widget</span>
          {icon("chevron-right", "chevron-end")}
        </button>
      )}
      {m.contact && (
        <div class="contact-block">
          <span class={"avatar tone" + ((contactName.charCodeAt(0) || 0) % 4)}>
            {initials(contactName || "C")}
          </span>
          <div class="contact-info">
            <div class="contact-info-head">
              <strong>{contactName}</strong>
              {contactMeta}
            </div>
            <p>{m.contact.phoneNumber}</p>
          </div>
        </div>
      )}
      {m.story && renderStoryCard()}
      {!telegramMedia && m.linkPreview && safeLink(m.linkPreview.url) && (
        <a
          class="card"
          href={safeLink(m.linkPreview.url)!}
          rel="noopener noreferrer"
          target="_blank"
        >
          <strong>{m.linkPreview.title || m.linkPreview.siteName || m.linkPreview.url}</strong>
          {m.linkPreview.description && <p>{m.linkPreview.description}</p>}
        </a>
      )}
      {m.poll && (
        <form class="live-poll" data-poll={m.id}>
          <strong>{m.poll.question}</strong>
          {list(
            m.poll.answers,
            (a) => a.option,
            (a) => {
              const result = m.poll!.results.answers?.find((entry) => entry.option === a.option);
              const pct =
                showResults && result && pollTotal > 0
                  ? Math.round((result.voters / pollTotal) * 100)
                  : 0;
              const input = (
                <input
                  type={m.poll!.multipleChoice ? "checkbox" : "radio"}
                  name="choice"
                  value={a.option}
                  disabled={m.poll!.closed || voted}
                  checked={!!result?.chosen}
                />
              );
              return (
                <label
                  class={"poll-choice" + (result?.chosen ? " chosen" : "")}
                  style={showResults ? `--vote:${pct}%` : ""}
                >
                  {input}
                  <span>{a.text}</span>
                  {showResults && result && (
                    <small>{pollTotal > 0 ? `${pct}%` : String(result.voters)}</small>
                  )}
                </label>
              );
            },
          )}
          <div class="poll-foot">
            {!m.poll.closed && !voted && button("Vote", "poll-vote", m.id, "poll-submit")}
            {m.poll.publicVoters &&
              showResults &&
              !!pollTotal &&
              button("View voters", "tg-detail-voters", m.id, "poll-submit")}
            {showResults && pollTotal > 0 && (
              <small>{`${pollTotal} ${pollTotal === 1 ? "vote" : "votes"}`}</small>
            )}
            {pollMeta}
          </div>
          {showResults && m.poll.results.solution && <p>{m.poll.results.solution}</p>}
        </form>
      )}
      {!mediaBeforeCaption && media}
      {list(
        album?.slice(1).filter((part) => part.text.trim()) ?? [],
        (part) => part.id,
        (part) => {
          const partFormats = mergeFormatsAndLinks(part.text, part.formats, part.links);
          return (
            <div class="bubble-caption">
              {partFormats.length ? formatted(part.text, partFormats) : richText(part.text)}
            </div>
          );
        },
      ) || []}
      {providerDocument(m, videoConfMeta, mentionRenderer, emojiRenderer, chat, eagerMedia)}
      {!m.text &&
        !media &&
        !m.service?.text &&
        !m.widget &&
        !m.richMessage &&
        !m.poll &&
        !m.contact &&
        !m.story &&
        !m.linkPreview &&
        !m.raw?.attachments?.length &&
        !m.raw?.blocks?.length && (
          <small>
            {kind === "removed" || m.raw?.t === "rm"
              ? "Message removed"
              : system
                ? String(m.raw?.t).replaceAll("_", " ")
                : m.fileName || (kind === "text" ? "Unsupported message" : kind)}
          </small>
        )}
    </div>
  );
}
export const quickEmoji = ["👍", "❤️", "😂", "🎉", "🔥", "👀"];
export function canEditMessage(message: Message, chat?: Chat) {
  if (message.delivery) return false;
  if (chat?.source !== "Telegram") return message.mine;
  const editable =
    message.editableContent ??
    (!message.service &&
      !message.forwardedFrom &&
      !message.poll &&
      !message.contact &&
      !message.story &&
      !["voice", "round-video", "sticker", "story"].includes(message.kind));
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
  pinned: Message["pinned"];
  emojiCounts: Message["emojiCounts"];
  myEmoji: Message["myEmoji"];
  epoch: number;
  view: Content;
};
const messageRowCache = new WeakMap<Message, MessageRowCacheEntry>();

export function messageRow(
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
    !m.delivery &&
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
      cached.pinned === m.pinned &&
      cached.emojiCounts === m.emojiCounts &&
      cached.myEmoji === m.myEmoji &&
      cached.epoch === messageRenderCacheEpoch
    ) {
      return cached.view;
    }
  }
  const tone = (m.author.charCodeAt(0) || 0) % 4;
  const reactions = Object.entries(m.emojiCounts || {});
  const threadCount = scope === "chat" ? m.comments?.count || m.raw?.tcount || 0 : 0;
  const hasReactions = reactions.length > 0;
  const hasFailedDelivery = Boolean(m.delivery === "failed" && m.requestId);
  const showMeta = hasBubbleMeta(m);
  const inlineMeta =
    showMeta && !hasReactions && !hasFailedDelivery
      ? { placed: false, render: () => metaBadge(m, chat, "inline-meta") }
      : undefined;
  const isMediaBubble = Boolean(
    (album && !album.every((p) => p.kind === "file")) ||
    (!album &&
      ((m.id.startsWith("upload:") &&
        (m.delivery === "sending" || m.delivery === "failed") &&
        m.attachment?.startsWith("blob:")) ||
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
    !isRemoved && isMediaBubble && !m.text && !hasReactions && !hasFailedDelivery
      ? "media-only"
      : "",
  ]
    .filter(Boolean)
    .join(" ");
  const content = isRemoved ? (
    <div class="real-message-content deleted-message-content">
      <div class="deleted-message-head">
        {icon("trash-2")}
        <small>Message removed</small>
        {m.deletedContent && (
          <button
            type="button"
            data-action="toggle-deleted-content"
            data-value={m.id}
            class={"deleted-toggle-btn" + (deletedExpanded ? " is-open" : "")}
            aria-expanded={String(deletedExpanded)}
            title={deletedExpanded ? "Hide saved content" : "View saved content"}
          >
            {icon("history")}
            <span>{deletedExpanded ? "Hide saved" : "View saved"}</span>
          </button>
        )}
      </div>
      {deletedExpanded && m.deletedContent && (
        <div class="deleted-saved-box">
          {messageBody(m.deletedContent, telegramMedia, scope, undefined, undefined, chat)}
        </div>
      )}
    </div>
  ) : (
    messageBody(m, telegramMedia, scope, album, inlineMeta, chat)
  );
  const needsBottomRow =
    !isRemoved &&
    (hasReactions || hasFailedDelivery || (showMeta && !inlineMeta?.placed));
  const quoteThumb = parent ? replyQuoteThumb(parent, parentAlbum) : undefined;
  const quoteText =
    m.replyQuote || (parent ? messagePreview(parent, parentAlbum) : "") || "Replied message";
  const view = (
    <article
      data-message={m.id}
      data-album-ids={
        album && album.length > 1 ? album.map((part) => part.id).join(" ") : undefined
      }
      class={rowClass}
      aria-label={m.mine || grouped ? m.author : undefined}
    >
      {!m.mine &&
        (groupedNext ? (
          <span class="avatar" aria-hidden="true" />
        ) : (
          <span class={"avatar tone" + tone} aria-hidden="true">
            {initials(m.author)}
            {telegramAvatar(m.avatar)}
          </span>
        ))}
      <div class="body">
        {!m.mine && !grouped && (
          <header>
            <strong class={"sender-tone-" + tone}>{m.author}</strong>
          </header>
        )}
        {telegram && m.parent && m.parent !== m.topicId && (
          <button type="button" data-action="jump-quote" data-value={m.parent} class="reply-quote">
            <span class="quote-bar" aria-hidden="true" />
            {quoteThumb && (
              <img class="quote-thumb" src={quoteThumb} alt="" loading="lazy" decoding="async" />
            )}
            <span class="quote-copy">
              {parent?.author && <strong>{parent.author}</strong>}
              <span>{quoteText}</span>
            </span>
          </button>
        )}
        {content}
        {m.botKeyboard?.kind === "inline" && keyboard(m)}
        {needsBottomRow && (
          <div class="actions bubble-bottom-row">
            {hasFailedDelivery && (
              <small class="delivery-error" role="status">
                {m.error || "Delivery failed"}
              </small>
            )}
            {hasFailedDelivery && button("Retry", "retry-queued", m.requestId!)}
            {hasFailedDelivery && button("Cancel", "cancel-queued", m.requestId!)}
            {list(
              reactions,
              ([emoji]) => emoji,
              ([emoji, count]) => {
                const mine = Boolean(m.myEmoji?.includes(emoji));
                const resolved = reactionPeopleFor(m, emoji, count, mine, telegram, chat);
                const customEmojiSrc = !telegram
                  ? rocketCustomEmojiUrl(chat?.accountId, emoji)
                  : undefined;
                const reactionLabel = displayReaction(emoji);
                const customImg = customEmojiSrc ? (
                  <img
                    class="reaction-custom-emoji"
                    src={customEmojiSrc}
                    alt={emoji}
                    title={emoji}
                    loading="lazy"
                    decoding="async"
                  />
                ) : null;
                const pillBase = (
                  <button
                    type="button"
                    data-action="reaction"
                    data-value={JSON.stringify([m.id, emoji])}
                    class="reaction-pill"
                    aria-pressed={String(mine)}
                    aria-label={`${reactionLabel} ${count}`}
                    data-reactors-key={
                      telegram ? JSON.stringify([chat?.id || m.chatId, m.id, emoji]) : undefined
                    }
                  >
                    {customImg ? (
                      <>
                        {customImg}
                        <span>{String(count)}</span>
                      </>
                    ) : (
                      reactionLabel + " " + count
                    )}
                  </button>
                );
                const pill = pillBase;
                const showPopover = resolved.people.length > 0 || resolved.loading;
                if (!showPopover) return pill;
                return (
                  <span class="reaction-pill-wrap hover-people-trigger">
                    {pill}
                    <div class="hover-people-popover" role="tooltip">
                      <div class="hover-people-head">
                        {customEmojiSrc ? (
                          <img class="reaction-custom-emoji" src={customEmojiSrc} alt={emoji} />
                        ) : (
                          reactionLabel
                        )}
                        {` ${count}`}
                      </div>
                      {resolved.people.length > 0 ? (
                        <div class="hover-people-list">
                          {list(
                            resolved.people.slice(0, 12),
                            (person, idx) => person.id || person.name || String(idx),
                            (person) => {
                              const tone = (person.name.charCodeAt(0) || 0) % 4;
                              return (
                                <div class="hover-people-row">
                                  <span class={"hover-people-avatar tone" + tone}>
                                    <span>{initials(person.name)}</span>
                                    {telegramAvatar(person.avatar)}
                                  </span>
                                  <span class="hover-people-name">{person.name}</span>
                                </div>
                              );
                            },
                          )}
                          {resolved.people.length > 12 && (
                            <div class="hover-people-more">{`+${resolved.people.length - 12} more`}</div>
                          )}
                        </div>
                      ) : (
                        <div class="hover-people-more">{"Loading…"}</div>
                      )}
                    </div>
                  </span>
                );
              },
            )}
            {!inlineMeta?.placed && metaBadge(m, chat)}
          </div>
        )}
        {threadCount > 0 && (
          <button type="button" data-action="thread" data-value={m.id} class="thread-bar">
            {icon("corner-down-right")}
            <span>{String(threadCount) + (threadCount === 1 ? " reply" : " replies")}</span>
            {icon("chevron-right", "chevron-end")}
          </button>
        )}
        {menuItem && messageMenu(menuItem, telegram, scope, chat)}
      </div>
      <span
        class={
          m.delivery ? "message-hover-actions message-more-placeholder" : "message-hover-actions"
        }
        aria-hidden={m.delivery ? "true" : undefined}
      >
        {!isRemoved && !m.service && canSend && (
          <button
            type="button"
            class="tool message-more message-reply-btn"
            data-action="reply"
            data-value={m.id}
            disabled={!!m.delivery}
            tabindex={m.delivery ? -1 : undefined}
            aria-label="Reply"
            title="Reply"
          />
        )}
        {!isRemoved && !telegram && !m.service && scope === "chat" && canSend && (
          <button
            type="button"
            class="tool message-more message-thread-btn"
            data-action="thread"
            data-value={m.id}
            disabled={!!m.delivery}
            tabindex={m.delivery ? -1 : undefined}
            aria-label="Reply in thread"
            title="Reply in thread"
          />
        )}
        {(!isRemoved || Boolean(m.deletedContent)) && (
          <button
            type="button"
            class="tool message-more"
            data-action="message-menu"
            data-value={m.id}
            disabled={!!m.delivery}
            tabindex={m.delivery ? -1 : undefined}
            aria-label="Message actions"
            title="Message actions"
          />
        )}
        <time
          class="message-hover-time"
          datetime={new Date(m.timestamp).toISOString()}
          title={fullDateTime.format(m.timestamp)}
        >
          {time.format(m.timestamp)}
        </time>
      </span>
    </article>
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
      pinned: m.pinned,
      emojiCounts: m.emojiCounts,
      myEmoji: m.myEmoji,
      epoch: messageRenderCacheEpoch,
      view,
    });
  }
  return view;
}

function messageMenu(m: Message, telegram: boolean, scope: string, chat?: Chat) {
  if (m.kind === "removed" || m.raw?.t === "rm") {
    return (
      <div class="actions menu live-message-menu">
        {m.deletedContent && (
          <button type="button" data-action="toggle-deleted-content" data-value={m.id}>
            {icon("history")}
            Toggle saved content
          </button>
        )}
        {(m.deletedContent?.text || m.deletedContent?.richMessage) && (
          <button type="button" data-action="copy-message" data-value={m.id}>
            {icon("copy")}
            Copy saved text
          </button>
        )}
      </div>
    );
  }
  const options = chat?.deletion?.[m.mine ? "own" : "incoming"];
  const canSend = chat?.permissions?.canSendMessages !== false;
  const isRocketThreadRoot =
    !telegram &&
    (scope === "thread" ? !m.parent : Boolean(!m.parent && (m.comments?.count || m.raw?.tcount)));
  const row = (action: string, glyph: string, title: string, cls = "") => (
    <button type="button" data-action={action} data-value={m.id} class={cls}>
      {icon(glyph)}
      {title}
    </button>
  );
  const thread =
    scope === "chat" &&
    !m.service &&
    canSend &&
    row("thread", "messages-square", "Reply in thread");
  const extra = [
    telegram && thread,
    (!telegram || (!m.service && chat?.permissions?.canPinMessages)) &&
      row("pin", "pin", m.pinned || m.raw?.pinned ? "Unpin" : "Pin"),
    telegram && m.mine && row("tg-detail-receipts", "check-check", "Read receipts"),
    telegram &&
      Object.keys(m.emojiCounts || {}).length > 0 &&
      row("tg-detail-reactors", "heart", "Reactions"),
    telegram && m.savedReactions && row("tg-detail-tags", "bookmark", "Message tags"),
  ].filter(Boolean);
  return keyedContent(
    "menu:" + m.id,
    <div class="actions menu live-message-menu message-options">
      <div class="quick-reactions">
        {list(quickEmoji, (e) => (
          <button
            type="button"
            data-action="reaction"
            data-value={JSON.stringify([m.id, e])}
            aria-label={"React " + e}
            aria-pressed={String(!!m.myEmoji?.includes(e))}
          >
            {e}
          </button>
        ))}
        {tool("plus", "More reactions", "open-reactions", m.id)}
      </div>
      {!m.service && canSend && row("reply", "reply", "Reply")}
      {!telegram && thread}
      {canEditMessage(m, chat) && row("edit", "pencil", "Edit")}
      {(m.text || m.richMessage) && row("copy-message", "copy", "Copy text")}
      {!telegram &&
        !m.delivery &&
        row("copy-message-link", "link", isRocketThreadRoot ? "Copy thread link" : "Copy link")}
      {telegram && row("forward", "forward", "Forward")}
      {row("star", "bookmark", m.starred ? "Remove from saved" : "Save message")}
      {extra.length > 0 && (
        <details class="message-extra">
          <summary>
            {icon("ellipsis")}
            More actions
            {icon("chevron-right")}
          </summary>
          {extra}
        </details>
      )}
      {(telegram ? !m.service && (options?.self || options?.everyone) : m.mine) &&
        row("delete-confirm", "trash-2", "Delete", "menu-danger")}
    </div>,
  );
}
