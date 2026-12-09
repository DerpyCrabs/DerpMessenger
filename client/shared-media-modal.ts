import { api, chatPath } from "./api.ts";
import { initials, telegramAvatar } from "./messages";
import type { Chat, Message } from "./types";
import { button, icon, tool, type ViewHelper } from "./ui/controls";
import { resolveVideoUrl, safeLink } from "./ui/safe-link";
import type { SharedMediaCounts, SharedMediaKind } from "../telegram/src/telegram/types";

type Offset = { messageId: number; peerId?: string; rate?: number };

type CachedBrowsePage = {
  rows: Message[];
  offset?: Offset;
  cursor?: string | null;
  hasMore: boolean;
  loadedAt: number;
};

type KindMeta = {
  kind: SharedMediaKind;
  label: string;
  icon: string;
  placeholder: string;
  emptyLabel: string;
};

const ALL_KINDS: readonly KindMeta[] = [
  {
    kind: "photos",
    label: "Photos",
    icon: "images",
    placeholder: "Search photos…",
    emptyLabel: "No photos shared in this chat yet",
  },
  {
    kind: "videos",
    label: "Videos",
    icon: "video",
    placeholder: "Search videos…",
    emptyLabel: "No videos shared in this chat yet",
  },
  {
    kind: "files",
    label: "Files",
    icon: "file-text",
    placeholder: "Search files…",
    emptyLabel: "No files shared in this chat yet",
  },
  {
    kind: "audio",
    label: "Audio",
    icon: "play",
    placeholder: "Search audio…",
    emptyLabel: "No audio files shared in this chat yet",
  },
  {
    kind: "links",
    label: "Links",
    icon: "link",
    placeholder: "Search links…",
    emptyLabel: "No links shared in this chat yet",
  },
  {
    kind: "voice",
    label: "Voice",
    icon: "mic",
    placeholder: "Search voice…",
    emptyLabel: "No voice messages in this chat yet",
  },
  {
    kind: "gifs",
    label: "GIFs",
    icon: "sticker",
    placeholder: "Search GIFs…",
    emptyLabel: "No GIFs shared in this chat yet",
  },
];

const ROCKET_SUPPORTED_KINDS = new Set<SharedMediaKind>([
  "photos",
  "videos",
  "files",
  "audio",
  "links",
  "voice",
]);

const monthFormatter = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric" });
const dateShortFormatter = new Intl.DateTimeFormat(undefined, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
const dateFullFormatter = new Intl.DateTimeFormat(undefined, {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});
const numberFormatter = new Intl.NumberFormat();

export function formatFileSize(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatDuration(seconds?: number): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.max(0, Math.round(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) return `${hrs}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

export function extractPrimaryUrl(message: Message): string {
  const fromPreview = safeLink(message.linkPreview?.url);
  if (fromPreview) return fromPreview;
  const match = /https?:\/\/[^\s<>()]+/i.exec(message.text || "");
  if (!match) return "";
  const cleaned = match[0].replace(/[),.;:!?]+$/, "");
  return safeLink(cleaned) || "";
}

function hostFromUrl(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "");
  } catch {
    return "";
  }
}

function fileExtension(name?: string, mimeType?: string): string {
  const trimmed = (name || "").trim();
  const dot = trimmed.lastIndexOf(".");
  if (dot > 0 && dot < trimmed.length - 1) {
    const ext = trimmed.slice(dot + 1).replace(/[^a-z0-9]/gi, "").toUpperCase();
    if (ext && ext.length <= 5) return ext;
  }
  if (mimeType) {
    const sub = mimeType.split("/")[1]?.split("+")[0]?.replace(/[^a-z0-9]/gi, "").toUpperCase();
    if (sub && sub.length <= 5) return sub;
  }
  return "FILE";
}

function extTone(ext: string): string {
  if (["PDF"].includes(ext)) return "pdf";
  if (["ZIP", "RAR", "7Z", "TAR", "GZ", "BZ2", "XZ"].includes(ext)) return "archive";
  if (["DOC", "DOCX", "RTF", "ODT", "TXT", "MD"].includes(ext)) return "doc";
  if (["XLS", "XLSX", "CSV", "ODS", "TSV"].includes(ext)) return "sheet";
  if (["PPT", "PPTX", "KEY"].includes(ext)) return "slide";
  if (["PNG", "JPG", "JPEG", "WEBP", "GIF", "SVG", "HEIC", "AVIF"].includes(ext)) return "image";
  if (["MP4", "MOV", "MKV", "WEBM", "AVI"].includes(ext)) return "video";
  if (["MP3", "OGG", "WAV", "FLAC", "M4A", "OPUS", "AAC"].includes(ext)) return "audio";
  if (["JS", "TS", "TSX", "JSX", "JSON", "PY", "SH", "GO", "RS", "SQL", "HTML", "CSS", "YAML", "YML"].includes(ext))
    return "code";
  return "neutral";
}

function isImageMessage(m: Message): boolean {
  return (
    Boolean(safeLink(m.attachment)) &&
    (m.kind === "photo" ||
      m.kind === "image" ||
      Boolean(m.media?.mimeType?.startsWith("image/")))
  );
}

function isVideoMessage(m: Message): boolean {
  return (
    Boolean(safeLink(m.attachment)) &&
    (m.kind === "video" ||
      m.kind === "animation" ||
      m.kind === "round-video" ||
      m.kind === "round" ||
      Boolean(m.media?.mimeType?.startsWith("video/")))
  );
}

function isPreviewable(m: Message): boolean {
  return isImageMessage(m) || isVideoMessage(m);
}

function downloadHref(url?: string): string | undefined {
  const safe = safeLink(url);
  if (!safe) return undefined;
  return safe + (safe.includes("?") ? "&" : "?") + "download=1";
}

export function formatCompactCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "0";
  if (count < 1000) return String(Math.round(count));
  if (count < 100_000) {
    const k = count / 1000;
    const formatted = k < 10 ? k.toFixed(1) : Math.round(k).toString();
    return formatted.replace(/\.0$/, "") + "k";
  }
  return Math.round(count / 1000) + "k";
}

export function thumbUrl(m: Message, source?: Chat["source"]): string | undefined {
  const src = safeLink(m.attachment);
  if (!src) return undefined;
  if (source === "Telegram" && (isImageMessage(m) || isVideoMessage(m))) {
    if (/[?&]fileId=story(?=&|$)/.test(src)) {
      return src.replace(/([?&])fileId=story(?=&|$)/, "$1fileId=story-thumb");
    }
    if (/[?&]fileId=preview(?=&|$)/.test(src)) {
      if (m.linkPreview?.hasPhoto) {
        return src.replace(/([?&])fileId=preview(?=&|$)/, "$1fileId=poster");
      }
      return isImageMessage(m) ? src : undefined;
    }
    if (!/[?&]fileId=/.test(src)) {
      return src + (src.includes("?") ? "&" : "?") + "fileId=thumb";
    }
    return isImageMessage(m) ? src : undefined;
  }
  if (isImageMessage(m)) return src;
  return undefined;
}

function sampleWaveform(raw?: readonly number[], bars = 36): number[] {
  if (!raw || !raw.length) {
    return Array.from({ length: bars }, (_, i) => 22 + Math.round(((Math.sin(i * 0.7) + 1) * 28)));
  }
  const out: number[] = [];
  const step = raw.length / bars;
  for (let i = 0; i < bars; i++) {
    const idx = Math.min(raw.length - 1, Math.floor(i * step));
    const val = Math.max(0, Math.min(31, Number(raw[idx]) || 0));
    out.push(Math.max(12, Math.round((val / 31) * 100)));
  }
  return out;
}

export function groupByMonth(items: readonly Message[]): Array<{ key: string; label: string; items: Message[] }> {
  const groups: Array<{ key: string; label: string; items: Message[] }> = [];
  let current: { key: string; label: string; items: Message[] } | undefined;
  for (const item of items) {
    const d = new Date(item.timestamp);
    const valid = !Number.isNaN(d.getTime());
    const key = valid ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}` : "unknown";
    if (!current || current.key !== key) {
      const label = valid ? monthFormatter.format(d) : "Earlier";
      current = { key, label: label ? label[0].toUpperCase() + label.slice(1) : "Earlier", items: [] };
      groups.push(current);
    }
    current.items.push(item);
  }
  return groups;
}

function mergeUniqueMessages(existing: readonly Message[], incoming: readonly Message[]): Message[] {
  const seen = new Set(existing.map((m) => m.id));
  const merged = [...existing];
  for (const m of incoming) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    merged.push(m);
  }
  return merged;
}

