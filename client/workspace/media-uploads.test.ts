import { afterEach, expect, it, vi } from "vitest";
import { uploadForm } from "../transfer";
import { ApiRequestError } from "../api";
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
  uploads.enqueue("u", { parts, form, release, delivered });
  return { uploads, queue, parts, release, delivered, form };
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
