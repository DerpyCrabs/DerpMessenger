import { UiSchema, type View } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { albumRows } from "../telegram-media/albums";
import { keyboard, latestKeyboard } from "../bot";
import { initials, messageRow, telegramAvatar } from "../messages";
import { button, icon, tool, type ViewHelper } from "../ui/controls";
import type { Chat, Message } from "../types";

const shortDateFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  year: "numeric",
});
const shortDateCache = new Map<string, string>();

export const formatShortDate = (ms: number): string => {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return "";
  const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  let formatted = shortDateCache.get(key);
  if (formatted === undefined) {
    formatted = shortDateFormatter.format(d);
    if (shortDateCache.size >= 400) {
      shortDateCache.delete(shortDateCache.keys().next().value!);
    }
    shortDateCache.set(key, formatted);
  }
  return formatted;
};

// ---------------------------------------------------------------------------
// ConversationHeader (@effect/ui component)
// ---------------------------------------------------------------------------

const HeaderMsg = UiSchema.TaggedEnum({
  OpenList: {},
  OpenTopics: {},
  OpenThreads: {},
  ToggleSearch: {},
  OpenDetails: {},
});

export const HeaderEvents = UiSchema.TaggedEnum({
  OpenList: {},
  OpenTopics: {},
  OpenThreads: {},
  ToggleSearch: {},
  OpenDetails: {},
});

export const ConversationHeader = Html.component({
  name: "WorkspaceConversationHeader",
  props: Schema.Struct({
    hasChat: Schema.Boolean,
    chatName: Schema.String,
    chatAvatar: Schema.String,
    source: Schema.Literals(["", "Telegram", "Rocket.Chat"]),
    subtitle: Schema.String,
    typingStatus: Schema.String,
    isForum: Schema.Boolean,
    topicsEnabled: Schema.Boolean,
    topicTitle: Schema.String,
    threadsOpen: Schema.optionalKey(Schema.Boolean),
    unreadThreadsCount: Schema.optionalKey(Schema.Number),
    searchOpen: Schema.Boolean,
    detailsOpen: Schema.Boolean,
  }),
  model: Schema.Struct({}),
  message: HeaderMsg,
  events: HeaderEvents,
}).make({
  init: () => ({}),
  update: ($, msg) =>
    HeaderMsg.match(msg, {
      OpenList: () => $.emit(HeaderEvents.OpenList()),
      OpenTopics: () => $.emit(HeaderEvents.OpenTopics()),
      OpenThreads: () => $.emit(HeaderEvents.OpenThreads()),
      ToggleSearch: () => $.emit(HeaderEvents.ToggleSearch()),
      OpenDetails: () => $.emit(HeaderEvents.OpenDetails()),
    }),
  view: (h) => {
    const p = h.props;
    const tone = Array.from(p.chatName).reduce((n, v) => n + v.charCodeAt(0), 0) % 4;
    const heading = p.topicsEnabled
      ? p.topicTitle || "All messages"
      : p.chatName || "DerpMessenger";
    return h.header.class("top").children(
      h.button
        .attr("type", "button")
        .class("tool mobile")
        .attr("data-action", "list")
        .attr("data-eui-action", "1")
        .attr("aria-label", "Chat list")
        .attr("title", "Chat list")
        .on("click", HeaderMsg.OpenList())
        .children(icon(h, "panel-left-open")),
      h.div.class("chat-title").children(
        p.hasChat &&
          h.span
            .class("top-avatar tone" + tone)
            .attr("aria-hidden", "true")
            .children(initials(p.chatName), telegramAvatar(h, p.chatAvatar || undefined)),
        h.div.class("chat-title-copy").children(
          h.div.class("chat-title-line").children(
            h.h2.children(heading),
            p.hasChat &&
              p.source &&
              h.span
                .class("source-tag " + (p.source === "Telegram" ? "telegram" : "rocket"))
                .children(p.source),
          ),
          p.hasChat &&
            (p.typingStatus
              ? h.small.class("typing-indicator").attr("role", "status").children(p.typingStatus)
              : h.small.class("chat-subtitle").children(p.subtitle)),
        ),
      ),
      p.isForum &&
        !p.topicsEnabled &&
        h.button
          .attr("type", "button")
          .class("tool ")
          .attr("data-action", "topics-open")
          .attr("data-eui-action", "1")
          .attr("aria-label", "Forum topics")
          .attr("title", "Forum topics")
          .on("click", HeaderMsg.OpenTopics())
          .children(icon(h, "hash")),
      p.hasChat &&
        p.source === "Rocket.Chat" &&
        h.button
          .attr("type", "button")
          .class("tool " + ((p.unreadThreadsCount ?? 0) > 0 ? "has-badge" : ""))
          .attr("data-action", "panel")
          .attr("data-value", "threads")
          .attr("data-eui-action", "1")
          .attr("aria-label", "Threads")
          .attr("title", "Threads")
          .attr("aria-expanded", String(Boolean(p.threadsOpen)))
          .on("click", HeaderMsg.OpenThreads())
          .children(
            icon(h, "messages-square"),
            (p.unreadThreadsCount ?? 0) > 0 &&
              h.span.class("tool-badge").children(String(p.unreadThreadsCount)),
          ),
      p.hasChat &&
        h.button
          .attr("type", "button")
          .class("tool ")
          .attr("data-action", "open-shared-media")
          .attr("aria-label", "Shared media")
          .attr("title", "Shared media")
          .children(icon(h, "images")),
      p.hasChat &&
        h.button
          .attr("type", "button")
          .class("tool ")
          .attr("data-action", "search")
          .attr("data-eui-action", "1")
          .attr("aria-label", "Search messages")
          .attr("title", "Search messages")
          .attr("aria-expanded", String(p.searchOpen))
          .attr("aria-controls", "sidebar-pane")
          .on("click", HeaderMsg.ToggleSearch())
          .children(icon(h, "search")),
      p.hasChat &&
        h.button
          .attr("type", "button")
          .class("tool ")
          .attr("data-action", "panel")
          .attr("data-value", "details")
          .attr("data-eui-action", "1")
          .attr("aria-label", "Chat details")
          .attr("title", "Chat details")
          .attr("aria-expanded", String(p.detailsOpen))
          .on("click", HeaderMsg.OpenDetails())
          .children(icon(h, "info")),
    );
  },
});

