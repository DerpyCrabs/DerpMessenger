import { afterEach, expect, it, vi } from "vitest";
import { Expressions } from "../expressions";
import { ExpressionCache } from "../../shared/expression-cache";
import type { Chat } from "../types";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("shares in-flight catalogs, expires them and never retains errors or invalidated pages", async () => {
  vi.useFakeTimers();
  const cache = new ExpressionCache<string>(2, 1000);
  const load = vi.fn(async () => "ok");
  const first = cache.read("a", load);
  expect(cache.read("a", load)).toBe(first);
  cache.clear();
  await first;
  expect(cache.peek("a")).toBeUndefined();
  await expect(cache.read("a", async () => { throw Error("offline"); })).rejects.toThrow("offline");
  await cache.read("a", load);
  await cache.read("b", load);
  expect(cache.peek("a")).toBe("ok");
  await cache.read("c", load);
  expect(cache.peek("b")).toBeUndefined();
  vi.advanceTimersByTime(1000);
  expect(cache.peek("a")).toBeUndefined();
});

function picker() {
  const chat = { source: "Telegram", accountId: "a", id: "a:1" } as Chat;
  const report = vi.fn();
  const expressions = new Expressions(() => chat, vi.fn(), report);
  const request = vi.fn(async () => Response.json({ stickers: [{ id: "first" }] }));
  vi.stubGlobal("fetch", request);
  return { chat, expressions, request, report };
}

it("restores warm pages synchronously, scopes catalogs by account and GIF searches by chat", async () => {
  const { chat, expressions, request } = picker();
  await expressions.load("stickers");
  expressions.reset();
  const warm = expressions.load("stickers");
  expect(expressions.assets[0]?.id).toBe("first");
  expect(expressions.busy).toBe(false);
  await warm;
  expect(request).toHaveBeenCalledTimes(3);
  chat.accountId = "b";
  chat.id = "b:2";
  await expressions.load("stickers");
  expressions.query = "hello";
  await expressions.load("gifs");
  chat.id = "b:3";
  await expressions.load("gifs");
  expect(request).toHaveBeenCalledTimes(8);
  expect(request).toHaveBeenLastCalledWith("/api/chats/b%3A3/telegram", expect.anything());
});

it("cancels search on tab switches and ignores late pages and offsets", async () => {
  const { expressions, request, report } = picker();
  let resolve!: (response: Response) => void;
  request.mockImplementationOnce(() => new Promise<Response>(done => { resolve = done; }));
  expressions.query = "first";
  const first = expressions.load("stickers");
  const signal = vi.mocked(fetch).mock.calls[0]![1]?.signal;
  expressions.query = "";
  await expressions.load("gifs");
  expect(signal?.aborted).toBe(true);
  resolve(Response.json({ stickers: [{ id: "old" }], nextOffset: 3 }));
  await first;
  expect(expressions.assets[0]?.id).toBe("first");
  expect(expressions.offset).toBeNull();
  expect(report).not.toHaveBeenCalled();
});

it("does not fetch an obsolete debounced search after closing the picker", async () => {
  vi.useFakeTimers();
  const { expressions, request } = picker();
  expressions.tab = "gifs";
  expressions.search("cats");
  expressions.reset();
  await vi.advanceTimersByTimeAsync(500);
  expect(request).not.toHaveBeenCalled();
});

it("navigates the combined feed without requests for individual packs", async () => {
  const { expressions, request } = picker();
  request.mockResolvedValueOnce(Response.json({ stickers: [{ id: "latest" }] }))
    .mockResolvedValueOnce(Response.json({ stickers: [{ id: "favorite" }] }))
    .mockResolvedValueOnce(Response.json({ packs: [
      { title: "Stars", stickers: [{ id: "star" }] },
      { title: "Cats", stickers: [{ id: "cat" }] },
    ] }));
  await expressions.load("stickers");
  expect(expressions.assets.map(s => s.id)).toEqual(["latest", "favorite", "star", "cat"]);
  const feed = { scrollTop: 0 } as HTMLElement;
  expressions.jump(feed, 3);
  const last = feed.scrollTop;
  expressions.jump(feed, 1);
  expect(feed.scrollTop).toBeGreaterThan(0);
  expect(feed.scrollTop).toBeLessThan(last);
  expressions.jump(feed, 0);
  expect(feed.scrollTop).toBe(0);
  expect(request).toHaveBeenCalledTimes(3);
});

it("keeps installed packs usable when favorites fail and ignores late feed responses", async () => {
  const { expressions, request, report } = picker();
  request.mockResolvedValueOnce(Response.json({ stickers: [] }))
    .mockRejectedValueOnce(Error("offline"))
    .mockResolvedValueOnce(Response.json({ packs: [{ title: "Cats", stickers: [{ id: "cat" }] }] }));
  await expressions.load("stickers");
  expect(report).toHaveBeenCalledOnce();
  expect(expressions.assets.map(s => s.id)).toEqual(["cat"]);
  expressions.invalidate();
  const late = expressions.load("stickers");
  expressions.reset();
  await late;
  expect(expressions.assets).toEqual([]);
  expect(expressions.tab).toBe("emoji");
});

