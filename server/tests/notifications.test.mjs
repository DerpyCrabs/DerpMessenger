import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildNotifySendArgs,
  createDesktopNotifier,
  evaluateNotification,
  evaluateNotificationDetailed,
  evaluateSchedule,
  resolveEffectivePolicy,
} from "../notifications.mjs";
import { createStore } from "../store.mjs";
import { createWorkspace } from "../workspace.mjs";
import { apiHandler } from "../http.mjs";
import { messagingMcp } from "../mcp.mjs";

test("evaluateNotification respects muted, muteUntil expiry, mentions mode, privacy previews, and own/system suppression", () => {
  const base = {
    account: { id: "tg-1", source: "Telegram", name: "Me" },
    chatId: "tg-1:c1",
    room: { id: "c1", name: "Engineering", muted: false },
    prefs: {},
    settings: { notifications: "all", showPreviews: true, sound: true },
    message: { id: "m1", mine: false, system: false, author: "Alice", text: "Ship it!", mentioned: false },
    now: 10_000,
  };

  // Normal incoming message
  const normal = evaluateNotification(base);
  assert.equal(normal.title, "Engineering · Telegram");
  assert.equal(normal.body, "Alice: Ship it!");
  assert.equal(normal.sound, true);
  assert.equal(normal.urgency, "low");

  // Own or system messages never notify
  assert.equal(evaluateNotification({ ...base, message: { ...base.message, mine: true } }), null);
  assert.equal(evaluateNotification({ ...base, message: { ...base.message, system: true } }), null);

  // Active muteUntil suppresses; expired muteUntil resumes notifications
  assert.equal(evaluateNotification({ ...base, prefs: { muteUntil: 20_000 } }), null);
  assert.ok(evaluateNotification({ ...base, prefs: { muteUntil: 5_000 } }));

  // Mentions-only mode suppresses non-mentions and elevates mentions to normal urgency
  assert.equal(evaluateNotification({ ...base, prefs: { notifications: "mentions" } }), null);
  const mentioned = evaluateNotification({
    ...base,
    prefs: { notifications: "mentions" },
    message: { ...base.message, mentioned: true },
  });
  assert.equal(mentioned.urgency, "normal");

  // Workspace "none" can be overridden by per-chat "all"
  assert.equal(evaluateNotification({ ...base, settings: { notifications: "none" } }), null);
  assert.ok(evaluateNotification({ ...base, settings: { notifications: "none" }, prefs: { notifications: "all" } }));

  // Privacy preview masking hides text & sender
  const hidden = evaluateNotification({ ...base, prefs: { showPreviews: false }, settings: { sound: false } });
  assert.equal(hidden.body, "New message");
  assert.equal(hidden.sound, false);
  const args = buildNotifySendArgs(hidden);
  assert.ok(args.includes("--hint=boolean:suppress-sound:true"));
  assert.equal(args[args.indexOf("--") + 1], hidden.title);
  assert.equal(args[args.indexOf("--") + 2], "New message");
});

