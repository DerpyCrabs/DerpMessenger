import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createApplication } from "../application.mjs";
import { serverConfig } from "../config.mjs";
import { RocketClient } from "./index.ts";

test(
  "HTTP login, peer updates over SSE and MCP send share one local Rocket.Chat session",
  { skip: process.env.ROCKET_INTEGRATION !== "1", timeout: 180_000 },
  async () => {
    const url = "http://127.0.0.1:4287";
    const env = await readFile(new URL("../../local-chat/.env", import.meta.url), "utf8");
    const password = env.match(/^DEMO_PASS=(.+)$/m)?.[1]?.trim();
    assert.ok(password);
    await using cleanup = new AsyncDisposableStack();
    const directory = await mkdtemp(join(tmpdir(), "derp-mcp-contract-"));
    cleanup.defer(() => rm(directory, { recursive: true, force: true }));
    const peer = await RocketClient.login(url, "lev", password);
    cleanup.defer(() => peer.logout());
    const name = "mcp-test-" + randomUUID().slice(0, 8);
    const room = await peer.createRoom("p", name, ["mira"]);
    cleanup.defer(async () => {
      const response = await fetch(url + "/api/v1/groups.delete", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Auth-Token": peer.session.authToken,
          "X-User-Id": peer.session.userId,
        },
        body: JSON.stringify({ roomId: room._id }),
      });
      assert.ok(response.ok, "remove temporary test group");
    });
    const http = createServer();
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    cleanup.defer(async () => {
      const closed = once(http, "close");
      http.close();
      http.closeAllConnections();
      await closed;
    });
    const address = http.address();
    assert.ok(address && typeof address !== "string");
    const origin = "http://127.0.0.1:" + address.port;
    const app = await createApplication({
      ...serverConfig({ DERP_DATA_DIR: directory, DERP_SANDBOX: "1", DERP_PORT: String(address.port) }),
      rocketUrl: url,
      socketPath: join(directory, "mcp.sock"),
    });
    cleanup.defer(() => app.close());
    http.on("request", (req, res) => void app.api(req, res, () => res.writeHead(404).end()));
    async function api(path: string, method = "GET", body?: unknown) {
      const response = await fetch(origin + "/api/" + path, {
        method,
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      assert.ok(response.ok, method + " " + path + " returned " + response.status);
      return response.status === 204 ? null : response.json();
    }
    const account = await api("accounts/rocket/login", "POST", { username: "mira", password });
    cleanup.defer(() => api("accounts/" + encodeURIComponent(account.id), "DELETE"));
    const roomList = await api("chats");
    const chat = roomList.find((r: { name: string }) => r.name === name);
    assert.ok(chat, "temporary chat visible via connected account");
    const abort = new AbortController();
    cleanup.defer(() => abort.abort());
    const events = await fetch(origin + "/api/events", {
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(150_000)]),
    });
    assert.equal(events.status, 200);
    const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader();
    let seen = "";
    async function until(value: string) {
      while (!seen.includes(value)) {
        const timeout = setTimeout(() => abort.abort(new Error("Expected SSE event: "+value)),15_000);
        const chunk = await reader.read().finally(()=>clearTimeout(timeout));
        assert.ok(!chunk.done, "early end of event stream");
        seen += chunk.value;
      }
    }
    await until("workspace");
    const incoming = await peer.send(room._id, "peer to HTTP");
    await until(chat.id);
    const path = "chats/" + encodeURIComponent(chat.id) + "/messages";
    assert.ok((await api(path)).messages.some((m: { id: string }) => m.id === incoming._id));
    const form = new FormData();
    form.set("file", new Blob(["test attachment"], { type: "text/plain" }), "contract.txt");
    const uploadId = randomUUID();
    form.set("uploadId", uploadId);
    const attachments = "chats/" + encodeURIComponent(chat.id) + "/attachments";
    const upload = await fetch(
      origin + "/api/" + attachments,
      { method: "POST", headers: { Origin: origin }, body: form },
    );
    assert.equal(upload.status, 201, "upload through the workspace");
    const uploaded = await upload.json();
    assert.equal((await api(attachments + "/" + uploadId)).result.id, uploaded.id);
    const replay = await fetch(origin + "/api/" + attachments, {
      method: "POST", headers: { Origin: origin }, body: form,
    });
    assert.equal(replay.status, 201);
    assert.equal((await replay.json()).id, uploaded.id, "retry returns the original Rocket.Chat message");
    const files = await api("chats/" + encodeURIComponent(chat.id) + "/search?kind=files");
    assert.ok(files.messages.some((m: {id:string}) => m.id === uploaded.id), "media-only search finds the uploaded document");
    assert.ok(files.messages.every((m: {kind:string}) => m.kind === "file"));
    const downloadUrl =
      origin + "/api/" + path + "/" + encodeURIComponent(uploaded.id) + "/attachment";
    const download = await fetch(downloadUrl);
    assert.equal(download.status, 200);
    assert.equal(await download.text(), "test attachment");
    assert.equal(download.headers.get("set-cookie"), null);
    const wrong = await fetch(downloadUrl + "?fileId=unknown");
    assert.equal(wrong.status, 404);
    const mcp = new Client({ name: "derp-contract", version: "1" });
    await mcp.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fileURLToPath(new URL("../mcp.mjs", import.meta.url))],
        env: { DERP_DATA_DIR: directory },
        stderr: "inherit",
      }),
    );
    cleanup.defer(() => mcp.close());
    const attachmentChunk = await mcp.callTool({name:"read_attachment",arguments:{
      chatId:chat.id, messageId:uploaded.id, offset:5, count:4,
    }});
    assert.ok(!attachmentChunk.isError, JSON.stringify(attachmentChunk.content));
    const slice = JSON.parse((attachmentChunk.content as {text:string}[])[0].text);
    assert.equal(Buffer.from(slice.base64,"base64").toString(), "atta");
    const payload = {
      name: "send_message",
      arguments: { chatId: chat.id, text: "MCP to Rocket.Chat", requestId: randomUUID() },
    };
    for (let retry = 0; retry < 2; retry++) {
      const result = await mcp.callTool(payload);
      if (result.isError)
        assert.fail("MCP send attempt " + retry + ": " + JSON.stringify(result.content));
    }
    const delivered = (await peer.history(room._id)).messages.filter(
      (m) => m.msg === payload.arguments.text,
    );
    assert.equal(delivered.length, 1);
    const roomRoute = "chats/" + encodeURIComponent(chat.id);
    await api(roomRoute + "/unread","POST",{});
    const marked = (await api("chats")).find((c:{id:string})=>c.id===chat.id);
    assert.ok(marked.unread || marked.unreadMark, "explicit unread is visible to workspace clients");
    await api(roomRoute + "/read","POST",{});
    const cleared = (await api("chats")).find((c:{id:string})=>c.id===chat.id);
    assert.ok(!cleared.unread && !cleared.unreadMark);
    const parent = delivered[0]._id;
    const wrongRoom = await mcp.callTool({name:"send_message", arguments:{
      chatId: account.id + ":missing-" + randomUUID(), text:"wrong destination",
      threadId:parent, requestId:randomUUID(),
    }});
    assert.equal(wrongRoom.isError,true);
    assert.match((wrongRoom.content as {text:string}[])[0].text,/Message not found in chat/);
    for (const text of ["first reply", "second reply"]) {
      const result = await mcp.callTool({name:"send_message", arguments:{
        chatId:chat.id, text, threadId:parent, requestId:randomUUID(),
      }});
      assert.ok(!result.isError,JSON.stringify(result.content));
    }
    const replies: string[] = [];
    let cursor: string | null = null;
    do {
      const result = await mcp.callTool({name:"read_thread",arguments:{
        chatId:chat.id, messageId:parent, count:1, ...(cursor && {cursor}),
      }});
      assert.ok(!result.isError,JSON.stringify(result.content));
      const page = JSON.parse((result.content as {text:string}[])[0].text);
      assert.ok(page.messages.every((m:{chatId:string})=>m.chatId===chat.id));
      replies.push(...page.messages.filter((m:{parent:string})=>m.parent===parent).map((m:{text:string})=>m.text));
      assert.ok(!page.cursor || page.cursor!==cursor);
      cursor=page.cursor;
    } while(cursor);
    assert.deepEqual(replies.sort(),["first reply","second reply"]);
    assert.ok((await api(path)).messages.some((m: { id: string }) => m.id === delivered[0]._id));
  },
);
