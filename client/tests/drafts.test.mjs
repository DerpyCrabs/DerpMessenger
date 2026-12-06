import test from "node:test";
import assert from "node:assert/strict";
import { Drafts } from "../drafts.ts";

test("a slow read cannot overwrite a locally edited draft or restore a cleared draft", async () => {
  const old = Promise.withResolvers(),
    writes = [];
  const drafts = new Drafts((path, method, body) =>
    method === "PUT" ? writes.push(body) : old.promise,
  );
  const key = JSON.stringify(["a:1", "", ""]);
  const loaded = drafts.load("a:1");
  drafts.set(key, "compose");
  drafts.delete(key);
  await drafts.flushAll();
  old.resolve([{ thread: "", editing: "", text: "old text" }]);
  await loaded;
  assert.equal(drafts.get(key), undefined);
  assert.equal(writes.at(-1).text, "");
});
test("typing during a save sends the latest text after the previous write", async () => {
  const first = Promise.withResolvers(),
    writes = [];
  const drafts = new Drafts(async (path, method, body) => {
    writes.push(body);
    if (writes.length === 1) await first.promise;
  });
  const key = JSON.stringify(["a:1", "topic", ""]);
  drafts.set(key, "a");
  const done = drafts.flush(key);
  drafts.set(key, "ab");
  first.resolve();
  await done;
  assert.deepEqual(
    writes.map((w) => w.text),
    ["a", "ab"],
  );
  assert.equal(writes.at(-1).thread, "topic");
});

test("reopened drafts restore named mentions, shift UTF-16 ranges, and retain removal", async () => {
  const key = JSON.stringify(["a:1","",""]);
  let saved = {};
  const request = async (_, method, body) => {
    if (method === "PUT") saved = structuredClone(body);
    else return [structuredClone(saved)];
  };
  const first = new Drafts(request);
  const mention = {peerId:"u:405", offset:0,length:3};
  first.set(key,"Sam",[mention]);
  await first.flush(key);
  const second = new Drafts(request);
  await second.load("a:1");
  assert.deepEqual(second.mentions(key),[mention]);
  second.set(key,"🌲 Sam");
  assert.deepEqual(second.mentions(key),[{...mention,offset:3}]);
  second.set(key,"🌲 Sim");
  await second.flush(key);
  const third=new Drafts(request);
  await third.load("a:1");
  assert.deepEqual(third.mentions(key),[]);
  assert.equal(third.get(key),"🌲 Sim");
});

test("a remote draft update invalidates an in-flight read and later returns reuse the fresh draft", async () => {
  const pending = Promise.withResolvers();
  let requests = 0;
  const drafts = new Drafts(async () => ++requests === 1 ? pending.promise : [{thread:"", editing:"", text:"new"}]);
  const first = drafts.load("a");
  drafts.reads.invalidate("a");
  await drafts.load("a");
  pending.resolve([{thread:"", editing:"", text:"old"}]);
  await first;
  await drafts.load("a");
  assert.equal(requests, 2);
  assert.equal(drafts.get(JSON.stringify(["a", "", ""])), "new");
});

test("discarding a removed room drops loaded drafts and pending writes without touching a new session", async () => {
  const oldRead = Promise.withResolvers(), oldWrite = Promise.withResolvers();
  const sent = [];
  let oldSignal;
  const drafts = new Drafts(async (path, method, body, signal) => {
    if (method !== "PUT") return oldRead.promise;
    sent.push(body.text);
    if (sent.length === 1) {
      oldSignal = signal;
      await oldWrite.promise;
    }
  });
  const key = JSON.stringify(["a:room", "thread", ""]);
  const loading = drafts.load("a:room");
  drafts.set(key, "pending");
  const saving = drafts.flush(key);
  drafts.set(JSON.stringify(["a:room", "", ""]), "scheduled");
  drafts.discard("a:room");
  assert.ok(oldSignal.aborted);
  assert.equal(drafts.get(key), undefined);
  drafts.set(key, "new account session");
  oldWrite.resolve();
  oldRead.resolve([{thread:"thread", editing:"", text:"stale"}]);
  await Promise.all([loading, saving]);
  await drafts.flushAll();
  assert.equal(drafts.get(key), "new account session");
  assert.deepEqual(sent, ["pending", "new account session"]);
});

