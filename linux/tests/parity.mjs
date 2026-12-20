// Serve the built web app and the Wayland client the same offline workspace.
// The fixture deliberately has no upstream connection or account credentials.
import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";
import { createReadStream, mkdtempDisposableSync } from "node:fs";
import { tmpdir } from "node:os";
import { readFile, stat } from "node:fs/promises";
import { extname, join } from "node:path";
import { editBody, queueBody } from "../../server/message-body.mjs";
import { createDesktopNotifier, resolveEffectivePolicy } from "../../server/notifications.mjs";
import { createStore } from "../../server/store.mjs";
import { contains } from "../../shared/folder-membership.mjs";

import { searchOptions, filterRocket } from "../../server/search.mjs";
import { validValue } from "../../server/rocket/blocks.ts";

const accounts = [
  { id: "tg", source: "Telegram", name: "Alex" },
  { id: "rc", source: "Rocket.Chat", name: "Studio", url: "https://example.org" },
];
const now = Date.UTC(2026, 9, 14, 11);
const chats = ["Weekend plans", "Notes", "Design team", "Releases"].map((name, i) => {
  const account = accounts[i >> 1];
  return { id: account.id + ":" + (i + 1), accountId: account.id, source: account.source,
    ...(i < 2 ? { deletion: { own: { self: true, everyone: i === 0 }, incoming: { self: true, everyone: false } } } : {}),
    name, type: i === 3 ? "Channel" : "Group", unread: i === 1 ? 3 : 0,
    summary: ["See you there!", "A quick reminder", "Review the latest changes", "Version 1.2"][i],
    timestamp: now - i * 60000 };
});

if (process.env.DERP_TEST_BASIC_GROUP) chats[0].id = "tg:g:1";

const forum = process.env.DERP_TEST_TOPICS === "1" ? { id: "tg:20", accountId: "tg",
  source: "Telegram", type: "Forum", name: "Launch forum", summary: "Ready for launch",
  timestamp: now + 30000, unread: 2 } : null;
const topics = [
  { id: 1, title: "General", pinned: true },
  { id: 20, title: "Flight control", own: true, unreadCount: 2 },
  { id: 30, title: "Ground crew", closed: true },
  { id: 40, title: "Press releases" },
  { id: 50, title: "Mission planning" },
].map(item => ({ own: false, pinned: false, closed: false, hidden: false, unreadCount: 0,
  topMessageId: item.id, ...item }));
let nextForumId = 100;
if (forum) chats.push(forum);

// DERP_TEST_DEEP=1 exercises both Telegram entity formats and cross-chat post navigation.
const deep = process.env.DERP_TEST_DEEP === "1";
let threadUpdated = false;
let threadAttempts = 0;
const orbit = { id: "tg:u:4455", accountId: "tg", source: "Telegram", type: "Direct message",
  name: "Orbit News", username: "orbit_news", summary: "Private channel post", timestamp: now + 41000, unread: 0 };
const orbitChannel = { id: "tg:c:3366", accountId: "tg", source: "Telegram", type: "Channel",
  name: "Orbital telemetry", summary: "Orbit confirmed.", timestamp: now + 40000, unread: 0 };
if (deep) chats.push(orbit, orbitChannel);
if (deep && forum) forum.username = "launch_forum";
function orbitMessages(chat) {
  const intro = "Contact " + orbit.name + " or ignore ";
  const link = (text, url) => ({ text, links: [{ offset: 0, length: text.length, url }] });
  const original = "Resolve original post";
  const publicPost = "https://t.me/orbit_news/4101";
  const rows = chat === orbitChannel ? [{ id: "4201", text: orbitChannel.summary }] : [
    { id: "4101", text: intro + "tg://evil",
      formats: [{ kind: "mentionName", offset: "Contact ".length, length: orbit.name.length, userId: "u:4455" },
        { kind: "textUrl", offset: intro.length, length: "tg://evil".length, url: "tg://evil" }] },
    { id: "4102", ...link("Open profile", "tg://user?id=4455") },
    { id: "4103", text: original, formats: [{ kind: "textUrl", offset: 0,
      length: original.length, url: "tg://resolve?domain=orbit_news&post=4101" }] },
    { id: "4104", ...link(publicPost, publicPost) },
    { id: "4105", ...link(orbit.summary, "tg://privatepost?channel=3366&post=4201") },
  ];
  if (chat === orbit && process.env.DERP_TEST_COMMANDS) {
    const text = "Ask @orbit_news for /status or /start@orbit_bot";
    const formats = ["@orbit_news", "/status", "/start@orbit_bot"].map(value => ({
      kind: value.startsWith("/") ? "botCommand" : "mention", offset: text.indexOf(value), length: value.length,
    }));
    rows.push({ id: "4111", text, formats, mine: true }, { id: "4112", text, formats });
  }
  if (chat === orbit && process.env.DERP_TEST_INVITES) rows.push(
    { id:"4108", ...link("Explore flight club","https://t.me/+Flight_club") },
    { id:"4109", ...link("Open joined channel","tg://join?invite=Orbit%5Fchannel") },
    { id:"4110", ...link("Unnamed invitation","tg://join?invite=No_title") },
  );
  if (chat === orbit && forum) rows.push(
    { id: "4106", ...link("Weather report", "https://t.me/launch_forum/20/63") },
    { id: "4107", ...link("Earlier comment", "tg://privatepost?channel=3366&post=4201&comment=4202") },
  );
  return rows.map((row, i) => ({ ...row, chatId: chat.id, author: chat.name, senderId: chat.id.slice(3),
    kind: "text", mine: row.mine ?? false, timestamp: chat.timestamp - (rows.length - 1 - i) * 60000 }));
}
function forumCursor(topic) {
  return JSON.stringify({ date: Math.floor(now / 1000), messageId: topic.topMessageId, topicId: topic.id });
}
function assignTopic(messages, message, threadId) {
  const topicId = messages.find(row => row.id === threadId)?.topicId ?? threadId ?? "1";
  const topic = topics.find(row => String(row.id) === topicId);
  if (!topic) throw new Error("Unknown topic");
  message.topicId = topicId;
  if (threadId) message.parent = threadId;
  message.id = String(nextForumId++);
  topic.topMessageId = Number(message.id);
}
const pictures = [
  ["crew", 512, 512, "Flight crew", false],
  ["tower-narrow", 152, 427, "", true],
  ["horizon", 640, 156, "Above the clouds", false],
  ["launch-wide", 640, 216, "Liftoff", true],
];
const monthly = process.env.DERP_TEST_GALLERY === "months";
const galleryTest = monthly || process.env.DERP_TEST_GALLERY === "1";
if (galleryTest || process.env.DERP_TEST_MEDIA) chats.push({
  id: "tg:5", accountId: "tg", source: "Telegram", name: "Launch photos", type: "Group",
  summary: "Liftoff", timestamp: now - 240000, unread: 0,
});
if (process.env.DERP_TEST_MEDIA) chats.push({
  id: "tg:6", accountId: "tg", source: "Telegram", name: "Albums", type: "Group",
  summary: "Countdown", timestamp: now - 300000, unread: 0,
});
if (process.env.DERP_TEST_MEDIA) chats.push({
  id: "tg:7", accountId: "tg", source: "Telegram", name: "Documents", type: "Group",
  summary: "report.csv", timestamp: now - 360000, unread: 0,
});
if (process.env.DERP_TEST_MEDIA) chats.push({
  id: "tg:8", accountId: "tg", source: "Telegram", name: "Polls", type: "Group",
  summary: "Select a date", timestamp: now + 1000, unread: 0,
});
if (process.env.DERP_TEST_MEDIA) chats.push({
  id: "tg:9", accountId: "tg", source: "Telegram", name: "Contacts", type: "Group",
  summary: "Phone numbers", timestamp: now + 2000, unread: 0,
});
if (process.env.DERP_TEST_MEDIA) chats.push({
  id: "tg:10", accountId: "tg", source: "Telegram", name: "Formatting", type: "Group",
  summary: "Release notes", timestamp: now + 3000, unread: 0,
});
const mediaFailures = new Set();
const prependHistory = process.env.DERP_TEST_HISTORY === "prepend";
const editHistory = process.env.DERP_TEST_HISTORY === "edit";
const retryHistory = process.env.DERP_TEST_HISTORY === "1" || prependHistory || editHistory;
if (retryHistory) chats.push({
  id: "tg:11", accountId: "tg", source: "Telegram", name: "History retry", type: "Group",
  summary: "Back to the launch plan", timestamp: now + 4000, unread: 0,
});
else if (process.env.DERP_TEST_MEDIA) chats.push({
  id: "tg:11", accountId: "tg", source: "Telegram", name: "Text blocks", type: "Group",
  summary: "Code sample", timestamp: now + 4000, unread: 0,
});
if (process.env.DERP_TEST_MEDIA) chats.push({
  id: "tg:13", accountId: "tg", source: "Telegram", name: "Clips", type: "Group",
  summary: "GIF", timestamp: now + 6000, unread: 0,
});
if (process.env.DERP_TEST_MEDIA) chats.push({
  id: "tg:12", accountId: "tg", source: "Telegram", name: "Spoilers", type: "Group",
  summary: "Movie night", timestamp: now + 5000, unread: 0,
});
if (process.env.DERP_TEST_MEDIA) chats.push({
  id: "tg:14", accountId: "tg", source: "Telegram", name: "Videos", type: "Group",
  summary: "Video", timestamp: now + 7000, unread: 0,
});
if (process.env.DERP_TEST_MEDIA) chats.push({id:"tg:15",accountId:"tg",source:"Telegram",name:"Audio",type:"Group",summary:"Launch",timestamp:now+8000,unread:0});
const documents = [
  ["Flight plan.pdf", 2345678, false, "For tomorrow"],
  ["Техническая документация по подготовке к запуску аппарата 2026.zip", 13526600, true, ""],
  ["notes", 0, true, "Read this"],
  ["report.csv", 23, false, ""],
];
if (process.env.DERP_TEST_ARCHIVE) {
  for (const [i, account] of accounts.entries()) {
    for (let j = 0; j < (i ? 2 : 10); j++) {
      chats.push({ id: account.id + ":" + (100 + j), accountId: account.id, source: account.source,
        name: j ? "Project " + j : i ? "Studio" : "Прошлый сезон", archived: true,
        type: "Group", unread: j === 1 ? 2 : 0, timestamp: now - (20 + j) * 60000,
        summary: j ? "Milestone " + j : "Final report" });
    }
  }
  chats.find(c => c.id === "rc:4").unread = 12;
}
if (process.env.DERP_TEST_UNREAD) {
  Object.assign(chats[0], { unreadMark: true });
  Object.assign(chats[1], { unreadReactions: 1, unreadMentions: 1, readInboxMaxId: 200 });
  Object.assign(chats[2], { unreadThreads: ["1", "6"], unread: 123, muted: true });
  Object.assign(chats[3], { unread: 5, unreadMentions: 1 });
}
const threads = new Map();
let rejectEditOnce = process.env.DERP_TEST_EDIT_RETRY === "1";
function applyReply(messages, message, parentId, quoteId) {
  if (parentId && messages.some(row => row.id === parentId)) message.parent = parentId;
  if (!quoteId) return;
  const parent = messages.find(row => row.id === quoteId) ?? threads.get(parentId)?.find(row => row.id === quoteId);
  if (!parent) return;
  message.raw = { attachments: [
    { author_name: parent.author, text: parent.text, message_link: "https://example.org/group/design?msg=" + encodeURIComponent(parent.id), ts: new Date(parent.timestamp).toISOString() },
  ] };
}

// DERP_TEST_BOTS=1. The URLs, grants and codes are inert fixture data.
const helperBot = ["1", "empty", "widget"].includes(process.env.DERP_TEST_BOTS) ? {
  id: "tg:21", accountId: "tg", source: "Telegram", type: "Bot",
  name: "Fixture Helper Bot", summary: "Choose an action", timestamp: now + 21000, unread: 0,
} : undefined;
if (helperBot) chats.push(helperBot);

function botMessages(first, end) {
  const from = { chatId: helperBot.id, author: helperBot.name, senderId: "21", mine: false, kind: "text" };
  if (process.env.DERP_TEST_BOTS === "widget") {
    return ["", "Flight information"].map((text, i) => ({
      ...from, id: String(first + i), timestamp: end - (1 - i) * 60000, text, kind: "widget",
      widget: { html: "<p>Flight information</p>", canQuery: false, isCopy: false, backgroundQuery: false },
    }));
  }
  return [
    { ...from, id: String(first), timestamp: end - 60000, text: "Check your launch status or share it with another chat.",
      botKeyboard: { kind: "inline", rows: [
        [{ kind: "callback", text: "Refresh", data: [1] },
         { kind: "url", text: "Docs", url: "https://fixture.invalid/docs" }],
        [{ kind: "url-auth", text: "Sign in", url: "https://fixture.invalid/auth", buttonId: 4 },
         { kind: "copy", text: "Copy code", copyText: "fixture-code" }],
        [{ kind: "switch-inline", text: "Search here", botUsername: "fixture_bot", query: "launch", samePeer: true },
         { kind: "switch-inline", text: "Share…", botUsername: "fixture_bot", query: "launch", samePeer: false }],
        [{ kind: "disabled", text: "Unavailable" }, { kind: "unsupported", text: "Unsupported" }],
      ] } },
    { ...from, id: String(first + 1), timestamp: end, text: helperBot.summary,
      botKeyboard: { kind: "reply", singleUse: true, placeholder: "Choose a bot action", rows: [
        [{ kind: "text", text: "Status" }, { kind: "text", text: "Help" }],
        [{ kind: "disabled", text: "Share location" }, { kind: "unsupported", text: "Share contact" }],
      ] } },
  ];
}

function botResponse(history, input, json) {
  const { action, messageId, row, column } = input;
  if (action === "start") {
    const first = 1 + Math.max(2100, ...history.messages.map(m => Number(m.id) || 0));
    const end = (history.messages.at(-1)?.timestamp ?? helperBot.timestamp) + 120000;
    if (!history.messages.length) history.messages.push({
      id: "2100", timestamp: end - 90000, chatId: helperBot.id, author: helperBot.name, mine: false,
      kind: "photo", attachment: "/api/accounts/tg/telegram-media/horizon", fileName: "horizon.jpg",
      media: { width: 640, height: 156, mimeType: "image/jpeg" }, text: "",
      botKeyboard: { kind: "inline", rows: [[{ kind: "callback", text: "Refresh", data: [1] }]] },
    });
    history.messages.push(...botMessages(first, end));
    notifyMessages(helperBot.id);
    return json({});
  }
  if (![messageId, row, column].every(n => Number.isSafeInteger(n) && n >= 0)) return json({}, 400);
  const message = history.messages.find(m => m.id === String(messageId));
  const button = message?.botKeyboard?.rows[row]?.[column];
  if (button?.kind === "callback" && action === "callback")
    return json({ message: "Fixture callback complete.", alert: false });
  if (button?.kind !== "url-auth") return json({}, 400);
  const matchCodes = ["F7Q2", "L9M4"];
  if (action === "url-auth") return json({
    kind: "request", botTitle: helperBot.name, domain: "fixture.invalid",
    requestWriteAccess: true, requestPhoneNumber: true, matchCodesFirst: true, isApp: false, matchCodes,
  });
  if (action === "url-auth-accept" && typeof input.writeAllowed === "boolean" &&
      typeof input.sharePhoneNumber === "boolean" && matchCodes.includes(input.matchCode))
    return json({ kind: "accepted", url: "https://fixture.invalid/authenticated" });
  return json({}, 400);
}

