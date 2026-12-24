import { streamUpdates, type RocketEvent } from "./updates.ts";
export type { RocketEvent };

export interface RocketSession {
  userId: string;
  authToken: string;
  oauth?: boolean;
}
export interface RocketFile {
  _id: string;
  name: string;
  type?: string;
  size?: number;
}
type Page = { count?: number; offset?: number };
export type ChannelType = "c" | "p";
function family(type: ChannelType) {
  if (type === "c") return "channels";
  if (type === "p") return "groups";
  throw new RocketError(400, "invalid-room-type", "Expected a channel or private group");
}
function collectQuotedAttachmentFiles(
  attachments: unknown,
  depth = 0,
  insideQuote = false,
  out: RocketFile[] = [],
): RocketFile[] {
  if (!Array.isArray(attachments) || depth > 3) return out;
  for (const item of attachments) {
    if (!item || typeof item !== "object") continue;
    const a = item as Record<string, unknown>;
    const isQuote = insideQuote || Boolean(a.message_link || a.author_name || a.author_icon);
    if (isQuote) {
      for (const rawUrl of [a.image_url, a.video_url, a.audio_url, a.title_link]) {
        if (typeof rawUrl !== "string" || !rawUrl.trim()) continue;
        try {
          const parsed = new URL(rawUrl, "http://localhost");
          const match = /^\/file-upload\/([^/]+)(?:\/([^/]+))?\/?$/.exec(parsed.pathname);
          if (!match) continue;
          const id = decodeURIComponent(match[1]!);
          const name = match[2]
            ? decodeURIComponent(match[2])
            : typeof a.title === "string"
              ? a.title
              : "";
          if (id && name && !out.some((entry) => entry._id === id)) {
            out.push({ _id: id, name });
          }
        } catch {}
      }
    }
    if (Array.isArray(a.attachments) && a.attachments.length) {
      collectQuotedAttachmentFiles(a.attachments, depth + 1, isQuote, out);
    }
  }
  return out;
}

function segment(value: string) {
  if (!value || value === "." || value === ".." || /[/\\\u0000-\u001f]/.test(value)) {
    throw new RocketError(400, "invalid-file-path", "Invalid file path segment");
  }
  return encodeURIComponent(value);
}
export interface RocketMessage {
  _id: string;
  rid: string;
  msg: string;
  file?: RocketFile;
  files?: RocketFile[];
  ts: string;
  _updatedAt?: string;
  tmid?: string;
  u: { _id: string; username: string; name?: string };
  reactions?: Record<string, { usernames: string[] }>;
  [key: string]: unknown;
}
type RoomDocument = {
  _id: string;
  name?: string;
  fname?: string;
  t: string;
  [key: string]: unknown;
};
type Subscription = {
  rid: string;
  name?: string;
  fname?: string;
  t: string;
  unread?: number;
  [key: string]: unknown;
};
export interface RocketRoom {
  id: string;
  name: string;
  type: string;
  unread: number;
  raw: RoomDocument | null;
  subscription: Subscription;
}
export interface HistoryOptions {
  count?: number;
  cursor?: string;
  previous?: string;
  next?: string;
  aroundId?: string;
  showThreadMessages?: boolean;
}
export type HistoryPage = {
  messages: RocketMessage[];
  cursor: { next: string | null; previous: string | null };
  firstUnread?: RocketMessage;
  unreadNotLoaded?: number;
};
export type ThreadPage = {
  messages: RocketMessage[];
  count: number;
  offset: number;
  total: number;
};
export type RocketVideoConference = {
  _id?: string;
  rid?: string;
  url?: string;
  providerName?: string;
  title?: string;
  status?: number;
  endedAt?: string;
  users?: { _id?: string; userId?: string; name?: string; username?: string; ts?: string }[];
  call?: RocketVideoConference;
  [key: string]: unknown;
};
export type RocketUserInfo = {
  _id?: string;
  name?: string;
  username?: string;
  status?: string;
  statusText?: string;
  utcOffset?: number;
  bio?: string;
  active?: boolean;
  roles?: string[];
  [key: string]: unknown;
};
export class RocketError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryAt?: number;
  constructor(status: number, code: string, message: string, retryAt?: number) {
    super(message);
    this.name = "RocketError";
    this.status = status;
    this.code = code;
    if (retryAt !== undefined) this.retryAt = retryAt;
  }
}

