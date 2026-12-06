import { icon } from "../ui/controls";
import { resolveVideoUrl } from "../ui/safe-link";
import { Command, Component, Mount, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Queue, Schema, Stream } from "effect";
import type { createPlayedReceipts } from "./media-api";

const playback = {
  position: Schema.Number,
  duration: Schema.Number,
  playing: Schema.Boolean,
  waiting: Schema.Boolean,
  error: Schema.Boolean,
};
const Msg = UiSchema.TaggedEnum({ Playback: playback, Played: {}, Toggle: {}, Error: {} });
const videoEvents = Mount.makeStream(
  "Observe round video playback",
  { args: {} },
  (video: HTMLVideoElement) =>
    Stream.callback<typeof Msg.Type>((queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const controller = new AbortController();
          let waiting = false;
          const sync = () =>
            Queue.offerUnsafe(
              queue,
              Msg.Playback({
                position: video.currentTime,
                duration: Number.isFinite(video.duration) ? video.duration : 0,
                playing: !video.paused && !video.ended,
                waiting,
                error: !!video.error,
              }),
            );
          for (const name of [
            "timeupdate",
            "loadedmetadata",
            "durationchange",
            "play",
            "seeked",
            "playing",
            "pause",
            "ended",
            "waiting",
            "error",
            "canplay",
          ]) {
            video.addEventListener(
              name,
              () => {
                if (name === "playing") {
                  for (const other of document.querySelectorAll<HTMLVideoElement>(
                    "video[data-round-video]",
                  ))
                    if (other !== video && !other.paused) other.pause();
                  Queue.offerUnsafe(queue, Msg.Played());
                }
                if (name === "waiting") waiting = true;
                if (["playing", "pause", "ended", "error", "canplay"].includes(name))
                  waiting = false;
                sync();
              },
              { signal: controller.signal },
            );
          }
          return () => {
            controller.abort();
            video.pause();
            video.removeAttribute("src");
            video.load();
          };
        }),
        (dispose) => Effect.sync(dispose),
      ),
    ),
);
const ring = Mount.make(
  "Round video progress",
  { args: { percent: Schema.Number } },
  (host: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const ns = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(ns, "svg");
      svg.classList.add("round-video-progress");
      svg.setAttribute("viewBox", "0 0 100 100");
      svg.setAttribute("aria-hidden", "true");
      const track = document.createElementNS(ns, "circle");
      track.setAttribute("cx", "50");
      track.setAttribute("cy", "50");
      track.setAttribute("r", "48");
      const value = track.cloneNode() as SVGCircleElement;
      track.classList.add("round-video-progress-track");
      value.setAttribute("pathLength", "100");
      svg.append(track, value);
      host.append(svg);
      yield* Effect.addFinalizer(() => Effect.sync(() => svg.remove()));
      yield* Stream.runForEach(Stream.concat(Stream.succeed(initial), changes), ({ percent }) =>
        Effect.sync(() => {
          if (percent >= 100) value.removeAttribute("stroke-dasharray");
          else value.setAttribute("stroke-dasharray", "100");
          value.setAttribute("stroke-dashoffset", String(100 - percent));
        }),
      );
      return Component.noop;
    }),
);
export function createRoundVideo(markPlayed: ReturnType<typeof createPlayedReceipts>) {
  const read = Command.make(
    "Mark played round video read",
    { args: { peerId: Schema.String, id: Schema.Number } },
    ({ peerId, id }) => {
      return Effect.tryPromise(() => markPlayed(peerId, id)).pipe(
        Effect.ignore,
        Effect.as(Component.noop),
      );
    },
  );
  const toggle = Command.make("Toggle round video", { args: { id: Schema.String } }, ({ id }) =>
    Effect.promise(async () => {
      const video = document.querySelector<HTMLVideoElement>(
        'video[data-round-video="' + CSS.escape(id) + '"]',
      );
      if (video) {
        if (!video.paused) video.pause();
        else {
          if (video.error) video.load();
          if (video.ended) video.currentTime = 0;
          try {
            await video.play();
          } catch (e) {
            if (video.isConnected && !(e instanceof DOMException && e.name === "AbortError"))
              return Msg.Error();
          }
        }
      }
      return Component.noop;
    }),
  );
  return Html.component({
    name: "Round video message",
    props: Schema.Struct({
      id: Schema.String,
      peerId: Schema.String,
      playerKey: Schema.String,
      url: Schema.String,
      unread: Schema.optional(Schema.Boolean),
      duration: Schema.Number,
    }),
    message: Msg,
    model: Schema.Struct(playback),
  }).make({
    init: () => ({ position: 0, duration: 0, playing: false, waiting: false, error: false }),
    update: {
      Playback: ($, { position, duration, playing, waiting, error }) =>
        $.evolve({ position, duration, playing, waiting, error }),
      Toggle: ($) => $.run(toggle.make({ id: $.props.playerKey })),
      Played: ($) =>
        $.props.unread
          ? $.run(read.make({ peerId: $.props.peerId, id: Number($.props.id) }))
          : $.model,
      Error: ($) => $.evolve({ error: true, waiting: false }),
    },
    view: (h, m) => {
      const duration = m.duration || h.props.duration;
      const percent =
        !m.playing && !m.waiting && !m.position && h.props.unread === false
          ? 100
          : duration
            ? (100 * Math.min(duration, m.position)) / duration
            : 0;
      return h.div
        .class("round-video-player", (m.waiting || m.error) && "round-video-feedback")
        .attr("data-playing", String(m.playing))
        .attr("data-media-unread", String(h.props.unread))
        .onMount(ring({ percent }))
        .children(
          h.video
            .attr("data-round-video", h.props.playerKey)
            .attr("src", resolveVideoUrl(h.props.url))
            .attr(
              "poster",
              h.props.url && !/[?&]fileId=/.test(h.props.url)
                ? h.props.url + (h.props.url.includes("?") ? "&" : "?") + "fileId=thumb"
                : undefined,
            )
            .attr(
              "data-duration",
              h.props.duration > 0 ? String(h.props.duration) : undefined,
            )
            .attr("playsinline", "")
            .attr("preload", "metadata")
            .attr(
              "aria-label",
              h.props.unread === undefined
                ? "Round video message"
                : h.props.unread
                  ? "Unwatched video message"
                  : "Watched video message",
            )
            .onMount(videoEvents()),
          h.button
            .class("round-video-toggle")
            .attr("type", "button")
            .attr(
              "aria-label",
              m.error
                ? "Retry video message"
                : m.playing
                  ? "Pause video message"
                  : "Play video message",
            )
            .attr("aria-busy", String(m.waiting))
            .on("click", Msg.Toggle())
            .children(
              h.span
                .class("round-video-play-icon")
                .attr("aria-hidden", "true")
                .children(
                  icon(
                    h,
                    m.error
                      ? "rotate-cw"
                      : m.waiting
                        ? "loader-circle"
                        : m.playing
                          ? "pause"
                          : "play",
                  ),
                ),
            ),
        );
    },
  });
}
