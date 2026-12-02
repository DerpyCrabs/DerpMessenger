import { Subscription } from "@effect/ui";
import { Context, Effect, Layer, Queue, Stream } from "effect";
import { WorkspaceMessage, type StreamChange, type WorkspaceMessageType } from "./model";

export interface WorkspaceEventSourceService {
  readonly events: Stream.Stream<WorkspaceMessageType, never>;
}

export class WorkspaceEventSource extends Context.Service<
  WorkspaceEventSource,
  WorkspaceEventSourceService
>()("derpmessenger/WorkspaceEventSource") {
  static readonly browser = (url = "/api/events") =>
    Layer.succeed(WorkspaceEventSource, {
      events: Stream.callback<WorkspaceMessageType>((queue) =>
        Effect.gen(function* () {
          let closed = false;
          let source: EventSource | undefined;
          let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
          let watchdogTimer: ReturnType<typeof setInterval> | undefined;
          let backoffMs = 500;
          let knownBuildId = "";

          const clearReconnect = () => {
            if (reconnectTimer !== undefined) {
              clearTimeout(reconnectTimer);
              reconnectTimer = undefined;
            }
          };

          const closeSource = () => {
            if (!source) return;
            source.removeEventListener("ready", onReady);
            source.removeEventListener("change", onChange);
            source.removeEventListener("error", onError);
            source.close();
            source = undefined;
          };

          const scheduleReconnect = (immediate = false) => {
            if (closed) return;
            clearReconnect();
            const delay = immediate ? 0 : backoffMs;
            if (!immediate) backoffMs = Math.min(backoffMs * 2, 10_000);
            reconnectTimer = setTimeout(() => {
              reconnectTimer = undefined;
              connect();
            }, delay);
          };

          const onReady = (event: MessageEvent) => {
            backoffMs = 500;
            clearReconnect();
            try {
              const parsed = JSON.parse(String(event.data || "{}"));
              const buildId = typeof parsed?.buildId === "string" ? parsed.buildId : "";
              if (buildId) {
                if (!knownBuildId) knownBuildId = buildId;
                else if (knownBuildId !== buildId) {
                  knownBuildId = buildId;
                  Queue.offerUnsafe(queue, WorkspaceMessage.ClientUpdateAvailable({ buildId }));
                }
              }
            } catch {
              /* Ignore non-JSON ready payloads. */
            }
            Queue.offerUnsafe(queue, WorkspaceMessage.StreamReady());
          };

          const onError = () => {
            Queue.offerUnsafe(queue, WorkspaceMessage.StreamDisconnected());
            closeSource();
            scheduleReconnect(false);
          };

          const onChange = (event: MessageEvent) => {
            try {
              const change = JSON.parse(String(event.data)) as StreamChange;
              Queue.offerUnsafe(queue, WorkspaceMessage.StreamChange({ change }));
            } catch {
              Queue.offerUnsafe(queue, WorkspaceMessage.StreamMalformed());
            }
          };

          const connect = () => {
            if (closed) return;
            closeSource();
            try {
              source = new EventSource(url);
              source.addEventListener("ready", onReady);
              source.addEventListener("change", onChange);
              source.addEventListener("error", onError);
            } catch {
              Queue.offerUnsafe(queue, WorkspaceMessage.StreamDisconnected());
              scheduleReconnect(false);
            }
          };

          const onWake = () => {
            if (closed || (typeof document !== "undefined" && document.hidden)) return;
            if (!source || source.readyState === EventSource.CLOSED) {
              backoffMs = 500;
              scheduleReconnect(true);
            }
          };

          if (typeof window !== "undefined") {
            window.addEventListener("online", onWake);
          }
          if (typeof document !== "undefined") {
            document.addEventListener("visibilitychange", onWake);
          }

          connect();
          watchdogTimer = setInterval(() => {
            if (closed) return;
            if (!source || source.readyState === EventSource.CLOSED) {
              scheduleReconnect(true);
            }
          }, 15_000);

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              closed = true;
              clearReconnect();
              if (watchdogTimer !== undefined) clearInterval(watchdogTimer);
              closeSource();
              if (typeof window !== "undefined") {
                window.removeEventListener("online", onWake);
              }
              if (typeof document !== "undefined") {
                document.removeEventListener("visibilitychange", onWake);
              }
            }),
          );
        }),
      ),
    });

  static readonly fromStream = (events: Stream.Stream<WorkspaceMessageType, never>) =>
    Layer.succeed(WorkspaceEventSource, { events });
}

export const workspaceEventsSubscription = Subscription.make(
  "workspace-events",
  Stream.unwrap(
    Effect.gen(function* () {
      const service = yield* WorkspaceEventSource;
      return service.events;
    }),
  ),
);