const MAX_CONCURRENT_SM_THUMBS = 2;
const MAX_THUMB_BLOB_URLS = 240;
const TRANSPARENT_PIXEL =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";

export class SharedMediaExplorer {
  chat?: Chat;
  kind: SharedMediaKind = "photos";
  query = "";
  rows: Message[] = [];
  counts?: SharedMediaCounts;
  busy = false;
  loadingMore = false;
  error = "";
  hasMore = false;
  previewId = "";
  previewZoomed = false;
  playingId = "";
  copiedUrl = "";

  private countsByChat = new Map<string, SharedMediaCounts>();
  private countsInFlight = new Set<string>();
  private pageCache = new Map<string, CachedBrowsePage>();
  private offset?: Offset;
  private cursor?: string | null;
  private revision = 0;
  private searchTimer = 0;
  private copyTimer = 0;
  private failedThumbs = new Set<string>();
  private thumbUrls = new Map<string, string>();
  private thumbQueue: Array<{ url: string; id: string }> = [];
  private thumbQueuedSet = new Set<string>();
  private thumbActive = 0;
  private thumbAbort?: AbortController;
  private draw: () => void;
  private jump: (chatId: string, messageId: string) => Promise<void>;

  constructor(
    draw: () => void,
    jump: (chatId: string, messageId: string) => Promise<void>,
    signal?: AbortSignal,
  ) {
    this.draw = draw;
    this.jump = jump;
    if (typeof window !== "undefined") {
      const onUnload = () => this.abortPendingThumbs();
      window.addEventListener("beforeunload", onUnload, { signal });
      window.addEventListener("pagehide", onUnload, { signal });
    }
  }

  private setCountsCache(chatId: string, counts: SharedMediaCounts) {
    this.countsByChat.delete(chatId);
    this.countsByChat.set(chatId, counts);
    if (this.countsByChat.size > 100) {
      this.countsByChat.delete(this.countsByChat.keys().next().value!);
    }
  }

  private setPageCache(key: string, page: CachedBrowsePage) {
    this.pageCache.delete(key);
    this.pageCache.set(key, page);
    if (this.pageCache.size > 40) {
      this.pageCache.delete(this.pageCache.keys().next().value!);
    }
  }

  private readFreshPageCache(key: string): CachedBrowsePage | undefined {
    const cached = this.pageCache.get(key);
    if (!cached) return undefined;
    if (Date.now() - cached.loadedAt >= 60_000) {
      this.pageCache.delete(key);
      return undefined;
    }
    return cached;
  }

  get isOpen() {
    return Boolean(this.chat);
  }

  availableKinds(): readonly KindMeta[] {
    if (this.chat?.source === "Rocket.Chat") {
      return ALL_KINDS.filter((k) => ROCKET_SUPPORTED_KINDS.has(k.kind));
    }
    return ALL_KINDS;
  }

  private cacheKey(chatId: string, kind: SharedMediaKind) {
    return `${chatId}::${kind}`;
  }

  private kindMeta(kind = this.kind): KindMeta {
    return ALL_KINDS.find((k) => k.kind === kind) ?? ALL_KINDS[0];
  }

