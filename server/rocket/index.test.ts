import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { RocketClient, RocketError } from "./index.ts";
import { decodeEvent, streamUpdates, type RocketEvent } from "./updates.ts";
import { connectRocket } from "../rocket-provider.mjs";
import { PROVIDER_CAPABILITIES } from "../provider-contract.ts";
import { normalizeProxyEnv } from "../proxy-env.mjs";

test("credentials and server redirects are confined to the configured origin", async () => {
  assert.throws(
    () => new RocketClient("http://example.org", { userId: "x", authToken: "y" }),
    TypeError,
  );
  const paths: string[] = [];
  const server = createServer((req, res) => {
    paths.push(req.url!);
    res.writeHead(307, { Location: "/observe" }).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const login = RocketClient.login("http://127.0.0.1:" + addr.port, "name", "private");
    await assert.rejects(login, (err) => err instanceof RocketError && err.status === 502);
    assert.deepEqual(paths, ["/api/v1/login"]);
  } finally {
    server.close();
  }
});

test("DDP message, deletion and account notifications use the requested room and user", () => {
  const rooms = new Set(["r"]);
  const message = {
    _id: "m",
    rid: "r",
    msg: "hello",
    ts: "2020-01-01T00:00:00.000Z",
    u: { _id: "u", username: "user" },
  };
  const frame = { collection: "stream-room-messages", fields: { eventName: "r", args: [message] } };
  assert.deepEqual(decodeEvent(frame, "u", rooms), { type: "message", roomId: "r", message });
  assert.equal(decodeEvent(frame, "u", new Set()), undefined);
  assert.equal(
    decodeEvent(
      { ...frame, fields: { eventName: "r", args: [{ ...message, rid: "other" }] } },
      "u",
      rooms,
    ),
    undefined,
  );
  assert.deepEqual(
    decodeEvent(
      {
        collection: "stream-notify-room",
        fields: { eventName: "r/deleteMessage", args: [{ _id: "m" }] },
      },
      "u",
      rooms,
    ),
    { type: "delete", roomId: "r", messageId: "m" },
  );
  const sub = {
    collection: "stream-notify-user",
    fields: { eventName: "u/subscriptions-changed", args: ["removed", { rid: "r" }] },
  };
  assert.deepEqual(decodeEvent(sub, "u", rooms), {
    type: "rooms",
    collection: "subscriptions",
    action: "removed",
    item: { rid: "r" },
  });
  assert.equal(decodeEvent(sub, "other", rooms), undefined);
});

test("DDP room-level nosub drops only the rejected room without tearing down the account stream", async (t) => {
  const OriginalWebSocket = globalThis.WebSocket;
  const sent: Record<string, unknown>[] = [];
  class FakeSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = FakeSocket.OPEN;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(_url: URL | string) {
      queueMicrotask(() => this.onopen?.());
    }
    send(raw: string) {
      const frame = JSON.parse(raw) as Record<string, unknown>;
      sent.push(frame);
      if (frame.msg === "connect") {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ msg: "connected" }) }));
      } else if (frame.msg === "method" && frame.method === "login") {
        queueMicrotask(() =>
          this.onmessage?.({
            data: JSON.stringify({ msg: "result", id: "auth", result: { id: "u1" } }),
          }),
        );
      } else if (frame.msg === "sub") {
        const params = frame.params as [string, boolean];
        const isForbidden = params[0].startsWith("forbidden");
        queueMicrotask(() => {
          if (isForbidden) {
            this.onmessage?.({ data: JSON.stringify({ msg: "nosub", id: frame.id }) });
          } else {
            this.onmessage?.({ data: JSON.stringify({ msg: "ready", subs: [frame.id] }) });
          }
        });
      }
    }
    close() {
      this.readyState = FakeSocket.CLOSED;
    }
  }
  t.mock.property(globalThis, "WebSocket", FakeSocket as unknown as typeof WebSocket);
  const controller = new AbortController();
  const activity = new EventTarget();
  const events: RocketEvent[] = [];
  const ready = Promise.withResolvers<void>();
  const running = streamUpdates(
    "http://127.0.0.1:4287",
    { userId: "u1", authToken: "tok" },
    ["forbidden", "healthy"],
    (ev) => {
      events.push(ev);
      if (ev.type === "ready") ready.resolve();
    },
    controller.signal,
    activity,
  );
  await ready.promise;
  // Typing for dropped room is ignored; typing for healthy room works.
  activity.dispatchEvent(
    new CustomEvent("typing", { detail: { id: "healthy", name: "me", active: true } }),
  );
  assert.ok(sent.some((f) => f.method === "stream-notify-room"));
  controller.abort();
  await running;
  assert.equal(events[0]?.type, "ready");
  assert.equal(globalThis.WebSocket !== OriginalWebSocket, true);
});

