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
          let connectStartedAt = 0;
          let lastActivityAt = 0;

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
            source.removeEventListener("ping", onPing);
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

          const onPing = () => {
            lastActivityAt = Date.now();
          };

          const onReady = (event: MessageEvent) => {
            backoffMs = 500;
            lastActivityAt = Date.now();
            clearReconnect();
            try {
              const parsed = JSON.parse(String(event.data || "{}"));
              const buildId = typeof parsed?.buildId === "string" ? parsed.buildId : "";
              if (buildId) {
                if (!knownBuildId) knownBuildId = buildId;
                else if (knownBuildId !== buildId) {
                  knownBuildId = buildId;
                  Queue.offerUnsafe(
                    queue,
                    WorkspaceMessage.create.ClientUpdateAvailable({ buildId }),
                  );
                }
              }
            } catch {
              /* Ignore non-JSON ready payloads. */
            }
            Queue.offerUnsafe(queue, WorkspaceMessage.create.StreamReady());
          };

          const onError = () => {
            Queue.offerUnsafe(queue, WorkspaceMessage.create.StreamDisconnected());
            closeSource();
            scheduleReconnect(false);
          };

          const onChange = (event: MessageEvent) => {
            lastActivityAt = Date.now();
            try {
              const change = JSON.parse(String(event.data)) as StreamChange;
              Queue.offerUnsafe(queue, WorkspaceMessage.create.StreamChange({ change }));
            } catch {
              Queue.offerUnsafe(queue, WorkspaceMessage.create.StreamMalformed());
            }
          };

          const connect = () => {
            if (closed) return;
            closeSource();
            connectStartedAt = Date.now();
            lastActivityAt = connectStartedAt;
            try {
              source = new EventSource(url);
              source.addEventListener("ready", onReady);
              source.addEventListener("change", onChange);
              source.addEventListener("ping", onPing);
              source.addEventListener("error", onError);
            } catch {
              Queue.offerUnsafe(queue, WorkspaceMessage.create.StreamDisconnected());
              scheduleReconnect(false);
            }
          };

          const isStale = (now: number) => {
            if (!source || source.readyState === EventSource.CLOSED) return true;
            if (source.readyState === EventSource.CONNECTING && now - connectStartedAt > 12_000) {
              return true;
            }
            if (
              source.readyState === EventSource.OPEN &&
              lastActivityAt > 0 &&
              now - lastActivityAt > 50_000
            ) {
              return true;
            }
            return false;
          };

          const onWake = () => {
            if (closed || (typeof document !== "undefined" && document.hidden)) return;
            if (isStale(Date.now())) {
              backoffMs = 500;
              scheduleReconnect(true);
            }
          };

          const onPageHide = (event: PageTransitionEvent) => {
            if (!event.persisted) closed = true;
            clearReconnect();
            closeSource();
          };

          const onPageShow = () => {
            closed = false;
            if (isStale(Date.now())) {
              backoffMs = 500;
              scheduleReconnect(true);
            }
          };

          if (typeof window !== "undefined") {
            window.addEventListener("online", onWake);
            window.addEventListener("pagehide", onPageHide);
            window.addEventListener("pageshow", onPageShow);
          }
          if (typeof document !== "undefined") {
            document.addEventListener("visibilitychange", onWake);
          }

          connect();
          watchdogTimer = setInterval(() => {
            if (closed) return;
            if (isStale(Date.now())) {
              Queue.offerUnsafe(queue, WorkspaceMessage.create.StreamDisconnected());
              closeSource();
              scheduleReconnect(true);
            }
          }, 10_000);

          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              closed = true;
              clearReconnect();
              if (watchdogTimer !== undefined) clearInterval(watchdogTimer);
              closeSource();
              if (typeof window !== "undefined") {
                window.removeEventListener("online", onWake);
                window.removeEventListener("pagehide", onPageHide);
                window.removeEventListener("pageshow", onPageShow);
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

export const workspaceEventsSubscription = {
  key: "workspace-events",
  stream: Stream.unwrap(
    Effect.gen(function* () {
      const service = yield* WorkspaceEventSource;
      return service.events;
    }),
  ),
};
