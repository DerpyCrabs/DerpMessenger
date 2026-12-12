import { setTimeout as delay } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { RocketError, type RocketLogger, type RocketMessage, type RocketSession } from "./index.ts";

export type RocketEvent =
  | { type: "ready" | "resync" }
  | { type: "message"; roomId: string; message: RocketMessage }
  | { type:"activity";roomId:string;name:string;activities:string[];threadId?:string }
  | { type: "delete"; roomId: string; messageId: string }
  | {
      type: "rooms";
      collection: "subscriptions" | "rooms";
      action: string;
      item: Record<string, unknown>;
    };

type StreamEvent = { collection?: string; fields?: { eventName?: string; args?: unknown[] } };
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
export function decodeEvent(
  frame: StreamEvent,
  userId: string,
  rooms: ReadonlySet<string>,
): RocketEvent | undefined {
  const { eventName = "", args = [] } = frame.fields ?? {};
  const [first, second] = args;
  if (
    frame.collection === "stream-room-messages" &&
    rooms.has(eventName) &&
    object(first) &&
    first.rid === eventName &&
    typeof first._id === "string"
  ) {
    return { type: "message", roomId: eventName, message: first as RocketMessage };
  }
  if(frame.collection==="stream-notify-room" && eventName.endsWith("/user-activity")) {
    const roomId=eventName.slice(0,-"/user-activity".length);
    const extras=args[2];
    if(rooms.has(roomId) && typeof first==="string" && Array.isArray(second))return {
      type:"activity",roomId,name:first,activities:second.filter((a):a is string=>typeof a==="string"),
      ...(object(extras) && typeof extras.tmid==="string"?{threadId:extras.tmid}:{})
    };
  }
  if (frame.collection === "stream-notify-room" && eventName.endsWith("/deleteMessage")) {
    const roomId = eventName.slice(0, -"/deleteMessage".length);
    if (rooms.has(roomId) && object(first) && typeof first._id === "string") {
      return { type: "delete", roomId, messageId: first._id };
    }
  }
  if (frame.collection === "stream-notify-user" && typeof first === "string" && object(second)) {
    if (
      eventName === userId + "/subscriptions-changed" ||
      eventName === userId + "/rooms-changed"
    ) {
      return {
        type: "rooms",
        collection: eventName.endsWith("/rooms-changed") ? "rooms" : "subscriptions",
        action: first,
        item: second,
      };
    }
  }
}