// DERP_TEST_KIT=1. Each open gets a separate view for simultaneous web and Wayland runs.
function launchPlanner() {
  const form = process.env.DERP_TEST_FORM === "1";
  const room = { id: "rc:22", accountId: "rc", source: "Rocket.Chat", type: "Group",
    name: "Launch planner", summary: "Review the launch plan", timestamp: now + 22000, unread: 0 };
  const text = text => ({ type: "plain_text", text });
  const option = (value, label) => ({ value, text: text(label) });
  const appId = "planner";
  const button = (actionId, label) => ({ type: "button", appId, blockId: "actions", actionId,
    text: text(label), value: "launch" });
  const buttons = [
    { ...button("edit", "Edit plan"), confirm: { title: text("Edit launch plan?"),
      text: text("Open the launch checklist for editing?"), confirm: text("Continue"), deny: text("Cancel") } },
    button("status", "Status"),
  ];
  const message = { id: "2201", chatId: room.id, author: "Mission Control", senderId: "control",
    mine: false, kind: "text", text: room.summary, timestamp: room.timestamp, raw: { blocks: [
      { type: "section", title: text("Launch checklist"), text: text("Review the launch plan") },
      { type: "divider" },
      { type: "section", fields: [text("Window: 14:30 UTC"), text("Crew: Flight control")] },
      { type: "actions", elements: buttons },
    ] } };
  if (process.env.DERP_TEST_KIT_IMAGES === "1") {
    const picture = (asset, altText) => ({ type: "image", altText,
      imageUrl: "http://127.0.0.1:" + process.env.DERP_TEST_PORT + "/kit-image/" + asset });
    message.raw.blocks = [
      { ...picture("launch-wide.jpg", "Launch photo"), title: text("Launch timeline") },
      { type: "context", elements: [picture("badge.webp", "Badge"), text("Mission control")] },
      { type: "section", text: text("Flight status"), accessory: picture("badge.webp", "Status") },
      picture("missing", "Photo unavailable"),
      { type: "image", imageUrl: "file:///missing", altText: "Invalid source" },
    ];
  }
  const input = (blockId, label, type, actionId, attrs) => ({ type: "input", blockId,
    label: text(label), optional: true, element: { type, actionId, ...attrs } });
  const normal = option("normal", "Normal");
  const fields = [
    input("name", "Plan name", "plain_text_input", "title", { placeholder: text("Enter a name") }),
    input("alerts", "Notifications", "checkbox", "notify", { options: [option("team", "Notify the team")] }),
    input("priority", "Priority", "static_select", "level", { placeholder: text("Choose priority"),
      initialOption: normal, options: [normal, option("high", "High"), option("low", "Low")] }),
    input("owner", "Owner", "users_select", "user", { placeholder: text("Choose owner") }),
  ];
  const date = input("date", "Launch date", "datepicker", "day", { initialDate: "2026-10-14" });
  const time = input("time", "Launch time (UTC)", "time_picker", "clock", { initialTime: "14:30" });
  if (form) fields.push(date, time);
  const users = [{ value: "anna", label: "Anna Lee" }, { value: "alex", label: "Alex" },
    { value: "sam", label: "Sam Chen" }];
  const views = new Map();
  let serial = 0, saved = false;
  function interact(operation, body, json) {
    const invalid = () => json({ error: "Invalid app form value" }, 400);
    if (body?.appId !== appId) return invalid();
    const { blockId, actionId, viewId, query, state = {} } = body;
    if (operation === "block-action") {
      const el = buttons.find(b => b.blockId === blockId && b.actionId === actionId);
      if (!el || !validValue(el, body.value) || (el.confirm && body.confirmed !== true)) return invalid();
      const id = "launch-" + ++serial;
      const edit = el.actionId === "edit";
      views.set(id, { edit, options: new Set() });
      return json({ type: "modal.open", view: { id, close: text("Close"),
        ...(edit ? { title: text("Launch plan"), submit: text("Save"), blocks: fields }
          : { title: text("Launch status"), blocks: [{ type: "section",
              text: text(saved ? "Launch plan saved" : "Awaiting review") }] }) } });
    }
    const view = views.get(viewId);
    if (!view) return json({ error: "App view expired" }, 409);
    if (operation === "block-options") {
      if (!view.edit || blockId !== "owner" || actionId !== "user" ||
          typeof query !== "string" || query.length > 256) return invalid();
      const options = users.filter(u => u.label.toLowerCase().includes(query.trim().toLowerCase()));
      for (const o of options) view.options.add(o.value);
      return json({ options });
    }
    const close = body.operation === "close";
    const record = v => v && typeof v === "object" && !Array.isArray(v);
    if ((!close && (!view.edit || body.operation !== "submit")) || !record(state)) return invalid();
    for (const [key, group] of Object.entries(state)) {
      const el = fields.find(f => f.blockId === key)?.element;
      if (!view.edit || !el || !record(group)) return invalid();
      for (const [action, value] of Object.entries(group)) {
        if (el.actionId !== action) return invalid();
        if (close && (value === "" || value === null)) continue;
        const valid = el.type === "plain_text_input" ? typeof value === "string" && value.length <= 65536
          : el.type === "users_select" ? view.options.has(value)
          : el.type === "checkbox" ? Array.isArray(value) && value.every(v => validValue(el, v))
          : validValue(el, value);
        if (!valid) return invalid();
      }
    }
    if (!close && !state.name?.title?.trim())
      return json({ type: "errors", errors: { name: { title: "Enter a plan name" } } });
    if (!close) {
      if (form) {
        fields[0].element.initialValue = state.name.title;
        date.element.initialDate = state.date?.day ?? date.element.initialDate;
        time.element.initialTime = state.time?.clock ?? time.element.initialTime;
      }
      saved = true;
      console.log("Launch plan saved", JSON.stringify(state));
    }
    views.delete(viewId);
    return json({ type: "modal.close" });
  }
  const messages = [message];
  if (form) messages.unshift({ id: "2200", chatId: room.id, author: "Mission Control", senderId: "control",
    mine: false, kind: "text", text: "Confirm the window with @anna and @sam.", timestamp: room.timestamp - 60000,
    raw: { mentions: plannerPeople.map(({ username, name }) => ({ username, name, _id: "user-" + username })) } });
  if (form && process.env.DERP_TEST_NAMES === "1") {
    // Learn Anna from a mention and Sam only from the author's avatar URL.
    messages[0].raw.mentions = messages[0].raw.mentions.slice(0, 1);
    messages.splice(1, 0,
      { id: "2200a", chatId: room.id, author: "Sam Chen", senderId: "user-sam",
        avatar: "/api/accounts/rc/rocket-avatar?u=s%61m", mine: false, kind: "text",
        text: "Ready.", timestamp: room.timestamp - 40000 },
      { id: "2200b", chatId: room.id, author: "Mission Control", senderId: "control",
        mine: false, kind: "text", text: "Check @anna and @SAM with @unknown and @here.",
        timestamp: room.timestamp - 20000 });
  }
  return { room, message, messages, interact, form };
}
// DERP_TEST_KIT=1 DERP_TEST_FORM=1: Sam already has a DM, Anna needs one created.
const plannerPeople = [
  { username: "anna", name: "Anna Lee", status: "online", statusText: "Ready for launch", utcOffset: 3 },
  { username: "sam", name: "Sam Chen", status: "away", statusText: "At the launch pad", utcOffset: -4 },
].map(p => ({ ...p, avatar: "/api/accounts/rc/rocket-avatar?u=" + p.username }));
function plannerDM(person) {
  return { id: "rc:dm-" + person.username, accountId: "rc", source: "Rocket.Chat", type: "Direct message",
    name: person.name, avatar: person.avatar, summary: "", timestamp: now - 240000, unread: 0 };
}
const kit = process.env.DERP_TEST_KIT === "1" ? launchPlanner() : null;
if (kit) chats.push(kit.room);
if (kit?.form) chats.push(plannerDM(plannerPeople[1]));

// DERP_TEST_CALLS=1. The last call deliberately has no usable link, even on retry.
function flightCalls() {
  const room = { id: "rc:23", accountId: "rc", source: "Rocket.Chat", type: "Group",
    name: "Flight calls", summary: "Video conference", timestamp: now + 23000, unread: 0 };
  const people = [{ id: "anna", name: "Anna Lee" }, { id: "sam", name: "Sam Chen" },
    { id: "alex", name: "Alex" }];
  const info = new Map();
  function call(callId, title, users, ended = false) {
    const data = { callId, title, users, providerName: "Jitsi", ended, status: ended ? 2 : 1,
      url: "https://fixture.invalid/" + callId, ...(ended ? { endedAt: now - 90000 } : {}) };
    info.set(callId, data);
    return { type: "video_conf", callId, info: data };
  }
  const retry = call("call-retry", "Telemetry review", []);
  const blocks = [
    call("call-live", "Launch briefing", people),
    call("call-ended", "Crew check", people.slice(2), true),
    { ...retry, info: { ...retry.info, url: undefined } },
    { type: "video_conf", callId: "call-missing" },
  ];
  const messages = blocks.map((block, i) => ({
    id: String(2301 + i), chatId: room.id, author: people[i % people.length].name,
    senderId: people[i % people.length].id, mine: i === 2, kind: "text", text: "",
    timestamp: room.timestamp - (blocks.length - 1 - i) * 60000,
    raw: { t: "videoconf", blocks: [block] },
  }));
  return { room, info, messages };
}
const calls = process.env.DERP_TEST_CALLS === "1" ? flightCalls() : null;
if (calls) chats.push(calls.room);

const rounds = process.env.DERP_TEST_ROUNDS === "1" ? {
  id: "tg:26", accountId: "tg", source: "Telegram", name: "Video notes", type: "Group",
  summary: "Round videos", timestamp: now + 26000, unread: 0,
} : null;
if (rounds) chats.push(rounds);
const richRoom = process.env.DERP_TEST_RICH === "1" ? {
  id: "tg:25", accountId: "tg", source: "Telegram", name: "Rich documents", type: "Group",
  summary: "Mission update", timestamp: now + 25000, unread: 0,
} : null;
if (richRoom) chats.push(richRoom);

let publicMediaRetried = false;
function richDocuments(room) {
  const text = text => ({ kind: "text", text });
  const span = (kind, label, attrs) => ({ kind, child: text(label), ...attrs });
  const concat = (...children) => ({ kind: "concat", children });
  const paragraph = (...parts) => ({ kind: "text", role: "paragraph", text: concat(...parts) });
  const heading = (level, label) => ({ kind: "heading", level, text: text(label) });
  const rich = (...blocks) => ({ kind: "rich", text: "", richMessage: { blocks } });
  const service = (kind, description, body) => ({
    kind: "system", service: { kind, text: description }, text: body,
  });
  const media = (mediaKind, asset, caption, index = 0) => {
    const [file, name, mimeType, size, width, height, duration] = asset;
    return { kind: "media", mediaKind, caption: { text: text(caption), credit: text("Mission Control") },
      attachment: { kind: mediaKind, name, mimeType, size, width, height, duration,
        url: "/api/accounts/tg/telegram-media/" + file + "?fileId=rich-" + index } };
  };
  const url = "https://fixture.invalid/flight";
  const plan = span("link", "flight plan", { url });
  const copy = { kind: "copy", text: "Copy code", copyText: "FLIGHT-42", row: 0, column: 0 };
  return [
    service("chat-created", "Anna created this group", "Anna created this group"),
    service("title-changed", "Anna changed the group title", room.name),
    service("message-pinned", "Anna pinned a message", ""),
    { kind: "text", text: "Launch window confirmed.",
      forwardedFrom: { name: "Notes", peerId: "2", messageId: 123 } },
    rich(heading(1, "Flight journal"), { kind: "author", author: text("Anna Lee"), publishedAt: now / 1000 },
      { kind: "anchor", name: "briefing" }, { kind: "divider" }, heading(2, "Briefing"),
      paragraph(span("bold", "Ready"), text(" for "), span("italic", "launch"), text(" · "),
        span("underline", "green"), text(" · "), span("strike", "hold"), text(" · "), span("code", "T-10")),
      paragraph(text("O"), span("subscript", "2"), text(" · m"), span("superscript", "2"),
        text(" · "), span("marked", "checked"), text(" · "), span("diff", "revised", { oldText: text("draft") })),
      paragraph(span("date", "Today", { timestamp: now / 1000 }), text(" "),
        { kind: "customEmoji", alt: "🚀", documentId: "42" }, text(" "), span("spoiler", "Landing site"))),
    rich(heading(3, "Useful links"),
      paragraph(text("Read the "), plan, text(" or "), span("link", "view profile", { url: "tg://user?id=2" }), text(".")),
      paragraph(span("anchor", "Briefing", { name: "briefing" }), text(" · "),
        span("command", "/status", { command: "/status" }), text(" · "), span("button", copy.text, { button: copy })),
      { kind: "buttons", align: "center", buttons: [
        { ...copy, row: 1 }, { kind: "url", text: "Mission site", row: 1, column: 1, url },
      ] }),
    rich(heading(4, "Preflight checks"), { kind: "list", ordered: true, items: [
      { text: text("Review telemetry"), blocks: [{ kind: "list", ordered: false, items: [
        { text: text("Power"), checkbox: true, checked: true },
        { text: text("Pressure"), checkbox: true, checked: false },
      ] }] }, { text: text("Confirm launch") },
    ] }, { kind: "quote", blocks: [paragraph(span("italic", "All systems ready."))], caption: text("Flight director") }),
    rich({ kind: "details", open: true, title: text("Schedule"), blocks: [
      { kind: "table", title: text("Launch timeline"), rows: [
        [{ text: text("Phase"), header: true }, { text: text("UTC"), header: true }],
        [{ text: text("Countdown") }, { text: text("14:20") }],
        [{ text: text("Liftoff") }, { text: text("14:30") }],
        [{ text: text("Times are provisional"), colSpan: 2 }],
      ] },
    ] }, { kind: "details", open: false, title: text("Backup window"), blocks: [paragraph(text("Tomorrow at 15:00 UTC"))] }),
    rich(heading(5, "Telemetry"), { kind: "pre", language: "js", text: text("if (ready) {\n  launch();\n}") },
      heading(6, "Velocity"), { kind: "math", source: "v = d / t" },
      paragraph(text("Acceleration: "), { kind: "math", source: "a = Δv / Δt" })),
    rich({ kind: "group", mode: "cover", caption: { text: text("Launch gallery") }, blocks: [
      media("photo", ["launch-wide", "launch.jpg", "image/jpeg", 27494, 640, 216], "Liftoff"),
    ] }),
    rich(media("video", ["launch.webm", "launch.webm", "video/webm", 23482, 480, 270, 2], "Launch replay")),
    rich(media("audio", ["launch.ogg", "launch.ogg", "audio/ogg", 1984, undefined, undefined, 8], "Radio check"),
      media("file", ["document-3", "report.csv", "text/csv", 23], "Flight report", 1),
      { kind: "media", mediaKind: "map", caption: { text: text("Landing zone") } }),
    { kind: "rich", text: "", richMessage: { rtl: true, blocks: [paragraph(text("العد التنازلي للإطلاق"))] } },
    { ...rich(heading(3, "Ready for flight"), paragraph(text("Review the "), plan, text(" before liftoff.")),
      { kind: "buttons", align: "left", buttons: [copy] }), text: room.summary },
    ...(process.env.DERP_TEST_RICH_IMAGE === "1" ? [
      rich({ kind: "media", mediaKind: "photo",
        url: "http://127.0.0.1:" + process.env.DERP_TEST_PORT + "/kit-image/launch-wide.jpg",
        caption: { text: text("Launch timeline"), credit: text("Mission control") } }),
    ] : []),
    ...(process.env.DERP_TEST_PACK_LINKS === "1" ? [
      rich(paragraph(span("link", "Sticker collection", { url: "tg://addstickers?set=Cats_Pack" }),
        text(" · "), span("link", "Shared folder", { url: "tg://addlist?slug=Flight-01" }))),
      { kind: "text", text: "Open stickers · Open folder", formats: [
        { kind: "textUrl", offset: 0, length: 13, url: "tg://addstickers?set=Orbit_2" },
        { kind: "textUrl", offset: 16, length: 11, url: "tg://addlist?slug=Orbit-2" },
      ] },
      rich(paragraph(span("link", "Duplicate parameter", { url: "tg://addstickers?set=A&set=B" }))),
    ] : []),
    ...(process.env.DERP_TEST_TABLES === "1" ? [
      rich(heading(3, "Mission control · launch window"), { kind: "table", title: text("Launch timeline"), rows: [
        [{ text: text("Phase"), header: true }, { text: text("UTC"), header: true }],
        [{ text: text("Countdown") }, { text: text("14:20") }],
        [{ text: text("Liftoff") }, { text: text("14:30") }],
        [{ text: text("Times are provisional"), colSpan: 2 }],
      ] }),
      rich({ kind: "table", title: text("Ground stations"), rows: [
        [{ text: text("UTC"), header: true }, { text: text("Tracking station"), header: true, colSpan: 2 }],
        [{ text: text("14:20"), rowSpan: 2 }, { text: text("North") }, { text: text("Prepare the primary telemetry channel for launch") }],
        [{ text: text("South") }, { text: text("Monitor the backup radio link") }],
        [{ text: text("14:30") }, { text: text("Confirm separation"), colSpan: 2 }],
      ] }),
    ] : []),
    ...(process.env.DERP_TEST_CELLS === "1" ? [
      rich({ kind: "table", title: text("Mission commands"), rows: [
        [{ text: text("Action"), header: true }, { text: text("Description"), header: true }],
        [{ text: span("command", "/status", { command: "/status" }) }, { text: text("Read the latest orbital telemetry and signal strength") }],
        [{ text: span("button", copy.text, { button: copy }) }, { text: text("Flight number") }],
        [{ text: text("Next") }, { text: concat(text("Run "), span("command", "/help", { command: "/help" }), text(" for instructions")) }],
        [{ text: span("code", "T-10") }, { text: text("Countdown") }],
      ] }),
    ] : []),
    ...(process.env.DERP_TEST_SPOILERS === "1" ? [
      rich({ kind: "details", open: false, title: text("Landing report"),
        blocks: [paragraph(text("The capsule landed in the Pacific Ocean."))] }),
      rich(paragraph(text("Result "), span("spoiler", "Contact confirmed by the recovery team"))),
      rich({ kind: "table", title: text("Recovery"), rows: [
        [{ text: text("Phase"), header: true }, { text: text("Status"), header: true }],
        [{ text: text("Landing") }, { text: { kind: "spoiler", child: concat(span("bold", "Confirmed"), text(" by the primary tracking station at 14:30 UTC")) } }],
        [{ text: text("Crew") }, { text: text("Ready") }],
      ] }),
    ] : []),
    ...(process.env.DERP_TEST_TYPE === "1" ? [
      rich(heading(1, "Flight journal"), { kind: "author", author: text("Anna Lee") },
        { kind: "divider" }, heading(2, "Briefing and crew assignments"),
        paragraph(text("O"), span("subscript", "2"), text(" · m"), span("superscript", "2"), text(" · Area and oxygen"))),
      rich(heading(2, "Oxygen and cabin pressure"), paragraph(text("CO"), span("subscript", "2"), text(" and H"), span("subscript", "2"), text("O"))),
      rich({ kind: "author", author: text("Mission Control and Operations") }),
      rich(paragraph(text("Velocity in m/s"), span("superscript", "2"), text(" and tank volume in m"), span("superscript", "3"))),
    ] : []),
    ...(process.env.DERP_TEST_CAPTIONS === "1" ? [
      rich({ kind: "group", blocks: [paragraph(text("Orbit"))],
        caption: { text: text("Launch and recovery schedule"), credit: text("Not displayed in a group") } }),
      rich({ kind: "media", mediaKind: "photo", caption: { text: text("Final approach to the station") } }),
      rich({ kind: "media", mediaKind: "photo", caption: { credit: text("Mission Control and Operations") } }),
      rich({ kind: "media", mediaKind: "photo",
        caption: { text: text("Arrival at the orbital station"), credit: text("Mission Control and Operations") } }),
      rich({ kind: "media", mediaKind: "photo", caption: {} }),
    ] : []),
    ...(process.env.DERP_TEST_CODE_WIDTH === "1" ? [
      rich({ kind: "pre", text: text("iiiiiiiiiiiiiiiiiiiiiiiiiiiiii\n  launch();") }),
      rich({ kind: "pre", text: text("WWWWWWWWWWWWWWWWWWWWWWWWWWWWWW\n  launch();") }),
      rich(paragraph(text("ID "), span("code", "iiiiiiiiiiiiiiiiiiiiiiiiiiiiii"))),
      rich(paragraph(text("ID "), span("code", "WWWWWWWWWWWWWWWWWWWWWWWWWWWWWW"))),
    ] : []),
    ...(process.env.DERP_TEST_PUBLIC_AV === "1" ? [
      rich({ kind: "media", mediaKind: "video", url: "http://127.0.0.1:" + process.env.DERP_TEST_PORT + "/public-media/retry.webm",
        caption: { text: text("Retry stream") } }),
      rich({ kind: "media", mediaKind: "video", attachment: { name: "launch.webm", url: "http://127.0.0.1:" + process.env.DERP_TEST_PORT + "/public-media/launch.webm" },
        caption: { text: text("External video") } }),
      rich({ kind: "media", mediaKind: "audio", url: "http://127.0.0.1:" + process.env.DERP_TEST_PORT + "/public-media/launch.ogg",
        caption: { text: text("External audio") } }),
    ] : []),
  ].map((row, i, rows) => {
    const mine = [3, 6, 9, 12].includes(i);
    return { id: String(2501 + i), chatId: room.id, mine, author: mine ? "Alex" : "Anna Lee",
      senderId: mine ? "alex" : "anna", timestamp: room.timestamp - (rows.length - 1 - i) * 60000,
      ...row };
  });
}

const linkedImages = process.env.DERP_TEST_LINKED_IMAGES === "1";
const imageUrl = file => "http://127.0.0.1:" + process.env.DERP_TEST_PORT + "/kit-image/" + file;
const stories = process.env.DERP_TEST_STORIES === "1" ? {
  id: "tg:24", accountId: "tg", source: "Telegram", name: "Story cards", type: "Group",
  summary: "Watch the launch", timestamp: now + 24000, unread: 0,
} : null;
if (stories) chats.push(stories);

