import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createStore, publicChatId, splitChatId } from "../store.mjs";
import { telegramAccounts } from "../telegram-accounts.mjs";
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
  emit({ updates: [{ type: "read-history", peerId: "u:1" }] });
  emit({ updates: [
    { type: "edit-message", message: { peerId: "u:2" } },
    { type: "reaction-changed", peerId: "u:2" },
  ] });
  emit({ updates: [{ type: "delete-messages", messageIds: [7] }] });
  assert.deepEqual(events, [{ type: "rooms" }, { type: "message", roomId: "u:2" }, { type: "resync" }]);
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
  const { serverConfig } = await import("../config.mjs");
  const store = createStore(await fixture(t));
  const calls = [];
  const ws = createWorkspace(store, { ...serverConfig({ DERP_SANDBOX: "1" }),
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
