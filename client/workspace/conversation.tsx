import { keyedContent, type Content } from "../ui/component";
import { list } from "effectweb";
export { ConversationHeader } from "./header";
import { albumRows } from "../telegram-media/albums";
import { keyboard, latestKeyboard } from "../bot";
import { messageRow, observedImageSize, rememberMediaDims } from "../messages";
import { button, icon, tool } from "../ui/controls";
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

export interface TimelineRenderParams {
  readonly rows: Message[];
  readonly scope: string;
  readonly chat?: Chat;
  readonly allChats: readonly Chat[];
  readonly pinnedMessages?: readonly Message[];
  readonly activeMenuId: string;
  readonly telegramMedia?: import("../telegram-media").TelegramMedia;
  readonly renderKeyFor?: (id: string) => string;
  readonly expandedDeleted?: ReadonlySet<string>;
}

export function renderTimeline(params: TimelineRenderParams): ReadonlyArray<Content> {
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
  // A separator has its own identity so prepending a page doesn't remount
  // the message which used to start the day (including active media).
  const entries: { key: string; content: Content }[] = [];
  let previousDate: string | undefined;
  for (const [i, parts] of groups.entries()) {
    const m = parts[0]!;
    const date = formatShortDate(m.timestamp);
    const renderKey = params.renderKeyFor?.(m.id);
    const key = renderKey ?? m.id;
    if (date !== previousDate) {
      entries.push({
        key: "date:" + key,
        content: (
          <div class="date">
            <span>{date}</span>
          </div>
        ),
      });
      previousDate = date;
    }
    entries.push({
      key: "message:" + key,
      content: messageRow(
        m,
        groups[i - 1]?.at(-1),
        params.activeMenuId,
        params.scope,
        chat?.source === "Telegram",
        m.parent ? parents.get(m.parent) : undefined,
        chat?.source === "Telegram" ? params.telegramMedia : undefined,
        parts.length > 1 ? parts : undefined,
        chat,
        groups[i + 1]?.[0],
        renderKey,
        m.parent ? albumById.get(m.parent) : undefined,
        Boolean(params.expandedDeleted?.has(`${chat?.id || m.chatId}:${m.id}`)),
      ),
    });
  }
  return [
    list(
      entries,
      (entry) => entry.key,
      (entry) => entry.content,
    ),
  ];
}

// ---------------------------------------------------------------------------
// Composer renderer
// ---------------------------------------------------------------------------

export type StagedSendMode = "media" | "file";

