import {test} from "node:test";
import assert from "node:assert/strict";
import {Conversation, reconcileMessages} from "../history.ts";
const response=(messages,cursor=null)=>Response.json({messages,cursor});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
test("a delayed snapshot cannot replace the chat selected afterward",async t=>{
  const requests=[];
  t.mock.method(globalThis,"fetch",url=>new Promise(resolve=>requests.push({url,resolve})));
  const history=new Conversation(()=>{});
  history.select("rocket:alpha");
  history.select("telegram:bravo");
  assert.match(requests[1].url,/telegram%3Abravo/);
  requests[1].resolve(response([{id:"2",timestamp:2,text:"new"}]));await tick();
  requests[0].resolve(response([{id:"1",timestamp:1,text:"old"}]));await tick();
  assert.equal(history.id,"telegram:bravo");
  assert.deepEqual(history.messages.map(m=>m.text),["new"]);
});
test("refreshing multiple pages keeps chronology, edits and deletions",async t=>{
  const pages=[
    response([{id:"3",timestamp:3,text:"original"}],"before"),
    response([{id:"1",timestamp:1},{id:"2",timestamp:2}]),
    response([{id:"4",timestamp:4},{id:"3",timestamp:3,text:"edited"}],"older"),
    response([{id:"2",timestamp:2},{id:"3",timestamp:3,text:"edited"}]),
  ];
  t.mock.method(globalThis,"fetch",async()=>pages.shift());
  const history=new Conversation(()=>{});
  history.select("account:room");await tick();await history.older();await history.reload();
  assert.deepEqual(history.messages.map(m=>m.id),["2","3","4"]);
  assert.equal(history.messages[1].text,"edited");
});
test("a search anchor loads one bounded page and returns to live history",async t=>{
  const requests=[];
  t.mock.method(globalThis,"fetch",async url=>{
    requests.push(url);
    return response(url.includes("/around")?[{id:"old",timestamp:1}]:[{id:"new",timestamp:99}]);
  });
  const history=new Conversation(()=>{});
  history.select("account:room");await tick();
  await history.around("old");
  assert.equal(history.anchor,"old");
  assert.match(requests[1],/messages\/old\/around\?count=50$/);
  await history.reload();assert.equal(history.messages[0].id,"old");
  await history.latest();assert.equal(history.messages[0].id,"new");
  assert.equal(history.anchor,"");
});
test("live reload preserves older pages opened from a search result", async t => {
  const calls=[];
  t.mock.method(globalThis,"fetch",async url=>{
    calls.push(url);
    if(url.includes("/around?")) return response([{id:"anchor",timestamp:5}],"before-anchor");
    if(url.includes("cursor=before-anchor")) return response([{id:"older",timestamp:1}]);
    return response([{id:"recent",timestamp:10}]);
  });
  const history=new Conversation(()=>{});
  history.select("a:room");await tick();
  await history.around("anchor");await history.older();await history.reload();
  assert.deepEqual(history.messages.map(m=>m.id),["older","anchor"]);
  assert.match(calls.at(-2),/anchor\/around/);
  assert.match(calls.at(-1),/cursor=before-anchor/);
  await history.latest();
  assert.deepEqual(history.messages.map(m=>m.id),["recent"]);
});

test("a clean revisit restores paginated and empty rooms synchronously without reads", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", async url => {
    requests.push(url);
    if (url.includes("empty")) return response([]);
    if (url.includes("cursor=")) return response([{ id: "old", timestamp: 1 }]);
    return response([{ id: "new", timestamp: 2 }], "before");
  });
  const history = new Conversation(() => {});
  history.select("a:room"); await tick(); await history.older();
  history.select("a:empty"); await tick();
  history.select("a:room");
  assert.deepEqual(history.messages.map(row => row.id), ["old", "new"]);
  history.select("a:empty");
  assert.equal(history.loading, false);
  assert.equal(requests.length, 3);
  history.invalidate("a:empty");
  history.select("a:room"); history.select("a:empty");
  assert.equal(requests.length, 4);
  await tick();
});

