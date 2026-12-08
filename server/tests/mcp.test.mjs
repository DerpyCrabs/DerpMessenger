import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createApplication } from "../application.mjs";
import { serverConfig } from "../config.mjs";

test("MCP folder and settings mutations reach the live workspace and survive a server restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-mcp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = serverConfig({ DERP_DATA_DIR: dir, DERP_SANDBOX: "1" });
  let app = await createApplication(config);
  t.after(() => app.close());
  assert.equal((await stat(config.socketPath)).mode & 0o777, 0o600);
  const client = new Client({ name: "workspace-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../mcp.mjs", import.meta.url))],
    env: { DERP_DATA_DIR: dir },
  });
  await client.connect(transport);
  t.after(() => client.close());
  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return JSON.parse(result.content[0].text);
  };
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  assert.ok(tools.every((tool) => tool.inputSchema.type === "object"));
  const findTool = (name) => tools.find((tool) => tool.name === name);
  assert.equal(findTool("list_folders").annotations.readOnlyHint, true);
  assert.equal(findTool("delete_folder").annotations.destructiveHint, true);
  assert.deepEqual(findTool("update_folder").inputSchema.required, ["folderId"]);
  assert.equal((await client.callTool({
    name: "update_settings", arguments: { theme: "invalid" },
  })).isError, true);
  for (const n of [
    "create_folder",
    "read_messages",
    "send_message",
    "update_chat",
    "update_settings",
  ])
    assert.ok(names.includes(n));
  const folder = await call("create_folder", {
    name: "Weekend",
    include: { types: ["Bots"], chats: [] },
    exclude: { types: ["Archived"], chats: [] },
  });
  await call("update_folder", { folderId: folder.id, name: "Bots" });
  assert.equal((await app.workspace.snapshot()).folders[0].name, "Bots");
  await call("update_settings", { density: "compact" });
  await app.close();
  app = await createApplication(config);
  assert.equal((await call("get_settings")).density, "compact");
  assert.equal((await call("list_folders"))[0].id, folder.id);
  await call("delete_folder", { folderId: folder.id });
  assert.deepEqual(await call("list_folders"), []);
  assert.equal(
    (await client.callTool({ name: "delete_folder", arguments: { folderId: folder.id } })).isError,
    true,
  );
});

