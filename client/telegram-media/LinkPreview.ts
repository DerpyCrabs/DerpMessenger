import { icon } from "../ui/controls";
import { resolveVideoUrl } from "../ui/safe-link";
import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Schema } from "effect";
import type { Message } from "../types";

import { safeExternalUrl } from "../../telegram/src/ui/shared/safeUrl";

const Source = Schema.declare<Message>(
  (x): x is Message =>
    !!x && typeof x === "object" && "id" in x && "chatId" in x && "linkPreview" in x,
);
const Msg = UiSchema.TaggedEnum({
  Play: {},
  Ready: { url: Schema.String },
  Poster: { url: Schema.String },
  Failed: {},
});
export function previewKey(message: Message) {
  const p = message.linkPreview;
  return JSON.stringify([
    message.chatId,
    message.id,
    p?.url,
    p?.media?.name,
    p?.webPageId,
    p?.hasPhoto,
  ]);
}
export function createLinkPreview() {
  const video = Command.make(
    "Play Telegram link preview",
    { args: { source: Source } },
    ({ source }) =>
      Effect.succeed(source.attachment ? Msg.Ready({ url: source.attachment }) : Msg.Failed()),
  );
  const poster = Command.make(
    "Load Telegram link preview thumbnail",
    { args: { source: Source } },
    ({ source }) =>
      Effect.succeed(
        source.linkPreview?.poster
          ? Msg.Poster({ url: source.linkPreview.poster })
          : Component.noop,
      ),
  );
  return Html.component({
    name: "TelegramLinkPreview",
    props: Schema.Struct({ source: Source }),
    model: Schema.Struct({
      poster: Schema.String,
      url: Schema.String,
      loading: Schema.Boolean,
      failed: Schema.Boolean,
    }),
    message: Msg,
  }).make({
    init: ($) => {
      const start = $.set({ poster: "", url: "", loading: false, failed: false });
      return $.props.source.linkPreview?.hasPhoto ? start.run(poster.make($.props)) : start;
    },
    update: ($, m) => {
      switch (m._tag) {
        case "Play":
          return $.model.loading
            ? $.model
            : $.evolve({ url: "", failed: false, loading: true }).run(video.make($.props));
        case "Ready":
          return $.evolve({ url: m.url, loading: false, failed: false });
        case "Failed":
          return $.evolve({ url: "", loading: false, failed: true });
        case "Poster":
          return $.evolve({ poster: m.url });
      }
    },
    view: (h, m) => {
      const p = h.props.source.linkPreview;
      if (!p) return h.span.attr("hidden", "");
      const href = safeExternalUrl(p.url);
      const copy = h.span
        .class("link-preview-copy")
        .children(
          p.siteName && h.small.children(p.siteName),
          h.strong.children(p.title || p.url),
          p.description && h.span.children(p.description),
        );
      const anchor = h.a
        .attr("draggable", "false")
        .attr("href", href)
        .attr("target", "_blank")
        .attr("rel", "noopener noreferrer");
      const img = h.img
        .attr("alt", "")
        .attr("draggable", "false")
        .attr("src", m.poster || undefined)
        .class(m.poster && "loaded");
      if (p.media) {
        const media = p.media;
        return h.div.class("link-preview link-preview-large link-preview-media").children(
          h.span
            .class("link-preview-media-frame")
            .style({
              aspectRatio:
                media.width && media.height ? media.width + " / " + media.height : "16 / 9",
            })
            .children(
              m.url
                ? h.video
                    .attr("src", resolveVideoUrl(m.url))
                    .attr("poster", m.poster || undefined)
                    .attr(
                      "data-duration",
                      typeof media.duration === "number" && media.duration > 0
                        ? String(media.duration)
                        : undefined,
                    )
                    .attr("controls", media.kind === "animation" ? undefined : "")
                    .attr("autoplay", "")
                    .attr("playsinline", "")
                    .attr("loop", media.kind === "animation" ? "" : undefined)
                    .attr("muted", media.kind === "animation" ? "" : undefined)
                    .attr("data-auto-muted", media.kind === "animation" ? "1" : undefined)
                    .attr("preload", "auto")
                    .attr("aria-label", p.title || media.name)
                : h.button
                    .class("link-preview-play")
                    .disabled(m.loading)
                    .attr(
                      "aria-label",
                      m.loading ? "Loading video" : m.failed ? "Retry video" : "Play video",
                    )
                    .on("click", Msg.Play())
                    .children(
                      m.poster && img,
                      h.span.children(
                        m.loading
                          ? "Loading…"
                          : m.failed
                            ? "Video unavailable · Retry"
                            : icon(h, "play"),
                      ),
                    ),
            ),
          href ? anchor.children(copy) : copy,
        );
      }
      const photo =
        p.hasPhoto && h.span.class("link-preview-photo").attr("aria-hidden", "true").children(img);
      const large =
        p.photoSize === "large" ||
        ["twitter", "x", "x (formerly twitter)", "facebook"].includes(
          p.siteName?.trim().toLowerCase() ?? "",
        );
      const cover = p.type === "video" || p.type === "gif" || p.hasEmbed;
      return href
        ? anchor
            .class(
              "link-preview",
              large && "link-preview-large",
              cover && "link-preview-video-cover",
            )
            .children(photo, copy)
        : h.div
            .class(
              "link-preview",
              large && "link-preview-large",
              cover && "link-preview-video-cover",
            )
            .children(photo, copy);
    },
  });
}
