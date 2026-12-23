import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createStore, publicChatId, splitChatId } from "../store.mjs";
import { rocketMessage } from "../rocket-provider.mjs";
import { telegramAccounts } from "../telegram-accounts.mjs";
import { patchFragmentedMp4Duration } from "../video-transcode.mjs";
import { createWorkspace } from "../workspace.mjs";

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "derp-workspace-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
const account = (id) => ({
  id,
  source: "Rocket.Chat",
  name: id,
  session: { authToken: "test-only" },
});
test("folders spanning accounts survive restart and remove only signed-out account memberships", async (t) => {
  const dir = await fixture(t);
  let store = createStore(dir);
  store.saveAccount(account("a"));
  store.saveAccount(account("ab"));
  const a = publicChatId("a", "peer:1"),
    b = publicChatId("ab", "peer:1");
  assert.deepEqual(splitChatId(a), ["a", "peer:1"]);
  const folder = store.saveFolder({
    name: "Project",
    include: { types: [], chats: [a, b, a] },
    exclude: { types: ["Muted"], chats: [] },
  });
  assert.deepEqual(folder.include.chats, [a, b]);
  store.updateChat(a, { archived: true });
  store.updateChat(b, { muted: true });
  store.updateSettings({ density: "compact" });
  store.updateSettings({ theme: "light" });
  assert.throws(() => store.saveFolder({ name: "  " }, folder.id));
  store.close();
  store = createStore(dir);
  t.after(() => store.close());
  assert.deepEqual(store.settings(), { density: "compact", theme: "light" });
  assert.equal(store.folders()[0].name, "Project");
  store.removeAccount("a");
  assert.deepEqual(store.folders()[0].include.chats, [b]);
  assert.deepEqual(store.chatPrefs(a), {});
  assert.deepEqual(store.chatPrefs(b), { muted: true });
  assert.equal(JSON.stringify(store.accounts()).includes("authToken"), false);
});
test("Rocket.Chat receipts survive sends, stale history, offline open and restart", async (t) => {
  const dir = await fixture(t);
  let store = createStore(dir);
  store.saveAccount(account("rc"));
  const outgoing = (id, timestamp) => ({ id, timestamp, mine: true, kind: "text", raw: { unread: true } });
  const older = outgoing("older", 1000), read = outgoing("read", 2000), sent = outgoing("sent", 3000);
  let lastMessage = read;
  let offline = false;
  const connect = () => ({
    rooms: async () => [
      { id: "dm", type: "Direct message", lastMessage },
      { id: "group", type: "Channel", lastMessage },
    ],
    history: async () => {
      if (offline) throw Object.assign(new Error("offline"), { status: 503 });
      return { messages: lastMessage === sent ? [older, read, sent] : [older, read] };
    },
    send: async () => sent,
  });
  let ws = createWorkspace(store, { connect });
  const chats = ["rc:dm", "rc:group"];
  await ws.snapshot();
  for (const id of chats) await ws.chat(id, "history", {});
  lastMessage = { ...read, raw: undefined };
  await ws.snapshot();
  for (const id of chats) await ws.chat(id, "send", { text: "next" });
  lastMessage = sent;
  await ws.snapshot();
  await ws.close();
  store.close();
  store = createStore(dir);
  ws = createWorkspace(store, { connect });
  t.after(async () => { await ws.close(); store.close(); });
  const check = (id, page) => assert.deepEqual(page.messages.map(m => m.raw?.unread),
    [id === "rc:group", false, true]);
  const snapshot = await ws.snapshot({ cachedOnly: true });
  assert.deepEqual(snapshot.chats.find(c => c.id === "rc:dm").rocketReadThrough, { id: "read", timestamp: 2000 });
  for (const id of chats) {
    check(id, ws.openChat(id).history);
    check(id, await ws.chat(id, "history", {}));
    offline = true;
    check(id, await ws.chat(id, "history", {}));
    offline = false;
  }
  store.removeAccount("rc");
  store.saveAccount(account("rc"));
  assert.equal(store.rocketMessages("rc", "rc:dm", [read])[0].raw.unread, true);
});

test("live Rocket.Chat receipts survive stale events and stay scoped to the chat", async (t) => {
  const store = createStore(await fixture(t));
  store.saveAccount(account("rc"));
  const started = Promise.withResolvers();
  const ws = createWorkspace(store, { connect: () => ({
    rooms: async () => [{ id: "dm", type: "Direct message" }, { id: "group", type: "Channel" }],
    updates: (_, send) => started.resolve(send),
  }) });
  await ws.snapshot();
  const events = [];
  const off = ws.subscribe(e => { if (e.kind === "message-live") events.push(e.message); });
  t.after(async () => { off(); await ws.close(); store.close(); });
  const send = await started.promise;
  const live = (roomId, message) => send({ type: "message", roomId, liveMessages: [message] });
  const m = { id: "a", timestamp: 1000, mine: true, raw: { unread: true } };
  live("group", { ...m, raw: {} });
  live("group", m);
  assert.equal(events.at(-1).raw.unread, false);
  live("dm", m);
  assert.equal(events.at(-1).raw.unread, true);
  live("dm", { id: "reply", timestamp: 2000, mine: false });
  live("dm", { ...m, id: "thread", parent: "root", timestamp: 4000, raw: {} });
  live("dm", { ...m, id: "queued", delivery: "queued", timestamp: 5000, raw: {} });
  live("dm", m);
  assert.equal(events.at(-1).raw.unread, false);
  live("dm", { ...m, id: "new", timestamp: 2000 });
  assert.equal(events.at(-1).raw.unread, true);
});