test("slow cold opens delay the loading label; quick switches cancel it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests = [];
  t.mock.method(globalThis, "fetch", () => new Promise(resolve => requests.push(resolve)));
  const history = new Conversation(() => {});
  history.select("a:slow");
  assert.equal(history.showLoading, false);
  t.mock.timers.tick(200);
  history.select("a:fast");
  t.mock.timers.tick(100);
  assert.equal(history.showLoading, false);
  requests[1](response([])); await tick();
  t.mock.timers.tick(300); assert.equal(history.showLoading, false);
  history.select("a:slow");
  t.mock.timers.tick(300); assert.equal(history.showLoading, true);
  requests[2](response([])); await tick(); assert.equal(history.showLoading, false);
});

test("only a newer account-scoped event refreshes its inactive chat and denied access evicts it", async t => {
  const requests = [];
  t.mock.method(globalThis, "fetch", url => new Promise(resolve => requests.push({url, resolve})));
  const history = new Conversation(() => {});
  history.select("one:room"); requests[0].resolve(response([{ id: "one", timestamp: 1 }])); await tick();
  history.select("two:room"); requests[1].resolve(response([{ id: "two", timestamp: 1 }])); await tick();
  history.invalidate(undefined, "one");
  history.select("one:room");
  assert.deepEqual(history.messages.map(row => row.id), ["one"]);
  assert.equal(requests.length, 3);
  requests[2].resolve(Response.json({error: "Permission denied"}, {status: 403}));
  await tick();
  assert.equal(history.messages.length, 0);
  history.select("two:room"); assert.equal(requests.length, 3);
  history.select("one:room"); assert.equal(history.messages.length, 0);
  await history.retain(new Set(["two:room"]));
  requests[3].resolve(response([{id: "late",timestamp: 2}])); await tick();
  assert.equal(history.id, "");
  assert.deepEqual(history.messages, []);
});

test("switching chats aborts the previous in-flight history request", async t => {
  const signals = [];
  t.mock.method(globalThis, "fetch", (_url, init) => {
    signals.push(init?.signal);
    return new Promise(() => {});
  });
  const history = new Conversation(() => {});
  history.select("a:first");
  assert.equal(signals[0].aborted, false);
  history.select("a:second");
  assert.equal(signals[0].aborted, true);
  assert.equal(signals[1].aborted, false);
  await history.close();
  assert.equal(signals[1].aborted, true);
});

test("mid-flight invalidation triggers a follow-up reload instead of dropping the update", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", () => new Promise(resolve => calls.push(resolve)));
  const history = new Conversation(() => {});
  history.select("a:room");
  assert.equal(calls.length, 1);
  // Invalidate while first reload is still in flight.
  history.invalidate("a:room");
  calls[0](response([{ id: "stale", timestamp: 1 }]));
  await tick();
  assert.equal(calls.length, 2);
  calls[1](response([{ id: "fresh", timestamp: 2 }]));
  await tick();
  assert.deepEqual(history.messages.map(m => m.id), ["fresh"]);
});

test("revertMessage restores original message and clears optimistic edit from liveRecent", async t => {
  const original = { id: "m1", chatId: "a:room", author: "You", mine: true, text: "before", timestamp: 100 };
  t.mock.method(globalThis, "fetch", async () => response([original]));
  const history = new Conversation(() => {});
  history.select("a:room");
  await tick();
  assert.equal(history.messages[0].text, "before");

  // Optimistic edit applies immediately
  history.applyDelivered("a:room", { ...original, text: "optimistic edit", editedAt: 200 });
  assert.equal(history.messages[0].text, "optimistic edit");

  // Backend error rolls back cleanly and reload does not resurrect optimistic edit
  history.revertMessage("a:room", original);
  assert.equal(history.messages[0].text, "before");
  await history.reload();
  assert.equal(history.messages[0].text, "before");
  await history.close();
});