test("MCP strictly rejects unknown fields, supports granular notifications, atomic folder membership, attachments, and extended chat tools", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-mcp-ext-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = serverConfig({ DERP_DATA_DIR: dir, DERP_SANDBOX: "1" });
  const providerCalls = [];
  const app = await createApplication(config, {
    connect: (account) => ({
      rooms: async () => [{ id: "r1", name: "General", muted: false }],
      setMuted: async (peer, selected) => { providerCalls.push(["setMuted", peer, selected]); },
      unread: async (peer) => { providerCalls.push(["unread", peer]); return {}; },
      pin: async (peer, mid, selected) => { providerCalls.push(["pin", peer, mid, selected]); return {}; },
      star: async (peer, mid, selected) => { providerCalls.push(["star", peer, mid, selected]); return {}; },
      forward: async (peer, mid, opts) => { providerCalls.push(["forward", peer, mid, opts]); return { id: "fwd-1" }; },
      pinned: async (peer, page) => { providerCalls.push(["pinned", peer, page]); return { messages: [{ id: "p1", text: "pinned" }], total: 1 }; },
      starred: async (peer, page) => { providerCalls.push(["starred", peer, page]); return { messages: [{ id: "s1", text: "starred" }], total: 1 }; },
      remove: async (peer, mid, everyone) => { providerCalls.push(["remove", peer, mid, everyone]); return {}; },
      search: async (peer, q, filters) => { providerCalls.push(["search", peer, q, filters]); return { messages: [{ id: "m1", text: "found" }], cursor: null }; },
      upload: async (peer, file, text, threadId, mediaKind) => {
        const content = await file.text();
        providerCalls.push(["upload", peer, file.name, file.type, content, text, threadId, mediaKind]);
        return { id: "up-1", text };
      },
      send: async () => { throw Object.assign(new Error("offline"), { status: 503 }); },
    }),
  });
  t.after(() => app.close());

  app.workspace.store.saveAccount({ id: "rc-1", source: "Rocket.Chat", name: "Work", session: {} });
  app.workspace.store.cache("rc-1", "rooms", "", [{ id: "r1", name: "General", muted: false }]);

  const client = new Client({ name: "workspace-ext-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../mcp.mjs", import.meta.url))],
    env: { DERP_DATA_DIR: dir },
  });
  await client.connect(transport);
  t.after(() => client.close());

  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, `${name} failed: ${JSON.stringify(result.content)}`);
    return JSON.parse(result.content[0].text);
  };

  // Excess property must be rejected instead of silently dropped.
  const typoResult = await client.callTool({
    name: "update_settings",
    arguments: { density: "compact", notARealField: true },
  });
  assert.equal(typoResult.isError, true);

  // Cached workspace & filtered list_chats work without hitting upstream.
  const snap = await call("get_workspace", { cachedOnly: true });
  assert.equal(snap.chats.length, 1);
  const cachedChats = await call("list_chats", { cachedOnly: true, accountId: "rc-1" });
  assert.equal(cachedChats.length, 1);
  assert.equal(cachedChats[0].id, "rc-1:r1");

  // Granular notification settings on chat and workspace.
  const future = Date.now() + 3600_000;
  const chatPref = await call("update_chat", {
    chatId: "rc-1:r1",
    muteUntil: future,
    notifications: "mentions",
    showPreviews: false,
  });
  assert.equal(chatPref.muted, true);
  assert.equal(chatPref.notifications, "mentions");
  assert.equal(chatPref.showPreviews, false);
  assert.deepEqual(providerCalls.shift(), ["setMuted", "r1", true]);

  const settings = await call("update_settings", {
    notifications: "mentions",
    sound: false,
    showPreviews: false,
  });
  assert.equal(settings.notifications, "mentions");
  assert.equal(settings.sound, false);
  assert.equal(settings.showPreviews, false);

  // Atomic folder membership modification.
  const folder = await call("create_folder", {
    name: "Focus",
    include: { types: [], chats: ["rc-1:r1"] },
    exclude: { types: [], chats: [] },
  });
  const mod1 = await call("modify_folder_membership", {
    folderId: folder.id,
    addInclude: ["rc-1:r2"],
    addExclude: ["rc-1:r1"],
  });
  assert.deepEqual(mod1.include.chats, ["rc-1:r2"]);
  assert.deepEqual(mod1.exclude.chats, ["rc-1:r1"]);

  // Drafts, unread, pin, star, forward, pinned/starred lists.
  await call("save_draft", { chatId: "rc-1:r1", text: "WIP note" });
  const drafts = await call("get_drafts", { chatId: "rc-1:r1" });
  assert.equal(drafts[0].text, "WIP note");

  await call("mark_chat_unread", { chatId: "rc-1:r1" });
  await call("pin_message", { chatId: "rc-1:r1", messageId: "m1", selected: true });
  await call("star_message", { chatId: "rc-1:r1", messageId: "m1", selected: true });
  await call("forward_message", { chatId: "rc-1:r1", messageId: "m1", toChatId: "rc-1:r2" });
  assert.equal((await call("list_pinned_messages", { chatId: "rc-1:r1" })).messages[0].id, "p1");
  assert.equal((await call("list_starred_messages", { chatId: "rc-1:r1" })).messages[0].id, "s1");

  // Delete with explicit scope='self' passes everyone=false.
  await call("delete_message", { chatId: "rc-1:r1", messageId: "m1", scope: "self" });
  assert.ok(providerCalls.some((c) => c[0] === "remove" && c[2] === "m1" && c[3] === false));

  // Search with filters.
  await call("search_messages", {
    chatId: "rc-1:r1",
    query: "report",
    kind: "files",
    minDate: 1000,
    maxDate: 2000,
    count: 10,
  });
  const searchCall = providerCalls.find((c) => c[0] === "search");
  assert.equal(searchCall[2], "report");
  assert.equal(searchCall[3].kind, "files");
  assert.equal(searchCall[3].count, 10);

  // Global list_outbox without chatId.
  await call("queue_message", { chatId: "rc-1:r1", text: "queued", requestId: "req-global" });
  const globalOutbox = await call("list_outbox");
  assert.equal(globalOutbox.length, 1);
  assert.equal(globalOutbox[0].chatId, "rc-1:r1");

  // Base64 multipart attachment upload over Unix socket.
  const uploaded = await call("send_attachment", {
    chatId: "rc-1:r1",
    filename: "hello.txt",
    mimeType: "text/plain",
    base64: Buffer.from("hello mcp file", "utf8").toString("base64"),
    text: "See attached",
    mediaKind: "file",
  });
  assert.equal(uploaded.id, "up-1");
  const upCall = providerCalls.find((c) => c[0] === "upload");
  assert.equal(upCall[2], "hello.txt");
  assert.equal(upCall[4], "hello mcp file");
  assert.equal(upCall[5], "See attached");
});