export function isImageFile(file: File): boolean {
  if (/^image\//i.test(file.type)) return true;
  if (file.type && file.type !== "application/octet-stream") return false;
  return /\.(jpe?g|png|gif|webp|avif|bmp)$/i.test(file.name);
}

export function isVideoFile(file: File): boolean {
  if (/^video\//i.test(file.type)) return true;
  if (file.type && file.type !== "application/octet-stream") return false;
  return /\.(mp4|m4v|mov|webm|ogv|mkv|3gp)$/i.test(file.name);
}

export function isMediaCapableFile(file: File): boolean {
  return isImageFile(file) || isVideoFile(file);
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
  readonly emojiView: Content;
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
  readonly mentionsView: Content;
  readonly mentionsListId?: string;
  readonly mentionsSelectedId?: string;
  readonly busy: boolean;
  readonly canRecord: boolean;
  readonly readOnly?: boolean;
}

const filePreviewUrls = new Map<File, string>();
const fileMediaDimProbes = new WeakMap<
  File,
  Promise<{ width: number; height: number } | undefined>
>();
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
export function probeFileMediaDims(
  file: File,
): Promise<{ width: number; height: number } | undefined> {
  const url = previewUrlFor(file);
  if (!url) return Promise.resolve(undefined);
  const cached = observedImageSize(url);
  if (cached) return Promise.resolve(cached);
  const existing = fileMediaDimProbes.get(file);
  if (existing) return existing;
  const isImg = isImageFile(file);
  const isVid = !isImg && isVideoFile(file);
  if (!isImg && !isVid) return Promise.resolve(undefined);
  if (typeof createImageBitmap !== "function") return Promise.resolve(undefined);
  const record = (width: number, height: number) => {
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
      return undefined;
    }
    rememberMediaDims(url, width, height);
    return { width, height };
  };
  const promise = (async () => {
    if (isImg) {
      try {
        const bitmap = await createImageBitmap(file);
        const dims = record(bitmap.width, bitmap.height);
        bitmap.close?.();
        if (dims) return dims;
      } catch {}
      if (typeof Image !== "function") return undefined;
      return await new Promise<{ width: number; height: number } | undefined>((resolve) => {
        const img = new Image();
        const finish = (dims?: { width: number; height: number }) => {
          img.onload = null;
          img.onerror = null;
          resolve(dims);
        };
        img.onload = () => finish(record(img.naturalWidth, img.naturalHeight));
        img.onerror = () => finish(undefined);
        img.src = url;
      });
    }
    if (typeof document === "undefined") return undefined;
    return await new Promise<{ width: number; height: number } | undefined>((resolve) => {
      const video = document.createElement("video");
      video.preload = "metadata";
      video.muted = true;
      const finish = (dims?: { width: number; height: number }) => {
        video.onloadedmetadata = null;
        video.onerror = null;
        video.removeAttribute("src");
        video.load();
        resolve(dims);
      };
      video.onloadedmetadata = () => finish(record(video.videoWidth, video.videoHeight));
      video.onerror = () => finish(undefined);
      video.src = url;
    });
  })();
  fileMediaDimProbes.set(file, promise);
  return promise;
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
  const ext = name
    .slice(dot + 1)
    .replace(/[^a-z0-9]/gi, "")
    .toUpperCase();
  return ext.slice(0, 5) || "FILE";
}

export function recordingTime(started: number) {
  const seconds = Math.max(0, Math.floor((Date.now() - started) / 1000));
  return Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
}

const fileKeys = new WeakMap<File, string>();
function fileKey(file: File) {
  let key = fileKeys.get(file);
  if (!key) fileKeys.set(file, (key = crypto.randomUUID()));
  return key;
}

export function renderComposer(p: ComposerRenderParams): Content {
  const scope = p.scope ?? (p.panel === "thread" ? "thread" : "main");
  if (p.readOnly && !p.editing) {
    return keyedContent(
      "composer-readonly:" + scope,
      <div class="composer composer-readonly" data-composer-scope={scope} role="status">
        {icon("lock-keyhole")}
        <span>You cannot send messages in this chat</span>
      </div>,
    );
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
  const sendDisabled =
    p.transcribing || p.recordingActive || (!p.text.trim() && !hasFiles && !editingHasMedia);
  const showMic = !p.editing && !hasFiles && p.canRecord && !p.text.trim();
  const recording = !!p.recordingStarted && !p.recordingStopping;
  const singleKindWord =
    p.stagedFiles.length === 1
      ? isMediaCapableFile(p.stagedFiles[0]!) && effectiveMode(p.stagedFiles[0]!) === "media"
        ? isVideoFile(p.stagedFiles[0]!)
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
  const mediaLabel =
    selectedKind === "photo" || selectedKind === "image"
      ? "Photo"
      : selectedKind === "video"
        ? "Video"
        : "File";
  const replaceLabel =
    selectedIndex >= 0 ? mediaLabel.toLowerCase() + " " + (selectedIndex + 1) : "media";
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
  return keyedContent(
    "composer:" + scope,
    <form
      class={p.recordingActive ? "composer capturing" : "composer"}
      data-form="message"
      data-composer-scope={scope}
    >
      {keys && keys.id !== p.hiddenKeyboard && keyboard(keys)}
      {p.replying && !p.editing && (
        <div class="reply">
          {icon("reply")}
          <span class="reply-text">{p.replyPreview || "Reply"}</span>
          {tool("x", "Cancel reply", "cancel-reply")}
        </div>
      )}
      {p.editing && (
        <div class={"reply" + (canReplaceEditMedia ? " edit-media-banner" : "")}>
          {icon("pencil")}
          {!p.editAlbum && p.editingMedia?.thumbUrl && (
            <img class="edit-media-thumb" src={p.editingMedia.thumbUrl} alt="" />
          )}
          <span class="reply-text">{editKindLabel}</span>
          {canReplaceEditMedia && !uploading && (
            <button
              type="button"
              class="edit-replace-btn"
              data-action="replace-edit-media"
              title="Choose a new file, or paste / drop media here"
            >
              {icon("images")}
              <span>{(hasFiles ? "Change " : "Replace ") + replaceLabel}</span>
            </button>
          )}
          {tool("x", "Cancel edit", "cancel-edit")}
        </div>
      )}
      {p.editing && p.editAlbum && (
        <div class="edit-album">
          <div class="edit-album-items">
            {list(
              p.editAlbum,
              (part) => part.id,
              (part, i) => (
                <button
                  type="button"
                  data-action="select-edit-media"
                  data-value={part.id}
                  aria-label={"Select " + (part.name || part.kind) + " for replacement"}
                  aria-pressed={String(part.selected)}
                  disabled={hasFiles || !part.replaceable}
                >
                  {part.thumbUrl ? <img src={part.thumbUrl} alt="" /> : icon("file-text")}
                  <span>{String(i + 1)}</span>
                </button>
              ),
            )}
          </div>
          <div class="edit-album-guide" aria-live="polite">
            <strong>{mediaLabel + " " + (selectedIndex + 1) + " of " + p.editAlbum.length}</strong>
            <small>
              {hasFiles
                ? "Remove replacement to change selection"
                : "Select an attachment to replace it"}
            </small>
          </div>
        </div>
      )}
      {p.emojiOpen && p.emojiView}
      {!p.voice && p.stagedFiles.length > 0 && (
        <div class="composer-attach-dock">
          <div class="composer-attach-bar">
            <div class="composer-attach-summary">
              <span class="attach-count">{countLabel}</span>
              {totalBytes > 0 && <span class="attach-size">{formatBytes(totalBytes)}</span>}
              {showOrder && !uploading && <span class="attach-hint">Drag to reorder</span>}
            </div>
            <div class="composer-attach-controls">
              {showModeToggle && !uploading && (
                <div class="attach-mode-switch" role="group" aria-label="Attachment send mode">
                  <button
                    type="button"
                    class={"attach-mode-btn" + (allMediaAsMedia ? " active" : "")}
                    data-action="set-attach-mode"
                    data-value="media"
                    aria-pressed={String(allMediaAsMedia)}
                    title="Send images/videos compressed as photo or video"
                  >
                    {icon("images")}
                    <span>Media</span>
                  </button>
                  <button
                    type="button"
                    class={"attach-mode-btn" + (allMediaAsFile ? " active" : "")}
                    data-action="set-attach-mode"
                    data-value="file"
                    aria-pressed={String(allMediaAsFile)}
                    title="Send without compression as original files"
                  >
                    {icon("file-text")}
                    <span>File</span>
                  </button>
                </div>
              )}
              {!uploading && !p.editing && p.stagedFiles.length < 10 && (
                <button
                  type="button"
                  class="attach-bar-btn"
                  data-action="attach"
                  title="Add more files"
                >
                  {icon("plus")}
                  <span>Add</span>
                </button>
              )}
              {!uploading && (
                <button
                  type="button"
                  class="attach-bar-btn danger"
                  data-action="clear-files"
                  title="Remove all attachments"
                >
                  {icon("trash-2")}
                </button>
              )}
            </div>
          </div>
          <div class="composer-attachments" role="list" aria-label="Staged attachments">
            {list(
              p.stagedFiles,
              (file) => fileKey(file),
              (file, index) => {
                const isImg = isImageFile(file);
                const isVid = isVideoFile(file);
                const sendMode = effectiveMode(file);
                const sendAsFile = sendMode === "file";
                const previewUrl = isImg || isVid ? previewUrlFor(file) : undefined;
                const sizeText = formatBytes(file.size);
                const activeFile = Boolean(
                  uploading && (!p.uploadingFiles || p.uploadingFiles.has(file)),
                );
                const pct = activeFile
                  ? Math.max(0, Math.min(100, Math.round(p.uploadPercent!)))
                  : 0;
                const thumbProgress = uploading ? (
                  <div
                    class={"composer-thumb-progress" + (activeFile ? " active" : " queued")}
                    role="progressbar"
                    aria-label={
                      activeFile ? `Uploading ${file.name}` : `Waiting to upload ${file.name}`
                    }
                    aria-valuemin="0"
                    aria-valuemax="100"
                    aria-valuenow={String(pct)}
                  >
                    <span
                      class="composer-progress-ring"
                      style={{ "--progress": `${activeFile ? Math.max(pct, 6) : 0}%` }}
                    >
                      {tool("x", "Cancel upload", "cancel-upload", "", "progress-cancel")}
                    </span>
                  </div>
                ) : (
                  false
                );

                if ((isImg || isVid) && previewUrl && !sendAsFile) {
                  return (
                    <div
                      class={
                        "composer-attach-item composer-thumb" +
                        (isVid ? " composer-thumb-video" : "") +
                        (uploading ? " uploading" : "")
                      }
                      role="listitem"
                      draggable={!uploading}
                      data-attach-index={String(index)}
                      title={
                        file.name +
                        (sizeText ? " · " + sizeText : "") +
                        (isImg ? " (click to crop/edit, drag to reorder)" : " (drag to reorder)")
                      }
                    >
                      {isImg ? (
                        <button
                          type="button"
                          class="composer-thumb-open"
                          data-action="edit-image"
                          data-value={String(index)}
                          aria-label={"Crop or edit " + file.name}
                        >
                          <img src={previewUrl} alt={file.name} />
                        </button>
                      ) : (
                        <video
                          src={previewUrl}
                          muted={true}
                          playsinline={true}
                          preload="metadata"
                        />
                      )}
                      {showOrder && !uploading && (
                        <span class="composer-order-badge">{String(index + 1)}</span>
                      )}
                      {isVid && !uploading && (
                        <span class="composer-thumb-badge">{icon("play")}</span>
                      )}
                      {!isVid && !uploading && sizeText && (
                        <span class="composer-thumb-size">{sizeText}</span>
                      )}
                      {thumbProgress}
                      {!uploading && (
                        <div class="composer-thumb-actions">
                          {isImg &&
                            tool(
                              "crop",
                              "Crop & edit image",
                              "edit-image",
                              String(index),
                              "thumb-btn",
                            )}
                          {p.supportsMediaToggle &&
                            tool(
                              "file-text",
                              "Send as uncompressed file",
                              "toggle-file-mode",
                              String(index),
                              "thumb-btn",
                            )}
                          {tool("x", "Remove " + file.name, "unstage", String(index), "thumb-btn")}
                        </div>
                      )}
                    </div>
                  );
                }

                return (
                  <div
                    class={
                      "composer-attach-item composer-file-chip" +
                      (previewUrl ? " has-media-preview" : "") +
                      (uploading ? " uploading" : "")
                    }
                    role="listitem"
                    draggable={!uploading}
                    data-attach-index={String(index)}
                    title={file.name + (sizeText ? " · " + sizeText : "")}
                  >
                    {showOrder && !uploading && (
                      <span class="composer-order-badge chip-order">{String(index + 1)}</span>
                    )}
                    {previewUrl ? (
                      <span class="composer-file-preview">
                        {isImg ? (
                          <img src={previewUrl} alt={file.name} />
                        ) : (
                          <video
                            src={previewUrl}
                            muted={true}
                            playsinline={true}
                            preload="metadata"
                          />
                        )}
                      </span>
                    ) : (
                      <span class="composer-file-icon">
                        {icon("file-text")}
                        <span class="composer-file-ext">{fileExtLabel(file.name)}</span>
                      </span>
                    )}
                    <div class="composer-file-meta">
                      <strong>{file.name}</strong>
                      <div class="composer-file-sub">
                        {uploading ? (
                          <small>{activeFile ? p.uploadLabel || `${pct}%` : "Waiting…"}</small>
                        ) : (
                          sizeText && <small>{sizeText}</small>
                        )}
                        {!uploading && (isImg || isVid) && p.supportsMediaToggle && (
                          <span class="composer-file-tag">FILE</span>
                        )}
                      </div>
                    </div>
                    {!uploading ? (
                      <div class="composer-chip-actions">
                        {isImg &&
                          tool(
                            "crop",
                            "Crop & edit image",
                            "edit-image",
                            String(index),
                            "chip-btn",
                          )}
                        {(isImg || isVid) &&
                          p.supportsMediaToggle &&
                          tool(
                            "images",
                            "Send as compressed photo/video",
                            "toggle-file-mode",
                            String(index),
                            "chip-btn",
                          )}
                        {tool("x", "Remove " + file.name, "unstage", String(index), "chip-btn")}
                      </div>
                    ) : (
                      tool("x", "Cancel upload", "cancel-upload", "", "chip-btn")
                    )}
                    {uploading && (
                      <span
                        class="composer-file-progress"
                        role="progressbar"
                        aria-label={
                          activeFile ? `Uploading ${file.name}` : `Waiting to upload ${file.name}`
                        }
                        aria-valuemin="0"
                        aria-valuemax="100"
                        aria-valuenow={String(pct)}
                      >
                        <span
                          class={
                            "composer-file-progress-fill" +
                            (activeFile && p.uploadIndeterminate ? " indeterminate" : "")
                          }
                          style={
                            activeFile && p.uploadIndeterminate
                              ? {}
                              : { width: `${activeFile ? pct : 0}%` }
                          }
                        />
                      </span>
                    )}
                  </div>
                );
              },
            )}
          </div>
        </div>
      )}
      {p.voice && p.dictationError && (
        <div class="voice-error" role="alert">
          {p.dictationError}
        </div>
      )}
      {p.voice && (
        <div class="voice-preview">
          <audio
            controls={true}
            preload="metadata"
            aria-label="Voice message preview"
            src={previewUrlFor(p.voice) || ""}
          />
          {p.transcribing ? (
            <span class="voice-progress" role="status">
              {"Transcribing…"}
            </span>
          ) : (
            p.canDictate &&
            button(p.dictationError ? "Retry" : "To text", "voice-to-text", "", "voice-text")
          )}
          {p.transcribing
            ? tool("x", "Cancel transcription", "cancel-dictation")
            : tool("trash-2", "Discard voice message", "unstage", "0")}
        </div>
      )}
      {p.recordingActive && (
        <div class="voice-capture">
          {tool("trash-2", "Discard recording", "cancel-recording")}
          <span class="record-dot" aria-hidden="true" />
          <span class="record-clock">
            {p.recordingStarted ? recordingTime(p.recordingStarted) : ""}
          </span>
          <span class="record-label" role="status">
            {p.recordingStopping
              ? "Finishing…"
              : !p.recordingStarted
                ? "Waiting for permission…"
                : "Recording"}
          </span>
          {recording &&
            p.recordingKind === "voice" &&
            p.canDictate &&
            button("To text", "stop-recording", "text", "voice-text")}
          {recording && (
            <button
              aria-label="Stop and preview"
              title={p.canDictate ? "Stop and preview (Ctrl+M)" : "Stop and preview"}
              type="button"
              data-action="stop-recording"
              data-value="preview"
              class="tool"
              aria-keyshortcuts="Control+M"
            >
              {icon("square")}
            </button>
          )}
          {recording &&
            tool(
              "send",
              p.recordingKind === "voice" ? "Send voice message" : "Send video message",
              "stop-recording",
              "send",
              "voice-send",
            )}
        </div>
      )}
      {!p.editing && tool("paperclip", "Attach file", "attach")}
      {p.editing ? (
        <input name="attachment" type="file" hidden={true} />
      ) : (
        <input name="attachment" type="file" multiple={true} hidden={true} />
      )}
      {p.mentionsView}
      {keyedContent(
        p.draftKey,
        <textarea
          name="message"
          aria-label="Message"
          aria-autocomplete="list"
          aria-controls={p.mentionsListId}
          aria-activedescendant={p.mentionsSelectedId}
          placeholder={
            p.editing
              ? editingHasMedia
                ? "Edit caption…"
                : "Edit message…"
              : scope === "thread"
                ? "Reply in thread…"
                : "Message…"
          }
          rows={1}
        >
          {p.text}
        </textarea>,
      )}
      {keys &&
        tool(
          "keyboard",
          keys.id === p.hiddenKeyboard ? "Show bot keyboard" : "Hide bot keyboard",
          "bot-toggle",
          keys.id,
        )}
      {tool("smile", "Emoji", "emoji")}
      {showMic &&
        p.canRecordVideo &&
        tool("video", "Record video message", "start-recording", "round-video")}
      {showMic && (
        <button
          aria-label="Record voice message"
          title={p.canDictate ? "Record voice message (Ctrl+M)" : "Record voice message"}
          type="button"
          data-action="start-recording"
          data-value="voice"
          class={"tool " + "composer-mic"}
          aria-keyshortcuts="Control+M"
        >
          {icon("mic")}
        </button>
      )}
      {!p.recordingActive && !showMic && (
        <button
          disabled={sendDisabled}
          type="submit"
          aria-label={p.editing ? "Save changes" : "Send"}
        >
          {p.editing ? "Save" : icon("send")}
        </button>
      )}
    </form>,
  );
}
