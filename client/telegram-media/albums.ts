import type { Message } from "../types";
import { button, icon, tool } from "../ui/controls";
import { resolveVideoUrl, safeLink } from "../ui/safe-link";

const movie = (m: Message) =>
  m.kind === "video" ||
  m.kind === "animation" ||
  m.media?.mimeType?.startsWith("video/") ||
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
const ratio = (m: Message) =>
  m.media?.width && m.media.height
    ? Math.max(0.67, Math.min(2, m.media.width / m.media.height))
    : 1;
export function albumGrid(
  h: any,
  album: Message[],
  isLoaded?: (url?: string) => boolean,
  eager = false,
) {
  const files = album.every((m) => m.kind === "file");
  return h.div
    .class("message-album" + (files ? " file-album" : ""))
    .attr("role", "group")
    .attr("aria-label", album.length + " grouped attachments")
    .attr("data-album", album[0].groupedId)
    .attr("data-album-size", String(album.length))
    .children(
      ...tileRows(album).map((row) =>
        h.div
          .key(row[0].id)
          .class("message-album-row")
          .style(
            files || album.length === 3
              ? {}
              : { aspectRatio: String(row.reduce((sum, m) => sum + ratio(m), 0)) },
          )
          .children(
            ...row.map((m) => {
              const pending = (m.delivery === "sending" || m.delivery === "failed") && m.id.startsWith("upload:");
              const pct = m.uploadPercent;
              const label = m.fileName || m.kind,
                src = pending && m.attachment?.startsWith("blob:") ? m.attachment : safeLink(m.attachment),
                preview = viewable(m);
              const content = files
                ? [icon(h, preview ? "images" : "file-text"), h.span.children(label)]
                : [
                    movie(m)
                      ? h.video
                          .attr("src", resolveVideoUrl(src))
                          .attr(
                            "poster",
                            !pending && src && !/[?&]fileId=/.test(src) && m.chatId.startsWith("tg")
                              ? src + (src.includes("?") ? "&" : "?") + "fileId=thumb"
                              : undefined,
                          )
                          .attr(
                            "data-duration",
                            typeof m.media?.duration === "number" && m.media.duration > 0
                              ? String(m.media.duration)
                              : undefined,
                          )
                          .attr("preload", "metadata")
                          .attr("muted", "")
                          .attr("playsinline", "")
                      : h.img
                          .attr("src", src)
                          .attr("alt", label)
                          .attr("loading", pending || eager ? "eager" : "lazy"),
                    !pending && movie(m) && h.span.class("album-video-icon").children(icon(h, "play")),
                  ];
              const open = pending
                ? h.div.class("album-item-trigger pending")
                : preview
                ? button(h, "", "image", m.id, "album-item-trigger")
                : h.a
                    .class("album-item-trigger")
                    .attr("href", src ? src + (src.includes("?") ? "&" : "?") + "download=1" : src)
                    .attr("download", label);
              return h.div
                .key(m.id)
                .class("album-item")
                .attr("data-album-item", m.id)
                .attr("data-message", m === album[0] ? undefined : m.id)
                .style({ flexGrow: String(ratio(m)) })
                .children(
                  open
                    .attr("aria-label", pending ? undefined : "Open " + label)
                    .attr("data-loaded", isLoaded?.(src) ? "true" : undefined)
                    .children(...content),
                  pending && m.delivery === "sending" && h.span
                    .class("album-upload")
                    .attr("role", "progressbar")
                    .attr("aria-label", label)
                    .attr("aria-valuenow", pct === undefined ? undefined : String(pct))
                    .attr("aria-valuetext", pct === undefined ? "Waiting" : pct === 100 ? "Uploaded" : pct + "%")
                    .style({ "--progress": (pct ?? 0) + "%" })
                    .children(h.span.children(pct === undefined ? icon(h, "ellipsis") : pct === 100 ? icon(h, "check") : pct + "%")),
                  !pending && m !== album[0] &&
                    tool(
                      h,
                      "ellipsis",
                      "Actions for " + label,
                      "message-menu",
                      m.id,
                      "album-item-menu",
                    ),
                );
            }),
          ),
      ),
    );
}
export function mediaViewer(h: any, current: Message, items: Message[]) {
  const index = items.findIndex((item) => item.id === current.id),
    src = safeLink(current.attachment);
  const name = current.fileName || "Image";
  return h.dialog
    .class("live-gallery")
    .attr("aria-label", "Image viewer")
    .children(
      h.header.class("top").children(
        h.strong.children(name),
        items.length > 1 &&
          h.span.attr("role", "status").children(index + 1 + " / " + items.length),
        tool(h, "x", "Close image", "close-image"),
      ),
      h.div
        .class("live-viewer-frame")
        .children(
          index > 0 &&
            tool(h, "chevron-left", "Previous image", "step-image", "-1", "gallery-prev"),
          movie(current)
            ? (() => {
                const isVideoSticker = current.kind === "sticker";
                const isGif = current.kind === "animation";
                const autoMuted = isVideoSticker || isGif;
                const poster =
                  !isVideoSticker && src && !/[?&]fileId=/.test(src) && current.chatId.startsWith("tg")
                    ? src + (src.includes("?") ? "&" : "?") + "fileId=thumb"
                    : undefined;
                return h.video
                  .key(current.id)
                  .class(isVideoSticker ? "video-sticker" : undefined)
                  .attr("src", resolveVideoUrl(src))
                  .attr("poster", poster)
                  .attr(
                    "data-duration",
                    typeof current.media?.duration === "number" && current.media.duration > 0
                      ? String(current.media.duration)
                      : undefined,
                  )
                  .attr("controls", isVideoSticker ? undefined : "")
                  .attr("autoplay", "")
                  .attr("loop", autoMuted ? "" : undefined)
                  .attr("muted", autoMuted ? "" : undefined)
                  .attr("data-auto-muted", autoMuted ? "1" : undefined)
                  .attr("playsinline", "")
                  .attr("preload", "auto")
                  .attr("aria-label", name);
              })()
            : h.img.key(current.id).attr("src", src).attr("alt", name).attr("draggable", "false"),
          index + 1 < items.length &&
            tool(h, "chevron-right", "Next image", "step-image", "1", "gallery-next"),
        ),
    );
}