  async open(chat: Chat, initialKind: SharedMediaKind = "photos") {
    this.abortPendingThumbs();
    this.clearTimers();
    if (this.chat?.id !== chat.id) this.failedThumbs.clear();
    this.revision++;
    this.chat = chat;
    this.kind =
      chat.source === "Rocket.Chat" && !ROCKET_SUPPORTED_KINDS.has(initialKind)
        ? "photos"
        : initialKind;
    this.query = "";
    this.error = "";
    this.previewId = "";
    this.previewZoomed = false;
    this.playingId = "";
    this.copiedUrl = "";
    this.counts = chat.source === "Telegram" ? this.countsByChat.get(chat.id) : undefined;
    if (chat.source === "Telegram") {
      this.ensureCounts(chat);
    }
    const cached = this.readFreshPageCache(this.cacheKey(chat.id, this.kind));
    if (cached) {
      this.rows = [...cached.rows];
      this.offset = cached.offset;
      this.cursor = cached.cursor;
      this.hasMore = cached.hasMore;
      this.busy = false;
      this.loadingMore = false;
      this.draw();
      return;
    }
    await this.load(false);
  }

  private rememberThumbBlobUrl(remoteUrl: string, blobUrl: string) {
    const existing = this.thumbUrls.get(remoteUrl);
    if (existing && existing !== blobUrl) {
      URL.revokeObjectURL(existing);
      this.thumbUrls.delete(remoteUrl);
    }
    this.thumbUrls.set(remoteUrl, blobUrl);
    while (this.thumbUrls.size > MAX_THUMB_BLOB_URLS) {
      const oldestKey = this.thumbUrls.keys().next().value;
      if (oldestKey === undefined) break;
      const oldestUrl = this.thumbUrls.get(oldestKey);
      this.thumbUrls.delete(oldestKey);
      if (oldestUrl) URL.revokeObjectURL(oldestUrl);
    }
  }

  private resolveThumbSrc(remoteUrl: string, id: string): { src: string; ready: boolean } {
    const cached = this.thumbUrls.get(remoteUrl);
    if (cached) {
      this.thumbUrls.delete(remoteUrl);
      this.thumbUrls.set(remoteUrl, cached);
      return { src: cached, ready: true };
    }
    if (typeof window !== "undefined" && !this.thumbQueuedSet.has(remoteUrl)) {
      this.thumbQueuedSet.add(remoteUrl);
      this.thumbQueue.push({ url: remoteUrl, id });
      this.pumpThumbQueue();
    }
    return { src: TRANSPARENT_PIXEL, ready: false };
  }

  private applyLoadedThumbToDom(remoteUrl: string, blobUrl: string) {
    if (typeof document === "undefined") return;
    const dialog = document.querySelector("dialog.shared-media-dialog");
    if (!dialog) return;
    dialog.querySelectorAll<HTMLImageElement>("img[data-sm-thumb-src]").forEach((img) => {
      if (img.dataset.smThumbSrc === remoteUrl) {
        img.src = blobUrl;
        img.classList.remove("is-loading");
      }
    });
  }

  private pumpThumbQueue() {
    if (typeof window === "undefined" || !this.chat) return;
    while (this.thumbActive < MAX_CONCURRENT_SM_THUMBS && this.thumbQueue.length > 0) {
      const next = this.thumbQueue.shift()!;
      if (this.thumbUrls.has(next.url)) {
        this.thumbQueuedSet.delete(next.url);
        continue;
      }
      if (!this.thumbAbort) this.thumbAbort = new AbortController();
      const controller = this.thumbAbort;
      const signal = controller.signal;
      this.thumbActive++;
      void fetch(next.url, { signal, credentials: "same-origin" })
        .then(async (res) => {
          if (!res.ok) {
            if (res.status === 404 || res.status === 410) {
              this.failedThumbs.add(next.id);
              this.draw();
            }
            return;
          }
          const blob = await res.blob();
          if (signal.aborted || !blob.size) return;
          const blobUrl = URL.createObjectURL(blob);
          this.rememberThumbBlobUrl(next.url, blobUrl);
          this.applyLoadedThumbToDom(next.url, blobUrl);
        })
        .catch(() => {
          /* Aborted or transient network error — leave tile non-blocking. */
        })
        .finally(() => {
          this.thumbActive = Math.max(0, this.thumbActive - 1);
          this.thumbQueuedSet.delete(next.url);
          if (!signal.aborted) this.pumpThumbQueue();
        });
    }
  }

  private abortPendingThumbs() {
    this.thumbAbort?.abort();
    this.thumbAbort = undefined;
    this.thumbQueue = [];
    this.thumbQueuedSet.clear();
  }

  close() {
    if (!this.chat) return;
    this.abortPendingThumbs();
    this.clearTimers();
    this.revision++;
    this.chat = undefined;
    this.rows = [];
    this.busy = false;
    this.loadingMore = false;
    this.error = "";
    this.previewId = "";
    this.previewZoomed = false;
    this.playingId = "";
    this.copiedUrl = "";
    this.draw();
  }

  private clearTimers() {
    clearTimeout(this.searchTimer);
    this.searchTimer = 0;
    clearTimeout(this.copyTimer);
    this.copyTimer = 0;
  }

  private ensureCounts(chat: Chat) {
    if (chat.source !== "Telegram") return;
    if (this.countsByChat.has(chat.id) || this.countsInFlight.has(chat.id)) return;
    const chatId = chat.id;
    this.countsInFlight.add(chatId);
    void api<SharedMediaCounts>(chatPath(chatId, "/telegram"), "POST", {
      action: "shared-media-counts",
    })
      .then(
        (counts) => {
          this.setCountsCache(chatId, counts);
          if (this.chat?.id === chatId) {
            this.counts = counts;
            this.draw();
          }
        },
        () => {
          /* Non-fatal: counts badges remain optional while items render immediately. */
        },
      )
      .finally(() => {
        this.countsInFlight.delete(chatId);
      });
  }

