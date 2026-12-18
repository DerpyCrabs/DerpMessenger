// @vitest-environment happy-dom
import { mount, program, view } from "effectweb";
import { keyedContent } from "../ui/component";
import { describe, expect, it, vi } from "vitest";

import { Locator, TestHost } from "../tests/dom";
import { Effect } from "effect";
import type { Chat, Message } from "../types";
import { mergeMessages } from "../history";
import { observedImageSize, rememberMediaDims } from "../messages";
import { createTelegramMedia } from "../telegram-media";
import { safeLink } from "../ui/safe-link";
import { MediaUploads } from "./media-uploads";
import { previewUrlFor, probeFileMediaDims, renderTimeline, revokeFilePreviewUrl } from "./conversation";
import {
  SendLifecycle,
  isPendingMessage,
  normalizedComparableText,
  stripRocketQuotePrefix,
} from "./send-lifecycle";

type VNodeLike = {
  tag?: string;
  key?: string;
  attrs?: Record<string, string | undefined>;
  children?: unknown[];
};

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function collectNodes(
  node: unknown,
  predicate: (v: VNodeLike) => boolean,
  out: VNodeLike[] = [],
): VNodeLike[] {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) {
    for (const child of node) collectNodes(child, predicate, out);
    return out;
  }
  const v = node as VNodeLike;
  if (predicate(v)) out.push(v);
  if (Array.isArray(v.children)) {
    for (const child of v.children) collectNodes(child, predicate, out);
  }
  return out;
}

function makeChat(source: "Telegram" | "Rocket.Chat", id: string): Chat {
  return {
    id,
    accountId: source === "Telegram" ? "tg-1" : "rc-1",
    source,
    name: source === "Telegram" ? "Daria" : "General",
    type: source === "Telegram" ? "Direct message" : "Channel",
    summary: "",
    muted: false,
    archived: false,
    unread: 0,
    timestamp: 1_700_000_000_000,
  };
}

function makeConfirmed(overrides: Partial<Message> & { id: string; chatId: string }): Message {
  return {
    author: overrides.mine ? "Vyacheslav" : "Daria",
    text: "hello",
    timestamp: 1_700_000_000_000,
    mine: false,
    kind: "text",
    ...overrides,
  };
}

function makeOptimistic(
  chatId: string,
  requestId: string,
  text: string,
  timestamp: number,
  extra: Partial<Message> = {},
): Message {
  return {
    id: "outbox:" + requestId,
    requestId,
    chatId,
    text,
    author: "You",
    mine: true,
    timestamp,
    kind: "text",
    delivery: "queued",
    ...extra,
  };
}

function makeServerPending(
  chatId: string,
  requestId: string,
  text: string,
  created: number,
  parent?: string,
): Message {
  return {
    id: "outbox:" + requestId,
    requestId,
    chatId,
    author: "You",
    timestamp: created,
    mine: true,
    kind: "text",
    text,
    parent,
    delivery: "queued",
  };
}

