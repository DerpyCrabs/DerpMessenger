import { describe, expect, it } from "vitest";
import { Composers } from "./composer-state";
import { visibleThreadTail } from "./thread-view";

describe("independent conversation and thread composers", () => {
  it("keeps edit, replacement and reply targets scoped to each chat and parent", () => {
    const states = new Composers();
    const main = states.get("chat", "");
    const thread = states.get("chat", "root");
    main.edit("album", "photo-2");
    const keys = new Map([[main.key, ["replacement"]], [thread.key, ["a", "b"]]]);
    thread.reply("reply");
    expect(main.mediaId).toBe("photo-2");
    expect(keys.get(main.key)).toEqual(["replacement"]);
    expect(keys.get(thread.key)).toEqual(["a", "b"]);
    thread.edit("reply");
    expect(thread.replying).toBe("");
    expect(main.editing).toBe("album");
    expect(states.get("other", "root").editing).toBe("");
    states.discard("chat");
    expect(states.get("chat", "root").editing).toBe("");
  });

  it("requires the actual last reply to be visible inside the selected thread", () => {
    const body = {
      clientHeight: 200, dataset: { thread: "thread" },
      getBoundingClientRect: () => ({ top: 100, bottom: 300 }),
      querySelector: () => ({ getBoundingClientRect: () => ({ height: 50, bottom }) }),
    } as unknown as HTMLElement;
    let bottom = 350;
    expect(visibleThreadTail(body, "thread", "reply")).toBe(false);
    bottom = 300;
    expect(visibleThreadTail(body, "other", "reply")).toBe(false);
    expect(visibleThreadTail(body, "thread", "reply")).toBe(true);
    bottom = 80;
    expect(visibleThreadTail(body, "thread", "reply")).toBe(false);
  });
});
