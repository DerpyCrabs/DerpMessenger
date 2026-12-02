import { icon } from "../ui/controls";
import { Component, Mount, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Queue, Schema, Stream } from "effect";
import type { Message } from "../types";
import {
  moreVoices,
  type createPlayedReceipts,
  type MediaContext,
  type VoicePage,
} from "./media-api";
import {
  createVoicePlayback,
  VOICE_DISMISS_ANIMATION_MS,
  type VoicePlaybackState,
  type VoiceTrack,
} from "../../telegram/src/ui/media/voicePlayback";
import { voiceWaveformBars } from "../../telegram/src/ui/media/voiceWaveform";
import { formatMediaDuration as time } from "../../telegram/src/ui/media/mediaPresentation";

const Source = Schema.declare<Message>(
  (v): v is Message => !!v && typeof v === "object" && "chatId" in v && "id" in v,
);
const State = Schema.declare<VoicePlaybackState>(
  (v): v is VoicePlaybackState => !!v && typeof v === "object" && "position" in v && "rate" in v,
);
const Msg = UiSchema.TaggedEnum({
  Changed: { state: State },
  Toggle: {},
  Seek: { position: Schema.Number },
  Speed: {},
  Close: {},
});
const wave = Mount.make(
  "Paint Telegram waveform",
  { args: { d: Schema.String, clip: Schema.Number } },
  (element: HTMLElement, initial, changes) =>
    Effect.gen(function* () {
      const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      svg.setAttribute("viewBox", "0 0 240 32");
      svg.setAttribute("preserveAspectRatio", "none");
      svg.setAttribute("aria-hidden", "true");
      const paths = ["voice-waveform", "voice-waveform-played"].map((name) => {
        const p = document.createElementNS(svg.namespaceURI!, "path");
        p.setAttribute("class", name);
        svg.append(p);
        return p;
      });
      element.append(svg);
      yield* Effect.addFinalizer(() => Effect.sync(() => svg.remove()));
      yield* Stream.runForEach(Stream.concat(Stream.succeed(initial), changes), ({ d, clip }) =>
        Effect.sync(() => {
          for (const path of paths) path.setAttribute("d", d);
          paths[1]!.setAttribute("style", "clip-path: inset(0 " + clip + "% 0 0)");
        }),
      );
      return Component.noop;
    }),
);

