import {editBody} from "./message-body.mjs";
import {withUpload} from "./uploads.mjs";
import { searchOptions } from "./search.mjs";
import { hasRocketOAuth, rocketAuth } from "./rocket-auth.mjs";
import { contains } from "../shared/folder-membership.mjs";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { Effect, Schema, SchemaIssue } from "effect";

import { ApiError, isAuthError, splitChatId } from "./store.mjs";
import { noopLogger } from "./logger.mjs";
import { localLanOrigins } from "./config.mjs";

function readBuildId() {
  try {
    const dist = process.env.DERP_DIST_DIR || fileURLToPath(new URL("../dist/", import.meta.url));
    const html = readFileSync(resolve(dist, "index.html"));
    return createHash("sha256").update(html).digest("hex").slice(0, 12);
  } catch {
    return "";
  }
}

const field = Schema.String.check(Schema.isBetweenLength(1, 1024));
const pageSize = Schema.decodeUnknownSync(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })));
const offsetValue = Schema.decodeUnknownSync(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)));
const decodeBody = fields => Schema.decodeUnknownSync(Schema.Struct(fields), { onExcessProperty: "error" });
const text = max => Schema.String.check(Schema.isMaxLength(max));
const list = (item, max) => Schema.Array(item).check(Schema.isMaxLength(max));
const SAFE_FILE_HEADERS = new Set([
  "content-type",
  "content-length",
  "content-range",
  "accept-ranges",
  "content-disposition",
  "etag",
  "last-modified",
  "cache-control",
]);
const sendJson = (res, status, value) => {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
  });
  res.end(JSON.stringify(value ?? {}));
};
async function json(req) {
  if (req.headers["content-type"]?.split(";")[0] !== "application/json")
    throw new ApiError(415, "Expected application/json");
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > 1024 * 1024) throw new ApiError(413, "Request body too large");
    chunks.push(chunk);
  }
  try {
    return Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } catch {
    throw new ApiError(400, "Expected a JSON object");
  }
}
let nextRequestId = 1;

function summarizeQuery(searchParams) {
  const out = {};
  let count = 0;
  for (const [k, v] of searchParams.entries()) {
    out[k] = v;
    count++;
    if (count >= 16) break;
  }
  return count ? out : undefined;
}