test("subscribing after initial list starts live updates and unsubscribing releases the stream", async (t) => {
  const store = createStore(await fixture(t));
  t.after(() => store.close());
  store.saveAccount(account("a"));
  const started = Promise.withResolvers();
  const ws = createWorkspace(store, {
    connect: () => ({
      rooms: async () => [{ id: "1" }],
      updates(ids, send, { signal }) {
        started.resolve({ ids, send, signal });
      },
    }),
  });
  await ws.snapshot();
  const events = [];
  const off = ws.subscribe((event) => events.push(event));
  const { ids, send, signal } = await started.promise;
  assert.deepEqual(ids, ["1"]);
  send({ type: "message", roomId: "1" });
  assert.deepEqual(events, [
    { kind: "messages", chatId: "a:1" },
    { kind: "workspace", accountId: "a" },
  ]);
  const aborted = once(signal, "abort");
  off();
  await aborted;
  send({ type: "message", roomId: "1" });
  assert.equal(events.length, 2);
  await ws.close();
});
test("Telegram updates invalidate only the affected rooms unless a gap needs reconciliation", async () => {
  let emit;
  const manager = telegramAccounts({}, "", () => {}, async () => ({
    updates: listener => { emit = listener; },
  }));
  const client = await manager.connect({ id: "a" });
  const events = [];
  client.updates([], event => events.push(event), { signal: new AbortController().signal });
  emit({ updates: [{ type: "dialog-reactions", peerId: "u:2", unreadReactions: 1 }] });
  emit({ updates: [{ type: "read-history", peerId: "u:1" }] });
  emit({ updates: [
    { type: "edit-message", message: { peerId: "u:2" } },
    { type: "reaction-changed", peerId: "u:2" },
  ] });
  emit({ updates: [{ type: "delete-messages", messageIds: [7] }] });
  emit({ updates: [{ type: "too-long" }] });
  assert.deepEqual(events, [
    { type: "dialog-reactions", roomId: "u:2", unreadReactions: 1 },
    { type: "rooms" },
    { type: "message", roomId: "u:2" },
    { type: "delete", deletedMessageIds: ["7"] },
    { type: "resync" },
  ]);
});
test("Telegram updates ignore offline connection-state and coalesce rapid resync bursts", async () => {
  let emit;
  const manager = telegramAccounts({}, "", () => {}, async () => ({
    updates: listener => { emit = listener; },
  }));
  const client = await manager.connect({ id: "a" });
  const events = [];
  const ac = new AbortController();
  client.updates([], event => events.push(event), { signal: ac.signal });
  emit({ updates: [{ type: "connection-state", connected: false }] });
  assert.deepEqual(events, []);
  emit({ updates: [{ type: "too-long" }] });
  emit({ updates: [{ type: "too-long" }] });
  emit({ updates: [{ type: "too-long" }] });
  assert.deepEqual(events, [{ type: "resync" }]);
  ac.abort();
});
test("marking a room read or unread updates the inbox without invalidating its history", async (t) => {
  const store = createStore(await fixture(t));
  store.saveAccount(account("a"));
  const ws = createWorkspace(store, {
    connect: () => ({ rooms: async () => [{ id: "r" }], read: async () => {}, unread: async () => {} }),
  });
  t.after(async () => { await ws.close(); store.close(); });
  const events = [];
  const unsubscribe = ws.subscribe(event => events.push(event.kind));
  await ws.chat("a:r", "read");
  await ws.chat("a:r", "unread");
  unsubscribe();
  assert.deepEqual(events, ["workspace", "workspace"]);
});
test("send retry IDs remain stable within a chat and distinct across accounts and peers", async (t) => {
  const store = createStore(await fixture(t));
  t.after(() => store.close());
  store.saveAccount(account("a"));
  store.saveAccount(account("b"));
  const ws = createWorkspace(store, {
    connect: () => ({
      send: async (peer, text, opts) => ({ id: opts.id, text, parent: opts.threadId }),
    }),
  });
  const send = (id) => ws.chat(id, "send", { text: "hello", id: "same", threadId: "7" });
  const first = await send("a:1");
  assert.equal(first.id, (await send("a:1")).id);
  assert.notEqual(first.id, (await send("b:1")).id);
  assert.notEqual(first.id, (await send("a:2")).id);
  assert.equal(first.parent, "7");
  assert.equal(first.chatId, "a:1");
  await assert.rejects(ws.chat("a:1", "send", { text: " " }));
  await assert.rejects(ws.chat("bad", "send", { text: "hello" }));
  await ws.close();
});
test("concurrent snapshots share one upstream request and preserve chat rows during rate limiting", async (t) => {
  const store = createStore(await fixture(t));
  t.after(() => store.close());
  store.saveAccount(account("a"));
  let calls = 0,
    status = 0;
  const ws = createWorkspace(store, {
    connect: () => ({
      rooms: async () => {
        calls++;
        if (status) throw Object.assign(new Error(), { status });
        return [{ id: "chat" }];
      },
    }),
  });
  const [one, two] = await Promise.all([ws.snapshot(), ws.snapshot()]);
  assert.deepEqual(one, two);
  assert.equal(calls, 1);
  store.updateChat("a:chat", { archived: true });
  status = 429;
  const limited = await ws.snapshot();
  assert.equal(limited.chats[0].archived, true);
  assert.match(limited.accounts[0].error, /rate limited/);
  status = 401;
  assert.equal((await ws.snapshot()).chats.length, 0);
  await ws.close();
});
test("room list cooldown survives intervening snapshots until the upstream reset", async (t) => {
  const store = createStore(await fixture(t));
  t.after(() => store.close());
  store.saveAccount(account("a"));
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  let calls = 0;
  const ws = createWorkspace(store, { connect: () => ({
    rooms: async () => {
      if (++calls === 1) throw Object.assign(new Error(), { status: 429, retryAt: 61000 });
      return [{ id: "ready" }];
    },
  }) });
  t.after(() => ws.close());
  assert.equal((await ws.snapshot()).accounts[0].retryAt, 61000);
  now = 60999;
  assert.equal((await ws.snapshot()).accounts[0].retryAt, 61000);
  assert.equal(calls, 1);
  now = 61000;
  assert.equal((await ws.snapshot()).chats[0].id, "a:ready");
  assert.equal(calls, 2);
});
test("root, thread and edit drafts persist independently and are cleared on account removal", async (t) => {
  const dir = await fixture(t);
  let store = createStore(dir);
  store.saveAccount(account("a"));
  const chat = "a:1";
  store.saveDraft(chat, { text: "main" });
  store.saveDraft(chat, { text: "thread", thread: "7" });
  store.saveDraft(chat, { text: "edit", editing: "3" });
  store.saveDraft(chat, { text: "", thread: "7" });
  store.close();
  store = createStore(dir);
  t.after(() => store.close());
  assert.deepEqual(
    store.drafts(chat).map((d) => d.text),
    ["main", "edit"],
  );
  store.removeAccount("a");
  store.saveAccount(account("a"));
  assert.deepEqual(store.drafts(chat), []);
});
test("existing draft rows migrate and named mentions survive a restart and explicit removal", async t => {
  const { DatabaseSync }=await import("node:sqlite");
  const dir=await fixture(t);
  let store=createStore(dir);
  store.saveAccount(account("a"));
  store.saveDraft("a:1",{text:"Legacy draft"});
  store.close();
  const legacy=new DatabaseSync(join(dir,"workspace.sqlite"));
  legacy.exec("ALTER TABLE drafts DROP COLUMN mentions"); legacy.close();
  store=createStore(dir);
  assert.deepEqual(store.drafts("a:1")[0].mentions,[]);
  const mentions=[{peerId:"u:405",offset:0,length:3}];
  store.saveDraft("a:1",{text:"Sam",mentions});
  assert.throws(()=>store.saveDraft("a:1",{text:"S",mentions}));
  store.close(); store=createStore(dir);
  assert.deepEqual(store.drafts("a:1")[0].mentions,mentions);
  store.saveDraft("a:1",{text:"Sam",mentions:[]});
  store.close(); store=createStore(dir);
  assert.deepEqual(store.drafts("a:1")[0].mentions,[]);
  store.close();
});
test("Rocket room and history cache survive restart, exclude unvisited pages and clear on permission loss", async (t) => {
  const directory = await fixture(t);
  let store = createStore(directory);
  store.saveAccount(account("a"));
  let status = 200;
  const check = () => {
    if (status !== 200) throw Object.assign(new Error(), { status });
  };
  const connect = () => ({
    rooms() {
      check();
      return [{ id: "r" }];
    },
    history() {
      check();
      return { messages: [{ id: "1", text: "saved" }], cursor: "before" };
    },
  });
  let ws = createWorkspace(store, { connect });
  await ws.snapshot();
  await ws.chat("a:r", "history", { count: 5 });
  await ws.close();
  store.close();
  store = createStore(directory);
  ws = createWorkspace(store, { connect });
  status = 503;
  assert.equal((await ws.snapshot()).chats[0].id, "a:r");
  const cached = await ws.chat("a:r", "history", { count: 5 });
  assert.equal(cached.offline, true);
  assert.equal(cached.messages[0].chatId, "a:r");
  await assert.rejects(ws.chat("a:r", "history", { count: 5, cursor: "other" }), { status: 503 });
  status = 403;
  await assert.rejects(ws.chat("a:r", "history", { count: 5 }), { status: 403 });
  await ws.snapshot();
  status = 503;
  assert.equal((await ws.snapshot()).chats.length, 0);
  await assert.rejects(ws.chat("a:r", "history", { count: 5 }), { status: 503 });
  await ws.close();
  store.close();
});
test("server-backed mute follows subsequent upstream changes while the Rocket personal archive remains local",async t=>{
  const store=createStore(await fixture(t));t.after(()=>store.close());store.saveAccount(account("a"));
  let muted=false;
  const ws=createWorkspace(store,{connect:()=>({rooms:async()=>[{id:"r",muted}],setMuted:async(id,selected)=>{assert.equal(id,"r");muted=selected;}})});
  await ws.updateChat("a:r",{muted:true,archived:true});
  assert.deepEqual(store.chatPrefs("a:r"),{archived:true});
  assert.equal((await ws.snapshot()).chats[0].muted,true);
  muted=false;assert.equal((await ws.snapshot()).chats[0].muted,false);
  await assert.rejects(ws.updateChat("a:unknown",{muted:true}),{status:404});
  await ws.close();
});

test("combined inbox respects provider pin order and interleaves unpinned chats by time", async (t) => {
  const store = createStore(await fixture(t));
  t.after(() => store.close());
  store.saveAccount(account("rocket"));
  store.saveAccount({ ...account("telegram"), source: "Telegram" });
  const rooms = {
    telegram: [
      { id: "second-pin", pinned: true, pinnedOrder: 1, timestamp: 20 },
      { id: "first-pin", pinned: true, pinnedOrder: 0, timestamp: 10 },
      { id: "recent", timestamp: 4000 },
      { id: "earlier", timestamp: 2000 },
    ],
    rocket: [
      { id: "between", timestamp: "1970-01-01T00:00:03.000Z" },
      { id: "empty" },
    ],
  };
  const ws = createWorkspace(store, { connect: (a) => ({ rooms: async () => rooms[a.id] }) });
  t.after(() => ws.close());
  assert.deepEqual((await ws.snapshot()).chats.map((c) => c.id), [
    "telegram:first-pin", "telegram:second-pin", "telegram:recent",
    "rocket:between", "telegram:earlier", "rocket:empty",
  ]);
});

test("mixed folder keeps offline Telegram rooms across restart and drops them on revoked access", async (t) => {
  const directory = await fixture(t);
  let store = createStore(directory);
  store.saveAccount(account("rc"));
  store.saveAccount({ ...account("tg"), source: "Telegram" });
  const members = ["tg:one", "rc:one"];
  const folder = store.saveFolder({
    name: "Team", include: { chats: members, types: [] }, exclude: { chats: [], types: [] },
  });
  let status = 200;
  const connect = (a) => ({ rooms: async () => {
    if (a.id === "tg" && status !== 200) throw Object.assign(new Error(), { status });
    return [{ id: "one", name: a.id }];
  } });
  let workspace = createWorkspace(store, { connect });
  await workspace.snapshot();
  await workspace.close();
  store.close();
  store = createStore(directory);
  workspace = createWorkspace(store, { connect });
  t.after(async () => { await workspace.close(); store.close(); });
  status = 503;
  const snapshot = await workspace.snapshot();
  assert.deepEqual(snapshot.chats.map(c => c.id).sort(), [...members].sort());
  assert.deepEqual(snapshot.folders.find(f => f.id === folder.id).include.chats, members);
  assert.equal(snapshot.accounts.find(a => a.id === "tg").error, "Unable to load chats");
  status = 401;
  assert.deepEqual((await workspace.snapshot()).chats.map(c => c.id), ["rc:one"]);
  status = 503;
  assert.deepEqual((await workspace.snapshot()).chats.map(c => c.id), ["rc:one"]);
});

test("explicit Rocket.Chat URLs work without a configured server and keep sessions separate", async (t) => {
  const { testServerConfig } = await import("./config.mjs");
  const directory = await fixture(t);
  const store = createStore(directory);
  const calls = [];
  const ws = createWorkspace(store, { ...testServerConfig(directory),
    rocketLogin: async url => {
      calls.push(url);
      return { userId: "same-id", authToken: "test-only" };
    },
  });
  t.after(async () => { await ws.close(); store.close(); });
  const credentials = { username: "tester", password: "test-only" };
  await assert.rejects(ws.login(credentials), { status: 400 });
  const local = await ws.login({ ...credentials, url: "http://localhost:4287" });
  const work = await ws.login({ ...credentials, url: "https://team.example/" });
  assert.notEqual(work.id, local.id);
  assert.equal(store.account(work.id).url, "https://team.example");
  await assert.rejects(ws.login({ ...credentials, url: "http://invalid.example" }), { status: 400 });
  assert.deepEqual(calls, ["http://localhost:4287", "https://team.example"]);
});

test("opening a cached workspace returns stored chats without connecting to providers", async t => {
  const store = createStore(await fixture(t));
  store.saveAccount(account("cached"));
  store.cache("cached", "rooms", "", [{ id: "room", name: "Cached chat" }]);
  let connections = 0;
  const ws = createWorkspace(store, { connect() { connections++; throw Error("Offline"); } });
  t.after(async () => { await ws.close(); store.close(); });
  const view = await ws.snapshot({ cachedOnly: true });
  assert.equal(view.chats[0].id, "cached:room");
  assert.equal(view.chats[0].name, "Cached chat");
  assert.equal(connections, 0);
});

test("headless background sync starts streams without SSE subscribers and auto-restarts crashed streams", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount(account("a"));
  store.cache("a", "rooms", "", [{ id: "r1", name: "General" }]);
  let attempts = 0;
  const secondStarted = Promise.withResolvers();
  let activeSignal;
  const ws = createWorkspace(store, {
    streamRetryMs: 20,
    connect: () => ({
      rooms: async () => [{ id: "r1", name: "General" }],
      updates(ids, _cb, { signal }) {
        attempts++;
        activeSignal = signal;
        if (attempts === 1) return Promise.reject(new Error("socket dropped"));
        secondStarted.resolve({ ids, signal });
      },
    }),
  });
  t.after(() => ws.close());

  // Start headless sync with zero SSE subscribers.
  ws.startSync();
  const second = await secondStarted.promise;
  assert.equal(attempts, 2);
  assert.deepEqual(second.ids, ["r1"]);
  assert.equal(second.signal.aborted, false);

  // Attaching and detaching an SSE subscriber does NOT kill background sync.
  const off = ws.subscribe(() => {});
  off();
  assert.equal(activeSignal.aborted, false);

  ws.stopSync();
  assert.equal(activeSignal.aborted, true);
});