export function createVoice(
  ctx: MediaContext,
  markPlayed: ReturnType<typeof createPlayedReceipts>,
) {
  const player = createVoicePlayback();
  ctx.signal.addEventListener("abort", () => player.dispose(), { once: true });
  const track = (message: Message): VoiceTrack => {
    const key = message.chatId + ":" + message.id;
    return {
      key,
      id: Number(message.id),
      peerId: message.chatId,
      label: ctx.title(message.chatId),
      duration: message.media?.duration ?? 0,
      unheard: !message.mine && !!message.mediaUnread,
      load: async () => {
        if (!message.attachment) throw Error("Voice message unavailable");
        return message.attachment;
      },
      heard: () => {
        if (message.mediaUnread)
          void markPlayed(message.chatId, Number(message.id)).catch(() => {});
      },
      next: async (heard) => {
        if (!navigator.onLine) return;
        let offset: VoicePage["nextOffset"], candidate: Message | undefined;
        const seen = new Set<number>();
        while (player.snapshot().track?.key === key) {
          const page = await moreVoices(message.chatId, offset);
          for (const item of page.messages)
            if (
              item.kind === "voice" &&
              !item.mine &&
              item.mediaUnread &&
              Number(item.id) > Number(message.id) &&
              !heard.has(item.chatId + ":" + item.id) &&
              (!candidate || Number(item.id) < Number(candidate.id))
            )
              candidate = item;
          if (
            !page.hasMore ||
            !page.nextOffset ||
            page.messages.some((m) => Number(m.id) <= Number(message.id)) ||
            seen.has(page.nextOffset.messageId)
          )
            break;
          offset = page.nextOffset;
          seen.add(offset.messageId);
        }
        return candidate ? track(candidate) : undefined;
      },
    };
  };
  const tracks = (messages: readonly Message[]) =>
    messages.filter((m) => m.kind === "voice").map(track);
  const component = Html.component({
    name: "VoiceMemo",
    props: Schema.Struct({ source: Schema.optional(Source) }),
    model: State,
    message: Msg,
  }).make({
    init: () => player.snapshot(),
    subscriptions: ({ props }) => [
      Subscription.make(
        "Observe voice playback",
        Stream.callback<typeof Msg.Type>((q) =>
          Effect.gen(function* () {
            const release = player.subscribe(() =>
              Queue.offerUnsafe(q, Msg.Changed({ state: player.snapshot() })),
            );
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                release();
                if (!props.source) player.dispose();
              }),
            );
            return yield* Effect.never;
          }),
        ),
      ),
    ],
    update: ($, m) => {
      if (m._tag === "Changed") return $.set(m.state);
      const p = $.props.source;
      if (m._tag === "Toggle") {
        if (p && player.snapshot().track?.key !== p.chatId + ":" + p.id)
          player.start(track(p), tracks(ctx.messages()));
        else player.toggle();
      }
      if (m._tag === "Speed") player.speed();
      if (m._tag === "Seek") player.seek(m.position);
      if (m._tag === "Close") player.stop();
      return $.model;
    },
    view: (h, m) => {
      const p = h.props.source,
        active = !p || m.track?.key === p.chatId + ":" + p.id;
      const playing = active && m.playing,
        waiting = active && m.waiting,
        failed = active && m.error;
      const duration = (active && m.duration) || p?.media?.duration || 0,
        pos = active ? Math.max(0, Math.min(m.position, duration)) : 0;
      const progress =
        !active && p?.mediaUnread === false ? 100 : duration ? (pos * 100) / duration : 0;
      const seek = h.input
        .attr("type", "range")
        .attr("min", "0")
        .attr("max", String(duration || 1))
        .attr("step", "0.1")
        .value(String(pos))
        .disabled(!active || !m.ready)
        .attr("aria-label", p ? "Seek voice message" : "Seek voice memo")
        .attr("aria-valuetext", time(Math.floor(pos)) + " of " + time(duration))
        .on("input", (e) => Msg.Seek({ position: Number(e.value) }));
      if (!p)
        return h.div
          .class("global-voice-player", m.closing && "is-closing")
          .attr("role", "region")
          .attr("aria-label", "Voice memo player")
          .attr("hidden", m.track ? undefined : "")
          .style({ transitionDuration: VOICE_DISMISS_ANIMATION_MS + "ms" })
          .children(
            h.button
              .class("global-voice-toggle")
              .attr(
                "aria-label",
                playing ? "Pause voice memo" : failed ? "Retry voice memo" : "Resume voice memo",
              )
              .on("click", Msg.Toggle())
              .children(
                icon(
                  h,
                  waiting ? "loader-circle" : playing ? "pause" : failed ? "rotate-cw" : "play",
                ),
              ),
            h.div
              .class("global-voice-details")
              .children(
                h.span
                  .class("global-voice-title")
                  .children(failed ? "Unable to play · retry" : m.track?.label),
                h.span
                  .class("global-voice-time")
                  .children(time(Math.floor(pos)) + " / " + time(duration)),
              ),
            h.button
              .class("global-voice-speed")
              .attr("aria-label", "Voice memo speed " + m.rate + "x")
              .on("click", Msg.Speed())
              .children(m.rate + "×"),
            h.button
              .class("global-voice-close")
              .attr("aria-label", "Close voice memo player")
              .on("click", Msg.Close())
              .children(icon(h, "x")),
            h.div.class("global-voice-progress").children(
              h.div
                .class("global-voice-progress-track")
                .attr("aria-hidden", "true")
                .children(h.span.style({ width: progress + "%" })),
              seek,
            ),
          );
      const d = voiceWaveformBars(p.media?.waveform)
        .map((height, i) => `M${i * 5 + 2.5} ${29 - height}v${height}`)
        .join(" ");
      return h.div
        .class("voice-player", playing && "voice-playing")
        .attr("data-media-unread", p.mediaUnread === undefined ? undefined : String(p.mediaUnread))
        .children(
          h.button
            .class("voice-play")
            .attr(
              "aria-label",
              failed
                ? "Retry voice message"
                : playing
                  ? "Pause voice message"
                  : "Play voice message",
            )
            .attr("aria-busy", String(waiting))
            .on("click", Msg.Toggle())
            .children(
              icon(
                h,
                waiting ? "loader-circle" : playing ? "pause" : failed ? "rotate-cw" : "play",
              ),
            ),
          h.div.class("voice-track").children(
            h.div
              .class("voice-seek")
              .onMount(wave({ d, clip: 100 - progress }))
              .children(seek),
            h.div
              .class("voice-details")
              .children(
                h.span
                  .class("voice-duration")
                  .children(
                    failed
                      ? "Unable to play"
                      : playing || waiting || (pos > 0 && pos < duration)
                        ? time(Math.floor(pos)) + " / " + time(duration)
                        : time(duration),
                    p.mediaUnread &&
                      h.span.class("voice-unheard-dot").attr("aria-label", "Unheard voice message"),
                  ),
              ),
          ),
        );
    },
  });
  return {
    component,
    updateQueue: (id: string, messages: Message[]) => player.updateQueue(id, tracks(messages)),
  };
}
