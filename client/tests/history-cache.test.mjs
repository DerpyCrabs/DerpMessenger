import { test } from "node:test";
import assert from "node:assert/strict";
import { HistoryCache } from "../history-cache.ts";
import { Conversation } from "../history.ts";

const page = (id) => ({ messages: [{ id, timestamp: 1 }], cursor: "before" });

test("hydrating from server /open cache paints immediately before upstream live read finishes", async (t) => {
  const cache = new HistoryCache();
  let start, complete;
  const request = new Promise((resolve) => { start = resolve; });
  t.mock.method(globalThis, "fetch", () => {
    start();
    return new Promise((resolve) => { complete = resolve; });
  });
  const frames = [];
  const history = new Conversation(() => frames.push(history.messages.map((m) => m.id)), cache);
  history.select("a:room");
  await request;
  history.hydrate("a:room", page("cached"));
  assert.deepEqual(frames, [["cached"]]);
  assert.equal(history.showLoading, false);
  assert.equal(history.hasConfirmedHead, false);
  complete(Response.json(page("edited")));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(frames.at(-1), ["edited"]);
  assert.equal(history.hasConfirmedHead, true);
});

test("in-memory LRU retains up to 100 chats, evicts oldest, and respects account-scoped retain", async () => {
  const cache = new HistoryCache();
  for (let i = 0; i < 105; i++) await cache.write("a:" + i, page("msg-" + i));
  await cache.write("b:104", { messages: [], cursor: null });
  assert.equal(cache.peek("a:0"), undefined);
  assert.equal(cache.peek("a:5"), undefined);
  assert.ok(cache.peek("a:6"));
  assert.deepEqual(cache.peek("b:104").messages, []);
  await cache.retain(new Set(["b:104"]));
  assert.equal(cache.peek("a:104"), undefined);
  await cache.write("a:104", page("late"));
  assert.equal(cache.peek("a:104"), undefined);
  assert.ok(cache.peek("b:104"));
});

test("a stale offline server fallback cannot replace a fresher in-memory page", async (t) => {
  const cache = new HistoryCache();
  await cache.write("a:room", page("newer"));
  let completed;
  const done = new Promise((resolve) => { completed = resolve; });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ...page("older"), offline: true }));
  const history = new Conversation(() => completed(), cache);
  history.select("a:room");
  await done;
  assert.equal(history.messages[0].id, "newer");
  assert.equal(cache.peek("a:room").messages[0].id, "newer");
});

test("read acknowledgements wait for a confirmed live head across hydration, dirty revisits, and retries", async (t) => {
  const cache = new HistoryCache();
  await cache.write("a:chat", page("yesterday"));
  const requests = [];
  let started;
  const firstRequest = new Promise((resolve) => { started = resolve; });
  t.mock.method(globalThis, "fetch", () => {
    started();
    return new Promise((resolve) => requests.push(resolve));
  });
  const frames = [];
  const history = new Conversation(() => {
    frames.push([history.messages.at(-1)?.id, history.hasConfirmedHead]);
  }, cache);
  const wait = () => new Promise((resolve) => setImmediate(resolve));
  history.select("a:chat");
  await firstRequest;
  assert.equal(history.messages[0].id, "yesterday");
  assert.equal(history.hasConfirmedHead, false);
  requests.shift()(Response.json(page("today"))); await wait();
  assert.deepEqual(frames.at(-1), ["today", true]);
  history.select(""); history.select("a:chat");
  assert.equal(history.hasConfirmedHead, true);
  history.invalidate("a:chat");
  history.select(""); history.select("a:chat");
  assert.equal(history.hasConfirmedHead, false);
  requests.shift()(Response.json({ error: "Rate limited" }, { status: 429 })); await wait();
  assert.equal(history.hasConfirmedHead, false);
  history.select(""); history.select("a:chat");
  assert.equal(history.hasConfirmedHead, false);
  requests.shift()(Response.json(page("later"))); await wait();
  assert.equal(history.hasConfirmedHead, true);
  const around = history.around("past");
  requests.shift()(Response.json(page("past"))); await around;
  assert.equal(history.hasConfirmedHead, false);
  const latest = history.latest();
  assert.equal(history.hasConfirmedHead, false);
  requests.shift()(Response.json(page("latest"))); await latest;
  assert.equal(history.hasConfirmedHead, true);
});

test("applyDelivered atomically inserts confirmed message into active timeline and cache without duplicates", async (t) => {
  const cache = new HistoryCache();
  t.mock.method(globalThis, "fetch", async () => Response.json({ messages: [{ id: "m1", timestamp: 1, text: "hi" }], cursor: null }));
  const frames = [];
  const history = new Conversation(() => frames.push(history.messages.map((m) => m.id)), cache);
  history.select("a:room");
  await new Promise((resolve) => setImmediate(resolve));
  history.applyDelivered("a:room", { id: "m2", chatId: "a:room", timestamp: 2, text: "sent", mine: true });
  history.applyDelivered("a:room", { id: "m2", chatId: "a:room", timestamp: 2, text: "sent", mine: true });
  assert.deepEqual(history.messages.map((m) => m.id), ["m1", "m2"]);
  assert.deepEqual(cache.peek("a:room").messages.map((m) => m.id), ["m1", "m2"]);
});