test("Rocket.Chat provider caches room types & message room IDs and returns 422 for self-only delete", async (t) => {
  const paths: string[] = [];
  const readBodies: Record<string, unknown>[] = [];
  const sentMessages: Record<string, unknown>[] = [];
  const server = createServer((req, res) => {
    const url = req.url!;
    paths.push(url);
    res.setHeader("Content-Type", "application/json");
    if (url.startsWith("/api/v1/subscriptions.get")) {
      res.end(
        JSON.stringify({
          success: true,
          update: [{ rid: "r1", t: "c", name: "general", unread: 0, tunread: ["t-unread"] }],
        }),
      );
    } else if (url.startsWith("/api/v1/rooms.get")) {
      res.end(JSON.stringify({ success: true, update: [{ _id: "r1", t: "c", name: "general" }] }));
    } else if (url.startsWith("/api/v1/channels.members")) {
      res.end(JSON.stringify({ success: true, members: [
        { _id: "u2", username: "bob", status: "busy" }, { _id: "u1", username: "me" },
      ], total: 2 }));
    } else if (url.startsWith("/api/v1/channels.roles")) {
      res.end(JSON.stringify({ success: true, roles: [{ u: { _id: "u2" }, roles: ["owner"] }] }));
    } else if (url.startsWith("/api/v1/rooms.history")) {
      res.end(
        JSON.stringify({
          success: true,
          messages: [{ _id: "m1", rid: "r1", msg: "hi", ts: "2024-01-01T00:00:00.000Z", u: { _id: "u1", username: "me" } }],
        }),
      );
    } else if (url.startsWith("/api/v1/chat.react")) {
      res.end(JSON.stringify({ success: true }));
    } else if (url.startsWith("/api/v1/chat.sendMessage")) {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        sentMessages.push(body.message);
        res.end(
          JSON.stringify({
            success: true,
            message: {
              _id: body.message._id || "sent-1",
              rid: body.message.rid,
              msg: body.message.msg,
              tmid: body.message.tmid,
              ts: "2024-01-01T00:05:00.000Z",
              u: { _id: "u1", username: "me" },
            },
          }),
        );
      });
    } else if (url.startsWith("/api/v1/subscriptions.read")) {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        readBodies.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.end(JSON.stringify({ success: true }));
      });
    } else if (url.startsWith("/api/v1/chat.getThreadsList")) {
      res.end(
        JSON.stringify({
          success: true,
          threads: [
            {
              _id: "t-unread",
              rid: "r1",
              msg: "actually unread",
              ts: "2024-01-01T00:02:00.000Z",
              u: { _id: "u2", username: "bob" },
              unread: true,
            },
            {
              _id: "t-receipt-only",
              rid: "r1",
              msg: "old thread with delivery receipt flag",
              ts: "2024-01-01T00:01:00.000Z",
              u: { _id: "u2", username: "bob" },
              unread: true,
            },
          ],
          count: 2,
          offset: 0,
          total: 2,
        }),
      );
    } else if (url.startsWith("/api/v1/video-conference.info")) {
      res.end(
        JSON.stringify({
          success: true,
          _id: "call-1",
          rid: "r1",
          providerName: "jitsi",
          title: "Daily Standup",
          status: 1,
          url: "https://jitsi.bcs.ru/DailyStandup123",
          users: [{ _id: "u2", name: "Bob", username: "bob" }],
        }),
      );
    } else if (url.startsWith("/api/v1/video-conference.join")) {
      res.end(
        JSON.stringify({
          success: true,
          url: "https://jitsi.bcs.ru/DailyStandup123?jwt=abc",
          providerName: "jitsi",
        }),
      );
    } else if (url.startsWith("/api/v1/users.info")) {
      res.end(
        JSON.stringify({
          success: true,
          user: {
            _id: "u-osipov",
            username: "osipovdv",
            name: "Осипов Даниил Викторович",
            status: "online",
            statusText: "В отпуске до 15.12 🌴",
            utcOffset: 3,
          },
        }),
      );
    } else if (url.startsWith("/api/v1/im.create")) {
      res.end(
        JSON.stringify({
          success: true,
          room: { _id: "dm-osipov", rid: "dm-osipov" },
        }),
      );
    } else if (url.startsWith("/api/v1/chat.readThread")) {
      res.end(JSON.stringify({ success: true }));
    } else if (url.startsWith("/api/v1/chat.getThreadMessages")) {
      if (paths.filter((p) => p.includes("chat.getThreadMessages")).length === 1) {
        res.writeHead(503).end(JSON.stringify({ success: false, error: "busy" }));
        return;
      }
      const params = new URL(url, "http://localhost").searchParams;
      if (params.get("tmid") === "long") {
        const offset = Number(params.get("offset"));
        const count = Number(params.get("count"));
        const messages = Array.from({ length: 52 }, (_, i) => ({
          _id: "reply" + i, rid: "r1", tmid: "long", msg: "reply",
          ts: new Date(1700000000000 + i * 1000).toISOString(),
          u: { _id: "u2", username: "bob" },
        })).slice(offset, offset + count);
        res.end(JSON.stringify({ success: true, messages, count: messages.length, offset, total: 52 }));
        return;
      }
      res.end(
        JSON.stringify({
          success: true,
          messages: [
            {
              _id: "rep1",
              rid: "r1",
              tmid: "t-cold",
              msg: "reply",
              ts: "2024-01-01T00:01:00.000Z",
              u: { _id: "u2", username: "bob" },
            },
          ],
          count: 1,
          offset: 0,
          total: 1,
        }),
      );
    } else {
      res.writeHead(404).end(JSON.stringify({ success: false }));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const provider = await connectRocket({
    id: "rc-1",
    source: "Rocket.Chat",
    name: "me",
    url: "http://127.0.0.1:" + addr.port,
    session: { userId: "u1", authToken: "tok" },
  });

  await provider.rooms();
  const afterRooms = paths.length;
  const mentions = await provider.members("r1", { count: 10, offset: 0 });
  assert.equal(mentions.members[1].isSelf, true);
  assert.ok(!paths.some(p => p.includes("channels.roles")));
  const roster = await provider.members("r1", { count: 10, offset: 0, includeRoles: true });
  assert.deepEqual(roster.members[0].roles, ["owner"]);
  assert.equal(roster.members[0].status, "busy");
  assert.deepEqual(roster.members[1].roles, []);
  // roomType must reuse cached type without re-fetching rooms.get / subscriptions.get.
  assert.equal(paths.slice(afterRooms).filter((p) => p.includes("rooms.get")).length, 0);

  await provider.history("r1", { count: 10 });
  const afterHistory = paths.length;
  await provider.react("r1", "m1", ":thumbsup:", true);
  // verifyRoom must reuse message room ID learned from history without extra chat.getMessage.
  assert.equal(paths.slice(afterHistory).filter((p) => p.includes("chat.getMessage")).length, 0);

  // Cold thread read retries transient 503 and verifies room from thread replies without chat.getMessage.
  // Reading a thread must be strictly read-only (must NOT implicitly call chat.readThread).
  const beforeThread = paths.length;
  const threadPage = await provider.thread("r1", "t-cold", { count: 10 });
  assert.equal(threadPage.messages.length, 1);
  assert.equal(threadPage.messages[0]?.id, "rep1");
  assert.equal(paths.slice(beforeThread).filter((p) => p.includes("chat.getMessage")).length, 0);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(paths.slice(beforeThread).filter((p) => p.includes("chat.readThread")).length, 0);
  // Explicitly marking a single thread read calls chat.readThread without marking the whole room read.
  await provider.read("r1", { threadId: "t-cold" });
  assert.equal(paths.slice(beforeThread).filter((p) => p.includes("chat.readThread")).length, 1);
  await assert.rejects(() => provider.thread("r-other", "t-cold", { count: 10 }), { status: 404 });

  const latest = await provider.thread("r1", "long", { count: 50 });
  assert.equal(latest.messages.length, 50);
  assert.equal(latest.messages.at(-1)?.id, "reply51");
  const older = await provider.thread("r1", "long", { count: 50, cursor: latest.cursor });
  assert.deepEqual(older.messages.map((m: { id: string }) => m.id), ["reply0", "reply1"]);
  assert.equal(older.cursor, null);
  const forward = await provider.thread("r1", "long", { count: 50, offset: 0 });
  assert.equal(forward.cursor, "50");
  assert.equal(forward.messages[0]?.id, "reply0");

  // Threads list uses subscription tunread (not message read-receipt doc.unread), and read() forwards readThreads.
  const threadsBefore = await provider.threads("r1", { count: 10 });
  assert.equal(threadsBefore.messages.find((m) => m.id === "t-unread")?.threadUnread, true);
  assert.equal(threadsBefore.messages.find((m) => m.id === "t-receipt-only")?.threadUnread, false);
  await provider.read("r1", { readThreads: true });
  assert.deepEqual(readBodies, [{ rid: "r1", readThreads: true }]);
  const threadsAfter = await provider.threads("r1", { count: 10 });
  assert.equal(threadsAfter.messages.find((m) => m.id === "t-unread")?.threadUnread, false);

  // Video conference info & join validate room ownership and return safe Jitsi URLs.
  const vcInfo = await provider.videoConferenceInfo("r1", "call-1");
  assert.equal(vcInfo.url, "https://jitsi.bcs.ru/DailyStandup123");
  assert.equal(vcInfo.providerName, "jitsi");
  assert.equal(vcInfo.ended, false);
  assert.equal(vcInfo.users.length, 1);
  const vcJoin = await provider.videoConferenceJoin("r1", "call-1", {});
  assert.equal(vcJoin.url, "https://jitsi.bcs.ru/DailyStandup123?jwt=abc");
  await assert.rejects(() => provider.videoConferenceInfo("r-other", "call-1"), { status: 404 });

  // User info resolves statusText & utcOffset with caching, and openDirectMessage creates/returns DM chatId.
  const beforeUserInfo = paths.length;
  const userInfo = await provider.userInfo("@osipovdv");
  assert.equal(userInfo.name, "Осипов Даниил Викторович");
  assert.equal(userInfo.status, "online");
  assert.equal(userInfo.statusText, "В отпуске до 15.12 🌴");
  assert.equal(userInfo.utcOffset, 3);
  await provider.userInfo("osipovdv");
  assert.equal(paths.slice(beforeUserInfo).filter((p) => p.includes("users.info")).length, 1);
  const dm = await provider.openDirectMessage("osipovdv");
  assert.equal(dm.chatId, "rc-1:dm-osipov");

  // Quoted reply prepends Rocket.Chat permalink prefix for inline chat and thread sends.
  await provider.send("r1", "Got it!", { quoteMessageId: "m1" });
  assert.equal(
    sentMessages[0]?.msg,
    `[ ](http://127.0.0.1:${addr.port}/channel/general?msg=m1) Got it!`,
  );
  assert.equal(sentMessages[0]?.tmid, undefined);
  await provider.send("r1", "Thread reply", { threadId: "t-cold", quoteMessageId: "m1" });
  assert.equal(
    sentMessages[1]?.msg,
    `[ ](http://127.0.0.1:${addr.port}/channel/general?msg=m1) Thread reply`,
  );
  assert.equal(sentMessages[1]?.tmid, "t-cold");

  // Self-only delete throws ApiError(422), not plain Error.
  assert.throws(() => provider.remove("r1", "m1", false), { status: 422 });
  assert.equal(PROVIDER_CAPABILITIES["Rocket.Chat"].deleteForSelf, false);
  assert.equal(PROVIDER_CAPABILITIES.Telegram.deleteForSelf, true);
});