function storyCards(room) {
  const media = "/api/accounts/tg/telegram-media/";
  const story = (id, fields, file) => ({
    kind: "story", text: "", story: { peerId: "u:24", id, authorName: "Anna Lee",
      date: now - 3600000, expireDate: now + 82800000, ...fields },
    ...(file ? { attachment: media + file + "?fileId=story", fileName: fields.media.name } : {}),
  });
  const preview = (slug, title, description, fields, file) => {
    const url = "https://fixture.invalid/" + slug;
    return { kind: "preview", text: url, links: [{ offset: 0, length: url.length, url }],
      linkPreview: { url, siteName: "Flight Journal", title, description, ...fields,
        ...(file ? { hasPhoto: true, poster: linkedImages
          ? imageUrl(file === "crew" ? "badge.webp" : "launch-wide.jpg")
          : media + file + "?fileId=poster&q=hd" } : {}) },
      ...(fields.media ? { attachment: media + file + "?fileId=preview" } : {}) };
  };
  const caption = "🚀 Countdown starts at 14:30 UTC";
  return [
    story(1, {}),
    story(2, { expired: true, date: now - 90000000, expireDate: now - 3600000 }),
    story(3, { unavailable: true }),
    story(4, { forwardedFrom: { peerId: "2", name: "Notes", messageId: 123 },
      caption: "The original flight plan" }),
    story(5, { closeFriends: true, authorAvatar: media + "crew",
      media: { kind: "photo", name: "tower-narrow.jpg", mimeType: "image/jpeg",
        width: 152, height: 427, size: 12291 } }, "tower-narrow"),
    story(6, { caption, formats: [
      { kind: "bold", offset: caption.indexOf("Countdown"), length: 9 },
      { kind: "italic", offset: caption.indexOf("14:30"), length: 9 },
    ], media: { kind: "video", name: "tower.webm", mimeType: "video/webm",
      width: 144, height: 384, duration: 2, size: 8301 } }, "tower.webm"),
    story(7, { viaMention: true, caption: "Thanks for joining us!" }),
    preview("schedule", "Mission schedule", "All launch times are shown in UTC.", {}),
    preview("crew", "Flight crew", "Meet the team behind the mission.", { photoSize: "small" }, "crew"),
    preview("gallery", "Above the clouds", "Photographs from the launch site.",
      { photoSize: "large" }, "launch-wide"),
    preview("launch", room.summary, "Replay the first seconds of flight.", {
      type: "video", photoSize: "large", media: { kind: "video", name: "launch.webm",
        mimeType: "video/webm", width: 480, height: 270, duration: 2, size: 23482 },
    }, "launch.webm"),
  ].map((row, i, rows) => {
    const mine = [3, 6, 8].includes(i);
    return { id: String(2401 + i), chatId: room.id, mine, author: mine ? "Alex" : "Anna Lee",
      senderId: mine ? "alex" : "anna", timestamp: room.timestamp - (rows.length - 1 - i) * 60000,
      ...row };
  });
}

// DERP_TEST_HISTORY=1. The anchor lies outside both regular pages. The newer
// window overlaps the head by five rows so the clients must merge by ID.
function timeline(chat) {
  const messages = Array.from({ length: 145 }, (_, index) => {
    const id = 805 + index, mine = id % 2 === 0;
    const reply = id === 850 || id === 949;
    const quote = "Original launch plan";
    return { id: String(id), chatId: chat.id, author: mine ? "Alex" : "Anna Lee",
      senderId: mine ? "alex" : "anna", mine, kind: "text",
      timestamp: chat.timestamp - (949 - id) * 60000,
      text: id === 829 ? quote : reply ? chat.summary : "Flight log " + id,
      ...(reply ? { parent: "829", replyQuote: quote } : {}) };
  });
  return { messages, cursor: null };
}
const historyFailures = new Set();
async function timelinePage(req, route, around, cursor, history, json, drafts, outbox) {
  // The web client fetches /open and /messages concurrently on first select.
  // Native sends Origin on every GET and opens with /open alone.
  const native = !!req.headers.origin && !req.headers.referer;
  const key = (native ? "native:" : "web:") +
    (around ? "around:" + around : cursor ? "older:" + cursor : native ? "initial" : route);
  if (prependHistory && cursor) {
    console.log("prepend", cursor);
    await new Promise(resolve => setTimeout(resolve, 650));
  }
  if (!prependHistory && !editHistory && (!around || around === "854") && !historyFailures.has(key)) {
    historyFailures.add(key);
    await new Promise(resolve => setTimeout(resolve, around || cursor ? 350 : 1200));
    return json({ error: around ? "Could not load newer messages." :
      cursor ? "Could not load older messages." : "Could not load messages." }, 503);
  }
  const rows = history.messages;
  if (around) {
    const center = rows.findIndex(m => m.id === around);
    if (center === -1) return json({ error: "Message not found" }, 404);
    const half = around === "854" ? 50 : 25;
    return json({ messages: rows.slice(Math.max(0, center - half + 1), center + half + 1), cursor: null });
  }
  const end = cursor ? rows.findIndex(m => m.id === cursor) : rows.length;
  if (end === -1) return json({ error: "Unknown history cursor" }, 400);
  const messages = rows.slice(Math.max(0, end - 50), end);
  const page = { messages, cursor: cursor ? null : messages[0]?.id ?? null };
  return json(route === "open" ? { history: page, drafts, outbox } : page);
}

const rcAttachments = process.env.DERP_TEST_RC_ATTACH === "1";
const rcFiles = new Map([
  ["4302", { id: "notes", name: "flight-notes.txt", type: "text/plain" }],
  ["4303", { id: "launch", name: "launch-wide.jpg", type: "image/jpeg" }],
]);
function attachmentCards(chatId) {
  const url = id => "/api/chats/" + encodeURIComponent(chatId) + "/messages/" + id +
    "/attachment?fileId=" + rcFiles.get(id).id;
  return [
    { id: "4301", attachments: [{ title: "Flight review", text: "All systems **ready**." },
      { text: "Clear skies at the launch site." }] },
    { id: "4302", attachments: [{ author_name: "Max Green", ts: now, text: "Final flight notes",
      attachments: [{ title: rcFiles.get("4302").name, title_link: url("4302") }] }] },
    { id: "4303", attachments: [{ title: "Liftoff", image_url: linkedImages ? imageUrl("launch-wide.jpg") : url("4303"),
      image_dimensions: { width: 640, height: 216 }, description: "View from the observation deck.",
      fields: [{ title: "Pad", value: 4 }, { title: "Details", value: "https://example.org/flight" }] }] },
    ...(process.env.DERP_TEST_PUBLIC_AV === "1" ? [
      { id: "4304", attachments: [{ title: "Flight recording", video_url: "http://127.0.0.1:" + process.env.DERP_TEST_PORT + "/public-media/launch.webm" }] },
      { id: "4305", attachments: [{ author_name: "Max Green", ts: now, text: "Playback",
        attachments: [{ title: "Launch video", video_url: "http://127.0.0.1:" + process.env.DERP_TEST_PORT + "/public-media/launch.webm" }] }] },
    ] : []),
  ].map(({ id, attachments }, i) => ({ id, chatId, author: "Anna Lee", senderId: "user-Anna Lee",
    mine: false, kind: "text", text: "", raw: { attachments }, timestamp: now + (i + 3) * 60000 }));
}

const histories = new Map(chats.map(chat => {
  if (deep && (chat === orbit || chat === orbitChannel)) return [chat.id, { messages: orbitMessages(chat), cursor: null }];
  if (chat === rounds) return [chat.id,{cursor:null,messages:["launch","tower","launch"].map((file,i)=>({
    id:String(2601+i),chatId:chat.id,author:i===1?"Alex":"Anna Lee",mine:i===1,kind:"round-video",
    mediaUnread:i===0,text:"",fileName:file+".webm",timestamp:now-120000+i*60000,
    attachment:"/api/accounts/tg/telegram-media/"+file+".webm?v="+i,
    media:{width:480,height:480,duration:2,mimeType:"video/webm"},
  }))}];
  if (chat === richRoom) return [chat.id, { messages: richDocuments(chat), cursor: null }];
  if (chat === stories) return [chat.id, { messages: storyCards(chat), cursor: null }];
  if (retryHistory && chat.id === "tg:11") return [chat.id, timeline(chat)];
  if (chat === calls?.room) return [chat.id, { messages: calls.messages, cursor: null }];
  if (chat === kit?.room) return [chat.id, { messages: kit.messages, cursor: null }];
  if (kit?.form && chat.id === "rc:dm-sam") return [chat.id, { messages: [], cursor: null }];
  if (chat === helperBot) return [chat.id, { messages: process.env.DERP_TEST_BOTS === "empty" ? [] : botMessages(2101, chat.timestamp), cursor: null }];
  if (chat === forum) {
    const texts = ["Welcome to the forum", "Telemetry is online", "Engines are ready",
      "Weather is clear", "Starting the countdown", "Ready for launch"];
    const messages = texts.map((text, i) => {
      const topicId = ["1", "20", "30", "20", "20", "20"][i];
      const id = 60 + i;
      topics.find(t => t.id === Number(topicId)).topMessageId = id;
      return { id: String(id), chatId: chat.id, topicId, parent: topicId, text, kind: "text",
        author: i === 1 ? "Alex" : "Anna Lee", mine: i === 1, senderId: i === 1 ? "Alex" : "Anna",
        timestamp: chat.timestamp - (texts.length - 1 - i) * 60000 };
    });
    return [chat.id, { messages, cursor: null }];
  }
  const messages = [
    ["Anna Lee", "Are we still meeting tomorrow?"],
    ["Anna Lee", "Встречаемся в парке в 10 утра."],
    ["Alex", "Yes, that works for me."],
    ["Alex", "Here is the route https://example.org/maps/park. Bring a jacket!"],
    ["Max Green", "A longer message to check wrapping on both desktop and mobile layouts.\nSecond line with a link https://example.org/notes"],
    ["Anna Lee", chat.summary],
  ].map(([author, text], i) => ({ id: String((chat.id === "tg:2" ? 201 : 1) + i), chatId: chat.id, author, senderId: "user-" + author,
    mine: author === "Alex", text, kind: "text", timestamp: now - (5 - i) * 60000 - (i < 4 ? 86400000 : 0) }));
  if (process.env.DERP_TEST_LINK_ENTITIES && chat.id === "tg:1") {
    const route = "example.org/maps/park";
    messages[3].text = "Here is the route through " + route + ". Bring a jacket!";
    messages[3].links = [{ offset: messages[3].text.indexOf(route), length: route.length }];
    const notes = "our notes for the meeting";
    messages[4].text = messages[4].text.replace("https://example.org/notes", notes);
    messages[4].links = [{ offset: messages[4].text.indexOf(notes), length: notes.length, url: "example.org/notes" }];
  }
  if (process.env.DERP_TEST_VARIANTS && chat.id === "tg:1") {
    const video = { text: "", fileName: "launch.webm", attachment: "/api/accounts/tg/telegram-media/launch.webm",
      media: { width: 480, height: 270, duration: 2, mimeType: "video/webm" } };
    const rows = process.env.DERP_TEST_VARIANTS === "video" ? [
      { ...video, kind: "sticker" },
      { ...video, kind: "round-video", mine: true, author: "Alex", senderId: "user-Alex" },
    ] : [
      { kind: "system", service: { kind: "chat-created", text: "Anna created this group" }, text: "Anna created this group" },
      { text: "Launch window" }, { text: "Ready for departure" },
      { text: "Countdown", forwardedFrom: { name: "Notes", peerId: "2", messageId: 123 } },
      { text: "https://example.org/launch", linkPreview: { url: "https://example.org/launch",
        siteName: "Flight Journal", title: "Above the clouds", description: "Launch conditions and flight plan." } },
    ];
    return [chat.id, { cursor: null, messages: rows.map((row, i) => ({ ...messages[0],
      timestamp: now - (rows.length - i) * 60000, id: String(i + 1), ...row })) }];
  }
  if (chat.id === "tg:15") return [chat.id,{cursor:null,messages:[0,1,2].map(i=>({id:String(1200+i),chatId:chat.id,author:i===1?"Alex":"Anna Lee",mine:i===1,kind:i===2?"audio":"voice",text:"",fileName:"launch.ogg",attachment:"/api/accounts/tg/telegram-media/launch.ogg?clip="+i,media:{duration:8,waveform:Array.from({length:96},(_,j)=>(j*7)%32)},timestamp:now-(2-i)*60000,...(i===0?{mediaUnread:true}:i===1?{transcription:{text:"Launch in eight seconds."}}:{})}))}];
  if (chat.id === "tg:13" || chat.id === "tg:14") return [chat.id, {cursor:null, messages:[
    {id:"1100",chatId:chat.id,author:"Anna Lee",mine:false,kind:chat.id==="tg:14"?"video":"animation",text:"Liftoff",fileName:"launch.webm",attachment:"/api/accounts/tg/telegram-media/launch.webm",media:{width:480,height:270,duration:2,mimeType:"video/webm"},timestamp:now-60000},
    {id:"1101",chatId:chat.id,author:"Alex",mine:true,kind:chat.id==="tg:14"?"video":"animation",text:"",fileName:"tower.webm",attachment:"/api/accounts/tg/telegram-media/tower.webm",media:{width:144,height:384,duration:2,mimeType:"video/webm"},timestamp:now},
  ]}];
  if (chat.id === "tg:12") return [chat.id, { cursor: null,
    messages: [
      ["Final score: 3–1!", [["spoiler","3–1"]]],
      ["🎬 В главных ролях Анна и Максим.", [["spoiler","Анна"],["spoiler","Максим"]]],
      ["The butler did it", [["spoiler","The butler did it"]]],
      ["Read the book before you learn that the detective is actually the missing witness.", [["spoiler","the detective is actually the missing witness"]]],
      ["Before and after", [["bold","Before"],["spoiler","and"],["italic","after"]]],
      ["Hint: blue door", [["blockquote","Hint: blue door"],["spoiler","blue door"]]],
      ["Run play() first", [["code","play()"]]],
      ["Movie night", []],
    ].map(([text,styles],i)=>{
      const formats = styles.map(([kind,value])=>({kind,offset:text.indexOf(value),length:value.length}));
      const mine = i===2 || i===3;
      return {id:String(1000+i),chatId:chat.id,author:mine?"Alex":"Anna Lee",mine,kind:"text",text,formats,timestamp:now-(7-i)*60000};
    }) }];
  if (chat.id === "tg:11") return [chat.id, { cursor: null,
    messages: [
      ["An update\n🚀 Запуск сегодня в 14:30\nPlease confirm.", [["blockquote","🚀 Запуск сегодня в 14:30"],["bold","Запуск"],["italic","сегодня"]]],
      ["A quoted line with a link to the project overview and some extra words to test wrapping.", [["expandableBlockquote"],["textUrl","project overview","https://example.org/project"],["underline","wrapping"]]],
      ["fn main() {\n    log(42);\n}", [["pre"]]],
      ["Two notes\nFirst item\nSecond item\nDone", [["blockquote","Second item"],["blockquote","First item"],["bold","Done"]]],
      ["Example\nconst answer = 42;\nTry it.", [["pre","const answer = 42;"]]],
      ["Code sample", [["code"]]],
    ].map(([text,styles],i)=>{
      const formats = styles.map(([kind,value=text,url])=>({kind,offset:text.indexOf(value),length:value.length,url}));
      const mine = i===1 || i===2 || i===4;
      return {id:String(900+i),chatId:chat.id,author:mine?"Alex":"Anna Lee",mine,kind:"text",text,formats,timestamp:now-(5-i)*60000};
    }) }];
  if (chat.id === "tg:10") return [chat.id, { cursor: null,
    messages: [
      ["🚀 Запуск сегодня в 14:30", [["bold","Запуск сегодня"],["italic","сегодня"],["underline","14:30"]]],
      ["Old time 12:00  New time 14:30", [["strike","Old time 12:00"],["bold","New time"],["italic","14:30"]]],
      ["Read the project overview before we meet.", [["textUrl","project overview","https://example.org/project"],["bold","project"]]],
      ["A longer message with overlapping formatting across several words and lines.\nOne more line for the wrap test.", [["italic","longer message with overlapping formatting"],["bold","overlapping formatting across several words"],["underline","formatting across several words and lines."],["strike","several words"],["bold","One more line"]]],
      ["See the new release notes", [["underline","new"],["link","release notes","https://example.org/release"]]],
      ["Release notes", [["bold","Release notes"]]],
    ].map(([text,styles],i)=>{
      const formats = [], links = [];
      for(const [kind,value,url] of styles) {
        const range = {offset:text.indexOf(value),length:value.length,url};
        if(kind === "link") links.push(range);
        else formats.push({...range,kind});
      }
      const mine = i===2 || i===3;
      return {id:String(800+i),chatId:chat.id,author:mine?"Alex":"Anna Lee",mine,kind:"text",text,formats,links,timestamp:now-(5-i)*60000};
    }) }];
  if (chat.id === "tg:9") return [chat.id, { cursor: null,
    messages: [
      ["Anna", "Lee", "+1 202 555 0143", false],
      ["", "Иванова", "+1 202 555 0105", false],
      ["", "", "+1 202 555 0133", true],
      ["Chris", "Ray", "", true],
      ["Александра", "Константинопольская-Смирнова", "+1 202 555 0177", false],
      ["Max", "Green", "+1 202 555 0127", true],
    ].map(([firstName,lastName,phoneNumber,mine],i)=>({
      id:String(700+i), chatId:chat.id, mine, author:mine?"Alex":"Anna Lee",kind:"contact",
      text:i===5?"Call before noon":"",timestamp:now-(5-i)*60000,
      contact:{firstName,lastName,phoneNumber,...(i===0?{peer:{id:"user-0"}}:{})},
    })) }];
  if (chat.id === "tg:8") return [chat.id, { cursor: null,
    messages: [
      ["Where should we meet?", ["Library", "Town hall"], false, true],
      ["Что взять с собой?", ["Воду", "Плед", "Яблоки"], true, false],
      ["Select a date", ["Monday", "Tuesday", "Friday"], false, false],
    ].map(([question, names, multipleChoice, closed], i) => ({
      id: String(600+i), chatId: chat.id, mine: i===1, author: i===1 ? "Alex" : "Anna Lee",
      kind: "poll", text: "", timestamp: now - (2-i)*60000,
      poll: { question, multipleChoice, closed, publicVoters: closed, answers: names.map((text,j)=>({text,option:String(j)})),
        results: { totalVoters: 4, answers:names.map((_,j)=>({option:String(j),voters:[3,1,0][j],chosen:closed && j===1})) } },
    })) }];
  if (chat.id === "tg:7" && process.env.DERP_TEST_MEDIA === "pages") return [chat.id, { cursor: null,
    messages: Array.from({ length: 18 }, (_, i) => {
      const photo = i % 3 === 0;
      const [asset, width, height] = pictures[Math.floor(i / 3) % pictures.length];
      return {
        id: String(900 - i), chatId: chat.id, mine: false, author: "Anna Lee", kind: "file",
        fileName: photo ? asset + "-" + i + ".jpg" : i === 1 ? "opaque.png" : "report-" + i + ".csv",
        media: photo ? { width, height, mimeType: "image/jpeg" }
          : { size: 23, mimeType: i === 1 ? "application/octet-stream" : "text/csv" },
        text: "Document " + i, timestamp: now - i * 60000,
        attachment: "/api/accounts/tg/telegram-media/" + (photo ? asset : "document-3"),
      };
    }),
  }];
  if (chat.id === "tg:7" && process.env.DERP_TEST_MEDIA === "preview") return [chat.id, { cursor: null,
    messages: [
      { id: "500", chatId: chat.id, mine: false, author: "Anna Lee", kind: "file",
        fileName: "report.csv", media: { size: 23, mimeType: "text/csv" }, text: "Flight report",
        timestamp: now - 60000, attachment: "/api/accounts/tg/telegram-media/document-3" },
      { id: "501", chatId: chat.id, mine: false, author: "Anna Lee", kind: "file",
        fileName: "crew.jpg", media: { width: 512, height: 512, mimeType: "image/jpeg" }, text: "Flight crew",
        timestamp: now, attachment: "/api/accounts/tg/telegram-media/crew" },
    ] }];
  if (chat.id === "tg:7" && process.env.DERP_TEST_MEDIA === "files") return [chat.id, { cursor: null,
    messages: [0, 1, 3].map(i => ({
      id: String(500 + i), groupedId: "documents", chatId: chat.id, mine: false, author: "Anna Lee",
      kind: "file", fileName: documents[i][0], media: { size: documents[i][1] },
      text: i === 0 ? "For tomorrow" : "", timestamp: now - (3 - i) * 60000,
      attachment: "/api/accounts/tg/telegram-media/document-" + i,
    })) }];
  if (chat.id === "tg:7") return [chat.id, { cursor: null,
    messages: documents.map(([fileName, size, mine, text], i) => ({
      id: String(500 + i), chatId: chat.id, mine, author: mine ? "Alex" : "Anna Lee",
      kind: "file", fileName, media: { size }, text, timestamp: now - (3 - i) * 60000,
      attachment: "/api/accounts/tg/telegram-media/document-" + i,
    })) }];
  if (chat.id === "tg:6" && process.env.DERP_TEST_MEDIA === "quotes") {
    const row = (id, fields) => ({ id: String(id), chatId: chat.id, author: "Anna Lee",
      mine: false, kind: "text", text: "", timestamp: now - (470 - id) * 60000, ...fields });
    const album = pictures.map(([name, width, height], i) => row(450+i, {
      groupedId: i < 2 ? "captioned" : "silent", kind: "photo", fileName: name + ".jpg",
      text: i === 0 ? "Flight   crew\nready" : "", media: { width, height, mimeType: "image/jpeg" },
      attachment: "/api/accounts/tg/telegram-media/" + name,
    }));
    return [chat.id, {cursor:null, messages:[...album,
      ...Array.from({length:10}, (_,i) => row(454+i,{text:"Mission update " + (i+1)})),
      row(464, {parent:"451", text:"Which crew?"}),
      row(465, {parent:"453", text:"Both photos"}),
      row(466, {parent:"451", replyQuote:"ready", text:"Confirmed"}),
    ]}];
  }
  if (chat.id === "tg:6" && process.env.DERP_TEST_MEDIA === "mixed") return [chat.id, { cursor: null,
    messages: [0, 1, 2, 3].map(i => {
      const [name, width, height] = pictures[i];
      return { id: String(440 + i), groupedId: i < 2 ? "mixed-a" : "mixed-b",
        chatId: chat.id, author: "Anna Lee", mine: false, kind: i === 0 || i === 3 ? "file" : "photo",
        attachment: "/api/accounts/tg/telegram-media/" + name, fileName: name + ".jpg",
        media: { width, height, mimeType: "image/jpeg" }, timestamp: now - (4 - i) * 60000,
        text: ["Flight crew", "Launch tower", "Above the clouds", "   "][i],
        ...(i === 1 ? { forwardedFrom: { name: "Notes", peerId: "2" } } : {}) };
    }) }];
  if (chat.id === "tg:6") return [chat.id, { cursor: null,
    messages: [5, 2, 4, 3].flatMap((count, group) => Array.from({ length: count }, (_, i) => {
      const [name, width, height] = pictures[i % pictures.length];
      const mine = group % 2 === 0 || (process.env.DERP_TEST_MEDIA === "edit" && group === 3);
      if (process.env.DERP_TEST_MEDIA === "files" && group === 3 && i === 0) {
        return {id:"430",groupedId:"album-3",chatId:chat.id,author:"Anna Lee",mine,kind:"video",
          attachment:"/api/accounts/tg/telegram-media/launch.webm",fileName:"launch.webm",
          media:{width:480,height:270,mimeType:"video/webm"},timestamp:now-60000,text:"Countdown"};
      }
      return { id: String(400 + group * 10 + i), groupedId: "album-" + count, chatId: chat.id,
        author: mine ? "Alex" : "Anna Lee", mine, kind: "photo",
        attachment: "/api/accounts/tg/telegram-media/" + name, fileName: name + ".jpg",
        media: { width, height, mimeType: "image/jpeg" }, timestamp: now - (4 - group) * 60000 + i,
        text: group === 3 && !i ? "Countdown" : group === 1 ? ["Flight crew", "Launch tower"][i] : "" };
    })) }];
  if (chat.id === "tg:5") return [chat.id, { cursor: null,
    messages: (monthly ? Array(3).fill(pictures).flat() : pictures).map(([name, width, height, text, mine], i) => ({
      id: String(301 + i), chatId: chat.id, mine, author: mine ? "Alex" : "Anna Lee",
      kind: "photo", attachment: "/api/accounts/tg/telegram-media/" + name,
      fileName: name + ".jpg", media: { width, height, mimeType: "image/jpeg" },
      text: galleryTest && i === 3 ? Array.from({length: 9}, (_, j) =>
        "Log " + (j + 1) + " — Countdown, stage separation and orbital insertion.").join("\n") : text,
      timestamp: monthly ? now - (11 - i) * 60000 - (i < 6 ? 31 * 86400000 : 0) : now - (3 - i) * 60000,
    })).concat(monthly ? [
      {id:"313",chatId:chat.id,author:"Anna Lee",kind:"file",fileName:"Crew portrait",
        media:{mimeType:"image/jpeg",width:512,height:512},attachment:"/api/accounts/tg/telegram-media/crew",
        text:"Portrait",timestamp:now+1000},
      {id:"314",chatId:chat.id,author:"Alex",kind:"text",text:"https://example.org/launch",
        linkPreview:{siteName:"Launch",title:"Above the clouds",url:"https://example.org/launch",
          poster:"/api/accounts/tg/telegram-media/horizon?fileId=poster"},timestamp:now+2000}
    ] : []) }];
  if (chat.id === "tg:2") {
    messages[0].parent = "123";
    messages[0].replyQuote = "Earlier discussion";
    applyReply(messages, messages[2], messages[0].id);
    applyReply(messages, messages[5], messages[1].id);
  }
  if (chat.id === "rc:3" && process.env.DERP_TEST_PACK_LINKS === "1") {
    messages.push(...[
      "[Cats](tg://addstickers?set=Cats) · <tg://addlist?slug=Flight-01|Folder>",
      "tg://addstickers?set=Orbit_3",
      "[Invalid](tg://addlist?slug=A&slug=B)",
    ].map((text, i) => ({ id: String(2701 + i), chatId: chat.id, author: "Anna Lee",
      senderId: "anna", mine: false, kind: "text", text, timestamp: now - (2 - i) * 60000 })));
  }
  if (rcAttachments && chat.id === "rc:3") messages.push(...attachmentCards(chat.id));
  if (chat.id === "rc:4") applyReply(messages, messages[5], null, "2");
  if (chat.id === "tg:1") {
    if (process.env.DERP_TEST_PINS) for (const m of messages.slice(0,Number(process.env.DERP_TEST_PINS))) m.pinned = true;
    Object.assign(messages[3], { emojiCounts: { "🔥": 2 }, myEmoji: ["🔥"] });
    Object.assign(messages[5], { emojiCounts: { "👍": 3, "❤️": 1, "🎉": 12 }, myEmoji: ["❤️"] });
  }
  if (chat.id === "rc:4") {
    Object.assign(messages[4], { emojiCounts: { ":thumbsup:": 4, ":joy:": 2 }, myEmoji: [":joy:"],
      raw: { reactions: { ":thumbsup:": { usernames: ["anna", "max", "chris", "alex"] } } } });
  }
  return [chat.id, { messages, cursor: null }];
}));


