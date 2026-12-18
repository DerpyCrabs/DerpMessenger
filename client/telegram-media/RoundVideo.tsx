import { domBinding, component, view } from "effectweb";
import { icon } from "../ui/controls";
import { resolveVideoUrl } from "../ui/safe-link";
import { messages } from "effectweb/advanced";
import { Effect, Queue, Schema, Stream } from "effect";
import type { createPlayedReceipts } from "./media-api";

const playback = {
  position: Schema.Number,
  duration: Schema.Number,
  playing: Schema.Boolean,
  waiting: Schema.Boolean,
  error: Schema.Boolean,
};
const Msg = messages({ Playback: playback, Played: {}, Toggle: {}, Error: {} });
const videoEvents = (video: HTMLVideoElement, current: () => (message: typeof Msg.Type) => void) =>
  Stream.callback<typeof Msg.Type>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const controller = new AbortController();
        let waiting = false;
        const sync = () =>
          Queue.offerUnsafe(
            queue,
            Msg.create.Playback({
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
                Queue.offerUnsafe(queue, Msg.create.Played());
              }
              if (name === "waiting") waiting = true;
              if (["playing", "pause", "ended", "error", "canplay"].includes(name)) waiting = false;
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
  ).pipe(Stream.runForEach((message) => Effect.sync(() => current()(message))));
export function createRoundVideo(markPlayed: ReturnType<typeof createPlayedReceipts>) {
  const read = ({ peerId, id }: { peerId: string; id: number }) => ({
    key: "Mark played round video read",
    policy: "replace" as const,
    effect: Effect.tryPromise({
      try: () => markPlayed(peerId, id),
      catch: (cause) => new Error("Could not mark video as played.", { cause }),
    }).pipe(Effect.ignore, Effect.as(undefined)),
  });
  const toggle = ({ id }: { id: string }) => ({
    key: "Toggle round video",
    policy: "replace" as const,
    effect: Effect.promise(async () => {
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
              return Msg.create.Error();
          }
        }
      }
      return undefined;
    }),
  });
  const RoundVideoInput = Schema.Struct({
    id: Schema.String,
    peerId: Schema.String,
    playerKey: Schema.String,
    url: Schema.String,
    unread: Schema.optional(Schema.Boolean),
    duration: Schema.Number,
  });
  const RoundVideoState = Schema.Struct(playback);
  return component<
    { identity: string; data: typeof RoundVideoInput.Type },
    { state: typeof RoundVideoState.Type },
    typeof Msg.Type
  >(
    {
      identity: (input) => input.identity,
      init: () => ({
        state: { position: 0, duration: 0, playing: false, waiting: false, error: false },
      }),
      update: (current, message) =>
        Msg.match(message, {
          Playback: ({ position, duration, playing, waiting, error }) => ({
            model: {
              ...current,
              state: { ...current.state, position, duration, playing, waiting, error },
            },
          }),
          Toggle: () => ({
            model: current,
            commands: [toggle({ id: current.props.data.playerKey })],
          }),
          Played: () =>
            current.props.data.unread
              ? {
                  model: current,
                  commands: [
                    read({ peerId: current.props.data.peerId, id: Number(current.props.data.id) }),
                  ],
                }
              : { model: current },
          Error: () => ({
            model: { ...current, state: { ...current.state, error: true, waiting: false } },
          }),
        }),
    },
    view(({ props: { data: input }, state: m }, dispatch) => {
      const duration = m.duration || input.duration;
      const percent =
        !m.playing && !m.waiting && !m.position && input.unread === false
          ? 100
          : duration
            ? (100 * Math.min(duration, m.position)) / duration
            : 0;
      return (
        <div
          class={
            ["round-video-player", (m.waiting || m.error) && "round-video-feedback"]
              .filter(Boolean)
              .join(" ") || undefined
          }
          data-playing={String(m.playing)}
          data-media-unread={String(input.unread)}
        >
          <svg class="round-video-progress" viewBox="0 0 100 100" aria-hidden="true">
            <circle cx="50" cy="50" r="48" class="round-video-progress-track" />
            <circle
              cx="50"
              cy="50"
              r="48"
              pathLength={100}
              stroke-dasharray={percent >= 100 ? undefined : "100"}
              stroke-dashoffset={String(100 - percent)}
            />
          </svg>
          <video
            data-round-video={input.playerKey}
            src={resolveVideoUrl(input.url)}
            poster={
              input.url && !input.url.startsWith("blob:") && !/[?&]fileId=/.test(input.url)
                ? input.url + (input.url.includes("?") ? "&" : "?") + "fileId=thumb"
                : undefined
            }
            data-duration={input.duration > 0 ? String(input.duration) : undefined}
            playsinline={true}
            preload="metadata"
            aria-label={
              input.unread === undefined
                ? "RoundVideo"
                : input.unread
                  ? "Unwatched video message"
                  : "Watched video message"
            }
            use={domBinding(dispatch, videoEvents)}
          />
          <button
            class="round-video-toggle"
            type="button"
            aria-label={
              m.error
                ? "Retry video message"
                : m.playing
                  ? "Pause video message"
                  : "Play video message"
            }
            aria-busy={String(m.waiting)}
            onClick={() => {
              dispatch(Msg.create.Toggle());
            }}
          >
            <span class="round-video-play-icon" aria-hidden="true">
              {icon(
                m.error ? "rotate-cw" : m.waiting ? "loader-circle" : m.playing ? "pause" : "play",
              )}
            </span>
          </button>
        </div>
      );
    }),
  );
}
