import test from "node:test";
import assert from "node:assert/strict";
import { contains } from "../../shared/folder-membership.mjs";
const folder = {
  include: { chats: ["always"], types: ["Groups", "Bots", "Contacts"] },
  exclude: { chats: ["never"], types: ["Muted", "Read", "Archived"] },
};
for (const [title, chat, expected] of [
  ["explicitly excluded bot", { id: "never", type: "Bot", unread: 2 }, false],
  ["explicitly included muted room", { id: "always", type: "Channel", muted: true }, true],
  ["unread Rocket private room", { type: "Private room", unread: 1 }, true],
  ["unread Telegram forum", { type: "Forum", unread: 1 }, true],
  ["archived forum", { type: "Forum", unread: 1, archived: true }, false],
  ["known direct contact", { type: "Direct message", contact: true, unread: 1 }, true],
  ["unknown direct contact", { type: "Direct message", unread: 1 }, false],
  ["muted bot", { type: "Bot", unread: 1, muted: true }, false],
  ["read Rocket app", { type: "App", unread: 0 }, false],
  ["unread Rocket app", { type: "App", unread: 2 }, true],
])
  test(title, () => assert.equal(contains(folder, { id: "peer", ...chat }), expected));

test("native Telegram contact flags select the contacts folder", () => {
  const f = { include: { types: ["Contacts"], chats: [] }, exclude: { types: [], chats: [] } };
  assert.equal(contains(f, { id: "telegram:u:42", type: "Direct message", isContact: true }), true);
  assert.equal(contains(f, { id: "telegram:u:43", type: "Direct message", isContact: false }), false);
});

test("unread folders retain explicitly marked chats with no unread message count", () => {
  const folder = {include:{types:["Groups"],chats:[]},exclude:{types:["Read"],chats:[]}};
  assert.equal(contains(folder,{id:"x",type:"Group",unread:0,unreadMark:true}),true);
  assert.equal(contains(folder,{id:"x",type:"Group",unread:0,unreadMark:false}),false);
});