export function apiHandler(ws, options) {
  const {
    origin,
    allowedOrigins,
    allowLanOrigins = false,
    port: configuredPort,
    rocketUrl,
    telegram,
    localSocket = false,
  } = options;
  const log = (options.logger ?? noopLogger()).child("http");
  const legacy = rocketAuth(ws, options, json);
  const staticAllowedByHost = new Map();
  for (const candidate of allowedOrigins?.length ? allowedOrigins : [origin]) {
    try {
      const parsed = new URL(candidate);
      staticAllowedByHost.set(parsed.host.toLowerCase(), parsed.origin);
    } catch {}
  }
  const effectivePort = configuredPort ?? Number(new URL(origin).port || 80);
  let dynamicLanCache = { at: 0, byHost: new Map() };
  const resolveAllowedOrigin = (hostHeader) => {
    if (typeof hostHeader !== "string" || !hostHeader) return undefined;
    const key = hostHeader.toLowerCase();
    const hit = staticAllowedByHost.get(key);
    if (hit) return hit;
    if (!allowLanOrigins) return undefined;
    const now = Date.now();
    if (now - dynamicLanCache.at > 30_000) {
      const next = new Map();
      for (const candidate of localLanOrigins(effectivePort)) {
        try {
          const parsed = new URL(candidate);
          next.set(parsed.host.toLowerCase(), parsed.origin);
        } catch {}
      }
      dynamicLanCache = { at: now, byHost: next };
    }
    return dynamicLanCache.byHost.get(key);
  };
  let sseClients = 0;
  return async function (req, res, next) {
    if (!req.url?.startsWith("/api/")) return next?.();
    const reqId = nextRequestId++;
    const startedAt = Date.now();
    const requestOrigin = localSocket ? "mcp" : "web";
    const clientHeader = localSocket ? String(req.headers["x-derp-client"] ?? "") : "";
    const mcpMatch = /^mcp:([\w-]+)$/.exec(clientHeader);
    const mcpTool = mcpMatch ? mcpMatch[1] : undefined;
    const rawUrl = req.url;
    let parsedUrl;
    try {
      parsedUrl = new URL(rawUrl, "http://localhost");
    } catch {
      parsedUrl = null;
    }
    const method = req.method || "GET";
    const pathname = parsedUrl ? parsedUrl.pathname : rawUrl.split("?")[0];
    const querySummary = parsedUrl ? summarizeQuery(parsedUrl.searchParams) : undefined;
    const context = {
      reqId,
      origin: requestOrigin,
      ...(mcpTool ? { mcpTool } : {}),
      method,
      path: pathname,
      ...(querySummary ? { query: querySummary } : {}),
    };
    let logged = false;
    let isSse = false;
    let errorInfo;
    const finalizeLog = (status, aborted = false) => {
      if (logged || isSse) return;
      logged = true;
      const ms = Date.now() - startedAt;
      const isMutation = method !== "GET" && method !== "HEAD";
      const lvl =
        status >= 500
          ? "error"
          : status >= 400 || ms >= 3000
            ? "warn"
            : isMutation || localSocket
              ? "info"
              : "debug";
      log.log(lvl, "request", {
        ...context,
        status,
        ms,
        ...(aborted ? { aborted: true } : {}),
        ...(errorInfo ? { error: errorInfo } : {}),
      });
    };
    res.once("finish", () => finalizeLog(res.statusCode || 200, false));
    res.once("close", () => {
      if (!res.writableEnded) finalizeLog(res.statusCode || 499, true);
    });
    try {
      if (!localSocket) {
        const fetchSite = req.headers["sec-fetch-site"];
        const isCallback = method === "GET" && req.url.split("?")[0] === "/api/callback";
        const expectedOrigin = resolveAllowedOrigin(req.headers.host);
        if (
          !expectedOrigin ||
          ((fetchSite === "cross-site" || fetchSite === "same-site") && !isCallback) ||
          (req.headers.origin && req.headers.origin !== expectedOrigin) ||
          (method !== "GET" && method !== "HEAD" && req.headers.origin !== expectedOrigin)
        )
          throw new ApiError(403, "Request origin rejected");
      }
      const url = new URL(req.url, "http://localhost");
      if (!localSocket && (await legacy(req, res, url))) return;
      const [resource, id, section, mid, operation, ...tail] = url.pathname
        .slice(5)
        .split("/")
        .map(decodeURIComponent);
      if (resource === "chats" && id) context.chatId = id;
      if (resource === "accounts" && id) context.accountId = id;
      if (mid) context.messageId = mid;
      const get = method === "GET",
        post = method === "POST",
        patch = method === "PATCH",
        del = method === "DELETE";
      if (tail.length || [id, section, mid, operation].includes(""))
        throw new ApiError(404, "Route not found");
      const reply = (data, status = 200) => sendJson(res, status, data);
      if (resource === "voice" && id === "transcribe" && !section && post) {
        if (!options.voiceTranscriber) throw new ApiError(503, "Voice transcription is unavailable");
        return reply(await withUpload(req, async (files) => {
          const [file] = files;
          if (files.length !== 1 || !file.size || !file.type.startsWith("audio/"))
            throw new ApiError(400, "Choose one audio recording");
          const result = await options.voiceTranscriber.transcribeStream({
            body: file.stream(), contentType: file.type,
          });
          return { text: result.text };
        }, options.maxUploadBytes));
      }
      if (resource === "config" && !id && get)
        return reply({ rocketUrl, rocketOAuth: hasRocketOAuth(options), telegramConfigured: telegram?.configured ?? false });
      if (resource === "search" && !id && get) {
        const params = new URLSearchParams(url.searchParams);
        const cursor = params.get("cursor");
        const combined = cursor?.startsWith("workspace.");
        let offsets;
        if (combined) {
          params.delete("cursor");
          try {
            if (cursor.length > 32768) throw new Error();
            offsets = new Map(Schema.decodeUnknownSync(Schema.Array(Schema.Tuple([field, Schema.String.check(Schema.isBetweenLength(1, 2048))])))(JSON.parse(Buffer.from(cursor.slice(10), "base64url").toString("utf8"))));
          } catch { throw new ApiError(400, "Invalid workspace search cursor"); }
        }
        const { q, ...filters } = searchOptions(params);
        const accountId = url.searchParams.get("accountId");
        if (combined && accountId) throw new ApiError(400, "Cursor belongs to a workspace search");
        const accounts = accountId ? [ws.store.account(accountId)] : ws.store.accounts()
          .filter(a => !offsets || offsets.has(a.id));
        if (filters.cursor && accounts.length !== 1)
          throw new ApiError(400, "Select an account to continue a search");
        const results = await Promise.all(
          accounts.map(async (account) => {
            try {
              return {
                accountId: account.id,
                page: await ws.accountAction(account.id, "searchAll", q, offsets ? { ...filters, cursor: offsets.get(account.id) } : filters),
              };
            } catch (error) {
              if (accountId) throw error;
              return {
                accountId: account.id,
                error: error instanceof ApiError ? error.message : "Search unavailable",
              };
            }
          }),
        );
        const next = results.filter(r => r.page?.cursor).map(r => [r.accountId, r.page.cursor]);
        return reply({
          messages: results
            .flatMap((r) => r.page?.messages ?? [])
            .sort((a, b) => b.timestamp - a.timestamp),
          errors: results.filter((r) => r.error),
          cursor: accountId ? (results[0]?.page?.cursor ?? null)
            : next.length ? "workspace." + Buffer.from(JSON.stringify(next)).toString("base64url") : null,
        });
      }
      if (resource === "workspace" && !id && get)
        return reply(
          await ws.snapshot({
            cachedOnly: url.searchParams.get("cached") === "1",
            accountId: url.searchParams.get("accountId") || undefined,
          }),
        );
      if (resource === "accounts" && !id && get) return reply(ws.store.accounts());
      if (resource === "events" && !id && get) {
        isSse = true;
        sseClients++;
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
        });
        const buildId = readBuildId();
        log.info("sse.connect", { reqId, origin: requestOrigin, buildId, sseClients });
        res.write("event: ready\ndata: " + JSON.stringify(buildId ? { buildId } : {}) + "\n\n");
        const unsubscribe = ws.subscribe((event) => {
          if (res.destroyed || res.writableEnded) return;
          if (res.writableLength > 1024 * 1024) {
            log.warn("sse.backpressure_drop", { reqId, writableLength: res.writableLength });
            return res.destroy();
          }
          res.write("event: change\ndata: " + JSON.stringify(event) + "\n\n");
        });
        const heartbeat = setInterval(() => {
          if (!res.destroyed && !res.writableEnded) res.write("event: ping\ndata: {}\n\n");
        }, 20000);
        heartbeat.unref();
        res.once("close", () => {
          clearInterval(heartbeat);
          unsubscribe();
          sseClients = Math.max(0, sseClients - 1);
          log.info("sse.disconnect", { reqId, durationMs: Date.now() - startedAt, sseClients });
        });
        return;
      }
      if (resource === "accounts" && id === "rocket" && section === "login" && !mid && post)
        return reply(await ws.login(await json(req)), 201);
      if (
        resource === "accounts" &&
        id === "telegram" &&
        section === "auth" &&
        !operation &&
        post
      ) {
        if (!telegram?.configured)
          throw new ApiError(503, "Set TELEGRAM_API_ID and TELEGRAM_API_HASH on the server");
        return reply(await telegram.auth(mid, await json(req)));
      }
      const page = () => ({
        count: pageSize(Number(url.searchParams.get("count") ?? 50)),
        offset: offsetValue(Number(url.searchParams.get("offset") ?? 0)),
      });
      if (
        resource === "accounts" &&
        id &&
        section === "telegram-media" &&
        mid &&
        !operation &&
        get
      ) {
        const asset = await ws.accountAction(id, "stickerAsset", mid);
        return await streamFile(asset, res);
      }
      if (resource === "accounts" && id && !mid) {
        if (section === "rocket-avatar" && get) {
          const user = url.searchParams.get("u");
          const room = url.searchParams.get("room");
          if (!user && !room) throw new ApiError(400, "Missing avatar target");
          const asset = await ws.accountAction(
            id,
            "avatar",
            room ? "room" : "user",
            room || user,
          );
          return await streamFile(asset, res);
        }
        if (section === "rocket-user" && get) {
          const user = url.searchParams.get("u")?.trim();
          if (!user) throw new ApiError(400, "Missing username");
          return reply(await ws.accountAction(id, "userInfo", user));
        }
        if (section === "rocket-emoji" && get) {
          const name = url.searchParams.get("name")?.trim();
          if (!name) throw new ApiError(400, "Missing emoji name");
          const asset = await ws.accountAction(id, "customEmoji", name);
          return await streamFile(asset, res);
        }
        if (section === "rocket-dm" && post) {
          const { username } = decodeBody({ username: field })(await json(req));
          return reply(await ws.accountAction(id, "openDirectMessage", username));
        }
        if (section === "telegram" && post)
          return reply(await ws.accountAction(id, "accountTools", await json(req)));
        if (section === "folders" && get) return reply(await ws.accountAction(id, "folders"));
        if (section === "folders" && post)
          return reply(await ws.accountAction(id, "folderAction", await json(req)));
        if (section === "emojis" && get) {
          const hasPaging = url.searchParams.has("count") || url.searchParams.has("offset");
          return reply(await ws.accountAction(id, "emojis", hasPaging ? page() : {}));
        }
        if (section === "rooms" && post) {
          const { type, name, members } = decodeBody({
              type: Schema.Literals(["c", "p"]),
              name: field,
              members: list(field, 100).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
            })(await json(req));
          return reply(await ws.accountAction(id, "createRoom", type, name, members), 201);
        }
        if (section === "join" && post) {
          const { roomId, code } = decodeBody({ roomId: field, code: Schema.optionalKey(field) })(await json(req));
          return reply(await ws.accountAction(id, "join", roomId, code));
        }
      }
      if (resource === "accounts" && id && !section && del) {
        await ws.logout(id);
        return reply({});
      }
      if (resource === "folders" && id && section === "membership" && !mid && post) {
        const folder = ws.store.modifyFolderMembership(id, await json(req));
        ws.publish("workspace");
        return reply(folder);
      }
      if (resource === "folders" && !section) {
        if (get && !id) return reply(ws.store.folders());
        if ((post && !id) || (patch && id)) {
          const folder = ws.store.saveFolder(await json(req), id);
          ws.publish("workspace");
          return reply(folder, id ? 200 : 201);
        }
        if (del && id) {
          ws.store.removeFolder(id);
          ws.publish("workspace");
          return reply({});
        }
      }
      if (resource === "outbox" && !id && get) return reply(ws.outbox.list());
      if (resource === "active-chat" && !id && post) {
        const body = decodeBody({ chatId: Schema.NullOr(Schema.String) })(await json(req));
        context.details = { chatId: body.chatId };
        ws.setActiveChat?.(body.chatId);
        return reply({ ok: true });
      }
      if (resource === "settings" && !id) {
        if (get) return reply(ws.store.settings());
        if (patch) {
          const result = ws.store.updateSettings(await json(req));
          ws.publish("workspace");
          return reply(result);
        }
      }
      if (resource === "notifications") {
        if (id === "rules" && !section && get) {
          return reply(ws.notificationRules());
        }
        if (id === "explain" && !section && get) {
          const chatId = url.searchParams.get("chatId");
          if (!chatId) throw new ApiError(400, "Missing chatId");
          return reply(ws.explainNotification(chatId));
        }
        if (id === "explain" && !section && post) {
          const body = decodeBody({
            chatId: field,
            sampleMessage: Schema.optionalKey(
              Schema.Struct({
                author: Schema.optionalKey(text(120)),
                text: Schema.optionalKey(text(2000)),
                directMention: Schema.optionalKey(Schema.Boolean),
                broadcastMention: Schema.optionalKey(Schema.Boolean),
                threadParticipating: Schema.optionalKey(Schema.Boolean),
                replyToMe: Schema.optionalKey(Schema.Boolean),
              }),
            ),
          })(await json(req));
          return reply(ws.explainNotification(body.chatId, body.sampleMessage));
        }
        if (id === "log" && !section && get) {
          const limit = Number(url.searchParams.get("limit") ?? 50);
          const chatId = url.searchParams.get("chatId") ?? undefined;
          return reply({ entries: ws.store.notificationLog({ limit, chatId }) });
        }
        if (id === "send" && !section && post) {
          if (!ws.notifier?.sendManual) throw new ApiError(503, "Desktop notifier unavailable");
          const body = decodeBody({
            chatId: Schema.optionalKey(field),
            title: field,
            body: text(1000),
            urgency: Schema.optionalKey(Schema.Literals(["low", "normal", "critical"])),
            sound: Schema.optionalKey(Schema.Boolean),
          })(await json(req));
          const sent = ws.notifier.sendManual(body);
          return reply({ sent: Boolean(sent), payload: sent });
        }
        if (id === "triage" && section === "pending" && !mid && get) {
          const waitMs = Math.max(0, Math.min(25_000, Number(url.searchParams.get("waitMs") ?? 0) || 0));
          const controller = new AbortController();
          res.once("close", () => controller.abort());
          const events = ws.notifier?.waitPendingTriage
            ? await ws.notifier.waitPendingTriage(waitMs, controller.signal)
            : [];
          return reply({ events });
        }
        if (id === "triage" && section && mid === "decide" && !operation && post) {
          if (!ws.notifier?.decideTriage) throw new ApiError(503, "Triage notifier unavailable");
          const decision = decodeBody({
            action: Schema.Literals(["show", "suppress"]),
            title: Schema.optionalKey(text(120)),
            body: Schema.optionalKey(text(500)),
            urgency: Schema.optionalKey(Schema.Literals(["low", "normal", "critical"])),
            sound: Schema.optionalKey(Schema.Boolean),
            reason: Schema.optionalKey(text(200)),
          })(await json(req));
          const resolved = ws.notifier.decideTriage(section, decision);
          if (!resolved) throw new ApiError(404, "Pending triage event not found or already resolved");
          return reply({ ok: true, eventId: section, action: decision.action });
        }
      }
      if (resource === "chats") {
        if (!id && get) {
          const cachedOnly = url.searchParams.get("cached") === "1";
          const accountId = url.searchParams.get("accountId");
          const { chats, folders } = await ws.snapshot({ cachedOnly });
          let filtered = accountId ? chats.filter((chat) => chat.accountId === accountId) : chats;
          const folderId = url.searchParams.get("folderId");
          if (!folderId) return reply(filtered);
          const folder = folders.find((f) => f.id === folderId);
          if (!folder) throw new ApiError(404, "Folder not found");
          return reply(filtered.filter((chat) => contains(folder, chat)));
        }
        if (id && !section && patch) {
          const result = await ws.updateChat(id, await json(req));
          return reply(result);
        }
        if (section === "open" && !mid && get) {
          const count = pageSize(Number(url.searchParams.get("count") ?? 50));
          return reply(ws.openChat(id, { count }));
        }
        if (section === "telegram" && !mid && post)
          return reply(await ws.chat(id, "chatTools", await json(req)));
        if (section === "outbox" && !mid && get) return reply(ws.outbox.list(id));
        if (section === "outbox" && !mid && post) {
          const queued = ws.queue(id, await json(req));
          if (queued?.id && !String(queued.id).startsWith("outbox:")) {
            return reply(queued, 200);
          }
          const delivered =
            queued?.requestId && typeof ws.outbox.waitFor === "function"
              ? await ws.outbox.waitFor(id, queued.requestId, 800)
              : null;
          return reply(delivered ?? queued, delivered ? 200 : 202);
        }
        if (section === "outbox" && mid && !operation && (del || post)) {
          await ws.outbox.change(id, mid, post);
          return reply({});
        }
        if (section === "drafts" && !mid && get) return reply(ws.store.drafts(id));
        if (section === "drafts" && !mid && method === "PUT") {
          ws.store.saveDraft(id, await json(req));
          ws.publish("drafts", id);
          return reply({});
        }
        if (section === "topics" && !mid && get)
          return reply(
            await ws.chat(id, "topics", {
              ...page(),
              query: url.searchParams.get("q") ?? undefined,
              cursor: url.searchParams.get("cursor") ?? undefined,
            }),
          );
        if (section === "topics" && !mid && post)
          return reply(await ws.chat(id, "topicAction", await json(req)));
        if (section === "topics" && mid && !operation && get)
          return reply(
            await ws.chat(id, "topic", mid, {
              ...page(),
              cursor: url.searchParams.get("cursor") ?? undefined,
            }),
          );
        if (section === "bot" && !mid && post)
          return reply(await ws.chat(id, "botAction", await json(req)));
        if (section === "video-conference" && mid) {
          if (!operation && get)
            return reply(await ws.chat(id, "videoConferenceInfo", mid));
          if (operation === "join" && post) {
            const body =
              req.headers["content-type"]?.split(";")[0] === "application/json"
                ? await json(req)
                : {};
            return reply(await ws.chat(id, "videoConferenceJoin", mid, body));
          }
        }
        if (section === "threads" && !mid && get)
          return reply(
            await ws.chat(id, "threads", {
              ...page(),
              type: url.searchParams.get("type") ?? "all",
              text: url.searchParams.get("q") ?? undefined,
              cursor: url.searchParams.get("cursor") ?? undefined,
            }),
          );
        if (section === "members" && !mid && get && url.searchParams.get("roles") === "1")
          return reply(await ws.chat(id, section, { ...page(), includeRoles: true }));
        if (["members", "starred", "pinned"].includes(section) && !mid && get)
          return reply(await ws.chat(id, section, page()));
        if (section === "members" && !mid && post)
          return reply(await ws.chat(id, "invite", Schema.decodeUnknownSync(field)((await json(req)).userId)));
        if (section === "members" && mid && !operation && del)
          return reply(await ws.chat(id, "kick", mid));
        if (section === "leave" && !mid && post) return reply(await ws.chat(id, "leave"));
        if (section === "read" && !mid && post) {
          const body =
            req.headers["content-type"]?.split(";")[0] === "application/json" ? await json(req) : {};
          const opts = {};
          if (typeof body.readThreads === "boolean") opts.readThreads = body.readThreads;
          if (typeof body.threadId === "string" && body.threadId.trim()) {
            opts.threadId = body.threadId.trim();
          }
          if (
            (typeof body.maxMessageId === "number" && Number.isSafeInteger(body.maxMessageId) && body.maxMessageId > 0) ||
            (typeof body.maxMessageId === "string" && /^[1-9]\d*$/.test(body.maxMessageId))
          ) {
            opts.maxMessageId = String(body.maxMessageId);
          }
          context.details = opts;
          const args = Object.keys(opts).length ? [opts] : [];
          return reply(await ws.chat(id, "read", ...args));
        }
        if (section === "search" && !mid && get) {
            const {q,...filters} = searchOptions(url.searchParams);
          return reply(await ws.chat(id, "search", q, filters));
        }
        if(section==="typing" && !mid && post) {
          const {active,threadId}=decodeBody({active:Schema.Boolean,threadId:Schema.optionalKey(field)})(await json(req));
          return reply(await ws.chat(id,"typing",active,threadId));
        }
        if (section === "unread" && !mid && post) return reply(await ws.chat(id, "unread"));
        if (section === "attachments" && mid && !operation && get)
          return reply({ result: ws.store.uploadReceipt(id, mid) });
        if (section === "attachments" && mid && !operation && del)
          return reply({ cancelled: ws.cancelUpload(id, mid) });
        if (section === "attachments" && !mid && post) {
          const result=await withUpload(req,async(files,{text,threadId,quoteMessageId,mediaKind,mentions,uploadId})=>
            files.length===1 ? ws.chat(id,"upload",files[0],text,threadId,mediaKind,mentions?.length?mentions:undefined,quoteMessageId,uploadId)
              : ws.chat(id,"uploadAlbum",files,text,threadId,mentions?.length?mentions:undefined,mediaKind,uploadId),options.maxUploadBytes);
          return reply(result,201);
        }
        if (section === "messages") {
          if (mid && operation === "poll" && post)
            return reply(await ws.chat(id, "poll", mid, await json(req)));
          if (mid && operation === "forward" && post) {
            const { toChatId } = decodeBody({ toChatId: field })(await json(req));
            const [account, peer] = splitChatId(toChatId);
            if (splitChatId(id)[0] !== account)
              throw new ApiError(422, "Forwarding requires chats on the same account");
            return reply(await ws.chat(id, "forward", mid, { toPeerId: peer }));
          }
          if (mid && operation === "attachment" && (get || method === "HEAD")) {
            const fileId = url.searchParams.get("fileId") ?? undefined;
            if (url.searchParams.get("compat") === "h264" && options.videoTranscoder) {
              const mediaVer = url.searchParams.get("v") ?? "";
              const transcodeKey = `${id}\0${mid}\0${fileId ?? ""}\0${mediaVer}\0h264-v3`;
              if (method === "HEAD") {
                await options.videoTranscoder.head({ key: transcodeKey, res });
                return;
              }
              const localPort = req.socket?.localPort || effectivePort;
              const srcParams = new URLSearchParams();
              if (fileId) srcParams.set("fileId", fileId);
              srcParams.set("stream", "full");
              const sourceUrl = `http://127.0.0.1:${localPort}/api/chats/${encodeURIComponent(id)}/messages/${encodeURIComponent(mid)}/attachment?${srcParams.toString()}`;
              const durParam = Number(url.searchParams.get("dur"));
              const durationSeconds =
                Number.isFinite(durParam) && durParam > 0 && durParam < 86400 ? durParam : 0;
              const startParam = Number(url.searchParams.get("start"));
              const startSeconds =
                Number.isFinite(startParam) && startParam > 0 && startParam < 86400 ? startParam : 0;
              await options.videoTranscoder.serve({
                key: transcodeKey,
                sourceUrl,
                durationSeconds,
                startSeconds,
                range: req.headers.range,
                req,
                res,
              });
              return;
            }
            if (method === "HEAD") {
              res.writeHead(405);
              res.end();
              return;
            }
            const fullStream = url.searchParams.get("stream") === "full";
            const file = await ws.chat(
              id,
              "download",
              mid,
              fileId,
              req.headers.range,
              fullStream ? { fullStream: true } : undefined,
            );
            return await streamFile(file, res, url.searchParams.get("download") === "1");
          }
          if (mid && operation === "transcribe" && post) {
            if (!options.voiceTranscriber) {
              throw new ApiError(503, "Voice transcription is unavailable");
            }
            const rawBody =
              req.headers["content-type"]?.split(";")[0] === "application/json"
                ? await json(req)
                : {};
            const body = decodeBody({
              force: Schema.optionalKey(Schema.Boolean),
              language: Schema.optionalKey(Schema.String.check(Schema.isBetweenLength(2, 16))),
            })(rawBody);
            if (!body.force && typeof ws.store?.getTranscription === "function") {
              const cached = ws.store.getTranscription(id, mid);
              if (cached) {
                return reply({ ...cached, cached: true });
              }
            }
            const file = await ws.chat(id, "download", mid, undefined, undefined, {
              fullStream: true,
            });
            if (!file || (typeof file.status === "number" && file.status >= 400)) {
              throw new ApiError(file?.status || 502, "Failed to download voice message");
            }
            const contentType =
              typeof file.headers?.get === "function"
                ? file.headers.get("content-type")
                : file.headers?.["content-type"];
            const result = await options.voiceTranscriber.transcribeStream({
              key: `${id}:${mid}`,
              body: file.body,
              contentType,
              language: body.language,
            });
            const saved =
              typeof ws.store?.saveTranscription === "function"
                ? ws.store.saveTranscription(id, mid, {
                    text: result.text,
                    language: result.language,
                    model: result.model,
                  })
                : {
                    text: result.text,
                    language: result.language,
                    model: result.model,
                    created: Date.now(),
                  };
            return reply({
              ...saved,
              duration: result.duration,
              device: result.device,
              cached: false,
            });
          }
          if (mid && ["pin", "star"].includes(operation) && method === "PUT") {
            const { selected } = decodeBody({ selected: Schema.Boolean })(await json(req));
            return reply(await ws.chat(id, operation, mid, selected));
          }
          if(mid && operation==="block-options" && post){
            const input=decodeBody({appId:field,blockId:field,actionId:field,viewId:Schema.optionalKey(field),query:text(256)})(await json(req));
            return reply(await ws.chat(id,"blockOptions",mid,input));
          }
          if(mid && operation==="block-view" && post){
            const val=Schema.Union([text(65536),list(text(8192), 256)]);
            const input=decodeBody({viewId:field,appId:field,operation:Schema.Literals(["submit","close","action"]),state:Schema.optionalKey(Schema.Record(field,Schema.Record(field,val))),blockId:Schema.optionalKey(field),actionId:Schema.optionalKey(field),value:Schema.optionalKey(val),confirmed:Schema.optionalKey(Schema.Boolean)})(await json(req));
            return reply(await ws.chat(id,"blockView",mid,input));
          }
          if (mid && operation === "block-action" && post) {
            const input=decodeBody({appId:field,blockId:field,actionId:field,value:Schema.Union([text(8192),list(text(8192), 256)]),confirmed:Schema.optionalKey(Schema.Boolean)})(await json(req));
            return reply(await ws.chat(id,"blockAction",mid,input));
          }
          if (mid && operation === "bot-callback" && post) {
            const { data } = decodeBody({ data: list(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })), 64) })(await json(req));
            return reply(await ws.chat(id, "botCallback", mid, data));
          }
          if (!mid && get) {
            const count = pageSize(Number(url.searchParams.get("count") ?? 50));
            return reply(
              await ws.chat(id, "history", {
                count,
                cursor: url.searchParams.get("cursor") ?? undefined,
              }),
            );
          }
          if (!mid && post) return reply(await ws.chat(id, "send", await json(req)), 201);
          if (mid && !operation && patch) {
            if (req.headers["content-type"]?.startsWith("multipart/form-data;")) {
              return reply(
                await withUpload(
                  req,
                  async (files, { text, mediaKind, mentions, uploadId }) => {
                    if (files.length !== 1)
                      throw new ApiError(400, "Replacing media supports one file at a time");
                    if (mediaKind && mediaKind !== "file" && mediaKind !== "media")
                      throw new ApiError(400, "Invalid media kind for edit");
                    const caption = mentions?.length ? (text ?? "") : (text ?? "").trim();
                    return ws.chat(id, "edit", mid, caption, {
                      file: files[0],
                      ...(mediaKind ? { mediaKind } : {}),
                      ...(mentions?.length ? { mentions } : {}),
                      ...(uploadId ? { uploadId } : {}),
                    });
                  },
                  options.maxUploadBytes,
                ),
              );
            }
            const {text, mentions} = editBody(await json(req));
            return reply(await ws.chat(id, "edit", mid, text, ...(mentions?.length ? [{ mentions }] : [])));
          }
          if (mid && !operation && del) {
            const scope = url.searchParams.get("scope");
            if (scope !== null && scope !== "self" && scope !== "everyone")
              throw new ApiError(400, "Invalid deletion scope");
            return reply(await ws.chat(id, "remove", mid, scope !== "self"));
          }
          if (mid && operation === "around" && get)
            return reply(
              await ws.chat(id, "around", mid, {
                count: pageSize(Number(url.searchParams.get("count") ?? 50)),
              }),
            );
          if (mid && operation === "thread" && get) {
            const offset = url.searchParams.has("offset")
              ? offsetValue(Number(url.searchParams.get("offset")))
              : undefined;
            return reply(
              await ws.chat(id, "thread", mid, {
                count: pageSize(Number(url.searchParams.get("count") ?? 50)),
                offset,cursor:url.searchParams.get("cursor")??undefined,
              }),
            );
          }
          if (mid && operation === "reactions" && post) {
            const { emoji, react } = decodeBody({ emoji: field, react: Schema.Boolean })(await json(req));
            return reply(await ws.chat(id, "react", mid, emoji, react));
          }
        }
      }
      throw new ApiError(404, "Route not found");
    } catch (error) {
      const status =
        Schema.isSchemaError(error) || error instanceof URIError
          ? 400
          : Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
            ? error.status
            : isAuthError(error)
              ? 401
              : 502;
      errorInfo = {
        status,
        name: error?.name,
        code: error?.code,
        message: error?.message || String(error),
        ...(Number.isFinite(error?.retryAt) ? { retryAt: error.retryAt } : {}),
      };
      if (res.headersSent) {
        finalizeLog(status, true);
        res.destroy();
        return;
      }
      replyError(res, status, error, req.url?.split("?")[0] === "/api/employee-login");
    }
  };
}
const formatIssues = SchemaIssue.makeFormatterStandardSchemaV1();
function replyError(res, status, error, plain = false) {
  if (status === 429 && Number.isFinite(error.retryAt)) {
    res.setHeader("Retry-After", String(Math.max(1, Math.ceil((error.retryAt - Date.now()) / 1000))));
  }
  const message = Schema.isSchemaError(error)
    ? "Invalid request: " + formatIssues(error.issue).issues.map(i => i.path?.join(".") || "body").join(", ")
    : error instanceof ApiError
        ? error.message
        : status === 401
          ? "Authentication required"
          : status === 403
            ? "Permission denied"
            : status === 404
              ? "Not found"
              : status === 429
                ? "Rate limited by provider"
                : status === 503
                  ? "Provider temporarily unavailable"
                  : "Provider request failed";
  if (plain) {
    res.writeHead(status, {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "no-store",
    });
    res.end(message);
    return;
  }
  sendJson(res, status, { error: message });
}
async function streamFile(file, res, forceAttachment = false) {
  const safeHeaders = {};
  for (const [key, value] of file.headers) {
    if (SAFE_FILE_HEADERS.has(key.toLowerCase())) safeHeaders[key] = value;
  }
  if (forceAttachment) {
    const existing = safeHeaders["content-disposition"] || safeHeaders["Content-Disposition"] || "";
    delete safeHeaders["content-disposition"];
    delete safeHeaders["Content-Disposition"];
    safeHeaders["Content-Disposition"] = existing
      ? existing.replace(/^inline\b/i, "attachment")
      : "attachment";
  }
  res.writeHead(file.status, {
    ...safeHeaders,
    "Content-Security-Policy": "sandbox; default-src 'none'",
    "Cross-Origin-Resource-Policy": "same-origin",
    "X-Content-Type-Options": "nosniff",
  });
  if (file.body) await pipeline(Readable.fromWeb(file.body), res);
  else res.end();
}
