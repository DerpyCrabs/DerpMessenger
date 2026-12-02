import { Effect, Schema as S } from "effect";

const text = (min: number, max: number) => S.String.check(S.isMinLength(min), S.isMaxLength(max));
const pattern = (re: RegExp) => S.String.check(S.isPattern(re));
const integer = S.Union([S.Number, S.NumberFromString]).check(S.isInt());
const nonNegative = S.Int.check(S.isGreaterThanOrEqualTo(0));
const id = integer.check(S.isBetween({ minimum: 1, maximum: 2147483647 }));
const title = S.Trim.check(S.isMinLength(1), S.isMaxLength(128));
const peers = S.Array(text(1, 100)).check(S.isMaxLength(200));
const emojiId = pattern(/^\d{1,20}$/);
const opt = S.optionalKey;

export const topicAction = S.Union([
  S.Struct({
    action: S.Literal("create"),
    title,
    iconColor: S.Int.check(S.isBetween({ minimum: 0, maximum: 0xffffff })).pipe(S.withDecodingDefaultKey(Effect.succeed(0x6fb9f0))),
    iconEmojiId: opt(emojiId),
  }),
  S.Struct({
    action: S.Literal("edit"),
    topicId: id,
    title: opt(title),
    iconEmojiId: opt(emojiId),
    closed: opt(S.Boolean),
    hidden: opt(S.Boolean),
  }),
  S.Struct({ action: S.Literal("pin"), topicId: id, pinned: S.Boolean }),
  S.Struct({ action: S.Literal("read"), topicId: id, maxMessageId: id }),
  S.Struct({ action: S.Literal("delete"), topicId: id }),
]);
export const folderAction = S.Union([
  S.Struct({ action: S.Literal("reorder"), ids: S.mutable(S.Array(id)).check(S.isMaxLength(100)) }),
  S.Struct({ action: S.Literal("delete"), id }),
  S.Struct({
    action: S.Literal("save"),
    folder: S.Struct({
      id,
      title,
      emoticon: opt(text(0, 32)),
      color: opt(S.Int.check(S.isBetween({ minimum: 0, maximum: 255 }))),
      shared: S.Boolean.pipe(S.withDecodingDefaultKey(Effect.succeed(false))),
      categories: S.mutable(
        S.Array(S.Literals(["contacts", "nonContacts", "groups", "broadcasts", "bots"])),
      )
        .check(S.isMaxLength(5))
        .pipe(S.withDecodingDefaultKey(Effect.succeed([]))),
      exclusions: S.mutable(S.Array(S.Literals(["excludeMuted", "excludeRead", "excludeArchived"])))
        .check(S.isMaxLength(3))
        .pipe(S.withDecodingDefaultKey(Effect.succeed([]))),
      pinned: peers.pipe(S.withDecodingDefaultKey(Effect.succeed([]))),
      included: peers.pipe(S.withDecodingDefaultKey(Effect.succeed([]))),
      excluded: peers.pipe(S.withDecodingDefaultKey(Effect.succeed([]))),
    }),
  }),
]);
const button = { messageId: id, row: nonNegative, column: nonNegative };
const sessionId = S.String.check(S.isUUID());
export const botAction = S.Union([
  S.Struct({
    action: S.Literal("web-app-launch"),
    mode: S.Literals(["main", "menu", "app"]),
    shortName: opt(pattern(/^\w{1,64}$/)),
    startParam: opt(pattern(/^[\w-]{0,512}$/)),
    writeAllowed: opt(S.Boolean),
    displayMode: opt(S.Literals(["compact", "fullscreen"])),
  }),
  S.Struct({ action: S.Literal("web-app-prolong"), sessionId }),
  S.Struct({ action: S.Literal("web-app-close"), sessionId }),
  S.Struct({ action: S.Literal("web-app-send-data"), sessionId, data: text(1, 4096) }),
  S.Struct({
    action: S.Literal("web-app-invoke"),
    sessionId,
    method: text(1, 128),
    params: S.Record(S.String, S.Unknown),
  }),
  S.Struct({ action: S.Literal("start"), startParam: pattern(/^[\w-]{0,64}$/).pipe(S.withDecodingDefaultKey(Effect.succeed(""))) }),
  S.Struct({ action: S.Literal("commands") }),
  S.Struct({ action: S.Literal("widget-query"), messageId: id, data: text(0, 4096) }),
  S.Struct({ action: S.Literal("callback"), ...button }),
  S.Struct({ action: S.Literal("web-app"), ...button }),
  S.Struct({ action: S.Literal("url-auth"), ...button }),
  S.Struct({
    action: S.Literal("url-auth-accept"),
    ...button,
    writeAllowed: S.Boolean,
    sharePhoneNumber: S.Boolean,
    matchCode: opt(text(0, 128)),
  }),
]);
export const globalSearch = S.Struct({
  count: integer.check(S.isBetween({ minimum: 1, maximum: 100 })).pipe(S.withDecodingDefaultKey(Effect.succeed(50))),
  cursor: opt(text(0, 2048)),
  kind: opt(S.Literals(["photos", "videos", "files", "audio", "links", "voice", "gifs"])),
  chatType: opt(S.Literals(["users", "groups", "channels"])),
  minDate: opt(integer.check(S.isGreaterThanOrEqualTo(0))),
  maxDate: opt(integer.check(S.isGreaterThanOrEqualTo(0))),
  fromPeerId: opt(text(1, 100)),
});
export const searchOffset = S.Struct({
  messageId: id,
  peerId: opt(text(1, 100)),
  rate: opt(S.Int),
});
const cursor = <T extends S.Constraint>(schema: T) =>
  text(0, 2048).pipe(S.decodeTo(S.fromJsonString(schema)));
export const searchCursor = cursor(searchOffset);
export const forumCursor = cursor(
  S.Struct({ date: nonNegative, messageId: nonNegative, topicId: nonNegative }),
);
export type TopicAction = typeof topicAction.Type;
export type FolderAction = typeof folderAction.Type;
export type BotAction = typeof botAction.Type;
export type GlobalSearch = typeof globalSearch.Type;
export type SearchOffset = typeof searchOffset.Type;
