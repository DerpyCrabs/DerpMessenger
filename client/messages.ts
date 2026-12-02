import {safeLink} from "./ui/safe-link";
export {safeLink} from "./ui/safe-link";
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
import { renderInlineMarkdown, renderMarkdown, type MentionRenderer } from "./markdown";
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
function linked(h: any, text: string, renderMention?: MentionRenderer<any>) {
  return renderInlineMarkdown(h, text, 0, renderMention);
}
function richText(h: any, text: string, trailing?: any, renderMention?: MentionRenderer<any>) {
  return renderMarkdown(h, text, trailing, renderMention);
}
function isRedundantMediaAttachment(a: any, m: Message) {
  if (!a || typeof a !== "object" || !m.attachment) return false;
  if (a.text || a.author_name || (Array.isArray(a.fields) && a.fields.length > 0)) return false;
  const sameLink = Boolean(a.title_link && a.title_link === m.attachment);
  const sameName = Boolean(a.title && m.fileName && a.title === m.fileName);
  return sameLink || sameName;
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
    return Boolean(a?.text || a?.title || a?.description || a?.fields?.length);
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

const rocketNamesByUser = new Map<string, string>();
const cachedReactionPeople = new Map<string, { people: ReactionPerson[]; fetchedAt: number }>();
const cachedRocketUsers = new Map<string, { profile: RocketUserProfile; fetchedAt: number }>();

export function rememberRocketName(username: string, displayName: string) {
  const key = username.trim().toLowerCase();
  const cleanName = displayName.trim();
  if (!key || !cleanName) return;
  rocketNamesByUser.delete(key);
  rocketNamesByUser.set(key, cleanName);
  if (rocketNamesByUser.size > 1000) {
    rocketNamesByUser.delete(rocketNamesByUser.keys().next().value!);
  }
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

function providerDocument(h: any, m: Message, videoConfMeta?: any, renderMention?: MentionRenderer<any>) {
  const raw = m.raw || {};
  const attachments = Array.isArray(raw.attachments) ? raw.attachments : [];
  const blocks = Array.isArray(raw.blocks) ? raw.blocks : [];
  return [
    ...attachments.map((a: any) => {
      if (isRedundantMediaAttachment(a, m)) {
        return a.description && a.description !== m.text
          ? h.div.class("bubble-caption").children(richText(h, a.description, undefined, renderMention))
          : false;
      }
      const url = safeLink(a.title_link || a.author_link);
      return (
        (a.text || a.title || a.description || a.fields?.length) &&
        h.blockquote.children(
          a.author_name && h.small.children(a.author_name),
          a.title &&
            (url
              ? h.a
                  .attr("href", url)
                  .attr("target", "_blank")
                  .attr("rel", "noopener noreferrer")
                  .children(a.title)
              : h.strong.children(a.title)),
          a.text && h.p.children(...linked(h, a.text, renderMention)),
          a.description && h.p.children(a.description),
          ...(Array.isArray(a.fields) ? a.fields : []).map((f: any) =>
            h.p.children(h.strong.children(f.title), " ", f.value),
          ),
        )
      );
    }),
    ...rocketBlocks(h, blocks, m.id, undefined, icon, videoConfMeta),
  ];
}
function isOutgoingRead(m: Message, chat?: Chat) {
  if (chat?.readOutboxMaxId !== undefined) {
    const id = Number(m.id);
    return Number.isFinite(id) && id > 0 && id <= chat.readOutboxMaxId;
  }
  if (typeof m.raw?.unread === "boolean") {
    return !m.raw.unread;
  }
  return false;
}
function hasBubbleMeta(m: Message) {
  return Boolean(m.mine || m.pinned || m.raw?.pinned);
}
function metaBadge(h: any, m: Message, chat?: Chat, cls = "bubble-meta") {
  if (!hasBubbleMeta(m)) return false;
  const pending = m.delivery === "queued" || m.delivery === "sending";
  const read = m.mine && !m.delivery && isOutgoingRead(m, chat);
  return h.span.class(cls).children(
    (m.pinned || m.raw?.pinned) && icon(h, "pin").attr("title", "Pinned"),
    m.mine &&
      (pending
        ? h.span
            .class("read-ticks pending")
            .attr("role", "status")
            .attr("aria-label", m.delivery === "sending" ? "Sending" : "Queued")
            .attr("title", m.delivery === "sending" ? "Sending…" : "Queued")
            .children(icon(h, "loader-circle").class("icon delivery-spinner"))
        : !m.delivery &&
          h.span
            .class(read ? "read-ticks read" : "read-ticks sent")
            .attr("aria-label", read ? "Read" : "Sent")
            .attr("title", read ? "Read" : "Sent")
            .children(icon(h, read ? "check-check" : "check"))),
  );
}
const observedMediaDims = new Map<string, { width: number; height: number }>();
export function rememberMediaDims(url: string, width: number, height: number) {
  if (!url || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
  observedMediaDims.delete(url);
  observedMediaDims.set(url, { width, height });
  if (observedMediaDims.size > 1000) {
    observedMediaDims.delete(observedMediaDims.keys().next().value!);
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
function formatShortDuration(seconds?: number): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}
function extractRichText(node: any): string {
  if (!node || typeof node !== "object") return "";
  if (typeof node.text === "string") return node.text;
  if (node.kind === "customEmoji" && typeof node.alt === "string") return node.alt;
  if (node.kind === "math" && typeof node.source === "string") return node.source;
  if (Array.isArray(node.children)) return node.children.map(extractRichText).join("");
  if (node.child) return extractRichText(node.child);
  return "";
}
function richMessageSnippet(doc?: Message["richMessage"]): string {
  if (!doc?.blocks?.length) return "";
  for (const b of doc.blocks as any[]) {
    if (!b || typeof b !== "object") continue;
    const text =
      (b.text ? extractRichText(b.text) : "") ||
      (b.title ? extractRichText(b.title) : "") ||
      (b.caption?.text ? extractRichText(b.caption.text) : "") ||
      (b.caption ? extractRichText(b.caption) : "");
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean) return clean;
  }
  return "";
}
export function messagePreview(m?: Message, album?: readonly Message[]): string {
  if (!m) return "";
  const text = m.text?.replace(/\s+/g, " ").trim();
  if (text) return text;
  const albumCaption = album?.find((p) => p.text?.trim())?.text.replace(/\s+/g, " ").trim();
  if (albumCaption) return albumCaption;
  if (m.service?.text?.trim()) return m.service.text.trim();
  if (m.poll?.question) return `${m.poll.quiz ? "Quiz" : "Poll"}: ${m.poll.question}`;
  if (m.contact) {
    const who = [m.contact.firstName, m.contact.lastName].filter(Boolean).join(" ").trim();
    return who ? `Contact: ${who}` : "Contact";
  }
  if (album && album.length > 1) {
    const kinds = new Set(album.map((p) => (p.media?.kind || p.kind || "").toLowerCase()));
    if (kinds.size === 1) {
      const only = Array.from(kinds)[0];
      if (only === "photo" || only === "image") return `${album.length} photos`;
      if (only === "video") return `${album.length} videos`;
      if (only === "file") return `${album.length} files`;
    }
    return `Album (${album.length})`;
  }
  const mediaKind = (m.media?.kind || m.kind || "").toLowerCase();
  const dur = formatShortDuration(m.media?.duration);
  switch (mediaKind) {
    case "photo":
    case "image":
      return "Photo";
    case "video":
      return ["Video", dur].filter(Boolean).join(" · ");
    case "round-video":
    case "round":
      return ["Video message", dur].filter(Boolean).join(" · ");
    case "voice":
      return ["Voice message", dur].filter(Boolean).join(" · ");
    case "audio":
      return [m.media?.name || m.fileName || "Audio", dur].filter(Boolean).join(" · ");
    case "animation":
      return "GIF";
    case "sticker":
      return "Sticker";
    case "file":
    case "document":
      return m.media?.name || m.fileName || "File";
  }
  if (m.linkPreview) {
    return m.linkPreview.title || m.linkPreview.siteName || m.linkPreview.url || "Link";
  }
  const richSnippet = richMessageSnippet(m.richMessage);
  if (richSnippet) return richSnippet;
  if (m.attachment) return m.fileName || "Attachment";
  return "";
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
export function messageBody(
  h: any,
  m: Message,
  telegramMedia?: TelegramMedia,
  scope = "chat",
  album?: Message[],
  inlineMeta?: { placed: boolean; render: () => any },
  chat?: Chat,
) {
  const url = safeLink(m.attachment);
  const name =
    m.fileName || (typeof m.raw?.file?.name === "string" ? m.raw.file.name : "Attachment");
  const kind = m.kind.toLowerCase();
  const photo = kind === "sticker" || isVisualPhoto(m);
  let media = album ? albumGrid(h, album) : telegramMedia?.body(h, m, scope);
  if (url && !media) {
    if (kind === "sticker" && (m.media?.mimeType?.includes("tgsticker") || /\.tgs$/i.test(name)))
      media = TgsPlayer(h, { key: m.id, props: { source: url, label: name } });
    else if (kind === "sticker" && m.media?.mimeType?.startsWith("video/"))
      media = h.video
        .class("video-sticker")
        .attr("src", url)
        .attr("muted", "")
        .attr("loop", "")
        .attr("playsinline", "")
        .attr("controls", "");
    else if (photo) {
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
        .attr("loading", "lazy")
        .attr("decoding", "async")
        .attr("alt", name);
      if (dims) {
        img = img.attr("width", String(dims.width)).attr("height", String(dims.height));
      }
      let btn = button(h, "", "image", m.id, pictureCls).attr("aria-label", "Open " + name);
      if (picStyle) btn = btn.attr("style", picStyle);
      media = btn.children(img);
    } else if (["audio", "voice"].includes(kind))
      media = h.audio.attr("controls", "").attr("preload", "none").attr("src", url);
    else if (["video", "round", "animation"].includes(kind)) {
      const dims =
        m.media?.width && m.media?.height
          ? { width: m.media.width, height: m.media.height }
          : observedMediaDims.get(url);
      const box = dims ? fitMediaBox(dims.width, dims.height, 400, 360, 240) : { width: 360, height: 202 };
      let vid = h.video
        .attr("controls", "")
        .attr("preload", "metadata")
        .attr("playsinline", "")
        .attr("src", url);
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
  const displayText =
    hasVideoConfBlock && /^conference call$/i.test((m.text || "").trim()) ? "" : m.text;
  const captionNode =
    displayText &&
    (m.formats?.length
      ? formatted(h, displayText, m.formats, trailingTextMeta)
      : richText(h, displayText, trailingTextMeta, mentionRenderer));
  return h.div.class("real-message-content").children(
    m.service?.text && m.service.text !== m.text && h.p.children(m.service.text),
    m.forwardedFrom && h.small.class("forwarded-label").children("Forwarded from " + m.forwardedFrom.name),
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
      .map((part) =>
        h.div
          .key(part.id)
          .class("bubble-caption")
          .children(
            part.formats?.length ? formatted(h, part.text, part.formats) : richText(h, part.text),
          ),
      ) || []),
    ...providerDocument(h, m, videoConfMeta, mentionRenderer),
    !m.text &&
      !media &&
      !m.service?.text &&
      !m.widget &&
      !m.richMessage &&
      !m.poll &&
      !m.contact &&
      !m.linkPreview &&
      !m.raw?.attachments?.length &&
      !m.raw?.blocks?.length &&
      h.small.children(system ? String(m.raw?.t).replaceAll("_", " ") : m.fileName || kind),
  );
}
export const quickEmoji = ["👍", "❤️", "😂", "🎉", "🔥", "👀"];
export function canEditMessage(message: Message, chat?: Chat) {
  if (message.delivery) return false;
  if (chat?.source !== "Telegram") return message.mine;
  const editable = message.editableContent ?? (!message.service && !message.forwardedFrom &&
    !message.poll && !message.contact && !["voice", "round-video", "sticker"].includes(message.kind));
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
  const tone = (m.author.charCodeAt(0) || 0) % 4;
  const reactions = Object.entries(m.emojiCounts || {});
  const threadCount = scope === "chat" ? m.comments?.count || m.raw?.tcount || 0 : 0;
  const hasReactions = reactions.length > 0;
  const hasFailedDelivery = Boolean(m.delivery === "failed" && m.requestId);
  const showMeta = hasBubbleMeta(m);
  const inlineMeta =
    showMeta && !hasReactions && !hasFailedDelivery
      ? { placed: false, render: () => metaBadge(h, m, chat, "inline-meta") }
      : undefined;
  const isMediaBubble = Boolean(
    (album && !album.every((p) => p.kind === "file")) ||
      (!album && safeLink(m.attachment) && !m.linkPreview && (isVisualPhoto(m) || isVisualVideo(m))),
  );
  const rowClass = [
    "message",
    m.mine ? "outgoing" : "incoming",
    grouped ? "grouped" : "group-start",
    grouped && groupedNext ? "group-mid" : "",
    !groupedNext ? "group-end" : "",
    isMediaBubble ? "media-message" : "",
    isMediaBubble && !m.text && !hasReactions && !hasFailedDelivery ? "media-only" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const content = messageBody(h, m, telegramMedia, scope, album, inlineMeta, chat);
  const needsBottomRow = hasReactions || hasFailedDelivery || (showMeta && !inlineMeta?.placed);
  const quoteThumb = parent ? replyQuoteThumb(parent, parentAlbum) : undefined;
  const quoteText =
    m.replyQuote || (parent ? messagePreview(parent, parentAlbum) : "") || "Replied message";
  return h.article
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
                const pill = button(
                  h,
                  displayReaction(emoji) + " " + count,
                  "reaction",
                  JSON.stringify([m.id, emoji]),
                  "reaction-pill",
                )
                  .attr("aria-pressed", String(mine))
                  .attr(
                    "data-reactors-key",
                    telegram ? JSON.stringify([chat?.id || m.chatId, m.id, emoji]) : undefined,
                  );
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
                          .children(`${displayReaction(emoji)} ${count}`),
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
      !m.delivery
        ? h.span.class("message-hover-actions").children(
            !m.service &&
              chat?.permissions?.canSendMessages !== false &&
              (telegram || scope === "chat") &&
              tool(
                h,
                "reply",
                telegram ? "Reply" : "Reply in thread",
                telegram ? "reply" : "thread",
                m.id,
                "message-more message-reply-btn",
              ),
            tool(h, "ellipsis", "Message actions", "message-menu", m.id, "message-more"),
            h.time
              .class("message-hover-time")
              .attr("datetime", new Date(m.timestamp).toISOString())
              .attr("title", fullDateTime.format(m.timestamp))
              .children(time.format(m.timestamp)),
          )
        : h.span
            .class("message-hover-actions message-more-placeholder")
            .attr("aria-hidden", "true"),
    );
}

function messageMenu(h:any,m:Message,telegram:boolean,scope:string,chat?: Chat){
  const options = chat?.deletion?.[m.mine ? "own" : "incoming"];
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
                telegram && button(h, "", "reply", m.id).children(icon(h, "reply"), "Reply"),
                scope === "chat" &&
                  button(h, "", "thread", m.id).children(icon(h, "reply"), "Reply in thread"),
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