test("headless workspace dispatches desktop notifications on incoming Rocket.Chat and Telegram messages with zero browsers open", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-notify-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  t.after(() => store.close());

  store.saveAccount({
    id: "rc-1",
    source: "Rocket.Chat",
    name: "Work",
    session: { userId: "me-id", authToken: "tok" },
  });
  store.cache("rc-1", "rooms", "", [{ id: "r1", name: "Ops", muted: false }]);

  const calls = [];
  let now = 1000;
  const notifier = createDesktopNotifier({
    enabled: true,
    now: () => now,
    run: (bin, args) => {
      calls.push({ bin, args });
    },
  });

  let emit;
  const started = Promise.withResolvers();
  const ws = createWorkspace(store, {
    notifier,
    connect: () => ({
      rooms: async () => [{ id: "r1", name: "Ops", muted: false }],
      updates(_ids, cb) {
        emit = cb;
        started.resolve();
      },
    }),
  });
  t.after(() => ws.close());

  // Start headless sync with ZERO SSE subscribers.
  ws.startSync();
  await started.promise;

  // Incoming Rocket.Chat message from another user notifies
  emit({
    type: "message",
    roomId: "r1",
    message: { _id: "msg-1", rid: "r1", msg: "Server is green", u: { _id: "other", name: "Bob" } },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].bin, "notify-send");
  assert.equal(calls[0].args.at(-2), "Ops · Rocket.Chat");
  assert.equal(calls[0].args.at(-1), "Bob: Server is green");

  // Duplicate message ID is deduplicated
  now += 2000;
  emit({
    type: "message",
    roomId: "r1",
    message: { _id: "msg-1", rid: "r1", msg: "Server is green", u: { _id: "other", name: "Bob" } },
  });
  assert.equal(calls.length, 1);

  // Own message does NOT notify
  now += 2000;
  emit({
    type: "message",
    roomId: "r1",
    message: { _id: "msg-2", rid: "r1", msg: "My own msg", u: { _id: "me-id", name: "Me" } },
  });
  assert.equal(calls.length, 1);

  // Setting per-chat mode to "mentions" suppresses plain message, notifies on mention
  store.updateChat("rc-1:r1", { notifications: "mentions" });
  now += 2000;
  emit({
    type: "message",
    roomId: "r1",
    message: { _id: "msg-3", rid: "r1", msg: "Just chatting", u: { _id: "other", name: "Bob" } },
  });
  assert.equal(calls.length, 1);

  now += 2000;
  emit({
    type: "message",
    roomId: "r1",
    message: {
      _id: "msg-4",
      rid: "r1",
      msg: "@me please check",
      u: { _id: "other", name: "Bob" },
      mentions: [{ _id: "me-id" }],
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].args.at(-1), "Bob: @me please check");

  // Reaction/edit update on a Rocket.Chat message must NOT trigger a desktop notification
  now += 2000;
  emit({
    type: "message",
    roomId: "r1",
    message: {
      _id: "msg-react-old",
      rid: "r1",
      msg: "@me old message reacted to",
      u: { _id: "other", name: "Bob" },
      mentions: [{ _id: "me-id" }],
      reactions: { ":thumbsup:": { usernames: ["alice"] } },
    },
  });
  assert.equal(calls.length, 2);
});