// ---------------------------------------------------------------------------
// Timeline renderer
// ---------------------------------------------------------------------------

export interface TimelineRenderParams {
  readonly rows: Message[];
  readonly scope: string;
  readonly chat?: Chat;
  readonly allChats: readonly Chat[];
  readonly pinnedMessages?: readonly Message[];
  readonly activeMenuId: string;
  readonly telegramMedia?: unknown;
  readonly renderKeyFor?: (id: string) => string;
  readonly expandedDeleted?: ReadonlySet<string>;
}

export function renderTimeline<Msg>(
  h: ViewHelper<Msg>,
  params: TimelineRenderParams,
): ReadonlyArray<View.Content<Msg, never>> {
  let rows = params.rows;
  const chat = params.chat;
  if (chat?.source === "Telegram" && rows.some((m) => m.author === m.senderId)) {
    const peers = new Map(
      params.allChats.filter((c) => c.accountId === chat.accountId).map((c) => [c.id, c]),
    );
    const names = new Map(
      rows.filter((m) => m.senderId && m.author !== m.senderId).map((m) => [m.senderId, m.author]),
    );
    rows = rows.map((m) => {
      if (!m.senderId || m.author !== m.senderId) return m;
      const peer = peers.get(chat.accountId + ":" + m.senderId);
      return {
        ...m,
        author: names.get(m.senderId) || peer?.name || "Unknown sender",
        avatar: m.avatar || peer?.avatar,
      };
    });
  }
  if (chat?.source === "Telegram" && params.pinnedMessages) {
    const ids = new Set(params.pinnedMessages.map((pin) => pin.id));
    rows = rows.map((message) =>
      Boolean(message.pinned) === ids.has(message.id)
        ? message
        : { ...message, pinned: ids.has(message.id) },
    );
  }
  const parents = new Map(rows.map((m) => [m.id, m]));
  const groups = chat?.source === "Telegram" ? albumRows(rows) : rows.map((m) => [m]);
  const albumById = new Map<string, Message[]>();
  for (const parts of groups) {
    if (parts.length > 1) {
      for (const part of parts) albumById.set(part.id, parts);
    }
  }
  let prevDateLabel = "";
  return groups.flatMap((parts, i) => {
    const m = parts[0]!;
    const previous = groups[i - 1]?.at(-1);
    const next = groups[i + 1]?.[0];
    const dateLabel = formatShortDate(m.timestamp);
    const showDate = !previous || dateLabel !== prevDateLabel;
    prevDateLabel = dateLabel;
    return [
      showDate && h.div.key("date:" + dateLabel).class("date").children(h.span.children(dateLabel)),
      messageRow(
        h,
        m,
        previous,
        params.activeMenuId,
        params.scope,
        chat?.source === "Telegram",
        m.parent ? parents.get(m.parent) : undefined,
        chat?.source === "Telegram" ? (params.telegramMedia as never) : undefined,
        parts.length > 1 ? parts : undefined,
        chat,
        next,
        params.renderKeyFor?.(m.id),
        m.parent ? albumById.get(m.parent) : undefined,
        Boolean(params.expandedDeleted?.has(`${chat?.id || m.chatId}:${m.id}`)),
      ),
    ];
  });
}

