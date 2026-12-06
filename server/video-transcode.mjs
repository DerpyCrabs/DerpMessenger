import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createReadStream, createWriteStream, mkdirSync, openSync, read as fsRead, closeSync } from "node:fs";
import { readdir, rename, stat, unlink, utimes } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { ApiError } from "./store.mjs";
import { noopLogger } from "./logger.mjs";

const PROXY_ENV_KEYS = [
  "http_proxy",
  "https_proxy",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "all_proxy",
  "ALL_PROXY",
];

function cleanChildEnv() {
  const env = { ...process.env };
  for (const key of PROXY_ENV_KEYS) delete env[key];
  return env;
}

const SAFE_VIDEO_HEADERS = {
  "Content-Type": "video/mp4",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "sandbox; default-src 'none'",
  "Cross-Origin-Resource-Policy": "same-origin",
};

function hasCompleteMoov(buf) {
  let off = 0;
  while (off + 8 <= buf.length) {
    const size = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    if (size < 8) return true; // malformed or 64-bit box; stop buffering
    if (off + size > buf.length) return false;
    if (type === "moov") return true;
    off += size;
  }
  return false;
}

export function patchFragmentedMp4Duration(buf, durationSeconds) {
  if (!Buffer.isBuffer(buf) || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return buf;
  }
  let off = 0;
  let moovOff = -1;
  let moovSize = 0;
  while (off + 8 <= buf.length) {
    const size = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    if (size < 8 || off + size > buf.length) break;
    if (type === "moov") {
      moovOff = off;
      moovSize = size;
      break;
    }
    off += size;
  }
  if (moovOff < 0) return buf;

  const out = Buffer.from(buf);
  const moovEnd = moovOff + moovSize;
  let mvhdTimescale = 1000;
  let mvexOff = -1;
  let mvexSize = 0;

  // Pass 1: locate mvhd (to get timescale & patch duration) and mvex
  let pos = moovOff + 8;
  while (pos + 8 <= moovEnd) {
    const size = out.readUInt32BE(pos);
    const type = out.toString("ascii", pos + 4, pos + 8);
    if (size < 8 || pos + size > moovEnd) break;
    if (type === "mvhd") {
      const ver = out[pos + 8];
      if (ver === 0 && size >= 28) {
        mvhdTimescale = out.readUInt32BE(pos + 20) || 1000;
        const ticks = Math.min(0xffffffff, Math.round(durationSeconds * mvhdTimescale));
        out.writeUInt32BE(ticks, pos + 24);
      } else if (ver === 1 && size >= 40) {
        mvhdTimescale = out.readUInt32BE(pos + 28) || 1000;
        const ticks = BigInt(Math.round(durationSeconds * mvhdTimescale));
        out.writeBigUInt64BE(ticks, pos + 32);
      }
    } else if (type === "mvex") {
      mvexOff = pos;
      mvexSize = size;
    }
    pos += size;
  }

  // Pass 2: patch tkhd and mdia->mdhd durations inside every trak so players & demuxers
  // immediately report the true total duration from the initial empty_moov header.
  pos = moovOff + 8;
  while (pos + 8 <= moovEnd) {
    const size = out.readUInt32BE(pos);
    const type = out.toString("ascii", pos + 4, pos + 8);
    if (size < 8 || pos + size > moovEnd) break;
    if (type === "trak") {
      let tPos = pos + 8;
      const trakEnd = pos + size;
      while (tPos + 8 <= trakEnd) {
        const tSize = out.readUInt32BE(tPos);
        const tType = out.toString("ascii", tPos + 4, tPos + 8);
        if (tSize < 8 || tPos + tSize > trakEnd) break;
        if (tType === "tkhd") {
          const ver = out[tPos + 8];
          if (ver === 0 && tSize >= 32) {
            const ticks = Math.min(0xffffffff, Math.round(durationSeconds * mvhdTimescale));
            out.writeUInt32BE(ticks, tPos + 28);
          } else if (ver === 1 && tSize >= 44) {
            const ticks = BigInt(Math.round(durationSeconds * mvhdTimescale));
            out.writeBigUInt64BE(ticks, tPos + 36);
          }
        } else if (tType === "mdia") {
          let mPos = tPos + 8;
          const mdiaEnd = tPos + tSize;
          while (mPos + 8 <= mdiaEnd) {
            const mSize = out.readUInt32BE(mPos);
            const mType = out.toString("ascii", mPos + 4, mPos + 8);
            if (mSize < 8 || mPos + mSize > mdiaEnd) break;
            if (mType === "mdhd") {
              const ver = out[mPos + 8];
              if (ver === 0 && mSize >= 28) {
                const mdTs = out.readUInt32BE(mPos + 20) || 1000;
                const ticks = Math.min(0xffffffff, Math.round(durationSeconds * mdTs));
                out.writeUInt32BE(ticks, mPos + 24);
              } else if (ver === 1 && mSize >= 40) {
                const mdTs = out.readUInt32BE(mPos + 28) || 1000;
                const ticks = BigInt(Math.round(durationSeconds * mdTs));
                out.writeBigUInt64BE(ticks, mPos + 32);
              }
            }
            mPos += mSize;
          }
        }
        tPos += tSize;
      }
    }
    pos += size;
  }

  if (mvexOff < 0) return out;

  // Check if mvex already has a mehd box; if so update in-place, else insert a new one.
  let mvPos = mvexOff + 8;
  const mvexEnd = mvexOff + mvexSize;
  const rawTicks = Math.round(durationSeconds * mvhdTimescale);
  while (mvPos + 8 <= mvexEnd) {
    const mvSize = out.readUInt32BE(mvPos);
    const mvType = out.toString("ascii", mvPos + 4, mvPos + 8);
    if (mvSize < 8 || mvPos + mvSize > mvexEnd) break;
    if (mvType === "mehd") {
      const ver = out[mvPos + 8];
      if (ver === 0 && mvSize >= 16) {
        out.writeUInt32BE(Math.min(0xffffffff, rawTicks), mvPos + 12);
      } else if (ver === 1 && mvSize >= 20) {
        out.writeBigUInt64BE(BigInt(rawTicks), mvPos + 12);
      }
      return out;
    }
    mvPos += mvSize;
  }

  const use64 = rawTicks > 0xffffffff;
  const mehd = Buffer.alloc(use64 ? 20 : 16);
  mehd.writeUInt32BE(mehd.length, 0);
  mehd.write("mehd", 4, "ascii");
  mehd[8] = use64 ? 1 : 0;
  if (use64) {
    mehd.writeBigUInt64BE(BigInt(rawTicks), 12);
  } else {
    mehd.writeUInt32BE(rawTicks, 12);
  }

  // Prefer reclaiming bytes from a trailing udta/free box inside moov so total moov size
  // stays unchanged and absolute moof_offset values in trailing mfra/tfra stay 100% valid.
  let reclaimOff = -1;
  let reclaimSize = 0;
  pos = moovOff + 8;
  while (pos + 8 <= moovEnd) {
    const size = out.readUInt32BE(pos);
    const type = out.toString("ascii", pos + 4, pos + 8);
    if (size < 8 || pos + size > moovEnd) break;
    if ((type === "udta" || type === "free") && size >= mehd.length + 8 && pos >= mvexEnd) {
      reclaimOff = pos;
      reclaimSize = size;
      break;
    }
    pos += size;
  }

  const insertAt = mvexOff + 8;
  if (reclaimOff >= 0) {
    const newFreeSize = reclaimSize - mehd.length;
    const freeBox = Buffer.alloc(newFreeSize);
    freeBox.writeUInt32BE(newFreeSize, 0);
    freeBox.write("free", 4, "ascii");
    out.writeUInt32BE(mvexSize + mehd.length, mvexOff);
    // moov size stays identical (+mehd.length - mehd.length = 0)
    return Buffer.concat([
      out.subarray(0, insertAt),
      mehd,
      out.subarray(insertAt, reclaimOff),
      freeBox,
      out.subarray(reclaimOff + reclaimSize),
    ]);
  }

  out.writeUInt32BE(moovSize + mehd.length, moovOff);
  out.writeUInt32BE(mvexSize + mehd.length, mvexOff);
  return Buffer.concat([out.subarray(0, insertAt), mehd, out.subarray(insertAt)]);
}