test("granular exceptions pierce mute (direct @mentions & participating threads, excluding @all/@here), folder precedence, and overnight schedules", () => {
  const room = { id: "r1", name: "Backend", type: "Private room", muted: true };
  const folders = [
    {
      id: "f-work",
      name: "Work",
      include: { types: ["Groups"], chats: ["rc-1:r1"] },
      exclude: { types: [], chats: [] },
      notifications: {
        muted: true,
        exceptions: {
          directMentions: true,
          broadcastMentions: false,
          threadRepliesParticipating: true,
        },
        schedule: {
          enabled: true,
          kind: "quiet_hours",
          timezone: "UTC",
          windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: "22:00", end: "09:00" }],
          allowExceptionsDuringQuiet: true,
        },
      },
    },
    {
      id: "f-other",
      name: "Other",
      include: { types: [], chats: ["rc-1:r1"] },
      exclude: { types: [], chats: [] },
      notifications: { mode: "all", muted: false },
    },
  ];

  // Daytime UTC 14:00 (2026-12-01T14:00:00Z = Tuesday)
  const daytime = Date.parse("2026-12-01T14:00:00Z");
  const resolved = resolveEffectivePolicy({
    chatId: "rc-1:r1",
    room,
    prefs: {},
    folders,
    settings: { notifications: "all" },
    now: daytime,
  });
  // First matching folder ("Work") wins over second folder ("Other")
  assert.equal(resolved.effective.muted, true);
  assert.equal(resolved.sources.muted, "folder:Work");
  assert.equal(resolved.effective.exceptions.directMentions, true);
  assert.equal(resolved.effective.exceptions.threadRepliesParticipating, true);

  // Regular message in muted chat -> suppressed
  const plain = evaluateNotificationDetailed({
    account: { id: "rc-1", source: "Rocket.Chat", name: "Me" },
    chatId: "rc-1:r1",
    room,
    folders,
    message: { id: "m1", mine: false, system: false, author: "Alice", text: "hi" },
    now: daytime,
  });
  assert.equal(plain.show, false);
  assert.equal(plain.reason, "muted");

  // @all / @here broadcast mention in muted chat -> suppressed (broadcastMentions: false)
  const broadcast = evaluateNotificationDetailed({
    account: { id: "rc-1", source: "Rocket.Chat", name: "Me" },
    chatId: "rc-1:r1",
    room,
    folders,
    message: {
      id: "m2",
      mine: false,
      system: false,
      author: "Alice",
      text: "@all meeting",
      mentioned: true,
      directMention: false,
      broadcastMention: true,
    },
    now: daytime,
  });
  assert.equal(broadcast.show, false);

  // Direct personal @mention in muted chat -> allowed!
  const direct = evaluateNotificationDetailed({
    account: { id: "rc-1", source: "Rocket.Chat", name: "Me" },
    chatId: "rc-1:r1",
    room,
    folders,
    message: {
      id: "m3",
      mine: false,
      system: false,
      author: "Alice",
      text: "@me please check",
      mentioned: true,
      directMention: true,
      broadcastMention: false,
    },
    now: daytime,
  });
  assert.equal(direct.show, true);
  assert.equal(direct.reason, "exception:direct_mention");

  // Reply in thread I participated in -> allowed even when muted!
  const threadReply = evaluateNotificationDetailed({
    account: { id: "rc-1", source: "Rocket.Chat", name: "Me" },
    chatId: "rc-1:r1",
    room,
    folders,
    message: {
      id: "m4",
      mine: false,
      system: false,
      author: "Alice",
      text: "Updated PR",
      threadId: "t1",
      threadParticipating: true,
    },
    now: daytime,
  });
  assert.equal(threadReply.show, true);
  assert.equal(threadReply.reason, "exception:participating_thread");

  // Overnight quiet hours (23:30 UTC and 08:30 UTC) suppress plain messages,
  // but allowExceptionsDuringQuiet lets direct mentions through.
  const night = Date.parse("2026-12-01T23:30:00Z");
  const morningCarryover = Date.parse("2026-12-02T08:30:00Z");
  assert.equal(evaluateSchedule(folders[0].notifications.schedule, night).suppressed, true);
  assert.equal(evaluateSchedule(folders[0].notifications.schedule, morningCarryover).suppressed, true);
  assert.equal(evaluateSchedule(folders[0].notifications.schedule, daytime).suppressed, false);

  const nightDirect = evaluateNotificationDetailed({
    account: { id: "rc-1", source: "Rocket.Chat", name: "Me" },
    chatId: "rc-1:r1",
    room: { ...room, muted: false },
    folders,
    prefs: { muted: false },
    message: {
      id: "m5",
      mine: false,
      system: false,
      author: "Alice",
      text: "@me urgent",
      directMention: true,
    },
    now: night,
  });
  assert.equal(nightDirect.show, true);
  assert.equal(nightDirect.reason, "exception:direct_mention");
});