test("normalizeProxyEnv merges NO_PROXY and lowercase no_proxy so session no_proxy cannot shadow service bypasses", () => {
  const env: Record<string, string | undefined> = {
    NO_PROXY: "localhost,127.0.0.1,rc.bcs.ru,.bcs.ru",
    no_proxy: ",,192.168.8.238,localhost",
  };
  const merged = normalizeProxyEnv(env);
  assert.equal(merged, "localhost,127.0.0.1,rc.bcs.ru,.bcs.ru,192.168.8.238");
  assert.equal(env.NO_PROXY, merged);
  assert.equal(env.no_proxy, merged);
});

test("RocketClient retries transient GET failures with Connection: close", async () => {
  const seenConnections: Array<string | undefined> = [];
  let attempt = 0;
  const server = createServer((req, res) => {
    attempt++;
    seenConnections.push(req.headers.connection);
    if (attempt === 1) {
      res.writeHead(503, { "Content-Type": "application/json" }).end(JSON.stringify({ success: false }));
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(
      JSON.stringify({
        success: true,
        message: { _id: "m1", rid: "r1", msg: "ok", ts: "2026-01-01T00:00:00Z", u: { _id: "u1", username: "u" } },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const addr = server.address();
    assert.ok(addr && typeof addr !== "string");
    const client = new RocketClient("http://127.0.0.1:" + addr.port, { userId: "u1", authToken: "tok" });
    const msg = await client.message("m1");
    assert.equal(msg._id, "m1");
    assert.equal(attempt, 2);
    assert.equal(seenConnections[1], "close");
  } finally {
    server.close();
  }
});

test("DDP streamUpdates sends active ping heartbeat and reconnects when pong is missing", async () => {
  let sockets = 0;
  let pingsSeen = 0;
  const events: RocketEvent[] = [];
  const abort = new AbortController();
  const originalWebSocket = globalThis.WebSocket;
  class FakeWebSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = FakeWebSocket.OPEN;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      sockets++;
      queueMicrotask(() => this.onopen?.());
    }
    send(raw: string) {
      const frame = JSON.parse(raw);
      if (frame.msg === "connect") {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ msg: "connected" }) }));
      } else if (frame.msg === "method" && frame.method === "login") {
        queueMicrotask(() =>
          this.onmessage?.({ data: JSON.stringify({ msg: "result", id: "auth", result: { id: "u1" } }) }),
        );
      } else if (frame.msg === "sub") {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ msg: "ready", subs: [frame.id] }) }));
      } else if (frame.msg === "ping") {
        pingsSeen++;
        // Intentionally drop pong on first socket to simulate a half-open TCP connection.
      }
    }
    close() {
      this.readyState = FakeWebSocket.CLOSED;
    }
  }
  (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  try {
    const running = streamUpdates(
      "https://rc.example.test",
      { userId: "u1", authToken: "tok" },
      ["r1"],
      (ev) => {
        events.push(ev);
        if (ev.type === "resync") abort.abort();
      },
      abort.signal,
      undefined,
      { heartbeatMs: 25, pongTimeoutMs: 25 },
    );
    await running;
    assert.ok(pingsSeen >= 1, "expected active client DDP ping");
    assert.ok(sockets >= 2, "expected reconnect after missing pong");
    assert.deepEqual(
      events.map((e) => e.type),
      ["ready", "resync"],
    );
  } finally {
    (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = originalWebSocket;
  }
});