test("MCP resolve_link resolves and reads Rocket.Chat and Telegram chat/thread/topic/message links", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-mcp-links-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const config = serverConfig({ DERP_DATA_DIR: dir, DERP_SANDBOX: "1" });
  const calls = [];
  const app = await createApplication(config, {
    connect: (account) => {
      if (account.source === "Rocket.Chat") {
        return {
          rooms: async () => [
            {
              id: "9veowkTwAup7Y3NANBe3qbMiNdxn6F8P7n",
              name: "Alice Direct",
              type: "Direct message",
              slug: "alice",
              username: "alice",
              muted: false,
            },
            {
              id: "chan-42",
              name: "Product Team",
              type: "Channel",
              slug: "product-team",
              muted: false,
            },
          ],
          history: async (peer, opts) => {
            calls.push(["rc.history", peer, opts]);
            return { messages: [{ id: "h1", text: "latest in " + peer }], cursor: null };
          },
          thread: async (peer, mid, opts) => {
            calls.push(["rc.thread", peer, mid, opts]);
            return {
              messages: [
                { id: "rep-1", parent: mid, text: "First reply in " + mid },
                { id: "rep-2", parent: mid, text: "Second reply in " + mid },
              ],
              cursor: null,
            };
          },
          threads: async (peer, opts) => {
            calls.push(["rc.threads", peer, opts]);
            return {
              messages: [{ id: "ar8izgQL5frC3upps", text: "Thread root" }],
              total: 1,
              cursor: null,
            };
          },
          around: async (peer, mid, opts) => {
            calls.push(["rc.around", peer, mid, opts]);
            if (mid === "ar8izgQL5frC3upps") {
              return {
                messages: [{ id: "ar8izgQL5frC3upps", text: "Original DM thread starter" }],
                cursor: null,
              };
            }
            if (mid === "rep-2") {
              return {
                messages: [{ id: "ar8izgQL5frC3upps", text: "Original DM thread starter" }],
                cursor: null,
                anchorParent: "ar8izgQL5frC3upps",
              };
            }
            return {
              messages: [
                { id: "before-1", text: "before" },
                { id: mid, text: "target " + mid },
              ],
              cursor: null,
            };
          },
        };
      }
      return {
        rooms: async () => [
          {
            id: "c:1987654321",
            name: "Engineering Forum",
            type: "Supergroup",
            username: "eng_forum",
            forum: true,
            muted: false,
          },
        ],
        history: async (peer, opts) => {
          calls.push(["tg.history", peer, opts]);
          return { messages: [{ id: "900", text: "latest tg" }], cursor: null };
        },
        around: async (peer, mid, opts) => {
          calls.push(["tg.around", peer, mid, opts]);
          return {
            messages: [{ id: String(mid), text: "tg msg " + mid }],
            cursor: null,
          };
        },
        thread: async (peer, mid, opts) => {
          calls.push(["tg.thread", peer, mid, opts]);
          return {
            messages: [{ id: "777", text: "tg comment 777" }],
            cursor: null,
          };
        },
        topic: async (peer, tid, opts) => {
          calls.push(["tg.topic", peer, tid, opts]);
          return {
            topic: { id: Number(tid), title: "Release 2.0" },
            messages: [{ id: "501", text: "topic post" }],
            cursor: null,
          };
        },
      };
    },
  });
  t.after(() => app.close());

  app.workspace.store.saveAccount({
    id: "rc-bcs",
    source: "Rocket.Chat",
    name: "BCS",
    url: "https://rc.bcs.ru",
    session: {},
  });
  app.workspace.store.saveAccount({
    id: "tg-main",
    source: "Telegram",
    name: "Personal",
    session: {},
  });
  app.workspace.store.cache("rc-bcs", "rooms", "", [
    {
      id: "9veowkTwAup7Y3NANBe3qbMiNdxn6F8P7n",
      name: "Alice Direct",
      type: "Direct message",
      slug: "alice",
      username: "alice",
      muted: false,
    },
    {
      id: "chan-42",
      name: "Product Team",
      type: "Channel",
      slug: "product-team",
      muted: false,
    },
  ]);
  app.workspace.store.cache("tg-main", "rooms", "", [
    {
      id: "c:1987654321",
      name: "Engineering Forum",
      type: "Supergroup",
      username: "eng_forum",
      forum: true,
      muted: false,
    },
  ]);

  const client = new Client({ name: "workspace-links-test", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL("../mcp.mjs", import.meta.url))],
    env: { DERP_DATA_DIR: dir },
  });
  await client.connect(transport);
  t.after(() => client.close());

  const call = async (name, args = {}) => {
    const result = await client.callTool({ name, arguments: args });
    assert.ok(!result.isError, `${name} failed: ${JSON.stringify(result.content)}`);
    return JSON.parse(result.content[0].text);
  };

  // 1. Exact user scenario: Rocket.Chat DM thread URL returns chatId, rootMessage, and replies.
  const dmThread = await call("resolve_link", {
    url: "https://rc.bcs.ru/direct/9veowkTwAup7Y3NANBe3qbMiNdxn6F8P7n/thread/ar8izgQL5frC3upps",
  });
  assert.equal(dmThread.source, "Rocket.Chat");
  assert.equal(dmThread.targetType, "thread");
  assert.equal(dmThread.accountId, "rc-bcs");
  assert.equal(dmThread.chatId, "rc-bcs:9veowkTwAup7Y3NANBe3qbMiNdxn6F8P7n");
  assert.equal(dmThread.threadId, "ar8izgQL5frC3upps");
  assert.equal(dmThread.rootMessage.id, "ar8izgQL5frC3upps");
  assert.equal(dmThread.rootMessage.text, "Original DM thread starter");
  assert.deepEqual(
    dmThread.messages.map((m) => m.id),
    ["rep-1", "rep-2"],
  );

  // 2. Rocket.Chat ?msg=<threadReplyId> detects anchorParent and reads the thread + targetMessage.
  const threadReplyByQuery = await call("resolve_link", {
    url: "https://rc.bcs.ru/direct/alice?msg=rep-2",
  });
  assert.equal(threadReplyByQuery.targetType, "thread_message");
  assert.equal(threadReplyByQuery.threadId, "ar8izgQL5frC3upps");
  assert.equal(threadReplyByQuery.targetMessage.id, "rep-2");
  assert.equal(threadReplyByQuery.rootMessage.id, "ar8izgQL5frC3upps");

  // 3. Rocket.Chat channel link by slug with ?msg= for a normal channel message.
  const chanMsg = await call("resolve_link", {
    url: "https://rc.bcs.ru/channel/product-team?msg=m-99",
  });
  assert.equal(chanMsg.chatId, "rc-bcs:chan-42");
  assert.equal(chanMsg.targetType, "message");
  assert.equal(chanMsg.targetMessage.id, "m-99");

  // 4. Rocket.Chat unlisted DM room ID still resolves directly via <accountId>:<roomId>.
  const unlistedDm = await call("resolve_link", {
    url: "https://rc.bcs.ru/direct/UnlistedRoomId12345/thread/ar8izgQL5frC3upps",
  });
  assert.equal(unlistedDm.chatId, "rc-bcs:UnlistedRoomId12345");
  assert.equal(unlistedDm.messages.length, 2);

  // 5. read=false resolves metadata without hitting history/thread endpoints.
  const callCountBefore = calls.length;
  const resolveOnly = await call("resolve_link", {
    url: "https://rc.bcs.ru/direct/9veowkTwAup7Y3NANBe3qbMiNdxn6F8P7n/thread/ar8izgQL5frC3upps",
    read: false,
  });
  assert.equal(calls.length, callCountBefore);
  assert.equal(resolveOnly.chatId, "rc-bcs:9veowkTwAup7Y3NANBe3qbMiNdxn6F8P7n");
  assert.equal(resolveOnly.threadId, "ar8izgQL5frC3upps");
  assert.equal("messages" in resolveOnly, false);

  // 6. Telegram private supergroup topic + message link (t.me/c/<channel>/<topic>/<msg>).
  const tgTopicMsg = await call("resolve_link", {
    url: "https://t.me/c/1987654321/42/567",
  });
  assert.equal(tgTopicMsg.source, "Telegram");
  assert.equal(tgTopicMsg.chatId, "tg-main:c:1987654321");
  assert.equal(tgTopicMsg.topicId, "42");
  assert.equal(tgTopicMsg.messageId, "567");
  assert.equal(tgTopicMsg.targetType, "topic_message");
  assert.equal(tgTopicMsg.targetMessage.id, "567");

  // 7. Telegram public username link with ?comment= thread reply.
  const tgComment = await call("resolve_link", {
    url: "https://t.me/eng_forum/100?comment=777",
  });
  assert.equal(tgComment.chatId, "tg-main:c:1987654321");
  assert.equal(tgComment.threadId, "100");
  assert.equal(tgComment.messageId, "777");
  assert.equal(tgComment.targetType, "thread_message");
  assert.equal(tgComment.targetMessage.id, "777");

  // 8. Telegram tg://privatepost with ?thread= (no post -> reads topic).
  const tgTopicOnly = await call("resolve_link", {
    url: "tg://privatepost?channel=1987654321&thread=42",
  });
  assert.equal(tgTopicOnly.targetType, "topic");
  assert.equal(tgTopicOnly.topic.title, "Release 2.0");

  // 9. list_threads tool lists Rocket.Chat room threads.
  const threadsList = await call("list_threads", {
    chatId: "rc-bcs:9veowkTwAup7Y3NANBe3qbMiNdxn6F8P7n",
    type: "unread",
    query: "root",
  });
  assert.equal(threadsList.total, 1);
  assert.equal(threadsList.messages[0].id, "ar8izgQL5frC3upps");

  // 10. Unrecognized URL and Telegram invite links fail cleanly.
  const badUrl = await client.callTool({
    name: "resolve_link",
    arguments: { url: "https://example.com/not-a-chat" },
  });
  assert.equal(badUrl.isError, true);

  const inviteUrl = await client.callTool({
    name: "resolve_link",
    arguments: { url: "https://t.me/+secretInviteHash" },
  });
  assert.equal(inviteUrl.isError, true);
});
