import { icon } from "../ui/controls";
import { messages } from "effectweb/advanced";
import { component, byKey, view } from "effectweb";
import { Effect, Queue, Schema, Stream } from "effect";
import type { Message } from "../types";
import {
  moreVoices,
  transcribeVoice,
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

type TranscriptState = {
  status: "idle" | "loading" | "done" | "error";
  text?: string;
  language?: string;
  error?: string;
  expanded: boolean;
};

type VoiceModel = {
  playback: VoicePlaybackState;
  transcript?: TranscriptState;
};

const Source = Schema.declare<Message>(
  (v): v is Message => !!v && typeof v === "object" && "chatId" in v && "id" in v,
);
const State = Schema.declare<VoiceModel>(
  (v): v is VoiceModel => !!v && typeof v === "object" && "playback" in v,
);
const Msg = messages({
  Changed: { state: State },
  Toggle: {},
  Seek: { position: Schema.Number },
  Speed: {},
  Close: {},
  Transcribe: {},
});
export function createVoice(
  ctx: MediaContext,
  markPlayed: ReturnType<typeof createPlayedReceipts>,
) {
  const player = createVoicePlayback();
  const transcripts = new Map<string, TranscriptState>();
  const transcriptListeners = new Map<string, Set<() => void>>();

  const notifyTranscript = (key: string) => {
    const listeners = transcriptListeners.get(key);
    if (!listeners) return;
    for (const listener of listeners) listener();
  };

  const subscribeTranscript = (key: string, listener: () => void) => {
    let set = transcriptListeners.get(key);
    if (!set) {
      set = new Set();
      transcriptListeners.set(key, set);
    }
    set.add(listener);
    return () => {
      set!.delete(listener);
      if (!set!.size) transcriptListeners.delete(key);
    };
  };

  const readTranscript = (source?: Message): TranscriptState | undefined => {
    if (!source) return undefined;
    const key = source.chatId + ":" + source.id;
    const existing = transcripts.get(key);
    if (existing) return existing;
    if (source.transcription) {
      const hydrated: TranscriptState = {
        status: "done",
        text: source.transcription.text,
        language: source.transcription.language,
        expanded: true,
      };
      transcripts.set(key, hydrated);
      return hydrated;
    }
    return undefined;
  };

  const toggleTranscript = (source: Message) => {
    const key = source.chatId + ":" + source.id;
    const current = readTranscript(source);
    if (current?.status === "loading") return;
    if (current?.status === "done") {
      transcripts.set(key, { ...current, expanded: !current.expanded });
      notifyTranscript(key);
      return;
    }
    transcripts.set(key, { status: "loading", expanded: true });
    notifyTranscript(key);
    void transcribeVoice(source.chatId, source.id)
      .then((res) => {
        if (ctx.signal.aborted) return;
        transcripts.set(key, {
          status: "done",
          text: res.text,
          language: res.language,
          expanded: true,
        });
        notifyTranscript(key);
      })
      .catch((error) => {
        if (ctx.signal.aborted) return;
        transcripts.set(key, {
          status: "error",
          error: error instanceof Error ? error.message : "Unable to transcribe",
          expanded: true,
        });
        notifyTranscript(key);
      });
  };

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
  const VoiceMemoInput = Schema.Struct({ source: Schema.optional(Source) });
  const VoiceMemoState = State;
  const Voice = component<
    { identity: string; data: typeof VoiceMemoInput.Type },
    { state: typeof VoiceMemoState.Type },
    typeof Msg.Type
  >(
    {
      identity: (input) => input.identity,
      init: ({ data: props }) => ({
        state: {
          playback: player.snapshot(),
          transcript: readTranscript(props.source),
        },
      }),
      subscriptions: ({ props: { data: props } }) =>
        byKey([
          {
            key: props.source
              ? "Observe voice playback:" + props.source.chatId + ":" + props.source.id
              : "Observe voice playback",
            stream: Stream.callback<typeof Msg.Type>((q) =>
              Effect.gen(function* () {
                const key = props.source ? props.source.chatId + ":" + props.source.id : undefined;
                let wasActive = !key || player.snapshot().track?.key === key;
                const push = () =>
                  Queue.offerUnsafe(
                    q,
                    Msg.create.Changed({
                      state: {
                        playback: player.snapshot(),
                        transcript: readTranscript(props.source),
                      },
                    }),
                  );
                const release = player.subscribe(() => {
                  const snap = player.snapshot();
                  if (key) {
                    const isActive = snap.track?.key === key;
                    if (!isActive && !wasActive) return;
                    wasActive = isActive;
                  }
                  push();
                });
                const releaseTranscript = key ? subscribeTranscript(key, push) : undefined;
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    release();
                    releaseTranscript?.();
                    if (!props.source) player.dispose();
                  }),
                );
                return yield* Effect.never;
              }),
            ),
          },
        ]),
      update: (current, m) => {
        if (m._tag === "Changed") return { model: { ...current, state: m.state } };
        return {
          model: current,
          commands: [
            {
              key: "voice-control",
              policy: "queue",
              effect: Effect.sync(() => {
                const p = current.props.data.source;
                if (m._tag === "Toggle") {
                  if (p && player.snapshot().track?.key !== p.chatId + ":" + p.id)
                    player.start(track(p), tracks(ctx.messages()));
                  else player.toggle();
                }
                if (m._tag === "Speed") player.speed();
                if (m._tag === "Seek") player.seek(m.position);
                if (m._tag === "Close") player.stop();
                if (m._tag === "Transcribe" && p) toggleTranscript(p);
              }),
            },
          ],
        };
      },
    },
    view(({ props: { data: input }, state: model }, dispatch) => {
      const m = model.playback;
      const p = input.source,
        active = !p || m.track?.key === p.chatId + ":" + p.id;
      const playing = active && m.playing,
        waiting = active && m.waiting,
        failed = active && m.error;
      const duration = (active && m.duration) || p?.media?.duration || 0,
        pos = active ? Math.max(0, Math.min(m.position, duration)) : 0;
      const progress =
        !active && p?.mediaUnread === false ? 100 : duration ? (pos * 100) / duration : 0;
      const seek = (
        <input
          type="range"
          min="0"
          max={String(duration || 1)}
          step="0.1"
          value={String(pos)}
          disabled={!active || !m.ready}
          aria-label={p ? "Seek voice message" : "Seek voice memo"}
          aria-valuetext={time(Math.floor(pos)) + " of " + time(duration)}
          onInput={(event) => {
            dispatch(Msg.create.Seek({ position: Number(event.currentTarget.value) }));
          }}
        />
      );
      if (!p)
        return (
          <div
            class={
              ["global-voice-player", m.closing && "is-closing"].filter(Boolean).join(" ") ||
              undefined
            }
            role="region"
            aria-label="Voice memo player"
            hidden={!m.track}
            style={{ transitionDuration: VOICE_DISMISS_ANIMATION_MS + "ms" }}
          >
            <button
              class="global-voice-toggle"
              aria-label={
                playing ? "Pause voice memo" : failed ? "Retry voice memo" : "Resume voice memo"
              }
              onClick={() => {
                dispatch(Msg.create.Toggle());
              }}
            >
              {icon(waiting ? "loader-circle" : playing ? "pause" : failed ? "rotate-cw" : "play")}
            </button>
            <div class="global-voice-details">
              <span class="global-voice-title">
                {failed ? "Unable to play · retry" : m.track?.label}
              </span>
              <span class="global-voice-time">
                {time(Math.floor(pos)) + " / " + time(duration)}
              </span>
            </div>
            <button
              class="global-voice-speed"
              aria-label={"Voice memo speed " + m.rate + "x"}
              onClick={() => {
                dispatch(Msg.create.Speed());
              }}
            >
              {m.rate + "×"}
            </button>
            <button
              class="global-voice-close"
              aria-label="Close voice memo player"
              onClick={() => {
                dispatch(Msg.create.Close());
              }}
            >
              {icon("x")}
            </button>
            <div class="global-voice-progress">
              <div class="global-voice-progress-track" aria-hidden="true">
                <span style={{ width: progress + "%" }} />
              </div>
              {seek}
            </div>
          </div>
        );
      const transcript = model.transcript;
      const trLoading = transcript?.status === "loading";
      const trDone = transcript?.status === "done";
      const trError = transcript?.status === "error";
      const trExpanded = Boolean(transcript?.expanded);
      const trLabel = trLoading
        ? "Transcribing voice message"
        : trError
          ? "Retry transcription"
          : trDone
            ? trExpanded
              ? "Hide transcript"
              : "Show transcript"
            : "Transcribe voice message";
      const d = voiceWaveformBars(p.media?.waveform)
        .map((height, i) => `M${i * 5 + 2.5} ${29 - height}v${height}`)
        .join(" ");
      return (
        <div
          class={
            ["voice-player", playing && "voice-playing"].filter(Boolean).join(" ") || undefined
          }
          data-media-unread={p.mediaUnread === undefined ? undefined : String(p.mediaUnread)}
        >
          <button
            class="voice-play"
            disabled={!!p.delivery}
            aria-label={
              failed
                ? "Retry voice message"
                : playing
                  ? "Pause voice message"
                  : "Play voice message"
            }
            aria-busy={String(waiting)}
            onClick={() => {
              dispatch(Msg.create.Toggle());
            }}
          >
            {icon(waiting ? "loader-circle" : playing ? "pause" : failed ? "rotate-cw" : "play")}
          </button>
          <div class="voice-track">
            <div class="voice-seek">
              <svg viewBox="0 0 240 32" preserveAspectRatio="none" aria-hidden="true">
                <path class="voice-waveform" d={d} />
                <path
                  class="voice-waveform-played"
                  d={d}
                  style={{ clipPath: "inset(0 " + (100 - progress) + "% 0 0)" }}
                />
              </svg>
              {seek}
            </div>
            <div class="voice-details">
              <span class="voice-duration">
                {failed
                  ? "Unable to play"
                  : playing || waiting || (pos > 0 && pos < duration)
                    ? time(Math.floor(pos)) + " / " + time(duration)
                    : time(duration)}
                {p.mediaUnread && (
                  <span class="voice-unheard-dot" aria-label="Unheard voice message" />
                )}
              </span>
            </div>
          </div>
          <button
            type="button"
            class={
              [
                "voice-transcribe-btn",
                trLoading && "is-loading",
                trDone && trExpanded && "is-active",
              ]
                .filter(Boolean)
                .join(" ") || undefined
            }
            aria-label={trLabel}
            title={trLabel}
            aria-busy={String(trLoading)}
            disabled={trLoading || !!p.delivery}
            onClick={() => {
              dispatch(Msg.create.Transcribe());
            }}
          >
            {trLoading ? icon("loader-circle") : <span class="voice-transcribe-glyph">{"→A"}</span>}
          </button>
          {trLoading ? (
            <div
              class={
                ["voice-transcript", "voice-transcript-loading"].filter(Boolean).join(" ") ||
                undefined
              }
              aria-live="polite"
            >
              {"Transcribing…"}
            </div>
          ) : trError ? (
            <div
              class={
                ["voice-transcript", "voice-transcript-error"].filter(Boolean).join(" ") ||
                undefined
              }
              role="status"
            >
              {transcript?.error || "Unable to transcribe"}
            </div>
          ) : trDone && trExpanded ? (
            <div
              class={
                ["voice-transcript", !transcript?.text && "voice-transcript-empty"]
                  .filter(Boolean)
                  .join(" ") || undefined
              }
            >
              {transcript?.text || "No speech detected"}
            </div>
          ) : undefined}
        </div>
      );
    }),
  );
  return {
    component: Voice,
    updateQueue: (id: string, messages: Message[]) => player.updateQueue(id, tracks(messages)),
  };
}
