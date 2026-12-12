import { Effect } from "effect";
import { afterEach, expect, it, vi } from "vitest";
import { clearPreviewCache, previewBlob } from "./expression-preview";

afterEach(() => { clearPreviewCache(); vi.unstubAllGlobals(); });

it("leaves room for visible stickers while pack covers stall and cancels queued covers", async () => {
  const seen: string[] = [];
  const aborted: string[] = [];
  vi.stubGlobal("fetch", (source: string, { signal }: RequestInit) => {
    seen.push(source);
    if (source === "visible") return Promise.resolve(new Response("ok"));
    return new Promise((_, reject) => signal?.addEventListener("abort", () => {
      aborted.push(source);
      reject(new Error("cancelled"));
    }));
  });
  const control = new AbortController();
  const covers = Promise.allSettled(Array.from({ length: 10 }, (_, n) =>
    Effect.runPromise(previewBlob("cover-" + n, true), { signal: control.signal })));
  try {
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(await (await Effect.runPromise(previewBlob("visible"))).text()).toBe("ok");
    expect(seen).toEqual(["cover-0", "visible"]);
  } finally {
    control.abort();
    await covers;
  }
  expect(aborted).toEqual(["cover-0"]);
  expect(seen).toHaveLength(2);
});

it("reuses completed previews on reversal without waiting for slow network slots", async () => {
  const fetch = vi.fn(async () => new Response("frame"));
  vi.stubGlobal("fetch", fetch);
  const request = previewBlob("/accounts/a/telegram-media/1");
  const frame = await Effect.runPromise(request);
  expect(await Effect.runPromise(request)).toBe(frame);
  expect(await Effect.runPromise(previewBlob("/accounts/a/telegram-media/1", true))).toBe(frame);
  expect(fetch).toHaveBeenCalledTimes(1);
  await Effect.runPromise(previewBlob("/accounts/b/telegram-media/1"));
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("evicts least recently used preview bytes and refetches only the displaced entry", async () => {
  const blob = { size: 12 * 1024 * 1024 } as Blob;
  const fetch = vi.fn(async (_url: string) => ({ ok: true, blob: async () => blob }));
  vi.stubGlobal("fetch", fetch);
  for (const id of ["a", "b", "a", "c", "a", "b"]) await Effect.runPromise(previewBlob(id));
  expect(fetch.mock.calls.map(args => args[0])).toEqual(["a", "b", "c", "b"]);
});