test("logout closes provider client and deletes Telegram session directory; updateChat refreshes stale cache", async (t) => {
  const { mkdir, stat } = await import("node:fs/promises");
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  const sessionDirId = "11111111-2222-3333-4444-555555555555";
  const tgPath = join(dir, "telegram", sessionDirId);
  await mkdir(tgPath, { recursive: true });
  store.saveAccount({ id: "tg-1", source: "Telegram", name: "Me", session: { directoryId: sessionDirId } });
  // Put stale cache missing peer "p2"
  store.cache("tg-1", "rooms", "", [{ id: "p1", name: "Old", muted: false }]);
  let closed = 0;
  let mutedPeer = null;
  const ws = createWorkspace(store, {
    directory: dir,
    connect: () => ({
      rooms: async () => [{ id: "p1", name: "Old", muted: false }, { id: "p2", name: "Fresh", muted: false }],
      chatTools: async (peer, cmd) => { if (cmd.action === "mute") mutedPeer = [peer, cmd.selected]; },
      logout: async () => {},
      close: async () => { closed++; },
    }),
  });
  t.after(() => ws.close());

  // updateChat must recover from stale cache instead of returning false 404, and update cachedOnly view.
  await ws.updateChat("tg-1:p2", { muted: true });
  assert.deepEqual(mutedPeer, ["p2", true]);
  const cachedSnap = await ws.snapshot({ cachedOnly: true });
  assert.equal(cachedSnap.chats.find((c) => c.id === "tg-1:p2").muted, true);

  // logout must close client and delete session directory on disk.
  await ws.logout("tg-1");
  assert.equal(closed, 1);
  await assert.rejects(stat(tgPath));
});

test("openChat returns SQLite-cached history, outbox, and drafts in one call for both Telegram and Rocket.Chat", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount({ id: "tg", source: "Telegram", name: "TG", session: {} });
  const ws = createWorkspace(store, {
    connect: () => ({
      history: async () => ({ messages: [{ id: "m1", text: "cached tg", timestamp: 100 }], cursor: "c1" }),
      send: async () => { throw Object.assign(new Error("offline"), { status: 503 }); },
    }),
  });
  t.after(() => ws.close());
  await ws.chat("tg:u1", "history", { count: 50 });
  store.saveDraft("tg:u1", { text: "draft reply" });
  ws.queue("tg:u1", { text: "pending msg", id: "q1" });
  const bundle = ws.openChat("tg:u1");
  assert.equal(bundle.history.messages[0].id, "m1");
  assert.equal(bundle.history.messages[0].chatId, "tg:u1");
  assert.equal(bundle.outbox.length, 1);
  assert.equal(bundle.outbox[0].text, "pending msg");
  assert.equal(bundle.drafts[0].text, "draft reply");
});

test("server caches pinned, folders, avatars, and patches live history without wiping SQLite cache", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount({
    id: "rc-cache",
    source: "Rocket.Chat",
    name: "Me",
    url: "https://rc.example",
    session: { userId: "u1", authToken: "tok" },
  });

  // 1. SQLite asset_cache & kv_cache TTL
  store.cacheAsset("rc-cache", "avatar:user:alice", {
    status: 200,
    contentType: "image/png",
    data: Buffer.from("pngdata"),
    ttlMs: 60_000,
  });
  const hit = store.cachedAsset("rc-cache", "avatar:user:alice");
  assert.equal(hit.status, 200);
  assert.equal(hit.data.toString("utf8"), "pngdata");

  // 2. Workspace dedup + cache for pinned, folders, and live history patching
  let pinnedCalls = 0;
  let folderCalls = 0;
  let emit;
  const ws = createWorkspace(store, {
    connect: () => ({
      rooms: async () => [{ id: "r1", name: "Room", type: "Private room" }],
      history: async () => ({
        messages: [{ id: "m1", author: "Bob", text: "first", timestamp: 1000 }],
        cursor: null,
      }),
      pinned: async () => {
        pinnedCalls++;
        return { messages: [{ id: "m1", author: "Bob", text: "first", timestamp: 1000 }] };
      },
      pin: async () => {},
      folders: async () => {
        folderCalls++;
        return [{ id: 1, title: "Work" }];
      },
      folderAction: async () => ({}),
      accountTools: async () => ({}),
      updates: (_ids, cb) => {
        emit = cb;
      },
    }),
  });
  t.after(() => ws.close());

  await ws.chat("rc-cache:r1", "history", { count: 50 });
  const unsub = ws.subscribe(() => {});
  await ws.rooms(store.account("rc-cache"));

  // Live non-thread message patches cached history in-place (instead of dropping cache!)
  emit({
    type: "message",
    roomId: "r1",
    liveMessages: [{ id: "m2", author: "Alice", text: "second", timestamp: 2000 }],
  });
  const opened = ws.openChat("rc-cache:r1");
  assert.equal(opened.history.messages.length, 2);
  assert.equal(opened.history.messages[1].id, "m2");
  unsub();

  // Pinned & folders are cached and deduplicated, then invalidated on mutation
  await Promise.all([
    ws.chat("rc-cache:r1", "pinned", { count: 100, offset: 0 }),
    ws.chat("rc-cache:r1", "pinned", { count: 100, offset: 0 }),
  ]);
  assert.equal(pinnedCalls, 1);
  await ws.chat("rc-cache:r1", "pin", "m1", true);
  await ws.chat("rc-cache:r1", "pinned", { count: 100, offset: 0 });
  assert.equal(pinnedCalls, 2);

  await Promise.all([
    ws.accountAction("rc-cache", "folders"),
    ws.accountAction("rc-cache", "folders"),
  ]);
  assert.equal(folderCalls, 1);
  await ws.accountAction("rc-cache", "folderAction", { action: "delete", id: 1 });
  await ws.accountAction("rc-cache", "folders");
  assert.equal(folderCalls, 2);
  for (const action of ["join-folder-invite", "join-folder-updates"]) {
    const before = folderCalls;
    await ws.accountAction("rc-cache", "accountTools", { action });
    await ws.accountAction("rc-cache", "folders");
    assert.equal(folderCalls, before + 1);
  }
});

test("snapshot soft timeout returns cached rooms immediately when a slow provider hangs, without blocking other accounts", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount({ id: "tg-fast", source: "Telegram", name: "TG", session: {} });
  store.saveAccount({ id: "rc-slow", source: "Rocket.Chat", name: "RC", session: {} });
  store.cache("rc-slow", "rooms", "", [{ id: "r-cached", name: "Cached RC" }]);

  let releaseSlow;
  const slowDone = new Promise((r) => {
    releaseSlow = r;
  });
  const ws = createWorkspace(store, {
    snapshotSoftTimeoutMs: 40,
    connect: (acc) =>
      acc.id === "tg-fast"
        ? { rooms: async () => [{ id: "u1", name: "Fast TG" }] }
        : {
            rooms: async () => {
              await slowDone;
              return [{ id: "r-fresh", name: "Fresh RC" }];
            },
          },
  });
  t.after(() => {
    releaseSlow();
    return ws.close();
  });

  const t0 = Date.now();
  const snap = await ws.snapshot();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 500, `snapshot should return quickly on soft timeout (took ${elapsed}ms)`);
  assert.ok(snap.chats.some((c) => c.id === "tg-fast:u1"));
  assert.ok(snap.chats.some((c) => c.id === "rc-slow:r-cached"));

  // Once the slow provider resolves in background, fresh rooms populate cache
  const events = [];
  const unsub = ws.subscribe((e) => events.push(e));
  releaseSlow();
  await new Promise((r) => setTimeout(r, 30));
  unsub();
  assert.ok(events.some((e) => e.kind === "workspace" && e.accountId === "rc-slow"));
  const fresh = await ws.snapshot({ cachedOnly: true });
  assert.ok(fresh.chats.some((c) => c.id === "rc-slow:r-fresh"));
});

test("live message patches cached rooms and prevents stale rooms() fetch from regressing chat order", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount({ id: "rc-order", source: "Rocket.Chat", name: "RC", session: {} });

  let emitUpdate;
  let staleRoomsResponse = [
    { id: "r-top", name: "Top", timestamp: 2000, summary: "newer" },
    { id: "r-old", name: "Old", timestamp: 1000, summary: "older" },
  ];
  const ws = createWorkspace(store, {
    connect: () => ({
      rooms: async () => staleRoomsResponse.map((r) => ({ ...r })),
      updates: (_ids, cb) => {
        emitUpdate = cb;
      },
    }),
  });
  t.after(() => ws.close());

  const unsub = ws.subscribe(() => {});
  t.after(unsub);

  const initial = await ws.snapshot();
  assert.deepEqual(
    initial.chats.map((c) => c.id),
    ["rc-order:r-top", "rc-order:r-old"],
  );

  // Live message arrives in r-old while upstream rooms() still lags with old timestamps
  emitUpdate({
    type: "message",
    roomId: "r-old",
    liveMessages: [
      { id: "m-new", author: "Bob", mine: false, text: "Ping!", kind: "text", timestamp: 5000 },
    ],
  });

  // Even a cached-only snapshot AND a lagging live snapshot must keep r-old at the top
  const cachedSnap = await ws.snapshot({ cachedOnly: true });
  assert.deepEqual(
    cachedSnap.chats.map((c) => c.id),
    ["rc-order:r-old", "rc-order:r-top"],
  );
  assert.equal(cachedSnap.chats[0].summary, "Ping!");

  const liveSnap = await ws.snapshot();
  assert.deepEqual(
    liveSnap.chats.map((c) => c.id),
    ["rc-order:r-old", "rc-order:r-top"],
  );
  assert.equal(liveSnap.chats[0].summary, "Ping!");
});