  async selectKind(kind: SharedMediaKind) {
    if (!this.chat) return;
    if (this.chat.source === "Rocket.Chat" && !ROCKET_SUPPORTED_KINDS.has(kind)) return;
    if (kind === this.kind && !this.error) return;
    this.abortPendingThumbs();
    clearTimeout(this.searchTimer);
    this.searchTimer = 0;
    this.kind = kind;
    this.previewId = "";
    this.previewZoomed = false;
    this.playingId = "";
    this.error = "";
    if (!this.query.trim()) {
      const cached = this.readFreshPageCache(this.cacheKey(this.chat.id, kind));
      if (cached) {
        this.revision++;
        this.rows = [...cached.rows];
        this.offset = cached.offset;
        this.cursor = cached.cursor;
        this.hasMore = cached.hasMore;
        this.busy = false;
        this.loadingMore = false;
        this.draw();
        return;
      }
    }
    await this.load(false);
  }

  setQuery(value: string) {
    if (!this.chat) return;
    this.query = value;
    clearTimeout(this.searchTimer);
    this.searchTimer = 0;
    const trimmed = value.trim();
    if (!trimmed) {
      const cached = this.pageCache.get(this.cacheKey(this.chat.id, this.kind));
      if (cached) {
        this.revision++;
        this.rows = [...cached.rows];
        this.offset = cached.offset;
        this.cursor = cached.cursor;
        this.hasMore = cached.hasMore;
        this.busy = false;
        this.loadingMore = false;
        this.error = "";
        this.draw();
        return;
      }
      void this.load(false);
      return;
    }
    this.draw();
    this.searchTimer = window.setTimeout(() => {
      this.searchTimer = 0;
      void this.load(false);
    }, 280);
  }

  async refresh() {
    if (!this.chat) return;
    this.pageCache.delete(this.cacheKey(this.chat.id, this.kind));
    if (this.chat.source === "Telegram") {
      this.countsByChat.delete(this.chat.id);
      this.counts = undefined;
      this.ensureCounts(this.chat);
    }
    await this.load(false);
  }

  async load(more = false) {
    const chat = this.chat;
    if (!chat) return;
    if (more && (this.loadingMore || this.busy || !this.hasMore)) return;
    const rev = ++this.revision;
    const kind = this.kind;
    const needle = this.query.trim();
    if (more) {
      this.loadingMore = true;
    } else {
      this.abortPendingThumbs();
      this.busy = true;
      this.loadingMore = false;
      this.rows = [];
      this.offset = undefined;
      this.cursor = undefined;
      this.hasMore = false;
    }
    this.error = "";
    this.draw();

    try {
      if (chat.source === "Telegram" && !needle) {
        const result = await api<{
          messages: Message[];
          hasMore?: boolean;
          nextOffset?: Offset;
        }>(chatPath(chat.id, "/telegram"), "POST", {
          action: "shared-media",
          kind,
          count: 24,
          ...(more && this.offset ? { offset: this.offset } : {}),
        });
        if (rev !== this.revision) return;
        this.rows = more ? mergeUniqueMessages(this.rows, result.messages) : [...result.messages];
        this.offset = result.nextOffset;
        this.cursor = undefined;
        this.hasMore = Boolean(result.nextOffset && (result.hasMore ?? result.messages.length > 0));
        this.setPageCache(this.cacheKey(chat.id, kind), {
          rows: [...this.rows],
          offset: this.offset,
          cursor: undefined,
          hasMore: this.hasMore,
          loadedAt: Date.now(),
        });
      } else {
        // Server-side filtered search (Telegram with query, or Rocket.Chat browse & search).
        let collected = more ? [...this.rows] : [];
        let cursor: string | null | undefined = more ? this.cursor : undefined;
        const maxPages = chat.source === "Rocket.Chat" && !needle ? 3 : 1;
        const initialCount = collected.length;
        for (let step = 0; step < maxPages; step++) {
          const params = new URLSearchParams({
            kind,
            count: "50",
          });
          if (needle) params.set("q", needle);
          if (cursor) params.set("cursor", cursor);
          const result = await api<{ messages: Message[]; cursor?: string | null }>(
            chatPath(chat.id, "/search?" + params.toString()),
          );
          if (rev !== this.revision) return;
          collected = mergeUniqueMessages(collected, result.messages);
          const nextCursor = result.cursor ?? null;
          if (!nextCursor || nextCursor === cursor) {
            cursor = null;
            break;
          }
          cursor = nextCursor;
          if (collected.length - initialCount >= 18) break;
        }
        this.rows = collected;
        this.offset = undefined;
        this.cursor = cursor ?? null;
        this.hasMore = Boolean(cursor);
        if (!needle) {
          this.setPageCache(this.cacheKey(chat.id, kind), {
            rows: [...this.rows],
            offset: undefined,
            cursor: this.cursor,
            hasMore: this.hasMore,
            loadedAt: Date.now(),
          });
        }
      }
    } catch (e) {
      if (rev === this.revision) {
        this.error = e instanceof Error ? e.message : String(e);
      }
    } finally {
      if (rev === this.revision) {
        this.busy = false;
        this.loadingMore = false;
        this.draw();
      }
    }
  }

  private previewableItems(): Message[] {
    return this.rows.filter(isPreviewable);
  }

  openPreview(id: string) {
    const item = this.rows.find((m) => m.id === id);
    if (!item || !isPreviewable(item)) return;
    this.previewId = item.id;
    this.previewZoomed = false;
    this.playingId = "";
    this.draw();
  }

  closePreview() {
    if (!this.previewId) return;
    this.previewId = "";
    this.previewZoomed = false;
    this.draw();
  }

  stepPreview(direction: number) {
    if (!this.previewId) return;
    const items = this.previewableItems();
    const index = items.findIndex((m) => m.id === this.previewId);
    if (index < 0) return;
    const next = items[index + direction];
    if (next) {
      this.previewId = next.id;
      this.previewZoomed = false;
      this.draw();
      if (direction > 0 && index + direction >= items.length - 3 && this.hasMore && !this.loadingMore) {
        void this.load(true);
      }
    }
  }