// ---------------------------------------------------------------------------
// Composer renderer
// ---------------------------------------------------------------------------

export type StagedSendMode = "media" | "file";

export function isMediaCapableFile(file: File): boolean {
  return /^(image|video)\//i.test(file.type);
}

export function reorderStagedFiles<T>(
  items: readonly T[],
  fromIndex: number,
  toIndex: number,
  side: "before" | "after" = "before",
): T[] {
  if (
    fromIndex < 0 ||
    fromIndex >= items.length ||
    toIndex < 0 ||
    toIndex >= items.length ||
    fromIndex === toIndex
  ) {
    return [...items];
  }
  const copy = [...items];
  const [moved] = copy.splice(fromIndex, 1);
  let target = toIndex;
  if (fromIndex < toIndex) target--;
  if (side === "after") target++;
  target = Math.max(0, Math.min(copy.length, target));
  copy.splice(target, 0, moved!);
  return copy;
}

export interface EditingMediaInfo {
  readonly kind: string;
  readonly name?: string;
  readonly thumbUrl?: string;
  readonly replaceable: boolean;
}

export interface ComposerRenderParams {
  readonly scope?: "main" | "thread";
  readonly draftKey: string;
  readonly text: string;
  readonly panel: string;
  readonly historyMessages: readonly Message[];
  readonly hiddenKeyboard: string;
  readonly replying: string;
  readonly replyPreview: string;
  readonly editing: string;
  readonly editingMedia?: EditingMediaInfo;
  readonly editAlbum?: readonly (EditingMediaInfo & { id: string; selected: boolean })[];
  readonly emojiOpen: boolean;
  readonly emojiView: unknown;
  readonly stagedFiles: readonly File[];
  readonly stagedFileModes?: ReadonlyMap<File, StagedSendMode>;
  readonly supportsMediaToggle?: boolean;
  readonly uploadPercent?: number;
  readonly uploadLabel?: string;
  readonly uploadIndeterminate?: boolean;
  readonly uploadingFiles?: ReadonlySet<File>;
  readonly recordingKind?: "voice" | "round-video";
  readonly recordingStarted?: number;
  readonly recordingStopping?: boolean;
  readonly voice?: File;
  readonly canDictate?: boolean;
  readonly transcribing?: boolean;
  readonly dictationError?: string;
  readonly canRecordVideo?: boolean;
  readonly recordingActive: boolean;
  readonly mentionsView: unknown;
  readonly mentionsListId?: string;
  readonly mentionsSelectedId?: string;
  readonly busy: boolean;
  readonly canRecord: boolean;
  readonly readOnly?: boolean;
}