test("Telegram open-ended Range video requests stream lazily to EOF without 4 MiB cutoff and stop on probe cancel", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  const totalSize = 10 * 1024 * 1024; // 10 MiB video
  const reads = [];
  const tg = telegramAccounts(store, dir, () => {}, async () => ({
    mediaResource: async () => ({
      mimeType: "video/mp4",
      size: totalSize,
      fileName: "clip.mp4",
      read: async (range) => {
        reads.push(range);
        const len = range ? range.end - range.start + 1 : totalSize;
        return new Blob([new Uint8Array(len)], { type: "video/mp4" });
      },
    }),
  }));
  const client = await tg.connect({ id: "tg-vid", source: "Telegram", name: "TG", session: {} });

  // Initial <video> probe: Range: bytes=0- advertises full 0..size-1 so Firefox/Safari never hit
  // premature EOF, while lazily reading only block 0 (512 KiB) when the probe cancels early.
  const probe = await client.download("u:1", "10", undefined, "bytes=0-");
  assert.equal(probe.status, 206);
  assert.equal(probe.headers.get("content-range"), `bytes 0-${totalSize - 1}/${totalSize}`);
  assert.equal(probe.headers.get("content-length"), String(totalSize));
  const probeReader = probe.body.getReader();
  const firstChunk = await probeReader.read();
  assert.equal(firstChunk.value.byteLength, 512 * 1024);
  await probeReader.cancel();
  assert.equal(reads.length, 1, "aborted initial probe must fetch only block 0 without prefetching");
  assert.deepEqual(reads[0], { start: 0, end: 512 * 1024 - 1 });

  // Subsequent open-ended playback range: bytes=524288- streams continuously past 4 MiB all the way to EOF!
  const next = await client.download("u:1", "10", undefined, `bytes=${512 * 1024}-`);
  assert.equal(next.status, 206);
  assert.equal(
    next.headers.get("content-range"),
    `bytes ${512 * 1024}-${totalSize - 1}/${totalSize}`,
  );
  const nextBytes = new Uint8Array(await next.arrayBuffer());
  assert.equal(nextBytes.byteLength, totalSize - 512 * 1024);
  assert.deepEqual(reads[1], { start: 512 * 1024, end: 1024 * 1024 - 1 });
});

test("rooms() does not launch overlapping upstream calls when live patches arrive mid-flight", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount({ id: "rc-flight", source: "Rocket.Chat", name: "RC", session: {} });
  store.cache("rc-flight", "rooms", "", [{ id: "r1", name: "General", timestamp: 1000, summary: "old" }]);

  let emitUpdate;
  let roomsCalls = 0;
  const gate = Promise.withResolvers();
  const ws = createWorkspace(store, {
    connect: () => ({
      rooms: async () => {
        roomsCalls++;
        await gate.promise;
        return [{ id: "r1", name: "General", timestamp: 1000, summary: "old" }];
      },
      updates: (_ids, cb) => {
        emitUpdate = cb;
      },
    }),
  });
  const unsub = ws.subscribe(() => {});
  t.after(async () => {
    gate.resolve();
    unsub();
    await ws.close();
  });

  // Wait for watch() to attach from cached rooms.
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(typeof emitUpdate, "function");

  const acc = store.account("rc-flight");
  const p1 = ws.rooms(acc);
  // Live message arrives mid-flight and records a patch.
  emitUpdate({
    type: "message",
    roomId: "r1",
    liveMessages: [{ id: "m2", author: "Alice", mine: false, text: "mid-flight", kind: "text", timestamp: 5000 }],
  });
  // Second rooms() call while first is still in flight must share the existing promise.
  const p2 = ws.rooms(acc);
  gate.resolve();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(roomsCalls, 1);
  assert.equal(r1[0].summary, "mid-flight");
  assert.equal(r1[0].timestamp, 5000);
  assert.equal(r2[0].summary, "mid-flight");
  assert.equal(r2[0].timestamp, 5000);
});

test("Rocket.Chat live messages throttle workspace publish for known rooms and publish immediately for unknown rooms", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount({ id: "rc-throttle", source: "Rocket.Chat", name: "RC", session: {} });
  store.cache("rc-throttle", "rooms", "", [{ id: "known", name: "Known", timestamp: 1000 }]);

  let emitUpdate;
  const ws = createWorkspace(store, {
    rocketLiveWorkspaceDelayMs: 60,
    connect: () => ({
      rooms: async () => [{ id: "known", name: "Known", timestamp: 1000 }],
      updates: (_ids, cb) => {
        emitUpdate = cb;
      },
    }),
  });
  const events = [];
  const unsub = ws.subscribe((ev) => events.push(ev));
  t.after(async () => {
    unsub();
    await ws.close();
  });

  await new Promise((r) => setTimeout(r, 10));
  assert.equal(typeof emitUpdate, "function");

  // Burst of 3 live messages in a known room should NOT publish workspace immediately.
  for (let i = 1; i <= 3; i++) {
    emitUpdate({
      type: "message",
      roomId: "known",
      liveMessages: [{ id: `m${i}`, author: "Bob", mine: false, text: `msg ${i}`, kind: "text", timestamp: 1000 + i }],
    });
  }
  assert.equal(events.filter((e) => e.kind === "message-live").length, 3);
  assert.equal(events.filter((e) => e.kind === "workspace").length, 0);

  // After throttle window, exactly one workspace reconciliation event fires.
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(events.filter((e) => e.kind === "workspace" && e.accountId === "rc-throttle").length, 1);

  // Live message in an UNKNOWN room publishes workspace immediately.
  events.length = 0;
  emitUpdate({
    type: "message",
    roomId: "brand-new-dm",
    liveMessages: [{ id: "m-new", author: "Carol", mine: false, text: "hi", kind: "text", timestamp: 2000 }],
  });
  assert.equal(events.filter((e) => e.kind === "workspace" && e.accountId === "rc-throttle").length, 1);
});

test("stale in-flight reads do not overwrite newer cache invalidations or live history updates, and threads participate in batch", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount({ id: "rc-gen", source: "Rocket.Chat", name: "RC", session: { userId: "u-me" } });
  store.cache("rc-gen", "rooms", "", [{ id: "r1", name: "Room" }]);
  store.cache("rc-gen", "history:r1", JSON.stringify([50, null]), {
    messages: [{ id: "m0", text: "initial", timestamp: 100 }],
    cursor: null,
  });

  let emitUpdate;
  let pinnedCalls = 0;
  const pinnedStarted = Promise.withResolvers();
  const pinnedGate = Promise.withResolvers();
  const historyStarted = Promise.withResolvers();
  const historyGate = Promise.withResolvers();
  let historyCalls = 0;

  const ws = createWorkspace(store, {
    connect: () => ({
      rooms: async () => [{ id: "r1", name: "Room" }],
      pinned: async () => {
        pinnedCalls++;
        if (pinnedCalls === 1) {
          pinnedStarted.resolve();
          await pinnedGate.promise;
          return { messages: [{ id: "stale-pin" }] };
        }
        return { messages: [{ id: "fresh-pin" }] };
      },
      pin: async () => {},
      history: async () => {
        historyCalls++;
        if (historyCalls === 1) {
          historyStarted.resolve();
          await historyGate.promise;
          return {
            messages: [
              { id: "m0", text: "initial", timestamp: 100 },
              { id: "t-reply-1", parent: "t1", mine: true, text: "r1", timestamp: 110 },
              { id: "t-reply-2", parent: "t2", raw: { replies: ["u-me"] }, text: "r2", timestamp: 120 },
            ],
            cursor: null,
          };
        }
        return { messages: [{ id: "m0", text: "initial", timestamp: 100 }], cursor: null };
      },
      updates: (_ids, cb) => {
        emitUpdate = cb;
      },
    }),
  });
  const unsub = ws.subscribe(() => {});
  t.after(async () => {
    pinnedGate.resolve();
    historyGate.resolve();
    unsub();
    await ws.close();
  });
  await new Promise((r) => setTimeout(r, 10));

  // 1. Start slow pinned() read, invalidate via pin() while in flight, then resolve slow pinned().
  const slowPinned = ws.chat("rc-gen:r1", "pinned", {});
  await pinnedStarted.promise;
  await ws.chat("rc-gen:r1", "pin", "m2", true);
  pinnedGate.resolve();
  const staleRes = await slowPinned;
  assert.equal(staleRes.messages[0].id, "stale-pin");
  assert.equal(store.cachedValue("rc-gen", "pinned:r1", "{}"), undefined);
  const freshRes = await ws.chat("rc-gen:r1", "pinned", {});
  assert.equal(freshRes.messages[0].id, "fresh-pin");
  assert.equal(pinnedCalls, 2);

  // 2. Seed cached history, start slow history() read, upsert a live message while in flight, then resolve slow history().
  store.cache("rc-gen", "history:r1", JSON.stringify([50, null]), {
    messages: [{ id: "m0", text: "initial", timestamp: 100 }],
    cursor: null,
  });
  const slowHistory = ws.chat("rc-gen:r1", "history", { count: 50 });
  await historyStarted.promise;
  emitUpdate({
    type: "message",
    roomId: "r1",
    liveMessages: [{ id: "m-live", author: "Bob", text: "live", timestamp: 500 }],
  });
  historyGate.resolve();
  await slowHistory;
  const cached = store.cached("rc-gen", "history:r1", JSON.stringify([50, null]));
  assert.ok(cached.messages.some((m) => m.id === "m-live"), "stale history() must not overwrite live upsert");

  // 3. Participating threads from history() were recorded in batch.
  assert.equal(store.isThreadParticipated("rc-gen:r1", "t1"), true);
  assert.equal(store.isThreadParticipated("rc-gen:r1", "t2"), true);
});

test("Telegram streamByteRange errors instead of silently truncating on short upstream chunks", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  const totalSize = 2 * 1024 * 1024; // > 1 MiB triggers streamByteRange on full download
  const tg = telegramAccounts(store, dir, () => {}, async () => ({
    mediaResource: async () => ({
      mimeType: "application/octet-stream",
      size: totalSize,
      fileName: "big.bin",
      read: async () => new Blob([new Uint8Array(1024)]), // short chunk!
    }),
  }));
  const client = await tg.connect({ id: "tg-short", source: "Telegram", name: "TG", session: {} });
  const res = await client.download("u:1", "42");
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("content-length"), String(totalSize));
  await assert.rejects(res.arrayBuffer(), (err) => err?.status === 502 && /incomplete file stream/i.test(err.message));
});