const linkedThread = ["[Roadmap](https://example.org/plan!)", "<https://example.org/notes?|Notes>", "See https://example.org/help!"];
const discussion = process.env.DERP_TEST_THREAD_LINKS ? linkedThread : process.env.DERP_TEST_THREAD_POSITION
  ? Array.from({ length: 32 }, (_, i) => `Update ${i + 1} — Check the dates for the next launch before sharing the schedule with the team.`)
  : ["Looks good to me"];
for (const [index, bodies] of [[0, ["Let's meet at noon", "Booked a table"]], [5, discussion]]) {
  const root = histories.get("rc:3").messages[index];
  const replies = bodies.map((text, i) => ({ ...root, id: "reply-" + index + "-" + i, parent: root.id,
    text, author: i ? "Alex" : "Max Green", mine: !!i, timestamp: root.timestamp + (i + 1) * 60000 }));
  threads.set(root.id, replies);
  Object.assign(root, { raw: { tcount: replies.length }, threadParticipating: !!index,
    threadMentioned: !index, threadUnread: !index, threadLastAt: replies.at(-1).timestamp });
}

const outbox = process.env.DERP_TEST_FOLDERS && process.env.DERP_TEST_ARCHIVE ? [] : ["Waiting for connection", "Please review the changes"].map((text, i) => ({
  id: "outbox:fixture-" + i, requestId: "fixture-" + i, chatId: "rc:3", author: "You",
  timestamp: now + (i + 1) * 60000, mine: true, kind: "text", text,
  ...(i ? { delivery: "failed", error: "Delivery failed" } : { delivery: "queued" }),
}));
if (process.env.DERP_TEST_HEADS === "1") {
  outbox.length = 0;
  for (const [i, chat] of chats.slice(0,4).entries()) {
    const id = ["101", "200", "edited", "release"][i];
    chat.unread = 0;
    chat.lastMessage = {id: ["99", "201", "edited", "prior"][i], mine: i === 2, timestamp: now - 10000};
    const row = {chatId:chat.id, id, timestamp:now, author:i === 2 ? "Alex" : "Anna Lee",
      mine:i === 2, kind:i === 3 ? "removed" : "text",
      text:["Sunday   at\nnoon", "Earlier draft", "Revised layout", ""][i],
      ...(i === 2 ? {raw:{unread:true}} : {})};
    histories.set(chat.id, {cursor:null, messages:[row]});
  }
}

const types = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".svg": "image/svg+xml", ".woff2": "font/woff2", ".png": "image/png", ".webmanifest": "application/manifest+json" };
// Enable the account picker without changing the baseline workspace.
if (process.env.DERP_TEST_ROOMS === "1")
  accounts.push({ id: "rc2", source: "Rocket.Chat", name: "Team", url: "https://team.example.org" });
let roomSequence = 0;
const defaults = { theme: process.env.DERP_TEST_LIGHT === "1" ? "light" : "dark", density: "comfortable", notifications: "all", sound: true, showPreviews: true };
const drafts = new Map();
const rejectedClears = new Set();
const sendAttempts = new Map();
const subscribers = new Set();
const uploads = new Map();
const pendingUploads = new Map();
const receipts = new Map();
let rejectUploadOnce = process.env.DERP_TEST_UPLOAD_RETRY === "1";
let loseReceiptOnce = process.env.DERP_TEST_UPLOAD_RECOVERY === "1";
const stickers = [{id:"crew", mimeType:"image/jpeg", title:"Crew"}];
const gifs = ["launch","tower"].map(name=>({id:name+".webm",mimeType:"video/webm",title:name}));
if (process.env.DERP_TEST_GIF_GRID) {
  for (let i=2; i<200; i++) gifs.push({...gifs[i%2], id:"grid-"+i+".webm"});
}
const stickerIndex = {total:process.env.DERP_TEST_INDEX ? 12 : 1,indexed:1,paused:"",failed:0};
async function expressions(action, json) {
  if (action === "gifs" && process.env.DERP_TEST_GIF_STATE) {
    await new Promise(resolve => setTimeout(resolve, 900));
    if (process.env.DERP_TEST_GIF_STATE === "error") return json({error: "GIF service unavailable"}, 503);
    return json({stickers: []});
  }
  if (action === "sticker-packs") {
    const packs = process.env.DERP_TEST_RAILS
      ? Array.from({length:12}, (_, i) => ({title:"Flight "+i,shortName:"flight"+i,stickers,installed:true}))
      : [{title:"Launch",shortName:"launch",stickers,installed:true}];
    return json({ packs, index: stickerIndex });
  }
  if (action === "gifs") return json({ stickers: gifs });
  return json({ stickers, index: stickerIndex });
}
function notifyMessages(chatId) {
  for (const stream of subscribers)
    stream.write("event: change\ndata: " + JSON.stringify({kind:"messages",chatId}) + "\n\n");
}
const contacts = new Map();
// Exercise the real validation, patch semantics and membership rules in an isolated store.
let store;
function fixtureStore() {
  if (store) return store;
  const dir = mkdtempDisposableSync(join(tmpdir(), "derp-parity-store-"));
  process.once("exit", () => { store?.close(); dir.remove(); });
  process.once("SIGINT", () => process.exit(0));
  process.once("SIGTERM", () => process.exit(0));
  store = createStore(dir.path);
  store.updateSettings(defaults);
  return store;
}
if (process.env.DERP_TEST_FOLDERS === "1") {
  fixtureStore().saveFolder({
    name: "Team",
    include: { types: [], chats: ["tg:2", "rc:3"] },
    exclude: { types: [], chats: [] },
    notifications: { mode: "mentions", sound: false, showPreviews: true },
  });
  fixtureStore().saveFolder({
    name: "Updates",
    include: { types: ["Channels"], chats: ["tg:1"] },
    exclude: { types: ["Archived"], chats: ["rc:3"] },
  });
}
// Exercise production payload formatting and logging, never a desktop or AI service.
const notifier = createDesktopNotifier({ enabled: false, onLog: entry => fixtureStore().logNotification(entry) });
function notifyWorkspace() {
  for (const stream of subscribers) stream.write('event: change\ndata: {"kind":"workspace"}\n\n');
}
function notificationPrefs(room) {
  const keys = ["notifications", "muted", "muteUntil", "showPreviews", "sound", "urgency",
    "notificationExceptions", "notificationSchedule", "aiTriage", "aiPrompt"];
  return Object.fromEntries(keys.filter(k => room[k] !== undefined).map(k => [k, room[k]]));
}
function field(value) {
  return typeof value === "string" && value.length > 0 && value.length <= 1024;
}
// Synthetic account scenes. Only the literal test inputs below are accepted.
// DERP_TEST_ACCOUNTS=1 optionally takes DERP_TEST_ACCOUNTS_EMPTY=1 or
// DERP_TEST_ACCOUNTS_RECONNECT=1. The QR encodes inert text and completes on poll 5.
const accountScenes = process.env.DERP_TEST_ACCOUNTS === "1";
const rocketUrl = "https://fixture.invalid";
const flows = new Map();
const accountTools = new Map();
// DERP_TEST_ADMIN=1 adds member editing, advanced chat settings and recent
// actions. All changes below last only for the lifetime of this fixture.
const adminScene = process.env.DERP_TEST_ADMIN === "1";
const adminActions = new Set([
  "management", "members", "edit-member", "admin-log", "chat-setting", "upgrade",
  "invite-links", "create-invite", "edit-invite", "revoke-invite", "delete-invite",
  "join-requests", "resolve-join-request", "resolve-all-join-requests",
]);
const adminData = new Map();
const adminDate = Math.floor(now / 1000);
const team = ["Alex", "Max Green", "Anna Lee", "Chris Ray", "Mia Chen",
  "Sam Hill", "Jules Cook", "Noah Davis", "Eli Grant", "Sara Stone"];
function adminUser(index) {
  const title = team[index];
  return { peer: { id: "u:" + (index + 1), kind: "user" }, title,
    initials: title.split(" ").map(word => word[0]).join(""), color: "blue", hasAvatar: false };
}
function searchAdminUsers(input, json) {
  // Sara cannot be invited directly, exercising the missingUserIds response.
  const peers = [7, 8, 9, 3].map(adminUser).filter(person =>
    person.title.toLowerCase().includes((input.query || "").toLowerCase()));
  return json({ peers: peers.map(person => ({ ...person, category: "user", bot: false, isContact: true })) });
}
function member(person, role = "member", extra = {}) {
  const self = person.peer.id === "u:1";
  return { ...person, role, self: adminScene && self, editable: adminScene && !self,
    rank: "", adminRights: {}, restrictions: {}, untilDate: 0, ...extra };
}
function adminEntry(data, filter, action, actor = adminUser(0), details = []) {
  if (!adminScene) return;
  const id = ++data.lastId;
  data.events.unshift({ id: String(id), date: adminDate + 60 * (id - 107),
    actor, action, details, filter });
}
function invite(data, draft) {
  return { title: draft.title ?? "", requestNeeded: !!draft.requestNeeded,
    usageLimit: draft.usageLimit ?? 0, expireDate: draft.expireDate ?? 0,
    adminId: "u:1", date: adminDate, url: "https://fixture.invalid/join/" + data.linkId++,
    permanent: false, revoked: false, usage: 0, requested: 0, paid: false };
}
function roomAdmin(room) {
  if (adminData.has(room.id)) return adminData.get(room.id);
  const data = {
    settings: { about: "Planning our next trip", username: "", broadcast: false, forum: false,
      slowModeSeconds: 0, hiddenHistory: false, protectedContent: false,
      rights: { changeInfo: true, manageInvites: true, changeType: adminScene,
        manageAdmins: adminScene, restrictMembers: adminScene, manageTopics: adminScene, viewLog: adminScene } },
    members: [member(adminUser(0), "owner"), member(adminUser(1))],
    pending: [{ ...adminUser(3), date: adminDate }], linkId: 0, links: [], events: [], lastId: 100,
  };
  data.links.push(invite(data, { title: "Trip" }));
  if (adminScene) {
    data.settings.grantableAdminRights = { changeInfo: true, deleteMessages: true, banUsers: true,
      inviteUsers: true, pinMessages: true, addAdmins: true, anonymous: true, manageCall: true,
      manageTopics: true, other: true, manageRanks: true };
    data.settings.defaultRestrictions = { sendPolls: true };
    data.members.push(
      member(adminUser(2), "admin", { rank: "Organizer", adminRights: { inviteUsers: true, pinMessages: true } }),
      member(adminUser(4), "restricted", { restrictions: { sendMedia: true }, untilDate: adminDate + 604800 }),
      member(adminUser(5), "removed"), member(adminUser(6)),
    );
    adminEntry(data, "topics", "created a topic", adminUser(2), [{ label: "Topic", text: "Ideas" }]);
    adminEntry(data, "calls", "ended a video chat");
    adminEntry(data, "messages", "pinned a message", adminUser(2));
    adminEntry(data, "admins", "promoted Anna Lee to administrator");
    adminEntry(data, "members", "joined the group", adminUser(1));
    adminEntry(data, "invites", "created an invitation link", adminUser(2));
    adminEntry(data, "settings", "changed the group name", adminUser(0),
      [{ label: "Previous name", text: "Plans" }, { label: "New name", text: room.name }]);
  }
  adminData.set(room.id, data);
  return data;
}

