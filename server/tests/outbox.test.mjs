import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createStore } from "../store.mjs";
import { createWorkspace } from "../workspace.mjs";
test("outbox survives provider outage and process restart; concurrent retries preserve message order", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-queue-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let store = createStore(dir),
    online = false;
  store.saveAccount({ id: "a", source: "Rocket.Chat", name: "local", session: {} });
  const delivered = [];
  const connect = () => ({
    send: async (peer, text, { id }) => {
      if (!online) throw Object.assign(new Error(), { status: 503 });
      delivered.push([peer, text, id]);
      return { id, text };
    },
  });
  let ws = createWorkspace(store, { connect });
  ws.queue("a:1", { text: "first", id: "one" });
  ws.queue("a:1", { text: "second", id: "two" });
  ws.queue("a:1", { text: "first", id: "one" });
  assert.throws(() => ws.queue("a:1", { text: "different", id: "one" }), { status: 409 });
  await ws.outbox.resume();
  assert.equal(ws.outbox.list("a:1").length, 2);
  await ws.close();
  store.close();
  store = createStore(dir);
  ws = createWorkspace(store, { connect });
  online = true;
  await Promise.all([ws.outbox.resume(), ws.outbox.resume()]);
  assert.deepEqual(
    delivered.map((d) => d[1]),
    ["first", "second"],
  );
  assert.deepEqual(ws.outbox.list("a:1"), []);
  await ws.close();
  store.close();
});
test("permanent delivery failure remains visible and can be cancelled", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-queue-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  store.saveAccount({ id: "a", source: "Telegram", name: "local", session: {} });
  const ws = createWorkspace(store, {
    connect: () => ({
      send() {
        throw Object.assign(new Error(), { status: 403 });
      },
    }),
  });
  const changes = [];
  const stop = ws.subscribe(event => changes.push(event));
  ws.queue("a:1", { text: "hello", id: "one" });
  await ws.outbox.resume();
  assert.equal(ws.outbox.list("a:1")[0].delivery, "failed");
  await ws.outbox.change("a:1", "one", false);
  assert.deepEqual(ws.outbox.list("a:1"), []);
  assert.deepEqual(changes, Array.from({ length: 3 }, () => ({ kind: "outbox", chatId: "a:1" })));
  stop();
  await ws.close();
  store.close();
});

test("cancelling a waiting message takes effect while the preceding delivery is in flight", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-queue-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  store.saveAccount({ id: "a", source: "Telegram", name: "local", session: {} });
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const delivered = [];
  const ws = createWorkspace(store, { connect: () => ({
    send: async (peer, text, { id }) => {
      started.resolve();
      await release.promise;
      delivered.push(text);
      return { id, text };
    },
  }) });
  t.after(async () => { release.resolve(); await ws.close(); store.close(); });
  ws.queue("a:1", {text:"first", id:"one"});
  ws.queue("a:1", {text:"cancel me", id:"two"});
  await started.promise;
  await ws.outbox.change("a:1","two",false);
  await assert.rejects(ws.outbox.change("a:1","one",false), {status:409});
  release.resolve();
  await ws.outbox.resume();
  assert.deepEqual(delivered, ["first"]);
  assert.deepEqual(ws.outbox.list("a:1"), []);
});

test("completed queue and direct sends share a durable retry key per chat", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-receipt-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let store = createStore(dir);
  store.saveAccount({ id: "a", source: "Telegram", name: "local", session: {} });
  const options = { connect: () => ({ send: async (_peer, text, opts) => ({ id: opts.id, text }) }) };
  let ws = createWorkspace(store, options);
  const body = {text: "queued", id: "same"};
  ws.queue("a:1", body);
  await ws.outbox.resume();
  assert.deepEqual(ws.outbox.list("a:1"), []);
  await ws.close();
  store.close();
  store = createStore(dir);
  ws = createWorkspace(store, options);
  t.after(async () => { await ws.close(); store.close(); });
  assert.equal((await ws.chat("a:1","send",body)).text, "queued");
  await assert.rejects(ws.chat("a:1","send",{...body,threadId:"2"}), {status:409});
  assert.throws(() => ws.queue("a:1",{...body,text:"changed"}), {status:409});
  assert.equal((await ws.chat("a:2","send",{...body,text:"other chat"})).text,"other chat");
});