test("AI triage supports both MCP override (piercing mute with context) and built-in LLM triage with fail-safe fallback", async () => {
  const calls = [];
  const logs = [];
  const llmRequests = [];
  const notifier = createDesktopNotifier({
    enabled: true,
    run: (bin, args) => calls.push({ bin, args }),
    onLog: (entry) => logs.push(entry),
    fetchImpl: async (_url, opts) => {
      llmRequests.push(JSON.parse(opts.body));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  action: "suppress",
                  reason: "Routine chatter",
                }),
              },
            },
          ],
        }),
      };
    },
  });

  // 1. MCP override on a MUTED chat: AI sees context and forces desktop alert
  notifier.notify({
    account: { id: "rc-1", source: "Rocket.Chat", name: "Me" },
    chatId: "rc-1:ops",
    room: { id: "ops", name: "Ops", muted: true },
    prefs: { muted: true, aiTriage: "override", aiPrompt: "Wake on prod outages" },
    settings: { aiTriage: { enabled: true, mode: "override", backend: "mcp", timeoutMs: 5000 } },
    message: { id: "m-outage", mine: false, system: false, author: "Bob", text: "Prod DB is down!" },
    contextMessages: [{ id: "m-prev", author: "Alice", mine: false, text: "Deploying migration" }],
  });

  const pending = notifier.listPendingTriage();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].baseline.show, false);
  assert.equal(pending[0].baseline.reason, "muted");
  assert.equal(pending[0].contextMessages.length, 1);

  const ok = notifier.decideTriage(pending[0].eventId, {
    action: "show",
    body: "URGENT: Bob reports Prod DB down after migration",
    urgency: "critical",
    reason: "Production outage",
  });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.ok(calls[0].args.includes("--urgency=critical"));
  assert.equal(calls[0].args.at(-1), "URGENT: Bob reports Prod DB down after migration");
  assert.equal(logs.at(-1)?.reason, "ai_mcp:show");

  // 2. Built-in LLM backend suppresses an unmuted chat
  notifier.notify({
    account: { id: "rc-1", source: "Rocket.Chat", name: "Me" },
    chatId: "rc-1:general",
    room: { id: "general", name: "General", muted: false },
    prefs: {},
    settings: {
      notifications: "all",
      aiTriage: {
        enabled: true,
        mode: "override",
        backend: "llm",
        endpoint: "http://127.0.0.1:11434/v1",
        model: "qwen2.5:7b",
        timeoutMs: 2000,
      },
    },
    message: { id: "m-chat", mine: false, system: false, author: "Carol", text: "Anyone want coffee?" },
    contextMessages: [],
  });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(llmRequests.length, 1);
  assert.equal(calls.length, 1); // still 1 (suppressed by LLM)
  assert.equal(logs.at(-1)?.reason, "ai_llm:suppress");
});

test("MCP notification tools manage global, folder, and chat rules, explain inheritance, and send/log notifications", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-notif-mcp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount({
    id: "rc-1",
    source: "Rocket.Chat",
    name: "Work",
    session: { userId: "me", authToken: "tok" },
  });
  store.cache("rc-1", "rooms", "", [{ id: "r1", name: "Team", type: "Private room", muted: false }]);

  const calls = [];
  const notifier = createDesktopNotifier({
    enabled: true,
    run: (bin, args) => calls.push({ bin, args }),
  });
  const ws = createWorkspace(store, {
    notifier,
    connect: () => ({
      rooms: async () => [{ id: "r1", name: "Team", type: "Private room", muted: false }],
      setMuted: async () => {},
    }),
  });
  t.after(() => ws.close());

  const handler = apiHandler(ws, { origin: "http://127.0.0.1:4288", localSocket: true });
  const callApi = (method, path, body) =>
    new Promise((resolve, reject) => {
      const payload = body !== undefined ? Buffer.from(JSON.stringify(body), "utf8") : null;
      const listeners = new Map();
      const req = {
        method,
        url: path,
        headers: payload ? { "content-type": "application/json" } : {},
        async *[Symbol.asyncIterator]() {
          if (payload) yield payload;
        },
        once(ev, fn) { listeners.set(ev, fn); },
      };
      let statusCode = 200;
      const chunks = [];
      const res = {
        headersSent: false,
        writeHead(code) { statusCode = code; this.headersSent = true; },
        setHeader() {},
        once() {},
        end(chunk) {
          if (chunk) chunks.push(Buffer.from(chunk));
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          if (statusCode >= 400) reject(new Error(parsed.error || "HTTP " + statusCode));
          else resolve(parsed);
        },
      };
      void handler(req, res);
    });

  // Verify MCP layer compiles cleanly against our call adapter
  assert.ok(messagingMcp(callApi));

  // Global + Folder + Chat rules via HTTP routes backed by MCP
  const folder = await callApi("POST", "/api/folders", {
    name: "Work",
    include: { types: [], chats: ["rc-1:r1"] },
    exclude: { types: [], chats: [] },
    notifications: {
      muted: true,
      exceptions: { directMentions: true, broadcastMentions: false, threadRepliesParticipating: true },
    },
  });
  assert.equal(folder.notifications.exceptions.directMentions, true);

  const explained = await callApi("POST", "/api/notifications/explain", {
    chatId: "rc-1:r1",
    sampleMessage: { text: "@me check", directMention: true },
  });
  assert.equal(explained.show, true);
  assert.equal(explained.reason, "exception:direct_mention");
  assert.equal(explained.sources.muted, "folder:Work");

  // Manual notification via MCP send_notification route
  const sent = await callApi("POST", "/api/notifications/send", {
    title: "AI Digest",
    body: "2 urgent items",
    urgency: "normal",
  });
  assert.equal(sent.sent, true);
  assert.equal(calls.length, 1);

  const log = await callApi("GET", "/api/notifications/log?limit=10");
  assert.equal(log.entries.length, 1);
  assert.equal(log.entries[0].reason, "mcp:manual_send");
});

