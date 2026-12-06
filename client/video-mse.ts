export interface InitMoovInfo {
  mime: string;
  duration: number;
  videoCodec: string;
  hasAudio: boolean;
}

function readU32(buf: Uint8Array, off: number): number {
  return (
    ((buf[off]! << 24) | (buf[off + 1]! << 16) | (buf[off + 2]! << 8) | buf[off + 3]!) >>> 0
  );
}

function readType(buf: Uint8Array, off: number): string {
  return String.fromCharCode(buf[off]!, buf[off + 1]!, buf[off + 2]!, buf[off + 3]!);
}

function hex2(n: number): string {
  return n.toString(16).padStart(2, "0");
}

/**
 * Inspects an fMP4 initialization buffer (`ftyp` + `moov`) and extracts the exact
 * MediaSource MIME/codecs string (e.g. `video/mp4; codecs="avc1.64002a, mp4a.40.2"`)
 * and declared `mvhd` duration in seconds. Returns `null` until `moov` is complete.
 */
export function parseInitMoovInfo(buf: Uint8Array): InitMoovInfo | null {
  let off = 0;
  let moovOff = -1;
  let moovSize = 0;
  while (off + 8 <= buf.length) {
    const size = readU32(buf, off);
    const type = readType(buf, off + 4);
    if (size < 8) return null;
    if (off + size > buf.length) return null;
    if (type === "moov") {
      moovOff = off;
      moovSize = size;
      break;
    }
    off += size;
  }
  if (moovOff < 0) return null;

  let duration = 0;
  let videoCodec = "avc1.64002a";
  let hasAudio = false;

  const scan = (start: number, end: number) => {
    let pos = start;
    while (pos + 8 <= end) {
      const size = readU32(buf, pos);
      const type = readType(buf, pos + 4);
      if (size < 8 || pos + size > end) break;
      const boxEnd = pos + size;
      if (type === "mvhd") {
        const ver = buf[pos + 8]!;
        if (ver === 0 && size >= 28) {
          const ts = readU32(buf, pos + 20) || 1000;
          const dur = readU32(buf, pos + 24);
          if (dur > 0 && dur < 0xffffffff) duration = dur / ts;
        } else if (ver === 1 && size >= 40) {
          const ts = readU32(buf, pos + 28) || 1000;
          const hi = readU32(buf, pos + 32);
          const lo = readU32(buf, pos + 36);
          const dur = hi * 0x100000000 + lo;
          if (dur > 0) duration = dur / ts;
        }
      } else if (
        type === "trak" ||
        type === "mdia" ||
        type === "minf" ||
        type === "stbl"
      ) {
        scan(pos + 8, boxEnd);
      } else if (type === "stsd" && size >= 16) {
        // FullBox (12 bytes) + entry_count (4 bytes) -> sample entry boxes
        let entryPos = pos + 16;
        while (entryPos + 8 <= boxEnd) {
          const entrySize = readU32(buf, entryPos);
          const entryType = readType(buf, entryPos + 4);
          if (entrySize < 8 || entryPos + entrySize > boxEnd) break;
          if (entryType === "mp4a") {
            hasAudio = true;
          } else if (entryType === "avc1" || entryType === "avc3") {
            // VisualSampleEntry has 78 bytes of fixed fields after the 8-byte box header
            let childPos = entryPos + 8 + 78;
            const entryEnd = entryPos + entrySize;
            while (childPos + 8 <= entryEnd) {
              const cSize = readU32(buf, childPos);
              const cType = readType(buf, childPos + 4);
              if (cSize < 8 || childPos + cSize > entryEnd) break;
              if (cType === "avcC" && cSize >= 12) {
                const profile = buf[childPos + 9]!;
                const compat = buf[childPos + 10]!;
                const level = buf[childPos + 11]!;
                videoCodec = `avc1.${hex2(profile)}${hex2(compat)}${hex2(level)}`;
              }
              childPos += cSize;
            }
          }
          entryPos += entrySize;
        }
      }
      pos = boxEnd;
    }
  };

  scan(moovOff + 8, moovOff + moovSize);
  const codecs = hasAudio ? `${videoCodec}, mp4a.40.2` : videoCodec;
  return {
    mime: `video/mp4; codecs="${codecs}"`,
    duration,
    videoCodec,
    hasAudio,
  };
}