const filePreviewUrls = new Map<File, string>();
export function previewUrlFor(file: File): string | undefined {
  if (typeof URL === "undefined" || typeof URL.createObjectURL !== "function") return undefined;
  let url = filePreviewUrls.get(file);
  if (!url) {
    try {
      url = URL.createObjectURL(file);
      filePreviewUrls.set(file, url);
    } catch {
      return undefined;
    }
  }
  return url;
}
export function revokeFilePreviewUrl(file: File): void {
  const url = filePreviewUrls.get(file);
  if (!url) return;
  filePreviewUrls.delete(file);
  if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
    try {
      URL.revokeObjectURL(url);
    } catch {}
  }
}
export function revokeAllFilePreviewUrls(): void {
  for (const url of filePreviewUrls.values()) {
    if (typeof URL !== "undefined" && typeof URL.revokeObjectURL === "function") {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }
  }
  filePreviewUrls.clear();
}
function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return bytes + " B";
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(bytes < 10 * 1024 ? 1 : 0) + " KB";
  return (bytes / (1024 * 1024)).toFixed(1) + " MB";
}

function fileExtLabel(name: string) {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot >= name.length - 1) return "FILE";
  const ext = name.slice(dot + 1).replace(/[^a-z0-9]/gi, "").toUpperCase();
  return ext.slice(0, 5) || "FILE";
}

