import "./proxy-env.mjs";
import { folderAction, topicAction } from "./telegram/actions.ts";
import { messageText, mentions } from "./message-body.mjs";
import { resolveAndReadLink } from "./links.mjs";
import { request } from "node:http";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { McpProtocol, McpSchema, McpServer } from "effect/ai";
import { NodeRuntime, NodeStdio } from "@effect/platform-node";
import { Context, Effect, Layer, Schema as S, Struct } from "effect";
import { serverConfig } from "./config.mjs";
import {
  aiTriageConfigSchema,
  chatPatch,
  folderInput,
  folderMembershipPatch,
  notificationExceptionsSchema,
  notificationMode,
  notificationPolicySchema,
  notificationScheduleSchema,
  notificationUrgency,
  settingsPatch,
} from "./store.mjs";

function encodeMultipart({ filename, mimeType, data, fields }) {
  const boundary = "----DerpMcp" + randomBytes(12).toString("hex");
  const safeName = String(filename || "attachment").replace(/["\r\n\\]/g, "_");
  const safeMime = String(mimeType || "application/octet-stream").replace(/[\r\n]/g, "");
  const parts = [];
  for (const [k, v] of Object.entries(fields ?? {})) {
    if (v === undefined || v === "") continue;
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
        "utf8",
      ),
    );
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: ${safeMime}\r\n\r\n`,
      "utf8",
    ),
  );
  parts.push(data);
  parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(parts),
  };
}

const activeMcpTool = new AsyncLocalStorage();

export function socketApi(socketPath) {
  return (method, path, data, options) =>
    new Promise((resolve, reject) => {
      const bytes = options && "offset" in options ? options : undefined;
      const rawImage = options?.rawImage ? { maxBytes: options.maxBytes ?? 12 * 1024 * 1024 } : undefined;
      const multipart = options?.multipart ? encodeMultipart(options.multipart) : undefined;
      const body = multipart
        ? multipart.body
        : data === undefined
          ? undefined
          : Buffer.from(JSON.stringify(data), "utf8");
      const toolName = activeMcpTool.getStore();
      const baseHeaders = toolName ? { "X-Derp-Client": "mcp:" + toolName } : {};
      const req = request(
        {
          socketPath,
          path,
          method,
          headers: bytes
            ? { ...baseHeaders, Range: "bytes=" + bytes.offset + "-" + (bytes.offset + bytes.count - 1) }
            : multipart
              ? { ...baseHeaders, "Content-Type": multipart.contentType, "Content-Length": body.length }
              : body
                ? { ...baseHeaders, "Content-Type": "application/json", "Content-Length": body.length }
                : baseHeaders,
        },
        (res) => {
          const chunks = [];
          res.on("error", reject);
          let size = 0;
          res.on("data", (chunk) => {
            size += chunk.length;
            if (
              bytes &&
              size > Math.max(bytes.count, res.statusCode >= 400 ? 8192 : 0)
            ) {
              res.destroy(new Error("Provider did not honor the requested attachment range"));
            } else if (rawImage && size > Math.max(rawImage.maxBytes, res.statusCode >= 400 ? 8192 : 0)) {
              res.destroy(new Error(`Image attachment exceeds ${rawImage.maxBytes} byte limit`));
            } else chunks.push(chunk);
          });
          res.on("end", () => {
            try {
              const content = Buffer.concat(chunks);
              if (rawImage && res.statusCode < 400) {
                const mimeType = String(res.headers["content-type"] || "application/octet-stream")
                  .split(";")[0]
                  .trim()
                  .toLowerCase();
                if (!mimeType.startsWith("image/"))
                  return reject(
                    new Error(`Attachment is ${mimeType}, not an image; use read_attachment instead`),
                  );
                return resolve({
                  mimeType,
                  bytes: content.length,
                  data: new Uint8Array(content.buffer, content.byteOffset, content.byteLength),
                });
              }
              if (bytes && res.statusCode < 400) {
                if (bytes.offset && res.statusCode !== 206)
                  throw new Error("Attachment range unavailable");
                return resolve({
                  offset: bytes.offset,
                  length: content.length,
                  mimeType: res.headers["content-type"],
                  range: res.headers["content-range"],
                  base64: content.toString("base64"),
                });
              }
              const value = JSON.parse(content.toString("utf8"));
              if (res.statusCode >= 400)
                return reject(new Error(value.error || "Workspace request failed"));
              resolve(value);
            } catch (e) {
              reject(e);
            }
          });
        },
      );
      req.setTimeout(60000, () => req.destroy(new Error("Workspace request timed out")));
      req.on("error", (e) =>
        reject(
          e.code === "ENOENT" || e.code === "ECONNREFUSED"
            ? new Error("Start DerpMessenger for this workspace first")
            : e,
        ),
      );
      req.end(body);
    });
}
const id = S.String.check(S.isMinLength(1));
const text = S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(65536));
const limit = S.optionalKey(
  S.Int.check(S.isGreaterThanOrEqualTo(1)).check(S.isLessThanOrEqualTo(100)),
);
const chatURL = (chatId) => "/api/chats/" + encodeURIComponent(chatId);
const messageURL = (cid, mid) => chatURL(cid) + "/messages/" + encodeURIComponent(mid);
function query(path, params) {
  const values = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) values.set(k, String(v));
  return path + (values.size ? "?" + values : "");
}
export function messagingMcp(call) {
  const registrations = [];
  function register(
    name,
    description,
    fields,
    handler,
    { read = false, destructive = false } = {},
  ) {
    const schema = S.Struct(fields);
    const { schema: json, definitions } = S.toJsonSchemaDocument(schema, {
      onExcessProperty: "error",
    });
    const decode = S.decodeUnknownEffect(schema, { onExcessProperty: "error" });
    registrations.push({
      tool: new McpSchema.Tool({
        name,
        description,
        inputSchema: Object.keys(fields).length
          ? { ...json, ...(Object.keys(definitions).length ? { $defs: definitions } : {}) }
          : { type: "object", properties: {}, additionalProperties: false },
        annotations: { readOnlyHint: read, destructiveHint: destructive },
      }),
      annotations: Context.empty(),
      handle: (args) =>
        decode(args ?? {}).pipe(
          Effect.flatMap((input) =>
            Effect.tryPromise({
              try: () => activeMcpTool.run(name, () => Promise.resolve(handler(input))),
              catch: (error) => error,
            }),
          ),
          Effect.map(
            (value) =>
              new McpSchema.CallToolResult({
                content:
                  value && typeof value === "object" && Array.isArray(value.__mcpContent)
                    ? value.__mcpContent
                    : [{ type: "text", text: JSON.stringify(value) }],
              }),
          ),
          Effect.catch((error) =>
            Effect.succeed(
              new McpSchema.CallToolResult({
                isError: true,
                content: [{ type: "text", text: error.message }],
              }),
            ),
          ),
        ),
    });
  }
  const searchKind = S.optionalKey(
    S.Literals(["photos", "videos", "files", "audio", "links", "voice", "gifs"]),
  );
  const unixTimestamp = S.optionalKey(
    S.Int.check(S.isGreaterThanOrEqualTo(0)).check(S.isLessThanOrEqualTo(253402214399)),
  );
  register("list_accounts", "List connected accounts.", {}, () => call("GET", "/api/accounts"), {
    read: true,
  });
  register(
    "get_workspace",
    "Read the full workspace snapshot including accounts (with error/retryAt diagnostics), chats, folders, and settings.",
    { cachedOnly: S.optionalKey(S.Boolean) },
    ({ cachedOnly }) => call("GET", query("/api/workspace", { cached: cachedOnly ? "1" : undefined })),
    { read: true },
  );
  register(
    "list_chats",
    "List chats and their account-scoped IDs. Set cachedOnly=true for instant local SQLite reads without hitting upstream APIs.",
    {
      folderId: S.optionalKey(id),
      accountId: S.optionalKey(id),
      cachedOnly: S.optionalKey(S.Boolean),
    },
    ({ folderId, accountId, cachedOnly }) =>
      call("GET", query("/api/chats", { folderId, accountId, cached: cachedOnly ? "1" : undefined })),
    { read: true },
  );
  register(
    "create_room",
    "Create a public channel or private room in a Rocket.Chat account.",
    {
      accountId: id,
      type: S.Literals(["c", "p"]),
      name: id,
      members: S.optionalKey(S.Array(id).check(S.isMaxLength(100))),
    },
    ({ accountId, ...p }) =>
      call("POST", "/api/accounts/" + encodeURIComponent(accountId) + "/rooms", p),
  );
  register(
    "join_room",
    "Join a Rocket.Chat channel by its upstream room ID.",
    { accountId: id, roomId: id, code: S.optionalKey(id) },
    ({ accountId, ...p }) =>
      call("POST", "/api/accounts/" + encodeURIComponent(accountId) + "/join", p),
  );
  register(
    "list_topics",
    "List or search topics in a Telegram forum.",
    { chatId: id, query: S.optionalKey(text), cursor: S.optionalKey(id) },
    ({ chatId, query: q, cursor }) =>
      call("GET", query(chatURL(chatId) + "/topics", { q, cursor })),
    { read: true },
  );
  register(
    "read_topic",
    "Read a page of messages in a Telegram forum topic.",
    {
      chatId: id,
      topicId: S.Int.check(S.isGreaterThan(0)),
      count: limit,
      cursor: S.optionalKey(id),
    },
    ({ chatId, topicId, ...page }) =>
      call("GET", query(chatURL(chatId) + "/topics/" + topicId, page)),
    { read: true },
  );
  register(
    "create_topic",
    "Create a topic in a Telegram forum.",
    { chatId: id, title: S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(128)) },
    ({ chatId, title }) => call("POST", chatURL(chatId) + "/topics", { action: "create", title }),
  );
  register(
    "manage_topic",
    "Create, edit, close/reopen, pin, mark read, or delete a topic in a Telegram forum.",
    {
      chatId: id,
      change: topicAction.annotate({ parseOptions: { onExcessProperty: "error" } }),
    },
    ({ chatId, change }) => call("POST", chatURL(chatId) + "/topics", change),
    { destructive: true },
  );
  register(
    "list_members",
    "List members of a channel or private room.",
    { chatId: id, count: limit, offset: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))) },
    ({ chatId, ...p }) => call("GET", query(chatURL(chatId) + "/members", p)),
    { read: true },
  );
  register(
    "invite_member",
    "Invite a user to a room.",
    { chatId: id, userId: id },
    ({ chatId, userId }) => call("POST", chatURL(chatId) + "/members", { userId }),
  );
  register(
    "remove_member",
    "Remove a member from a room.",
    { chatId: id, userId: id },
    ({ chatId, userId }) =>
      call("DELETE", chatURL(chatId) + "/members/" + encodeURIComponent(userId)),
    { destructive: true },
  );
  register(
    "leave_room",
    "Leave the specified room.",
    { chatId: id },
    ({ chatId }) => call("POST", chatURL(chatId) + "/leave", {}),
    { destructive: true },
  );
  register(
    "update_chat",
    "Set notification preferences (muted, muteUntil, notifications mode, showPreviews) and archive state. Rocket.Chat personal archive and granular notification modes are stored in this workspace.",
    { chatId: id, ...chatPatch.fields },
    ({ chatId, ...p }) => call("PATCH", chatURL(chatId), p),
  );
  register(
    "pin_chat",
    "Pin or unpin a Telegram dialog in the chat list.",
    { chatId: id, pinned: S.Boolean },
    ({ chatId, pinned }) =>
      call("POST", chatURL(chatId) + "/telegram", { action: "pin-dialog", selected: pinned }),
  );
  register(
    "read_attachment",
    "Read a bounded byte range from a message attachment. Returns base64 data and the provider's content range.",
    {
      chatId: id,
      messageId: id,
      fileId: S.optionalKey(id),
      offset: S.Int.check(S.isGreaterThanOrEqualTo(0))
        .check(S.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER - 65536))
        .pipe(S.withDecodingDefaultKey(Effect.succeed(0))),
      count: S.Int.check(S.isGreaterThanOrEqualTo(1))
        .check(S.isLessThanOrEqualTo(65536))
        .pipe(S.withDecodingDefaultKey(Effect.succeed(16384))),
    },
    ({ chatId, messageId, fileId, offset, count }) =>
      call("GET", query(messageURL(chatId, messageId) + "/attachment", { fileId }), undefined, {
        offset,
        count,
      }),
    { read: true },
  );
  register(
    "transcribe_voice",
    "Transcribe a Telegram voice message using local AI speech recognition (faster-whisper). Caches results in SQLite.",
    {
      chatId: id,
      messageId: id,
      force: S.optionalKey(S.Boolean),
      language: S.optionalKey(S.String.check(S.isBetweenLength(2, 16))),
    },
    ({ chatId, messageId, force, language }) =>
      call("POST", messageURL(chatId, messageId) + "/transcribe", {
        ...(force ? { force } : {}),
        ...(language ? { language } : {}),
      }),
    { read: true },
  );
  register(
    "view_attachment",
    "View an image attachment from a Rocket.Chat or Telegram message at full original resolution (returns an MCP image block for vision models, up to 12 MiB).",
    {
      chatId: id,
      messageId: id,
      fileId: S.optionalKey(id),
    },
    async ({ chatId, messageId, fileId }) => {
      const img = await call(
        "GET",
        query(messageURL(chatId, messageId) + "/attachment", { fileId }),
        undefined,
        { rawImage: true, maxBytes: 12 * 1024 * 1024 },
      );
      return {
        __mcpContent: [
          { type: "image", data: img.data, mimeType: img.mimeType },
          { type: "text", text: JSON.stringify({ mimeType: img.mimeType, bytes: img.bytes }) },
        ],
      };
    },
    { read: true },
  );
  register(
    "read_messages",
    "Read a page of a chat history without marking it read.",
    { chatId: id, count: limit, cursor: S.optionalKey(id) },
    ({ chatId, ...p }) => call("GET", query(chatURL(chatId) + "/messages", p)),
    { read: true },
  );
  register(
    "search_messages",
    "Search messages in a chat by query and/or filters (kind, date bounds, sender, pagination).",
    {
      chatId: id,
      query: S.optionalKey(text),
      kind: searchKind,
      minDate: unixTimestamp,
      maxDate: unixTimestamp,
      fromPeerId: S.optionalKey(id),
      count: limit,
      cursor: S.optionalKey(S.String.check(S.isMinLength(1)).check(S.isMaxLength(2048))),
    },
    ({ chatId, query: q, ...filters }) =>
      call("GET", query(chatURL(chatId) + "/search", { q, ...filters })),
    { read: true },
  );
  register(
    "send_message",
    "Send a message to the specified chat. Reuse requestId when retrying.",
    {
      chatId: id,
      text: messageText,
      mentions,
      requestId: S.optionalKey(S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{1,128}$/))),
      threadId: S.optionalKey(id),
    },
    ({ chatId, requestId, ...message }) =>
      call("POST", chatURL(chatId) + "/messages", { ...message, id: requestId }),
  );
  register(
    "send_attachment",
    "Upload and send a file attachment (provided as base64) to a chat.",
    {
      chatId: id,
      filename: S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(255)),
      mimeType: S.optionalKey(S.String.check(S.isMinLength(1)).check(S.isMaxLength(128))),
      base64: S.String.check(S.isMinLength(1)),
      text: S.optionalKey(S.String.check(S.isMaxLength(65536))),
      threadId: S.optionalKey(id),
      mediaKind: S.optionalKey(S.Literals(["voice", "round-video", "file", "media"])),
    },
    ({ chatId, filename, mimeType, base64, text: caption, threadId, mediaKind }) =>
      call("POST", chatURL(chatId) + "/attachments", undefined, {
        multipart: {
          filename,
          mimeType,
          data: Buffer.from(base64, "base64"),
          fields: { text: caption, threadId, mediaKind },
        },
      }),
  );
  register(
    "search_workspace",
    "Search connected accounts. Returns per-account search errors if a provider restricts global search.",
    {
      query: S.optionalKey(text),
      accountId: S.optionalKey(id),
      kind: searchKind,
      minDate: unixTimestamp,
      maxDate: unixTimestamp,
      fromPeerId: S.optionalKey(id),
      count: limit,
      cursor: S.optionalKey(S.String.check(S.isMinLength(1)).check(S.isMaxLength(32768))),
    },
    ({ query: q, ...filters }) => call("GET", query("/api/search", { q, ...filters })),
    { read: true },
  );
  register(
    "read_around",
    "Read a history window centered on a search result.",
    { chatId: id, messageId: id, count: limit },
    ({ chatId, messageId, count }) =>
      call("GET", query(messageURL(chatId, messageId) + "/around", { count })),
    { read: true },
  );
  register(
    "queue_message",
    "Persist an outgoing text message on the server for delivery when its provider is reachable.",
    {
      chatId: id,
      text: messageText,
      mentions,
      requestId: S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{1,128}$/)),
      threadId: S.optionalKey(id),
    },
    ({ chatId, requestId, ...message }) =>
      call("POST", chatURL(chatId) + "/outbox", { ...message, id: requestId }),
  );
  register(
    "list_outbox",
    "Show pending or failed deliveries in a specific chat, or across all chats when chatId is omitted.",
    { chatId: S.optionalKey(id) },
    ({ chatId }) => call("GET", chatId ? chatURL(chatId) + "/outbox" : "/api/outbox"),
    { read: true },
  );
  register(
    "retry_queued_message",
    "Retry a failed queued message.",
    { chatId: id, requestId: id },
    ({ chatId, requestId }) =>
      call("POST", chatURL(chatId) + "/outbox/" + encodeURIComponent(requestId), {}),
  );
  register(
    "cancel_queued_message",
    "Cancel a message that is still in the outbox.",
    { chatId: id, requestId: id },
    ({ chatId, requestId }) =>
      call("DELETE", chatURL(chatId) + "/outbox/" + encodeURIComponent(requestId)),
    { destructive: true },
  );
  register(
    "resolve_link",
    "Resolve a Rocket.Chat or Telegram link (chat, DM, channel, private room, thread, forum topic, or message URL like https://rc.bcs.ru/direct/<roomId>/thread/<threadId> or https://t.me/...) to its workspace IDs and immediately read its messages/thread (set read=false to resolve IDs only).",
    {
      url: S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(4096)),
      read: S.optionalKey(S.Boolean),
      accountId: S.optionalKey(id),
      count: limit,
      cursor: S.optionalKey(id),
      offset: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))),
    },
    (input) => resolveAndReadLink(call, input),
    { read: true },
  );
  register(
    "list_threads",
    "List or search threads in a Rocket.Chat room.",
    {
      chatId: id,
      type: S.optionalKey(S.Literals(["all", "following", "unread"])),
      query: S.optionalKey(text),
      count: limit,
      cursor: S.optionalKey(id),
      offset: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))),
    },
    ({ chatId, query: q, ...p }) =>
      call("GET", query(chatURL(chatId) + "/threads", { ...p, q })),
    { read: true },
  );
  register(
    "read_thread",
    "Read replies to a specific message.",
    {
      chatId: id,
      messageId: id,
      count: limit,
      cursor: S.optionalKey(id),
      offset: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))),
    },
    ({ chatId, messageId, ...p }) =>
      call("GET", query(messageURL(chatId, messageId) + "/thread", p)),
    { read: true },
  );
  register(
    "edit_message",
    "Edit the text of an existing message.",
    { chatId: id, messageId: id, text: messageText, mentions },
    ({ chatId, messageId, ...body }) => call("PATCH", messageURL(chatId, messageId), body),
    { destructive: true },
  );
  register(
    "delete_message",
    "Delete a message using its provider permissions. Specify scope='self' to delete only for yourself when supported.",
    { chatId: id, messageId: id, scope: S.optionalKey(S.Literals(["self", "everyone"])) },
    ({ chatId, messageId, scope }) =>
      call("DELETE", query(messageURL(chatId, messageId), { scope })),
    { destructive: true },
  );
  register(
    "pin_message",
    "Pin or unpin a message in a chat.",
    { chatId: id, messageId: id, selected: S.Boolean },
    ({ chatId, messageId, selected }) =>
      call("PUT", messageURL(chatId, messageId) + "/pin", { selected }),
  );
  register(
    "star_message",
    "Star or unstar a message in a Rocket.Chat room.",
    { chatId: id, messageId: id, selected: S.Boolean },
    ({ chatId, messageId, selected }) =>
      call("PUT", messageURL(chatId, messageId) + "/star", { selected }),
  );
  register(
    "forward_message",
    "Forward a message to another chat on the same account.",
    { chatId: id, messageId: id, toChatId: id },
    ({ chatId, messageId, toChatId }) =>
      call("POST", messageURL(chatId, messageId) + "/forward", { toChatId }),
  );
  register(
    "list_pinned_messages",
    "List pinned messages in a chat.",
    { chatId: id, count: limit, offset: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))) },
    ({ chatId, ...p }) => call("GET", query(chatURL(chatId) + "/pinned", p)),
    { read: true },
  );
  register(
    "list_starred_messages",
    "List starred messages in a chat.",
    { chatId: id, count: limit, offset: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))) },
    ({ chatId, ...p }) => call("GET", query(chatURL(chatId) + "/starred", p)),
    { read: true },
  );
  register(
    "get_drafts",
    "Read locally saved drafts for a chat.",
    { chatId: id },
    ({ chatId }) => call("GET", chatURL(chatId) + "/drafts"),
    { read: true },
  );
  register(
    "save_draft",
    "Save or clear (empty text) a local draft for a chat, thread, or message edit.",
    {
      chatId: id,
      text: S.String.check(S.isMaxLength(65536)),
      thread: S.optionalKey(S.String.check(S.isMaxLength(1024))),
      editing: S.optionalKey(S.String.check(S.isMaxLength(1024))),
      mentions,
    },
    ({ chatId, ...draft }) => call("PUT", chatURL(chatId) + "/drafts", draft),
  );
  register(
    "set_reaction",
    "Add or remove a reaction.",
    { chatId: id, messageId: id, emoji: id, react: S.Boolean },
    ({ chatId, messageId, ...p }) => call("POST", messageURL(chatId, messageId) + "/reactions", p),
  );
  register(
    "mark_chat_read",
    "Mark the chat read with the upstream messenger.",
    { chatId: id },
    (a) => call("POST", chatURL(a.chatId) + "/read", {}),
  );
  register(
    "mark_chat_unread",
    "Mark the chat unread with the upstream messenger.",
    { chatId: id },
    (a) => call("POST", chatURL(a.chatId) + "/unread", {}),
  );
  register(
    "list_telegram_folders",
    "List native folders synchronized with the selected Telegram account.",
    { accountId: id },
    ({ accountId }) => call("GET", "/api/accounts/" + encodeURIComponent(accountId) + "/folders"),
    { read: true },
  );
  register(
    "manage_telegram_folder",
    "Save, reorder or delete native folders in a Telegram account. Folder membership uses Telegram peer IDs.",
    {
      accountId: id,
      change: folderAction.annotate({ parseOptions: { onExcessProperty: "error" } }),
    },
    ({ accountId, change }) =>
      call("POST", "/api/accounts/" + encodeURIComponent(accountId) + "/folders", change),
    { destructive: true },
  );
  register(
    "list_folders",
    "List workspace chat folders and their inclusion and exclusion rules.",
    {},
    () => call("GET", "/api/folders"),
    { read: true },
  );
  register("create_folder", "Create a folder shared across messengers.", folderInput.fields, (a) =>
    call("POST", "/api/folders", a),
  );
  register(
    "update_folder",
    "Change a folder name or membership rules.",
    { folderId: id, ...Struct.map(folderInput.fields, S.optionalKey) },
    ({ folderId, ...p }) => call("PATCH", "/api/folders/" + encodeURIComponent(folderId), p),
  );
  register(
    "modify_folder_membership",
    "Atomically add or remove chats in a workspace folder's include/exclude lists without overwriting other members.",
    { folderId: id, ...folderMembershipPatch.fields },
    ({ folderId, ...p }) =>
      call("POST", "/api/folders/" + encodeURIComponent(folderId) + "/membership", p),
  );
  register(
    "delete_folder",
    "Remove a folder from the workspace.",
    { folderId: id },
    (a) => call("DELETE", "/api/folders/" + encodeURIComponent(a.folderId)),
    { destructive: true },
  );
  register("get_settings", "Read workspace settings.", {}, () => call("GET", "/api/settings"), {
    read: true,
  });
  register("update_settings", "Set workspace appearance and notification preferences.", settingsPatch.fields, (a) =>
    call("PATCH", "/api/settings", a),
  );
  register(
    "get_notification_rules",
    "Read global notification settings, per-folder notification policies, and per-chat notification overrides.",
    {},
    () => call("GET", "/api/notifications/rules"),
    { read: true },
  );
  register(
    "explain_notification",
    "Explain the effective notification policy for a chat (showing inheritance from Chat -> Folder -> Global), current schedule state, and optionally simulate whether a sample message would notify.",
    {
      chatId: id,
      sampleMessage: S.optionalKey(
        S.Struct({
          author: S.optionalKey(S.String.check(S.isMaxLength(120))),
          text: S.optionalKey(S.String.check(S.isMaxLength(2000))),
          directMention: S.optionalKey(S.Boolean),
          broadcastMention: S.optionalKey(S.Boolean),
          threadParticipating: S.optionalKey(S.Boolean),
          replyToMe: S.optionalKey(S.Boolean),
        }),
      ),
    },
    ({ chatId, sampleMessage }) =>
      sampleMessage
        ? call("POST", "/api/notifications/explain", { chatId, sampleMessage })
        : call("GET", query("/api/notifications/explain", { chatId })),
    { read: true },
  );
  register(
    "list_notification_log",
    "List recent desktop notification decisions (shown and suppressed) with their exact reasons and AI triage verdicts.",
    {
      limit: S.optionalKey(S.Int.check(S.isBetween({ minimum: 1, maximum: 250 }))),
      chatId: S.optionalKey(id),
    },
    (p) => call("GET", query("/api/notifications/log", p)),
    { read: true },
  );
  register(
    "set_global_notifications",
    "Configure global desktop notification rules: mode, sound, previews, granular exceptions (direct mentions without @all/@here, participating threads, replies, keywords), schedule/quiet hours, and AI triage settings.",
    {
      notifications: S.optionalKey(notificationMode),
      sound: S.optionalKey(S.Boolean),
      showPreviews: S.optionalKey(S.Boolean),
      notificationExceptions: S.optionalKey(S.NullOr(notificationExceptionsSchema)),
      notificationSchedule: S.optionalKey(S.NullOr(notificationScheduleSchema)),
      aiTriage: S.optionalKey(S.NullOr(aiTriageConfigSchema)),
    },
    (p) => call("PATCH", "/api/settings", p),
  );
  register(
    "set_folder_notifications",
    "Set or clear the notification policy (mode, mute/snooze, exceptions, schedule, AI triage mode & prompt) for a workspace folder. Pass notifications: null to clear.",
    {
      folderId: id,
      notifications: S.NullOr(notificationPolicySchema),
    },
    ({ folderId, notifications }) =>
      call("PATCH", "/api/folders/" + encodeURIComponent(folderId), { notifications }),
  );
  register(
    "set_chat_notifications",
    "Set per-chat notification overrides including mute/snooze, granular exceptions (e.g. allow direct @mentions and participating threads while muted), schedule, and AI triage override.",
    { chatId: id, ...chatPatch.fields },
    ({ chatId, ...p }) => call("PATCH", chatURL(chatId), p),
  );
  register(
    "send_notification",
    "Immediately send a Linux desktop notification directly from the AI assistant (for escalations or digests).",
    {
      chatId: S.optionalKey(id),
      title: S.Trim.check(S.isMinLength(1), S.isMaxLength(120)),
      body: S.String.check(S.isMaxLength(1000)),
      urgency: S.optionalKey(notificationUrgency),
      sound: S.optionalKey(S.Boolean),
    },
    (p) => call("POST", "/api/notifications/send", p),
  );
  register(
    "list_pending_triage",
    "List incoming messages currently awaiting AI notification triage (with chat context, folder rules, and baseline static verdict). Set waitMs (up to 25000) to long-poll for the next incoming event.",
    {
      waitMs: S.optionalKey(S.Int.check(S.isBetween({ minimum: 0, maximum: 25000 }))),
    },
    (p) => call("GET", query("/api/notifications/triage/pending", p)),
    { read: true },
  );
  register(
    "decide_notification",
    "Submit an AI triage verdict (show or suppress) for a pending incoming message event, optionally overriding title, body summary, urgency, or sound regardless of static mute/schedule rules.",
    {
      eventId: id,
      action: S.Literals(["show", "suppress"]),
      title: S.optionalKey(S.String.check(S.isMaxLength(120))),
      body: S.optionalKey(S.String.check(S.isMaxLength(500))),
      urgency: S.optionalKey(notificationUrgency),
      sound: S.optionalKey(S.Boolean),
      reason: S.optionalKey(S.String.check(S.isMaxLength(200))),
    },
    ({ eventId, ...decision }) =>
      call("POST", "/api/notifications/triage/" + encodeURIComponent(eventId) + "/decide", decision),
  );
  return McpServer.layerStdio({
    name: "derpmessenger",
    version: "0.1.0",
    protocols: [
      McpProtocol.v2025_11_25,
      McpProtocol.v2025_06_18,
      McpProtocol.v2025_03_26,
      McpProtocol.v2024_11_05,
    ],
    registrations: Layer.effectDiscard(
      McpServer.McpServer.use((server) =>
        Effect.forEach(registrations, (tool) => server.addTool(tool), { discard: true }),
      ),
    ),
  });
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = messagingMcp(socketApi(serverConfig().socketPath));
  NodeRuntime.runMain(Layer.launch(server.pipe(Layer.provide(NodeStdio.layer))));
}