describe("SendLifecycle targeted regressions", () => {
  it.each([
    "photo",
    "album",
    "video",
    "file",
    "caption",
    "round-video",
    "voice",
    "rocket",
  ] as const)(
    "keeps mounted %s content through upload, receipt and history refresh",
    async (kind) => {
      const chat = makeChat(kind === "rocket" ? "Rocket.Chat" : "Telegram", "room");
      const sends = new SendLifecycle();
      const controller = new AbortController();
      const uploads = new MediaUploads(
        sends,
        new Map(),
        () => {},
        () => {},
        () => {},
        controller.signal,
      );
      const parts = Array.from({ length: kind === "album" ? 2 : 1 }, (_, index) =>
        makeOptimistic(chat.id, "u", kind === "caption" ? "Caption" : "", 1700000000000, {
          id: "upload:u" + (index ? ":" + index : ""),
          kind: ["video", "round-video", "voice", "file"].includes(kind) ? kind : "image",
          fileName:
            kind === "file"
              ? "report.pdf"
              : kind.endsWith("video")
                ? "clip.mp4"
                : kind === "voice"
                  ? "voice.ogg"
                  : "photo.jpg",
          groupedId: kind === "album" ? "u" : undefined,
          attachment: kind === "file" ? undefined : "blob:local-" + index,
          media: { kind, width: 800, height: 420, size: 8192 },
          delivery: "sending",
        }),
      );
      sends.enqueueLocal("u", parts[0]!, {});
      const confirmed = parts.map((part, index) =>
        makeConfirmed({
          ...part,
          id: String(20 + index),
          text: part.text || part.fileName!,
          requestId: undefined,
          delivery: undefined,
          timestamp: part.timestamp + 300000,
          attachment: "/asset/" + index,
          groupedId: part.groupedId && "remote",
          kind: part.kind === "image" ? "photo" : part.kind,
          media: { kind, width: 600, height: 320, size: 8192 },
        }),
      );
      let rows = parts;
      const telegramMedia = createTelegramMedia({
        messages: () => rows,
        title: () => "Chat",
        signal: controller.signal,
      });
      const app = program({
        initial: parts,
        update: (_previous, messages: Message[]) => ({ model: messages }),
      });
      const root = document.createElement("div");
      const mounted = mount(
        root,
        view((messages: Message[]) => (
          <section>
            {renderTimeline({
              scope: "chat",
              rows: messages,
              chat,
              telegramMedia,
              allChats: [chat],
              activeMenuId: "",
              renderKeyFor: (id) => sends.renderKeyFor(id, chat.id),
            })}
          </section>
        )),
        app,
      );
      try {
        const article = root.querySelector("article")!;
        const media = Array.from(article.querySelectorAll("img, video, .file, .voice-player"));
        const styles = () =>
          Array.from(
            article.querySelectorAll(".picture, .album-item, .message-album-row, video"),
            (n) => n.getAttribute("style"),
          );
        const before = styles();
        expect(media.length).toBe(parts.length);
        const cancel = article.querySelector('.read-ticks [data-action="cancel-upload"]');
        expect(cancel?.getAttribute("data-value")).toBe("u");
        const initialClass = article.className;
        app.send(parts.map((part) => ({ ...part, uploadFinalizing: true })));
        expect(article.querySelector('[data-action="cancel-upload"]')).toBeNull();
        expect(article.className).toBe(initialClass);
        expect(styles()).toEqual(before);
        const bottomRows = article.querySelectorAll(".bubble-bottom-row").length;
        let released = 0;
        sends.confirmUpload("u", parts, confirmed);
        sends.cancelLocal("u");
        confirmed.forEach((row, i) => {
          if (kind !== "voice" && parts[i]!.attachment)
            uploads.retainPreview(row.attachment!, parts[i]!, () => released++);
        });
        for (const history of [confirmed, [], confirmed.map((row) => ({ ...row }))]) {
          rows = sends.composeTimeline(chat.id, history);
          expect(rows.map((row) => row.text)).toEqual(parts.map((part) => part.text));
          app.send(uploads.expand(rows));
          expect(root.querySelectorAll("article").length).toBe(1);
          expect(root.querySelector("article")).toBe(article);
          expect(article.dataset.message).toBe("20");
          expect(article.querySelector('[data-action="cancel-upload"]')).toBeNull();
          expect(article.querySelectorAll(".bubble-bottom-row").length).toBe(bottomRows);
          expect(styles()).toEqual(before);
          const current = article.querySelectorAll("img, video, .file, .voice-player");
          media.forEach((node, i) => {
            expect(current[i] === node).toBe(true);
            if (kind !== "file" && kind !== "voice")
              expect(node.getAttribute("src")).toBe(parts[i]!.attachment);
          });
          uploads.releaseDetachedPreviews(root);
          expect(released).toBe(0);
        }
        rows = [];
        app.send(uploads.expand(rows));
        uploads.releaseDetachedPreviews(root);
        expect(released).toBe(kind === "file" || kind === "voice" ? 0 : parts.length);
      } finally {
        controller.abort();
        await Effect.runPromise(mounted.close());
        await Effect.runPromise(app.close());
      }
    },
  );
  it("probes local image dimensions before optimistic render and preserves album/GIF/extreme-ratio sizing", async () => {
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(async () => ({ width: 1200, height: 600, close })));
    const file = new File([new Uint8Array([1, 2, 3])], "wide.png", { type: "image/png" });
    try {
      const dims = await probeFileMediaDims(file);
      const url = previewUrlFor(file)!;
      expect(dims).toEqual({ width: 1200, height: 600 });
      expect(observedImageSize(url)).toEqual({ width: 1200, height: 600 });
      expect(close).toHaveBeenCalledOnce();
    } finally {
      revokeFilePreviewUrl(file);
      vi.unstubAllGlobals();
    }

    const chat = makeChat("Telegram", "room");
    const blobA = "blob:album-observed-a";
    const blobB = "blob:album-observed-b";
    rememberMediaDims(blobA, 1600, 800);
    rememberMediaDims(blobB, 600, 900);
    const albumPending = [
      makeOptimistic(chat.id, "alb", "", 1700000000000, {
        id: "upload:alb",
        kind: "image",
        fileName: "a.jpg",
        groupedId: "alb",
        attachment: blobA,
        media: { kind: "image", size: 1000 },
        delivery: "sending",
      }),
      makeOptimistic(chat.id, "alb", "", 1700000000000, {
        id: "upload:alb:1",
        kind: "image",
        fileName: "b.jpg",
        groupedId: "alb",
        attachment: blobB,
        media: { kind: "image", size: 1000 },
        delivery: "sending",
      }),
    ];
    const albumConfirmed = [
      makeConfirmed({
        ...albumPending[0]!,
        id: "101",
        requestId: undefined,
        delivery: undefined,
        groupedId: "remote-alb",
        kind: "photo",
        attachment: "/api/chats/tg/messages/101/attachment",
        media: { kind: "photo", width: 1600, height: 800, size: 1000 },
      }),
      makeConfirmed({
        ...albumPending[1]!,
        id: "102",
        requestId: undefined,
        delivery: undefined,
        groupedId: "remote-alb",
        kind: "photo",
        attachment: "/api/chats/tg/messages/102/attachment",
        media: { kind: "photo", width: 600, height: 900, size: 1000 },
      }),
    ];
    const gifPending = makeOptimistic(chat.id, "gif", "", 1700000001000, {
      id: "upload:gif",
      kind: "image",
      fileName: "cat.gif",
      attachment: "blob:gif-local",
      media: { kind: "image", width: 800, height: 400, size: 2048 },
      delivery: "sending",
    });
    const gifConfirmed = makeConfirmed({
      id: "103",
      chatId: chat.id,
      text: "",
      mine: true,
      timestamp: gifPending.timestamp,
      kind: "animation",
      fileName: "cat.gif.mp4",
      attachment: "/api/chats/tg/messages/103/attachment",
      media: { kind: "animation", width: 800, height: 400, size: 2048 },
    });
    const tallPhoto = makeConfirmed({
      id: "104",
      chatId: chat.id,
      text: "",
      mine: true,
      timestamp: 1700000002000,
      kind: "photo",
      fileName: "tall.png",
      attachment: "/api/chats/tg/messages/104/attachment",
      media: { kind: "photo", width: 50, height: 500, size: 1000 },
    });
    const rcNoDimsUrl = "/api/chats/rc/messages/105/attachment?fileId=f1";
    rememberMediaDims(safeLink(rcNoDimsUrl)!, 1200, 800);
    const rcNoDims = makeConfirmed({
      id: "105",
      chatId: chat.id,
      text: "",
      mine: true,
      timestamp: 1700000003000,
      kind: "photo",
      fileName: "rc.png",
      attachment: rcNoDimsUrl,
    });

    const app = program({
      initial: [...albumPending, gifPending, tallPhoto, rcNoDims] as Message[],
      update: (_prev, next: Message[]) => ({ model: next }),
    });
    const root = document.createElement("div");
    const mounted = mount(
      root,
      view((messages: Message[]) => (
        <section>
          {renderTimeline({
            scope: "chat",
            rows: messages,
            chat,
            allChats: [chat],
            activeMenuId: "",
          })}
        </section>
      )),
      app,
    );
    try {
      const albumRowStyleBefore = root.querySelector(".message-album-row")?.getAttribute("style");
      const gifElBefore = root.querySelector<HTMLElement>('[data-message="upload:gif"] .picture')!;
      const gifStyleBefore = {
        width: gifElBefore.style.width,
        aspectRatio: gifElBefore.style.aspectRatio,
        bottomRows: root.querySelectorAll('[data-message="upload:gif"] .bubble-bottom-row').length,
      };
      const tallStyle = root.querySelector('[data-message="104"] .picture')?.getAttribute("style");
      expect(tallStyle).toContain("width:88px");
      expect(tallStyle).toContain("aspect-ratio:88/380");

      const rcPic = root.querySelector('[data-message="105"] .picture');
      expect(rcPic?.classList.contains("picture-pending")).toBe(false);
      expect(rcPic?.getAttribute("style")).toContain("width:400px");

      app.send([...albumConfirmed, gifConfirmed, tallPhoto, rcNoDims]);
      expect(root.querySelector(".message-album-row")?.getAttribute("style")).toBe(
        albumRowStyleBefore,
      );
      const gifElAfter = root.querySelector<HTMLElement>('[data-message="103"] .picture')!;
      expect({
        width: gifElAfter.style.width,
        aspectRatio: gifElAfter.style.aspectRatio,
        bottomRows: root.querySelectorAll('[data-message="103"] .bubble-bottom-row').length,
      }).toEqual(gifStyleBefore);
    } finally {
      await Effect.runPromise(mounted.close());
      await Effect.runPromise(app.close());
    }
  });
  it("preserves Rocket.Chat attachment captions, missing server dimensions, and pending video/quote placeholders", async () => {
    const rcChat = makeChat("Rocket.Chat", "room");
    const sends = new SendLifecycle();
    const pending = makeOptimistic(rcChat.id, "rc-cap", "Photo caption", 1700000000000, {
      id: "upload:rc-cap",
      kind: "image",
      fileName: "shot.png",
      attachment: "blob:rc-cap",
      media: { kind: "image", width: 1000, height: 500, size: 4096 },
      delivery: "sending",
    });
    sends.enqueueLocal("rc-cap", pending, {});
    const confirmed = makeConfirmed({
      id: "rc-201",
      chatId: rcChat.id,
      text: "",
      mine: true,
      timestamp: pending.timestamp + 2000,
      kind: "photo",
      fileName: "shot.png",
      attachment: "/api/chats/rc/messages/rc-201/attachment?fileId=f1",
      raw: {
        attachments: [
          {
            title: "shot.png",
            description: "Photo caption",
            image_url: "/api/chats/rc/messages/rc-201/attachment?fileId=f1",
          },
        ],
      },
    });
    sends.confirmUpload("rc-cap", [pending], [confirmed]);
    sends.cancelLocal("rc-cap");
    const [composed] = sends.composeTimeline(rcChat.id, [confirmed]);
    expect(composed?.text).toBe("Photo caption");
    expect(composed?.media?.width).toBe(1000);
    expect(composed?.media?.height).toBe(500);

    const pendingVideo = makeConfirmed({
      id: "rc-202",
      chatId: rcChat.id,
      text: "",
      mine: true,
      timestamp: 1700000004000,
      kind: "video",
      fileName: "clip.mp4",
      attachment: "/api/chats/rc/messages/rc-202/attachment?fileId=v1",
    });
    const quoteWithoutDims = makeConfirmed({
      id: "rc-203",
      chatId: rcChat.id,
      text: "Look",
      mine: true,
      timestamp: 1700000005000,
      kind: "text",
      raw: {
        attachments: [
          {
            author_name: "Alice",
            title: "quoted.png",
            image_url: "/api/chats/rc/messages/rc-200/attachment?fileId=q1",
          },
        ],
      },
    });
    const app = program({
      initial: [composed!, pendingVideo, quoteWithoutDims] as Message[],
      update: (_prev, next: Message[]) => ({ model: next }),
    });
    const root = document.createElement("div");
    const mounted = mount(
      root,
      view((messages: Message[]) => (
        <section>
          {renderTimeline({
            scope: "chat",
            rows: messages,
            chat: rcChat,
            allChats: [rcChat],
            activeMenuId: "",
          })}
        </section>
      )),
      app,
    );
    try {
      expect(root.querySelectorAll('[data-message="rc-201"] .bubble-bottom-row').length).toBe(0);
      expect(root.querySelector('[data-message="rc-201"] .picture')?.getAttribute("style")).toContain(
        "width:400px",
      );
      expect(root.querySelector('[data-message="rc-202"] video')?.getAttribute("data-video-pending")).toBe(
        "true",
      );
      expect(
        root
          .querySelector('[data-message="rc-203"] .rc-attachment-picture')
          ?.classList.contains("picture-pending"),
      ).toBe(true);
    } finally {
      await Effect.runPromise(mounted.close());
      await Effect.runPromise(app.close());
    }
  });
  it.each(["Telegram", "Rocket.Chat"] as const)(
    "updates one mounted %s history while the chat and queue keep their identities",
    async (source) => {
      const chat = makeChat(source, "room");
      const rows: Message[] = [];
      const pending = makeOptimistic(chat.id, "queued-one", "queued text", 1700000000000);
      const confirmed = makeConfirmed({
        id: "41",
        chatId: chat.id,
        text: pending.text,
        mine: true,
        timestamp: pending.timestamp,
      });
      const app = program({
        initial: 0,
        update: (revision, _event: "changed") => ({ model: revision + 1 }),
      });
      const root = document.createElement("div");
      const history = () =>
        renderTimeline({
          scope: "chat",
          rows,
          chat,
          allChats: [chat],
          activeMenuId: "",
          renderKeyFor: (id) => (id === confirmed.id ? pending.id : id),
        });
      const mounted = mount(
        root,
        view((_revision: number) => keyedContent(chat.id, <section>{history()}</section>)),
        app,
      );
      try {
        const timeline = root.querySelector("section");
        rows.push(pending);
        app.send("changed");
        const article = root.querySelector("article");
        expect(article?.dataset.message).toBe(pending.id);
        expect(article?.querySelector('[aria-label="Queued"]')).toBeTruthy();
        pending.delivery = "sending";
        app.send("changed");
        expect(article?.querySelector('[aria-label="Sending"]')).toBeTruthy();
        rows[0] = confirmed;
        app.send("changed");
        expect(root.querySelector("section")).toBe(timeline);
        expect(root.querySelector("article")).toBe(article);
        expect(article?.dataset.message).toBe("41");
        expect(article?.querySelector(".pending")).toBeNull();
        confirmed.emojiCounts = { "👍": 1 };
        confirmed.myEmoji = ["👍"];
        app.send("changed");
        expect(article?.textContent).toContain("👍");
        confirmed.emojiCounts = {};
        confirmed.pinned = true;
        rows.unshift(
          makeConfirmed({ id: "40", chatId: chat.id, timestamp: pending.timestamp - 5000 }),
        );
        app.send("changed");
        expect(root.querySelector('[data-message="41"]')).toBe(article);
        expect(article?.textContent).not.toContain("👍");
        expect(article?.querySelector('[title="Pinned"]')).toBeTruthy();
      } finally {
        await Effect.runPromise(mounted.close());
        await Effect.runPromise(app.close());
      }
    },
  );
  it("never vanishes or duplicates during the missed-SSE -> empty GET /outbox -> delayed GET /messages sequence", () => {
    const chatId = "tg-1:u:6070615";
    const sends = new SendLifecycle();
    const baseMsg = makeConfirmed({
      id: "1330364",
      chatId,
      text: "earlier",
      timestamp: 1_700_000_010_000,
      mine: true,
    });
    let historyMessages: Message[] = [baseMsg];

    const reqId = "6309b314-064c-499e-952a-597e184a8bc3";
    const optimistic = makeOptimistic(chatId, reqId, "hello world", 1_700_000_020_583);
    sends.enqueueLocal(reqId, optimistic, { id: reqId, text: "hello world" }, ["1330364"]);

    // 1. POST /outbox returns 202 queued.
    const outcome = sends.onPostOutboxResponse(
      chatId,
      reqId,
      makeServerPending(chatId, reqId, "hello world", 1_700_000_020_584),
      historyMessages,
    );
    expect(outcome.kind).toBe("queued");
    let rows = sends.composeTimeline(chatId, historyMessages);
    expect(rows.map((r) => r.text)).toEqual(["earlier", "hello world"]);
    expect(rows[1]!.delivery).toBe("queued");

    // 2. Server delivers at +189ms, SSE is missed, 2s later GET /outbox returns [].
    const loadResult = sends.onQueueLoaded(chatId, [], historyMessages, 1_700_000_022_622);
    expect(loadResult.clearedRequestIds).toEqual([reqId]);
    expect(loadResult.needsReload).toBe(true);

    // CRITICAL: Message MUST remain visible (in settlingSends) while history.reload() is in-flight!
    rows = sends.composeTimeline(chatId, historyMessages);
    expect(rows.map((r) => r.text)).toEqual(["earlier", "hello world"]);
    expect(rows[1]!.delivery).toBe("sending");
    expect(sends.renderKeyFor(rows[1]!.id)).toBe("outbox:" + reqId);

    // 3. 176ms later GET /messages returns the confirmed message (floored timestamp).
    const confirmed = makeConfirmed({
      id: "1330365",
      chatId,
      text: "hello world",
      timestamp: 1_700_000_020_000,
      mine: true,
    });
    historyMessages = mergeMessages([...historyMessages, confirmed]);
    sends.reconcileWithHistory(chatId, historyMessages, 1_700_000_022_798);

    rows = sends.composeTimeline(chatId, historyMessages);
    expect(rows.map((r) => r.id)).toEqual(["1330364", "1330365"]);
    expect(rows[1]!.delivery).toBeUndefined();
    expect(sends.renderKeyFor("1330365")).toBe("outbox:" + reqId);
    expect(sends.settlingSends.size).toBe(0);
  });

  it("handles fast-path POST /outbox 200 confirmed response followed by duplicate SSE events", () => {
    const chatId = "tg-1:u:42";
    const sends = new SendLifecycle();
    let historyMessages: Message[] = [
      makeConfirmed({ id: "100", chatId, text: "prev", timestamp: 1_700_000_000_000 }),
    ];
    const reqId = "fast-req-1";
    const opt = makeOptimistic(chatId, reqId, "fast msg", 1_700_000_005_320);
    sends.enqueueLocal(reqId, opt, { id: reqId, text: "fast msg" }, ["100"]);

    const confirmed = makeConfirmed({
      id: "101",
      chatId,
      text: "fast msg",
      timestamp: 1_700_000_005_000,
      mine: true,
    });
    const outcome = sends.onPostOutboxResponse(chatId, reqId, confirmed, historyMessages);
    expect(outcome.kind).toBe("confirmed");
    historyMessages = mergeMessages([...historyMessages, confirmed]);

    // Subsequent duplicate SSE message-delivered, message-live, and stale GET /outbox
    sends.onMessageDelivered(chatId, confirmed, reqId);
    sends.onMessageLive(chatId, confirmed);
    sends.onQueueLoaded(
      chatId,
      [makeServerPending(chatId, reqId, "fast msg", 1_700_000_005_320)],
      historyMessages,
    );

    const rows = sends.composeTimeline(chatId, historyMessages);
    expect(rows.map((r) => r.id)).toEqual(["100", "101"]);
    expect(sends.renderKeyFor("101")).toBe("outbox:" + reqId);
    expect(rows[1]!.delivery).toBeUndefined();
  });

  it("preserves exact order for rapid-fire identical messages even with negative server clock skew", () => {
    const chatId = "rc-1:room-1";
    const sends = new SendLifecycle();
    let historyMessages: Message[] = [
      makeConfirmed({
        id: "rc-prev",
        chatId,
        text: "ok",
        timestamp: 1_700_000_010_000,
        mine: true,
      }),
    ];

    const opt1 = makeOptimistic(chatId, "r1", "ok", 1_700_000_010_100);
    const opt2 = makeOptimistic(chatId, "r2", "ok", 1_700_000_010_200);
    sends.enqueueLocal("r1", opt1, { id: "r1", text: "ok" }, ["rc-prev"]);
    sends.enqueueLocal("r2", opt2, { id: "r2", text: "ok" }, ["rc-prev"]);

    // Even if server clock is 4s behind rc-prev, confirmed r1 must NOT jump before rc-prev!
    const conf1 = makeConfirmed({
      id: "rc-m1",
      chatId,
      text: "ok",
      timestamp: 1_700_000_006_000,
      mine: true,
    });
    const live1 = sends.onMessageLive(chatId, conf1);
    expect(live1.matchedRequestId).toBe("r1");
    historyMessages = mergeMessages([...historyMessages, live1.message]);

    let rows = sends.composeTimeline(chatId, historyMessages);
    expect(rows.map((r) => sends.renderKeyFor(r.id))).toEqual([
      "rc-prev",
      "outbox:r1",
      "outbox:r2",
    ]);

    // r2 confirms with server timestamp also skewed behind rc-prev.
    const conf2 = makeConfirmed({
      id: "rc-m2",
      chatId,
      text: "ok",
      timestamp: 1_700_000_006_500,
      mine: true,
    });
    historyMessages = mergeMessages([...historyMessages, conf2]);
    sends.reconcileWithHistory(chatId, historyMessages);

    rows = sends.composeTimeline(chatId, historyMessages);
    expect(rows.map((r) => r.id)).toEqual(["rc-prev", "rc-m1", "rc-m2"]);
    expect(rows.map((r) => sends.renderKeyFor(r.id))).toEqual([
      "rc-prev",
      "outbox:r1",
      "outbox:r2",
    ]);
  });

  it("matches Rocket.Chat quoted messages and preserves quote attachment across queued -> settling -> confirmed", () => {
    const chatId = "rc-1:room-q";
    const sends = new SendLifecycle();
    const quoteAttachment = [
      { author_name: "Alice", text: "Original", ts: "2026-12-06T09:00:00.000Z" },
    ];
    let historyMessages: Message[] = [
      makeConfirmed({ id: "rc-orig", chatId, text: "Original", timestamp: 1_700_000_000_000 }),
    ];
    const opt = makeOptimistic(chatId, "rq1", "Sounds good", 1_700_000_005_000, {
      raw: { attachments: quoteAttachment },
    });
    sends.enqueueLocal("rq1", opt, { id: "rq1", text: "Sounds good", quoteMessageId: "rc-orig" }, [
      "rc-orig",
    ]);

    // 202 queued strips raw.attachments — SendLifecycle must preserve it!
    const queuedOutcome = sends.onPostOutboxResponse(
      chatId,
      "rq1",
      makeServerPending(chatId, "rq1", "Sounds good", 1_700_000_005_100),
      historyMessages,
    );
    expect(queuedOutcome.kind).toBe("queued");
    let rows = sends.composeTimeline(chatId, historyMessages);
    expect(rows[1]!.raw?.attachments).toEqual(quoteAttachment);

    // message-live arrives with Rocket.Chat quote link prefix prepended to text!
    const liveMsg = makeConfirmed({
      id: "rc-quoted-1",
      chatId,
      text: "[ ](https://rc.example.com/channel/general?msg=rc-orig) Sounds good",
      timestamp: 1_700_000_005_200,
      mine: true,
      raw: { attachments: quoteAttachment },
    });
    expect(stripRocketQuotePrefix(liveMsg.text)).toBe("Sounds good");
    const matched = sends.onMessageLive(chatId, liveMsg);
    expect(matched.matchedRequestId).toBe("rq1");
    historyMessages = mergeMessages([...historyMessages, matched.message]);

    rows = sends.composeTimeline(chatId, historyMessages);
    expect(rows.map((r) => r.id)).toEqual(["rc-orig", "rc-quoted-1"]);
    expect(sends.renderKeyFor("rc-quoted-1")).toBe("outbox:rq1");
    expect(rows[1]!.raw?.attachments).toEqual(quoteAttachment);
  });

  it("keeps sidebar pending preview spinner continuous across local -> queued -> settling", () => {
    const chatId = "tg-1:u:99";
    const sends = new SendLifecycle();
    const opt = makeOptimistic(chatId, "sb1", "ping", 1_700_000_005_000);
    sends.enqueueLocal("sb1", opt, { id: "sb1", text: "ping" }, []);

    expect(sends.sidebarPendingPreviews(() => true).get(chatId)?.requestId).toBe("sb1");

    // Transition to server queued
    sends.onPostOutboxResponse(
      chatId,
      "sb1",
      makeServerPending(chatId, "sb1", "ping", 1_700_000_005_050),
      [],
    );
    expect(sends.sidebarPendingPreviews(() => true).get(chatId)?.requestId).toBe("sb1");

    // Transition to settling (loadQueue returned empty before history reload)
    sends.onQueueLoaded(chatId, [], []);
    expect(sends.sidebarPendingPreviews(() => true).get(chatId)?.requestId).toBe("sb1");

    // Confirmed delivery clears preview
    sends.onMessageDelivered(
      chatId,
      makeConfirmed({ id: "501", chatId, text: "ping", timestamp: 1_700_000_005_000, mine: true }),
      "sb1",
    );
    expect(sends.sidebarPendingPreviews(() => true).has(chatId)).toBe(false);
  });

  it("renders identical layout structure on pending -> sent -> read (only .read-ticks icon & placeholder visibility change)", async () => {
    for (const source of ["Telegram", "Rocket.Chat"] as const) {
      const chat = makeChat(source, source === "Telegram" ? "tg-1:u:7" : "rc-1:ch-7");
      const prev = makeConfirmed({
        id: source === "Telegram" ? "500" : "rc-500",
        chatId: chat.id,
        text: "first",
        timestamp: 1_700_000_000_000,
        mine: true,
      });
      const reqId = "visual-req";
      const pending = makeOptimistic(chat.id, reqId, "second", 1_700_000_005_000);
      const sent = makeConfirmed({
        id: source === "Telegram" ? "501" : "rc-501",
        chatId: chat.id,
        text: "second",
        timestamp: 1_700_000_005_000,
        mine: true,
        raw: source === "Rocket.Chat" ? { unread: true } : undefined,
      });
      const renderKeyFor = (id: string) => (id === sent.id ? "outbox:" + reqId : id);

      const inspectTree = async (rows: Message[]) => {
        const Host = (_props: {}) => (
          <div>
            {renderTimeline({
              rows,
              scope: "chat",
              chat,
              allChats: [chat],
              activeMenuId: "",
              renderKeyFor,
            })}
          </div>
        );
        return await Effect.gen(function* () {
          const root = yield* TestHost.mount(Host({}));
          yield* TestHost.settle;
          const articles = root.all(Locator.tag("article"));
          const second = articles[1]!;
          const hover = collectNodes(second, (v) =>
            (v.attrs?.class || "").includes("message-hover-actions"),
          )[0]!;
          const hoverButtons = collectNodes(hover, (v) => v.tag === "button");
          const hoverTimes = collectNodes(hover, (v) => v.tag === "time");
          const ticks = collectNodes(second, (v) =>
            (v.attrs?.class || "").includes("read-ticks"),
          )[0]!;
          return {
            articleCount: articles.length,
            articleClass: second.attrs?.class || "",
            hoverClass: hover.attrs?.class || "",
            hoverButtonCount: hoverButtons.length,
            hoverTimeCount: hoverTimes.length,
            ticksClass: ticks.attrs?.class || "",
            ticksLabel: ticks.attrs?.["aria-label"] || "",
            dataMessages: articles.map((a) => a.attrs?.["data-message"]),
          };
        }).pipe(Effect.scoped, Effect.runPromise);
      };

      const pState = await inspectTree([prev, pending]);
      const sState = await inspectTree([prev, sent]);

      expect(pState.articleCount).toBe(2);
      expect(sState.articleCount).toBe(2);
      // Same row grouping/outgoing classes & stable reconciliation key!
      expect(pState.articleClass).toBe(sState.articleClass);
      expect(renderKeyFor(pending.id)).toBe("outbox:" + reqId);
      expect(renderKeyFor(sent.id)).toBe("outbox:" + reqId);
      expect(pState.dataMessages).toEqual([prev.id, pending.id]);
      expect(sState.dataMessages).toEqual([prev.id, sent.id]);

      // Exact same hover-actions children count (same buttons + time -> 0px box shift!)
      expect(pState.hoverButtonCount).toBe(sState.hoverButtonCount);
      expect(pState.hoverTimeCount).toBe(1);
      expect(sState.hoverTimeCount).toBe(1);
      expect(pState.hoverClass).toContain("message-more-placeholder");
      expect(sState.hoverClass).not.toContain("message-more-placeholder");

      // Delivery tick transitions cleanly from pending spinner -> sent check!
      expect(pState.ticksClass).toContain("pending");
      expect(sState.ticksClass).toContain("sent");
      expect(sState.ticksLabel).toBe("Sent");
    }
  });
});