test("a failed draft PUT clears pending write state so subsequent remote reads are not blocked", async () => {
  const errors = [];
  let failPut = true;
  const drafts = new Drafts(
    async (_path, method) => {
      if (method === "PUT" && failPut) throw new Error("network down");
      return [{ thread: "", editing: "", text: "from-server", mentions: [] }];
    },
    (err) => errors.push(err),
  );
  const key = JSON.stringify(["a:1", "", ""]);
  drafts.set(key, "local");
  await drafts.flush(key);
  assert.equal(errors.length, 1);
  // Remote reload must be able to restore after failed write was cleared.
  drafts.reads.invalidate("a:1");
  await drafts.load("a:1");
  assert.equal(drafts.get(key), "from-server");
});

test("hydrate populates drafts and marks chat loaded without issuing GET /drafts", async () => {
  let requests = 0;
  const drafts = new Drafts(async () => {
    requests++;
    return [];
  });
  drafts.hydrate("a:1", [{ thread: "", editing: "", text: "bundled", mentions: [] }]);
  assert.equal(drafts.get(JSON.stringify(["a:1", "", ""])), "bundled");
  await drafts.load("a:1");
  assert.equal(requests, 0);
});

test("a failed draft clear does not resurrect stale server draft and retries on reconnect", async () => {
  let serverDraft = "already sent text";
  let failClear = true;
  const drafts = new Drafts(async (_path, method, body) => {
    if (method === "PUT") {
      if (failClear) throw new Error("server restarting");
      serverDraft = body.text;
      return {};
    }
    return serverDraft ? [{ thread: "", editing: "", text: serverDraft, mentions: [] }] : [];
  });
  const key = JSON.stringify(["a:1", "", ""]);
  await drafts.load("a:1");
  assert.equal(drafts.get(key), "already sent text");
  drafts.delete(key);
  await drafts.flush(key);
  assert.equal(drafts.get(key), undefined);
  // Stale server draft must not resurrect while clear is pending retry.
  drafts.reads.invalidate("a:1");
  await drafts.load("a:1");
  assert.equal(drafts.get(key), undefined);
  // Reconnect retries the pending clear and wipes server draft.
  failClear = false;
  await drafts.retryPendingClears();
  assert.equal(serverDraft, "");
});

test("captureRevision prevents stale hydrate from overwriting a draft typed while /open was in flight", async () => {
  const writes = [];
  const drafts = new Drafts(async (_path, method, body) => {
    if (method === "PUT") writes.push(body);
    return [];
  });
  const mainKey = JSON.stringify(["a:1", "", ""]);
  const threadKey = JSON.stringify(["a:1", "t1", ""]);
  const capturedRev = drafts.captureRevision();
  // User types and even flushes a draft while /open is still in flight.
  drafts.set(mainKey, "typed locally");
  await drafts.flush(mainKey);
  assert.equal(writes.at(-1).text, "typed locally");
  // Stale /open payload arrives with older server draft for mainKey and untouched threadKey.
  drafts.hydrate(
    "a:1",
    [
      { thread: "", editing: "", text: "stale server text", mentions: [] },
      { thread: "t1", editing: "", text: "server thread draft", mentions: [] },
    ],
    capturedRev,
  );
  assert.equal(drafts.get(mainKey), "typed locally");
  assert.equal(drafts.get(threadKey), "server thread draft");
});

test("set debounces trailing saves by 750ms while flush sends immediately", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const writes = [];
  const drafts = new Drafts(async (_path, method, body) => {
    if (method === "PUT") writes.push(body.text);
    return [];
  });
  const key = JSON.stringify(["a:1", "", ""]);
  drafts.set(key, "h");
  t.mock.timers.tick(500);
  assert.deepEqual(writes, []);
  drafts.set(key, "hello");
  t.mock.timers.tick(749);
  assert.deepEqual(writes, []);
  t.mock.timers.tick(1);
  await Promise.resolve();
  assert.deepEqual(writes, ["hello"]);

  // Immediate flush bypasses the 750ms debounce timer.
  drafts.set(key, "send now");
  await drafts.flush(key);
  assert.deepEqual(writes, ["hello", "send now"]);
  t.mock.timers.tick(1000);
  await Promise.resolve();
  assert.deepEqual(writes, ["hello", "send now"]);
});