  toggleZoom() {
    this.previewZoomed = !this.previewZoomed;
    this.draw();
  }

  setZoomed(zoomed: boolean) {
    if (this.previewZoomed === zoomed) return;
    this.previewZoomed = zoomed;
    this.draw();
  }

  toggleAudio(id: string) {
    this.playingId = this.playingId === id ? "" : id;
    this.draw();
  }

  async copyLink(url: string) {
    if (!url) return;
    try {
      await navigator.clipboard?.writeText(url);
      this.copiedUrl = url;
      clearTimeout(this.copyTimer);
      this.copyTimer = window.setTimeout(() => {
        this.copiedUrl = "";
        this.draw();
      }, 1800);
      this.draw();
    } catch {
      /* Clipboard unavailable; ignore gracefully. */
    }
  }

  async jumpTo(messageId: string) {
    const chatId = this.chat?.id;
    if (!chatId || !messageId) return;
    this.close();
    await this.jump(chatId, messageId);
  }

  markThumbFailed(id: string) {
    if (this.failedThumbs.has(id)) return;
    this.failedThumbs.add(id);
    this.draw();
  }

  handleScroll(el: HTMLElement) {
    if (!this.isOpen || this.busy || this.loadingMore || !this.hasMore) return;
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 420) {
      void this.load(true);
    }
  }

  handleKeydown(event: KeyboardEvent, root: HTMLElement): boolean {
    if (!this.isOpen) return false;
    if (this.previewId) {
      if (!(event.target instanceof HTMLVideoElement)) {
        if (event.key === "ArrowLeft") {
          event.preventDefault();
          this.stepPreview(-1);
          return true;
        }
        if (event.key === "ArrowRight") {
          event.preventDefault();
          this.stepPreview(1);
          return true;
        }
      }
      if (event.key === "+" || event.key === "=") {
        const current = this.rows.find((m) => m.id === this.previewId);
        if (current && isImageMessage(current)) {
          event.preventDefault();
          this.toggleZoom();
          return true;
        }
      }
      return false;
    }
    const target = event.target as HTMLElement | null;
    const isInput = target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement;
    if (
      (event.key === "/" && !isInput) ||
      ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f")
    ) {
      const input = root.querySelector<HTMLInputElement>(
        "dialog.shared-media-dialog input[name='shared-media-query']",
      );
      if (input) {
        event.preventDefault();
        input.focus();
        input.select();
        return true;
      }
    }
    return false;
  }

  async act(action: string, value: string): Promise<boolean> {
    if (action === "shared-media-close") {
      this.close();
      return true;
    }
    if (action === "shared-media-refresh") {
      await this.refresh();
      return true;
    }
    if (action === "shared-media-clear-query") {
      this.setQuery("");
      return true;
    }
    if (action === "shared-media-more") {
      await this.load(true);
      return true;
    }
    if (action === "shared-media-preview") {
      this.openPreview(value);
      return true;
    }
    if (action === "shared-media-preview-close") {
      this.closePreview();
      return true;
    }
    if (action === "shared-media-preview-step") {
      this.stepPreview(Number(value));
      return true;
    }
    if (action === "shared-media-preview-zoom") {
      this.toggleZoom();
      return true;
    }
    if (action === "shared-media-audio") {
      this.toggleAudio(value);
      return true;
    }
    if (action === "shared-media-copy") {
      await this.copyLink(value);
      return true;
    }
    if (action === "shared-media-jump") {
      await this.jumpTo(value);
      return true;
    }
    return false;
  }

  private renderGridCard(h: ViewHelper, m: Message) {
    const src = safeLink(m.attachment);
    const thumb = this.failedThumbs.has(m.id) ? undefined : thumbUrl(m, this.chat?.source);
    const resolvedThumb = thumb ? this.resolveThumbSrc(thumb, m.id) : undefined;
    const video = isVideoMessage(m);
    const gif = this.kind === "gifs" || m.kind === "animation";
    const dur = formatDuration(m.media?.duration);
    const size = formatFileSize(m.media?.size);
    const dl = downloadHref(m.attachment);
    const caption = (m.text || "").trim();
    const dateLabel = dateShortFormatter.format(new Date(m.timestamp));

    return h.article
      .key(m.id)
      .class("sm-tile" + (video && !gif ? " sm-tile-video" : ""))
      .children(
        h.button
          .attr("type", "button")
          .class("sm-tile-open")
          .attr("data-action", "shared-media-preview")
          .attr("data-value", m.id)
          .attr("aria-label", caption || m.fileName || (video ? "Open video" : "Open photo"))
          .children(
            thumb && resolvedThumb
              ? h.img
                  .class("sm-tile-img" + (resolvedThumb.ready ? "" : " is-loading"))
                  .attr("src", resolvedThumb.src)
                  .attr("alt", caption || m.fileName || "")
                  .attr("decoding", "async")
                  .attr("data-sm-thumb-id", m.id)
                  .attr("data-sm-thumb-src", thumb)
              : video && src && this.chat?.source === "Rocket.Chat"
                ? h.video
                    .class("sm-tile-img")
                    .attr("src", src + "#t=0.1")
                    .attr("preload", "metadata")
                    .attr("muted", "")
                    .attr("playsinline", "")
                : h.span
                    .class("sm-tile-fallback")
                    .children(icon(h, video ? "video" : "images")),
            video &&
              !gif &&
              h.span.class("sm-play-badge").attr("aria-hidden", "true").children(icon(h, "play")),
            gif && h.span.class("sm-pill sm-pill-tl").children("GIF"),
            dur && h.span.class("sm-pill sm-pill-bl").children(dur),
            size && video && !gif && h.span.class("sm-pill sm-pill-br").children(size),
            h.div.class("sm-tile-scrim").children(
              caption && h.span.class("sm-tile-caption").children(caption),
              h.span.class("sm-tile-meta").children([m.author, dateLabel].filter(Boolean).join(" · ")),
            ),
          ),
        h.div.class("sm-tile-actions").children(
          h.button
            .attr("type", "button")
            .class("sm-icon-pill")
            .attr("data-action", "shared-media-jump")
            .attr("data-value", m.id)
            .attr("title", "Show in chat")
            .attr("aria-label", "Show in chat")
            .children(icon(h, "corner-down-right")),
          dl &&
            h.a
              .class("sm-icon-pill")
              .attr("href", dl)
              .attr("download", m.fileName || "media")
              .attr("title", "Download")
              .attr("aria-label", "Download")
              .children(icon(h, "download")),
        ),
      );
  }

  private renderFileCard(h: ViewHelper, m: Message) {
    const name = m.fileName || m.media?.name || "Attachment";
    const ext = fileExtension(name, m.media?.mimeType);
    const tone = extTone(ext);
    const size = formatFileSize(m.media?.size);
    const dateLabel = dateShortFormatter.format(new Date(m.timestamp));
    const dl = downloadHref(m.attachment);
    const canPreview = isPreviewable(m);
    const thumb =
      isImageMessage(m) && !this.failedThumbs.has(m.id) ? thumbUrl(m, this.chat?.source) : undefined;
    const resolvedThumb = thumb ? this.resolveThumbSrc(thumb, m.id) : undefined;
    const caption = (m.text || "").trim();
    const meta = [size, m.author, dateLabel].filter(Boolean).join(" · ");

    return h.article.key(m.id).class("sm-file-card").children(
      canPreview
        ? h.button
            .attr("type", "button")
            .class("sm-file-badge sm-file-badge-btn tone-" + tone)
            .attr("data-action", "shared-media-preview")
            .attr("data-value", m.id)
            .attr("title", "Preview " + name)
            .attr("aria-label", "Preview " + name)
            .children(
              thumb && resolvedThumb
                ? h.img
                    .class("sm-file-thumb" + (resolvedThumb.ready ? "" : " is-loading"))
                    .attr("src", resolvedThumb.src)
                    .attr("alt", name)
                    .attr("decoding", "async")
                    .attr("data-sm-thumb-id", m.id)
                    .attr("data-sm-thumb-src", thumb)
                : h.span.children(ext),
            )
        : h.div.class("sm-file-badge tone-" + tone).attr("aria-hidden", "true").children(ext),
      h.div.class("sm-file-copy").children(
        h.div.class("sm-file-title").attr("title", name).children(name),
        meta && h.div.class("sm-file-meta").children(meta),
        caption && h.p.class("sm-file-caption").children(caption),
      ),
      h.div.class("sm-row-actions").children(
        canPreview &&
          tool(h, "zoom-in", "Preview", "shared-media-preview", m.id, "sm-row-btn"),
        dl &&
          h.a
            .class("tool sm-row-btn")
            .attr("href", dl)
            .attr("download", name)
            .attr("title", "Download")
            .attr("aria-label", "Download " + name)
            .children(icon(h, "download")),
        tool(h, "corner-down-right", "Show in chat", "shared-media-jump", m.id, "sm-row-btn"),
      ),
    );
  }

  private renderLinkCard(h: ViewHelper, m: Message) {
    const url = extractPrimaryUrl(m);
    const host = hostFromUrl(url);
    const siteName = m.linkPreview?.siteName?.trim() || host || "Link";
    const title = m.linkPreview?.title?.trim() || url || m.text || "Link";
    const description = (m.linkPreview?.description || "").trim();
    const rawText = (m.text || "").trim();
    const extraText = description || (rawText && rawText !== url && rawText !== title ? rawText : "");
    const poster = this.failedThumbs.has(m.id) ? undefined : safeLink(m.linkPreview?.poster);
    const dateLabel = dateShortFormatter.format(new Date(m.timestamp));
    const copied = Boolean(url && this.copiedUrl === url);

    return h.article.key(m.id).class("sm-link-card").children(
      poster
        ? h.a
            .class("sm-link-thumb-wrap")
            .attr("href", url || "#")
            .attr("target", "_blank")
            .attr("rel", "noopener noreferrer")
            .children(
              h.img
                .class("sm-link-thumb")
                .attr("src", poster)
                .attr("alt", "")
                .attr("loading", "lazy")
                .attr("decoding", "async")
                .attr("data-sm-thumb-id", m.id),
            )
        : h.div
            .class("sm-link-monogram")
            .attr("aria-hidden", "true")
            .children(host ? host[0].toUpperCase() : icon(h, "link")),
      h.div.class("sm-link-copy").children(
        h.div.class("sm-link-site").children(
          h.span.class("sm-link-domain").children(siteName),
          host && host.toLowerCase() !== siteName.toLowerCase() && h.span.class("sm-link-host").children(host),
        ),
        url
          ? h.a
              .class("sm-link-title")
              .attr("href", url)
              .attr("target", "_blank")
              .attr("rel", "noopener noreferrer")
              .attr("title", url)
              .children(title)
          : h.div.class("sm-link-title").children(title),
        extraText && h.p.class("sm-link-desc").children(extraText),
        h.div.class("sm-link-meta").children([m.author, dateLabel].filter(Boolean).join(" · ")),
      ),
      h.div.class("sm-row-actions").children(
        url &&
          tool(
            h,
            copied ? "check" : "copy",
            copied ? "Copied" : "Copy link",
            "shared-media-copy",
            url,
            "sm-row-btn" + (copied ? " is-copied" : ""),
          ),
        tool(h, "corner-down-right", "Show in chat", "shared-media-jump", m.id, "sm-row-btn"),
      ),
    );
  }

  private renderAudioCard(h: ViewHelper, m: Message) {
    const src = safeLink(m.attachment);
    const dl = downloadHref(m.attachment);
    const isVoice = this.kind === "voice" || m.kind === "voice";
    const active = this.playingId === m.id;
    const dur = formatDuration(m.media?.duration);
    const size = formatFileSize(m.media?.size);
    const dateLabel = dateShortFormatter.format(new Date(m.timestamp));
    const title = isVoice ? m.author || "Voice message" : m.fileName || m.media?.name || "Audio";
    const subtitle = isVoice
      ? [dur, size, dateLabel].filter(Boolean).join(" · ")
      : [m.author, dur, size, dateLabel].filter(Boolean).join(" · ");
    const bars = sampleWaveform(m.media?.waveform, 34);
    const caption = (m.text || "").trim();

    return h.article.key(m.id).class("sm-audio-card" + (active ? " is-playing" : "")).children(
      h.button
        .attr("type", "button")
        .class("sm-audio-play")
        .attr("data-action", "shared-media-audio")
        .attr("data-value", m.id)
        .attr("aria-label", active ? "Close player" : "Play " + title)
        .attr("aria-pressed", String(active))
        .children(icon(h, active ? "pause" : "play")),
      h.div.class("sm-audio-copy").children(
        h.div.class("sm-audio-head").children(
          h.span.class("sm-audio-title").children(title),
          dur && h.span.class("sm-audio-dur").children(dur),
        ),
        !active &&
          h.div.class("sm-waveform").attr("aria-hidden", "true").children(
            ...bars.map((pct, i) =>
              h.span.key(String(i)).class("sm-wave-bar").style({ height: pct + "%" }),
            ),
          ),
        active &&
          src &&
          h.audio
            .key("audio-" + m.id)
            .class("sm-audio-native")
            .attr("src", src)
            .attr("controls", "")
            .attr("autoplay", "")
            .attr("preload", "auto"),
        subtitle && h.div.class("sm-audio-meta").children(subtitle),
        caption && h.p.class("sm-file-caption").children(caption),
      ),
      h.div.class("sm-row-actions").children(
        dl &&
          h.a
            .class("tool sm-row-btn")
            .attr("href", dl)
            .attr("download", m.fileName || "audio")
            .attr("title", "Download")
            .attr("aria-label", "Download")
            .children(icon(h, "download")),
        tool(h, "corner-down-right", "Show in chat", "shared-media-jump", m.id, "sm-row-btn"),
      ),
    );
  }

  private renderLightbox(h: ViewHelper) {
    if (!this.previewId) return false;
    const items = this.previewableItems();
    const index = items.findIndex((m) => m.id === this.previewId);
    const current = index >= 0 ? items[index] : this.rows.find((m) => m.id === this.previewId);
    if (!current) return false;
    const src = safeLink(current.attachment);
    if (!src) return false;
    const video = isVideoMessage(current);
    const gif = current.kind === "animation" || this.kind === "gifs";
    const name = current.fileName || current.media?.name || (video ? "Video" : "Photo");
    const dl = downloadHref(current.attachment);
    const poster =
      video && this.chat?.source === "Telegram"
        ? thumbUrl(current, this.chat.source)
        : undefined;
    const dims =
      current.media?.width && current.media?.height
        ? `${current.media.width}×${current.media.height}`
        : "";
    const meta = [
      current.author,
      dateFullFormatter.format(new Date(current.timestamp)),
      dims,
      formatFileSize(current.media?.size),
      formatDuration(current.media?.duration),
    ]
      .filter(Boolean)
      .join(" · ");
    const caption = (current.text || "").trim();

    return h.div
      .class("sm-lightbox")
      .attr("role", "dialog")
      .attr("aria-label", name)
      .children(
        h.div.class("sm-lightbox-header").children(
          h.div.class("sm-lightbox-titles").children(
            h.strong.children(name),
            h.span.children(meta),
          ),
          h.div.class("sm-lightbox-actions").children(
            items.length > 1 &&
              h.span.class("sm-lightbox-counter").attr("role", "status").children(
                `${index + 1} / ${items.length}`,
              ),
            !video &&
              tool(
                h,
                this.previewZoomed ? "zoom-out" : "zoom-in",
                this.previewZoomed ? "Fit to screen" : "Zoom in",
                "shared-media-preview-zoom",
                "",
                "sm-lb-btn",
              ),
            button(h, "Show in chat", "shared-media-jump", current.id, "sm-lb-chip"),
            dl &&
              h.a
                .class("tool sm-lb-btn")
                .attr("href", dl)
                .attr("download", name)
                .attr("title", "Download")
                .attr("aria-label", "Download " + name)
                .children(icon(h, "download")),
            tool(h, "x", "Close preview", "shared-media-preview-close", "", "sm-lb-btn"),
          ),
        ),
        h.div.class("sm-lightbox-stage").children(
          index > 0 &&
            tool(h, "chevron-left", "Previous", "shared-media-preview-step", "-1", "sm-lb-nav sm-lb-prev"),
          h.div
            .class("sm-lightbox-canvas" + (this.previewZoomed ? " is-zoomed" : ""))
            .children(
              video
                ? h.video
                    .key("lb-video-" + current.id)
                    .class("sm-lightbox-media")
                    .attr("src", resolveVideoUrl(src))
                    .attr("poster", poster)
                    .attr(
                      "data-duration",
                      typeof current.media?.duration === "number" && current.media.duration > 0
                        ? String(current.media.duration)
                        : undefined,
                    )
                    .attr("controls", "")
                    .attr("playsinline", "")
                    .attr("autoplay", "")
                    .attr("loop", gif ? "" : undefined)
                    .attr("muted", gif ? "" : undefined)
                    .attr("data-auto-muted", gif ? "1" : undefined)
                    .attr("preload", "auto")
                    .attr("aria-label", name)
                : h.img
                    .key("lb-img-" + current.id)
                    .class("sm-lightbox-media" + (this.previewZoomed ? " is-zoomed" : ""))
                    .attr("src", src)
                    .attr("alt", caption || name)
                    .attr("draggable", "false")
                    .attr("data-action", "shared-media-preview-zoom"),
            ),
          index >= 0 &&
            index + 1 < items.length &&
            tool(h, "chevron-right", "Next", "shared-media-preview-step", "1", "sm-lb-nav sm-lb-next"),
        ),
        caption && h.div.class("sm-lightbox-caption").children(caption),
      );
  }

  private renderSkeleton(h: ViewHelper) {
    const grid = this.kind === "photos" || this.kind === "videos" || this.kind === "gifs";
    const count = grid ? 12 : 6;
    return h.div
      .class(grid ? "sm-grid sm-grid-" + this.kind : "sm-list")
      .attr("aria-busy", "true")
      .children(
        ...Array.from({ length: count }, (_, i) =>
          h.div.key("sk-" + i).class(grid ? "sm-skeleton-tile" : "sm-skeleton-row"),
        ),
      );
  }

  view(h: ViewHelper) {
    const chat = this.chat;
    if (!chat) return false;
    const kinds = this.availableKinds();
    const activeMeta = this.kindMeta();
    const tone = Array.from(chat.name).reduce((n, v) => n + v.charCodeAt(0), 0) % 4;
    const trimmedQuery = this.query.trim();
    const groups = groupByMonth(this.rows);
    const isGrid = this.kind === "photos" || this.kind === "videos" || this.kind === "gifs";

    return h.dialog
      .key("shared-media-modal:" + chat.id)
      .class("shared-media-dialog tg-details")
      .attr("aria-label", "Shared media — " + chat.name)
      .children(
        h.div.class("sm-topbar").children(
          h.div.class("sm-chat-pill").attr("title", chat.name).children(
            h.span
              .class("sm-avatar top-avatar tone" + tone)
              .attr("aria-hidden", "true")
              .children(initials(chat.name), telegramAvatar(h, chat.avatar || undefined)),
            h.span.class("sm-chat-name").children(chat.name),
          ),
          h.nav.class("sm-tabs").attr("aria-label", "Media categories").children(
            ...kinds.map((item) => {
              const count = this.counts?.[item.kind];
              return h.button
                .key("tab-" + item.kind)
                .attr("type", "button")
                .class("sm-tab" + (count === 0 ? " is-empty" : ""))
                .attr("data-action", "tg-detail-media-kind")
                .attr("data-value", item.kind)
                .attr("aria-pressed", String(item.kind === this.kind))
                .attr(
                  "title",
                  typeof count === "number"
                    ? `${item.label} (${numberFormatter.format(count)})`
                    : item.label,
                )
                .children(
                  icon(h, item.icon),
                  h.span.class("sm-tab-label").children(item.label),
                  typeof count === "number" &&
                    h.span
                      .class("sm-tab-count" + (count === 0 ? " is-zero" : ""))
                      .children(formatCompactCount(count)),
                );
            }),
          ),
          h.div.class("sm-topbar-right").children(
            h.div.class("sm-search-box").children(
              icon(h, "search"),
              h.input
                .key("sm-search-input")
                .attr("type", "search")
                .attr("name", "shared-media-query")
                .attr("placeholder", activeMeta.placeholder)
                .attr("aria-label", activeMeta.placeholder)
                .attr("autocomplete", "off")
                .attr("spellcheck", "false")
                .value(this.query),
              Boolean(this.query) &&
                h.button
                  .key("sm-search-clear")
                  .attr("type", "button")
                  .class("sm-search-clear")
                  .attr("data-action", "shared-media-clear-query")
                  .attr("aria-label", "Clear search")
                  .attr("title", "Clear search")
                  .children(icon(h, "x")),
            ),
            tool(h, "x", "Close shared media", "shared-media-close", "", "sm-close-btn"),
          ),
        ),
        h.div.class("sm-body").children(
          trimmedQuery &&
            h.div.class("sm-search-banner").children(
              h.span.children(
                this.busy
                  ? `Searching ${activeMeta.label.toLowerCase()} for “${trimmedQuery}”…`
                  : `Showing ${activeMeta.label.toLowerCase()} matching “${trimmedQuery}”`,
              ),
              button(h, "Clear search", "shared-media-clear-query", "", "sm-inline-btn"),
            ),
          this.error &&
            h.div.class("sm-error").attr("role", "alert").children(
              h.span.children(this.error),
              button(h, "Retry", "shared-media-refresh", "", "sm-inline-btn"),
            ),
          this.busy && !this.rows.length && this.renderSkeleton(h),
          !this.busy &&
            !this.error &&
            !this.rows.length &&
            h.div.class("sm-empty").children(
              h.div.class("sm-empty-icon").attr("aria-hidden", "true").children(icon(h, activeMeta.icon)),
              h.strong.children(
                trimmedQuery ? `No ${activeMeta.label.toLowerCase()} match “${trimmedQuery}”` : activeMeta.emptyLabel,
              ),
              trimmedQuery
                ? button(h, "Clear search", "shared-media-clear-query", "", "sm-load-more")
                : h.p.children("Items shared in this chat will appear here automatically."),
            ),
          ...groups.map((group) =>
            h.section.key(this.kind + ":" + group.key).class("sm-month").children(
              h.div.class("sm-month-head").children(
                h.span.class("sm-month-title").children(group.label),
                h.span.class("sm-month-count").children(String(group.items.length)),
              ),
              h.div
                .class(
                  isGrid
                    ? "sm-grid sm-grid-" + this.kind
                    : this.kind === "links" || this.kind === "files"
                      ? "sm-cards-grid"
                      : "sm-list",
                )
                .children(
                  ...group.items.map((m) => {
                    if (isGrid) return this.renderGridCard(h, m);
                    if (this.kind === "files") return this.renderFileCard(h, m);
                    if (this.kind === "links") return this.renderLinkCard(h, m);
                    return this.renderAudioCard(h, m);
                  }),
                ),
            ),
          ),
          this.hasMore &&
            h.div.class("sm-footer-more").children(
              button(
                h,
                this.loadingMore ? "Loading more…" : "Load more",
                "shared-media-more",
                "",
                "sm-load-more",
              ).attr("disabled", this.loadingMore ? "" : undefined),
            ),
        ),
        this.renderLightbox(h),
      );
  }
}
