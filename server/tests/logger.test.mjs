import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLogger, sanitizeValue } from "../logger.mjs";
import { createApplication } from "../application.mjs";
import { socketApi } from "../mcp.mjs";

function makeTempDir(prefix = "derp-log-test-") {
  return mkdtempSync(join(tmpdir(), prefix));
}

test("logger writes structured NDJSON, respects levels, and redacts secrets", () => {
  const dir = makeTempDir();
  try {
    const logger = createLogger({
      directory: dir,
      level: "info",
      maxFileBytes: 1024 * 1024,
      maxFiles: 3,
      mirrorStdout: false,
    });
    const httpLog = logger.child("http", { origin: "web" });

    httpLog.debug("ignored.debug", { foo: "bar" });
    httpLog.info("login.attempt", {
      username: "alice",
      author: "Daria Belik",
      password: "super-secret-password",
      nested: {
        apiKey: "sk-12345",
        authToken: "tok-999",
        authorization: "Bearer xyz",
        base64: "YWJjZA==",
        ok: "visible",
      },
      longText: "x".repeat(600),
    });

    const err = Object.assign(new Error("Upstream boom"), {
      code: "ECONNRESET",
      status: 503,
      retryAt: 1700000000000,
    });
    httpLog.error("request.failed", { error: err });
    logger.close();

    const file = join(dir, "derpmessenger.log");
    const mode = statSync(file).mode & 0o777;
    assert.equal(mode, 0o600);

    const lines = readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    assert.equal(lines.length, 2);
    assert.equal(lines[0].level, "info");
    assert.equal(lines[0].area, "http");
    assert.equal(lines[0].event, "login.attempt");
    assert.equal(lines[0].origin, "web");
    assert.equal(lines[0].username, "alice");
    assert.equal(lines[0].author, "Daria Belik");
    assert.equal(lines[0].password, "[REDACTED]");
    assert.equal(lines[0].nested.apiKey, "[REDACTED]");
    assert.equal(lines[0].nested.authToken, "[REDACTED]");
    assert.equal(lines[0].nested.authorization, "[REDACTED]");
    assert.equal(lines[0].nested.base64, "[REDACTED]");
    assert.equal(lines[0].nested.ok, "visible");
    assert.match(lines[0].longText, /\.\.\. \[600 chars\]$/);

    assert.equal(lines[1].level, "error");
    assert.equal(lines[1].error.code, "ECONNRESET");
    assert.equal(lines[1].error.status, 503);
    assert.equal(lines[1].error.retryAt, 1700000000000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("sanitizeValue handles circular references safely", () => {
  const obj = { name: "loop" };
  obj.self = obj;
  const cleaned = sanitizeValue(obj);
  assert.equal(cleaned.name, "loop");
  assert.equal(cleaned.self, "[Circular]");
});

test("logger rotates files at maxFileBytes and prunes beyond maxFiles", () => {
  const dir = makeTempDir();
  try {
    const logger = createLogger({
      directory: dir,
      level: "debug",
      maxFileBytes: 1024,
      maxFiles: 3,
      mirrorStdout: false,
    });
    for (let i = 0; i < 60; i++) {
      logger.info("test", "entry", { seq: i, payload: "a".repeat(120) });
    }
    logger.close();

    const files = readdirSync(dir).sort();
    assert.ok(files.includes("derpmessenger.log"));
    assert.ok(files.includes("derpmessenger.log.1"));
    assert.ok(files.includes("derpmessenger.log.2"));
    assert.ok(files.includes("derpmessenger.log.3"));
    assert.ok(!files.includes("derpmessenger.log.4"), "must prune rotations beyond maxFiles");

    for (const f of files) {
      const size = statSync(join(dir, f)).size;
      assert.ok(size <= 1500, `rotated file ${f} should stay bounded (got ${size} bytes)`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("MCP socket requests are attributed in structured logs and read actions never mark read", async () => {
  const dir = makeTempDir();
  const readCalls = [];
  const fakeProvider = {
    rooms: async () => [{ id: "r1", name: "Daria", type: "Direct message", unread: 1 }],
    history: async () => ({ messages: [{ id: "m1", author: "Daria", text: "Hi", timestamp: 1 }], cursor: null }),
    thread: async () => ({ messages: [{ id: "m2", author: "Daria", text: "Reply", timestamp: 2 }], cursor: null }),
    read: async (id, opts) => {
      readCalls.push({ id, opts });
    },
    close: async () => {},
  };

  const app = await createApplication(
    {
      directory: dir,
      logDir: join(dir, "logs"),
      logLevel: "debug",
      logMaxBytes: 1024 * 1024,
      logMaxFiles: 2,
      port: 0,
      origin: "http://127.0.0.1:4299",
      socketPath: join(dir, "mcp.sock"),
      maxUploadBytes: 1024 * 1024,
    },
    {
      connect: async () => fakeProvider,
    },
  );

  try {
    app.workspace.store.saveAccount({
      id: "rc-test",
      source: "Rocket.Chat",
      name: "me",
      url: "https://rc.example",
      session: { userId: "u1", authToken: "secret-tok" },
    });

    const call = socketApi(app.config.socketPath);
    const chatId = "rc-test:r1";
    const chatPath = "/api/chats/" + encodeURIComponent(chatId);

    // Simulate MCP read_messages & read_thread calls
    const historyRes = await call("GET", chatPath + "/messages?count=10");
    assert.equal(historyRes.messages.length, 1);
    const threadRes = await call("GET", chatPath + "/messages/m1/thread?count=10");
    assert.equal(threadRes.messages.length, 1);
    assert.equal(readCalls.length, 0, "GET history and GET thread must never trigger mark-read");

    // Explicit POST /read with threadId
    await call("POST", chatPath + "/read", { threadId: "m1" });
    assert.deepEqual(readCalls, [{ id: "r1", opts: { threadId: "m1" } }]);

    await app.close();

    const logContent = readFileSync(join(dir, "logs", "derpmessenger.log"), "utf8");
    assert.ok(!logContent.includes("secret-tok"), "tokens must never leak into logs");

    const entries = logContent
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    const httpReqs = entries.filter((e) => e.area === "http" && e.event === "request");
    assert.ok(httpReqs.some((e) => e.origin === "mcp" && e.method === "GET" && e.chatId === chatId));
    const readReq = httpReqs.find(
      (e) => e.origin === "mcp" && e.method === "POST" && e.path.endsWith("/read"),
    );
    assert.ok(readReq, "POST /read should be logged with mcp origin");
    assert.deepEqual(readReq.details, { threadId: "m1" });
  } finally {
    await app.close().catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});