test("rocketMessage maps nested quote screenshot attachments and RocketClient.download proxies them securely", async (t) => {
  const { rocketMessage } = await import("../rocket-provider.mjs");
  const quotedFileId = "f-quoted-1";
  const quotedFileName = "Clipboard - 7 декабря 2026 г. 16:23.png";
  const encodedPath = `/file-upload/${quotedFileId}/${encodeURIComponent(quotedFileName)}`;
  const rawMessage = {
    _id: "m-quote",
    rid: "r1",
    msg: "[ ](https://rc.example.test/group/ops?msg=m-orig) ",
    ts: "2026-12-07T13:25:00.000Z",
    u: { _id: "u2", username: "alice", name: "Alice" },
    attachments: [
      {
        author_name: "p.klinov",
        text: "Сейчас так",
        message_link: "https://rc.example.test/group/ops?msg=m-orig",
        attachments: [
          {
            title: quotedFileName,
            title_link: encodedPath,
            image_url: encodedPath,
            image_type: "image/png",
            image_dimensions: { width: 1200, height: 700 },
          },
        ],
      },
    ],
  };

  const dto = rocketMessage(rawMessage, "u1", "rc-1");
  const nested = dto.raw?.attachments?.[0]?.attachments?.[0];
  const expectedUrl =
    "/api/chats/" +
    encodeURIComponent("rc-1:r1") +
    "/messages/" +
    encodeURIComponent("m-quote") +
    "/attachment?fileId=" +
    encodeURIComponent(quotedFileId);
  assert.equal(nested?.image_url, expectedUrl);
  assert.equal(nested?.title_link, expectedUrl);
  assert.deepEqual(nested?.image_dimensions, { width: 1200, height: 700 });

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/api/v1/chat.getMessage") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: true, message: rawMessage }));
      return;
    }
    if (reqUrl.pathname === encodedPath) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(pngBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address() as { port: number };
  const client = new RocketClient(`http://127.0.0.1:${addr.port}`, {
    userId: "u1",
    authToken: "tok",
  });

  const downloaded = await client.download("r1", "m-quote", quotedFileId);
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get("content-type"), "image/png");
  assert.equal(downloaded.headers.get("cache-control"), "private, max-age=3600");
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), pngBytes);
  await assert.rejects(() => client.download("r1", "m-quote", "unknown-file"), { status: 404 });
});

