import test from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./ui/controls") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const button=()=>{};export const tool=()=>{};export const icon=()=>{};",
      };
    }
    if (specifier === "./messages") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const initials=(s)=>s.slice(0,2);export const telegramAvatar=()=>false;",
      };
    }
    if (specifier === "./ui/safe-link") {
      return {
        shortCircuit: true,
        url: "data:text/javascript,export const safeLink=(u)=>typeof u==='string'&&/^(https?:|\\/|blob:)/.test(u)?u:undefined;export const resolveVideoUrl=(u)=>u;",
      };
    }
    if (
      context.parentURL?.includes("/telegram/src/") &&
      specifier.startsWith(".") &&
      !/\.[a-z]+$/i.test(specifier)
    ) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const {
  SharedMediaExplorer,
  formatFileSize,
  formatDuration,
  formatCompactCount,
  extractPrimaryUrl,
  groupByMonth,
} = await import("../shared-media-modal.ts");
const { parseTelegramLink } = await import("../../telegram/src/ui/shared/telegramLink.ts");

test("SharedMediaExplorer helpers format sizes, durations, compact counts, URLs, and month groups", () => {
  assert.equal(formatFileSize(undefined), "");
  assert.equal(formatFileSize(512), "512 B");
  assert.equal(formatFileSize(2048), "2.0 KB");
  assert.equal(formatFileSize(918551), "897 KB");
  assert.equal(formatFileSize(1791521), "1.7 MB");

  assert.equal(formatCompactCount(0), "0");
  assert.equal(formatCompactCount(216), "216");
  assert.equal(formatCompactCount(1915), "1.9k");
  assert.equal(formatCompactCount(9588), "9.6k");
  assert.equal(formatCompactCount(12400), "12k");

  assert.deepEqual(parseTelegramLink("https://t.me/c/3912834527/132"), {
    peerId: "c:3912834527",
    messageId: 132,
  });
  assert.deepEqual(parseTelegramLink("https://t.me/c/3912834527/10/132"), {
    peerId: "c:3912834527",
    topicId: 10,
    messageId: 132,
  });
  assert.deepEqual(parseTelegramLink("https://t.me/durov/42"), {
    username: "durov",
    messageId: 42,
  });

  assert.equal(formatDuration(undefined), "");
  assert.equal(formatDuration(13.2), "0:13");
  assert.equal(formatDuration(125), "2:05");
  assert.equal(formatDuration(3665), "1:01:05");

  assert.equal(
    extractPrimaryUrl({
      id: "1",
      chatId: "c1",
      author: "A",
      text: "Check https://example.com/docs/guide.",
      kind: "text",
      timestamp: 1,
      mine: false,
    }),
    "https://example.com/docs/guide",
  );
  assert.equal(
    extractPrimaryUrl({
      id: "2",
      chatId: "c1",
      author: "A",
      text: "text",
      kind: "preview",
      timestamp: 1,
      mine: false,
      linkPreview: { url: "https://ozon.ru/item/123", title: "Item" },
    }),
    "https://ozon.ru/item/123",
  );

  const dec = Date.UTC(2026, 11, 4, 12, 0, 0);
  const nov = Date.UTC(2026, 10, 20, 12, 0, 0);
  const groups = groupByMonth([
    { id: "a", chatId: "c1", author: "A", text: "", kind: "photo", timestamp: dec, mine: false },
    { id: "b", chatId: "c1", author: "A", text: "", kind: "photo", timestamp: dec - 3600_000, mine: false },
    { id: "c", chatId: "c1", author: "A", text: "", kind: "photo", timestamp: nov, mine: false },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0].key, "2026-12");
  assert.equal(groups[0].items.length, 2);
  assert.equal(groups[1].key, "2026-11");
  assert.equal(groups[1].items.length, 1);
});

test("SharedMediaExplorer browses, caches tabs, searches server-side, steps lightbox, and jumps to message", async (t) => {
  const requests = [];
  const jumps = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const rawUrl = String(url);
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url: rawUrl, method: init?.method || "GET", body });
    if (body?.action === "shared-media-counts") {
      return new Response(
        JSON.stringify({ photos: 12, videos: 2, files: 3, audio: 0, links: 5, voice: 1, gifs: 0 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (body?.action === "shared-media" && body.kind === "photos") {
      return new Response(
        JSON.stringify({
          messages: [
            { id: "10", chatId: "tg:u:1", author: "Daria", text: "first", kind: "photo", timestamp: 2000, mine: false, attachment: "/api/chats/tg%3Au%3A1/messages/10/attachment" },
            { id: "9", chatId: "tg:u:1", author: "Daria", text: "second", kind: "photo", timestamp: 1000, mine: false, attachment: "/api/chats/tg%3Au%3A1/messages/9/attachment" },
          ],
          hasMore: true,
          nextOffset: { messageId: 9 },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (body?.action === "shared-media" && body.kind === "files") {
      return new Response(
        JSON.stringify({
          messages: [
            { id: "20", chatId: "tg:u:1", author: "Daria", text: "spec", kind: "file", fileName: "spec.pdf", timestamp: 3000, mine: false, attachment: "/api/chats/tg%3Au%3A1/messages/20/attachment" },
          ],
          hasMore: false,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (rawUrl.includes("/search?")) {
      return new Response(
        JSON.stringify({
          messages: [
            { id: "20", chatId: "tg:u:1", author: "Daria", text: "spec", kind: "file", fileName: "spec.pdf", timestamp: 3000, mine: false, attachment: "/api/chats/tg%3Au%3A1/messages/20/attachment" },
          ],
          cursor: null,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("{}", { status: 404 });
  });

  const chat = {
    id: "tg:u:1",
    accountId: "tg",
    source: "Telegram",
    name: "Daria",
    type: "Direct message",
    summary: "",
    unread: 0,
    muted: false,
    archived: false,
  };
  const explorer = new SharedMediaExplorer(
    () => {},
    async (chatId, mid) => {
      jumps.push([chatId, mid]);
    },
  );

  await explorer.open(chat);
  assert.equal(explorer.isOpen, true);
  assert.equal(explorer.rows.length, 2);
  assert.equal(explorer.hasMore, true);

  // Lightbox preview & stepping
  explorer.openPreview("10");
  assert.equal(explorer.previewId, "10");
  explorer.stepPreview(1);
  assert.equal(explorer.previewId, "9");
  explorer.closePreview();
  assert.equal(explorer.previewId, "");

  // Switching to files fetches once, switching back to photos reuses cache
  await explorer.selectKind("files");
  assert.equal(explorer.rows.length, 1);
  const beforeBack = requests.length;
  await explorer.selectKind("photos");
  assert.equal(requests.length, beforeBack, "expected cached photos tab without extra network call");
  assert.equal(explorer.rows.length, 2);

  // Explicit search load uses /search?kind=photos&q=first
  explorer.query = "first";
  await explorer.load(false);
  assert.ok(requests.some((r) => r.url.includes("/search?") && r.url.includes("kind=photos") && r.url.includes("q=first")));

  // Jump to message closes modal and invokes callback
  await explorer.jumpTo("10");
  assert.equal(explorer.isOpen, false);
  assert.deepEqual(jumps, [["tg:u:1", "10"]]);
});