export function createVideoTranscoder({
  directory,
  maxCacheBytes = 512 * 1024 * 1024,
  maxConcurrent = 2,
  idleAbortMs = 5000,
  ffmpegBin = "ffmpeg",
  logger,
} = {}) {
  const log = (logger ?? noopLogger()).child("transcode");
  const cacheDir = join(directory, "video-cache");
  mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
  // Remove any leftover .part / .faststart.tmp files from a previous crash/restart
  void readdir(cacheDir)
    .then((names) =>
      Promise.allSettled(
        names
          .filter((name) => name.endsWith(".part") || name.endsWith(".faststart.tmp"))
          .map((name) => unlink(join(cacheDir, name))),
      ),
    )
    .catch(() => {});
  const activeJobs = new Map();
  const activeSeeks = new Map();
  let closed = false;

  function remuxFaststart(inputPath, outputPath) {
    return new Promise((resolve, reject) => {
      const proc = spawn(
        ffmpegBin,
        [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-i",
          inputPath,
          "-c",
          "copy",
          "-movflags",
          "+faststart",
          outputPath,
        ],
        { env: cleanChildEnv(), stdio: ["ignore", "ignore", "pipe"] },
      );
      let errText = "";
      proc.stderr.on("data", (d) => {
        if (errText.length < 1024) errText += d.toString("utf8");
      });
      proc.on("error", reject);
      proc.on("close", (code) => {
        if (code === 0) resolve();
        else reject(new Error(`faststart remux exited ${code}${errText ? ": " + errText.trim() : ""}`));
      });
    });
  }

  async function pruneCache() {
    try {
      const names = await readdir(cacheDir);
      const entries = [];
      let total = 0;
      for (const name of names) {
        if (!name.endsWith(".mp4")) continue;
        const fullPath = join(cacheDir, name);
        try {
          const info = await stat(fullPath);
          if (!info.isFile()) continue;
          total += info.size;
          entries.push({ path: fullPath, size: info.size, mtimeMs: info.mtimeMs });
        } catch {}
      }
      if (total <= maxCacheBytes) return;
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
      for (const entry of entries) {
        if (total <= maxCacheBytes * 0.85) break;
        await unlink(entry.path).catch(() => {});
        total -= entry.size;
      }
    } catch {}
  }

  async function serveCachedFile(filePath, fileSize, rangeHeader, res) {
    const now = new Date();
    void utimes(filePath, now, now).catch(() => {});
    if (!rangeHeader) {
      res.writeHead(200, {
        ...SAFE_VIDEO_HEADERS,
        "X-Derp-Transcode": "cached",
        "Accept-Ranges": "bytes",
        "Content-Length": String(fileSize),
        "Cache-Control": "private, max-age=3600",
      });
      await pipeline(createReadStream(filePath), res);
      return;
    }
    const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
    const start = m?.[1] ? Number(m[1]) : Math.max(0, fileSize - Number(m?.[2]));
    const end = m?.[1] && m?.[2] ? Math.min(Number(m[2]), fileSize - 1) : fileSize - 1;
    if (
      !m ||
      !(m[1] || m[2]) ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start > end ||
      start >= fileSize
    ) {
      res.writeHead(416, {
        ...SAFE_VIDEO_HEADERS,
        "X-Derp-Transcode": "cached",
        "Content-Range": `bytes */${fileSize}`,
      });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...SAFE_VIDEO_HEADERS,
      "X-Derp-Transcode": "cached",
      "Accept-Ranges": "bytes",
      "Content-Range": `bytes ${start}-${end}/${fileSize}`,
      "Content-Length": String(end - start + 1),
      "Cache-Control": "private, max-age=3600",
    });
    await pipeline(createReadStream(filePath, { start, end }), res);
  }

  function startJob(hash, sourceUrl, finalPath, durationSeconds = 0) {
    if (activeJobs.size >= maxConcurrent) {
      throw new ApiError(503, "Video transcoder is busy");
    }
    const partPath = join(cacheDir, `${hash}.${randomUUID()}.part`);
    const startedAt = Date.now();
    const events = new EventEmitter();
    events.setMaxListeners(0);

    const args = [
      "-hide_banner",
      "-nostats",
      "-loglevel",
      "info",
      "-reconnect",
      "1",
      "-reconnect_streamed",
      "1",
      "-reconnect_delay_max",
      "1",
      "-i",
      sourceUrl,
      "-map",
      "0:v:0",
      "-map",
      "0:a:0?",
      "-c:v",
      "libx264",
      "-preset",
      "superfast",
      "-tune",
      "zerolatency",
      "-crf",
      "24",
      "-maxrate",
      "6M",
      "-bufsize",
      "12M",
      "-vf",
      "scale=trunc(iw/2)*2:trunc(ih/2)*2",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "60",
      "-keyint_min",
      "60",
      "-c:a",
      "aac",
      "-b:a",
      "128k",
      "-ac",
      "2",
      "-f",
      "mp4",
      "-movflags",
      "frag_keyframe+empty_moov+default_base_moof+skip_sidx+skip_trailer",
      "pipe:1",
    ];

    const child = spawn(ffmpegBin, args, {
      env: cleanChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const writer = createWriteStream(partPath, { mode: 0o600 });
    let stderrText = "";
    let parsedDuration = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
    let headerDone = false;
    let headerChunks = [];
    let headerLen = 0;

    const job = {
      hash,
      partPath,
      finalPath,
      child,
      writer,
      events,
      writtenBytes: 0,
      done: false,
      error: null,
      subscribers: 0,
      idleTimer: null,
      killed: false,
      abort() {
        if (job.killed || job.done) return;
        job.killed = true;
        clearTimeout(job.idleTimer);
        try {
          child.kill("SIGKILL");
        } catch {}
        writer.destroy();
        void unlink(partPath).catch(() => {});
        activeJobs.delete(hash);
      },
    };

    const failJob = (err) => {
      if (job.done || job.error) return;
      job.error = err;
      clearTimeout(job.idleTimer);
      writer.destroy();
      void unlink(partPath).catch(() => {});
      activeJobs.delete(hash);
      log.warn("transcode.error", { hash, ms: Date.now() - startedAt, error: err });
      events.emit("error", err);
    };

    const writeChunk = (buf) => {
      if (!buf.length || job.killed || job.error) return;
      const ok = writer.write(buf, (writeErr) => {
        if (writeErr) {
          failJob(writeErr);
          try {
            child.kill("SIGKILL");
          } catch {}
          return;
        }
        job.writtenBytes += buf.length;
        events.emit("data");
      });
      if (!ok && !child.stdout.isPaused()) {
        child.stdout.pause();
        writer.once("drain", () => {
          if (!job.killed && !job.error) child.stdout.resume();
        });
      }
    };

    child.stderr.on("data", (chunk) => {
      const text = chunk.toString("utf8");
      if (stderrText.length < 8192) stderrText += text;
      if (parsedDuration <= 0) {
        const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(stderrText);
        if (m) {
          const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
          if (Number.isFinite(sec) && sec > 0 && sec < 86400) {
            parsedDuration = sec;
          }
        }
      }
    });

    child.stdout.on("data", (chunk) => {
      if (job.killed || job.error) return;
      if (!headerDone) {
        headerChunks.push(chunk);
        headerLen += chunk.length;
        const combined = headerChunks.length === 1 ? headerChunks[0] : Buffer.concat(headerChunks, headerLen);
        if (hasCompleteMoov(combined) || headerLen >= 256 * 1024) {
          headerDone = true;
          headerChunks = [];
          const outBuf = parsedDuration > 0 ? patchFragmentedMp4Duration(combined, parsedDuration) : combined;
          writeChunk(outBuf);
        }
        return;
      }
      writeChunk(chunk);
    });

    child.on("error", (err) => {
      failJob(new ApiError(502, `Video transcode failed to start: ${err.message}`));
    });

    writer.on("error", (err) => {
      failJob(err);
    });

    child.on("close", (code) => {
      if (job.killed || job.error) return;
      if (code !== 0) {
        const tailErr = stderrText.trim().split(/\r?\n/).slice(-3).join(" | ").slice(0, 240);
        failJob(
          new ApiError(
            502,
            `Video transcode failed (exit ${code})${tailErr ? ": " + tailErr : ""}`,
          ),
        );
        return;
      }
      if (!headerDone && headerChunks.length > 0) {
        headerDone = true;
        const combined = headerChunks.length === 1 ? headerChunks[0] : Buffer.concat(headerChunks, headerLen);
        headerChunks = [];
        const outBuf = parsedDuration > 0 ? patchFragmentedMp4Duration(combined, parsedDuration) : combined;
        writeChunk(outBuf);
      }
      writer.end(async () => {
        if (job.killed || job.error) return;
        if (job.writtenBytes <= 0) {
          failJob(new ApiError(502, "Video transcode produced empty output"));
          return;
        }
        const fastPath = join(cacheDir, `${hash}.${randomUUID()}.faststart.tmp`);
        try {
          await remuxFaststart(partPath, fastPath);
          await rename(fastPath, finalPath);
          void unlink(partPath).catch(() => {});
        } catch {
          void unlink(fastPath).catch(() => {});
          try {
            await rename(partPath, finalPath);
          } catch {
            void unlink(partPath).catch(() => {});
          }
        }
        job.done = true;
        clearTimeout(job.idleTimer);
        activeJobs.delete(hash);
        log.info("transcode.done", {
          hash,
          bytes: job.writtenBytes,
          ms: Date.now() - startedAt,
        });
        events.emit("end");
        void pruneCache();
      });
    });

    activeJobs.set(hash, job);
    log.info("transcode.start", { hash });
    return job;
  }

  async function streamLiveJob(job, req, res) {
    job.subscribers += 1;
    if (job.idleTimer) {
      clearTimeout(job.idleTimer);
      job.idleTimer = null;
    }

    let clientClosed = Boolean(req.destroyed || res.destroyed || res.writableEnded);
    const onClientClose = () => {
      clientClosed = true;
      job.events.emit("wakeup");
    };
    req.once("close", onClientClose);
    res.once("close", onClientClose);

    let fd = -1;
    const readChunk = (targetFd, buf, len, pos) =>
      new Promise((resolve, reject) => {
        fsRead(targetFd, buf, 0, len, pos, (err, bytesRead) => {
          if (err) reject(err);
          else resolve(bytesRead);
        });
      });

    try {
      // Wait for the first flushed bytes (or error/completion) before writing HTTP 200 headers.
      while (!clientClosed && job.writtenBytes === 0 && !job.done && !job.error) {
        await new Promise((resolve) => {
          const wake = () => {
            job.events.off("data", wake);
            job.events.off("end", wake);
            job.events.off("error", wake);
            job.events.off("wakeup", wake);
            resolve();
          };
          job.events.once("data", wake);
          job.events.once("end", wake);
          job.events.once("error", wake);
          job.events.once("wakeup", wake);
          if (clientClosed || req.destroyed || res.destroyed || res.writableEnded) wake();
        });
      }
      if (clientClosed || req.destroyed || res.destroyed || res.writableEnded) return;
      if (job.error) throw job.error;

      if (job.done) {
        try {
          const info = await stat(job.finalPath);
          if (info.isFile() && info.size > 0) {
            await serveCachedFile(job.finalPath, info.size, undefined, res);
            return;
          }
        } catch {}
      }

      try {
        fd = openSync(job.partPath, "r");
      } catch (err) {
        if (err?.code === "ENOENT" && job.done) {
          const info = await stat(job.finalPath);
          await serveCachedFile(job.finalPath, info.size, undefined, res);
          return;
        }
        throw err;
      }
      res.writeHead(200, {
        ...SAFE_VIDEO_HEADERS,
        "X-Derp-Transcode": "live",
        "Accept-Ranges": "none",
        "Cache-Control": "no-store",
      });

      let readOffset = 0;
      const buf = Buffer.allocUnsafe(256 * 1024);
      while (!clientClosed && !req.destroyed && !res.destroyed && !res.writableEnded) {
        const available = job.writtenBytes - readOffset;
        if (available > 0) {
          const toRead = Math.min(buf.length, available);
          const bytesRead = await readChunk(fd, buf, toRead, readOffset);
          if (clientClosed || req.destroyed || res.destroyed || res.writableEnded) break;
          if (bytesRead > 0) {
            readOffset += bytesRead;
            const ok = res.write(buf.subarray(0, bytesRead));
            if (!ok && !clientClosed && !res.destroyed && !res.writableEnded) {
              await new Promise((resolve) => {
                const done = () => {
                  res.off("drain", done);
                  res.off("close", done);
                  req.off("close", done);
                  resolve();
                };
                res.once("drain", done);
                res.once("close", done);
                req.once("close", done);
                if (clientClosed || req.destroyed || res.destroyed || res.writableEnded) done();
              });
            }
            continue;
          }
        }
        if (job.error) {
          if (!res.destroyed && !res.writableEnded) res.destroy();
          return;
        }
        if (job.done && readOffset >= job.writtenBytes) {
          if (!res.destroyed && !res.writableEnded) res.end();
          return;
        }
        await new Promise((resolve) => {
          const wake = () => {
            job.events.off("data", wake);
            job.events.off("end", wake);
            job.events.off("error", wake);
            job.events.off("wakeup", wake);
            resolve();
          };
          job.events.once("data", wake);
          job.events.once("end", wake);
          job.events.once("error", wake);
          job.events.once("wakeup", wake);
          if (clientClosed || req.destroyed || res.destroyed || res.writableEnded) wake();
        });
      }
    } finally {
      req.off("close", onClientClose);
      res.off("close", onClientClose);
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {}
      }
      job.subscribers = Math.max(0, job.subscribers - 1);
      if (job.subscribers === 0 && !job.done && !job.error && !job.killed) {
        job.idleTimer = setTimeout(() => {
          if (job.subscribers === 0 && !job.done) {
            log.info("transcode.abort_idle", { hash: job.hash });
            job.abort();
          }
        }, idleAbortMs);
        job.idleTimer.unref?.();
      }
    }
  }

  async function streamSeek({ hash, sourceUrl, finalPath, startSeconds, req, res }) {
    // Cancel any previous in-flight seek stream for this same video (e.g. rapid scrubbing)
    const prev = activeSeeks.get(hash);
    if (prev) {
      try {
        prev.kill("SIGKILL");
      } catch {}
      activeSeeks.delete(hash);
    }

    let cachedReady = false;
    try {
      const info = await stat(finalPath);
      cachedReady = info.isFile() && info.size > 0;
    } catch {}

    const seekPos = Math.max(0, startSeconds).toFixed(3);
    const args = cachedReady
      ? [
          "-hide_banner",
          "-nostats",
          "-loglevel",
          "error",
          "-ss",
          seekPos,
          "-i",
          finalPath,
          "-c",
          "copy",
          "-f",
          "mp4",
          "-movflags",
          "frag_keyframe+empty_moov+default_base_moof+skip_sidx+skip_trailer",
          "pipe:1",
        ]
      : [
          "-hide_banner",
          "-nostats",
          "-loglevel",
          "error",
          "-reconnect",
          "1",
          "-reconnect_streamed",
          "1",
          "-reconnect_delay_max",
          "1",
          "-ss",
          seekPos,
          "-i",
          sourceUrl,
          "-map",
          "0:v:0",
          "-map",
          "0:a:0?",
          "-c:v",
          "libx264",
          "-preset",
          "superfast",
          "-tune",
          "zerolatency",
          "-crf",
          "24",
          "-maxrate",
          "6M",
          "-bufsize",
          "12M",
          "-vf",
          "scale=trunc(iw/2)*2:trunc(ih/2)*2",
          "-pix_fmt",
          "yuv420p",
          "-g",
          "60",
          "-keyint_min",
          "60",
          "-c:a",
          "aac",
          "-b:a",
          "128k",
          "-ac",
          "2",
          "-f",
          "mp4",
          "-movflags",
          "frag_keyframe+empty_moov+default_base_moof+skip_sidx+skip_trailer",
          "pipe:1",
        ];

    const child = spawn(ffmpegBin, args, {
      env: cleanChildEnv(),
      stdio: ["ignore", "pipe", "pipe"],
    });
    activeSeeks.set(hash, child);

    let settled = false;
    let headersSent = false;
    let stderrText = "";
    const cleanup = () => {
      if (activeSeeks.get(hash) === child) activeSeeks.delete(hash);
      try {
        if (!child.killed) child.kill("SIGKILL");
      } catch {}
    };
    const onClose = () => {
      cleanup();
    };
    req.once("close", onClose);
    res.once("close", onClose);
    child.stderr.on("data", (d) => {
      if (stderrText.length < 1024) stderrText += d.toString("utf8");
    });

    await new Promise((resolve, reject) => {
      const done = (err) => {
        if (settled) return;
        settled = true;
        req.off("close", onClose);
        res.off("close", onClose);
        if (activeSeeks.get(hash) === child) activeSeeks.delete(hash);
        if (err) reject(err);
        else resolve();
      };
      child.stdout.on("data", (chunk) => {
        if (req.destroyed || res.destroyed || res.writableEnded) {
          cleanup();
          done();
          return;
        }
        if (!headersSent) {
          headersSent = true;
          res.writeHead(200, {
            ...SAFE_VIDEO_HEADERS,
            "X-Derp-Transcode": "seek",
            "X-Derp-Start": seekPos,
            "Accept-Ranges": "none",
            "Cache-Control": "no-store",
          });
        }
        const ok = res.write(chunk);
        if (!ok && !child.stdout.isPaused()) {
          child.stdout.pause();
          res.once("drain", () => {
            if (!req.destroyed && !res.destroyed && !child.killed) child.stdout.resume();
          });
        }
      });
      child.on("error", (err) => {
        cleanup();
        if (!headersSent) done(new ApiError(502, `Video seek failed to start: ${err.message}`));
        else {
          if (!res.destroyed && !res.writableEnded) res.destroy();
          done();
        }
      });
      child.on("close", (code) => {
        if (req.destroyed || res.destroyed || res.writableEnded) {
          done();
          return;
        }
        if (!headersSent) {
          done(
            new ApiError(
              502,
              `Video seek failed (exit ${code})${stderrText.trim() ? ": " + stderrText.trim().slice(0, 200) : ""}`,
            ),
          );
          return;
        }
        if (code !== 0) {
          if (!res.destroyed && !res.writableEnded) res.destroy();
        } else if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
        done();
      });
    });
  }

  return {
    async head({ key, res }) {
      if (closed) throw new ApiError(503, "Server is shutting down");
      const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
      const finalPath = join(cacheDir, `${hash}.mp4`);
      try {
        const info = await stat(finalPath);
        if (info.isFile() && info.size > 0) {
          res.writeHead(200, {
            ...SAFE_VIDEO_HEADERS,
            "X-Derp-Transcode": "cached",
            "Accept-Ranges": "bytes",
            "Content-Length": String(info.size),
            "Cache-Control": "private, max-age=3600",
          });
          res.end();
          return;
        }
      } catch {}
      res.writeHead(200, {
        ...SAFE_VIDEO_HEADERS,
        "X-Derp-Transcode": "live",
        "Accept-Ranges": "none",
        "Cache-Control": "no-store",
      });
      res.end();
    },
    async serve({ key, sourceUrl, durationSeconds = 0, startSeconds = 0, range, req, res }) {
      if (closed) throw new ApiError(503, "Server is shutting down");
      const hash = createHash("sha256").update(key).digest("hex").slice(0, 32);
      const finalPath = join(cacheDir, `${hash}.mp4`);
      if (Number.isFinite(startSeconds) && startSeconds > 0) {
        await streamSeek({ hash, sourceUrl, finalPath, startSeconds, req, res });
        return;
      }
      try {
        const info = await stat(finalPath);
        if (info.isFile() && info.size > 0) {
          await serveCachedFile(finalPath, info.size, range, res);
          return;
        }
      } catch {}

      let job = activeJobs.get(hash);
      if (!job) {
        job = startJob(hash, sourceUrl, finalPath, durationSeconds);
      }
      await streamLiveJob(job, req, res);
    },
    async close() {
      closed = true;
      for (const job of [...activeJobs.values()]) {
        job.abort();
      }
      for (const proc of [...activeSeeks.values()]) {
        try {
          proc.kill("SIGKILL");
        } catch {}
      }
      activeSeeks.clear();
    },
  };
}