test("Telegram auth loss maps to Sign in again without watch retry loops and fails outbox immediately", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount({ id: "tg-auth", source: "Telegram", name: "Telegram", session: { directoryId: "00000000-0000-4000-8000-000000000001" } });
  let connectCalls = 0;
  let sendCalls = 0;
  let reloggedIn = false;
  const ws = createWorkspace(store, {
    directory: dir,
    streamRetryMs: 25,
    connect: async () => {
      connectCalls += 1;
      return {
        rooms: async () => {
          if (!reloggedIn) throw new Error("Telegram login required");
          return [];
        },
        send: async (_peer, text) => {
          sendCalls += 1;
          if (!reloggedIn) {
            const err = new Error("AUTH_KEY_UNREGISTERED (messages.sendMessage)");
            err.code = "401";
            throw err;
          }
          return { id: "900", text, mine: true, timestamp: Date.now(), kind: "text" };
        },
        watch: async () => {},
        close: async () => {},
      };
    },
  });
  t.after(() => ws.close());

  const snap = await ws.snapshot();
  assert.equal(snap.accounts.length, 1);
  assert.equal(snap.accounts[0].error, "Sign in again");
  assert.equal(snap.chats.length, 0);

  const snap2 = await ws.snapshot();
  assert.equal(snap2.accounts[0].error, "Sign in again");
  assert.equal(connectCalls, 1, "subsequent snapshots must not hammer provider connect after 401");

  ws.queue("tg-auth:u:42", { id: "auth-req-1", text: "hello" });
  await new Promise((r) => setTimeout(r, 80));
  const pending = store.outbox("tg-auth:u:42");
  assert.equal(sendCalls, 1, "auth error must fail outbox immediately without retries");
  assert.equal(pending.length, 1);
  assert.equal(pending[0].error, "Sign in again");

  reloggedIn = true;
  await ws.invalidateAccount("tg-auth");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(sendCalls, 2, "re-authenticating must automatically retry Sign in again outbox items");
  assert.equal(store.outbox("tg-auth:u:42").length, 0);
});

test("Telegram fullStream open-ended range streams past 4 MiB with 512 KiB aligned chunks and reuses cached head", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  const totalSize = 6 * 1024 * 1024; // 6 MiB (> 4 MiB browser cap)
  const reads = [];
  const tg = telegramAccounts(store, dir, () => {}, async () => ({
    mediaResource: async () => ({
      mimeType: "video/mp4",
      size: totalSize,
      fileName: "clip.mp4",
      read: async (range) => {
        reads.push(range);
        const len = range ? range.end - range.start + 1 : totalSize;
        const buf = new Uint8Array(len);
        buf.fill((range?.start ?? 0) & 0xff);
        return new Blob([buf], { type: "video/mp4" });
      },
    }),
  }));
  const client = await tg.connect({ id: "tg-full", source: "Telegram", name: "TG", session: {} });

  // First: browser probe caches 0..524287
  const probe = await client.download("u:1", "20", undefined, "bytes=0-");
  assert.equal(probe.status, 206);
  const probeReader = probe.body.getReader();
  await probeReader.read();
  await probeReader.cancel();
  assert.equal(reads.length, 1);
  assert.deepEqual(reads[0], { start: 0, end: 512 * 1024 - 1 });

  // Second: ffmpeg fullStream starts at unaligned byte 44 -> reuses cached block 0 (0..524287),
  // then streams aligned 512 KiB blocks all the way to EOF without a 4 MiB cap.
  const fullRes = await client.download("u:1", "20", undefined, "bytes=44-", { fullStream: true });
  assert.equal(fullRes.status, 206);
  assert.equal(fullRes.headers.get("content-range"), `bytes 44-${totalSize - 1}/${totalSize}`);
  assert.equal(fullRes.headers.get("content-length"), String(totalSize - 44));
  const bytes = new Uint8Array(await fullRes.arrayBuffer());
  assert.equal(bytes.byteLength, totalSize - 44);
  // Every 512 KiB block is fetched exactly once and stays aligned to 512 KiB
  assert.equal(reads.length, totalSize / (512 * 1024));
  assert.deepEqual(reads[1], { start: 512 * 1024, end: 1024 * 1024 - 1 });

  // Third: repeated unaligned seeks back and forth between block 3 and block 0 hit RAM cache (0 new reads!)
  const seekA = await client.download("u:1", "20", undefined, "bytes=1678165-1700000");
  assert.equal(seekA.status, 206);
  assert.equal((await seekA.arrayBuffer()).byteLength, 1700000 - 1678165 + 1);
  const seekB = await client.download("u:1", "20", undefined, "bytes=25554-26000");
  assert.equal(seekB.status, 206);
  assert.equal((await seekB.arrayBuffer()).byteLength, 26000 - 25554 + 1);
  assert.equal(reads.length, totalSize / (512 * 1024), "cached blocks must not re-hit Telegram");
});

test("patchFragmentedMp4Duration patches mvhd, tkhd, mdhd and inserts mehd inside mvex", () => {
  const box = (type, payload) => {
    const out = Buffer.alloc(8 + payload.length);
    out.writeUInt32BE(out.length, 0);
    out.write(type, 4, "ascii");
    payload.copy(out, 8);
    return out;
  };
  const mvhdPayload = Buffer.alloc(100);
  mvhdPayload.writeUInt32BE(1000, 12); // timescale = 1000
  const tkhdPayload = Buffer.alloc(84);
  const mdhdPayload = Buffer.alloc(24);
  mdhdPayload.writeUInt32BE(48000, 12); // audio timescale = 48000
  const trexPayload = Buffer.alloc(24);

  const ftyp = box("ftyp", Buffer.alloc(20));
  const moov = box(
    "moov",
    Buffer.concat([
      box("mvhd", mvhdPayload),
      box("trak", Buffer.concat([box("tkhd", tkhdPayload), box("mdia", box("mdhd", mdhdPayload))])),
      box("mvex", box("trex", trexPayload)),
    ]),
  );
  const moof = box("moof", Buffer.alloc(16));
  const input = Buffer.concat([ftyp, moov, moof]);

  const patched = patchFragmentedMp4Duration(input, 95.2);
  assert.equal(patched.length, input.length + 16, "inserts 16-byte mehd box");

  // Verify moov size increased by 16 and moof remains intact at the end
  const moovOff = ftyp.length;
  const newMoovSize = patched.readUInt32BE(moovOff);
  assert.equal(newMoovSize, moov.length + 16);
  assert.equal(patched.toString("ascii", moovOff + newMoovSize + 4, moovOff + newMoovSize + 8), "moof");

  // Verify mvhd duration = 95200
  const mvhdOff = moovOff + 8;
  assert.equal(patched.toString("ascii", mvhdOff + 4, mvhdOff + 8), "mvhd");
  assert.equal(patched.readUInt32BE(mvhdOff + 24), 95200);

  // Verify tkhd = 95200 and mdhd = Math.round(95.2 * 48000)
  const trakOff = mvhdOff + patched.readUInt32BE(mvhdOff);
  const tkhdOff = trakOff + 8;
  assert.equal(patched.readUInt32BE(tkhdOff + 28), 95200);
  const mdiaOff = tkhdOff + patched.readUInt32BE(tkhdOff);
  const mdhdOff = mdiaOff + 8;
  assert.equal(patched.readUInt32BE(mdhdOff + 24), Math.round(95.2 * 48000));

  // Verify mvex has mehd with fragment_duration = 95200
  const mvexOff = trakOff + patched.readUInt32BE(trakOff);
  assert.equal(patched.toString("ascii", mvexOff + 4, mvexOff + 8), "mvex");
  const mehdOff = mvexOff + 8;
  assert.equal(patched.toString("ascii", mehdOff + 4, mehdOff + 8), "mehd");
  assert.equal(patched.readUInt32BE(mehdOff), 16);
  assert.equal(patched.readUInt32BE(mehdOff + 12), 95200);

  // When moov contains a trailing udta box (like ffmpeg output), mehd reclaims bytes from udta
  // so total moov size and subsequent moof offsets stay 100% unchanged (preserving tfra offsets).
  const moovWithUdta = box(
    "moov",
    Buffer.concat([
      box("mvhd", mvhdPayload),
      box("trak", Buffer.concat([box("tkhd", tkhdPayload), box("mdia", box("mdhd", mdhdPayload))])),
      box("mvex", box("trex", trexPayload)),
      box("udta", Buffer.alloc(90)),
    ]),
  );
  const inputWithUdta = Buffer.concat([ftyp, moovWithUdta, moof]);
  const zeroShift = patchFragmentedMp4Duration(inputWithUdta, 95.2);
  assert.equal(zeroShift.length, inputWithUdta.length, "zero-shift patch must not shift moof offsets");
  assert.equal(zeroShift.readUInt32BE(ftyp.length), moovWithUdta.length);
  assert.equal(
    zeroShift.toString("ascii", ftyp.length + moovWithUdta.length + 4, ftyp.length + moovWithUdta.length + 8),
    "moof",
  );
});

test("forwarding a message updates destination chat cache and publishes messages event for target chat", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount({ id: "tg-fwd", source: "Telegram", name: "TG", session: {} });
  store.cache("tg-fwd", "rooms", "", [
    { id: "u:1", name: "Source", timestamp: 1000, summary: "old" },
    { id: "u:2", name: "Dest", timestamp: 500, summary: "older" },
  ]);
  store.cache("tg-fwd", "history:u:2", JSON.stringify([50, null]), {
    messages: [{ id: "10", author: "Dest", mine: false, text: "older", kind: "text", timestamp: 500 }],
    cursor: null,
  });

  const published = [];
  const ws = createWorkspace(store, {
    connect: () => ({
      forward: async (_from, _mid, { toPeerId }) => ({
        id: "99",
        peerId: toPeerId,
        author: "You",
        mine: true,
        text: "",
        kind: "story",
        timestamp: 2000,
        story: { peerId: "c:10", id: 1, authorName: "Channel", caption: "Forwarded story" },
      }),
      updates: () => {},
    }),
  });
  const unsub = ws.subscribe((ev) => published.push(ev));
  t.after(async () => {
    unsub();
    await ws.close();
  });

  const forwarded = await ws.chat("tg-fwd:u:1", "forward", "50", { toPeerId: "u:2" });
  assert.equal(forwarded.chatId, "tg-fwd:u:2");

  // Destination chat's cached history now includes the forwarded story immediately.
  const destCached = store.cached("tg-fwd", "history:u:2", JSON.stringify([50, null]));
  assert.ok(destCached.messages.some((m) => m.id === "99" && m.kind === "story"));

  // SSE "messages" event was published for the destination chat, NOT the source chat.
  const msgEvents = published.filter((e) => e.kind === "messages");
  assert.deepEqual(
    msgEvents.map((e) => e.chatId),
    ["tg-fwd:u:2"],
  );
});

test("rocketMessage maps removed file messages (t=rm) as kind=removed without broken attachment URLs", () => {
  const mapped = rocketMessage(
    {
      _id: "m-rm-1",
      rid: "room-1",
      t: "rm",
      msg: "",
      ts: "2026-12-04T10:40:41.958Z",
      u: { _id: "u1", username: "alice", name: "Alice" },
      file: { _id: "file-1", name: "Clipboard.png", type: "image/png" },
      attachments: [],
    },
    "me",
    "rc-1",
  );
  assert.equal(mapped.kind, "removed");
  assert.equal(mapped.attachment, undefined);
  assert.equal(mapped.fileName, undefined);
});

