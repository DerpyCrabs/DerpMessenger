import { icon } from "../ui/controls";
import { resolveVideoUrl } from "../ui/safe-link";
import { messages } from "effectweb/advanced";
import { component, view } from "effectweb";
import { Effect, Schema } from "effect";
import type { Message } from "../types";

import { safeExternalUrl } from "../../telegram/src/ui/shared/safeUrl";

const Source = Schema.declare<Message>(
  (x): x is Message =>
    !!x && typeof x === "object" && "id" in x && "chatId" in x && "linkPreview" in x,
);
const Msg = messages({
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
  const video = ({ source }: { source: typeof Source.Type }) => ({
    key: "Play Telegram link preview",
    policy: "replace" as const,
    effect: Effect.succeed(
      source.attachment ? Msg.create.Ready({ url: source.attachment }) : Msg.create.Failed(),
    ),
  });
  const TelegramLinkPreviewInput = Schema.Struct({ source: Source });
  const TelegramLinkPreviewState = Schema.Struct({
    poster: Schema.String,
    url: Schema.String,
    loading: Schema.Boolean,
    failed: Schema.Boolean,
  });
  return component<
    { identity: string; data: typeof TelegramLinkPreviewInput.Type },
    { state: typeof TelegramLinkPreviewState.Type },
    typeof Msg.Type
  >(
    {
      identity: (input) => input.identity,
      init: ({ data: props }) => ({
        state: {
          poster: props.source.linkPreview?.hasPhoto ? (props.source.linkPreview.poster ?? "") : "",
          url: "",
          loading: false,
          failed: false,
        },
      }),
      update: (current, m) => {
        switch (m._tag) {
          case "Play":
            return current.state.loading
              ? { model: current }
              : {
                  model: {
                    ...current,
                    state: { ...current.state, url: "", failed: false, loading: true },
                  },
                  commands: [video(current.props.data)],
                };
          case "Ready":
            return {
              model: {
                ...current,
                state: { ...current.state, url: m.url, loading: false, failed: false },
              },
            };
          case "Failed":
            return {
              model: {
                ...current,
                state: { ...current.state, url: "", loading: false, failed: true },
              },
            };
          case "Poster":
            return { model: { ...current, state: { ...current.state, poster: m.url } } };
        }
      },
    },
    view(({ props: { data: input }, state: m }, dispatch) => {
      const p = input.source.linkPreview;
      if (!p) return <span hidden={true} />;
      const href = safeExternalUrl(p.url);
      const copy = (
        <span class="link-preview-copy">
          {p.siteName && <small>{p.siteName}</small>}
          <strong>{p.title || p.url}</strong>
          {p.description && <span>{p.description}</span>}
        </span>
      );
      const anchor = { draggable: false, href, target: "_blank", rel: "noopener noreferrer" };
      const img = (
        <img
          alt=""
          draggable="false"
          src={m.poster || undefined}
          class={(m.poster && "loaded") || undefined}
        />
      );
      if (p.media) {
        const media = p.media;
        return (
          <div class="link-preview link-preview-large link-preview-media">
            <span
              class="link-preview-media-frame"
              style={{
                aspectRatio:
                  media.width && media.height ? media.width + " / " + media.height : "16 / 9",
              }}
            >
              {m.url ? (
                <video
                  src={resolveVideoUrl(m.url)}
                  poster={m.poster || undefined}
                  data-duration={
                    typeof media.duration === "number" && media.duration > 0
                      ? String(media.duration)
                      : undefined
                  }
                  controls={(media.kind === "animation" ? undefined : "") != null}
                  autoplay={true}
                  playsinline={true}
                  loop={(media.kind === "animation" ? "" : undefined) != null}
                  muted={(media.kind === "animation" ? "" : undefined) != null}
                  data-auto-muted={media.kind === "animation" ? "1" : undefined}
                  preload="auto"
                  aria-label={p.title || media.name}
                />
              ) : (
                <button
                  class="link-preview-play"
                  disabled={m.loading}
                  aria-label={m.loading ? "Loading video" : m.failed ? "Retry video" : "Play video"}
                  onClick={() => {
                    dispatch(Msg.create.Play());
                  }}
                >
                  {m.poster && img}
                  <span>
                    {m.loading ? "Loading…" : m.failed ? "Video unavailable · Retry" : icon("play")}
                  </span>
                </button>
              )}
            </span>
            {href ? <a {...anchor}>{copy}</a> : copy}
          </div>
        );
      }
      const photo = p.hasPhoto && (
        <span class="link-preview-photo" aria-hidden="true">
          {img}
        </span>
      );
      const large =
        p.photoSize === "large" ||
        ["twitter", "x", "x (formerly twitter)", "facebook"].includes(
          p.siteName?.trim().toLowerCase() ?? "",
        );
      const cover = p.type === "video" || p.type === "gif" || p.hasEmbed;
      return href ? (
        <a
          {...anchor}
          class={[
            "link-preview",
            large && "link-preview-large",
            cover && "link-preview-video-cover",
          ]
            .filter(Boolean)
            .join(" ")}
        >
          {photo}
          {copy}
        </a>
      ) : (
        <div
          class={
            ["link-preview", large && "link-preview-large", cover && "link-preview-video-cover"]
              .filter(Boolean)
              .join(" ") || undefined
          }
        >
          {photo}
          {copy}
        </div>
      );
    }),
  );
}
