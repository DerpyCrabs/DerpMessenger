import test from "node:test";
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { once } from "node:events";
import { apiHandler } from "../http.mjs";

async function harness(t) {
  const calls = [];
  const ws = {
    chat: async (...args) => {
      calls.push(args);
      return { messages: [] };
    },
    snapshot: async () => ({ accounts: [] }),
    accountAction: async (...args) => {
      calls.push(args);
      return [];
    },
    store: { settings: () => ({ density: "compact" }) },
  };
  let handle;
  const server = createServer((req, res) =>
    handle(req, res, () => {
      res.writeHead(404);
      res.end();
    }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  });
  const root = "http://127.0.0.1:" + server.address().port;
  handle = apiHandler(ws, { origin: root, telegram: { configured: false } });
  const fetchApi = (path, method = "GET", body, headers = {}) =>
    fetch(root + "/api/" + path, {
      method,
      headers: {
        Origin: root,
        ...(body !== undefined && { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { calls, fetchApi, root, ws };
}
test("workspace origin, cross-site request and host validation precede dispatch", async (t) => {
  const { fetchApi, calls, root } = await harness(t);
  const path = "chats/a:1/read";
  assert.equal((await fetchApi(path, "POST", {}, { Origin: "https://other.example" })).status, 403);
  assert.equal((await fetch(root + "/api/" + path, { method: "POST" })).status, 403);
  assert.equal(
    (await fetchApi("workspace", "GET", undefined, { "Sec-Fetch-Site": "cross-site" })).status,
    403,
  );
  const status = await new Promise((resolve, reject) =>
    request(root + "/api/workspace", { headers: { Host: "example.org" } }, (res) => {
      res.resume();
      resolve(res.statusCode);
    })
      .on("error", reject)
      .end(),
  );
  assert.equal(status, 403);
  assert.deepEqual(calls, []);
  assert.equal((await fetchApi(path, "POST", {})).status, 200);
});
test("encoded peer IDs, validated pagination and account scoped forwarding", async (t) => {
  const { fetchApi, calls } = await harness(t);
  assert.equal((await fetchApi("chats/a%3Aroom%2Fone/messages?count=7&cursor=c%2B")).status, 200);
  assert.deepEqual(calls.pop(), ["a:room/one", "history", { count: 7, cursor: "c+" }]);
  assert.equal((await fetchApi("chats/a%3A1/messages?count=101")).status, 400);
  assert.equal(
    (await fetchApi("chats/a:one/messages/id/forward", "POST", { toChatId: "b:two" })).status,
    422,
  );
  assert.equal(
    (await fetchApi("chats/a:one/messages/id/forward", "POST", { toChatId: "a:two" })).status,
    200,
  );
  assert.deepEqual(calls.pop(), ["a:one", "forward", "id", { toPeerId: "two" }]);
  assert.equal(
    (await fetchApi("chats/a:one/messages/id/bot-callback", "POST", { data: [256] })).status,
    400,
  );
  assert.deepEqual(calls, []);
});
test("rejects invalid JSON, oversized attachments and unconfigured Telegram before forwarding", async (t) => {
  const { calls, root, fetchApi } = await harness(t);
  const res = await fetch(root + "/api/chats/a:1/messages", {
    method: "POST",
    headers: { origin: root, "Content-Type": "application/json" },
    body: "{",
  });
  assert.equal(res.status, 400);
  assert.equal((await fetchApi("chats/a:1/attachments", "POST", {})).status, 415);
  const status = await new Promise((resolve, reject) =>
    request(
      root + "/api/chats/a:1/attachments",
      { method: "POST", headers: { Origin: root, "Content-Length": 70000000 } },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      },
    )
      .on("error", reject)
      .end(),
  );
  assert.equal(status, 413);
  assert.equal(
    (await fetchApi("accounts/telegram/auth", "POST", { phone: "+10000000001" })).status,
    503,
  );
  assert.deepEqual(calls, []);
});

test("workspace search continues each available account independently", async t => {
  const { fetchApi, ws } = await harness(t);
  ws.store.accounts = () => ["first", "second", "unavailable"].map(id => ({id}));
  const seen = [];
  ws.accountAction = async (id, action, term, options) => {
    seen.push([id, options.cursor]);
    if (id === "unavailable") throw new Error("offline");
    return { messages: [{ id, timestamp: id === "second" ? 2 : 1 }],
      cursor: id === "first" && !options.cursor ? "page2" : null };
  };
  const first = await (await fetchApi("search?q=term")).json();
  assert.deepEqual(first.messages.map(m=>m.id), ["second","first"]);
  assert.equal(first.errors[0].accountId,"unavailable");
  seen.length = 0;
  const next = await (await fetchApi("search?q=term&cursor="+encodeURIComponent(first.cursor))).json();
  assert.deepEqual(seen, [["first","page2"]]);
  assert.equal(next.cursor,null);
  assert.equal((await fetchApi("search?q=term&cursor=workspace.invalid")).status,400);
});

test("saving a draft invalidates that room after persistence", async (t) => {
  const { ws, calls, fetchApi } = await harness(t);
  ws.store.saveDraft = (id, value) => calls.push(["saved", id, value.text]);
  ws.publish = (...args) => calls.push(args);
  assert.equal((await fetchApi("chats/a:room/drafts", "PUT", {text:"draft"})).status, 200);
  assert.deepEqual(calls, [["saved", "a:room", "draft"], ["drafts", "a:room"]]);
});

test("request validation reports nested field paths without echoing the supplied value", async t => {
  const { fetchApi, calls } = await harness(t);
  const response = await fetchApi("chats/a:one/messages/id/bot-callback", "POST", { data: [12, 256] });
  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), { error: "Invalid request: data.1" });
  const extra = await fetchApi("chats/a:one/messages/id/forward", "POST", { toChatId: "a:two", extra: true });
  assert.equal(extra.status, 400);
  assert.deepEqual(calls, []);
});

test("rejects same-site API requests and enforces CORP + safe headers on file downloads", async (t) => {
  const { fetchApi, ws } = await harness(t);
  assert.equal(
    (await fetchApi("workspace", "GET", undefined, { "Sec-Fetch-Site": "same-site" })).status,
    403,
  );
  const okRes = await fetchApi("workspace");
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers.get("cross-origin-resource-policy"), "same-origin");

  ws.chat = async () => new Response("abc", {
    status: 200,
    headers: {
      "Content-Type": "text/plain",
      "Content-Length": "3",
      "Set-Cookie": "evil=1",
      "X-Upstream-Secret": "leak",
    },
  });
  const fileRes = await fetchApi("chats/a:1/messages/m1/attachment");
  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.headers.get("cross-origin-resource-policy"), "same-origin");
  assert.equal(fileRes.headers.get("set-cookie"), null);
  assert.equal(fileRes.headers.get("x-upstream-secret"), null);
  assert.equal(await fileRes.text(), "abc");
});