test("unfollowed Rocket.Chat thread replies are suppressed even in unmuted mode:all rooms, while participating/mentioned/tshow/Telegram replies still notify", () => {
  const base = {
    account: { id: "rc-1", source: "Rocket.Chat", name: "Me" },
    chatId: "rc-1:cap",
    room: { id: "cap", name: "Команда МС Капитал - обращения", muted: false },
    prefs: {},
    folders: [],
    settings: { notifications: "all" },
  };

  // 1. Reply in an unfollowed thread -> SUPPRESS
  const unfollowed = evaluateNotificationDetailed({
    ...base,
    message: {
      id: "m1",
      mine: false,
      system: false,
      author: "Парамонов Сергей Владимирович",
      text: "спасибо",
      threadId: "root-1",
      isThreadReply: true,
      threadParticipating: false,
      directMention: false,
    },
  });
  assert.equal(unfollowed.show, false);
  assert.equal(unfollowed.reason, "unfollowed_thread");

  // 2. Reply in a participating thread -> SHOW
  const participating = evaluateNotificationDetailed({
    ...base,
    message: {
      id: "m2",
      mine: false,
      system: false,
      author: "Парамонов Сергей Владимирович",
      text: "спасибо",
      threadId: "root-1",
      isThreadReply: true,
      threadParticipating: true,
    },
  });
  assert.equal(participating.show, true);

  // 3. Direct @mention inside an unfollowed thread -> SHOW
  const mentioned = evaluateNotificationDetailed({
    ...base,
    message: {
      id: "m3",
      mine: false,
      system: false,
      author: "Парамонов Сергей Владимирович",
      text: "@GomaVI глянь",
      threadId: "root-2",
      isThreadReply: true,
      threadParticipating: false,
      directMention: true,
    },
  });
  assert.equal(mentioned.show, true);
  assert.equal(mentioned.reason, "mode:direct_mention");

  // 4. Thread reply with "Also send to channel" (tshow=true -> isThreadReply=false) -> SHOW
  const tshow = evaluateNotificationDetailed({
    ...base,
    message: {
      id: "m4",
      mine: false,
      system: false,
      author: "Парамонов Сергей Владимирович",
      text: "итог в канал",
      threadId: "root-2",
      isThreadReply: false,
      threadParticipating: false,
    },
  });
  assert.equal(tshow.show, true);
  assert.equal(tshow.reason, "mode:all");

  // 5. Regular Telegram inline reply (isThreadReply not set) -> SHOW
  const tgReply = evaluateNotificationDetailed({
    ...base,
    account: { id: "tg-1", source: "Telegram", name: "Me" },
    chatId: "tg-1:g:1",
    room: { id: "g:1", name: "Group", muted: false },
    message: {
      id: "100",
      mine: false,
      system: false,
      author: "Alice",
      text: "replying to someone",
      threadId: "99",
      threadParticipating: false,
    },
  });
  assert.equal(tgReply.show, true);
  assert.equal(tgReply.reason, "mode:all");
});