describe("SendLifecycle randomized interleaving fuzzer (350 sessions)", () => {
  type SendSpec = {
    requestId: string;
    confirmedId: string;
    text: string;
    parent?: string;
    replyQuote?: string;
    formats?: Message["formats"];
    quoteAttachment?: Array<Record<string, unknown>>;
    serverText: string;
    optimisticTs: number;
    serverTs: number;
    enqueued: boolean;
  };

  type FuzzEvent = {
    at: number;
    seq: number;
    kind: string;
    run: () => void;
  };

  it("maintains zero disappearance, zero duplicates, stable order, stable renderKey, and identical visual metadata across all delay/response permutations", () => {
    const TOTAL_SESSIONS = 350;
    let totalStepsChecked = 0;

    for (let seed = 1; seed <= TOTAL_SESSIONS; seed++) {
      const rand = mulberry32(seed * 7919 + 17);
      const isTelegram = rand() < 0.6;
      const chatId = isTelegram ? `tg-1:u:${100 + seed}` : `rc-1:room-${seed}`;
      const chat = makeChat(isTelegram ? "Telegram" : "Rocket.Chat", chatId);
      const sends = new SendLifecycle();

      const baseTime = 1_700_000_000_000;
      let nextTgId = 1000;
      let nextRcSeq = 1;

      // Seed 2-4 pre-existing confirmed messages (within recent 10s so grouping is realistic).
      const preCount = 2 + Math.floor(rand() * 3);
      const preMessages: Message[] = [];
      for (let i = 0; i < preCount; i++) {
        preMessages.push(
          makeConfirmed({
            id: isTelegram ? String(nextTgId++) : `rc-base-${nextRcSeq++}`,
            chatId,
            text: i === preCount - 1 ? "ok" : `base-${i}`,
            timestamp: baseTime + i * 2000,
            mine: rand() < 0.5,
          }),
        );
      }

      // Simulated client Conversation state (mirrors client/history.ts including liveRecent).
      let historyMessages: Message[] = [...preMessages];
      const liveRecent: Array<{ message: Message; seenAt: number }> = [];
      let simNow = baseTime + preCount * 2000 + 500;

      const applyDeliveredToHistory = (msg: Message) => {
        const idx = liveRecent.findIndex((e) => e.message.id === msg.id);
        if (idx >= 0) liveRecent.splice(idx, 1);
        liveRecent.push({ message: msg, seenAt: simNow });
        historyMessages = mergeMessages([...historyMessages, msg]);
        sends.reconcileWithHistory(chatId, historyMessages, simNow);
      };

      const applyReloadToHistory = (serverRows: Message[]) => {
        const loadedIds = new Set(serverRows.map((m) => m.id));
        const keptRecent = liveRecent.filter(
          (e) => simNow - e.seenAt < 15_000 && !loadedIds.has(e.message.id),
        );
        historyMessages = mergeMessages([...serverRows, ...keptRecent.map((e) => e.message)]);
        sends.reconcileWithHistory(chatId, historyMessages, simNow);
      };

      // Server-side ground truth state.
      const serverOutbox = new Map<string, Message>();
      const serverHistory: Message[] = [...preMessages];

      // Create 1..5 sends for this session.
      const sendCount = 1 + Math.floor(rand() * 5);
      const specs: SendSpec[] = [];
      const baseClockSkewMs = Math.floor((rand() - 0.5) * 10_000); // ±5s clock skew!

      let enqueueCursor = simNow;
      for (let i = 0; i < sendCount; i++) {
        const requestId = `req-${seed}-${i}`;
        const confirmedId = isTelegram ? String(nextTgId++) : `rc-sent-${nextRcSeq++}`;
        // Include duplicate texts ("ok"), unique texts, replies, mentions, Rocket.Chat quotes!
        const variant = Math.floor(rand() * 5);
        const text =
          variant === 0
            ? "ok"
            : variant === 1
              ? "same-text"
              : variant === 2
                ? `reply-${i}`
                : variant === 3
                  ? `@alice ping ${i}`
                  : `msg-${seed}-${i}`;
        const isTgReply = isTelegram && variant === 2;
        const isTgMention = isTelegram && variant === 3;
        const isRcQuote = !isTelegram && variant === 2;
        const parent = isTgReply ? preMessages[0]!.id : undefined;
        const replyQuote = isTgReply ? preMessages[0]!.text : undefined;
        const formats: Message["formats"] | undefined = isTgMention
          ? [{ kind: "mentionName", offset: 0, length: 6, userId: "42" }]
          : undefined;
        const quoteAttachment = isRcQuote
          ? [
              {
                author_name: preMessages[0]!.author,
                text: preMessages[0]!.text,
                ts: "2026-12-06T09:00:00.000Z",
              },
            ]
          : undefined;
        const serverText = isRcQuote
          ? `[ ](https://rc.local/channel/general?msg=${preMessages[0]!.id}) ${text}`
          : text;
        enqueueCursor += 20 + Math.floor(rand() * 150);
        const optimisticTs = enqueueCursor;
        // Telegram floors to seconds; both can have clock skew.
        const rawServerTs = optimisticTs + baseClockSkewMs + i * 50;
        const serverTs = isTelegram ? Math.floor(rawServerTs / 1000) * 1000 : rawServerTs;

        specs.push({
          requestId,
          confirmedId,
          text,
          parent,
          replyQuote,
          formats,
          quoteAttachment,
          serverText,
          optimisticTs,
          serverTs,
          enqueued: false,
        });
      }

      // Track baseline visual fingerprint per send & monotonic delivery state (0=loading, 1=sent).
      type VisualFingerprint = {
        comparableText: string;
        mine: boolean;
        parent: string;
        replyQuote: string;
        formatsLen: number;
        hasQuoteAttachment: boolean;
      };
      const initialFingerprints = new Map<string, VisualFingerprint>();
      const deliveryStage = new Map<string, number>(); // 0 = pending, 1 = confirmed

      const assertInvariants = (stepLabel: string) => {
        totalStepsChecked++;
        const rows = sends.composeTimeline(chatId, historyMessages, undefined, simNow);
        const activeSpecs = specs.filter((s) => s.enqueued);

        // 1. Every pre-existing message and every enqueued send appears EXACTLY ONCE.
        const indicesByReq = new Map<string, number>();
        for (const pre of preMessages) {
          const matches = rows.filter((r) => r.id === pre.id);
          expect(matches.length, `seed=${seed} step=${stepLabel}: pre ${pre.id}`).toBe(1);
        }

        // Also verify no stray duplicate rows exist beyond [preMessages..., activeSpecs...].
        expect(rows.length, `seed=${seed} step=${stepLabel}: total row count`).toBe(
          preMessages.length + activeSpecs.length,
        );

        for (const spec of activeSpecs) {
          const matches: Array<{ row: Message; index: number }> = [];
          rows.forEach((row, index) => {
            if (sends.renderKeyFor(row.id) === "outbox:" + spec.requestId) {
              matches.push({ row, index });
            }
          });
          expect(
            matches.length,
            `seed=${seed} step=${stepLabel}: send ${spec.requestId} count=${matches.length}`,
          ).toBe(1);

          const { row, index } = matches[0]!;
          indicesByReq.set(spec.requestId, index);

          // 3. Stable DOM identity: renderKey MUST stay "outbox:" + requestId!
          expect(
            sends.renderKeyFor(row.id),
            `seed=${seed} step=${stepLabel}: renderKey for ${spec.requestId}`,
          ).toBe("outbox:" + spec.requestId);

          // 4. Visual metadata MUST remain identical across all transitions!
          const fp: VisualFingerprint = {
            comparableText: normalizedComparableText(row.text),
            mine: row.mine,
            parent: row.parent || "",
            replyQuote: row.replyQuote || "",
            formatsLen: row.formats?.length ?? 0,
            hasQuoteAttachment: Boolean(row.raw?.attachments?.length),
          };
          const prevFp = initialFingerprints.get(spec.requestId);
          if (!prevFp) {
            initialFingerprints.set(spec.requestId, fp);
          } else {
            expect(fp, `seed=${seed} step=${stepLabel}: visual drift on ${spec.requestId}`).toEqual(
              prevFp,
            );
          }

          // 5. Monotonic delivery transition: loading (0) -> confirmed (1), NEVER regresses!
          const stage = isPendingMessage(row) ? 0 : 1;
          const prevStage = deliveryStage.get(spec.requestId) ?? 0;
          expect(
            stage,
            `seed=${seed} step=${stepLabel}: delivery regressed on ${spec.requestId}`,
          ).toBeGreaterThanOrEqual(prevStage);
          deliveryStage.set(spec.requestId, stage);
        }

        // 2. Relative order of [preMessages..., activeSpecs...] NEVER changes!
        let prevIndex = -1;
        for (const pre of preMessages) {
          const idx = rows.findIndex((r) => r.id === pre.id);
          expect(idx, `seed=${seed} step=${stepLabel}: pre order`).toBeGreaterThan(prevIndex);
          prevIndex = idx;
        }
        for (const spec of activeSpecs) {
          const idx = indicesByReq.get(spec.requestId)!;
          expect(
            idx,
            `seed=${seed} step=${stepLabel}: send order ${spec.requestId}`,
          ).toBeGreaterThan(prevIndex);
          prevIndex = idx;
        }
      };

      // Build randomized event timeline!
      const events: FuzzEvent[] = [];
      let seq = 0;
      const schedule = (at: number, kind: string, run: () => void) => {
        events.push({ at, seq: seq++, kind, run });
      };

      let deliverTimeCursor = simNow + 80;
      for (const spec of specs) {
        const enqueueAt = spec.optimisticTs;
        const postDelay = 10 + Math.floor(rand() * 250);
        const postAt = enqueueAt + postDelay;
        const deliverAt = Math.max(deliverTimeCursor, enqueueAt + 30) + Math.floor(rand() * 200);
        deliverTimeCursor = deliverAt + 5;

        const confirmedMsg = makeConfirmed({
          id: spec.confirmedId,
          chatId,
          text: spec.serverText,
          timestamp: spec.serverTs,
          mine: true,
          parent: spec.parent,
          replyQuote: spec.replyQuote,
          formats: spec.formats,
          raw: spec.quoteAttachment ? { attachments: spec.quoteAttachment } : undefined,
        });

        const serverPending = makeServerPending(
          chatId,
          spec.requestId,
          spec.text,
          spec.serverTs - 10,
          spec.parent,
        );

        // Step A: Client submits optimistic send.
        schedule(enqueueAt, `enqueue:${spec.requestId}`, () => {
          spec.enqueued = true;
          const opt = makeOptimistic(chatId, spec.requestId, spec.text, spec.optimisticTs, {
            parent: spec.parent,
            replyQuote: spec.replyQuote,
            formats: spec.formats,
            raw: spec.quoteAttachment ? { attachments: spec.quoteAttachment } : undefined,
          });
          sends.enqueueLocal(
            spec.requestId,
            opt,
            { id: spec.requestId, text: spec.text },
            historyMessages.map((m) => m.id),
          );
          const entry = sends.localSends.get(spec.requestId);
          if (entry) entry.message.delivery = "sending";
          serverOutbox.set(spec.requestId, serverPending);
        });

        // Optional transient failure + retry before POST /outbox succeeds!
        if (rand() < 0.2) {
          schedule(
            enqueueAt + Math.floor(postDelay / 2),
            `transient-retry:${spec.requestId}`,
            () => {
              const entry = sends.localSends.get(spec.requestId);
              if (entry) entry.message.delivery = "queued";
            },
          );
        }

        // Step B: Server actually delivers message to provider.
        schedule(deliverAt, `server-deliver:${spec.requestId}`, () => {
          serverOutbox.delete(spec.requestId);
          serverHistory.push(confirmedMsg);
        });

        // Step C: POST /outbox response (randomly 202 queued, 200 confirmed fast-path, or 200 delivery:"sent" replay!).
        const postMode = rand();
        schedule(postAt, `post-outbox:${spec.requestId}`, () => {
          if (!sends.localSends.has(spec.requestId) && !sends.hasTrackedRequest(spec.requestId))
            return;
          const accepted =
            postMode < 0.35
              ? confirmedMsg
              : postMode < 0.85
                ? serverPending
                : { ...serverPending, delivery: "sent" as unknown as Message["delivery"] };
          const outcome = sends.onPostOutboxResponse(
            chatId,
            spec.requestId,
            accepted,
            historyMessages,
            simNow,
          );
          if (outcome.kind === "confirmed") {
            applyDeliveredToHistory(outcome.message);
          }
        });

        // Step D: SSE message-delivered (randomly before POST, after POST, duplicated, or DROPPED!).
        const dropDelivered = rand() < 0.35;
        if (!dropDelivered) {
          const sseDeliveredAt = deliverAt + Math.floor((rand() - 0.2) * 180);
          schedule(
            Math.max(enqueueAt + 1, sseDeliveredAt),
            `sse-delivered:${spec.requestId}`,
            () => {
              const enriched = sends.onMessageDelivered(
                chatId,
                confirmedMsg,
                spec.requestId,
                simNow,
              );
              applyDeliveredToHistory(enriched);
            },
          );
          if (rand() < 0.25) {
            schedule(
              Math.max(enqueueAt + 2, sseDeliveredAt + 40),
              `sse-delivered-dup:${spec.requestId}`,
              () => {
                const enriched = sends.onMessageDelivered(
                  chatId,
                  confirmedMsg,
                  spec.requestId,
                  simNow,
                );
                applyDeliveredToHistory(enriched);
              },
            );
          }
        }

        // Step E: SSE message-live (randomly early, late, or DROPPED!).
        const dropLive = rand() < 0.35;
        if (!dropLive) {
          const sseLiveAt = deliverAt + Math.floor((rand() - 0.3) * 220);
          schedule(Math.max(enqueueAt + 1, sseLiveAt), `sse-live:${spec.requestId}`, () => {
            const { message } = sends.onMessageLive(chatId, confirmedMsg, simNow);
            applyDeliveredToHistory(message);
          });
        }

        // Step F: Random GET /outbox (loadQueue) returning either stale or current server outbox.
        const staleSnapshotAtQueue = rand() < 0.4;
        const queueAt = Math.max(enqueueAt + 5, deliverAt + Math.floor((rand() - 0.4) * 300));
        schedule(queueAt, `load-queue:${spec.requestId}`, () => {
          const items = staleSnapshotAtQueue
            ? [serverPending, ...serverOutbox.values()]
            : [...serverOutbox.values()];
          sends.onQueueLoaded(chatId, items, historyMessages, simNow);
        });

        // Step G: Random GET /messages (history.reload) — sometimes STALE (missing confirmedMsg), sometimes FRESH!
        const reloadStaleAt = Math.max(enqueueAt + 5, deliverAt - 20 + Math.floor(rand() * 150));
        const capturedStale = [...preMessages];
        schedule(reloadStaleAt, `reload-stale:${spec.requestId}`, () => {
          applyReloadToHistory(capturedStale);
        });

        const reloadFreshAt = deliverAt + 30 + Math.floor(rand() * 350);
        schedule(reloadFreshAt, `reload-fresh:${spec.requestId}`, () => {
          applyReloadToHistory([...serverHistory]);
        });
      }

      // Final convergence sync after all deliveries complete (mirrors post-outbox reload).
      const finalAt = deliverTimeCursor + 600;
      schedule(finalAt, "final-load-queue", () => {
        sends.onQueueLoaded(chatId, [...serverOutbox.values()], historyMessages, simNow);
      });
      schedule(finalAt + 20, "final-history-reload", () => {
        applyReloadToHistory([...serverHistory]);
      });

      events.sort((a, b) => (a.at !== b.at ? a.at - b.at : a.seq - b.seq));

      for (const ev of events) {
        simNow = Math.max(simNow, ev.at);
        ev.run();
        assertInvariants(ev.kind);
      }

      // Verify full convergence at session end.
      const finalRows = sends.composeTimeline(chatId, historyMessages, undefined, simNow);
      expect(finalRows.length, `seed=${seed}: final row count`).toBe(
        preMessages.length + specs.length,
      );
      for (const row of finalRows) {
        expect(isPendingMessage(row), `seed=${seed}: ${row.id} still pending at end`).toBe(false);
      }
      expect(sends.localSends.size, `seed=${seed}: localSends empty`).toBe(0);
      expect(sends.settlingSends.size, `seed=${seed}: settlingSends empty`).toBe(0);
      expect(sends.getQueued(chatId).length, `seed=${seed}: queued empty`).toBe(0);
      expect(chat.id).toBe(chatId);
    }

    expect(totalStepsChecked).toBeGreaterThan(5_000);
  });
});
