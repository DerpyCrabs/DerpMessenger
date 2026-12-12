import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStore } from "../store.mjs";
import { apiHandler } from "../http.mjs";
import { createVoiceTranscriber } from "../voice-transcribe.mjs";

function makeTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "derp-transcribe-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("store persists voice transcriptions and cascades on account removal", (t) => {
  const dir = makeTempDir(t);
  const store = createStore(dir);
  t.after(() => store.close());

  store.saveAccount({
    id: "tg-1",
    source: "Telegram",
    name: "Test",
    session: { userId: "1" },
  });
  const chatId = "tg-1:100";

  assert.equal(store.getTranscription(chatId, "42"), null);
  const saved = store.saveTranscription(chatId, "42", {
    text: "Привет, как дела?",
    language: "ru",
    model: "deepdml/faster-whisper-large-v3-turbo-ct2",
  });
  assert.equal(saved.text, "Привет, как дела?");
  assert.equal(saved.language, "ru");

  const loaded = store.getTranscription(chatId, "42");
  assert.equal(loaded?.text, "Привет, как дела?");
  assert.equal(loaded?.language, "ru");

  const batch = store.getTranscriptions(chatId, ["42", "99"]);
  assert.equal(batch.size, 1);
  assert.equal(batch.get("42")?.text, "Привет, как дела?");

  store.removeAccount("tg-1");
  assert.equal(store.getTranscription(chatId, "42"), null);
});

test("createVoiceTranscriber deduplicates concurrent requests and shuts down when idle", async (t) => {
  const dir = makeTempDir(t);
  const mockWorker = join(dir, "mock-worker.py");
  writeFileSync(
    mockWorker,
    `import json, sys, time
sys.stdout.write(json.dumps({"ready": True}) + "\\n")
sys.stdout.flush()
count = 0
for line in sys.stdin:
    req = json.loads(line)
    if req.get("cmd") == "shutdown":
        sys.stdout.write(json.dumps({"id": req["id"], "ok": True}) + "\\n")
        sys.stdout.flush()
        break
    count += 1
    time.sleep(0.05)
    sys.stdout.write(json.dumps({
        "id": req["id"],
        "ok": True,
        "text": f"Привет #{count}",
        "language": "ru",
        "languageProbability": 0.99,
        "duration": 1.2,
        "model": "mock-whisper",
        "device": "cpu",
    }) + "\\n")
    sys.stdout.flush()
`,
    "utf8",
  );

  const transcriber = createVoiceTranscriber({
    directory: dir,
    pythonBin: "python3",
    workerPath: mockWorker,
    idleTimeoutMs: 150,
    requestTimeoutMs: 5000,
  });
  t.after(() => transcriber.close());

  const makeStream = () =>
    new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([0x4f, 0x67, 0x67, 0x53]));
        controller.close();
      },
    });

  // Two concurrent requests for the same key should deduplicate to a single worker invocation.
  const [a, b] = await Promise.all([
    transcriber.transcribeStream({ key: "tg-1:100:5", body: makeStream(), contentType: "audio/ogg" }),
    transcriber.transcribeStream({ key: "tg-1:100:5", body: makeStream(), contentType: "audio/ogg" }),
  ]);
  assert.equal(a.text, "Привет #1");
  assert.equal(b.text, "Привет #1");
  assert.equal(a.language, "ru");

  // Wait for idle shutdown, then verify worker respawns cleanly on next request (count resets to 1).
  await new Promise((r) => setTimeout(r, 300));
  const c = await transcriber.transcribeStream({
    key: "tg-1:100:6",
    body: makeStream(),
    contentType: "audio/ogg",
  });
  assert.equal(c.text, "Привет #1");
});

test("POST /api/chats/:chatId/messages/:mid/transcribe transcribes and caches in SQLite", async (t) => {
  const dir = makeTempDir(t);
  const store = createStore(dir);
  t.after(() => store.close());

  store.saveAccount({
    id: "tg-1",
    source: "Telegram",
    name: "Test",
    session: { userId: "1" },
  });

  let downloads = 0;
  let transcriptions = 0;
  const ws = {
    store,
    chat: async (chatId, action, mid) => {
      if (action === "download") {
        downloads += 1;
        return new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), {
          status: 200,
          headers: { "content-type": "audio/ogg" },
        });
      }
      throw new Error(`Unexpected action ${action} for ${chatId}:${mid}`);
    },
  };
  const voiceTranscriber = {
    transcribeStream: async ({ language }) => {
      transcriptions += 1;
      return {
        text: language === "en" ? "Hello world" : "Тестовое голосовое сообщение",
        language: language || "ru",
        duration: 2.5,
        model: "deepdml/faster-whisper-large-v3-turbo-ct2",
        device: "cuda",
      };
    },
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
  handle = apiHandler(ws, { origin: root, telegram: { configured: false }, voiceTranscriber });

  const postTranscribe = (body) =>
    fetch(`${root}/api/chats/${encodeURIComponent("tg-1:555")}/messages/77/transcribe`, {
      method: "POST",
      headers: { Origin: root, "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    });

  // 1st call: downloads + transcribes + caches
  const r1 = await postTranscribe({});
  assert.equal(r1.status, 200);
  const j1 = await r1.json();
  assert.equal(j1.text, "Тестовое голосовое сообщение");
  assert.equal(j1.language, "ru");
  assert.equal(j1.cached, false);
  assert.equal(downloads, 1);
  assert.equal(transcriptions, 1);

  // 2nd call: served from SQLite cache
  const r2 = await postTranscribe({});
  assert.equal(r2.status, 200);
  const j2 = await r2.json();
  assert.equal(j2.text, "Тестовое голосовое сообщение");
  assert.equal(j2.cached, true);
  assert.equal(downloads, 1);
  assert.equal(transcriptions, 1);

  // 3rd call with force: true re-transcribes
  const r3 = await postTranscribe({ force: true, language: "en" });
  assert.equal(r3.status, 200);
  const j3 = await r3.json();
  assert.equal(j3.text, "Hello world");
  assert.equal(j3.language, "en");
  assert.equal(j3.cached, false);
  assert.equal(downloads, 2);
  assert.equal(transcriptions, 2);
});

test("draft dictation accepts only one audio file and never calls a chat provider", async t => {
  let calls = 0;
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const origin = "http://127.0.0.1:" + server.address().port;
  const voiceTranscriber = {
    async transcribeStream({ key, body, contentType }) {
      calls++;
      assert.equal(key, undefined);
      assert.equal(contentType, "audio/wav");
      assert.equal(await new Response(body).text(), "sample");
      return { text: "Черновик", language: "ru" };
    },
  };
  const handler = apiHandler({ chat: assert.fail }, { origin, voiceTranscriber });
  server.on("request", (req, res) => void handler(req, res, assert.fail));
  const post = (...types) => {
    const body = new FormData();
    for (const type of types) body.append("file", new Blob(["sample"], { type }), "voice.wav");
    return fetch(origin + "/api/voice/transcribe", { method: "POST", headers: { Origin: origin }, body });
  };
  assert.equal((await post("text/plain")).status, 400);
  assert.equal((await post("audio/wav", "audio/wav")).status, 400);
  assert.deepEqual(await (await post("audio/wav")).json(), { text: "Черновик" });
  assert.equal(calls, 1);
});