it("restores normal lists and the emoji category per account without saving queries", async () => {
  const values = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    setItem: (key: string, value: string) => values.set(key, value),
    getItem: (key: string) => values.get(key),
  });
  const { expressions } = picker();
  const list = (key: string, scrollTop = 0) => ({
    dataset: { list: key }, scrollTop, classList: { contains: () => false }, isConnected: true,
  } as unknown as HTMLElement);
  await expressions.open();
  expressions.selectCategory(3);
  expressions.trackScroll(list("emoji-3", 81));
  await expressions.selectTab("gifs");
  expressions.trackScroll(list("gifs", 712));
  expressions.search("cats");
  expressions.trackScroll(list("search", 100));
  expressions.flushPosition();
  expressions.reset();
  const { expressions: next, chat } = picker();
  await next.open();
  expect(next.tab).toBe("gifs");
  expect(next.query).toBe("");
  const gifs = list("gifs");
  const root = (el: HTMLElement) => ({ querySelector: () => el } as unknown as HTMLElement);
  next.restorePosition(root(gifs));
  expect(gifs.scrollTop).toBe(712);
  gifs.scrollTop = 400;
  next.restorePosition(root(gifs));
  expect(gifs.scrollTop).toBe(400);
  await next.selectTab("emoji");
  expect(next.category).toBe(3);
  const emoji = list("emoji-3");
  next.restorePosition(root(emoji));
  expect(emoji.scrollTop).toBe(81);
  chat.accountId = "other";
  await next.open();
  expect(next.category).toBe(0);
  expect(next.tab).toBe("emoji");
});

it("restores the same sticker pack when recent stickers change the preceding row count", async () => {
  const { expressions, request } = picker();
  const feed = { scrollTop: 0, dataset: { list: "stickers" }, isConnected: true,
    classList: { contains: () => false } } as unknown as HTMLElement;
  const pages = (count: number) => request
    .mockResolvedValueOnce(Response.json({ stickers: Array.from({ length: count }, (_, id) => ({ id })) }))
    .mockResolvedValueOnce(Response.json({ stickers: [] }))
    .mockResolvedValueOnce(Response.json({ packs: [{ shortName: "Cats", title: "Cats", stickers: [{ id: "cat" }] }] }));
  pages(1);
  await expressions.load("stickers");
  expressions.jump(feed, 1);
  feed.scrollTop += 12;
  expressions.trackScroll(feed);
  expressions.invalidate();
  pages(5);
  await expressions.load("stickers");
  expressions.jump(feed, 1);
  const packTop = feed.scrollTop;
  expressions.restorePosition({ querySelector: () => feed } as unknown as HTMLElement);
  expect(feed.scrollTop).toBe(packTop + 12);
});

it("keeps sticker queries local until Telegram is explicitly selected", async () => {
  const { expressions, request } = picker();
  const index = { total: 10, indexed: 2, paused: "", failed: 0 };
  request.mockImplementation(async () => Response.json({ stickers: [], index }));
  await expressions.load("stickers");
  expressions.query = "cats";
  await expressions.load("stickers");
  await expressions.load("stickers");
  await expressions.searchIn("telegram");
  expressions.query = "";
  await expressions.load("stickers");
  expressions.query = "dogs";
  await expressions.load("stickers");
  const calls = vi.mocked(fetch).mock.calls.slice(3).map(([, init]) => JSON.parse(String(init?.body)).action);
  expect(calls).toEqual(["local-stickers", "local-stickers", "stickers", "local-stickers"]);
});

it("batches scroll redraws and follows distant packs without mounted covers", async () => {
  const { request } = picker();
  const draw = vi.fn();
  const windowed = new Expressions(() => ({ source: "Telegram", accountId: "a" } as Chat), draw, vi.fn());
  request.mockResolvedValueOnce(Response.json({ stickers: [] }))
    .mockResolvedValueOnce(Response.json({ stickers: [] }))
    .mockResolvedValueOnce(Response.json({ packs: Array.from({ length: 193 }, (_, i) => ({
      title: String(i), shortName: String(i),
      stickers: Array.from({ length: 60 }, (_, j) => ({ id: i + "-" + j })),
    })) }));
  await windowed.load("stickers");
  const rail = { scrollLeft: 0, clientWidth: 350 };
  const feed = { scrollTop: 0, parentElement: { querySelector: () => rail } } as unknown as HTMLElement;
  draw.mockClear();
  for (let n = 1; n <= 6; n++) {
    feed.scrollTop = n * 80;
    windowed.scrollFeed(feed);
  }
  expect(draw).toHaveBeenCalledTimes(2);
  windowed.jump(feed, 192);
  expect(rail.scrollLeft).toBeGreaterThan(8000);
  expect(request).toHaveBeenCalledTimes(3);
});