export async function streamUpdates(
  base: string,
  session: RocketSession,
  roomIds: readonly string[],
  notify: (event: RocketEvent) => void,
  signal: AbortSignal,
  activity?: EventTarget,
  options?: { heartbeatMs?: number; pongTimeoutMs?: number; logger?: RocketLogger },
) {
  const rooms = new Set(roomIds);
  const endpoint = new URL(base + "/websocket");
  endpoint.protocol = endpoint.protocol === "https:" ? "wss:" : "ws:";
  const heartbeatMs = options?.heartbeatMs ?? 25_000;
  const pongTimeoutMs = options?.pongTimeoutMs ?? 10_000;
  const logger = options?.logger;
  let backoff = 500;
  let everReady = false;

  while (!signal.aborted) {
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(endpoint);
      const pending = new Map<string, { name: string; roomId?: string }>();
      const droppedRooms = new Set<string>();
      const pendingTyping = new Map<string, { roomId: string; event: string }>();
      let settled = false;
      let authed = false;
      let ready = false;
      let pongTimer: ReturnType<typeof setTimeout> | undefined;
      const end = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (pongTimer !== undefined) clearTimeout(pongTimer);
        signal.removeEventListener("abort", abort);
        activity?.removeEventListener("typing",typing);
        socket.onclose = socket.onmessage = socket.onopen = socket.onerror = null;
        if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
          socket.close();
        if (error) reject(error);
        else resolve();
      };
      const abort = () => end();
      let timer: ReturnType<typeof setTimeout> = setTimeout(abort, 15_000);
      const send = (frame: object) => {
        if (socket.readyState !== WebSocket.OPEN) return;
        socket.send(JSON.stringify(frame));
      };
      const armHeartbeat = () => {
        if (settled) return;
        clearTimeout(timer);
        if (pongTimer !== undefined) {
          clearTimeout(pongTimer);
          pongTimer = undefined;
        }
        timer = setTimeout(() => {
          if (settled || socket.readyState !== WebSocket.OPEN) {
            abort();
            return;
          }
          send({ msg: "ping", id: randomUUID() });
          pongTimer = setTimeout(abort, pongTimeoutMs);
        }, heartbeatMs);
      };
      const trackTyping = (reqId: string, roomId: string, eventName: string) => {
        pendingTyping.set(reqId, { roomId, event: eventName });
        if (pendingTyping.size > 100) {
          const oldest = pendingTyping.keys().next().value;
          if (oldest !== undefined) pendingTyping.delete(oldest);
        }
      };
      const typing=(event:Event)=>{
        const {id,name,active,threadId}=(event as CustomEvent).detail;
        if(!authed || droppedRooms.has(id) || socket.readyState !== WebSocket.OPEN) {
          logger?.debug?.("ddp.typing_skipped", {
            roomId: id,
            authed,
            dropped: droppedRooms.has(id),
            readyState: socket.readyState,
          });
          return;
        }
        const activityId = randomUUID();
        trackTyping(activityId, id, "user-activity");
        send({
          msg: "method",
          id: activityId,
          method: "stream-notify-room",
          params: [id + "/user-activity", name, active ? ["user-typing"] : [], threadId ? { tmid: threadId } : {}],
        });
        if (!threadId) {
          const legacyId = randomUUID();
          trackTyping(legacyId, id, "typing");
          send({
            msg: "method",
            id: legacyId,
            method: "stream-notify-room",
            params: [id + "/typing", name, Boolean(active)],
          });
        }
      };
      const subscribe = (name: string, key: string, roomId?: string) => {
        const id = randomUUID();
        pending.set(id, { name, roomId });
        send({ msg: "sub", id, name, params: [key, false] });
      };
      const finishHandshakeIfReady = () => {
        if (pending.size) return;
        ready = true;
        backoff = 500;
        logger?.debug?.("ddp.ready", { roomCount: rooms.size, droppedCount: droppedRooms.size });
        notify({ type: everReady ? "resync" : "ready" });
        everReady = true;
        armHeartbeat();
      };
      signal.addEventListener("abort", abort, { once: true });
      socket.onclose = abort;
      socket.onerror = abort;
      socket.onopen = () => send({ msg: "connect", version: "1", support: ["1"] });
      socket.onmessage = (event) => {
        try {
          const frame = JSON.parse(String(event.data), (_key, value) => {
            if (
              object(value) &&
              Object.keys(value).length === 1 &&
              typeof value.$date === "number"
            ) {
              return new Date(value.$date).toISOString();
            }
            return value;
          });
          if (!settled) {
            if (ready) armHeartbeat();
            else timer.refresh();
          }
          if (frame.msg === "ping") {
            send({ msg: "pong", id: frame.id });
          } else if (frame.msg === "pong") {
            // Heartbeat acknowledged; armHeartbeat() above already reset timers.
          } else if (frame.msg === "connected") {
            send({
              msg: "method",
              method: "login",
              id: "auth",
              params: [{ resume: session.authToken }],
            });
          } else if (frame.msg === "result" && frame.id === "auth") {
            if (frame.error || frame.result?.id !== session.userId) {
              end(
                new RocketError(
                  401,
                  "invalid-session",
                  "Rocket.Chat rejected the realtime session",
                ),
              );
              return;
            }
            authed = true;
            activity?.addEventListener("typing", typing);
            subscribe("stream-notify-user", session.userId + "/rooms-changed");
            subscribe("stream-notify-user", session.userId + "/subscriptions-changed");
            for (const id of rooms) {
              subscribe("stream-room-messages", id, id);
              subscribe("stream-notify-room", id + "/deleteMessage", id);
              subscribe("stream-notify-room", id + "/user-activity", id);
            }
          } else if (frame.msg === "result" && typeof frame.id === "string" && pendingTyping.has(frame.id)) {
            const meta = pendingTyping.get(frame.id)!;
            pendingTyping.delete(frame.id);
            if (frame.error) {
              logger?.warn?.("ddp.typing_error", {
                roomId: meta.roomId,
                event: meta.event,
                error: frame.error,
              });
            }
          } else if (frame.msg === "nosub") {
            const sub = typeof frame.id === "string" ? pending.get(frame.id) : undefined;
            if (sub?.roomId) {
              pending.delete(frame.id);
              if (sub.name === "stream-room-messages") {
                rooms.delete(sub.roomId);
                droppedRooms.add(sub.roomId);
              }
              finishHandshakeIfReady();
            } else {
              end(
                new RocketError(
                  403,
                  "subscription-rejected",
                  "Rocket.Chat refused a realtime subscription",
                ),
              );
            }
          } else if (frame.msg === "ready" && pending.size) {
            for (const id of frame.subs ?? []) pending.delete(id);
            finishHandshakeIfReady();
          } else if (frame.msg === "changed") {
            const update = decodeEvent(frame, session.userId, rooms);
            if (update) notify(update);
          }
        } catch (cause) {
          end(cause instanceof Error ? cause : new Error("Invalid Rocket.Chat realtime frame"));
        }
      };
      if (signal.aborted) abort();
    });
    if (!signal.aborted) {
      await delay(backoff, undefined, { signal }).catch((error) => {
        if (!signal.aborted) throw error;
      });
      backoff = Math.min(15_000, backoff * 2);
    }
  }
}