test("a permanently failed message does not block subsequent queued messages in the same chat", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-hol-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  store.saveAccount({ id: "a", source: "Telegram", name: "local", session: {} });
  const delivered = [];
  const ws = createWorkspace(store, {
    connect: () => ({
      send: async (_peer, text, { id }) => {
        if (text === "bad") throw Object.assign(new Error("forbidden"), { status: 403 });
        delivered.push(text);
        return { id, text };
      },
    }),
  });
  t.after(async () => { await ws.close(); store.close(); });
  ws.queue("a:1", { text: "bad", id: "req-1" });
  ws.queue("a:1", { text: "good", id: "req-2" });
  await ws.outbox.resume();
  assert.deepEqual(delivered, ["good"]);
  const remaining = ws.outbox.list("a:1");
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0].requestId, "req-1");
  assert.equal(remaining[0].delivery, "failed");
});

test("re-enqueueing an already delivered requestId does not send a duplicate upstream message", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-dedup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  store.saveAccount({ id: "a", source: "Telegram", name: "local", session: {} });
  let sendCount = 0;
  const events = [];
  const ws = createWorkspace(store, {
    connect: () => ({
      send: async (_peer, text, { id }) => {
        sendCount++;
        return { id: "srv-" + sendCount, text, stable: id };
      },
    }),
  });
  const off = ws.subscribe((ev) => events.push(ev));
  t.after(async () => { off(); await ws.close(); store.close(); });
  const body = { text: "hello @sam", id: "req-dup", mentions: [{ peerId: "u:1", offset: 6, length: 4 }] };
  const queued = ws.queue("a:1", body);
  assert.deepEqual(queued.mentions, body.mentions);
  await ws.outbox.resume();
  assert.equal(sendCount, 1);
  assert.ok(events.some((e) => e.kind === "message-delivered" && e.chatId === "a:1" && e.requestId === "req-dup" && e.message.id === "srv-1"));

  // Simulate second tab / reload replaying the same requestId after delivery cleared outbox.
  const replayed = ws.queue("a:1", body);
  await ws.outbox.resume();
  assert.equal(sendCount, 1);
  assert.equal(replayed.id, "srv-1");
  assert.deepEqual(ws.outbox.list("a:1"), []);

  // Direct send with same requestId also returns delivered message without duplicate upstream call.
  const direct = await ws.chat("a:1", "send", body);
  assert.equal(sendCount, 1);
  assert.equal(direct.id, "srv-1");
});

test("outbox classifies Telegram permanent errors, respects 429 retryAt, and caps unknown errors", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "derp-errors-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  store.saveAccount({ id: "a", source: "Telegram", name: "local", session: {} });
  let now = 10_000;
  t.mock.method(Date, "now", () => now);
  let rateCalls = 0;
  let unknownCalls = 0;
  const ws = createWorkspace(store, {
    connect: () => ({
      send: async (peer, text, { id }) => {
        if (peer === "perm") throw new Error("RPCError: PEER_ID_INVALID");
        if (peer === "rate") {
          rateCalls++;
          if (rateCalls === 1) throw Object.assign(new Error("Too many"), { status: 429, retryAt: 20_000 });
          return { id, text };
        }
        if (peer === "unknown") {
          unknownCalls++;
          throw new Error("unexpected provider bug");
        }
        return { id, text };
      },
    }),
  });
  t.after(async () => { await ws.close(); store.close(); });

  ws.queue("a:perm", { text: "fail fast", id: "p1" });
  ws.queue("a:rate", { text: "wait", id: "r1" });
  ws.queue("a:unknown", { text: "bug", id: "u1" });
  await ws.outbox.resume();
  assert.equal(ws.outbox.list("a:perm")[0].delivery, "failed");
  assert.equal(rateCalls, 1);

  // While before retryAt, resume skips rate-limited chat.
  now = 15_000;
  await ws.outbox.resume();
  assert.equal(rateCalls, 1);

  // After retryAt, rate-limited message delivers.
  now = 20_001;
  await ws.outbox.resume();
  assert.equal(rateCalls, 2);
  assert.deepEqual(ws.outbox.list("a:rate"), []);

  // Unknown non-HTTP error fails permanently after 3 attempts instead of spinning forever.
  await ws.outbox.resume();
  assert.equal(unknownCalls, 3);
  assert.equal(ws.outbox.list("a:unknown")[0].delivery, "failed");
});
