import { keyedContent } from "../ui/component";
import { list } from "effectweb";
import type { Message } from "../types";
import { icon, tool } from "../ui/controls";
import { resolveVideoUrl, safeLink } from "../ui/safe-link";

const movie = (m: Message) =>
  m.kind === "video" ||
  m.kind === "animation" ||
  (m.kind !== "sticker" &&
    m.kind !== "voice" &&
    m.kind !== "audio" &&
    (Boolean(m.media?.mimeType?.startsWith("video/")) ||
      /\.(mp4|m4v|mov|webm|ogv|mkv|3gp)$/i.test(m.fileName || ""))) ||
  m.story?.media?.kind === "video" ||
  m.story?.media?.kind === "animation" ||
  Boolean(m.story?.media?.mimeType?.startsWith("video/"));
const photo = (m: Message) =>
  m.kind === "photo" ||
  m.kind === "image" ||
  m.media?.mimeType?.startsWith("image/") ||
  m.story?.media?.kind === "photo" ||
  Boolean(m.story?.media?.mimeType?.startsWith("image/"));
export const viewable = (m: Message) =>
  !!safeLink(m.attachment) &&
  Boolean(movie(m) || photo(m) || (m.kind === "sticker" && !/\.tgs$/i.test(m.fileName || "")));