export function serverUrl(base: string) {
  const url = new URL(base);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" &&
      !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)))
  ) {
    throw new TypeError("Rocket.Chat requires HTTPS or a local HTTP endpoint");
  }
  return url.href.replace(/\/$/, "");
}

type Query = Record<string, string | number | boolean | undefined>;
export interface RocketLogger {
  debug?(event: string, fields?: Record<string, unknown>): void;
  info?(event: string, fields?: Record<string, unknown>): void;
  warn?(event: string, fields?: Record<string, unknown>): void;
  error?(event: string, fields?: Record<string, unknown>): void;
}
function errorCause(err: unknown): Record<string, unknown> | undefined {
  if (!err || typeof err !== "object" || !("cause" in err)) return undefined;
  const cause = (err as { cause?: unknown }).cause;
  if (!cause || typeof cause !== "object") return cause ? { message: String(cause) } : undefined;
  const record = cause as { name?: unknown; code?: unknown; message?: unknown; errno?: unknown };
  return {
    ...(record.name ? { name: String(record.name) } : {}),
    ...(record.code ? { code: String(record.code) } : {}),
    ...(record.errno ? { errno: record.errno } : {}),
    ...(record.message ? { message: String(record.message) } : {}),
  };
}
async function fetchAssetWithRetry(
  url: string,
  headers: Record<string, string>,
  redirect: RequestRedirect,
  timeoutMs = 3_500,
): Promise<Response> {
  try {
    return await fetch(url, {
      headers,
      redirect,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch {
    return await fetch(url, {
      headers: { ...headers, Connection: "close" },
      redirect,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }
}
async function request<T>(
  base: string,
  endpoint: string,
  session?: RocketSession,
  body?: object,
  query?: Query,
  retryRateLimit = true,
  transientAttempt = 0,
  logger?: RocketLogger,
): Promise<T> {
  const startedAt = Date.now();
  const url = new URL(base + "/api/v1/" + endpoint);
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value !== undefined) url.searchParams.set(key, String(value));
  }
  const headers: Record<string, string> = { Accept: "application/json" };
  if (transientAttempt > 0) headers.Connection = "close";
  if (body && !(body instanceof FormData)) headers["Content-Type"] = "application/json";
  if (session?.oauth) headers.Authorization = "Bearer " + session.authToken;
  else if (session) {
    headers["X-User-Id"] = session.userId;
    headers["X-Auth-Token"] = session.authToken;
  }
  const canRetryGet = !body && transientAttempt < 1;
  // Keep worst-case GET (5s + 0.2s + 6s = 11.2s) and POST (12s) strictly under
  // the web client's 15s AbortSignal so retries finish before the browser aborts.
  const timeoutMs = body ? 12_000 : transientAttempt === 0 ? 5_000 : 6_000;
  let response: Response;
  let result;
  try {
    response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
      body: body instanceof FormData ? body : body ? JSON.stringify(body) : undefined,
    });
    const payload = await response.text();
    // Rocket.Chat 8.9 responds 200 with an empty body after invalidating the session.
    if (endpoint === "logout" && response.ok && !payload.trim()) return undefined as T;
    try {
      result = JSON.parse(payload);
    } catch {
      result = null;
    }
  } catch (err) {
    const cause = errorCause(err);
    if (canRetryGet) {
      const delayMs = 200;
      logger?.warn?.("api.retry_network", {
        endpoint,
        attempt: transientAttempt + 1,
        delayMs,
        ms: Date.now() - startedAt,
        error: err,
        ...(cause ? { cause } : {}),
      });
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      return request<T>(base, endpoint, session, body, query, retryRateLimit, transientAttempt + 1, logger);
    }
    logger?.error?.("api.unavailable", {
      endpoint,
      method: body ? "POST" : "GET",
      ms: Date.now() - startedAt,
      error: err,
      ...(cause ? { cause } : {}),
    });
    throw new RocketError(503, "unavailable", "Rocket.Chat is unavailable");
  }
  if (canRetryGet && (response.status === 502 || response.status === 503 || response.status === 504)) {
    const delayMs = 200;
    logger?.warn?.("api.retry_status", {
      endpoint,
      status: response.status,
      attempt: transientAttempt + 1,
      delayMs,
      ms: Date.now() - startedAt,
    });
    await new Promise((resolve) => setTimeout(resolve, delayMs));
    return request<T>(base, endpoint, session, body, query, retryRateLimit, transientAttempt + 1, logger);
  }
  let retryAt: number | undefined;
  if (response.status === 429) {
    const retryAfter = response.headers.get("retry-after");
    const reset = Number(response.headers.get("x-ratelimit-reset"));
    const delay =
      retryAfter !== null && /^\d+$/.test(retryAfter)
        ? Number(retryAfter) * 1000
        : reset > 0
          ? Math.max(0, reset - Date.now())
          : NaN;
    if (Number.isFinite(delay)) retryAt = Date.now() + delay + 100;
    logger?.warn?.("api.rate_limited", {
      endpoint,
      method: body ? "POST" : "GET",
      delayMs: Number.isFinite(delay) ? delay : undefined,
      retryAt,
      willRetry: Boolean(retryRateLimit && Number.isFinite(delay) && delay <= 5000),
      ms: Date.now() - startedAt,
    });
    if (retryRateLimit && Number.isFinite(delay) && delay <= 5000) {
      await new Promise((resolve) => setTimeout(resolve, delay + 100));
      return request<T>(base, endpoint, session, body, query, false, transientAttempt, logger);
    }
  }
  if (!response.ok || !result || result.success === false || result.status === "error") {
    const status = response.ok || response.status < 400 ? 502 : response.status;
    logger?.warn?.("api.error", {
      endpoint,
      method: body ? "POST" : "GET",
      status,
      errorType: result?.errorType ?? "rocket-request-failed",
      message: typeof result?.error === "string" ? result.error : "Rocket.Chat request failed",
      ms: Date.now() - startedAt,
    });
    throw new RocketError(
      status,
      result?.errorType ?? "rocket-request-failed",
      typeof result?.error === "string" ? result.error : "Rocket.Chat request failed",
      retryAt,
    );
  }
  const ms = Date.now() - startedAt;
  if (ms >= 1500) {
    logger?.warn?.("api.slow", { endpoint, method: body ? "POST" : "GET", status: response.status, ms });
  } else {
    logger?.debug?.("api.ok", { endpoint, method: body ? "POST" : "GET", status: response.status, ms });
  }
  return result as T;
}

export class RocketClient {
  readonly baseUrl: string;
  readonly session: RocketSession;
  private readonly logger?: RocketLogger;
  constructor(baseUrl: string, session: RocketSession, opts: { logger?: RocketLogger } = {}) {
    this.baseUrl = serverUrl(baseUrl);
    if (!session.userId || !session.authToken) throw new TypeError("Missing Rocket.Chat session");
    this.session = { ...session };
    this.logger = opts.logger;
  }
  static async login(baseUrl: string, user: string, password: string) {
    const base = serverUrl(baseUrl);
    const { data } = await request<{ data: RocketSession }>(base, "login", undefined, {
      user,
      password,
    });
    return new RocketClient(base, { userId: data.userId, authToken: data.authToken });
  }
  private get<T>(endpoint: string, query?: Query) {
    return request<T>(this.baseUrl, endpoint, this.session, undefined, query, true, 0, this.logger);
  }
  private post<T>(endpoint: string, body: object) {
    return request<T>(this.baseUrl, endpoint, this.session, body, undefined, true, 0, this.logger);
  }
  async logout() {
    await this.post("logout", {});
  }
  async rooms(): Promise<RocketRoom[]> {
    const [rooms, subscriptions] = await Promise.all([
      this.get<{ update: RoomDocument[] }>("rooms.get"),
      this.get<{ update: Subscription[] }>("subscriptions.get"),
    ]);
    const byId = new Map(rooms.update.map((room) => [room._id, room]));
    return subscriptions.update.map((subscription) => {
      const raw = byId.get(subscription.rid) ?? null;
      return {
        id: subscription.rid,
        name:
          subscription.fname || subscription.name || raw?.fname || raw?.name || subscription.rid,
        type: subscription.t,
        unread: subscription.unread ?? 0,
        raw,
        subscription,
      };
    });
  }
  history(roomId: string, opts: HistoryOptions = {}) {
    const { cursor, previous = cursor, next, aroundId, count, showThreadMessages = false } = opts;
    if ([previous, next, aroundId].filter(Boolean).length > 1) {
      throw new RocketError(400, "cursor-conflict", "Choose one history cursor or message anchor");
    }
    return this.get<HistoryPage>("rooms.history", {
      roomId,
      count,
      previous,
      next,
      aroundId,
      showThreadMessages,
    });
  }
  async message(messageId: string) {
    return (await this.get<{ message: RocketMessage }>("chat.getMessage", { msgId: messageId }))
      .message;
  }
  async sync(
    roomId: string,
    since: string,
    opts: { count?: number; next?: string; previous?: string; type?: "UPDATED" | "DELETED" } = {},
  ) {
    const page = await this.get<{
      result: {
        updated: RocketMessage[];
        deleted: { _id: string; _deletedAt: string }[];
        cursor?: HistoryPage["cursor"];
      };
    }>("chat.syncMessages", {
      roomId,
      ...(opts.type ? { fromTs: since } : { lastUpdate: since }),
      ...opts,
    });
    return page.result;
  }
  async star(messageId: string, starred: boolean) {
    await this.post(starred ? "chat.starMessage" : "chat.unStarMessage", { messageId });
  }
  async send(roomId: string, text: string, opts: { id?: string; threadId?: string } = {}) {
    try {
      const { message } = await this.post<{ message: RocketMessage }>("chat.sendMessage", {
        message: { rid: roomId, msg: text, _id: opts.id, tmid: opts.threadId },
      });
      return message;
    } catch (error) {
      if (!opts.id) throw error;
      // The server can reject an already delivered request or lose its acknowledgement.
      const existing = await this.message(opts.id).catch(() => undefined);
      if (!existing || existing.u._id !== this.session.userId || existing.rid !== roomId)
        throw error;
      if (existing.msg !== text || (existing.tmid ?? undefined) !== opts.threadId) {
        throw new RocketError(
          409,
          "request-id-conflict",
          "Request ID already identifies a different message",
        );
      }
      return existing;
    }
  }
  thread(threadId: string, opts: { count?: number; offset?: number; aroundId?: string } = {}) {
    return this.get<ThreadPage>("chat.getThreadMessages", { tmid: threadId, ...opts });
  }
  threads(
    roomId: string,
    opts: { type?: "all" | "following" | "unread"; text?: string; count?: number; offset?: number } = {},
  ) {
    return this.get<{
      threads: RocketMessage[];
      count: number;
      offset: number;
      total: number;
    }>("chat.getThreadsList", {
      rid: roomId,
      ...(opts.type && opts.type !== "all" ? { type: opts.type } : {}),
      ...(opts.text ? { text: opts.text } : {}),
      count: opts.count ?? 50,
      offset: opts.offset ?? 0,
    });
  }
  videoConferenceInfo(callId: string) {
    return this.get<RocketVideoConference>("video-conference.info", { callId });
  }
  videoConferenceJoin(callId: string, state: { mic?: boolean; cam?: boolean } = {}) {
    return this.post<{ url?: string; providerName?: string }>("video-conference.join", {
      callId,
      state,
    });
  }
  me() {
    return this.get<{ _id?: string; username?: string; name?: string }>("me");
  }
  async userInfo(username: string) {
    return (await this.get<{ user: RocketUserInfo }>("users.info", { username })).user;
  }
  async createDirectMessage(username: string) {
    return (
      await this.post<{ room: { _id?: string; rid?: string; usernames?: string[] } }>("im.create", {
        username,
      })
    ).room;
  }
  async avatar(kind: "user" | "room", key: string): Promise<Response> {
    const path = kind === "room" ? "/avatar/room/" + segment(key) : "/avatar/" + segment(key);
    const url = this.baseUrl + path + "?format=png";
    const headers: Record<string, string> = this.session.oauth
      ? { Authorization: "Bearer " + this.session.authToken }
      : {
          Cookie:
            "rc_uid=" +
            encodeURIComponent(this.session.userId) +
            "; rc_token=" +
            encodeURIComponent(this.session.authToken),
        };
    let upstream: Response;
    try {
      upstream = await fetchAssetWithRetry(url, headers, "follow", 3_500);
    } catch {
      throw new RocketError(503, "avatar-unavailable", "Rocket.Chat avatar unavailable");
    }
    if (!upstream.ok) {
      await upstream.body?.cancel();
      throw new RocketError(
        upstream.status >= 400 ? upstream.status : 404,
        "avatar-not-found",
        "Avatar not found",
      );
    }
    const contentType = upstream.headers.get("Content-Type") || "";
    if (!contentType.toLowerCase().startsWith("image/")) {
      await upstream.body?.cancel();
      throw new RocketError(404, "avatar-not-image", "Avatar is not an image");
    }
    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  }
  async customEmoji(name: string, extension: string): Promise<Response> {
    const cleanExt = extension.replace(/^\.+/, "").trim();
    if (!name.trim() || !cleanExt) {
      throw new RocketError(400, "invalid-emoji", "Invalid custom emoji");
    }
    const url = this.baseUrl + "/emoji-custom/" + segment(name) + "." + segment(cleanExt);
    const headers: Record<string, string> = this.session.oauth
      ? { Authorization: "Bearer " + this.session.authToken }
      : {
          Cookie:
            "rc_uid=" +
            encodeURIComponent(this.session.userId) +
            "; rc_token=" +
            encodeURIComponent(this.session.authToken),
        };
    let upstream: Response;
    try {
      upstream = await fetchAssetWithRetry(url, headers, "follow", 3_500);
    } catch {
      throw new RocketError(503, "emoji-unavailable", "Rocket.Chat custom emoji unavailable");
    }
    if (!upstream.ok) {
      await upstream.body?.cancel();
      throw new RocketError(
        upstream.status >= 400 ? upstream.status : 404,
        "emoji-not-found",
        "Custom emoji not found",
      );
    }
    const contentType = upstream.headers.get("Content-Type") || "";
    if (!contentType.toLowerCase().startsWith("image/")) {
      await upstream.body?.cancel();
      throw new RocketError(404, "emoji-not-image", "Custom emoji is not an image");
    }
    return new Response(upstream.body, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=86400",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  }
  async react(messageId: string, emoji: string, shouldReact: boolean) {
    await this.post("chat.react", { messageId, emoji, shouldReact });
  }
  async edit(roomId: string, messageId: string, text: string) {
    return (
      await this.post<{ message: RocketMessage }>("chat.update", { roomId, msgId: messageId, text })
    ).message;
  }
  async remove(roomId: string, messageId: string) {
    await this.post("chat.delete", { roomId, msgId: messageId });
  }
  async pin(messageId: string, pinned: boolean) {
    await this.post(pinned ? "chat.pinMessage" : "chat.unPinMessage", { messageId });
  }
  async setMuted(roomId:string,selected:boolean) {
    await this.post("rooms.saveNotification",{roomId,notifications:{disableNotifications:selected?"1":"0"}});
  }
  async read(roomId: string, readThreads = true) {
    await this.post("subscriptions.read", { rid: roomId, readThreads });
  }
  async readThread(threadId: string) {
    try {
      await this.post("chat.readThread", { tmid: threadId });
    } catch (error) {
      if (error instanceof RocketError && error.status === 404) {
        await this.post("method.call/readThreads", {
          message: JSON.stringify({
            msg: "method",
            id: "1",
            method: "readThreads",
            params: [threadId],
          }),
        });
        return;
      }
      throw error;
    }
  }
  async search(roomId: string, term: string, opts: { count?: number; offset?: number } = {}) {
    return (
      await this.get<{ messages: RocketMessage[] }>("chat.search", {
        roomId,
        searchText: term,
        ...opts,
      })
    ).messages;
  }
  async unread(roomId: string, firstUnreadMessageId?: string) {
    if (firstUnreadMessageId && (await this.message(firstUnreadMessageId)).rid !== roomId)
      throw new RocketError(404, "message-not-found", "Message is not in this room");
    await this.post(
      "subscriptions.unread",
      firstUnreadMessageId ? { firstUnreadMessage: { _id: firstUnreadMessageId } } : { roomId },
    );
  }
  async emojis(options: Page = {}) {
    if (options.count === undefined && options.offset === undefined) {
      try {
        const listed = await this.get<{
          emojis?:
            | {
                update?: { _id: string; name: string; aliases?: string[]; extension: string }[];
              }
            | { _id: string; name: string; aliases?: string[]; extension: string }[];
        }>("emoji-custom.list");
        const items = Array.isArray(listed.emojis)
          ? listed.emojis
          : Array.isArray(listed.emojis?.update)
            ? listed.emojis.update
            : null;
        if (items) {
          return {
            emojis: items,
            total: items.length,
            count: items.length,
            offset: 0,
          };
        }
      } catch {
        /* Fall back to paginated emoji-custom.all below. */
      }
    }
    return this.get<{
      emojis: { _id: string; name: string; aliases?: string[]; extension: string }[];
      total: number;
      count: number;
      offset: number;
    }>("emoji-custom.all", options);
  }
  starred(roomId: string, options: Page = {}) {
    return this.get<ThreadPage>("chat.getStarredMessages", { roomId, ...options });
  }
  pinned(roomId: string, options: Page = {}) {
    return this.get<ThreadPage>("chat.getPinnedMessages", { roomId, ...options });
  }
  async createRoom(type: ChannelType, name: string, members: string[] = []) {
    const response = await this.post<{ channel?: RoomDocument; group?: RoomDocument }>(
      family(type) + ".create",
      { name, members },
    );
    const room = response.channel ?? response.group;
    if (!room?._id) throw new RocketError(502, "invalid-room", "Rocket.Chat did not return a room");
    return room;
  }
  async join(roomId: string, joinCode?: string) {
    return (await this.post<{ channel: RoomDocument }>("channels.join", { roomId, joinCode }))
      .channel;
  }
  async leave(type: ChannelType, roomId: string) {
    await this.post(family(type) + ".leave", { roomId });
  }
  members(type: ChannelType, roomId: string, options: Page & { filter?: string } = {}) {
    return this.get<{
      members: { _id: string; username: string; name?: string; status?: string; roles?: string[] }[];
      count: number;
      total: number;
      offset: number;
    }>(family(type) + ".members", { roomId, ...options });
  }
  roomRoles(type: ChannelType, roomId: string) {
    return this.get<{ roles: { u: { _id: string }; roles: string[] }[] }>(
      family(type) + ".roles", { roomId },
    );
  }
  async invite(type: ChannelType, roomId: string, userId: string) {
    await this.post(family(type) + ".invite", { roomId, userId });
  }
  async kick(type: ChannelType, roomId: string, userId: string) {
    await this.post(family(type) + ".kick", { roomId, userId });
  }
  async stageUpload(roomId: string, file: Blob, fileName: string) {
    const form = new FormData();
    form.set("file", file, fileName);
    const response = await this.post<{ file: { _id: string } }>(
      "rooms.media/" + segment(roomId),
      form,
    );
    return { id: response.file._id, name: fileName };
  }
  async confirmUpload(
    roomId: string,
    fileId: string,
    opts: { text?: string; description?: string; threadId?: string } = {},
  ) {
    const response = await this.post<{ message: RocketMessage }>(
      "rooms.mediaConfirm/" + segment(roomId) + "/" + segment(fileId),
      { msg: opts.text, description: opts.description, tmid: opts.threadId },
    );
    return response.message;
  }
  async download(
    roomId: string,
    messageId: string,
    fileId?: string,
    range?: string,
  ): Promise<Response> {
    // Ask Rocket.Chat for the message using the current user's credentials before touching a file.
    const message = await this.message(messageId);
    const files = [
      ...(message.files ?? []),
      ...(message.file ? [message.file] : []),
      ...collectQuotedAttachmentFiles(message.attachments),
    ];
    const file = fileId ? files.find((item) => item._id === fileId) : files[0];
    if (message.rid !== roomId || !file?.name)
      throw new RocketError(404, "file-not-found", "File is not in this message");
    const url = this.baseUrl + "/file-upload/" + segment(file._id) + "/" + segment(file.name);
    const headers: Record<string, string> = this.session.oauth
      ? { Authorization: "Bearer " + this.session.authToken }
      : {
          Cookie:
            "rc_uid=" +
            encodeURIComponent(this.session.userId) +
            "; rc_token=" +
            encodeURIComponent(this.session.authToken),
        };
    if (range) {
      if (!/^bytes=(?:\d+-\d*|-\d+)$/.test(range))
        throw new RocketError(416, "invalid-range", "Expected a single byte range");
      headers.Range = range;
    }
    let upstream: Response;
    try {
      upstream = await fetch(url, {
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      throw new RocketError(503, "file-unavailable", "Rocket.Chat could not deliver this file");
    }
    if (!upstream.ok) {
      await upstream.body?.cancel();
      throw new RocketError(
        upstream.status >= 400 ? upstream.status : 502,
        "file-unavailable",
        "Rocket.Chat could not deliver this file",
      );
    }
    const safeHeaders = new Headers({
      "Cache-Control": "private, max-age=3600",
      "X-Content-Type-Options": "nosniff",
      "Content-Type":
        upstream.headers.get("Content-Type") || file.type || "application/octet-stream",
      "Content-Disposition":
        "attachment; filename*=UTF-8''" +
        encodeURIComponent(file.name).replace(/['()*]/g, (c) => "%" + c.charCodeAt(0).toString(16)),
    });
    for (const key of ["Content-Length", "Content-Range", "Accept-Ranges"]) {
      const value = upstream.headers.get(key);
      if (value) safeHeaders.set(key, value);
    }
    return new Response(upstream.body, { status: upstream.status, headers: safeHeaders });
  }
  updates(
    roomIds: readonly string[],
    onEvent: (event: RocketEvent) => void,
    options: { signal: AbortSignal; activity?: EventTarget },
  ) {
    return streamUpdates(
      this.baseUrl,
      this.session,
      roomIds,
      onEvent,
      options.signal,
      options.activity,
      { logger: this.logger },
    );
  }
}
