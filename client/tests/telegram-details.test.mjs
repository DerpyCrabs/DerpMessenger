import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Stub Vite-only UI helper imports so TelegramDetails can be tested directly under node --test.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./ui/controls") {
      return { shortCircuit: true, url: "data:text/javascript,export const button=()=>{};export const tool=()=>{};export const panelRow=()=>{};" };
    }
    if (specifier === "./telegram-details-appearance") {
      return { shortCircuit: true, url: "data:text/javascript,export class TelegramAppearance{local={};set(){}}" };
    }
    return nextResolve(specifier, context);
  },
});

const { TelegramDetails } = await import("../telegram-details.ts");

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("shared media renders rows immediately without waiting for slow counts and reuses cached counts across kinds", async (t) => {
  const countsDeferred = Promise.withResolvers();
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    requests.push({ url, body });
    if (body.action === "shared-media-counts") return countsDeferred.promise;
    if (body.action === "shared-media") {
      return Response.json({
        messages: [{ id: body.kind + "-1", text: body.kind + " item", kind: "text" }],
      });
    }
    return Response.json({});
  });

  let draws = 0;
  const details = new TelegramDetails(
    () => {
      draws++;
    },
    async () => {},
  );
  const chatA = { id: "tg:100", accountId: "tg", name: "Chat A", source: "Telegram" };

  // Open shared media: rows must render immediately even though counts are still pending.
  await details.open("shared", chatA);
  assert.equal(details.busy, false);
  assert.deepEqual(
    details.rows.map((m) => m.id),
    ["photos-1"],
  );
  assert.equal(details.counts, undefined);
  assert.equal(
    requests.filter((r) => r.body.action === "shared-media-counts").length,
    1,
  );

  // Switching media-kind while counts are still in flight does not fire a duplicate counts request.
  await details.act("media-kind", "videos");
  assert.deepEqual(
    details.rows.map((m) => m.id),
    ["videos-1"],
  );
  assert.equal(
    requests.filter((r) => r.body.action === "shared-media-counts").length,
    1,
  );

  // When slow counts finally resolve, counts update and trigger a draw.
  const drawsBeforeCounts = draws;
  countsDeferred.resolve(Response.json({ photos: 12, videos: 3, files: 0, audio: 0, links: 1, voice: 0, gifs: 0 }));
  await tick();
  assert.deepEqual(details.counts, { photos: 12, videos: 3, files: 0, audio: 0, links: 1, voice: 0, gifs: 0 });
  assert.ok(draws > drawsBeforeCounts);

  // Switching media-kind again preserves cached counts and makes 0 extra counts requests.
  await details.act("media-kind", "files");
  assert.deepEqual(
    details.rows.map((m) => m.id),
    ["files-1"],
  );
  assert.equal(details.counts.photos, 12);
  assert.equal(
    requests.filter((r) => r.body.action === "shared-media-counts").length,
    1,
  );

  // Re-opening shared media on the same chat restores cached counts immediately with 0 extra counts requests.
  await details.open("shared", chatA);
  assert.equal(details.counts.photos, 12);
  assert.equal(
    requests.filter((r) => r.body.action === "shared-media-counts").length,
    1,
  );
});

test("shared-media-counts failure does not block or fail shared-media row rendering", async (t) => {
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    if (body.action === "shared-media-counts") {
      return Response.json({ error: "counts unavailable" }, { status: 500 });
    }
    if (body.action === "shared-media") {
      return Response.json({
        messages: [{ id: "photo-9", text: "still works", kind: "text" }],
      });
    }
    return Response.json({});
  });

  const details = new TelegramDetails(
    () => {},
    async () => {},
  );
  const chat = { id: "tg:200", accountId: "tg", name: "Chat B", source: "Telegram" };

  await details.open("shared", chat);
  await tick();
  assert.equal(details.error, "");
  assert.equal(details.counts, undefined);
  assert.deepEqual(
    details.rows.map((m) => m.id),
    ["photo-9"],
  );
});

test("late shared-media-counts after switching chats caches for the original chat without clobbering the active chat", async (t) => {
  const countsA = Promise.withResolvers();
  const countsB = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : {};
    if (body.action === "shared-media-counts") {
      return url.includes("tg%3A1") ? countsA.promise : countsB.promise;
    }
    return Response.json({ messages: [] });
  });

  let draws = 0;
  const details = new TelegramDetails(
    () => {
      draws++;
    },
    async () => {},
  );
  const chatA = { id: "tg:1", accountId: "tg", name: "A", source: "Telegram" };
  const chatB = { id: "tg:2", accountId: "tg", name: "B", source: "Telegram" };

  await details.open("shared", chatA);
  await details.open("shared", chatB);
  const drawsOnB = draws;

  // Late counts for chatA arrive while viewing chatB: must not overwrite chatB's counts or redraw.
  countsA.resolve(Response.json({ photos: 5, videos: 0, files: 0, audio: 0, links: 0, voice: 0, gifs: 0 }));
  await tick();
  assert.equal(details.counts, undefined);
  assert.equal(draws, drawsOnB);

  // Returning to chatA restores the cached counts immediately.
  countsB.resolve(Response.json({ photos: 1, videos: 0, files: 0, audio: 0, links: 0, voice: 0, gifs: 0 }));
  await details.open("shared", chatA);
  assert.equal(details.counts.photos, 5);
});
