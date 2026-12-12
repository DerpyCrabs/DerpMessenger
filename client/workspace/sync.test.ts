import { afterEach, expect, it, vi } from "vitest";
import { createSyncScheduler } from "./sync";

afterEach(() => { vi.useRealTimers(); });

it("coalesces account invalidations without reloading a chat the user has left", () => {
  vi.useFakeTimers();
  let active = "a:1";
  const workspace = vi.fn(), history = vi.fn();
  const controller = new AbortController();
  const sync = createSyncScheduler(controller.signal, () => active, workspace, history);
  sync(true, "a:1", "a");
  sync(true, "a:1", "a");
  active = "a:2";
  vi.advanceTimersByTime(80);
  expect(workspace).toHaveBeenCalledExactlyOnceWith("a");
  expect(history).not.toHaveBeenCalled();
  sync(true, "a:2", "a");
  sync(true, "a:2", "b");
  vi.advanceTimersByTime(80);
  expect(workspace).toHaveBeenLastCalledWith(undefined);
  expect(history).toHaveBeenCalledTimes(1);
  sync(false, "a:2");
  controller.abort();
  vi.advanceTimersByTime(100);
  expect(history).toHaveBeenCalledTimes(1);
});