export function albumRows(rows: Message[]) {
  const groups: Message[][] = [];
  for (const m of rows) {
    const prev = groups.at(-1);
    if (
      m.groupedId &&
      m.attachment &&
      prev?.[0].attachment &&
      prev[0].groupedId === m.groupedId &&
      prev[0].chatId === m.chatId
    )
      prev.push(m);
    else groups.push([m]);
  }
  return groups;
}
export function galleryItems(current: Message, source: Message[]) {
  const isGif = (m: Message) => m.kind === "animation" || m.story?.media?.kind === "animation";
  const rooms = source.filter(
    (m) =>
      m.chatId === current.chatId &&
      viewable(m) &&
      (current.groupedId
        ? m.groupedId === current.groupedId
        : !m.groupedId && (!movie(m) || isGif(m))),
  );
  const unique = new Map(rooms.map((m) => [m.id, m]));
  unique.set(current.id, current);
  return Array.from(unique.values()).sort(
    (a, b) => a.timestamp - b.timestamp || a.id.localeCompare(b.id, undefined, { numeric: true }),
  );
}
function tileRows(album: Message[]) {
  if (album.every((m) => m.kind === "file")) return album.map((m) => [m]);
  if (album.length === 3) return [album.slice(0, 1), album.slice(1)];
  const result: Message[][] = [];
  for (let i = 0; i < album.length;) {
    const n = album.length - i;
    const count = n <= 3 ? n : n === 4 ? 2 : 3;
    result.push(album.slice(i, i + count));
    i += count;
  }
  return result;
}
const tileKey = (m: Message) => m.uploadKey ?? m.id;
type ObservedSize = (url?: string) => { width: number; height: number } | undefined;
const tileSrc = (m: Message) => {
  const pending =
    (m.delivery === "sending" || m.delivery === "failed") && m.id.startsWith("upload:");
  const local = pending ? m.attachment : m.uploadPreview;
  return local?.startsWith("blob:") ? local : safeLink(m.attachment);
};
const ratio = (m: Message, observedSize?: ObservedSize) => {
  const dims =
    m.media?.width && m.media.height ? m.media : observedSize?.(tileSrc(m));
  return dims?.width && dims.height
    ? Math.max(0.67, Math.min(2, dims.width / dims.height))
    : 1;
};
export function fileSubtitle(m: Message, name: string) {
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
  return [ext, sizeLabel].filter(Boolean).join(" · ") || "Download";
}
export function albumGrid(
  album: Message[],
  isLoaded?: (url?: string) => boolean,
  eager = false,
  observedSize?: ObservedSize,
) {
  const files = album.every((m) => m.kind === "file");
  return (
    <div
      class={"message-album" + (files ? " file-album" : "")}
      role="group"
      aria-label={album.length + " grouped attachments"}
      data-album={album[0].groupedId}
      data-album-size={String(album.length)}
    >
      {list(
        tileRows(album),
        (row) => tileKey(row[0]),
        (row) => (
          <div
            class="message-album-row"
            style={
              files || album.length === 3
                ? {}
                : { aspectRatio: String(row.reduce((sum, m) => sum + ratio(m, observedSize), 0)) }
            }
          >
            {list(
              row,
              (m) => tileKey(m),
              (m) => {
                const pending =
                  (m.delivery === "sending" || m.delivery === "failed") &&
                  m.id.startsWith("upload:");
                const pct = m.uploadPercent;
                const label = m.fileName || m.kind,
                  local = pending ? m.attachment : m.uploadPreview,
                  remote = safeLink(m.attachment),
                  src = local?.startsWith("blob:") ? local : remote,
                  preview = pending ? Boolean(photo(m) || movie(m)) : viewable(m);
                const content = files
                  ? [
                      <span class="file-icon-badge" aria-hidden="true">
                        {icon(preview ? "images" : "file-text")}
                      </span>,
                      <span class="file-meta">
                        <span class="file-name">{label}</span>
                        <span class="file-sub">{fileSubtitle(m, label)}</span>
                      </span>,
                    ]
                  : [
                      movie(m) ? (
                        <video
                          src={resolveVideoUrl(src)}
                          poster={
                            !pending &&
                            !m.uploadPreview &&
                            src &&
                            !/[?&]fileId=/.test(src) &&
                            m.chatId.startsWith("tg")
                              ? src + (src.includes("?") ? "&" : "?") + "fileId=thumb"
                              : undefined
                          }
                          data-duration={
                            typeof m.media?.duration === "number" && m.media.duration > 0
                              ? String(m.media.duration)
                              : undefined
                          }
                          preload="metadata"
                          muted={true}
                          playsinline={true}
                        />
                      ) : (
                        <img src={src} alt={label} loading={pending || eager ? "eager" : "lazy"} />
                      ),
                      !pending && movie(m) && <span class="album-video-icon">{icon("play")}</span>,
                    ];
                const triggerClass = files ? "album-item-trigger file" : "album-item-trigger";
                const attrs = {
                  "aria-label": pending ? undefined : "Open " + label,
                  "data-loaded": isLoaded?.(src) ? "true" : undefined,
                };
                const open =
                  preview || (pending && !files) ? (
                    <button
                      type="button"
                      aria-disabled={pending ? "true" : undefined}
                      tabindex={pending ? -1 : undefined}
                      data-action={pending ? undefined : "image"}
                      data-value={m.id}
                      class={pending ? triggerClass + " pending" : triggerClass}
                      {...attrs}
                    >
                      {content}
                    </button>
                  ) : (
                    <a
                      class={triggerClass}
                      {...attrs}
                      href={
                        remote
                          ? remote + (remote.includes("?") ? "&" : "?") + "download=1"
                          : undefined
                      }
                      download={label}
                    >
                      {content}
                    </a>
                  );
                return (
                  <div
                    class="album-item"
                    data-album-item={m.id}
                    data-message={m === album[0] ? undefined : m.id}
                    style={files ? {} : { flexGrow: String(ratio(m, observedSize)) }}
                  >
                    {open}
                    {pending && m.delivery === "sending" && (
                      <span
                        class="album-upload"
                        role="progressbar"
                        aria-label={label}
                        aria-valuenow={pct === undefined ? undefined : String(pct)}
                        aria-valuetext={
                          pct === undefined ? "Waiting" : pct === 100 ? "Uploaded" : pct + "%"
                        }
                        style={{ "--progress": (pct ?? 0) + "%" }}
                      >
                        <span>
                          {pct === undefined
                            ? icon("ellipsis")
                            : pct === 100
                              ? icon("check")
                              : pct + "%"}
                        </span>
                      </span>
                    )}
                    {!pending &&
                      m !== album[0] &&
                      tool(
                        "ellipsis",
                        "Actions for " + label,
                        "message-menu",
                        m.id,
                        "album-item-menu",
                      )}
                  </div>
                );
              },
            )}
          </div>
        ),
      )}
    </div>
  );
}
export function mediaViewer(current: Message, items: Message[]) {
  const index = items.findIndex((item) => item.id === current.id),
    src = safeLink(current.attachment);
  const name = current.fileName || "Image";
  return (
    <dialog class="live-gallery" aria-label="Image viewer">
      <header class="top">
        <strong>{name}</strong>
        {items.length > 1 && <span role="status">{index + 1 + " / " + items.length}</span>}
        {tool("x", "Close image", "close-image")}
      </header>
      <div class="live-viewer-frame">
        {index > 0 && tool("chevron-left", "Previous image", "step-image", "-1", "gallery-prev")}
        {movie(current)
          ? (() => {
              const isVideoSticker = current.kind === "sticker";
              const isGif = current.kind === "animation";
              const autoMuted = isVideoSticker || isGif;
              const poster =
                !isVideoSticker &&
                src &&
                !/[?&]fileId=/.test(src) &&
                current.chatId.startsWith("tg")
                  ? src + (src.includes("?") ? "&" : "?") + "fileId=thumb"
                  : undefined;
              return keyedContent(
                current.id,
                <video
                  class={isVideoSticker ? "video-sticker" : undefined}
                  src={resolveVideoUrl(src)}
                  poster={poster}
                  data-duration={
                    typeof current.media?.duration === "number" && current.media.duration > 0
                      ? String(current.media.duration)
                      : undefined
                  }
                  controls={!isVideoSticker}
                  autoplay={true}
                  loop={autoMuted}
                  muted={autoMuted}
                  data-auto-muted={autoMuted ? "1" : undefined}
                  playsinline={true}
                  preload="auto"
                  aria-label={name}
                />,
              );
            })()
          : keyedContent(current.id, <img src={src} alt={name} draggable="false" />)}
        {index + 1 < items.length &&
          tool("chevron-right", "Next image", "step-image", "1", "gallery-next")}
      </div>
    </dialog>
  );
}