test("upload and uploadAlbum stream real upstream upload-progress SSE events keyed by uploadId", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-upload-progress-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  store.saveAccount({ id: "tg-up", source: "Telegram", name: "Me", session: { userId: "1" } });
  const events = [];
  const fakeProvider = {
    async rooms() { return []; },
    async upload(peerId, file, _text, _threadId, _kind, _mentions, _quote, onProgress) {
      assert.equal(typeof onProgress, "function");
      onProgress(0.25, "uploading");
      await new Promise((r) => setTimeout(r, 90));
      onProgress(0.75, "uploading");
      onProgress(1, "sending");
      return { id: "901", chatId: "tg-up:" + peerId, author: "Me", text: "", kind: "file", fileName: file.name, timestamp: Date.now(), mine: true };
    },
    async uploadAlbum(peerId, files, _text, _threadId, _mentions, _kind, onProgress) {
      assert.equal(typeof onProgress, "function");
      onProgress(0.5, "uploading");
      onProgress(1, "sending");
      return {
        messages: files.map((f, i) => ({
          id: String(910 + i),
          chatId: "tg-up:" + peerId,
          author: "Me",
          text: "",
          kind: "photo",
          fileName: f.name,
          timestamp: Date.now() + i,
          mine: true,
        })),
      };
    },
    async updates() {},
  };
  const ws = createWorkspace(store, {
    connect: async () => fakeProvider,
  });
  const unsub = ws.subscribe((ev) => events.push(ev));
  t.after(() => { unsub(); ws.close(); store.close(); });

  await ws.chat("tg-up:u:1", "upload", new File(["hi"], "export.zip"), "", undefined, "file", undefined, undefined, "up-single-1");
  const singleProgress = events.filter((e) => e.kind === "upload-progress" && e.uploadId === "up-single-1");
  assert.ok(singleProgress.length >= 3, `expected >=3 progress events, got ${singleProgress.length}`);
  assert.equal(singleProgress[0].progress, 0);
  assert.ok(singleProgress.some((e) => e.progress === 0.25 && e.stage === "uploading"));
  assert.ok(singleProgress.some((e) => e.progress === 0.75 && e.stage === "uploading"));
  assert.ok(singleProgress.some((e) => e.progress === 1 && e.stage === "sending"));

  await ws.chat("tg-up:u:1", "uploadAlbum", [new File(["a"], "a.jpg"), new File(["b"], "b.jpg")], "", undefined, undefined, "media", "up-album-1");
  const albumProgress = events.filter((e) => e.kind === "upload-progress" && e.uploadId === "up-album-1");
  assert.ok(albumProgress.some((e) => e.progress === 0.5 && e.stage === "uploading"));
  assert.ok(albumProgress.some((e) => e.progress === 1 && e.stage === "sending"));
});

test("editing the latest message updates dialog summary in cache and prevents stale rooms() regression, while editing older messages leaves summary intact", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-edit-summary-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  store.saveAccount({ id: "tg-ed", source: "Telegram", name: "Me", session: { userId: "1" } });
  const baseTs = 1796390000000;
  let upstreamSummary = "хео";
  const fakeProvider = {
    async rooms() {
      return [
        {
          id: "u:10",
          name: "Dmitry",
          type: "Direct message",
          summary: upstreamSummary,
          unread: 0,
          muted: false,
          archived: false,
          timestamp: baseTs,
          lastMessage: { id: "500", mine: true, timestamp: baseTs },
        },
      ];
    },
    async edit(peerId, mid, text) {
      return {
        id: String(mid),
        chatId: "tg-ed:" + peerId,
        author: "Me",
        text,
        kind: "text",
        timestamp: mid === "500" ? baseTs : baseTs - 60_000,
        mine: true,
      };
    },
    async updates() {},
  };
  const ws = createWorkspace(store, { connect: async () => fakeProvider });
  t.after(() => { ws.close(); store.close(); });

  const initial = await ws.snapshot();
  assert.equal(initial.chats[0].summary, "хео");

  // Editing an older message must NOT change the dialog's latest summary.
  await ws.chat("tg-ed:u:10", "edit", "499", "old edit");
  const afterOld = await ws.snapshot({ cachedOnly: true });
  assert.equal(afterOld.chats[0].summary, "хео");

  // Editing the latest message updates cached summary immediately AND survives a stale rooms() response.
  await ws.chat("tg-ed:u:10", "edit", "500", "хех");
  const afterCached = await ws.snapshot({ cachedOnly: true });
  assert.equal(afterCached.chats[0].summary, "хех");
  const afterStaleRefresh = await ws.snapshot();
  assert.equal(afterStaleRefresh.chats[0].summary, "хех");
});

test("workspace snapshot normalizes cached synthetic media filenames and live media messages to consistent preview labels", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  store.saveAccount({ id: "tg-prev", source: "Telegram", name: "TG", session: {} });
  const baseTs = 1_765_000_000_000;
  // Seed SQLite cache with legacy synthetic filename summary (`photo-523577...jpg`) alongside full lastMessage.
  store.cache("tg-prev", "rooms", "", [
    {
      id: "c:3895509677",
      name: "Memes veterans",
      type: "Group",
      summary: "photo-5235771382908526479.jpg",
      unread: 0,
      muted: true,
      archived: false,
      timestamp: baseTs,
      lastMessage: {
        id: "3347",
        author: "Gray",
        text: "",
        kind: "photo",
        fileName: "photo-5235771382908526479.jpg",
        media: { kind: "photo", name: "photo-5235771382908526479.jpg", mimeType: "image/jpeg" },
        timestamp: baseTs,
        mine: false,
      },
    },
  ]);

  let pushUpdate;
  const ws = createWorkspace(store, {
    connect: async () => ({
      async rooms() {
        return store.cached("tg-prev", "rooms") ?? [];
      },
      async updates(_ids, cb) {
        pushUpdate = cb;
      },
    }),
  });
  t.after(async () => {
    await ws.close();
    store.close();
  });

  // Even from cachedOnly snapshot, legacy synthetic filename summary must normalize to "Photo".
  const cachedSnap = await ws.snapshot({ cachedOnly: true });
  assert.equal(cachedSnap.chats[0].summary, "Photo");

  // Live incoming video without caption must produce "Video · 1:05" (matching client messagePreview).
  const unsub = ws.subscribe(() => {});
  t.after(unsub);
  await ws.snapshot();
  assert.ok(pushUpdate, "updates callback registered");
  pushUpdate({
    type: "message",
    roomId: "c:3895509677",
    liveMessages: [
      {
        id: "3348",
        author: "Gray",
        text: "",
        kind: "video",
        fileName: "-1392131971045039866.mp4",
        media: { kind: "video", name: "-1392131971045039866.mp4", duration: 65 },
        timestamp: baseTs + 5000,
        mine: false,
      },
    ],
  });
  const afterLive = await ws.snapshot({ cachedOnly: true });
  assert.equal(afterLive.chats[0].summary, "Video · 1:05");
});

test("telegramAccounts evicts cached media blocks when edit-message update arrives", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-tg-edit-cache-"));
  const store = createStore(join(dir, "state.db"));
  t.after(async () => {
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  let mediaVersion = 1;
  let reads = 0;
  let onBatch;
  const tg = telegramAccounts(store, dir, () => {}, async () => ({
    mediaResource: async () => ({
      mimeType: "image/jpeg",
      size: 16,
      fileName: "photo.jpg",
      read: async (range) => {
        reads++;
        const len = range ? range.end - range.start + 1 : 16;
        const buf = new Uint8Array(len);
        buf.fill(mediaVersion === 1 ? 0x11 : 0x22);
        return new Blob([buf], { type: "image/jpeg" });
      },
    }),
    updates: (cb) => {
      onBatch = cb;
      return new Promise(() => {});
    },
    normalizeMessage: (m) => ({
      id: String(m.id),
      text: m.text,
      attachment: `/api/chats/tg-e%3Au%3A1/messages/${m.id}/attachment?v=${m.editedAt}`,
    }),
  }));
  const client = await tg.connect({ id: "tg-e", source: "Telegram", name: "TG", session: {} });
  const received = [];
  client.updates([], (ev) => received.push(ev), { signal: new AbortController().signal });

  // Initial range read caches block 0 with 0x11 bytes
  const r1 = await client.download("u:1", "42", undefined, "bytes=0-15");
  const b1 = new Uint8Array(await r1.arrayBuffer());
  assert.equal(b1[0], 0x11);
  assert.equal(reads, 1);

  // Incoming edit-message update evicts block cache for u:1 / 42
  mediaVersion = 2;
  onBatch({
    updates: [
      {
        type: "edit-message",
        message: { id: 42, peerId: "u:1", text: "updated", editedAt: 1700000100 },
      },
    ],
  });
  assert.equal(received.some((e) => e.type === "message" && e.roomId === "u:1"), true);

  // Next range read must fetch fresh 0x22 bytes instead of stale 0x11 block cache
  const r2 = await client.download("u:1", "42", undefined, "bytes=0-15");
  const b2 = new Uint8Array(await r2.arrayBuffer());
  assert.equal(b2[0], 0x22);
  assert.equal(reads, 2);
});

test("preserveRocketThreadActivity keeps Rocket.Chat room with unread threads at thread timestamp when main room is read", async () => {
  const { preserveRocketThreadActivity } = await import("../workspace.mjs");
  const mainTs = Date.parse("2026-12-07T13:33:03.529Z");
  const threadTs = Date.parse("2026-12-07T13:56:44.339Z");
  const readAtTs = Date.parse("2026-12-07T13:58:10.000Z");

  // 1. Live thread reply set threadActivityAt=threadTs; user then enters the room (readThreads: false),
  //    Rocket.Chat returns stale main-channel timestamp=mainTs + subscriptionUpdatedAt=readAtTs + unreadThreads=['t1'].
  const prevWithLiveThread = [
    {
      id: "r-ukdev",
      name: "UKDEV",
      timestamp: threadTs,
      threadActivityAt: threadTs,
      unread: 0,
      unreadMark: false,
      unreadThreads: ["t1"],
    },
  ];
  const freshAfterEnter = [
    {
      id: "r-ukdev",
      name: "UKDEV",
      timestamp: "2026-12-07T13:33:03.529Z",
      subscriptionUpdatedAt: readAtTs,
      unread: 0,
      unreadMark: false,
      unreadThreads: ["t1"],
    },
  ];
  const afterEnter = preserveRocketThreadActivity(prevWithLiveThread, freshAfterEnter);
  assert.equal(afterEnter[0].timestamp, threadTs);
  assert.equal(afterEnter[0].threadActivityAt, threadTs);
  assert.equal("subscriptionUpdatedAt" in afterEnter[0], false);

  // 2. Cold start / off-socket unread thread: seeds threadActivityAt from subscriptionUpdatedAt once,
  //    then holds steady across subsequent reads.
  const coldSeeded = preserveRocketThreadActivity(
    [{ id: "r-ukdev", name: "UKDEV", timestamp: "2026-12-07T13:33:03.529Z" }],
    [
      {
        id: "r-ukdev",
        name: "UKDEV",
        timestamp: "2026-12-07T13:33:03.529Z",
        subscriptionUpdatedAt: threadTs,
        unreadThreads: ["t2"],
      },
    ],
  );
  assert.equal(coldSeeded[0].timestamp, threadTs);
  assert.equal(coldSeeded[0].threadActivityAt, threadTs);

  // Subsequent room open bumps subscriptionUpdatedAt to readAtTs, must NOT drift from threadTs
  const afterColdEnter = preserveRocketThreadActivity(coldSeeded, [
    {
      id: "r-ukdev",
      name: "UKDEV",
      timestamp: "2026-12-07T13:33:03.529Z",
      subscriptionUpdatedAt: readAtTs,
      unreadThreads: ["t2"],
    },
  ]);
  assert.equal(afterColdEnter[0].timestamp, threadTs);

  // 3. A genuinely newer main-channel message supersedes threadActivityAt cleanly.
  const newerMainTs = Date.parse("2026-12-07T14:10:00.000Z");
  const afterNewMain = preserveRocketThreadActivity(afterEnter, [
    {
      id: "r-ukdev",
      name: "UKDEV",
      timestamp: new Date(newerMainTs).toISOString(),
      unreadThreads: ["t1"],
    },
  ]);
  assert.equal(Date.parse(afterNewMain[0].timestamp), newerMainTs);
  assert.equal(afterNewMain[0].threadActivityAt, undefined);
});

test("marking a room read clears userMentions and groupMentions in cached rooms", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount({ id: "rc-m", source: "Rocket.Chat", name: "Me", session: { userId: "u1" } });
  store.cache("rc-m", "rooms", "", [
    {
      id: "r1",
      name: "Alerts",
      unread: 3,
      unreadMark: true,
      unreadMentions: 2,
      userMentions: 1,
      groupMentions: 1,
    },
  ]);
  const ws = createWorkspace(store, {
    connect: () => ({
      rooms: async () => [],
      read: async () => {},
    }),
  });
  t.after(() => ws.close());

  await ws.chat("rc-m:r1", "read");
  const snap = await ws.snapshot({ cachedOnly: true });
  const room = snap.chats.find((c) => c.id === "rc-m:r1");
  assert.equal(room.unread, 0);
  assert.equal(room.unreadMentions, 0);
  assert.equal(room.userMentions, 0);
  assert.equal(room.groupMentions, 0);
});

