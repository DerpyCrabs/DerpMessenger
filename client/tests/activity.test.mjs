import assert from "node:assert/strict";
import { test } from "node:test";
import { TypingActivity } from "../activity.ts";

test("activity refresh extends expiry and a cancellation is scoped to the sender and topic", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let draws = 0;
  const activity = new TypingActivity(() => draws++);
  const first = { chatId: "chat", threadId: "1", name: "Alex", senderId: "u:1", activities: ["user-typing"] };
  activity.receive(first);
  activity.receive({ ...first, senderId: "u:2", activities: ["user-uploading"] });
  activity.receive({ ...first, threadId: "2" });
  activity.receive({ ...first, chatId: "other" });
  t.mock.timers.tick(10000);
  activity.receive(first);
  assert.equal(draws, 4);
  activity.receive({ ...first, senderId: "u:2", name: "u:2", activities: [] });
  assert.equal(activity.status("chat", "1"), "Alex is typing…");
  t.mock.timers.tick(5000);
  assert.equal(activity.status("chat", "2"), "");
  assert.equal(activity.status("other", "1"), "");
  assert.equal(activity.status("chat", "1", true), "typing…");
  t.mock.timers.tick(10000);
  assert.equal(activity.status("chat", "1"), "");
  activity.close();
});

test("switching topics cancels the previous typing signal and idle cancels the current one", t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10000 });
  const sent = [];
  t.mock.method(globalThis, "fetch", (path, options) => {
    sent.push([path, JSON.parse(options.body)]);
    return Promise.resolve(new Response(null, { status: 204 }));
  });
  const activity = new TypingActivity(() => {});
  activity.input("forum", "1");
  t.mock.timers.tick(2000);
  activity.input("forum", "1");
  t.mock.timers.tick(2000);
  activity.input("forum", "1");
  t.mock.timers.tick(1000);
  activity.input("forum", "1");
  activity.input("forum", "2");
  t.mock.timers.tick(3000);
  activity.close();
  assert.deepEqual(sent.map(([path, body]) => [path, body.threadId, body.active]), [
    ["/api/chats/forum/typing", "1", true],
    ["/api/chats/forum/typing", "1", true],
    ["/api/chats/forum/typing", "1", false],
    ["/api/chats/forum/typing", "2", true],
    ["/api/chats/forum/typing", "2", false],
  ]);
});
