import { Effect, Schedule, Semaphore } from "effect";

// Leave HTTP/1.1 connections available for events and interactive chat requests.
const slots = Semaphore.makeUnsafe(3);

const covers = Semaphore.makeUnsafe(1);

// Account-scoped URLs identify immutable Telegram documents. Keep compressed bytes
// independently of the lifetime of a particular card and its object URL.
const recent = new Map<string, { blob: Blob; poster?: string }>();
const byteLimit = 32 * 1024 * 1024;
let bytes = 0;

export function clearPreviewCache() {
  recent.clear();
  bytes = 0;
}

function cached(source: string) {
  const blob = recent.get(source);
  if (blob) {
    recent.delete(source);
    recent.set(source, blob);
  }
  return blob?.blob;
}

function remember(source: string, blob: Blob) {
  if (!blob.size || blob.size > byteLimit || recent.has(source)) return;
  recent.set(source, { blob });
  bytes += blob.size;
  trim();
}

function trim() {
  while (bytes > byteLimit || recent.size > 512) {
    const [key, oldest] = recent.entries().next().value!;
    bytes -= oldest.blob.size + (oldest.poster?.length ?? 0) * 2;
    recent.delete(key);
  }
}

export function previewBlob(source: string, cover = false) {
  const request = Effect.tryPromise({
    try: async (signal) => {
      const hit = cached(source);
      if (hit) return hit;
      const response = await fetch(source, { signal });
      if (!response.ok) throw new Error("Preview HTTP " + response.status);
      const blob = await response.blob();
      if (!signal.aborted) remember(source, blob);
      return blob;
    },
    catch: (cause) => new Error("Preview unavailable", { cause }),
  }).pipe(Effect.timeout(8000), slots.withPermits(1));
  return Effect.suspend(() => {
    const hit = cached(source);
    if (hit) return Effect.succeed(hit);
    return cover ? request.pipe(covers.withPermits(1)) : request;
  });
}

type Preview = HTMLVideoElement | HTMLImageElement;
const pending = new WeakMap<Preview, AbortController>();

// A paused player still holds a decoder. Keep a small still for the return trip instead.
function saveFrame(video: HTMLVideoElement, source: string) {
  const item = recent.get(source);
  if (!item || item.poster || !video.videoWidth || !video.videoHeight || video.readyState < 2) return;
  const scale = Math.min(1, 144 / Math.max(video.videoWidth, video.videoHeight));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  canvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) return;
  try {
    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    item.poster = canvas.toDataURL("image/webp", 0.8);
    bytes += item.poster.length * 2;
    trim();
  } catch {
    // A media frame may have been discarded during a fast scroll.
  }
}

export function hidePreview(node: Preview, dispose = false) {
  pending.get(node)?.abort();
  pending.delete(node);
  if (node instanceof HTMLVideoElement) {
    const source = node.dataset.preview!;
    saveFrame(node, source);
    const poster = recent.get(source)?.poster;
    if (poster && !dispose) node.poster = poster;
    node.onloadeddata = null;
  } else if (!dispose) return;
  if (node.src.startsWith("blob:")) {
    URL.revokeObjectURL(node.src);
    node.removeAttribute("src");
    if (node instanceof HTMLVideoElement) node.load();
  }
}

// Decode cache hits as soon as the virtual window mounts them, before intersection.
export function warmPreview(node: Preview) {
  if (node.hasAttribute("src") || pending.has(node)) return;
  const blob = cached(node.dataset.preview!);
  if (!blob) return;
  if (node instanceof HTMLVideoElement) {
    const poster = recent.get(node.dataset.preview!)?.poster;
    if (poster) node.poster = poster;
    return;
  }
  node.src = URL.createObjectURL(blob);
}

export function showPreview(node: Preview, ready: () => void) {
  const source = node.dataset.preview;
  if (!source || pending.has(node)) return;
  if (node.hasAttribute("src")) return ready();
  const controller = new AbortController();
  pending.set(node, controller);
  delete node.dataset.failed;
  const download = previewBlob(source, !!node.closest(".sticker-rail")).pipe(
    Effect.retry({ times: 1, schedule: Schedule.spaced(800) }),
  );
  // A poster already fills the tile. Skip decoder startup for rows flying past.
  const request = node instanceof HTMLVideoElement && node.poster
    ? download.pipe(Effect.delay(200)) : download;
  void Effect.runPromise(request, {
    signal: controller.signal,
  }).then((blob) => {
    if (controller.signal.aborted || !node.isConnected || node.dataset.preview !== source) return;
    if (node instanceof HTMLVideoElement && node.poster) {
      node.onloadeddata = () => {
        node.onloadeddata = null;
        ready();
      };
      node.src = URL.createObjectURL(blob);
    } else {
      node.src = URL.createObjectURL(blob);
      ready();
    }
  }).catch(() => {
    if (!controller.signal.aborted) node.dataset.failed = "true";
  }).finally(() => {
    if (pending.get(node) === controller) pending.delete(node);
  });
}