test("Rocket.Chat tshow broadcast thread replies update main cached history and sidebar summary while thread-only replies stay out", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  const baseTs = Date.now() - 10_000;
  store.saveAccount({ id: "rc-tshow", source: "Rocket.Chat", name: "Me", session: { userId: "u1" } });
  store.cache("rc-tshow", "rooms", "", [
    {
      id: "r1",
      name: "General",
      summary: "root msg",
      timestamp: baseTs,
      lastMessage: { id: "m1", mine: false, timestamp: baseTs },
    },
  ]);
  store.cache("rc-tshow", "history:r1", JSON.stringify([50, null]), {
    messages: [{ id: "m1", author: "Bob", text: "root msg", timestamp: baseTs, parent: null }],
    cursor: null,
  });

  let emitUpdate;
  const ws = createWorkspace(store, {
    connect: () => ({
      rooms: async () => store.cached("rc-tshow", "rooms") ?? [],
      updates: (_ids, cb) => {
        emitUpdate = cb;
      },
    }),
  });
  const unsub = ws.subscribe(() => {});
  t.after(async () => {
    unsub();
    await ws.close();
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(typeof emitUpdate, "function");

  // 1. Thread-only reply (parent set, no tshow): excluded from main history and keeps summary unchanged
  emitUpdate({
    type: "message",
    roomId: "r1",
    message: { _id: "r-only", rid: "r1", tmid: "m1", msg: "quiet reply", ts: new Date(baseTs + 1000).toISOString(), u: { _id: "u1", username: "Me" } },
    liveMessages: [
      { id: "r-only", author: "Me", mine: true, text: "quiet reply", kind: "text", timestamp: baseTs + 1000, parent: "m1", raw: {} },
    ],
  });
  const afterQuiet = ws.openChat("rc-tshow:r1");
  assert.equal(afterQuiet.history.messages.some((m) => m.id === "r-only"), false);
  const snapQuiet = await ws.snapshot({ cachedOnly: true });
  assert.equal(snapQuiet.chats[0].summary, "root msg");
  assert.equal(snapQuiet.chats[0].lastMessage.id, "m1");

  // 2. Broadcast thread reply (tshow: true): included in main history AND updates summary & lastMessage
  emitUpdate({
    type: "message",
    roomId: "r1",
    message: { _id: "r-show", rid: "r1", tmid: "m1", tshow: true, msg: "also sent to channel", ts: new Date(baseTs + 2000).toISOString(), u: { _id: "u2", username: "bob" } },
    liveMessages: [
      { id: "r-show", author: "Bob", mine: false, text: "also sent to channel", kind: "text", timestamp: baseTs + 2000, parent: "m1", raw: { tshow: true } },
    ],
  });
  const afterShow = ws.openChat("rc-tshow:r1");
  assert.equal(afterShow.history.messages.some((m) => m.id === "r-show"), true);
  const snapShow = await ws.snapshot({ cachedOnly: true });
  assert.equal(snapShow.chats[0].summary, "also sent to channel");
  assert.equal(snapShow.chats[0].lastMessage.id, "r-show");
});

test("mergeLiveRoomPatches preserves thread-activity timestamp when upstream rooms() has the same lastMessage.id", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  const baseTs = Date.now() - 10_000;
  store.saveAccount({ id: "rc-tp", source: "Rocket.Chat", name: "Me", session: { userId: "u1" } });

  let emitUpdate;
  const ws = createWorkspace(store, {
    connect: () => ({
      rooms: async () => [
        { id: "r1", name: "ThreadRoom", timestamp: baseTs, summary: "main msg", lastMessage: { id: "m1", mine: false, timestamp: baseTs } },
        { id: "r2", name: "OtherRoom", timestamp: baseTs + 1000, summary: "other", lastMessage: { id: "m2", mine: false, timestamp: baseTs + 1000 } },
      ],
      updates: (_ids, cb) => {
        emitUpdate = cb;
      },
    }),
  });
  const unsub = ws.subscribe(() => {});
  t.after(async () => {
    unsub();
    await ws.close();
  });

  await ws.snapshot();
  assert.equal(typeof emitUpdate, "function");

  // Main message m1 recorded in liveRoomPatches, then a thread reply bumps timestamp & threadActivityAt to baseTs + 3000
  emitUpdate({
    type: "message",
    roomId: "r1",
    liveMessages: [{ id: "m1", author: "Bob", mine: false, text: "main msg", kind: "text", timestamp: baseTs, parent: null }],
  });
  emitUpdate({
    type: "message",
    roomId: "r1",
    message: { _id: "tr1", rid: "r1", tmid: "m1", msg: "thread ping", ts: new Date(baseTs + 3000).toISOString(), u: { _id: "u1", username: "Me" } },
    liveMessages: [{ id: "tr1", author: "Me", mine: true, text: "thread ping", kind: "text", timestamp: baseTs + 3000, parent: "m1", raw: {} }],
  });

  // Subsequent rooms() returns r1 with same lastMessage.id="m1" at stale timestamp=baseTs;
  // mergeLiveRoomPatches must NOT drop the thread-activity patch.
  const snap = await ws.snapshot();
  assert.deepEqual(
    snap.chats.map((c) => c.id),
    ["rc-tp:r1", "rc-tp:r2"],
  );
  assert.equal(snap.chats[0].timestamp, baseTs + 3000);
  assert.equal(snap.chats[0].threadActivityAt, baseTs + 3000);
});