test("rocketMessage resolves relative message_link, collects top-level quote files, preserves rich attachments, and maps DTO parity fields", async (t) => {
  const { rocketMessage } = await import("../rocket-provider.mjs");
  const topFileId = "f-top-quote-1";
  const topFilePath = `/file-upload/${topFileId}/report.pdf`;
  const rawQuote = {
    _id: "m-top-quote",
    rid: "r1",
    msg: "[ ](https://rc.example.test/group/ops?msg=m-orig) see attached",
    ts: "2026-12-07T13:30:00.000Z",
    editedAt: "2026-12-07T13:35:00.000Z",
    tmid: "t-parent",
    tshow: true,
    unread: true,
    u: { _id: "u2", username: "bob", name: "Bob" },
    reactions: {
      ":thumbsup:": { usernames: ["alice", "bob"] },
      ":eyes:": { usernames: ["bob"] },
    },
    attachments: [
      {
        author_name: "carol",
        message_link: "/group/ops?msg=m-orig",
        title: "report.pdf",
        title_link: topFilePath,
        title_link_download: true,
        type: "file",
        image_url: topFilePath,
      },
    ],
  };

  const dto = rocketMessage(rawQuote, "u1", "rc-1", "https://rc.example.test", "alice");
  const expectedFileUrl =
    "/api/chats/" +
    encodeURIComponent("rc-1:r1") +
    "/messages/" +
    encodeURIComponent("m-top-quote") +
    "/attachment?fileId=" +
    encodeURIComponent(topFileId);
  assert.equal(dto.kind, "text");
  assert.equal(dto.attachment, undefined);
  assert.equal(dto.editedAt, Date.parse("2026-12-07T13:35:00.000Z"));
  assert.deepEqual(dto.myEmoji, [":thumbsup:"]);
  assert.equal(dto.raw.tshow, true);
  assert.equal(dto.raw.unread, true);
  assert.equal(dto.raw.attachments?.[0]?.message_link, "https://rc.example.test/group/ops?msg=m-orig");
  assert.equal(dto.raw.attachments?.[0]?.title_link, expectedFileUrl);
  assert.equal(dto.raw.attachments?.[0]?.image_url, expectedFileUrl);
  assert.equal(dto.raw.attachments?.[0]?.title_link_download, true);
  assert.equal(dto.raw.attachments?.[0]?.type, "file");

  // 3-arg backwards compatibility
  const dto3 = rocketMessage(rawQuote, "u1", "rc-1");
  assert.deepEqual(dto3.myEmoji, []);
  assert.equal(dto3.raw.attachments?.[0]?.message_link, "/group/ops?msg=m-orig");

  // Rich webhook attachment with fields/text is NOT promoted to top-level preview; bare preview IS promoted.
  const richDto = rocketMessage(
    {
      _id: "m-rich",
      rid: "r1",
      msg: "",
      ts: "2026-12-07T13:30:00.000Z",
      u: { _id: "u2", username: "bot" },
      attachments: [
        {
          title: "CI Build",
          title_link: "https://ci.example.test/1",
          text: "Passed",
          fields: [{ title: "Branch", value: "main" }],
        },
      ],
    },
    "u1",
    "rc-1",
  );
  assert.equal(richDto.kind, "text");
  assert.equal(richDto.attachment, undefined);

  const barePreviewDto = rocketMessage(
    {
      _id: "m-bare",
      rid: "r1",
      msg: "",
      ts: "2026-12-07T13:30:00.000Z",
      u: { _id: "u2", username: "bob" },
      attachments: [{ title: "Docs", title_link: "https://docs.example.test" }],
    },
    "u1",
    "rc-1",
  );
  assert.equal(barePreviewDto.kind, "preview");
  assert.equal(barePreviewDto.attachment, "https://docs.example.test");

  // Top-level quote file is downloadable via RocketClient.download
  const pdfBytes = Buffer.from("%PDF-1.4");
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname === "/api/v1/chat.getMessage") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ success: true, message: rawQuote }));
      return;
    }
    if (reqUrl.pathname === topFilePath) {
      res.writeHead(200, { "content-type": "application/pdf" });
      res.end(pdfBytes);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address() as { port: number };
  const client = new RocketClient(`http://127.0.0.1:${addr.port}`, { userId: "u1", authToken: "tok" });
  const downloaded = await client.download("r1", "m-top-quote", topFileId);
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), pdfBytes);
});