test("Rocket.Chat distinguishes DMs (all), Channels/Private rooms (mentions + participating threads), and room preferences", () => {
  const settings = { notifications: "all" };
  const account = { id: "rc-1", source: "Rocket.Chat", name: "Me" };

  // 1. Rocket.Chat Direct message notifies on every message
  const dm = evaluateNotificationDetailed({
    account,
    chatId: "rc-1:dm1",
    room: { id: "dm1", name: "Alice", type: "Direct message", source: "Rocket.Chat", muted: false },
    prefs: {},
    folders: [],
    settings,
    message: { id: "m1", mine: false, system: false, author: "Alice", text: "Привет" },
  });
  assert.equal(dm.show, true);
  assert.equal(dm.reason, "mode:all");

  // 2. Rocket.Chat Private room defaults to mentions + participating threads (suppresses regular chatter)
  const channelRoom = {
    id: "sp",
    name: "SP Dev+Ops",
    type: "Private room",
    source: "Rocket.Chat",
    muted: false,
  };
  const chatter = evaluateNotificationDetailed({
    account,
    chatId: "rc-1:sp",
    room: channelRoom,
    prefs: {},
    folders: [],
    settings,
    message: { id: "m2", mine: false, system: false, author: "Bob", text: "@someone запусти деплой" },
  });
  assert.equal(chatter.show, false);
  assert.equal(chatter.reason, "mode_mentions_unmatched");
  assert.equal(chatter.sources.mode, "rocket_channel_default");

  // 3. Direct @mention in that Private room notifies
  const directMention = evaluateNotificationDetailed({
    account,
    chatId: "rc-1:sp",
    room: channelRoom,
    prefs: {},
    folders: [],
    settings,
    message: {
      id: "m3",
      mine: false,
      system: false,
      author: "Bob",
      text: "@Me глянь",
      directMention: true,
    },
  });
  assert.equal(directMention.show, true);
  assert.equal(directMention.reason, "mode:direct_mention");

  // 4. Reply in a thread I participate in notifies automatically in Rocket.Chat channels
  const myThread = evaluateNotificationDetailed({
    account,
    chatId: "rc-1:sp",
    room: channelRoom,
    prefs: {},
    folders: [],
    settings,
    message: {
      id: "m4",
      mine: false,
      system: false,
      author: "Bob",
      text: "готово",
      threadId: "t1",
      isThreadReply: true,
      threadParticipating: true,
    },
  });
  assert.equal(myThread.show, true);
  assert.equal(myThread.reason, "exception:participating_thread");

  // 5. Reply in an unfollowed thread is suppressed
  const otherThread = evaluateNotificationDetailed({
    account,
    chatId: "rc-1:sp",
    room: channelRoom,
    prefs: {},
    folders: [],
    settings,
    message: {
      id: "m5",
      mine: false,
      system: false,
      author: "Bob",
      text: "спасибо",
      threadId: "t2",
      isThreadReply: true,
      threadParticipating: false,
    },
  });
  assert.equal(otherThread.show, false);

  // 6. Room with muteGroupMentions suppresses @all/@here
  const mutedBroadcast = evaluateNotificationDetailed({
    account,
    chatId: "rc-1:sp",
    room: { ...channelRoom, muteGroupMentions: true },
    prefs: {},
    folders: [],
    settings,
    message: {
      id: "m6",
      mine: false,
      system: false,
      author: "Bob",
      text: "@all fyi",
      broadcastMention: true,
    },
  });
  assert.equal(mutedBroadcast.show, false);

  // 7. Explicit chat override (notifications: "all") overrides channel default
  const explicitAll = evaluateNotificationDetailed({
    account,
    chatId: "rc-1:sp",
    room: channelRoom,
    prefs: { notifications: "all" },
    folders: [],
    settings,
    message: { id: "m7", mine: false, system: false, author: "Bob", text: "regular msg" },
  });
  assert.equal(explicitAll.show, true);
  assert.equal(explicitAll.reason, "mode:all");
  assert.equal(explicitAll.sources.mode, "chat");
});