function inviteMember(room, input, json) {
  const data = roomAdmin(room);
  const person = [7, 8, 9, 3].map(adminUser).find(p => p.peer.id === input.userId);
  if (!person) return json({ error: "Unknown person" }, 404);
  if (input.userId === "u:10") return json({ missingUserIds: [input.userId] });
  if (!data.members.some(p => p.peer.id === input.userId)) {
    data.members.push(member(person));
    data.pending = data.pending.filter(p => p.peer.id !== input.userId);
    adminEntry(data, "members", "added " + person.title);
  }
  return json({ missingUserIds: [] });
}
function editMember(data, { userId, change }, json) {
  const person = data.members.find(p => p.peer.id === userId);
  if (!person) return json({ error: "Unknown member" }, 404);
  if (!person.editable) return json({ error: "Cannot edit this member" }, 403);
  let action;
  switch (change?.kind) {
    case "admin": {
      if (!change.rights || person.role === "removed" || typeof change.rank !== "string" ||
          change.rank.length > 16) return json({}, 400);
      const admin = Object.values(change.rights).some(Boolean);
      person.role = admin ? "admin" : "member";
      person.rank = admin ? change.rank : "";
      person.adminRights = change.rights;
      person.restrictions = {};
      person.untilDate = 0;
      action = admin ? "updated administrator permissions for " : "removed administrator permissions from ";
      break;
    }
    case "restrict": {
      if (!change.restrictions || !Number.isInteger(change.untilDate) || change.untilDate < 0 ||
          ["admin", "removed"].includes(person.role)) return json({}, 400);
      person.restrictions = change.restrictions;
      person.role = Object.values(person.restrictions).some(Boolean) ? "restricted" : "member";
      person.untilDate = person.role === "restricted" ? change.untilDate : 0;
      action = "changed permissions for ";
      break;
    }
    case "remove":
    case "unban": {
      const removing = change.kind === "remove";
      if (person.role === "admin" || removing === (person.role === "removed")) return json({}, 400);
      if (removing) person.role = "removed";
      else data.members.splice(data.members.indexOf(person), 1);
      action = removing ? "removed " : "lifted the ban on ";
      break;
    }
    default: return json({}, 400);
  }
  adminEntry(data, change.kind === "admin" ? "admins" : "members", action + person.title);
  return json({});
}
function manageRoom(room, input, json) {
  const data = roomAdmin(room);
  const { action, filter, change, offset, userId, draft, url } = input;
  const query = (input.query || "").toLowerCase();
  switch (action) {
    case "management":
      return json({ title: room.name, ...data.settings });
    case "members": {
      const people = data.members.filter(person => {
        if (!person.title.toLowerCase().includes(query)) return false;
        if (!filter || filter === "members") return person.role !== "removed";
        if (filter === "admins") return ["owner", "admin"].includes(person.role);
        return person.role === filter;
      });
      const start = offset ?? 0;
      if (!Number.isInteger(start) || start < 0) return json({}, 400);
      const end = start + 3;
      return json({ people: people.slice(start, end), count: people.length,
        ...(end < people.length ? { nextOffset: end } : {}) });
    }
    case "edit-member": return editMember(data, input, json);
    case "admin-log": {
      if (!adminScene) return json({}, 403);
      const events = data.events.filter(e => (!input.actorId || e.actor.peer.id === input.actorId) &&
        (!filter || filter === "all" || e.filter === filter) &&
        (!input.beforeId || Number(e.id) < Number(input.beforeId)) &&
        [e.actor.title, e.action, ...e.details.map(d => d.text)].some(s => s.toLowerCase().includes(query)));
      const page = events.slice(0, 3).map(({ filter, ...event }) => event);
      return json({ events: page, ...(events.length > page.length ? { nextId: page.at(-1).id } : {}) });
    }

    case "chat-setting": {
      const { kind, value } = change ?? {};
      if (!adminScene && !["title", "about"].includes(kind)) return json({}, 403);
      if (["title", "about", "username"].includes(kind)) {
        if (typeof value !== "string" || (kind === "title" && !value.trim())) return json({}, 400);
      } else if (["hiddenHistory", "protectedContent", "forum"].includes(kind)) {
        if (typeof value !== "boolean") return json({}, 400);
      } else if (kind === "slowModeSeconds") {
        if (!Number.isInteger(value) || value < 0) return json({}, 400);
      } else if (kind === "defaultRestrictions") {
        if (!value || typeof value !== "object" || Object.values(value).some(v => typeof v !== "boolean"))
          return json({}, 400);
      } else return json({}, 400);
      const old = kind === "title" ? room.name : data.settings[kind];
      if (kind === "title") room.name = value;
      else data.settings[kind] = value;
      const describe = v => typeof v === "object" ? Object.keys(v).filter(k => v[k]).join(", ") || "None" : String(v);
      adminEntry(data, kind === "forum" ? "topics" : "settings", "changed " + kind, adminUser(0),
        [{ label: "Before", text: describe(old) }, { label: "After", text: describe(value) }]);
      notifyWorkspace();
      return json({});
    }
    case "upgrade": {
      if (!adminScene) return json({}, 403);
      const peerId = room.id.slice(room.accountId.length + 1).replace(/^g:/, "c:");
      const id = room.accountId + ":" + peerId;
      if (room.id !== id) {
        const history = histories.get(room.id);
        histories.delete(room.id);
        adminData.delete(room.id);
        room.id = id;
        for (const message of history.messages) message.chatId = id;
        histories.set(id, history);
        adminData.set(id, data);
        adminEntry(data, "settings", "upgraded the group");
        notifyWorkspace();
      }
      return json({ peerId });
    }
    case "invite-links": {
      const links = data.links.filter(link => link.revoked === Boolean(input.revoked));
      const start = offset ? links.findIndex(link => link.url === offset.url) + 1 : 0;
      const page = links.slice(start, start + 3);
      const last = page.at(-1);
      return json({ links: page, count: links.length, ...(start + page.length < links.length
        ? { nextOffset: { date: last.date, url: last.url } } : {}) });
    }
    case "create-invite": {
      if (!draft || typeof draft.title !== "string") return json({}, 400);
      const link = invite(data, draft);
      data.links.push(link);
      adminEntry(data, "invites", "created an invitation link");
      return json(link);
    }
    case "edit-invite":
    case "revoke-invite":
    case "delete-invite": {
      const i = data.links.findIndex(link => link.url === url);
      if (i < 0) return json({}, 404);
      const link = data.links[i];
      if (action === "delete-invite") data.links.splice(i, 1);
      else if (action === "revoke-invite") link.revoked = true;
      else if (draft) {
        const { title, requestNeeded, expireDate, usageLimit } = draft;
        Object.assign(link, { title, requestNeeded, expireDate, usageLimit });
      } else return json({}, 400);
      adminEntry(data, "invites", "updated invitation links");
      return json(link);
    }
    case "join-requests": {
      const people = data.pending.filter(p => p.title.toLowerCase().includes(query));
      return json({ people, count: people.length });
    }
    case "resolve-all-join-requests":
    case "resolve-join-request": {
      if (typeof input.approved !== "boolean") return json({}, 400);
      const all = action === "resolve-all-join-requests";
      const index = data.pending.findIndex(p => p.peer.id === userId);
      if (!all && index < 0) return json({}, 404);
      const decided = all ? data.pending.splice(0) : data.pending.splice(index, 1);
      for (const p of decided) {
        if (input.approved) data.members.push(member(p));
        adminEntry(data, "members", (input.approved ? "approved " : "declined ") + p.title);
      }
      return json({});
    }
  }
}
const demoTheme = {id:"one", title:"Ocean", settings:[{baseTheme:"night",accentColor:"#4188ff",messageColors:["#00ff55"]}]};
const savedChat = {title:"Weekend plans", peer:{id:"1"}, pinned:false};
const demoTag = {reaction:"❤️",title:"Favorites",count:1};
if (process.env.DERP_TEST_DETAILS) {
  chats[0].type = "Bot";
  histories.get("tg:2").messages.at(-1).savedReactions = ["❤️"];
  histories.get("rc:4").messages[0].text = "Launch :crew: and :flight:!";
  histories.get("rc:4").messages[1].text = "*Review* _this_ ~today~ :smile: [link](https://example.org)";
  histories.get("rc:4").messages[2].text = "> Ready for launch?\nYes, `go`";
  histories.get("rc:4").messages[3].text = "```ts\nconst ready = true;\n```";
}
let flowSequence = 0;
function disconnectAccount(id) {
  accounts.splice(accounts.findIndex(a => a.id === id), 1);
  accountTools.delete(id);
  for (let i = chats.length - 1; i >= 0; i--) {
    if (chats[i].accountId !== id) continue;
    const [chat] = chats.splice(i, 1);
    histories.delete(chat.id);
    drafts.delete(chat.id);
    for (let j = outbox.length - 1; j >= 0; j--)
      if (outbox[j].chatId === chat.id) outbox.splice(j, 1);
  }
}
if (accountScenes && process.env.DERP_TEST_ACCOUNTS_EMPTY === "1") {
  for (const { id } of [...accounts]) disconnectAccount(id);
} else if (accountScenes && process.env.DERP_TEST_ACCOUNTS_RECONNECT === "1") {
  for (const account of accounts) account.error = "Sign in again";
}
function connectAccount(id, source, name) {
  let account = accounts.find(a => a.source === source && a.error === "Sign in again")
    ?? accounts.find(a => a.id === id);
  if (account) delete account.error;
  else {
    account = { id, source, name, ...(source === "Rocket.Chat" ? { url: rocketUrl } : {}) };
    accounts.push(account);
    const chatId = id + ":1";
    chats.push({ id: chatId, accountId: id, source, name: "Welcome", type: "Group", unread: 0,
      timestamp: now, summary: "Welcome to the demo" });
    histories.set(chatId, { cursor: null, messages: [{ id: "1", chatId, author: "Anna",
      timestamp: now, mine: false, kind: "text", text: "Welcome to the demo" }] });
  }
  notifyWorkspace();
  return account;
}
function telegramLogin(flowId, input, json) {
  if (!flowId) {
    const qr = input.method === "qr";
    if (!qr && input.phone === "+15550123458") return json({ state: "sign-up-required" });
    if (!qr && !["+15550123456", "+15550123457"].includes(input.phone))
      return json({ error: "Use a demo phone number" }, 400);
    flowId = "demo-" + ++flowSequence;
    if (flows.size >= 32) flows.delete(flows.keys().next().value);
    const state = qr ? "qr" : "code";
    flows.set(flowId, { state, twoStep: !qr && input.phone === "+15550123456", polls: 0 });
    return json({ flowId, state, ...(qr ? { url: "urn:derpmessenger:demo:qr" } : {}) });
  }
  const flow = flows.get(flowId);
  if (!flow) return json({ error: "Sign-in expired" }, 404);
  if (flow.state === "qr") {
    if (input.qr !== true) return json({ error: "Expected QR poll" }, 400);
    if (++flow.polls < 5) return json({ flowId, state: "qr", url: "urn:derpmessenger:demo:qr" });
  } else if (flow.state === "code") {
    if (input.code !== "12345") return json({ error: "Invalid verification code" }, 400);
    if (flow.twoStep) {
      flow.state = "password";
      return json({ flowId, state: flow.state });
    }
  } else if (input.password !== "fixture") return json({ error: "Invalid demo password" }, 400);
  flows.delete(flowId);
  const account = flow.state === "qr" ? connectAccount("tg-qr", "Telegram", "Lee Quinn")
    : flow.twoStep ? connectAccount("tg-demo", "Telegram", "Alex Stone")
    : connectAccount("tg-code", "Telegram", "Anna Reed");
  return json({ state: "authorized", account });
}
const privacyKeys = ["phone-number", "added-by-phone", "last-seen", "profile-photo", "about", "birthday",
  "forwards", "calls", "p2p", "invites", "voice-messages", "saved-music"];