test("remote delete and local remove purge threads cache, clear liveRoomPatches, filter deleted IDs from history, and publish SSE events", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount({ id: "rc-del", source: "Rocket.Chat", name: "Me", session: { userId: "u1" } });
  store.cache("rc-del", "rooms", "", [
    { id: "r1", name: "General", timestamp: 1000, summary: "keep", lastMessage: { id: "m1", mine: false, timestamp: 1000 } },
  ]);
  store.cache("rc-del", "history:r1", JSON.stringify([50, null]), {
    messages: [
      { id: "m1", author: "Bob", text: "keep", timestamp: 1000 },
      { id: "m2", author: "Bob", text: "to delete remotely", timestamp: 5000 },
    ],
    cursor: null,
  });

  let emitUpdate;
  let threadsCalls = 0;
  let removedMid = null;
  const ws = createWorkspace(store, {
    connect: () => ({
      rooms: async () => [
        { id: "r1", name: "General", timestamp: 1000, summary: "keep", lastMessage: { id: "m1", mine: false, timestamp: 1000 } },
      ],
      history: async () => ({
        messages: [{ id: "m1", author: "Bob", text: "keep", timestamp: 1000 }],
        cursor: null,
      }),
      threads: async () => {
        threadsCalls++;
        return { messages: [], total: 0, cursor: null };
      },
      remove: async (_peer, mid) => {
        removedMid = mid;
      },
      updates: (_ids, cb) => {
        emitUpdate = cb;
      },
    }),
  });
  const events = [];
  const unsub = ws.subscribe((ev) => events.push(ev));
  t.after(async () => {
    unsub();
    await ws.close();
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(typeof emitUpdate, "function");

  // Prime threads cache and liveRoomPatches with m2
  await ws.chat("rc-del:r1", "threads", {});
  assert.equal(threadsCalls, 1);
  emitUpdate({
    type: "message",
    roomId: "r1",
    liveMessages: [{ id: "m2", author: "Bob", mine: false, text: "to delete remotely", kind: "text", timestamp: 5000 }],
  });
  events.length = 0;

  // Remote delete with deletedMessageIds preserves m2 as a removed tombstone with saved deletedContent,
  // drops threads cache, clears liveRoomPatches, and publishes both messages (with deletedMessageIds/deletedMessages) and workspace events.
  emitUpdate({ type: "delete", roomId: "r1", deletedMessageIds: ["m2"] });

  const openedAfterRemote = ws.openChat("rc-del:r1");
  assert.deepEqual(
    openedAfterRemote.history.messages.map((m) => m.id),
    ["m1", "m2"],
  );
  const removedM2 = openedAfterRemote.history.messages.find((m) => m.id === "m2");
  assert.equal(removedM2.kind, "removed");
  assert.equal(removedM2.text, "");
  assert.equal(removedM2.deletedContent?.text, "to delete remotely");

  // Upstream history() no longer returns m2, yet workspace merges the saved deleted tombstone back in.
  const historyAfterRemote = await ws.chat("rc-del:r1", "history", { count: 50 });
  const mergedM2 = historyAfterRemote.messages.find((m) => m.id === "m2");
  assert.equal(mergedM2?.kind, "removed");
  assert.equal(mergedM2?.deletedContent?.text, "to delete remotely");

  assert.ok(
    events.some(
      (e) =>
        e.kind === "messages" &&
        e.chatId === "rc-del:r1" &&
        Array.isArray(e.deletedMessageIds) &&
        e.deletedMessageIds[0] === "m2" &&
        Array.isArray(e.deletedMessages) &&
        e.deletedMessages[0]?.deletedContent?.text === "to delete remotely",
    ),
  );
  assert.ok(events.some((e) => e.kind === "workspace" && e.accountId === "rc-del"));

  // Rocket.Chat soft-delete (t="rm") live update preserves the original content in deletedContent.
  emitUpdate({
    type: "message",
    roomId: "r1",
    liveMessages: [{ id: "m-rm", author: "Bob", mine: false, text: "secret before rm", kind: "text", timestamp: 5500 }],
  });
  events.length = 0;
  emitUpdate({
    type: "message",
    roomId: "r1",
    liveMessages: [{ id: "m-rm", author: "Bob", mine: false, text: "", kind: "removed", raw: { t: "rm" }, timestamp: 5500 }],
  });
  const liveRmEv = events.find((e) => e.kind === "message-live" && e.message?.id === "m-rm");
  assert.equal(liveRmEv?.message?.kind, "removed");
  assert.equal(liveRmEv?.message?.deletedContent?.text, "secret before rm");

  // Fresh rooms() must NOT resurrect deleted m2 from stale liveRoomPatches
  const snapAfterRemote = await ws.snapshot();
  assert.equal(snapAfterRemote.chats[0].summary, "keep");
  assert.equal(snapAfterRemote.chats[0].timestamp, 1000);

  // threads cache was dropped so next read fetches upstream again
  await ws.chat("rc-del:r1", "threads", {});
  assert.equal(threadsCalls, 2);

  // Now test local remove: record a live patch for m3, then call remove("m3")
  emitUpdate({
    type: "message",
    roomId: "r1",
    liveMessages: [{ id: "m3", author: "Me", mine: true, text: "delete locally", kind: "text", timestamp: 6000 }],
  });
  events.length = 0;
  await ws.chat("rc-del:r1", "remove", "m3");
  assert.equal(removedMid, "m3");
  const snapAfterLocal = await ws.snapshot();
  assert.equal(snapAfterLocal.chats[0].summary, "keep");
  assert.equal(snapAfterLocal.chats[0].timestamp, 1000);
  await ws.chat("rc-del:r1", "threads", {});
  assert.equal(threadsCalls, 3);
  assert.ok(
    events.some(
      (e) =>
        e.kind === "messages" &&
        e.chatId === "rc-del:r1" &&
        Array.isArray(e.deletedMessageIds) &&
        e.deletedMessageIds[0] === "m3" &&
        Array.isArray(e.deletedMessages) &&
        e.deletedMessages[0]?.deletedContent?.text === "delete locally",
    ),
  );
  const historyAfterLocal = await ws.chat("rc-del:r1", "history", { count: 50 });
  const mergedM3 = historyAfterLocal.messages.find((m) => m.id === "m3");
  assert.equal(mergedM3?.kind, "removed");
  assert.equal(mergedM3?.deletedContent?.text, "delete locally");
});

test("Telegram scoped, mixed-message, and unscoped delete-messages preserve deleted tombstones with saved content", async (t) => {
  const dir = await fixture(t);
  const store = createStore(dir);
  t.after(() => store.close());
  store.saveAccount({ id: "tg-del", source: "Telegram", name: "Me", session: { directoryId: "d1" } });
  store.cache("tg-del", "rooms", "", [
    { id: "u:456", name: "Угпуту Pond", timestamp: 1000, summary: "keep", lastMessage: { id: "10", mine: false, timestamp: 1000 } },
  ]);
  store.cache("tg-del", "history:u:456", JSON.stringify([50, null]), {
    messages: [{ id: "10", author: "Угпуту Pond", mine: false, text: "keep", kind: "text", timestamp: 1000 }],
    cursor: null,
  });

  let emitUpdate;
  const ws = createWorkspace(store, {
    connect: () => ({
      rooms: async () => [
        { id: "u:456", name: "Угпуту Pond", timestamp: 1000, summary: "keep", lastMessage: { id: "10", mine: false, timestamp: 1000 } },
      ],
      history: async () => ({
        messages: [{ id: "10", author: "Угпуту Pond", mine: false, text: "keep", kind: "text", timestamp: 1000 }],
        cursor: null,
      }),
      updates: (_ids, cb) => {
        emitUpdate = cb;
      },
    }),
  });
  const events = [];
  const unsub = ws.subscribe((ev) => events.push(ev));
  t.after(async () => {
    unsub();
    await ws.close();
  });
  await new Promise((r) => setTimeout(r, 10));

  // 1. Live message arrives with raw peerId author, then deleted via type:"message" carrying deletedMessageIds
  emitUpdate({
    type: "message",
    roomId: "u:456",
    liveMessages: [{ id: "11", author: "u:456", mine: false, text: "secret tg 1", kind: "text", timestamp: 2000 }],
  });
  events.length = 0;
  emitUpdate({
    type: "message",
    roomId: "u:456",
    deletedMessageIds: ["11"],
  });
  const hist1 = await ws.chat("tg-del:u:456", "history", { count: 50 });
  const m11 = hist1.messages.find((m) => m.id === "11");
  assert.equal(m11?.kind, "removed");
  assert.equal(m11?.author, "Угпуту Pond");
  assert.equal(m11?.deletedContent?.text, "secret tg 1");
  assert.ok(
    events.some(
      (e) =>
        e.kind === "messages" &&
        e.chatId === "tg-del:u:456" &&
        e.deletedMessageIds?.[0] === "11" &&
        e.deletedMessages?.[0]?.deletedContent?.text === "secret tg 1",
    ),
  );

  // 2. Live message arrives, then deleted via unscoped UpdateDeleteMessages (no roomId)
  emitUpdate({
    type: "message",
    roomId: "u:456",
    liveMessages: [{ id: "12", author: "u:456", mine: false, text: "secret tg unscoped", kind: "text", timestamp: 3000 }],
  });
  events.length = 0;
  emitUpdate({
    type: "delete",
    deletedMessageIds: ["12"],
  });
  const hist2 = await ws.chat("tg-del:u:456", "history", { count: 50 });
  const m12 = hist2.messages.find((m) => m.id === "12");
  assert.equal(m12?.kind, "removed");
  assert.equal(m12?.author, "Угпуту Pond");
  assert.equal(m12?.deletedContent?.text, "secret tg unscoped");
  assert.ok(
    events.some(
      (e) =>
        e.kind === "messages" &&
        e.chatId === "tg-del:u:456" &&
        e.deletedMessageIds?.[0] === "12" &&
        e.deletedMessages?.[0]?.deletedContent?.text === "secret tg unscoped",
    ),
  );
});

test("upload receipts survive dropped replies, overlapping retries and workspace restart", async (t) => {
  const dir = await fixture(t);
  let store = createStore(dir);
  store.saveAccount({ id: "tg-files", source: "Telegram", name: "Me", session: { userId: "1" } });
  let calls = 0;
  const gate = Promise.withResolvers();
  const provider = {
    async uploadAlbum(peer, files, text, thread, mentions, kind, progress, delivery) {
      calls++;
      assert.equal(new Set(delivery.randomIds).size, 2);
      await gate.promise;
      return { messages: files.map((file, i) => ({
        id: String(100 + i), mine: true, fileName: file.name, timestamp: Date.now(),
        author: "Me", kind: "photo", text: i ? "" : text, groupedId: "g",
      })) };
    },
  };
  const connect = async () => provider;
  let ws = createWorkspace(store, { connect });
  t.after(async () => { await ws.close(); store.close(); });
  const chat = "tg-files:u:1";
  const send = (content = "A") => ws.chat(chat, "uploadAlbum",
    [new File([content], "one.jpg"), new File(["B"], "two.jpg")],
    "caption", undefined, undefined, "media", "album-1");
  const events = [];
  ws.subscribe((ev) => events.push(ev));
  const first = send();
  const retry = send();
  await new Promise(resolve => setImmediate(resolve));
  gate.resolve();
  const delivered = await first;
  assert.deepEqual(await retry, delivered);
  assert.equal(calls, 1);
  assert.equal(events.filter(e => e.kind === "messages" && e.uploadId === "album-1").length, 1);
  assert.equal(store.uploadReceipt(chat, "album-1").messages.length, 2);
  assert.equal(store.uploadReceipt("tg-files:u:2", "album-1"), null);
  await ws.close();
  store.close();
  store = createStore(dir);
  ws = createWorkspace(store, { connect });
  assert.deepEqual(await send(), delivered);
  await assert.rejects(send("X"), { status: 409 });
  assert.equal(calls, 1);
});

test("cancel interrupts an upload and retry preserves the provider random ID", async (t) => {
  const store = createStore(await fixture(t));
  store.saveAccount(account("a"));
  const started = Promise.withResolvers();
  const attempts = [];
  const ws = createWorkspace(store, { connect: async () => ({
    async upload(peer, file, text, thread, kind, mentions, quote, progress, delivery) {
      attempts.push(delivery.randomIds[0]);
      if (attempts.length === 1) {
        started.resolve();
        await once(delivery.signal, "abort");
        delivery.signal.throwIfAborted();
      }
      progress(1, "sending");
      assert.equal(ws.cancelUpload("a:r", "up"), false);
      return { id: "55", text, author: "Me", kind: "file", timestamp: Date.now(), mine: true };
    },
  }) });
  t.after(async () => { await ws.close(); store.close(); });
  const send = () => ws.chat("a:r", "upload", new File(["test"], "a.pdf"),
    "", undefined, "file", undefined, undefined, "up");
  const first = send();
  await started.promise;
  assert.equal(ws.cancelUpload("a:other", "up"), false);
  assert.equal(ws.cancelUpload("a:r", "up"), true);
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(store.uploadReceipt("a:r", "up"), null);
  assert.deepEqual(await send(), await send());
  assert.equal(attempts.length, 2);
  assert.equal(attempts[0], attempts[1]);
});