test("removeMessages evicts deleted recent messages from messages, liveRecent, and cache", async t => {
  const m1 = { id: "m1", chatId: "a:room", author: "You", mine: true, text: "keep", timestamp: 100 };
  const m2 = { id: "m2", chatId: "a:room", author: "You", mine: true, text: "delete me", timestamp: 200 };
  let serverRows = [m1, m2];
  t.mock.method(globalThis, "fetch", async () => response(serverRows));
  const history = new Conversation(() => {});
  history.select("a:room");
  await tick();
  history.applyDelivered("a:room", m2);
  assert.deepEqual(history.messages.map((m) => m.id), ["m1", "m2"]);

  // Delete m2 locally/remotely while it is still inside the 15s liveRecent window
  serverRows = [m1];
  history.removeMessages("a:room", ["m2"]);
  assert.deepEqual(history.messages.map((m) => m.id), ["m1"]);

  // Reloading must NOT resurrect m2 from liveRecent or cache
  await history.reload();
  assert.deepEqual(history.messages.map((m) => m.id), ["m1"]);

  // Switching away and back restores cached view without m2
  history.select("a:other");
  history.select("a:room");
  assert.deepEqual(history.messages.map((m) => m.id), ["m1"]);
  await history.close();
});

test("around captures anchorParent from server and clears it on latest/select", async t => {
  t.mock.method(globalThis, "fetch", async (url) => {
    if (url.includes("/around?")) {
      return Response.json({
        messages: [{ id: "root1", timestamp: 10, text: "root" }],
        cursor: null,
        anchorParent: "root1",
      });
    }
    return response([{ id: "latest1", timestamp: 20, text: "latest" }]);
  });
  const history = new Conversation(() => {});
  history.select("rc:room");
  await tick();
  const res = await history.around("reply1");
  assert.equal(res.anchorParent, "root1");
  assert.equal(history.anchorParent, "root1");

  await history.latest();
  assert.equal(history.anchorParent, null);
  await history.close();
});

test("reload preserves unchanged message references and skips no-op renders; bumpThreadCount updates parent in place", async t => {
  const payload = [
    { id: "m1", chatId: "rc:r1", author: "Alice", text: "root", timestamp: 100, raw: { tcount: 1 } },
    { id: "m2", chatId: "rc:r1", author: "Bob", text: "second", timestamp: 200 },
  ];
  t.mock.method(globalThis, "fetch", async () => response(structuredClone(payload)));
  let renders = 0;
  const history = new Conversation(() => {
    renders++;
  });
  history.select("rc:r1");
  await tick();
  assert.equal(renders, 1);
  const firstRef = history.messages[0];
  const secondRef = history.messages[1];

  // Reloading identical messages keeps exact object references and does NOT trigger a redundant render.
  await history.reload();
  assert.equal(renders, 1);
  assert.equal(history.messages[0], firstRef);
  assert.equal(history.messages[1], secondRef);

  // bumpThreadCount increments parent tcount in place while preserving unrelated message reference.
  history.bumpThreadCount("rc:r1", "m1", 300);
  assert.equal(renders, 2);
  assert.equal(history.messages[0].raw.tcount, 2);
  history.bumpThreadCount("rc:r1", "m1", 300);
  history.bumpThreadCount("rc:r1", "m1", 250);
  assert.equal(history.messages[0].raw.tcount, 2);
  assert.equal(renders, 2);
  assert.equal(history.messages[1], secondRef);
  await history.close();
});

test("playback receipts update voice and round video messages without replacing unchanged rows", () => {
  const voice = { id: "4", kind: "voice", mediaUnread: true };
  const video = { id: "5", kind: "round-video", mediaUnread: true };
  const played = [voice, video].map(message => ({ ...message, mediaUnread: false }));
  const text = { id: "6", kind: "text" };
  const result = reconcileMessages([voice, video, text], [...played, { ...text }]);
  assert.equal(result.changed, true);
  assert.deepEqual(result.messages.slice(0, 2), played);
  assert.equal(result.messages[2], text);
});
