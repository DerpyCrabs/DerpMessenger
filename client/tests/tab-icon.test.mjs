import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createTabIndicator } from "../ui/tab-icon.ts";

const base = readFileSync(new URL("../../public/favicon.svg", import.meta.url), "utf8");

test("tab counts follow every account, including reads and disconnects", () => {
  const link = { href: "/favicon.svg" };
  const update = createTabIndicator(link, base);
  const svg = () => decodeURIComponent(link.href.split(",")[1]);
  update([
    { source: "Telegram", unread: 1 }, { source: "Rocket.Chat", unread: 3 },
    { source: "Telegram", unread: 5 }, { source: "Rocket.Chat", unread: 0 },
    { source: "Rocket.Chat", unread: 4, muted: true },
    { source: "Telegram", unread: 2, archived: true },
  ]);
  assert.match(svg(), /Telegram: 6<\/title><rect x="0"[^>]*fill="#1679ae"/);
  assert.match(svg(), /Rocket.Chat: 3<\/title><rect x="8"[^>]*fill="#bd304a"/);
  update([{ source: "Rocket.Chat", unread: 162 }]);
  assert.match(svg(), /Rocket.Chat: 162<\/title><rect x="4"[^>]*width="12"/);
  assert.doesNotMatch(svg(), /#1679ae/);
  update([
    { source: "Rocket.Chat", type: "Private room", unread: 5 },
    { source: "Rocket.Chat", type: "Private room", unread: 0, unreadThreads: ["t1"] },
    { source: "Rocket.Chat", type: "Channel", unread: 2, unreadMentions: 1 },
    { source: "Rocket.Chat", type: "Direct message", unread: 2 },
  ]);
  assert.match(svg(), /Rocket.Chat: 4<\/title><rect x="8"[^>]*fill="#bd304a"/);
  update([
    { source: "Telegram", unread: 0, unreadMark: true },
    { source: "Telegram", unread: 2, unreadMark: true },
    { source: "Telegram", unread: 0, unreadMark: true, muted: true },
    { source: "Telegram", unread: 0, unreadMark: true, archived: true },
  ]);
  assert.match(svg(), /Telegram: 3<\/title><rect x="0"[^>]*fill="#1679ae"/);
  update([]);
  assert.equal(link.href, "/favicon.svg");
});

test("the platform badge includes both sources, deduplicates refreshes and clears on logout", t => {
  const calls = [];
  t.mock.method(globalThis, "navigator", () => ({
    setAppBadge: async count => { calls.push(count); },
    clearAppBadge: async () => { calls.push(0); },
  }), { getter: true });
  const update = createTabIndicator(null, base);
  const rooms = [{ source: "Telegram", unread: 6 }, { source: "Rocket.Chat", unread: 3 }];
  update(rooms);
  update(rooms);
  update(rooms.slice(1));
  update([]);
  assert.deepEqual(calls, [9, 3, 0]);
});
