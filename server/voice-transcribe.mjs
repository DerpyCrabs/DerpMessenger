import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync } from "node:fs";
import { readdir, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { ApiError } from "./store.mjs";
import { noopLogger } from "./logger.mjs";

const REPO_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_WORKER_PATH = fileURLToPath(new URL("./voice-transcribe-worker.py", import.meta.url));

export function resolveTranscribePython({ directory, pythonBin, env = process.env } = {}) {
  if (pythonBin) return pythonBin;
  if (env.DERP_TRANSCRIBE_PYTHON) return env.DERP_TRANSCRIBE_PYTHON;
  const repoVenv = join(REPO_ROOT, ".venv-asr", "bin", "python");
  if (existsSync(repoVenv)) return repoVenv;
  if (directory) {
    const dataVenv = join(directory, "asr-venv", "bin", "python");
    if (existsSync(dataVenv)) return dataVenv;
  }
  return "python3";
}

function extensionFromContentType(contentType) {
  const mime = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (mime === "audio/ogg" || mime === "application/ogg") return ".ogg";
  if (mime === "audio/mpeg" || mime === "audio/mp3") return ".mp3";
  if (mime === "audio/mp4" || mime === "audio/m4a" || mime === "audio/aac") return ".m4a";
  if (mime === "audio/wav" || mime === "audio/x-wav") return ".wav";
  if (mime === "audio/webm") return ".webm";
  if (mime === "video/mp4") return ".mp4";
  return ".ogg";
}

export function createVoiceTranscriber({
  directory,
  pythonBin,
  workerPath = DEFAULT_WORKER_PATH,
  idleTimeoutMs = Number(process.env.DERP_TRANSCRIBE_IDLE_MS ?? 5 * 60 * 1000),
  requestTimeoutMs = Number(process.env.DERP_TRANSCRIBE_TIMEOUT_MS ?? 120 * 1000),
  logger,
} = {}) {
  const log = (logger ?? noopLogger()).child("transcribe");
  const tmpDir = join(directory, "voice-transcribe-tmp");
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  void readdir(tmpDir)
    .then((names) => Promise.allSettled(names.map((name) => unlink(join(tmpDir, name)))))
    .catch(() => {});

  let worker = null;
  let workerReady = null;
  let idleTimer = null;
  let closed = false;
  let nextReqId = 1;
  let queueTail = Promise.resolve();
  const inFlightByKey = new Map();
  const pendingRequests = new Map();

  function clearIdleTimer() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function scheduleIdleShutdown() {
    clearIdleTimer();
    if (!worker || closed || !Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
    if (pendingRequests.size > 0) return;
    idleTimer = setTimeout(() => {
      if (pendingRequests.size === 0 && worker) {
        log.info("transcribe.worker_idle_stop");
        void stopWorker();
      }
    }, idleTimeoutMs);
    idleTimer.unref?.();
  }

  function failAllPending(error) {
    for (const [id, entry] of pendingRequests) {
      clearTimeout(entry.timer);
      entry.reject(error);
      pendingRequests.delete(id);
    }
  }

  async function stopWorker() {
    clearIdleTimer();
    const current = worker;
    worker = null;
    workerReady = null;
    if (!current) return;
    try {
      if (!current.killed && current.stdin.writable) {
        current.stdin.write(JSON.stringify({ id: "shutdown", cmd: "shutdown" }) + "\n");
        current.stdin.end();
      }
    } catch {}
    await new Promise((done) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        done();
      };
      const killTimer = setTimeout(() => {
        try {
          current.kill("SIGKILL");
        } catch {}
        finish();
      }, 3000);
      killTimer.unref?.();
      current.once("close", finish);
      if (current.exitCode !== null || current.signalCode !== null) finish();
    });
  }

  function ensureWorker() {
    if (closed) throw new ApiError(503, "Voice transcriber is shut down");
    if (worker && workerReady) return workerReady;

    const bin = resolveTranscribePython({ directory, pythonBin });
    const startedAt = Date.now();
    log.info("transcribe.worker_start", { python: bin, workerPath });

    const child = spawn(bin, [workerPath], {
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    worker = child;

    let stderrTail = "";
    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      stderrTail = (stderrTail + text).slice(-2048);
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) log.debug("transcribe.worker_stderr", { message: trimmed });
      }
    });

    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    let resolveReady;
    let rejectReady;
    let isReady = false;

    const readyPromise = new Promise((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    workerReady = readyPromise;

    const readyTimer = setTimeout(() => {
      if (!isReady) {
        const err = new ApiError(503, "Voice transcription worker timed out starting");
        rejectReady(err);
        try {
          child.kill("SIGKILL");
        } catch {}
      }
    }, 30_000);
    readyTimer.unref?.();

    rl.on("line", (line) => {
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!isReady && msg.ready) {
        isReady = true;
        clearTimeout(readyTimer);
        log.info("transcribe.worker_ready", { ms: Date.now() - startedAt });
        resolveReady(child);
        return;
      }
      if (msg.id && pendingRequests.has(msg.id)) {
        const entry = pendingRequests.get(msg.id);
        pendingRequests.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg);
        else entry.reject(new ApiError(502, msg.error || "Voice transcription failed"));
        scheduleIdleShutdown();
      }
    });

    child.on("error", (err) => {
      clearTimeout(readyTimer);
      const apiErr = new ApiError(
        503,
        `Voice transcription worker failed to start (${bin}): ${err.message}`,
      );
      if (!isReady) rejectReady(apiErr);
      if (worker === child) {
        worker = null;
        workerReady = null;
      }
      failAllPending(apiErr);
    });

    child.on("close", (code, signal) => {
      clearTimeout(readyTimer);
      rl.close();
      const detail = stderrTail.trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 240);
      const apiErr = new ApiError(
        503,
        `Voice transcription worker exited (${code ?? signal})${detail ? ": " + detail : ""}`,
      );
      if (!isReady) rejectReady(apiErr);
      if (worker === child) {
        worker = null;
        workerReady = null;
      }
      failAllPending(apiErr);
    });

    return readyPromise;
  }

  function sendRequest(payload) {
    return new Promise((resolveReq, rejectReq) => {
      const run = async () => {
        clearIdleTimer();
        const child = await ensureWorker();
        if (closed || worker !== child || !child.stdin.writable) {
          throw new ApiError(503, "Voice transcription worker unavailable");
        }
        const id = String(nextReqId++);
        return await new Promise((res, rej) => {
          const timer = setTimeout(() => {
            pendingRequests.delete(id);
            rej(new ApiError(504, "Voice transcription timed out"));
            void stopWorker();
          }, requestTimeoutMs);
          timer.unref?.();
          pendingRequests.set(id, { resolve: res, reject: rej, timer });
          child.stdin.write(JSON.stringify({ ...payload, id }) + "\n", (err) => {
            if (err) {
              clearTimeout(timer);
              pendingRequests.delete(id);
              rej(new ApiError(502, `Failed to send transcription request: ${err.message}`));
            }
          });
        });
      };

      const next = queueTail.then(run, run);
      queueTail = next.catch(() => {});
      next.then(resolveReq, rejectReq);
    });
  }

  async function transcribeFile({ key, filePath, language } = {}) {
    if (!filePath) throw new ApiError(400, "Missing audio file path");
    const dedupeKey = key ? `${key}\0${language || ""}` : null;
    if (dedupeKey && inFlightByKey.has(dedupeKey)) {
      return await inFlightByKey.get(dedupeKey);
    }
    const promise = (async () => {
      const startedAt = Date.now();
      const result = await sendRequest({
        audioPath: filePath,
        ...(language ? { language } : {}),
      });
      log.info("transcribe.done", {
        key,
        language: result.language,
        duration: result.duration,
        model: result.model,
        device: result.device,
        ms: Date.now() - startedAt,
      });
      return {
        text: String(result.text ?? ""),
        language: String(result.language ?? ""),
        languageProbability: result.languageProbability ?? 0,
        duration: result.duration ?? 0,
        model: String(result.model ?? ""),
        device: String(result.device ?? ""),
      };
    })();
    if (dedupeKey) {
      inFlightByKey.set(dedupeKey, promise);
      promise.finally(() => {
        if (inFlightByKey.get(dedupeKey) === promise) inFlightByKey.delete(dedupeKey);
      });
    }
    return await promise;
  }

  async function transcribeStream({ key, body, contentType, language } = {}) {
    const dedupeKey = key ? `${key}\0${language || ""}` : null;
    if (dedupeKey && inFlightByKey.has(dedupeKey)) {
      return await inFlightByKey.get(dedupeKey);
    }
    const promise = (async () => {
      const ext = extensionFromContentType(contentType);
      const tmpPath = join(tmpDir, `${randomUUID()}${ext}`);
      try {
        if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
          await writeFile(tmpPath, body, { mode: 0o600 });
        } else if (body && typeof body.getReader === "function") {
          await pipeline(Readable.fromWeb(body), createWriteStream(tmpPath, { mode: 0o600 }));
        } else if (body && typeof body.pipe === "function") {
          await pipeline(body, createWriteStream(tmpPath, { mode: 0o600 }));
        } else {
          throw new ApiError(502, "Voice attachment stream is empty");
        }
        return await transcribeFile({ key: undefined, filePath: tmpPath, language });
      } finally {
        void unlink(tmpPath).catch(() => {});
      }
    })();
    if (dedupeKey) {
      inFlightByKey.set(dedupeKey, promise);
      promise.finally(() => {
        if (inFlightByKey.get(dedupeKey) === promise) inFlightByKey.delete(dedupeKey);
      });
    }
    return await promise;
  }

  return {
    transcribeFile,
    transcribeStream,
    async close() {
      closed = true;
      await stopWorker();
      failAllPending(new ApiError(503, "Voice transcriber closed"));
    },
  };
}