test("connectRocket awaits readThread on send/upload, surfaces anchorParent on around(), sets lastMessage.timestamp, and enriches video_conf in pinned/starred/updates", async (t) => {
  let readThreadCompleted = 0;
  let getMessageCalls = 0;
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("Content-Type", "application/json");
    if (url.pathname === "/api/v1/subscriptions.get") {
      res.end(JSON.stringify({ success: true, update: [{ rid: "r1", t: "c", name: "general", unread: 0 }] }));
    } else if (url.pathname === "/api/v1/rooms.get") {
      res.end(
        JSON.stringify({
          success: true,
          update: [
            {
              _id: "r1",
              t: "c",
              name: "general",
              lastMessage: {
                _id: "lm-1",
                rid: "r1",
                msg: "hi",
                ts: "2026-12-07T14:00:00.000Z",
                u: { _id: "u1", username: "alice" },
              },
            },
          ],
        }),
      );
    } else if (url.pathname === "/api/v1/chat.getMessage") {
      getMessageCalls++;
      const msgId = url.searchParams.get("msgId");
      if (msgId === "t1") {
        res.end(
          JSON.stringify({
            success: true,
            message: { _id: "t1", rid: "r1", msg: "root", ts: "2026-12-07T13:00:00.000Z", u: { _id: "u2", username: "bob" } },
          }),
        );
      } else if (msgId === "reply-1") {
        res.end(
          JSON.stringify({
            success: true,
            message: {
              _id: "reply-1",
              rid: "r1",
              tmid: "t1",
              msg: "thread reply",
              ts: "2026-12-07T13:05:00.000Z",
              u: { _id: "u2", username: "bob" },
            },
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            success: true,
            message: { _id: msgId, rid: "r1", msg: "main", ts: "2026-12-07T13:01:00.000Z", u: { _id: "u2", username: "bob" } },
          }),
        );
      }
    } else if (url.pathname === "/api/v1/chat.sendMessage") {
      res.end(
        JSON.stringify({
          success: true,
          message: { _id: "sent-tr", rid: "r1", tmid: "t1", msg: "reply", ts: "2026-12-07T14:01:00.000Z", u: { _id: "u1", username: "alice" } },
        }),
      );
    } else if (url.pathname.startsWith("/api/v1/rooms.media/")) {
      res.end(JSON.stringify({ success: true, file: { _id: "f-up-1" } }));
    } else if (url.pathname.startsWith("/api/v1/rooms.mediaConfirm/")) {
      res.end(
        JSON.stringify({
          success: true,
          message: { _id: "up-tr", rid: "r1", tmid: "t1", msg: "cap", ts: "2026-12-07T14:02:00.000Z", u: { _id: "u1", username: "alice" } },
        }),
      );
    } else if (url.pathname === "/api/v1/chat.readThread") {
      setTimeout(() => {
        readThreadCompleted++;
        res.end(JSON.stringify({ success: true }));
      }, 25);
    } else if (url.pathname === "/api/v1/rooms.history") {
      const aroundId = url.searchParams.get("aroundId");
      if (aroundId === "reply-1") {
        // Thread-only reply is excluded from rooms.history
        res.end(
          JSON.stringify({
            success: true,
            messages: [{ _id: "t1", rid: "r1", msg: "root", ts: "2026-12-07T13:00:00.000Z", u: { _id: "u2", username: "bob" } }],
          }),
        );
      } else {
        res.end(
          JSON.stringify({
            success: true,
            messages: [{ _id: aroundId || "main-1", rid: "r1", msg: "main", ts: "2026-12-07T13:01:00.000Z", u: { _id: "u2", username: "bob" } }],
          }),
        );
      }
    } else if (url.pathname === "/api/v1/chat.getPinnedMessages" || url.pathname === "/api/v1/chat.getStarredMessages") {
      res.end(
        JSON.stringify({
          success: true,
          messages: [
            {
              _id: "vc-msg",
              rid: "r1",
              msg: "Conference call",
              ts: "2026-12-07T13:10:00.000Z",
              u: { _id: "u2", username: "bob" },
              blocks: [{ type: "video_conf", callId: "call-42" }],
            },
          ],
          count: 1,
          offset: 0,
          total: 1,
        }),
      );
    } else if (url.pathname === "/api/v1/video-conference.info") {
      res.end(
        JSON.stringify({
          success: true,
          _id: "call-42",
          rid: "r1",
          providerName: "jitsi",
          title: "Sync",
          status: 1,
          url: "https://jitsi.example.test/Sync42",
          users: [],
        }),
      );
    } else {
      res.writeHead(404).end(JSON.stringify({ success: false }));
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address() as { port: number };
  const provider = await connectRocket({
    id: "rc-1",
    source: "Rocket.Chat",
    name: "alice",
    url: `http://127.0.0.1:${addr.port}`,
    session: { userId: "u1", authToken: "tok" },
  });

  // 1. rooms() includes lastMessage.timestamp
  const rooms = await provider.rooms();
  assert.equal(rooms[0]?.lastMessage?.timestamp, Date.parse("2026-12-07T14:00:00.000Z"));

  // 2. send() and upload() await readThread before resolving
  await provider.send("r1", "reply", { threadId: "t1" });
  assert.equal(readThreadCompleted, 1);
  await provider.upload("r1", new File(["hello"], "note.txt"), "cap", "t1");
  assert.equal(readThreadCompleted, 2);

  // 3. around() surfaces anchorParent for thread replies and omits it for main messages
  const aroundThread = await provider.around("r1", "reply-1", { count: 20 });
  assert.equal(aroundThread.anchorParent, "t1");
  const aroundMain = await provider.around("r1", "main-1", { count: 20 });
  assert.equal(aroundMain.anchorParent, undefined);
  const callsAfterFirstMain = getMessageCalls;
  const aroundMainCached = await provider.around("r1", "main-1", { count: 20 });
  assert.equal(aroundMainCached.anchorParent, undefined);
  assert.equal(getMessageCalls, callsAfterFirstMain);

  // 4. pinned() and starred() enrich video_conf blocks
  const pinned = await provider.pinned("r1", {});
  assert.equal(pinned.messages[0]?.raw?.blocks?.[0]?.info?.url, "https://jitsi.example.test/Sync42");
  const starred = await provider.starred("r1", {});
  assert.equal(starred.messages[0]?.raw?.blocks?.[0]?.info?.url, "https://jitsi.example.test/Sync42");

  // 5. updates() enriches live video_conf messages asynchronously before calling cb
  class FakeVcSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSING = 2;
    static CLOSED = 3;
    readyState = FakeVcSocket.OPEN;
    onopen: (() => void) | null = null;
    onmessage: ((event: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      queueMicrotask(() => this.onopen?.());
    }
    send(raw: string) {
      const frame = JSON.parse(raw) as Record<string, unknown>;
      if (frame.msg === "connect") {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ msg: "connected" }) }));
      } else if (frame.msg === "method" && frame.method === "login") {
        queueMicrotask(() =>
          this.onmessage?.({ data: JSON.stringify({ msg: "result", id: "auth", result: { id: "u1" } }) }),
        );
      } else if (frame.msg === "sub") {
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify({ msg: "ready", subs: [frame.id] }) });
          if (frame.name === "stream-room-messages") {
            queueMicrotask(() =>
              this.onmessage?.({
                data: JSON.stringify({
                  msg: "changed",
                  collection: "stream-room-messages",
                  fields: {
                    eventName: "r1",
                    args: [
                      {
                        _id: "vc-live-1",
                        rid: "r1",
                        msg: "Conference call",
                        ts: "2026-12-07T14:05:00.000Z",
                        u: { _id: "u2", username: "bob" },
                        blocks: [{ type: "video_conf", callId: "call-42" }],
                      },
                    ],
                  },
                }),
              }),
            );
          }
        });
      }
    }
    close() {
      this.readyState = FakeVcSocket.CLOSED;
    }
  }
  t.mock.property(globalThis, "WebSocket", FakeVcSocket as unknown as typeof WebSocket);
  const controller = new AbortController();
  const liveEvent = Promise.withResolvers<any>();
  const running = provider.updates(
    ["r1"],
    (ev: any) => {
      if (ev.type === "message") {
        liveEvent.resolve(ev);
        controller.abort();
      }
    },
    { signal: controller.signal },
  );
  const received = await liveEvent.promise;
  await running;
  assert.equal(received.liveMessages?.[0]?.raw?.blocks?.[0]?.info?.url, "https://jitsi.example.test/Sync42");
});

