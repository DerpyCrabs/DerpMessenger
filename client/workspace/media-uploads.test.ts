import { afterEach, expect, it, vi } from "vitest";
import { uploadForm } from "../transfer";
import { ApiRequestError } from "../api";
import type { Message } from "../types";
import { MediaUploads } from "./media-uploads";
import { SendLifecycle } from "./send-lifecycle";

vi.mock("../transfer", () => ({ uploadForm: vi.fn() }));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

function setup() {
  const queue = new Map<string, Promise<void>>();
  const delivered = vi.fn();
  const release = vi.fn();
  const sends = new SendLifecycle();
  const uploads = new MediaUploads(sends, queue, vi.fn(), vi.fn(), vi.fn(), new AbortController().signal);
  const parts = [1, 2].map((n) => ({
    id: "upload:u:" + n, requestId: "u", chatId: "c", author: "me", text: "",
    mine: true, kind: "photo", timestamp: n,
  }));
  const form = new FormData();
  form.set("uploadId", "u");
  uploads.enqueue("u", { parts, form, release, delivered, baselineIds: new Set(["old"]) });
  return { uploads, queue, parts, release, delivered, form, sends };
}

it("reconciles a lost response without submitting the album again", async () => {
  vi.mocked(uploadForm).mockRejectedValueOnce(new Error("lost"));
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ result: { messages: [{ id: "1" }, { id: "2" }] } })));
  const { queue, uploads, delivered, release } = setup();
  await queue.get("c");
  uploads.retry("u");
  expect(delivered).toHaveBeenCalledWith([{ id: "1", chatId: "c" }, { id: "2", chatId: "c" }]);
  expect(release).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledWith(delivered.mock.calls[0]![0]);
  expect(uploadForm).toHaveBeenCalledOnce();
  expect(uploads.owns("c", "u")).toBe(true);
});

it("keeps all failed previews and reuses the same form on retry", async () => {
  vi.mocked(uploadForm).mockRejectedValueOnce(new ApiRequestError(429, "Wait")).mockResolvedValueOnce({ id: "1" });
  vi.stubGlobal("fetch", vi.fn());
  const { queue, uploads, parts, form, release } = setup();
  await queue.get("c");
  expect(fetch).not.toHaveBeenCalled();
  expect(uploads.expand(parts.slice(0, 1)).map(m => m.error)).toEqual(["Wait", "Wait"]);
  expect(release).not.toHaveBeenCalled();
  uploads.retry("u");
  uploads.retry("u");
  await queue.get("c");
  expect(uploadForm).toHaveBeenCalledTimes(2);
  expect(vi.mocked(uploadForm).mock.calls[1]![1]).toBe(form);
  expect(release).toHaveBeenCalledOnce();
});

it("cancels a queued album before starting any request", async () => {
  const { uploads, queue, release } = setup();
  await uploads.cancel("u");
  await queue.get("c");
  expect(uploadForm).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledOnce();
  expect(uploads.hasUploads).toBe(false);
});

it("waits for the receipt when an outgoing album appears in live history first", async () => {
  let finish!: (value: unknown) => void;
  vi.mocked(uploadForm).mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const { queue, uploads, parts, sends } = setup();
  await Promise.resolve();
  const echo = parts.map((part, i) => ({
    ...part,
    id: String(21 + i),
    requestId: undefined,
    attachment: "/asset/" + i,
    fileName: "photo" + i + ".jpg",
    text: "photo" + i + ".jpg",
  }));
  const old = { ...echo[0]!, id: "old" };
  const incoming = { ...echo[0]!, mine: false, id: "other" };
  const history = [old, incoming, ...echo];
  const timeline = () => uploads.expand(sends.composeTimeline("c", history));
  expect(timeline().map((row) => row.id)).toEqual(["old", "other", ...parts.map((p) => p.id)]);
  finish({ messages: echo });
  await queue.get("c");
  expect(timeline().map((row) => row.id)).toEqual(["old", "other", "21", "22"]);
  expect(
    timeline()
      .slice(-2)
      .map((row) => row.uploadKey),
  ).toEqual(parts.map((p) => p.id));
  expect(sends.renderKeyFor("21", "elsewhere")).toBe("21");
});

it("does not clobber confirmed media dimensions with undefined when local part lacked dims", () => {
  const sends = new SendLifecycle();
  const uploads = new MediaUploads(sends, new Map(), () => {}, () => {}, () => {}, new AbortController().signal);
  const part: Message = {
    id: "upload:u1",
    requestId: "u1",
    chatId: "c",
    text: "",
    author: "You",
    mine: true,
    timestamp: 1000,
    kind: "image",
    fileName: "photo.png",
    attachment: "blob:local-u1",
    media: { kind: "image", name: "photo.png", size: 1234 },
  };
  uploads.retainPreview("/api/chats/c/messages/99/attachment", part, () => {});
  const confirmed: Message = {
    id: "99",
    chatId: "c",
    text: "",
    author: "You",
    mine: true,
    timestamp: 2000,
    kind: "photo",
    fileName: "photo.png",
    attachment: "/api/chats/c/messages/99/attachment",
    media: { kind: "photo", width: 1280, height: 720, size: 1234 },
  };
  const [expanded] = uploads.expand([confirmed]);
  expect(expanded?.uploadPreview).toBe("blob:local-u1");
  expect(expanded?.media?.width).toBe(1280);
  expect(expanded?.media?.height).toBe(720);
});