function toolsFor(id) {
  if (!accountTools.has(id)) accountTools.set(id, {
    ttlDays: 90, privacy: new Map(),
    sessions: ["Desktop", "Demo phone", "Demo tablet"].map((device, i) => ({
      id: String(i), current: !i, device, platform: ["Linux", "Android", "iOS"][i],
      appName: i ? "Telegram" : "DerpMessenger", appVersion: "1.0", systemVersion: "1",
      createdAt: now - 86400000, activeAt: now - i * 3600000, country: "Demo",
      region: ["Local", "West", "East"][i], ip: "192.0.2." + (1 + i), passwordPending: false, unconfirmed: false,
    })),
    folders: [
      { id: 2, title: "Work", shared: false, categories: ["groups"], exclusions: [],
        pinned: [], included: ["1"], excluded: [] },
      { id: 3, title: "Launch", shared: true, categories: [], exclusions: [],
        pinned: ["1"], included: id === "tg" ? ["1", "2"] : ["1"], excluded: [] },
    ],
    // Incoming invitations and outgoing links have distinct lifetimes. A partial
    // join leaves unselected peers available under New Chats on the next visit.
    invites: new Map([
      ["demo-launch", { folderId: 3, title: "Launch", ids: ["1", "5", "6"] }],
      ["demo-new", { title: "Countdown", ids: ["2", "5", "6"] }],
      ["demo-team", { folderId: 3, title: "Flight crew", ids: ["1"], owned: true }],
    ]),
    nextLink: 1,
  });
  return accountTools.get(id);
}
function telegramTools(account, input, json) {
  if (input.action === "search-peers") return searchAdminUsers(input, json);
  const state = toolsFor(account.id);
  const { action, key, audience, sessionId, days } = input;
  if (action === "profile") {
    const [firstName, lastName] = account.name.split(" ");
    return json({ firstName, lastName, username: "demo_" + firstName.toLowerCase(), phone: "+15550123456",
      bio: "Design, launch and everything in between.", blocked: false });
  }
  if (action === "sessions") return json({ ttlDays: state.ttlDays, sessions: state.sessions });
  if (action === "session-ttl") {
    if (!Number.isInteger(days) || days < 1 || days > 366) return json({ error: "Invalid lifetime" }, 400);
    state.ttlDays = days;
    return json({});
  }
  if (action === "terminate-session") {
    const index = state.sessions.findIndex(s => !s.current && s.id === sessionId);
    if (index < 0) return json({ error: "Device unavailable" }, 400);
    state.sessions.splice(index, 1);
    return json({});
  }
  if (action === "privacy" || action === "set-privacy") {
    if (!privacyKeys.includes(key)) return json({ error: "Unknown privacy setting" }, 400);
    if (action === "set-privacy") {
      if (!["everyone", "contacts", "nobody"].includes(audience)) return json({ error: "Invalid audience" }, 400);
      state.privacy.set(key, audience);
    }
    const kind = { everyone: "allow-all", contacts: "allow-contacts", nobody: "deny-all" };
    return json({ key, rules: [{ kind: kind[state.privacy.get(key) ?? "contacts"] }], peers: [] });
  }
  if (typeof action === "string" && action.includes("folder-"))
    return folderTools(account.id, state, input, json);
  if (["stickers", "local-stickers", "sticker-pack", "sticker-packs", "gifs"].includes(action))
    return expressions(action, json);
  return json({ error: "Unsupported demo operation" }, 422);
}
function folderPerson(accountId, id) {
  const title = chats.find(c => c.id === accountId + ":" + id)?.name ??
    ({ "2": "Notes", "5": "Launch photos", "6": "Albums" })[id] ?? "Demo channel";
  return { peer: { id, kind: "channel" }, title, category: "channel",
    initials: title.split(/\s+/).slice(0, 2).map(s => s[0]).join(""),
    color: "var(--pref-raised)", hasAvatar: false, bot: false, isContact: false };
}
function folderTools(accountId, state, input, json) {
  const { action, slug, peers, title } = input;
  const invite = state.invites.get(slug);
  const folderId = action.endsWith("-invite") ? invite?.folderId : Number(input.folderId);
  let folder = state.folders.find(f => f.id === folderId);
  const person = id => folderPerson(accountId, id);
  const link = (slug, record) => ({
    title: record.title, url: "tg://addlist?slug=" + slug, peers: record.ids.map(id => person(id).peer),
  });
  const selectedFrom = ids => Array.isArray(peers) && peers.length > 0 && peers.length <= 200 &&
    peers.every(id => ids.includes(id)) && new Set(peers).size === peers.length;
  if (action.endsWith("-invite")) {
    if (!invite) return json({ error: "Invitation expired" }, 404);
  } else if (!folder) return json({ error: "Folder not found" }, 404);
  if (action === "folder-links") {
    const links = [];
    for (const [key, record] of state.invites)
      if (record.owned && record.folderId === folderId) links.push(link(key, record));
    return json({ links });
  }
  if (action === "export-folder-link") {
    if (folder.categories.length || folder.exclusions.length || folder.excluded.length)
      return json({ error: "Remove automatic filters and exclusions before sharing" }, 400);
    if (typeof title !== "string" || title.length > 512 || !selectedFrom(folder.included) ||
        peers.some(id => id.startsWith("u:"))) return json({ error: "Invalid link" }, 400);
    const key = "demo-link-" + state.nextLink++;
    const record = { folderId, title, ids: peers, owned: true };
    state.invites.set(key, record);
    folder.shared = true;
    notifyWorkspace();
    return json(link(key, record));
  }
  if (action === "delete-folder-link") {
    if (!invite?.owned || invite.folderId !== folderId) return json({ error: "Link not found" }, 404);
    state.invites.delete(slug);
    return json({ ok: true });
  }
  const updates = action === "folder-updates" || action === "join-folder-updates";
  const incoming = [...state.invites.values()].find(record => !record.owned && record.folderId === folderId);
  const ids = (updates ? incoming : invite)?.ids ?? [];
  const already = ids.filter(id => folder?.included.includes(id));
  const missing = ids.filter(id => !already.includes(id));
  if (action === "folder-updates")
    return json({ slug: "", folderId, title: "New chats in folder", peers: missing.map(person), already: [] });
  if (action === "check-folder-invite")
    return json({ slug, folderId, title: folder ? "Add chats to folder" : invite.title,
      peers: [...missing, ...already].map(person), already });
  if (action !== "join-folder-updates" && action !== "join-folder-invite")
    return json({ error: "Unsupported folder operation" }, 422);
  if (!selectedFrom(missing)) return json({ error: "Choose new chats from this invitation" }, 400);
  if (!folder) {
    invite.folderId = Math.max(1, ...state.folders.map(f => f.id)) + 1;
    folder = { id: invite.folderId, title: invite.title, shared: true,
      categories: [], exclusions: [], pinned: [], included: [], excluded: [] };
    state.folders.push(folder);
  }
  for (const peer of peers) {
    folder.included.push(peer);
    const id = accountId + ":" + peer;
    if (histories.has(id)) continue;
    chats.push({ id, accountId, source: "Telegram", name: person(peer).title, type: "Channel",
      summary: "", unread: 0, timestamp: now });
    histories.set(id, { cursor: null, messages: [] });
  }
  notifyWorkspace();
  return json({ ok: true });
}
function telegramFolders(id, input, json) {
  const state = toolsFor(id);
  if (!input) return json(state.folders);
  const { action, folder, ids } = input;
  if (action === "save" && Number.isInteger(folder?.id) && folder.id > 0 && field(folder.title) &&
      folder.title.trim() && folder.title.length <= 24 &&
      ["categories", "exclusions", "pinned", "included", "excluded"].every(k => Array.isArray(folder[k]) && folder[k].every(field))) {
    const index = state.folders.findIndex(f => f.id === folder.id);
    if (index < 0) state.folders.push(folder);
    else state.folders[index] = folder;
  } else if (action === "delete" && state.folders.some(f => f.id === input.id)) {
    state.folders = state.folders.filter(f => f.id !== input.id);
    for (const [slug, record] of state.invites) {
      if (record.folderId !== input.id) continue;
      if (record.owned) state.invites.delete(slug);
      else delete record.folderId;
    }
  } else if (action === "reorder" && Array.isArray(ids) && ids.length === state.folders.length &&
             state.folders.every(f => ids.includes(f.id))) {
    state.folders.sort((a,b) => ids.indexOf(a.id) - ids.indexOf(b.id));
  } else return json({ error: "Invalid folder" }, 400);
  notifyWorkspace();
  return json({});
}
const port = Number(process.env.DERP_TEST_PORT ?? 14389);
let origin = "http://127.0.0.1:" + port;
let editDelayed = false;
const server = createServer(async (req, res) => {
  const { pathname, searchParams } = new URL(req.url, origin);
  function json(data, status = 200) {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(data));
  }
  if (req.headers.host !== "127.0.0.1:" + server.address().port) return json({}, 403);
  if (process.env.DERP_TEST_MEDIA_REDIRECT === "1" &&
      /^\/(kit-image|public-media)\/[\w.-]+$/.test(pathname)) {
    const hop = searchParams.get("hop");
    console.log("media-hop", pathname, hop, !!req.headers.origin, !!req.headers.authorization, !!req.headers.cookie);
    if (!hop || hop === "1") {
      res.writeHead(hop ? 307 : 302, { location: hop ? pathname + "?hop=2" : "?hop=1" });
      return res.end();
    }
    if (hop !== "2") return json({}, 400);
  }
  if (process.env.DERP_TEST_PUBLIC_AV === "1" && pathname.startsWith("/public-media/")) {
    const file = pathname.split("/").at(-1);
    console.log("public-media", file, "origin", !!req.headers.origin, "referrer", !!req.headers.referer,
      "authorization", !!req.headers.authorization, "cookies", !!req.headers.cookie, "query", !!searchParams.size);
    if (!["launch.webm", "launch.ogg", "retry.webm"].includes(file)) return json({}, 404);
    if (file === "retry.webm" && !publicMediaRetried) {
      publicMediaRetried = true;
      return json({}, 503);
    }
    const audio = file === "launch.ogg";
    if (process.env.DERP_TEST_AV_DIR) {
      const path = join(process.env.DERP_TEST_AV_DIR, audio ? "launch.ogg" : "launch.webm");
      const { size } = await stat(path);
      const ranges = process.env.DERP_TEST_AV_RANGE === "1";
      const range = ranges && /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
      const start = range ? Number(range[1]) : 0;
      const end = range && range[2] ? Math.min(size - 1, Number(range[2])) : size - 1;
      if (start > end) {
        res.writeHead(416, { "content-range": "bytes */" + size });
        return res.end();
      }
      if (ranges) console.log("media range", file, start, end, size, range ? 206 : 200);
      res.writeHead(range ? 206 : 200, {
        "content-type": audio ? "audio/ogg" : "video/webm", "content-length": end - start + 1,
        ...(ranges ? { "accept-ranges": "bytes" } : {}),
        ...(range ? { "content-range": `bytes ${start}-${end}/${size}` } : {}),
      });
      const stream = createReadStream(path, { start, end });
      try {
        await pipeline(stream, async function* (chunks) {
          for await (const chunk of chunks) {
            await new Promise(resolve => setTimeout(resolve, Number(process.env.DERP_TEST_AV_CHUNK_MS || 2)));
            yield chunk;
          }
        }, res);
      } catch (error) {
        if (!["ERR_STREAM_PREMATURE_CLOSE", "ECONNRESET", "EPIPE"].includes(error.code)) throw error;
      }
      console.log("media transfer", file, stream.bytesRead, "of", size);
      return;
    }
    const data = await readFile(new URL(audio ? "./launch.ogg" : "../../telegram/server/fixture-media/launch.webm", import.meta.url));
    res.writeHead(200, { "content-type": audio ? "audio/ogg" : "video/webm", "content-length": data.length });
    return res.end(data);
  }
  if ((linkedImages || process.env.DERP_TEST_KIT_IMAGES === "1" || process.env.DERP_TEST_RICH_IMAGE === "1") && pathname.startsWith("/kit-image/")) {
    const file = pathname.slice(11);
    console.log("kit-image", file, "origin", !!req.headers.origin, "referrer", !!req.headers.referer,
      "authorization", !!req.headers.authorization, "cookies", !!req.headers.cookie);
    if (!["badge.webp", "launch-wide.jpg"].includes(file)) return json({}, 404);
    const data = await readFile(new URL("../../telegram/server/fixture-media/" + file, import.meta.url));
    res.writeHead(200, { "content-type": file.endsWith("webp") ? "image/webp" : "image/jpeg" });
    return res.end(data);
  }
  if (pathname === "/api/voice/transcribe" && req.method === "POST" && req.headers.origin === origin) {
    const form = await new Request(origin + pathname, {method:"POST", headers:req.headers, body:req, duplex:"half"}).formData();
    const file = form.get("file");
    if (!file?.size || !file.type.startsWith("audio/")) return json({},400);
    console.log("dictation",file.type,file.size);
    await new Promise(resolve=>setTimeout(resolve,750));
    return json({text:"We are ready to launch."});
  }
  if ((galleryTest || process.env.DERP_TEST_VARIANTS || process.env.DERP_TEST_INDEX || process.env.DERP_TEST_MEDIA || stories || richRoom || rounds || helperBot) && pathname.startsWith("/api/accounts/tg/telegram-media/")) {
    if (pathname.endsWith("/launch.ogg")) { const bytes=await readFile(new URL("./launch.ogg", import.meta.url));res.writeHead(200,{"content-type":"audio/ogg","content-length":bytes.length});return res.end(bytes); }
    const grid = process.env.DERP_TEST_GIF_GRID && /\/grid-(\d+)\.webm$/.exec(decodeURIComponent(pathname));
    if (grid || /\/(launch|tower)\.webm$/.test(decodeURIComponent(pathname))) {
      const poster = ["thumb", "story-thumb", "poster"].includes(searchParams.get("fileId"));
      const file = grid ? gifs[Number(grid[1]) % 2].id : decodeURIComponent(pathname).split("/").at(-1).replace(".webm",poster ? "-poster.jpg" : ".webm");
      const data = await readFile(new URL("../../telegram/server/fixture-media/" + file, import.meta.url));
      res.writeHead(200,{"content-type":poster?"image/jpeg":"video/webm","content-length":data.length});
      return res.end(data);
    }
    const name = pathname.split("/").at(-1);
    if (/^document-[0-3]$/.test(name)) {
      if (name === "document-2") return json({}, 503);
      const data = name === "document-3" ? Buffer.from("name,count\nlaunches,12\n") : Buffer.alloc(documents[Number(name.at(-1))][1], 65);
      res.writeHead(200, { "content-type": "application/octet-stream", "content-length": data.length });
      return res.end(data);
    }
    if (!pictures.some(([file]) => file === name)) return json({}, 404);
    if (process.env.DERP_TEST_PHOTO_DELAY) {
      await new Promise(resolve => setTimeout(resolve, Number(process.env.DERP_TEST_PHOTO_DELAY)));
    }
    const data = await readFile(new URL("../../telegram/server/fixture-media/" + name + ".jpg", import.meta.url));
    res.writeHead(200, { "content-type": "image/jpeg", "content-length": data.length });
    return res.end(data);
  }
  if (pathname === "/api/config") return json(accountScenes
    ? { telegramConfigured: true, rocketOAuth: false, rocketUrl } : {});
  if (pathname === "/api/active-chat") return json({});
  if (accountScenes && pathname === "/api/accounts" && req.method === "GET") return json(accounts);
  const login = /^\/api\/accounts\/telegram\/auth(?:\/([^/]+))?$/.exec(pathname);
  const accountPath = /^\/api\/accounts\/([^/]+)(?:\/(telegram|folders))?$/.exec(pathname);
  if (accountScenes && (login || accountPath || pathname === "/api/accounts/rocket/login")) {
    if (req.method !== "GET" && req.headers.origin !== origin) return json({}, 403);
    const account = accountPath && accounts.find(a => a.id === accountPath[1]);
    if (accountPath && !account) return json({ error: "Account not found" }, 404);
    if (account && !accountPath[2] && req.method === "DELETE") {
      disconnectAccount(account.id);
      notifyWorkspace();
      return json({});
    }
    if (account && account.source !== "Telegram") return json({ error: "Telegram required" }, 422);
    if (accountPath?.[2] === "folders" && req.method === "GET") return telegramFolders(account.id, null, json);
    if (req.method !== "POST") return json({}, 405);
    let input;
    try {
      input = await new Request(origin + pathname, {
        method: "POST", headers: req.headers, body: req, duplex: "half",
      }).json();
    } catch { return json({ error: "Invalid request" }, 400); }
    if (!input || typeof input !== "object" || Array.isArray(input)) return json({ error: "Invalid request" }, 400);
    if (login) return telegramLogin(login[1], input, json);
    if (pathname === "/api/accounts/rocket/login") {
      if ((input.url && input.url !== rocketUrl) || input.username !== "fixture" || input.password !== "fixture")
        return json({ error: "Use the demo account" }, 400);
      return json(connectAccount("rc-demo", "Rocket.Chat", "Demo studio"), 201);
    }
    if (accountPath[2] === "folders") return telegramFolders(account.id, input, json);
    if (accountPath[2] !== "telegram") return json({}, 405);
    if (input.action === "tag-saved-message") {
      const row = histories.get("tg:2").messages.find(m=>m.id===String(input.messageId));
      if (!row || !Array.isArray(input.reactions)) return json({},400);
      row.savedReactions=input.reactions;
      notifyMessages("tg:2");
      return json({});
    }
    if (input.action === "themes") return json({themes:[demoTheme]});
    if (input.action === "saved-dialogs") return json({dialogs:[savedChat], selfPeerId:"2"});
    if (input.action === "saved-tags") return json({tags:[demoTag], recommended:["⭐","🔥"]});
    if (input.action === "rename-saved-tag") { demoTag.title = input.title; return json({}); }
    if (input.action === "pin-saved-dialog") { savedChat.pinned=input.pinned; return json({}); }
    return telegramTools(account, input, json);
  }
  if (pathname.endsWith("/emojis")) return json({emojis:process.env.DERP_TEST_DETAILS ? [{name:"crew", aliases:["flight"], extension:"jpg"}] : []});
  if (pathname === "/api/accounts/rc/rocket-emoji" && searchParams.get("name") === "crew") {
    const data = await readFile(new URL("../../telegram/server/fixture-media/crew.jpg",import.meta.url));
    res.writeHead(200,{"content-type":"image/jpeg","content-length":data.length});
    return res.end(data);
  }
  const settings = () => store?.settings() ?? defaults;
  if (pathname === "/api/settings" && req.method === "GET") return json(settings());
  if (pathname === "/api/notifications/log" && req.method === "GET") {
    const limit = Math.trunc(Number(searchParams.get("limit") ?? 50));
    return json({ entries: store?.notificationLog({ limit, chatId: searchParams.get("chatId") }) ?? [] });
  }
  if (pathname === "/api/notifications/rules" && req.method === "GET") {
    const folders = (store?.folders() ?? []).map(({ id, name, notifications }) =>
      ({ id, name, notifications: notifications ?? null }));
    const overrides = chats.flatMap(room => {
      const prefs = notificationPrefs(room);
      const { id: chatId, accountId, source, name } = room;
      return Object.keys(prefs).length ? [{ chatId, accountId, source, name, prefs }] : [];
    });
    return json({ global: settings(), folders, chats: overrides });
  }
  if (pathname === "/api/notifications/explain" && req.method === "GET") {
    const chatId = searchParams.get("chatId");
    if (!chatId) return json({ error: "Missing chatId" }, 400);
    const room = chats.find(c => c.id === chatId);
    if (!room) return json({ error: "Chat not found" }, 404);
    const policy = resolveEffectivePolicy({ chatId, room, prefs: notificationPrefs(room),
      folders: store?.folders() ?? [], settings: settings() });
    return json({ chatId, chatName: room.name, source: room.source, ...policy });
  }
  const createRoom = /^\/api\/accounts\/([^/]+)\/rooms$/.exec(pathname);
  if ((pathname === "/api/settings" && req.method === "PATCH") ||
      ((createRoom || pathname === "/api/notifications/send") && req.method === "POST")) {
    if (req.headers.origin !== origin) return json({}, 403);
    let input;
    try {
      input = await new Request(origin + pathname, {
        method: req.method, headers: req.headers, body: req, duplex: "half",
      }).json();
    } catch { return json({ error: "Invalid JSON" }, 400); }
    if (!input || typeof input !== "object" || Array.isArray(input)) return json({ error: "Invalid request" }, 400);
    if (createRoom) {
      const account = accounts.find(a => a.id === createRoom[1]);
      if (!account) return json({ error: "Account not found" }, 404);
      if (account.source !== "Rocket.Chat")
        return json({ error: "This operation is unavailable for this account" }, 422);
      const { type, name, members = [] } = input;
      if (!["p","c"].includes(type) || !field(name) || !name.trim() ||
          !Array.isArray(members) || members.length > 100 || !members.every(field))
        return json({ error: "Invalid room" }, 400);
      if (chats.some(c => c.accountId === account.id && c.name === name.trim()))
        return json({ error: "Room name already exists" }, 409);
      const _id = "fixture-" + ++roomSequence;
      const id = account.id + ":" + _id;
      chats.unshift({ id, accountId: account.id, source: account.source, name: name.trim(),
        type: type === "c" ? "Channel" : "Private room", unread: 0, timestamp: now + roomSequence, summary: "" });
      histories.set(id, { cursor: null, messages: [] });
      notifyWorkspace();
      return json({ _id, name: name.trim(), t: type, usernames: members }, 201);
    }
    if (pathname === "/api/notifications/send") {
      const { title, body, chatId, urgency, sound } = input;
      if (!field(title) || typeof body !== "string" || body.length > 1000 ||
          (chatId !== undefined && !field(chatId)) || (sound !== undefined && typeof sound !== "boolean") ||
          (urgency !== undefined && !["low","normal","critical"].includes(urgency)))
        return json({ error: "Invalid notification" }, 400);
      const payload = notifier.sendManual(input);
      return json({ sent: Boolean(payload), payload });
    }
    // Preserve the key's presence and length for validation, never persist the supplied value.
    if (typeof input.aiTriage?.apiKey === "string")
      input.aiTriage.apiKey = "x".repeat(Math.min(input.aiTriage.apiKey.length, 513));
    let updated;
    try { updated = fixtureStore().updateSettings(input); }
    catch { return json({ error: "Invalid settings" }, 400); }
    notifyWorkspace();
    return json(updated);
  }
  if (pathname === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream" });
    subscribers.add(res);
    if (process.env.DERP_TEST_DRAFT_RETRY) console.log("draft stream ready");
    const heartbeat = setInterval(() => res.write("event: ping\ndata: {}\n\n"), 20000);
    res.once("close", () => {
      clearInterval(heartbeat);
      subscribers.delete(res);
    });
    return res.write("event: ready\ndata: {}\n\n");
  }
  if (kit?.form && pathname === "/api/accounts/rc/rocket-dm") {
    if (req.method !== "POST" || req.headers.origin !== origin) return json({}, 403);
    let body;
    try {
      body = await new Request(origin + pathname, { method: "POST", body: req, duplex: "half" }).json();
    } catch { return json({}, 400); }
    if (typeof body?.username !== "string" || !body.username.trim()) return json({}, 400);
    const person = plannerPeople.find(p => p.username === body.username.trim().toLowerCase());
    if (!person) return json({ error: "User not found" }, 404);
    const room = plannerDM(person);
    if (!histories.has(room.id)) {
      chats.push(room);
      histories.set(room.id, { messages: [], cursor: null });
      notifyWorkspace();
    }
    return json({ chatId: room.id });
  }
  if (kit?.form && req.method === "GET" && /^\/api\/accounts\/rc\/rocket-(user|avatar)$/.test(pathname)) {
    const username = searchParams.get("u")?.trim().toLowerCase();
    if (!username) return json({}, 400);
    const person = plannerPeople.find(p => p.username === username);
    if (!person) return json({}, 404);
    if (pathname.endsWith("-user")) return json(person);
    const file = username === "anna" ? "crew.jpg" : "horizon.jpg";
    const data = await readFile(new URL("../../telegram/server/fixture-media/" + file, import.meta.url));
    res.writeHead(200, { "content-type": "image/jpeg", "content-length": data.length });
    return res.end(data);
  }
  if (pathname === "/api/workspace") return json({ accounts, chats, folders: store?.folders() ?? [], settings: settings() });
  if (pathname === "/api/chats" && req.method === "GET") {
    const account = searchParams.get("accountId");
    const folderId = searchParams.get("folderId");
    const folder = folderId && store?.folders().find(f => f.id === folderId);
    if (folderId && !folder) return json({ error: "Folder not found" }, 404);
    return json(chats.filter(c => (!account || c.accountId === account) && (!folder || contains(folder, c))));
  }
  const folderPath = /^\/api\/folders(?:\/([^/]+)(\/membership)?)?$/.exec(pathname);
  if (folderPath) {
    const [, id, membership] = folderPath;
    if (!id && req.method === "GET") return json(store?.folders() ?? []);
    if (req.headers.origin !== origin) return json({}, 403);
    if (req.method !== (membership || !id ? "POST" : "PATCH") &&
        !(id && !membership && req.method === "DELETE")) return json({}, 404);
    let result = {};
    try {
      if (req.method === "DELETE") fixtureStore().removeFolder(id);
      else {
        const body = await new Request(origin + pathname, {
          method: req.method, headers: req.headers, body: req, duplex: "half",
        }).json();
        result = membership ? fixtureStore().modifyFolderMembership(id, body) : fixtureStore().saveFolder(body, id);
      }
    } catch (error) {
      return json({ error: error.status ? error.message : "Invalid request" }, error.status ?? 400);
    }
    notifyWorkspace();
    return json(result, id ? 200 : 201);
  }
  const [, , , id, route, requestId] = pathname.split("/");
  const history = histories.get(decodeURIComponent(id || ""));
  const chat = decodeURIComponent(id || "");
  if (history && req.method === "POST" && req.headers.origin === origin &&
      (route === "typing" || (route === "test-activity" && process.env.DERP_TEST_ACTIVITY))) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const value = JSON.parse(raw);
    if (route === "typing") console.log(Date.now(), "typing", chat, value.threadId || "-", value.active);
    else for (const stream of subscribers) {
      for (const person of value) stream.write("event: change\ndata: " +
        JSON.stringify({ ...person, kind: "activity", chatId: chat }) + "\n\n");
    }
    return json({ ok: true });
  }
  if (calls && chat === calls.room.id && route === "video-conference") {
    const info = calls.info.get(requestId);
    const path = pathname.split("/");
    if (path.length === 6 && req.method === "GET" && info) return json(info);
    if (path.length === 7 && path[6] === "join" && req.method === "POST") {
      if (req.headers.origin !== origin) return json({}, 403);
      if (requestId === "call-missing") return json({ error: "Video conference link unavailable" }, 404);
      if (requestId === "call-retry") return json({ error: "Video conference join unavailable" }, 503);
      if (info) return json({ url: info.url, providerName: info.providerName, info });
    }
    return json({ error: "Video conference not found" }, 404);
  }
  if (kit && chat === kit.room.id && route === "messages" && /\/block-(action|options|view)$/.test(pathname)) {
    if (req.method !== "POST" || req.headers.origin !== origin) return json({}, 403);
    if (requestId !== kit.message.id || !history.messages.includes(kit.message)) return json({}, 404);
    let body;
    try {
      body = await new Request(origin + pathname, { method: "POST", body: req, duplex: "half" }).json();
    } catch { return json({}, 400); }
    return kit.interact(pathname.split("/").at(-1), body, json);
  }
  if (forum && chat === forum.id && route === "topics") {
    const cursor = searchParams.get("cursor");
    const rows = history.messages;
    if (req.method === "GET" && !requestId) {
      const start = cursor ? topics.findIndex(t => cursor === forumCursor(t)) + 1 : 0;
      if (cursor && !start) return json({}, 400);
      const items = topics.slice(start, start + 3);
      return json({ topics: items, canCreate: true, canManage: true,
        messages: rows.filter(m => items.some(t => t.topMessageId === Number(m.id))),
        cursor: start + items.length < topics.length ? forumCursor(items.at(-1)) : null });
    }
    if (req.method === "GET") {
      const topic = topics.find(t => String(t.id) === requestId);
      if (!topic) return json({ error: "Topic unavailable" }, 404);
      const matches = rows.filter(m => m.topicId === requestId && (!cursor || Number(m.id) < Number(cursor)));
      const messages = matches.slice(-3);
      return json({ topic, messages, cursor: matches.length > 3 ? messages[0].id : null });
    }
    if (req.method !== "POST" || requestId || req.headers.origin !== origin) return json({}, 403);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    let input;
    try { input = JSON.parse(raw); } catch { return json({}, 400); }
    const { action, topicId, title, pinned, closed, maxMessageId } = input ?? {};
    const topic = topics.find(t => t.id === topicId);
    const named = typeof title === "string" && title.trim() && title.length <= 128;
    if (action === "create" && named) {
      const id = nextForumId++;
      topics.unshift({ id, title, unreadCount: 0, closed: false, pinned: false, hidden: false, own: true, topMessageId: id });
    } else if (!topic) return json({}, 400);
    else if (action === "edit" && named) topic.title = title;
    else if (action === "edit" && typeof closed === "boolean" && topicId !== 1) topic.closed = closed;
    else if (action === "pin" && typeof pinned === "boolean") topic.pinned = pinned;
    else if (action === "read" && maxMessageId === topic.topMessageId) topic.unreadCount = 0;
    else if (action === "delete" && topicId !== 1) {
      topics.splice(topics.indexOf(topic), 1);
      history.messages = rows.filter(m => m.topicId !== String(topicId));
    } else return json({}, 400);
    notifyMessages(chat);
    return json({});
  }
  if (history && route === "bot" && req.method === "POST" && req.headers.origin === origin) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw);
    if (input.action === "commands") return json({commands:[
      {command:"start",description:"Welcome"},{command:"help",description:"Show available commands"}]});
    if (chat === helperBot?.id) return botResponse(history, input, json);
    return json({},400);
  }
  if (history && req.headers.origin === origin &&
      ((!route && req.method === "PATCH") || (route === "unread" && req.method === "POST"))) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const room = chats.find(c => c.id === chat);
    const patch = route === "unread" ? { unreadMark: true } : JSON.parse(raw);
    console.log("settings", chat, patch);
    for (const [k,v] of Object.entries(patch)) {
      if (v === null) delete room[k];
      else room[k] = v;
    }
    if (patch.muteUntil) room.muted = patch.muteUntil > Date.now();
    return json({});
  }
  if (rcAttachments && chat === "rc:3" && route === "messages" && req.method === "GET" &&
      pathname.endsWith("/attachment") && rcFiles.has(requestId)) {
    const file = rcFiles.get(requestId);
    if (searchParams.get("fileId") !== file.id) return json({}, 404);
    const data = await readFile(new URL("../../telegram/server/fixture-media/" + file.name, import.meta.url));
    res.writeHead(200, { "content-type": file.type, "content-length": data.length,
      ...(searchParams.get("download") === "1" ? { "content-disposition": 'attachment; filename="' + file.name + '"' } : {}) });
    return res.end(data);
  }
  if (uploads.has(pathname) && req.method==="GET") {
    const file=uploads.get(pathname);
    res.writeHead(200,{"content-type":file.type||"application/octet-stream","content-length":file.size});
    return res.end(Buffer.from(await file.arrayBuffer()));
  }
  if (history && route==="attachments" && requestId) {
    const key = chat + "/" + decodeURIComponent(requestId);
    if (req.method==="GET") {
      console.log("upload receipt",chat,receipts.has(key));
      return receipts.has(key) ? json({result:receipts.get(key)}) : json({},404);
    }
    if (req.method==="DELETE" && req.headers.origin===origin) {
      const cancelled = pendingUploads.get(key) === "uploading" && pendingUploads.delete(key);
      console.log("cancel upload",chat,cancelled);
      return json({cancelled});
    }
  }
  if (history && route==="attachments" && req.method==="POST" && req.headers.origin===origin) {
    const form=await new Request(origin+pathname,{method:"POST",headers:req.headers,body:req,duplex:"half"}).formData();
    const files=form.getAll("file");
    if (!files.length || files.length>10 || files.some(f=>!f.size)) return json({},400);
    const parent=form.get("threadId");
    const inForum = forum && chat === forum.id;
    const rows=parent && !inForum ? threads.get(parent) : history.messages;
    if(!rows) return json({},404);
    if (inForum && parent && !topics.some(t => String(t.id) === parent) &&
        !rows.some(m => m.id === parent && m.topicId)) return json({},404);
    const uploadId = form.get("uploadId");
    const key = chat + "/" + uploadId;
    if (process.env.DERP_TEST_UPLOAD_PROGRESS && uploadId) {
      for (const progress of [-1,0.5,1]) {
        const stage = progress === 1 ? "sending" : "uploading";
        pendingUploads.set(key,stage);
        const event = {kind:"upload-progress",chatId:chat,uploadId,progress,stage};
        for (const stream of subscribers) stream.write("event: change\ndata: " + JSON.stringify(event) + "\n\n");
        console.log("upload",files.length,progress);
        await new Promise(resolve=>setTimeout(resolve,1300));
        if (!pendingUploads.has(key) || res.destroyed) {
          pendingUploads.delete(key);
          console.log("upload interrupted");
          return res.end();
        }
      }
      pendingUploads.delete(key);
    }
    if (rejectUploadOnce) {
      rejectUploadOnce = false;
      console.log("upload rejected",chat);
      return json({},503);
    }
    const group = files.length>1 ? {groupedId:"fixture-group-"+uploads.size} : {};
    const messages=files.map((file,i)=>{
      const topic = {};
      if (inForum) assignTopic(rows, topic, parent);
      const id=topic.id ?? String(8000+uploads.size);
      const attachment="/api/chats/"+encodeURIComponent(chat)+"/messages/"+id+"/attachment";
      uploads.set(attachment,file);
      const photo=file.type.startsWith("image/")&&form.get("mediaKind")!=="file";
      return {id,chatId:chat,author:"Alex",mine:true,kind:form.get("mediaKind")==="round-video"?"round-video":form.get("mediaKind")==="voice"?"voice":photo?"photo":"file",fileName:file.name,
        text:i?"":form.get("text")||"",attachment,...group,media:{mimeType:file.type,size:file.size,...(photo?{width:512,height:512}:{}),...(form.get("mediaKind")==="voice"?{duration:3}:{})},timestamp:now+Number(id)*1000,parent,...topic};
    });
    rows.push(...messages);
    if (uploadId) receipts.set(key,{messages});
    console.log("attachments",chat,files.length,form.get("mediaKind"),Boolean(parent),files.map(f=>f.name).join(","));
    notifyMessages(chat);
    if (loseReceiptOnce && uploadId) {
      loseReceiptOnce = false;
      console.log("upload response lost",chat);
      return json({},502);
    }
    return json({messages});
  }
  if (pathname==="/api/accounts/tg/telegram" && req.method==="POST" && req.headers.origin===origin) {
    let raw=""; for await (const chunk of req) raw+=chunk;
    const input = JSON.parse(raw);
    if (input.action === "check-invite" && process.env.DERP_TEST_INVITES) {
      if (input.hash === "No_title") return json({});
      if (input.hash === "Flight_club") return json({title:"Flight club"});
      if (input.hash === "Orbit_channel") return json({peer:{id:"c:3366"}});
      return json({},400);
    }
    if (input.action === "search-peers") return searchAdminUsers(input, json);
    return expressions(input.action, json);
  }
  if (history && route === "threads") {
    const params = new URL(req.url, origin).searchParams;
    return json({ messages: history.messages.filter(m => m.raw?.tcount &&
      m.text.toLowerCase().includes((params.get("q") || "").toLowerCase()) &&
      (params.get("type") !== "following" || m.threadParticipating) &&
      (params.get("type") !== "unread" || m.threadUnread)).reverse(), cursor: null });
  }
  if (deep && pathname === "/fixture/thread-refresh" && req.method === "POST") {
    if (req.headers.origin !== origin) return json({}, 403);
    threadUpdated = true;
    for (const stream of subscribers)
      stream.write("event: change\ndata: " + JSON.stringify({ kind: "messages", chatId: orbitChannel.id }) + "\n\n");
    return json({ updated: true });
  }
  if (deep && chat === orbitChannel.id && route === "messages" && requestId === "4201" && pathname.endsWith("/thread")) {
    const earlier = new URL(req.url, origin).searchParams.get("cursor") === "prior";
    console.log("thread 4201", threadUpdated ? "updated" : "initial", earlier ? "prior" : "latest");
    const messages = Array.from({length: earlier ? 1 : 15}, (_,i) => ({
      ...history.messages[0], id: String(earlier ? 4202 : 4203+i), parent: "4201",
      text: earlier ? (threadUpdated ? "Earlier comment edited" : "Comment on the earlier page") : "Telemetry update " + (i+1),
      timestamp: orbitChannel.timestamp + (earlier ? 1 : 2+i)*1000,
    }));
    return json({messages,cursor:earlier ? null : "prior"});
  }
  if (process.env.DERP_TEST_THREAD_RETRY && chat === "rc:3" && requestId === "6" && pathname.endsWith("/thread")) {
    const attempt = ++threadAttempts;
    console.log("thread-attempt", attempt, Date.now());
    if (attempt === 1 && process.env.DERP_TEST_THREAD_RETRY === "denied")
      return json({ error: "Access denied" }, 403);
    const failures = process.env.DERP_TEST_THREAD_RETRY === "twice" ? 2 : 1;
    if (attempt <= failures) return json({ error: "Service unavailable" }, 503);
    if (attempt > failures + 1) {
      await new Promise(resolve => setTimeout(resolve, 1300));
      console.log("thread-refreshed", attempt);
      return json({ messages: threads.get("6").map(m => ({ ...m, text: "Updated reply" })), cursor: null });
    }
  }
  if (history && route === "messages" && pathname.endsWith("/thread"))
    return json({ messages: chat === "rc:3" ? threads.get(decodeURIComponent(requestId)) ?? [] : [], cursor: null });
  if (req.method === "GET" && (pathname === "/api/search" || (history && route === "search"))) {
    const params = new URL(req.url, origin).searchParams;
    if (process.env.DERP_TEST_DATE_RANGE) console.log("search dates", params.get("minDate"), params.get("maxDate"));
    let opts;
    try { opts = searchOptions(params); } catch { return json({}, 400); }
    const rows = chats.filter(c => (!history || c.id === chat) &&
      (!params.get("accountId") || c.accountId === params.get("accountId")))
      .flatMap(c => {
        const messages = histories.get(c.id).messages;
        if (c.id === "rc:3") return [...messages, ...Array.from(threads.values()).flat()];
        return c.id === "tg:2" ? [{ ...messages[1], id: "123", timestamp: now - 2 * 86400000,
          text: "Earlier discussion" }, ...messages] : messages;
      }).filter(m => (!opts.fromPeerId || m.senderId === opts.fromPeerId) &&
        m.text.toLowerCase().includes(opts.q.toLowerCase()) && m.kind !== "removed");
    const hits = filterRocket(rows, opts).sort((a,b) => b.timestamp - a.timestamp);
    const start = Number(opts.cursor || "0");
    const end = start + Math.min(2, opts.count);
    return json({ messages: hits.slice(start, end), cursor: end < hits.length ? String(end) : null });
  }
  if (history && route === "members" && chat.startsWith("tg:") && req.method === "POST" && req.headers.origin === origin) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    return inviteMember(chats.find(room => room.id === chat), JSON.parse(raw), json);
  }
  if (history && route === "members" && req.method === "GET" && chat.startsWith("tg:")) {
    return json({ members: [
      { id: "u:1", name: "Alex", isSelf: true },
      { id: "u:2", name: "Anna Lee", firstName: "Anna" },
      { id: "u:3", name: "Max Green", username: "maxgreen" },
      { id: "u:4", name: "Ольга Соколова", firstName: "Ольга" },
    ], total: 4 });
  }
  if (history && route === "members" && req.method === "GET" && chat.startsWith("rc:")) {
    return json({ members: chat === "rc:3" ? [
      { id: "m1", username: "alex", name: "Alex" },
      { id: "m2", username: "max.green", name: "Max Green" },
      { id: "m3", username: "anna.lee" },
      { id: "m4", username: "olga", name: "Ольга Соколова" },
    ] : [], cursor: null });
  }
  if (history && req.method === "GET" && (route === "pinned" || route === "starred")) {
    if (chat === "tg:1" && process.env.DERP_TEST_PIN_DELAY)
      await new Promise(resolve => setTimeout(resolve, Number(process.env.DERP_TEST_PIN_DELAY)));
    const defaults = route === "pinned" ? ["1", "3", "5"] : ["2", "4", "6"];
    const rows = chat === "rc:3"
      ? [...history.messages, ...Array.from(threads.values()).flat()]
      : history.messages;
    const messages = rows.filter(m => m.kind !== "removed" &&
      (m[route] ?? (chat === "rc:3" && defaults.includes(m.id))));
    if (chat === "tg:1" && route === "pinned" && process.env.DERP_TEST_PIN_DELAY)
      messages.unshift({...history.messages[0], id: "p0", text: "Pinned outside the first page"});
    return json({ messages: messages.map(m => ({ ...m, [route]: true })) });
  }
  const messageRows = () => {
    const mid = decodeURIComponent(requestId);
    if (chat === "rc:3") {
      for (const replies of threads.values()) if (replies.some(m => m.id === mid)) return replies;
    }
    return history.messages;
  };
  if (history && route === "messages" && pathname.split("/").length === 6 &&
      req.headers.origin === origin && ["PATCH", "DELETE"].includes(req.method)) {
    const rows = messageRows();
    const index = rows.findIndex(m => m.id === decodeURIComponent(requestId));
    const row = rows[index];
    if (!row || row.kind === "removed") return json({}, 404);
    if (req.method === "PATCH") {
      if (!row.mine) return json({}, 403);
      if (process.env.DERP_TEST_EDIT_SWITCH && chat === "tg:1" && row.id === "4" && !editDelayed) {
        editDelayed = true;
        console.log("edit pending");
        await new Promise(resolve => setTimeout(resolve, 1200));
        console.log("edit resumed");
        if (process.env.DERP_TEST_EDIT_SWITCH === "failure") return json({ error: "Edit failed" }, 503);
      }
      if (process.env.DERP_TEST_MEDIA === "edit" && req.headers["content-type"]?.startsWith("multipart/form-data")) {
        try {
          const data = await new Request(origin + req.url, {
            method: "PATCH", headers: req.headers, body: req, duplex: "half",
          }).formData();
          const file = data.get("file");
          const expected = await readFile(new URL("../../telegram/server/fixture-media/crew.jpg", import.meta.url));
          if (!file || !Buffer.from(await file.arrayBuffer()).equals(expected) ||
              !data.get("uploadId") || !["file", "media"].includes(data.get("mediaKind"))) return json({}, 422);
          if (process.env.DERP_TEST_EDIT_PROGRESS === "1") {
            for (const progress of [-1, 0.5, 1]) {
              const event = { kind: "upload-progress", chatId: chat, uploadId: data.get("uploadId"),
                progress, stage: progress === 1 ? "sending" : "uploading" };
              for (const stream of subscribers) stream.write("event: change\ndata: " + JSON.stringify(event) + "\n\n");
              console.log("progress", row.id, progress);
              await new Promise(resolve => setTimeout(resolve, 1100));
              if (res.destroyed) { console.log("cancelled", row.id); return; }
            }
          }
          if (rejectEditOnce) {
            rejectEditOnce = false;
            console.log("reject replacement", row.id);
            return json({error: "Upload interrupted"}, 503);
          }
          row.text = data.get("text") ?? "";
          row.fileName = file.name;
          row.attachment = "/api/accounts/tg/telegram-media/crew";
          row.kind = data.get("mediaKind") === "file" ? "file" : "photo";
          row.media = { width: 512, height: 512, mimeType: file.type };
          console.log("replace", row.id, row.text, file.name, file.size, data.get("mediaKind"));
        } catch { return json({}, 400); }
      } else {
        let raw = "";
        for await (const chunk of req) raw += chunk;
        try { row.text = editBody(JSON.parse(raw)).text; }
        catch { return json({}, 400); }
        if (process.env.DERP_TEST_MEDIA === "edit") console.log("caption", row.id, row.text);
      }
    } else {
      const scope = new URL(req.url, origin).searchParams.get("scope") ?? "everyone";
      const policy = chats.find(c => c.id === chat).deletion?.[row.mine ? "own" : "incoming"];
      if (!["self", "everyone"].includes(scope) ||
          !(policy ? policy[scope] : row.mine && scope === "everyone")) return json({}, 403);
      const { id, author, senderId, mine, timestamp } = row;
      rows[index] = { id, chatId: chat, author, senderId, mine, timestamp,
        text: "", kind: "removed", deletedContent: row, deletedAt: now, scope };
    }
    for (const stream of subscribers)
      stream.write("event: change\ndata: " + JSON.stringify({ kind: "messages", chatId: chat }) + "\n\n");
    return json(rows[index]);
  }
  if (chat==="tg:15" && pathname.endsWith("/transcribe")) return json({text:"We are ready to launch."});
  if ((history || /^tg:user-[0-3]$/.test(chat)) && route === "telegram" && req.method === "POST" && req.headers.origin === origin) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw);
    const { action, messageId, emoji, option, offset } = input;
    if (action === "read-receipts") return json({state:"available", people:[
      {peer:{id:"user-1"},name:"Max Green",readAt:Math.floor(now/1000)}]});
    if (action === "appearance") return json({theme:demoTheme});
    if (action === "search-saved-tag") return json({messages:history.messages.slice(-1)});
    if (history && adminActions.has(action))
      return manageRoom(chats.find(room => room.id === chat), input, json);
    if (history && (action === "shared-media" || action === "shared-media-counts")) {
      const kinds = ["photos", "videos", "files", "audio", "links", "voice", "gifs"];
      const rows = history.messages.filter(m => m.kind !== "removed");
      if (action === "shared-media-counts")
        return json(Object.fromEntries(kinds.map(kind => [kind, filterRocket(rows, { kind }).length])));
      const { kind, count } = JSON.parse(raw);
      if (!kinds.includes(kind) || !Number.isInteger(count) || count < 1) return json({}, 400);
      const hits = filterRocket(rows, { kind }).sort((a, b) => b.timestamp - a.timestamp);
      if (chat === "tg:7" && process.env.DERP_TEST_MEDIA_RETRY) {
        const client = req.headers["user-agent"] || "native";
        const key = client + (offset ? ":more" : ":first");
        const fail = kind === "files" && !mediaFailures.has(key);
        if (fail) mediaFailures.add(key);
        console.log("media", kind, offset?.messageId || "first", fail ? 503 : 200);
        await new Promise(resolve => setTimeout(resolve, 1900));
        if (fail) return json({error: offset ? "Older files are temporarily unavailable" : "File list is temporarily unavailable"}, 503);
      }
      if (offset && process.env.DERP_TEST_MEDIA === "pages" && process.env.DERP_TEST_PAGE_DELAY)
        await new Promise(resolve => setTimeout(resolve, Number(process.env.DERP_TEST_PAGE_DELAY)));
      const start = offset ? hits.findIndex(m => m.id === String(offset.messageId)) + 1 : 0;
      if (offset && !start) return json({}, 400);
      const messages = hits.slice(start, start + Math.min(count, 12));
      const hasMore = start + messages.length < hits.length;
      return json({ messages, hasMore,
        ...(hasMore ? { nextOffset: { messageId: Number(messages.at(-1).id) } } : {}) });
    }
    if (history && ["unread-notifications", "read-notifications", "read-contents"].includes(action)) {
      const room = chats.find(item => item.id === chat);
      const { kind, messageIds } = JSON.parse(raw);
      console.log("notification", chat, raw);
      if (action === "unread-notifications") {
        const first = kind === "mention" ? 0 : 1;
        return json({ messages: [history.messages[4], history.messages[first]].filter(Boolean) });
      }
      if (kind === "mention" || messageIds?.includes(Number(history.messages[0].id))) room.unreadMentions = 0;
      if (kind === "reaction" || messageIds?.includes(Number(history.messages[1].id))) room.unreadReactions = 0;
      return json({});
    }
    if (action === "pin-dialog") {
      const room = chats.find(c => c.id === chat);
      room.pinned = JSON.parse(raw).selected;
      return json({});
    }
    if (history && action === "create-poll") {
      const {question, answers, multipleChoice, quiz, correctAnswer, publicVoters} = JSON.parse(raw);
      if (!question?.trim() || question.length > 255 || !Array.isArray(answers) ||
          answers.length < 2 || answers.length > 12 || answers.some(a => !a.trim()) ||
          (quiz && (multipleChoice || !Number.isInteger(correctAnswer) || correctAnswer < 0 ||
            correctAnswer >= answers.length))) return json({error: "Invalid poll"}, 400);
      const message = {
        id: String(9800 + history.messages.length), chatId: chat, mine: true, author: "Alex",
        kind: "poll", text: "", timestamp: Date.now(),
        poll: { question, multipleChoice, quiz, publicVoters, closed: false,
          answers: answers.map((text,i) => ({text, option: String(i)})),
          results: {totalVoters: 0, answers: answers.map((_,i) => ({option: String(i), voters: 0}))} },
      };
      history.messages.push(message);
      notifyMessages(chat);
      return json({message});
    }
    if(action==="gifs"){ console.log("gif search"); return json({stickers:gifs}); }
    if(action==="send-sticker"){
      const {stickerId}=JSON.parse(raw);
      const asset=[...stickers,...gifs].find(a=>a.id===stickerId);
      if(!asset)return json({},400);
      const message={id:String(9000+history.messages.length),mine:true,author:"Alex",text:"",chatId:chat,
        kind:asset.mimeType==="video/webm"?"animation":"sticker",media:asset,attachment:"/api/accounts/tg/telegram-media/"+asset.id,timestamp:now+1000};
      if (message.kind === "animation") console.log("sent animation");
      history.messages.push(message);notifyMessages(chat);return json({message});
    }
    if (action==="read-contents") return json({});if(action==="shared-media")return json({messages:[],hasMore:false});
    if (action === "poll-votes") {
      if (messageId !== 600) return json({},400);
      const voters = ["Anna Lee","Max Green","Alex","Chris Ray"].map((name,i)=>({
        name, peer: { id: "user-"+i }, options: [i===2?"1":"0"],
      })).filter(v=>!option||v.options.includes(option));
      const start = Number(offset||0);
      console.log("voters", option, offset);
      return json({ people: voters.slice(start,start+2), nextOffset:start+2<voters.length?String(start+2):undefined });
    }
    if (action === "set-contact") {
      const {firstName,lastName,phone}=JSON.parse(raw);
      if (!firstName || firstName.length>80 || lastName.length>80 || phone.length>32) return json({},400);
      contacts.set(chat,{firstName,lastName,phone,isContact:true});
      console.log("contact saved",chat);
      return json({});
    }
    if (action === "delete-contact") {
      contacts.delete(chat);
      console.log("contact removed",chat);
      return json({});
    }
    if (action === "profile") {
      const firstName = ["Anna","Max","Alex","Chris"][Number(chat.at(-1))];
      return json({firstName,lastName:firstName==="Anna"?"Lee":"",username:firstName.toLowerCase(),bio:"Weekend plans",...contacts.get(chat)});
    }
    const count = history?.messages.find(m => m.id === String(messageId))?.emojiCounts?.[emoji];
    if (action !== "reaction-people") return json({});
    if (!Number.isInteger(messageId) || !count) return json({}, 400);
    const names = emoji === "❤️" ? ["Alex"] : ["Anna Lee", "Max Green", "Chris Ray"];
    return json({ people: names.slice(0, count).map(name => ({ name, peer: { id: "user-" + ["Anna Lee","Max Green","Alex","Chris Ray"].indexOf(name) } })) });
  }
  if (history && route === "messages" && req.headers.origin === origin &&
      /\/(star|pin|forward)$/.test(pathname)) {
    const row = messageRows().find(m => m.id === decodeURIComponent(requestId));
    if (!row) return json({}, 404);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { selected, toChatId } = JSON.parse(raw);
    let changed = chat, result = {};
    if (pathname.endsWith("/forward")) {
      const dest = histories.get(toChatId);
      if (req.method !== "POST" || !dest || !chat.startsWith("tg:") || !toChatId.startsWith("tg:"))
        return json({}, 400);
      changed = toChatId;
      result = { id: String(900 + dest.messages.length), chatId: toChatId, mine: true, author: "Alex",
        text: row.text, kind: "text", timestamp: now + dest.messages.length * 60000,
        forwardedFrom: { name: row.author } };
      dest.messages.push(result);
      const target = chats.splice(chats.findIndex(c => c.id === toChatId), 1)[0];
      chats.unshift({ ...target, summary: result.text, timestamp: result.timestamp });
      notifyWorkspace();
    } else {
      if (req.method !== "PUT" || typeof selected !== "boolean") return json({}, 400);
      row[pathname.endsWith("/star") ? "starred" : "pinned"] = selected;
    }
    for (const stream of subscribers)
      stream.write("event: change\ndata: " + JSON.stringify({ kind: "messages", chatId: changed }) + "\n\n");
    return json(result);
  }
  if (history && route === "messages" && pathname.endsWith("/poll") &&
      req.method === "POST" && req.headers.origin === origin) {
    const poll = messageRows().find(m => m.id === decodeURIComponent(requestId))?.poll;
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const {action, options} = JSON.parse(raw);
    if (!poll || poll.closed || poll.results.answers.some(a=>a.chosen) || action !== "vote" ||
        !options?.length || (!poll.multipleChoice && options.length>1) ||
        options.some(v=>!poll.answers.some(a=>a.option===v))) return json({},400);
    poll.results.totalVoters++;
    for (const a of poll.results.answers) if (options.includes(a.option)) { a.chosen=true; a.voters++; }
    console.log("vote",requestId,options);
    return json({});
  }
  if (history && route === "messages" && pathname.endsWith("/reactions") &&
      req.method === "POST" && req.headers.origin === origin) {
    const row = messageRows().find(m => m.id === decodeURIComponent(requestId));
    if (!row) return json({}, 404);
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const { emoji, react } = JSON.parse(raw);
    if (!emoji || typeof emoji !== "string" || typeof react !== "boolean" ||
        (chat.startsWith("rc:") && !/^:[^:]+:$/.test(emoji))) return json({}, 400);
    const mine = new Set(row.myEmoji);
    const counts = row.emojiCounts ??= {};
    if (react !== mine.has(emoji)) {
      if (react) mine.add(emoji);
      else mine.delete(emoji);
      const n = (counts[emoji] ?? 0) + (react ? 1 : -1);
      if (n > 0) counts[emoji] = n;
      else delete counts[emoji];
      row.myEmoji = [...mine];
    }
    for (const stream of subscribers) {
      stream.write("event: change\ndata: " + JSON.stringify({ kind: "messages", chatId: chat }) + "\n\n");
    }
    return json({});
  }
  if (history && route === "read" && req.method === "POST" && req.headers.origin === origin) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    console.log("read", chat, raw);
    const room = chats.find(item => item.id === chat);
    const { threadId, readThreads } = JSON.parse(raw || "{}");
    if (readThreads) {
      room.unreadThreads = [];
      for (const row of history.messages) if (row.threadUnread) row.threadUnread = false;
    }
    if (threadId) {
      room.unreadThreads = room.unreadThreads?.filter(id => id !== threadId);
      const root = history.messages.find(m => m.id === threadId);
      if (root) root.threadUnread = false;
    } else {
      Object.assign(room, { unread: 0, unreadMark: false, unreadReactions: 0, unreadMentions: 0 });
    }
    return json({});
  }
  if (process.env.DERP_TEST_DRAFT_RETRY && history && route === "test-reconnect" &&
      req.method === "POST" && req.headers.origin === origin) {
    for (const stream of subscribers) stream.end();
    return json({});
  }
  if (history && route === "drafts" && req.method === "PUT" && req.headers.origin === origin) {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const draft = JSON.parse(raw);
    if (typeof draft.text !== "string") return json({}, 400);
    if (process.env.DERP_TEST_DRAFT_RETRY) {
      const key = JSON.stringify([chat, draft.thread || "", draft.editing || ""]);
      if ((!process.env.DERP_TEST_SEND_RETRY || chat === "rc:3") && !draft.text && !rejectedClears.has(key)) {
        rejectedClears.add(key);
        console.log("draft rejected", key);
        return json({ error: "Cannot clear draft" }, 503);
      }
      console.log("draft saved", key, draft.text.length);
    }
    const rest = (drafts.get(chat) ?? []).filter(row =>
      (row.thread ?? "") !== (draft.thread ?? "") || (row.editing ?? "") !== (draft.editing ?? ""));
    if (draft.text) rest.push(draft);
    drafts.set(chat, rest);
    for (const stream of subscribers) {
      stream.write("event: change\ndata: " + JSON.stringify({ kind: "drafts", chatId: chat }) + "\n\n");
    }
    return json({});
  }
  if (history && route === "drafts" && req.method === "GET") return json(drafts.get(chat) ?? []);
  const queue = outbox.filter(row => row.chatId === chat);
  if (history && (process.env.DERP_TEST_MISSED_OUTBOX || process.env.DERP_TEST_DELIVERY) && ["open", "outbox"].includes(route))
    console.log(Date.now(), req.method, chat, route, queue.length);
  if (history && route === "outbox" && req.method === "GET") return json(queue);
  if (history && route === "outbox" && requestId && req.headers.origin === origin &&
      ["POST", "DELETE"].includes(req.method)) {
    const row = queue.find(item => item.requestId === decodeURIComponent(requestId));
    if (!row) return json({}, 404);
    outbox.splice(outbox.indexOf(row), 1);
    if (req.method === "POST") {
      const { delivery, error, ...message } = row;
      history.messages.push({ ...message, id: "sent-" + row.requestId });
    }
    if (process.env.DERP_TEST_DELIVERY && req.method === "POST") {
      const message = history.messages.at(-1);
      const room = chats.find(c => c.id === chat);
      room.summary = message.text;
      room.timestamp = message.timestamp;
      room.lastMessage = { id: message.id, mine: true, timestamp: message.timestamp };
      // Keep refreshed lists in server/workspace.mjs order after a delivery.
      const rank = id => accounts.findIndex(account => account.id === id);
      chats.sort((a, b) => {
        if (a.pinned && b.pinned) return rank(a.accountId) - rank(b.accountId) ||
          (a.pinnedOrder ?? Number.MAX_SAFE_INTEGER) - (b.pinnedOrder ?? Number.MAX_SAFE_INTEGER);
        if (a.pinned || b.pinned) return a.pinned ? -1 : 1;
        return (b.timestamp ?? 0) - (a.timestamp ?? 0);
      });
      for (const stream of subscribers) {
        for (const change of [
          { kind: "message-delivered", chatId: chat, requestId: row.requestId, message },
          { kind: "outbox", chatId: chat, requestId: row.requestId, action: "delivered",
            pendingCount: queue.length - 1 },
        ]) stream.write("event: change\ndata: " + JSON.stringify(change) + "\n\n");
      }
      return json({});
    }
    if (process.env.DERP_TEST_MISSED_OUTBOX) return json({});
    for (const stream of subscribers) {
      stream.write("event: change\ndata: " + JSON.stringify({ kind: "outbox", chatId: chat }) + "\n\n");
    }
    return json({});
  }
  if (chat === "tg:2" && route === "messages" && requestId === "123" && pathname.endsWith("/around")) {
    return json({ messages: [{ ...history.messages[1], id: "123", timestamp: now - 2 * 86400000,
      text: "Earlier discussion" }, ...history.messages], cursor: null });
  }
  if (editHistory && pathname === "/fixture/edit-history" && req.method === "POST") {
    if (req.headers.origin !== origin) return json({}, 403);
    const row = histories.get("tg:11").messages.find(m => m.id === "901");
    row.text = "Updated launch plan\n" + "Confirm flight parameters.\n".repeat(6) + "End of updates";
    for (const stream of subscribers)
      stream.write("event: change\ndata: " + JSON.stringify({ kind: "messages", chatId: "tg:11" }) + "\n\n");
    return json({ updated: true });
  }
  if (retryHistory && chat === "tg:11" && req.method === "GET" &&
      (route === "open" || route === "messages" || route === "history")) {
    if (editHistory) console.log("history read", history.messages.find(m => m.id === "901").text.split("\n")[0]);
    return timelinePage(req, route, pathname.endsWith("/around") ? requestId : null,
      searchParams.get("cursor"), history, json, drafts.get(chat) ?? [], queue);
  }
  if (history && route === "open" && chat === "tg:1" && process.env.DERP_TEST_PIN_DELAY)
    await new Promise(resolve => setTimeout(resolve, Number(process.env.DERP_TEST_PIN_DELAY)));
  if (history && route === "open") return json({ history, drafts: drafts.get(chat) ?? [], outbox: queue });
  if (history && (route === "history" || route === "messages")) return json(history);
  if (history && route === "outbox" && req.method === "POST" && req.headers.origin === origin) {
    try {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = queueBody(JSON.parse(raw));
      let record;
      if (process.env.DERP_TEST_SEND_RETRY) {
        const key = JSON.stringify([chat, body.id]);
        const payload = JSON.stringify([body.text, body.threadId ?? null, ...(body.mentions ?? [])]);
        record = sendAttempts.get(key) ?? { payload, attempts: 0 };
        if (record.payload !== payload) return json({ error: "Retry ID already belongs to a different message" }, 409);
        sendAttempts.set(key, record);
        const attempt = ++record.attempts;
        const mode = body.text === "*slow*" ? "formatted" :
          ["retry", "drop", "reject", "manual", "slow", "restart", "history", "event", "late", "settled"].includes(body.text) ? body.text : "other";
        if (body.threadId || body.quoteMessageId) console.log("reply", chat, mode, body.quoteMessageId ? "quote" : "parent", attempt);
        console.log(Date.now(), "post", chat, mode, attempt);
        if (record.message) {
          console.log(Date.now(), "replayed", chat, mode, attempt);
          return json(record.message);
        }
        if (attempt === 1) {
          if (mode === "retry" || mode === "restart") return json({ error: "Server busy" }, 503);
          if (mode === "reject" || mode === "manual") return json({ error: "Not allowed" }, 422);
          if (mode === "drop") {
            res.destroy();
            setTimeout(() => { for (const stream of subscribers) stream.end(); }, 120);
            return;
          }
          if (mode === "late") await new Promise(resolve => setTimeout(resolve, 950));
          if (mode === "slow" || mode === "formatted") await new Promise(resolve => setTimeout(resolve, 1800));
        }
        console.log(Date.now(), "accepted", chat, mode, attempt);
      }
      const message = { ...body, chatId: decodeURIComponent(id), author: "Alex", senderId: "Alex",
        kind: "text", mine: true, timestamp: now + history.messages.length * 60000 };
      if (process.env.DERP_TEST_SEND_RETRY) {
        message.timestamp = Date.now();
        message.requestId = body.id;
        message.id = "sent-" + history.messages.length;
      }
      const delayedHistory = record && body.text === "settled";
      if (delayedHistory) {
        delete message.requestId;
        record.message = message;
        json(message);
        await new Promise(resolve => setTimeout(resolve, 1200));
        console.log(Date.now(), "history visible", chat);
      }
      applyReply(history.messages, message, body.threadId, body.quoteMessageId);
      if (forum && chat === forum.id) assignTopic(history.messages, message, body.threadId);
      if (message.parent && chat === "rc:3") {
        const parent = history.messages.find(m => m.id === message.parent);
        const replies = threads.get(parent.id) ?? [];
        replies.push(message);
        threads.set(parent.id, replies);
        parent.raw = { ...parent.raw, tcount: replies.length };
        parent.threadLastAt = message.timestamp;
      } else history.messages.push(message);
      const index = chats.findIndex(chat => chat.id === message.chatId);
      const [room] = chats.splice(index, 1);
      if (record) room.lastMessage = { id: message.id, mine: true, timestamp: message.timestamp };
      chats.unshift({ ...room, summary: message.text, timestamp: message.timestamp });
      const receipt = process.env.DERP_TEST_SEND_RETRY && ["late", "event"].includes(body.text);
      if (receipt) delete message.requestId;
      if (record) record.message = message;
      const change = JSON.stringify(receipt
        ? { kind: "message-delivered", chatId: message.chatId, requestId: body.id, message }
        : { kind: "messages", chatId: message.chatId });
      for (const stream of subscribers) {
        stream.write("event: cha");
        stream.write("nge\ndata: " + change + "\n\n");
      }
      if (delayedHistory) return;
      if (receipt) {
        for (const stream of subscribers) stream.write("event: change\ndata: " + JSON.stringify({
          kind: "outbox", chatId: message.chatId, action: "delivered", requestId: body.id
        }) + "\n\n");
        res.destroy();
        return;
      }
      if (process.env.DERP_TEST_SEND_RETRY && body.text === "history") return json({ error: "Proxy error" }, 503);
      return json(message);
    } catch { return json({}, 400); }
  }
  if (pathname.startsWith("/api/")) {
    console.log(req.method, pathname);
    return json({}, 404);
  }
  const file = pathname === "/" ? "/index.html" : pathname;
  if (file !== "/sw.js" && types[extname(file)] && /^\/[\w./-]+$/.test(file)) {
    try {
      const bytes = await readFile(new URL("../../dist" + file, import.meta.url));
      res.writeHead(200, { "content-type": types[extname(file)] });
      return res.end(bytes);
    } catch {}
  }
  json({}, 404);
}).listen(port, "127.0.0.1", () => {
  if (!port) {
    origin = "http://127.0.0.1:" + server.address().port;
    console.log("fixture", origin);
  }
});