export function recordingTime(started: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

export function renderComposer<Msg>(
  h: ViewHelper<Msg>,
  p: ComposerRenderParams,
): View.Content<Msg, never> {
  const scope = p.scope ?? (p.panel === "thread" ? "thread" : "main");
  if (p.readOnly && !p.editing) {
    return h.div
      .key("composer-readonly:" + scope)
      .class("composer composer-readonly")
      .attr("data-composer-scope", scope)
      .attr("role", "status")
      .children(icon(h, "lock-keyhole"), h.span.children("You cannot send messages in this chat"));
  }
  const keys = scope === "thread" ? undefined : latestKeyboard([...p.historyMessages]);
  const hasFiles = p.stagedFiles.length > 0;
  const uploading = p.uploadPercent !== undefined;
  const totalBytes = p.stagedFiles.reduce((sum, f) => sum + (f.size || 0), 0);
  const mediaCapableFiles = p.stagedFiles.filter(isMediaCapableFile);
  const effectiveMode = (file: File): StagedSendMode =>
    p.stagedFileModes?.get(file) ?? (isMediaCapableFile(file) ? "media" : "file");
  const allMediaAsMedia =
    mediaCapableFiles.length > 0 && mediaCapableFiles.every((f) => effectiveMode(f) === "media");
  const allMediaAsFile =
    mediaCapableFiles.length > 0 && mediaCapableFiles.every((f) => effectiveMode(f) === "file");
  const showModeToggle = Boolean(p.supportsMediaToggle && mediaCapableFiles.length > 0);
  const showOrder = p.stagedFiles.length > 1;
  const editingHasMedia = Boolean(p.editing && p.editingMedia);
  const canReplaceEditMedia = Boolean(p.editing && p.editingMedia?.replaceable);
  const sendDisabled = p.transcribing || p.recordingActive || (!p.text.trim() && !hasFiles && !editingHasMedia);
  const showMic = !p.editing && !hasFiles && p.canRecord && !p.text.trim();
  const recording = !!p.recordingStarted && !p.recordingStopping;
  const singleKindWord =
    p.stagedFiles.length === 1
      ? isMediaCapableFile(p.stagedFiles[0]!) && effectiveMode(p.stagedFiles[0]!) === "media"
        ? p.stagedFiles[0]!.type.startsWith("video/")
          ? "video"
          : "photo"
        : "file"
      : "";
  const countLabel =
    p.stagedFiles.length === 1
      ? p.editing
        ? `Replacing ${singleKindWord}`
        : `1 ${singleKindWord}`
      : `${p.stagedFiles.length} attachments`;
  const selectedIndex = p.editAlbum?.findIndex((part) => part.selected) ?? -1;
  const selectedKind = p.editAlbum?.[selectedIndex]?.kind;
  const mediaLabel = selectedKind === "photo" || selectedKind === "image" ? "Photo"
    : selectedKind === "video" ? "Video" : "File";
  const replaceLabel = selectedIndex >= 0 ? mediaLabel.toLowerCase() + " " + (selectedIndex + 1) : "media";
  const editKindLabel = (() => {
    if (p.editAlbum) return "Edit album";
    const k = p.editingMedia?.kind?.toLowerCase() ?? "";
    if (k === "photo" || k === "image") return "Edit photo";
    if (k === "video") return "Edit video";
    if (k === "animation") return "Edit GIF";
    if (k === "audio") return "Edit audio";
    if (k === "file" || k === "document") {
      return p.editingMedia?.name ? `Edit file · ${p.editingMedia.name}` : "Edit file";
    }
    return editingHasMedia ? "Edit media" : "Edit message";
  })();
  return h.form
    .key("composer:" + scope)
    .class(p.recordingActive ? "composer capturing" : "composer")
    .attr("data-form", "message")
    .attr("data-composer-scope", scope)
    .children(
      keys && keys.id !== p.hiddenKeyboard && keyboard(h, keys),
      p.replying &&
        !p.editing &&
        h.div
          .class("reply")
          .children(
            icon(h, "reply"),
            h.span.class("reply-text").children(p.replyPreview || "Reply"),
            tool(h, "x", "Cancel reply", "cancel-reply"),
          ),
      p.editing &&
        h.div
          .class("reply" + (canReplaceEditMedia ? " edit-media-banner" : ""))
          .children(
            icon(h, "pencil"),
            !p.editAlbum && p.editingMedia?.thumbUrl &&
              h.img
                .class("edit-media-thumb")
                .attr("src", p.editingMedia.thumbUrl)
                .attr("alt", ""),
            h.span.class("reply-text").children(editKindLabel),
            canReplaceEditMedia &&
              !uploading &&
              h.button
                .attr("type", "button")
                .class("edit-replace-btn")
                .attr("data-action", "replace-edit-media")
                .attr("title", "Choose a new file, or paste / drop media here")
                .children(
                  icon(h, "images"),
                  h.span.children((hasFiles ? "Change " : "Replace ") + replaceLabel),
                ),
            tool(h, "x", "Cancel edit", "cancel-edit"),
          ),
      p.editing && p.editAlbum && h.div.class("edit-album").children(
        h.div.class("edit-album-items").children(...p.editAlbum.map((part, i) => h.button
          .key(part.id)
          .attr("type", "button")
          .attr("data-action", "select-edit-media")
          .attr("data-value", part.id)
          .attr("aria-label", "Select " + (part.name || part.kind) + " for replacement")
          .attr("aria-pressed", String(part.selected))
          .attr("disabled", hasFiles || !part.replaceable ? "" : undefined)
          .children(
            part.thumbUrl ? h.img.attr("src", part.thumbUrl).attr("alt", "") : icon(h, "file-text"),
            h.span.children(String(i + 1)),
          ))),
        h.div.class("edit-album-guide").attr("aria-live", "polite").children(
          h.strong.children(mediaLabel + " " + (selectedIndex + 1) + " of " + p.editAlbum.length),
          h.small.children(hasFiles ? "Remove replacement to change selection" : "Select an attachment to replace it"),
        ),
      ),
      p.emojiOpen && (p.emojiView as View.Content<Msg, never>),
      !p.voice && p.stagedFiles.length > 0 &&
        h.div.class("composer-attach-dock").children(
          h.div.class("composer-attach-bar").children(
            h.div.class("composer-attach-summary").children(
              h.span.class("attach-count").children(countLabel),
              totalBytes > 0 && h.span.class("attach-size").children(formatBytes(totalBytes)),
              showOrder && !uploading && h.span.class("attach-hint").children("Drag to reorder"),
            ),
            h.div.class("composer-attach-controls").children(
              showModeToggle &&
                !uploading &&
                h.div
                  .class("attach-mode-switch")
                  .attr("role", "group")
                  .attr("aria-label", "Attachment send mode")
                  .children(
                    h.button
                      .attr("type", "button")
                      .class("attach-mode-btn" + (allMediaAsMedia ? " active" : ""))
                      .attr("data-action", "set-attach-mode")
                      .attr("data-value", "media")
                      .attr("aria-pressed", String(allMediaAsMedia))
                      .attr("title", "Send images/videos compressed as photo or video")
                      .children(icon(h, "images"), h.span.children("Media")),
                    h.button
                      .attr("type", "button")
                      .class("attach-mode-btn" + (allMediaAsFile ? " active" : ""))
                      .attr("data-action", "set-attach-mode")
                      .attr("data-value", "file")
                      .attr("aria-pressed", String(allMediaAsFile))
                      .attr("title", "Send without compression as original files")
                      .children(icon(h, "file-text"), h.span.children("File")),
                  ),
              !uploading &&
                !p.editing &&
                p.stagedFiles.length < 10 &&
                h.button
                  .attr("type", "button")
                  .class("attach-bar-btn")
                  .attr("data-action", "attach")
                  .attr("title", "Add more files")
                  .children(icon(h, "plus"), h.span.children("Add")),
              !uploading &&
                h.button
                  .attr("type", "button")
                  .class("attach-bar-btn danger")
                  .attr("data-action", "clear-files")
                  .attr("title", "Remove all attachments")
                  .children(icon(h, "trash-2")),
            ),
          ),
          h.div
            .class("composer-attachments")
            .attr("role", "list")
            .attr("aria-label", "Staged attachments")
            .children(
              ...p.stagedFiles.map((file, index) => {
                const isImg = file.type.startsWith("image/");
                const isVid = file.type.startsWith("video/");
                const sendMode = effectiveMode(file);
                const sendAsFile = sendMode === "file";
                const previewUrl = isImg || isVid ? previewUrlFor(file) : undefined;
                const sizeText = formatBytes(file.size);
                const activeFile = Boolean(
                  uploading && (!p.uploadingFiles || p.uploadingFiles.has(file)),
                );
                const pct = activeFile ? Math.max(0, Math.min(100, Math.round(p.uploadPercent!))) : 0;
                const thumbProgress = uploading
                  ? h.div
                      .class("composer-thumb-progress" + (activeFile ? " active" : " queued"))
                      .attr("role", "progressbar")
                      .attr(
                        "aria-label",
                        activeFile ? `Uploading ${file.name}` : `Waiting to upload ${file.name}`,
                      )
                      .attr("aria-valuemin", "0")
                      .attr("aria-valuemax", "100")
                      .attr("aria-valuenow", String(pct))
                      .children(
                        h.span
                          .class("composer-progress-ring")
                          .style({ "--progress": `${activeFile ? Math.max(pct, 6) : 0}%` })
                          .children(
                            tool(h, "x", "Cancel upload", "cancel-upload", "", "progress-cancel"),
                          ),
                      )
                  : false;

                if ((isImg || isVid) && previewUrl && !sendAsFile) {
                  return h.div
                    .key(`${index}:${file.name}:${file.size}:${file.lastModified}`)
                    .class(
                      "composer-attach-item composer-thumb" +
                        (isVid ? " composer-thumb-video" : "") +
                        (uploading ? " uploading" : ""),
                    )
                    .attr("role", "listitem")
                    .attr("draggable", String(!uploading))
                    .attr("data-attach-index", String(index))
                    .attr(
                      "title",
                      file.name +
                        (sizeText ? " · " + sizeText : "") +
                        (isImg ? " (click to crop/edit, drag to reorder)" : " (drag to reorder)"),
                    )
                    .children(
                      isImg
                        ? h.button
                            .attr("type", "button")
                            .class("composer-thumb-open")
                            .attr("data-action", "edit-image")
                            .attr("data-value", String(index))
                            .attr("aria-label", "Crop or edit " + file.name)
                            .children(h.img.attr("src", previewUrl).attr("alt", file.name))
                        : h.video
                            .attr("src", previewUrl)
                            .attr("muted", "")
                            .attr("playsinline", "")
                            .attr("preload", "metadata"),
                      showOrder &&
                        !uploading &&
                        h.span.class("composer-order-badge").children(String(index + 1)),
                      isVid &&
                        !uploading &&
                        h.span.class("composer-thumb-badge").children(icon(h, "play")),
                      !isVid &&
                        !uploading &&
                        sizeText &&
                        h.span.class("composer-thumb-size").children(sizeText),
                      thumbProgress,
                      !uploading &&
                        h.div.class("composer-thumb-actions").children(
                          isImg &&
                            tool(h, "crop", "Crop & edit image", "edit-image", String(index), "thumb-btn"),
                          p.supportsMediaToggle &&
                            tool(
                              h,
                              "file-text",
                              "Send as uncompressed file",
                              "toggle-file-mode",
                              String(index),
                              "thumb-btn",
                            ),
                          tool(h, "x", "Remove " + file.name, "unstage", String(index), "thumb-btn"),
                        ),
                    );
                }

                return h.div
                  .key(`${index}:${file.name}:${file.size}:${file.lastModified}`)
                  .class(
                    "composer-attach-item composer-file-chip" +
                      (previewUrl ? " has-media-preview" : "") +
                      (uploading ? " uploading" : ""),
                  )
                  .attr("role", "listitem")
                  .attr("draggable", String(!uploading))
                  .attr("data-attach-index", String(index))
                  .attr("title", file.name + (sizeText ? " · " + sizeText : ""))
                  .children(
                    showOrder &&
                      !uploading &&
                      h.span.class("composer-order-badge chip-order").children(String(index + 1)),
                    previewUrl
                      ? h.span.class("composer-file-preview").children(
                          isImg
                            ? h.img.attr("src", previewUrl).attr("alt", file.name)
                            : h.video
                                .attr("src", previewUrl)
                                .attr("muted", "")
                                .attr("playsinline", "")
                                .attr("preload", "metadata"),
                        )
                      : h.span.class("composer-file-icon").children(
                          icon(h, "file-text"),
                          h.span.class("composer-file-ext").children(fileExtLabel(file.name)),
                        ),
                    h.div.class("composer-file-meta").children(
                      h.strong.children(file.name),
                      h.div.class("composer-file-sub").children(
                        uploading
                          ? h.small.children(
                              activeFile
                                ? p.uploadLabel || `${pct}%`
                                : "Waiting…",
                            )
                          : sizeText && h.small.children(sizeText),
                        !uploading &&
                          (isImg || isVid) &&
                          p.supportsMediaToggle &&
                          h.span.class("composer-file-tag").children("FILE"),
                      ),
                    ),
                    !uploading
                      ? h.div.class("composer-chip-actions").children(
                          isImg &&
                            tool(
                              h,
                              "crop",
                              "Crop & edit image",
                              "edit-image",
                              String(index),
                              "chip-btn",
                            ),
                          (isImg || isVid) &&
                            p.supportsMediaToggle &&
                            tool(
                              h,
                              "images",
                              "Send as compressed photo/video",
                              "toggle-file-mode",
                              String(index),
                              "chip-btn",
                            ),
                          tool(h, "x", "Remove " + file.name, "unstage", String(index), "chip-btn"),
                        )
                      : tool(h, "x", "Cancel upload", "cancel-upload", "", "chip-btn"),
                    uploading &&
                      h.span
                        .class("composer-file-progress")
                        .attr("role", "progressbar")
                        .attr(
                          "aria-label",
                          activeFile ? `Uploading ${file.name}` : `Waiting to upload ${file.name}`,
                        )
                        .attr("aria-valuemin", "0")
                        .attr("aria-valuemax", "100")
                        .attr("aria-valuenow", String(pct))
                        .children(
                          h.span
                            .class(
                              "composer-file-progress-fill" +
                                (activeFile && p.uploadIndeterminate ? " indeterminate" : ""),
                            )
                            .style(
                              activeFile && p.uploadIndeterminate
                                ? {}
                                : { width: `${activeFile ? pct : 0}%` },
                            ),
                        ),
                  );
              }),
            ),
        ),
      p.voice && p.dictationError &&
        h.div.class("voice-error").attr("role", "alert").children(p.dictationError),
      p.voice && h.div.class("voice-preview").children(
        h.audio.attr("controls", "").attr("preload", "metadata").attr("aria-label", "Voice message preview")
          .attr("src", previewUrlFor(p.voice) || ""),
        p.transcribing
          ? h.span.class("voice-progress").attr("role", "status").children("Transcribing…")
          : p.canDictate && button(h, p.dictationError ? "Retry" : "To text", "voice-to-text", "", "voice-text"),
        p.transcribing
          ? tool(h, "x", "Cancel transcription", "cancel-dictation")
          : tool(h, "trash-2", "Discard voice message", "unstage", "0"),
      ),
      p.recordingActive && h.div.class("voice-capture").children(
        tool(h, "trash-2", "Discard recording", "cancel-recording"),
        h.span.class("record-dot").attr("aria-hidden", "true"),
        h.span.class("record-clock").children(p.recordingStarted ? recordingTime(p.recordingStarted) : ""),
        h.span.class("record-label").attr("role", "status").children(
          p.recordingStopping ? "Finishing…" : !p.recordingStarted ? "Waiting for permission…" : "Recording",
        ),
        recording && p.recordingKind === "voice" && p.canDictate &&
          button(h, "To text", "stop-recording", "text", "voice-text"),
        recording && tool(h, "square", "Stop and preview", "stop-recording", "preview")
          .attr("title", p.canDictate ? "Stop and preview (Ctrl+M)" : "Stop and preview")
          .attr("aria-keyshortcuts", "Control+M"),
        recording && tool(h, "send", p.recordingKind === "voice" ? "Send voice message" : "Send video message",
          "stop-recording", "send", "voice-send"),
      ),
      !p.editing && tool(h, "paperclip", "Attach file", "attach"),
      (p.editing
        ? h.input.attr("name", "attachment").attr("type", "file").attr("hidden", "")
        : h.input
            .attr("name", "attachment")
            .attr("type", "file")
            .attr("multiple", "")
            .attr("hidden", "")),
      p.mentionsView as View.Content<Msg, never>,
      h.textarea
        .key(p.draftKey)
        .attr("name", "message")
        .attr("aria-label", "Message")
        .attr("aria-autocomplete", "list")
        .attr("aria-controls", p.mentionsListId)
        .attr("aria-activedescendant", p.mentionsSelectedId)
        .attr(
          "placeholder",
          p.editing
            ? editingHasMedia
              ? "Edit caption…"
              : "Edit message…"
            : scope === "thread"
              ? "Reply in thread…"
              : "Message…",
        )
        .attr("rows", "1")
        .children(p.text),
      keys &&
        tool(
          h,
          "keyboard",
          keys.id === p.hiddenKeyboard ? "Show bot keyboard" : "Hide bot keyboard",
          "bot-toggle",
          keys.id,
        ),
      tool(h, "smile", "Emoji", "emoji"),
      showMic && p.canRecordVideo &&
        tool(h, "video", "Record video message", "start-recording", "round-video"),
      showMic && tool(h, "mic", "Record voice message", "start-recording", "voice", "composer-mic")
        .attr("aria-keyshortcuts", "Control+M")
        .attr("title", p.canDictate ? "Record voice message (Ctrl+M)" : "Record voice message")
        .key("composer-record"),
      !p.recordingActive && !showMic && (sendDisabled ? h.button.attr("disabled", "") : h.button)
            .key("composer-send")
            .attr("type", "submit")
            .attr("aria-label", p.editing ? "Save changes" : "Send")
            .children(p.editing ? "Save" : icon(h, "send")),
    );
}