function concatBytes(parts: Uint8Array[], total: number): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function isTimeBuffered(video: HTMLVideoElement, time: number): boolean {
  const b = video.buffered;
  for (let i = 0; i < b.length; i++) {
    const start = b.start(i);
    const end = b.end(i);
    if (time >= start - 0.15 && time <= end - 0.1) return true;
  }
  return false;
}

function findBufferedStartNear(video: HTMLVideoElement, target: number): number | null {
  const b = video.buffered;
  for (let i = 0; i < b.length; i++) {
    const start = b.start(i);
    const end = b.end(i);
    if (start >= target - 0.5 && start <= target + 2.0 && end > start) {
      return start;
    }
  }
  return null;
}

function withStartParam(url: string, startSeconds: number): string {
  const cleaned = url.replace(/([?&])start=[^&]*(&|$)/, (_, sep, trail) => (trail ? sep : ""));
  const sep = cleaned.includes("?") ? "&" : "?";
  return `${cleaned}${sep}start=${Math.max(0, startSeconds).toFixed(2)}`;
}

const activeControllers = new WeakMap<HTMLVideoElement, () => void>();

export function detachMseCompatVideo(video: HTMLVideoElement) {
  const cleanup = activeControllers.get(video);
  if (cleanup) {
    activeControllers.delete(video);
    cleanup();
  }
}

export interface AttachMseOptions {
  knownDuration: number;
  resumeAt: number;
  autoplay: boolean;
  onObjectUrl: (objectUrl: string | undefined) => void;
  onFallbackDirect: () => void;
}

/**
 * Attaches a live-seekable MSE playback pipeline for `?compat=h264` transcoded streams.
 * - First sends a 1ms `HEAD` probe: if the server already finished caching the faststart MP4,
 *   delegates immediately to native `<video src>` with `206` Range seeking.
 * - While transcoding is live, streams fMP4 into a `MediaSource` with full `[0, duration]`
 *   seekability; seeking into buffered range is instant, and seeking outside buffered range
 *   triggers an on-demand `?start=<sec>` seek stream from the server.
 */
