import { adminRightKeys, restrictionKeys } from "../../telegram/src/telegram/chatManagement.ts";
import { Effect, Schema as S } from "effect";
const numericInput = S.Union([S.Number, S.NumberFromString]);
const id = numericInput
  .check(S.isInt())
  .check(S.isGreaterThan(0))
  .check(S.isLessThanOrEqualTo(2147483647));
const text = S.String.check(S.isMaxLength(512));
const peerId = S.String.check(S.isMinLength(1)).check(S.isMaxLength(100));
const stickerId = S.String.check(S.isMinLength(1)).check(S.isMaxLength(160));
const emoji = S.String.check(S.isMinLength(1)).check(S.isMaxLength(70));
const shortName = S.String.check(S.isMinLength(1)).check(S.isMaxLength(100));
const privacyKey = S.Literals([
  "phone-number",
  "added-by-phone",
  "last-seen",
  "profile-photo",
  "about",
  "birthday",
  "forwards",
  "calls",
  "p2p",
  "invites",
  "voice-messages",
  "saved-music",
]);
export const accountTools = S.Union([
  S.Struct({
    action: S.Literal("resolve-username"),
    username: S.String.check(S.isPattern(/^@?[a-zA-Z0-9_]{1,32}$/)),
  }),
  S.Struct({ action: S.Literals(["folder-updates", "folder-links"]), folderId: id }),
  S.Struct({
    action: S.Literal("join-folder-updates"),
    folderId: id,
    peers: S.Array(peerId).check(S.isMaxLength(200)),
  }),
  S.Struct({
    action: S.Literal("export-folder-link"),
    folderId: id,
    title: text,
    peers: S.Array(peerId).check(S.isMaxLength(200)),
  }),
  S.Struct({
    action: S.Literal("delete-folder-link"),
    folderId: id,
    slug: S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{1,256}$/)),
  }),
  S.Struct({
    action: S.Literal("check-folder-invite"),
    slug: S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{1,256}$/)),
  }),
  S.Struct({
    action: S.Literal("join-folder-invite"),
    slug: S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{1,256}$/)),
    peers: S.Array(peerId).check(S.isMaxLength(200)),
  }),
  S.Struct({
    action: S.Literal("saved-dialogs"),
    offset: S.optionalKey(
      S.Struct({ peerId, messageId: id, date: S.Int.check(S.isGreaterThanOrEqualTo(0)) }),
    ),
  }),
  S.Struct({ action: S.Literal("themes") }),
  S.Struct({ action: S.Literal("wallpapers") }),
  S.Struct({
    action: S.Literal("search-peers"),
    query: text,
    count: S.Int.check(S.isGreaterThanOrEqualTo(1))
      .check(S.isLessThanOrEqualTo(100))
      .pipe(S.withDecodingDefaultKey(Effect.succeed(20))),
  }),
  S.Struct({
    action: S.Literal("create-chat"),
    kind: S.Literals(["group", "channel"]),
    title: S.String.check(S.isMinLength(1)).check(S.isMaxLength(128)),
    about: S.optionalKey(text),
    users: S.Array(peerId).check(S.isMaxLength(100)),
  }),
  S.Struct({
    action: S.Literals(["check-invite", "join-invite"]),
    hash: S.String.check(S.isPattern(/^[a-zA-Z0-9_-]{1,128}$/)),
  }),
  S.Struct({ action: S.Literal("sessions") }),
  S.Struct({
    action: S.Literal("terminate-session"),
    sessionId: S.String.check(S.isPattern(/^-?\d{1,20}$/)),
  }),
  S.Struct({
    action: S.Literal("session-ttl"),
    days: S.Int.check(S.isGreaterThanOrEqualTo(1)).check(S.isLessThanOrEqualTo(366)),
  }),
  S.Struct({ action: S.Literal("privacy"), key: privacyKey }),
  S.Struct({
    action: S.Literal("set-privacy"),
    key: privacyKey,
    audience: S.optionalKey(S.Literals(["everyone", "contacts", "nobody"])),
    exceptions: S.optionalKey(
      S.Array(S.Struct({ peerId, allow: S.Boolean, remove: S.optionalKey(S.Boolean) })).check(
        S.isMaxLength(100),
      ),
    ),
  }),
  S.Struct({ action: S.Literal("read-time-privacy"), hidden: S.optionalKey(S.Boolean) }),
  S.Struct({ action: S.Literal("profile") }),
  S.Struct({ action: S.Literal("saved-tags"), peerId: S.optionalKey(peerId) }),
  S.Struct({
    action: S.Literal("rename-saved-tag"),
    reaction: emoji,
    title: S.String.check(S.isMaxLength(24)),
  }),
  S.Struct({
    action: S.Literal("tag-saved-message"),
    messageId: id,
    reactions: S.Array(emoji).check(S.isMaxLength(32)),
  }),
  S.Struct({ action: S.Literal("pin-saved-dialog"), peerId, pinned: S.Boolean }),
  S.Struct({
    action: S.Literal("stickers"),
    source: S.optionalKey(S.Literals(["recent", "favorites", "search"])),
    query: S.optionalKey(text),
    offset: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))),
  }),
  S.Struct({ action: S.Literal("local-stickers"), query: text.check(S.isMinLength(1)) }),
  S.Struct({ action: S.Literal("sticker-packs"), query: S.optionalKey(text) }),
  S.Struct({ action: S.Literal("sticker-pack"), shortName }),
  S.Struct({ action: S.Literal("install-sticker-pack"), shortName, installed: S.Boolean }),
  S.Struct({ action: S.Literal("favorite-sticker"), stickerId, favorite: S.Boolean }),
  S.Struct({ action: S.Literal("gifs") }),
]);
const draft = S.Struct({
  title: text,
  requestNeeded: S.Boolean,
  expireDate: S.Int.check(S.isGreaterThanOrEqualTo(0)),
  usageLimit: S.Int.check(S.isGreaterThanOrEqualTo(0)).check(S.isLessThanOrEqualTo(99999)),
});
const url = S.String.check(S.makeFilter((value) => URL.canParse(value))).check(S.isMaxLength(2048));
export const chatTools = S.Union([
  S.Struct({ action: S.Literal("upgrade") }),
  S.Struct({ action: S.Literals(["mute", "pin-dialog", "archive"]), selected: S.Boolean }),
  S.Struct({
    action: S.Literals(["unread-notifications", "read-notifications"]),
    kind: S.Literals(["mention", "reaction"]),
  }),
  S.Struct({
    action: S.Literal("read-contents"),
    messageIds: S.Array(id).check(S.isMinLength(1)).check(S.isMaxLength(100)),
  }),
  S.Struct({ action: S.Literal("read-outbox") }),
  S.Struct({ action: S.Literal("shared-media-counts") }),
  S.Struct({
    action: S.Literal("search-saved-tag"),
    reaction: emoji,
    source: S.optionalKey(peerId),
    count: S.Int.check(S.isGreaterThanOrEqualTo(1))
      .check(S.isLessThanOrEqualTo(100))
      .pipe(S.withDecodingDefaultKey(Effect.succeed(40))),
    offset: S.optionalKey(
      S.Struct({ messageId: id, peerId: S.optionalKey(peerId), rate: S.optionalKey(S.Int) }),
    ),
  }),
  S.Struct({
    action: S.Literal("shared-media"),
    kind: S.Literals(["photos", "videos", "files", "audio", "links", "voice", "gifs"]),
    count: S.Int.check(S.isGreaterThanOrEqualTo(1))
      .check(S.isLessThanOrEqualTo(100))
      .pipe(S.withDecodingDefaultKey(Effect.succeed(50))),
    offset: S.optionalKey(
      S.Struct({ messageId: id, peerId: S.optionalKey(peerId), rate: S.optionalKey(S.Int) }),
    ),
  }),
  S.Struct({
    action: S.Literal("poll-votes"),
    messageId: id,
    option: S.optionalKey(text),
    offset: S.optionalKey(text),
  }),
  S.Struct({ action: S.Literal("read-receipts"), messageId: id }),
  S.Struct({ action: S.Literal("reaction-people"), messageId: id, emoji }),
  S.Struct({
    action: S.Literal("stop-live-draft"),
    randomId: S.String.check(S.isPattern(/^-?\d{1,20}$/)),
    topicId: S.optionalKey(id),
  }),
  S.Struct({
    action: S.Literal("send-contact"),
    phoneNumber: S.String.check(S.isMinLength(1)).check(S.isMaxLength(40)),
    firstName: S.String.check(S.isMinLength(1)).check(S.isMaxLength(100)),
    lastName: text.pipe(S.withDecodingDefaultKey(Effect.succeed(""))),
    vcard: S.String.check(S.isMaxLength(65536)).pipe(S.withDecodingDefaultKey(Effect.succeed(""))),
    messageId: S.optionalKey(id),
  }),
  S.Struct({ action: S.Literal("bot-app"), shortName }),
  S.Struct({
    action: S.Literal("forward-many"),
    toPeerId: peerId,
    messageIds: S.Array(id).check(S.isMinLength(1)).check(S.isMaxLength(100)),
    topMessageId: S.optionalKey(id),
    hideAuthor: S.optionalKey(S.Boolean),
    hideCaption: S.optionalKey(S.Boolean),
  }),
  S.Struct({ action: S.Literal("appearance") }),
  S.Struct({
    action: S.Literal("set-contact"),
    firstName: S.String.check(S.isMinLength(1)).check(S.isMaxLength(80)),
    lastName: S.String.check(S.isMaxLength(80)),
    phone: S.String.check(S.isMaxLength(32)),
  }),
  S.Struct({ action: S.Literal("delete-contact") }),
  S.Struct({ action: S.Literal("block"), selected: S.Boolean }),
  S.Struct({
    action: S.Literal("members"),
    query: S.optionalKey(text),
    filter: S.optionalKey(S.Literals(["members", "admins", "restricted", "removed"])),
    offset: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))),
  }),
  S.Struct({
    action: S.Literal("edit-member"),
    userId: peerId,
    change: S.Union([
      S.Struct({
        kind: S.Literal("admin"),
        rights: S.Record(S.Literals(adminRightKeys), S.optionalKey(S.Boolean)),
        rank: text,
      }),
      S.Struct({
        kind: S.Literal("restrict"),
        restrictions: S.Record(S.Literals(restrictionKeys), S.optionalKey(S.Boolean)),
        untilDate: S.Int.check(S.isGreaterThanOrEqualTo(0)),
      }),
      S.Struct({ kind: S.Literals(["remove", "unban"]) }),
    ]),
  }),
  S.Struct({
    action: S.Literal("admin-log"),
    query: S.optionalKey(text),
    filter: S.optionalKey(
      S.Literals([
        "all",
        "members",
        "admins",
        "settings",
        "messages",
        "invites",
        "calls",
        "topics",
      ]),
    ),
    actorId: S.optionalKey(peerId),
    beforeId: S.optionalKey(S.String.check(S.isPattern(/^\d{1,20}$/))),
  }),
  S.Struct({ action: S.Literal("profile") }),
  S.Struct({ action: S.Literal("management") }),
  S.Struct({
    action: S.Literal("chat-setting"),
    change: S.Union([
      S.Struct({
        kind: S.Literal("defaultRestrictions"),
        value: S.Record(S.Literals(restrictionKeys), S.optionalKey(S.Boolean)),
      }),
      S.Struct({ kind: S.Literals(["title", "about", "username"]), value: text }),
      S.Struct({
        kind: S.Literals(["forum", "hiddenHistory", "protectedContent"]),
        value: S.Boolean,
      }),
      S.Struct({
        kind: S.Literal("slowModeSeconds"),
        value: S.Int.check(S.isGreaterThanOrEqualTo(0)),
      }),
    ]),
  }),
  S.Struct({
    action: S.Literal("invite-links"),
    revoked: S.optionalKey(S.Boolean),
    offset: S.optionalKey(S.Struct({ date: S.Int.check(S.isGreaterThanOrEqualTo(0)), url })),
  }),
  S.Struct({ action: S.Literal("create-invite"), draft }),
  S.Struct({ action: S.Literal("edit-invite"), url, draft }),
  S.Struct({ action: S.Literals(["revoke-invite", "delete-invite"]), url }),
  S.Struct({
    action: S.Literal("join-requests"),
    query: S.optionalKey(text),
    offset: S.optionalKey(
      S.Struct({ date: S.Int.check(S.isGreaterThanOrEqualTo(0)), userId: peerId }),
    ),
  }),
  S.Struct({
    action: S.Literal("resolve-join-request"),
    userId: peerId,
    approved: S.Boolean,
  }),
  S.Struct({ action: S.Literal("resolve-all-join-requests"), approved: S.Boolean }),
  S.Struct({ action: S.Literal("send-sticker"), stickerId, messageId: S.optionalKey(id), topMessageId: S.optionalKey(id) }),
  S.Struct({ action: S.Literal("gifs"), query: text }),
  S.Struct({
    action: S.Literal("create-poll"),
    question: S.String.check(S.isMinLength(1)).check(S.isMaxLength(255)),
    answers: S.Array(S.String.check(S.isMinLength(1)).check(S.isMaxLength(100)))
      .check(S.isMinLength(2))
      .check(S.isMaxLength(12)),
    quiz: S.Boolean.pipe(S.withDecodingDefaultKey(Effect.succeed(false))),
    multipleChoice: S.Boolean.pipe(S.withDecodingDefaultKey(Effect.succeed(false))),
    publicVoters: S.Boolean.pipe(S.withDecodingDefaultKey(Effect.succeed(false))),
    correctAnswer: S.optionalKey(S.Int.check(S.isGreaterThanOrEqualTo(0))),
    solution: text.pipe(S.withDecodingDefaultKey(Effect.succeed(""))),
    messageId: S.optionalKey(id),
  }),
]);
export type AccountTools = typeof accountTools.Type;
export type ChatTools = typeof chatTools.Type;
