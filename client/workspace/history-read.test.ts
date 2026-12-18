import { afterEach, expect, it, vi } from "vitest";
import type { Chat } from "../types";
import { ReadRequests } from "./history-read";

afterEach(() => { vi.useRealTimers(); });

it("merges forced reads and ignores the same rendered head until the cooldown expires", () => {
  vi.useFakeTimers();
  const requests = new ReadRequests(new AbortController().signal);
  const chat = { id: "c", unread: 2 } as Chat;
  expect(requests.begin(chat, "1", false)).toBeTruthy();
  expect(requests.begin(chat, "2", true)).toBeUndefined();
  expect(requests.finish("c")).toBe(true);
  expect(requests.begin(chat, "1", false)).toBeUndefined();
  expect(requests.begin(chat, "2", false)).toBeTruthy();
  requests.finish("c");
  vi.advanceTimersByTime(2000);
  expect(requests.begin(chat, "2", false)).toBeTruthy();
});

it("drops a pending read retry when leaving a conversation or disposing", () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  const requests = new ReadRequests(controller.signal);
  const retry = vi.fn();
  requests.failed("a", "head", retry);
  requests.select("b");
  vi.advanceTimersByTime(2100);
  expect(retry).not.toHaveBeenCalled();
  requests.failed("b", "head", retry);
  controller.abort();
  vi.advanceTimersByTime(2100);
  expect(retry).not.toHaveBeenCalled();
});

it("reads another reaction with the same count and head during the cooldown", () => {
  const requests = new ReadRequests(new AbortController().signal);
  const chat = { id: "c", unreadReactions: 1 } as Chat;
  expect(requests.begin(chat, "1", false, 1)).toBeTruthy();
  requests.finish("c");
  expect(requests.begin(chat, "1", false, 1)).toBeUndefined();
  expect(requests.begin(chat, "1", false, 2)).toBeTruthy();
});