export async function attachMseCompatVideo(
  video: HTMLVideoElement,
  compatUrl: string,
  opts: AttachMseOptions,
) {
  detachMseCompatVideo(video);

  if (typeof MediaSource === "undefined" || typeof fetch !== "function") {
    opts.onFallbackDirect();
    return;
  }

  let disposed = false;
  let activeFetchAbort: AbortController | null = null;
  let seekDebounce: ReturnType<typeof setTimeout> | null = null;
  let objectUrl = "";
  let generation = 0;
  let activeStreamStart = -1;
  let activeStreamDone = false;
  let mediaSource: MediaSource | null = null;
  let sourceBuffer: SourceBuffer | null = null;
  let totalDuration =
    Number.isFinite(opts.knownDuration) && opts.knownDuration > 0 ? opts.knownDuration : 0;
  let livenessTimer: ReturnType<typeof setInterval> | null = null;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    generation += 1;
    if (seekDebounce) {
      clearTimeout(seekDebounce);
      seekDebounce = null;
    }
    if (livenessTimer) {
      clearInterval(livenessTimer);
      livenessTimer = null;
    }
    if (activeFetchAbort) {
      activeFetchAbort.abort();
      activeFetchAbort = null;
    }
    video.removeEventListener("seeking", onSeeking);
    if (objectUrl) {
      opts.onObjectUrl(undefined);
      URL.revokeObjectURL(objectUrl);
      objectUrl = "";
    }
  };

  activeControllers.set(video, dispose);

  // Fast 1ms HEAD check: if the faststart MP4 is already cached on disk, use native 206 Range seeking.
  try {
    const headAc = new AbortController();
    activeFetchAbort = headAc;
    const headRes = await fetch(compatUrl, { method: "HEAD", signal: headAc.signal });
    if (disposed) return;
    activeFetchAbort = null;
    if (headRes.ok && headRes.headers.get("X-Derp-Transcode") === "cached") {
      dispose();
      opts.onFallbackDirect();
      return;
    }
  } catch {
    if (disposed) return;
    activeFetchAbort = null;
  }

  const waitForUpdateEnd = (sb: SourceBuffer) =>
    new Promise<void>((resolve) => {
      if (!sb.updating) {
        resolve();
        return;
      }
      sb.addEventListener("updateend", () => resolve(), { once: true });
    });

  const appendSafe = async (sb: SourceBuffer, data: Uint8Array, gen: number): Promise<boolean> => {
    if (disposed || gen !== generation || !mediaSource || mediaSource.readyState !== "open") {
      return false;
    }
    await waitForUpdateEnd(sb);
    if (disposed || gen !== generation || mediaSource.readyState !== "open") return false;
    try {
      sb.appendBuffer(data as BufferSource);
      await waitForUpdateEnd(sb);
      return !disposed && gen === generation;
    } catch (err: any) {
      if (err?.name !== "QuotaExceededError") return false;
      // Evict played history behind currentTime - 20s and retry once.
      try {
        const cur = video.currentTime || 0;
        const b = sb.buffered;
        let removed = false;
        for (let i = 0; i < b.length; i++) {
          const s = b.start(i);
          const e = b.end(i);
          if (cur - 20 > s + 1) {
            const removeEnd = Math.min(e, cur - 20);
            if (removeEnd > s) {
              sb.remove(s, removeEnd);
              await waitForUpdateEnd(sb);
              removed = true;
              break;
            }
          }
        }
        if (!removed && b.length > 0) {
          const lastIdx = b.length - 1;
          const s = Math.max(b.start(lastIdx), cur + 30);
          const e = b.end(lastIdx);
          if (e > s + 1) {
            sb.remove(s, e);
            await waitForUpdateEnd(sb);
            removed = true;
          }
        }
        if (!removed || disposed || gen !== generation || mediaSource.readyState !== "open") {
          return false;
        }
        sb.appendBuffer(data as BufferSource);
        await waitForUpdateEnd(sb);
        return !disposed && gen === generation;
      } catch {
        return false;
      }
    }
  };

  const streamFrom = async (startSec: number, fetchUrl: string) => {
    const gen = ++generation;
    activeStreamStart = startSec;
    activeStreamDone = false;
    if (activeFetchAbort) {
      activeFetchAbort.abort();
      activeFetchAbort = null;
    }
    const ac = new AbortController();
    activeFetchAbort = ac;

    let res: Response;
    try {
      res = await fetch(fetchUrl, { signal: ac.signal });
    } catch {
      return;
    }
    if (disposed || gen !== generation || !res.ok || !res.body) return;

    // If the file finished caching between HEAD and GET, switch cleanly to native faststart seeking.
    if (startSec === 0 && !sourceBuffer && res.headers.get("X-Derp-Transcode") === "cached") {
      ac.abort();
      dispose();
      opts.onFallbackDirect();
      return;
    }

    const reader = res.body.getReader();
    let headerParts: Uint8Array[] = [];
    let headerBytes = 0;
    let initDone = Boolean(sourceBuffer);
    let nudgedAfterSeek = startSec <= 0;

    if (sourceBuffer && mediaSource && mediaSource.readyState === "open") {
      try {
        await waitForUpdateEnd(sourceBuffer);
        if (disposed || gen !== generation || mediaSource.readyState !== "open") {
          void reader.cancel().catch(() => {});
          return;
        }
        sourceBuffer.abort();
        sourceBuffer.timestampOffset = startSec;
      } catch {
        void reader.cancel().catch(() => {});
        return;
      }
    }

    try {
      while (!disposed && gen === generation) {
        const { done, value } = await reader.read();
        if (disposed || gen !== generation) break;
        if (done) {
          activeStreamDone = true;
          if (
            mediaSource &&
            mediaSource.readyState === "open" &&
            sourceBuffer &&
            !sourceBuffer.updating
          ) {
            try {
              if (startSec === 0) mediaSource.endOfStream();
            } catch {}
          }
          break;
        }
        if (!value || !value.byteLength) continue;

        if (!initDone) {
          headerParts.push(value);
          headerBytes += value.byteLength;
          const combined = concatBytes(headerParts, headerBytes);
          const info = parseInitMoovInfo(combined);
          if (!info) {
            if (headerBytes > 256 * 1024) {
              dispose();
              opts.onFallbackDirect();
              return;
            }
            continue;
          }
          initDone = true;
          headerParts = [];
          if (!MediaSource.isTypeSupported(info.mime) || !mediaSource || mediaSource.readyState !== "open") {
            dispose();
            opts.onFallbackDirect();
            return;
          }
          if (totalDuration <= 0 && info.duration > 0) {
            totalDuration = info.duration;
          }
          if (totalDuration > 0) {
            try {
              mediaSource.duration = totalDuration;
            } catch {}
          }
          try {
            sourceBuffer = mediaSource.addSourceBuffer(info.mime);
          } catch {
            dispose();
            opts.onFallbackDirect();
            return;
          }
          if (startSec > 0) {
            try {
              sourceBuffer.timestampOffset = startSec;
            } catch {}
          }
          const ok = await appendSafe(sourceBuffer, combined, gen);
          if (!ok) break;
          if (totalDuration > 0 && mediaSource.readyState === "open") {
            try {
              if (!Number.isFinite(mediaSource.duration) || mediaSource.duration < totalDuration) {
                mediaSource.duration = totalDuration;
              }
            } catch {}
          }
          if (opts.resumeAt > 0 && startSec === 0 && opts.resumeAt < (totalDuration || Infinity)) {
            try {
              video.currentTime = opts.resumeAt;
            } catch {}
          }
          if (opts.autoplay) {
            void video.play().catch(() => {});
          }
          continue;
        }

        if (!sourceBuffer) break;
        const ok = await appendSafe(sourceBuffer, value, gen);
        if (!ok) break;
        if (totalDuration > 0 && mediaSource && mediaSource.readyState === "open") {
          try {
            if (!Number.isFinite(mediaSource.duration) || mediaSource.duration < totalDuration) {
              mediaSource.duration = totalDuration;
            }
          } catch {}
        }
        if (!nudgedAfterSeek && startSec > 0) {
          const nearStart = findBufferedStartNear(video, startSec);
          if (nearStart !== null) {
            nudgedAfterSeek = true;
            if (video.currentTime < nearStart) {
              try {
                video.currentTime = nearStart + 0.01;
              } catch {}
            }
          }
        }
      }
    } finally {
      void reader.cancel().catch(() => {});
    }
  };

  function onSeeking() {
    if (disposed || !sourceBuffer || !mediaSource || mediaSource.readyState !== "open") return;
    const target = video.currentTime;
    if (!Number.isFinite(target) || target < 0) return;
    // Don't interrupt an active stream that is already delivering this position (e.g. initial resumeAt < 2s).
    if (!activeStreamDone && activeStreamStart >= 0 && target >= activeStreamStart && target <= activeStreamStart + 2.5) {
      return;
    }
    if (isTimeBuffered(video, target)) {
      if (seekDebounce) {
        clearTimeout(seekDebounce);
        seekDebounce = null;
      }
      return;
    }
    if (seekDebounce) clearTimeout(seekDebounce);
    seekDebounce = setTimeout(() => {
      seekDebounce = null;
      if (disposed) return;
      const latest = video.currentTime;
      if (!Number.isFinite(latest) || latest < 0 || isTimeBuffered(video, latest)) return;
      if (!activeStreamDone && activeStreamStart >= 0 && latest >= activeStreamStart && latest <= activeStreamStart + 2.5) {
        return;
      }
      const nextUrl = latest > 0.5 ? withStartParam(compatUrl, latest) : compatUrl;
      void streamFrom(latest > 0.5 ? latest : 0, nextUrl);
    }, 120);
  }

  mediaSource = new MediaSource();
  objectUrl = URL.createObjectURL(mediaSource);
  opts.onObjectUrl(objectUrl);
  video.addEventListener("seeking", onSeeking);

  mediaSource.addEventListener(
    "sourceopen",
    () => {
      if (disposed) return;
      const initialStart = opts.resumeAt > 2 ? opts.resumeAt : 0;
      const initialUrl = initialStart > 0 ? withStartParam(compatUrl, initialStart) : compatUrl;
      void streamFrom(initialStart, initialUrl);
    },
    { once: true },
  );

  // Clean up automatically if the <video> element is removed from DOM or reassigned.
  livenessTimer = setInterval(() => {
    if (!video.isConnected || (objectUrl && video.src !== objectUrl)) {
      dispose();
    }
  }, 2000);

  video.src = objectUrl;
  video.load();
}