test("connectRocket rooms() suppresses phantom unread/alert badges when the only unread message was removed (t=rm)", async (t) => {
  const server = createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    res.writeHead(200, { "content-type": "application/json" });
    if (reqUrl.pathname === "/api/v1/rooms.get") {
      res.end(
        JSON.stringify({
          success: true,
          update: [
            {
              _id: "r-removed-only",
              t: "p",
              name: "ops",
              fname: "Ops",
              lastMessage: {
                _id: "m1",
                t: "rm",
                msg: "",
                ts: "2026-12-07T14:57:08.000Z",
                u: { _id: "u2", username: "marina" },
              },
            },
            {
              _id: "r-more-unread",
              t: "p",
              name: "dev",
              fname: "Dev",
              lastMessage: {
                _id: "m2",
                t: "rm",
                msg: "",
                ts: "2026-12-07T14:57:08.000Z",
                u: { _id: "u2", username: "marina" },
              },
            },
          ],
        }),
      );
      return;
    }
    if (reqUrl.pathname === "/api/v1/subscriptions.get") {
      res.end(
        JSON.stringify({
          success: true,
          update: [
            { rid: "r-removed-only", t: "p", name: "ops", unread: 1, alert: true, userMentions: 1 },
            { rid: "r-more-unread", t: "p", name: "dev", unread: 3, alert: true, userMentions: 1 },
          ],
        }),
      );
      return;
    }
    res.end(JSON.stringify({ success: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address() as { port: number };
  const provider = await connectRocket({
    id: "rc-rm",
    name: "me",
    url: `http://127.0.0.1:${addr.port}`,
    session: { userId: "u1", authToken: "tok" },
  });

  const rooms = await provider.rooms();
  const removedOnly = rooms.find((r) => r.id === "r-removed-only");
  const moreUnread = rooms.find((r) => r.id === "r-more-unread");
  assert.equal(removedOnly?.unread, 0);
  assert.equal(removedOnly?.unreadMark, false);
  assert.equal(removedOnly?.unreadMentions, undefined);
  assert.equal(removedOnly?.userMentions, undefined);
  assert.equal(moreUnread?.unread, 3);
  assert.equal(moreUnread?.unreadMark, true);
  assert.equal(moreUnread?.userMentions, 1);
});

test("DDP typing attaches immediately on auth, emits user-activity + legacy typing, survives auxiliary nosub, and resolves canonical username", async (t) => {
  const sent: Array<Record<string, unknown>> = [];
  const authed = Promise.withResolvers<void>();
  class FakeSocket {
    static OPEN = 1;
    static CONNECTING = 0;
    static CLOSED = 3;
    readyState = FakeSocket.OPEN;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() {
      queueMicrotask(() => this.onopen?.());
    }
    send(raw: string) {
      const frame = JSON.parse(raw);
      sent.push(frame);
      if (frame.msg === "connect") {
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ msg: "connected" }) }));
      } else if (frame.msg === "method" && frame.method === "login") {
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify({ msg: "result", id: "auth", result: { id: "u1" } }) });
          authed.resolve();
        });
      } else if (frame.msg === "sub") {
        // Leave "pending-room" unacknowledged so ready never fires; reject user-activity sub on "r1".
        if (frame.name === "stream-notify-room" && frame.params?.[0] === "r1/user-activity") {
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ msg: "nosub", id: frame.id }) }));
        } else if (frame.name === "stream-room-messages" && frame.params?.[0] === "dropped") {
          queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ msg: "nosub", id: frame.id }) }));
        }
      }
    }
    close() {
      this.readyState = FakeSocket.CLOSED;
    }
  }
  t.mock.property(globalThis, "WebSocket", FakeSocket as unknown as typeof WebSocket);

  const server = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url === "/api/v1/me") {
      res.end(JSON.stringify({ success: true, _id: "u1", username: "real.user" }));
      return;
    }
    res.end(JSON.stringify({ success: true }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const addr = server.address() as { port: number };
  const provider = await connectRocket({
    id: "rc-typing",
    name: "user@example.com",
    url: `http://127.0.0.1:${addr.port}`,
    session: { userId: "u1", authToken: "tok" },
  });

  const controller = new AbortController();
  const running = provider.updates(["r1", "dropped", "pending-room"], () => {}, { signal: controller.signal });
  await authed.promise;
  // Wait a tick for nosub frames to process while "pending-room" remains pending.
  await new Promise((r) => setTimeout(r, 15));

  // Main room typing should work even before all subscriptions become ready,
  // survive auxiliary user-activity nosub, resolve canonical username from /me,
  // and emit both user-activity and legacy typing.
  await provider.typing("r1", true);
  // Thread typing emits user-activity with tmid (not legacy typing).
  await provider.typing("r1", true, "thread-1");
  // Room dropped via stream-room-messages nosub is skipped.
  await provider.typing("dropped", true);
  // Newly opened room not in initial subscription list is still allowed.
  await provider.typing("brand-new-dm", true);

  controller.abort();
  await running;

  const typingFrames = sent.filter((f) => f.msg === "method" && f.method === "stream-notify-room");
  assert.deepEqual(
    typingFrames.map((f) => f.params),
    [
      ["r1/user-activity", "real.user", ["user-typing"], {}],
      ["r1/typing", "real.user", true],
      ["r1/user-activity", "real.user", ["user-typing"], { tmid: "thread-1" }],
      ["brand-new-dm/user-activity", "real.user", ["user-typing"], {}],
      ["brand-new-dm/typing", "real.user", true],
    ],
  );
});
