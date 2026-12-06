import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { icon } from "../ui/controls";
import { brand, initials, rocketCustomEmojiUrl, telegramAvatar } from "../messages";

// ---------------------------------------------------------------------------
// RoomContextMenu
// ---------------------------------------------------------------------------

const RoomMenuMsg = UiSchema.TaggedEnum({
  ToggleRead: {},
  CopyLink: {},
  TogglePinned: {},
  ToggleMuted: {},
  ToggleArchived: {},
});

export const RoomMenuEvents = UiSchema.TaggedEnum({
  MarkRead: { chatId: Schema.String },
  MarkUnread: { chatId: Schema.String },
  CopyLink: { chatId: Schema.String },
  TogglePinned: { chatId: Schema.String },
  ToggleMuted: { chatId: Schema.String },
  ToggleArchived: { chatId: Schema.String },
});

export const RoomContextMenu = Html.component({
  name: "WorkspaceRoomContextMenu",
  props: Schema.Struct({
    chatId: Schema.String,
    name: Schema.String,
    unread: Schema.Boolean,
    canCopyLink: Schema.optionalKey(Schema.Boolean),
    canPin: Schema.optionalKey(Schema.Boolean),
    pinned: Schema.optionalKey(Schema.Boolean),
    muted: Schema.Boolean,
    archived: Schema.Boolean,
  }),
  model: Schema.Struct({}),
  message: RoomMenuMsg,
  events: RoomMenuEvents,
}).make({
  init: () => ({}),
  update: ($, msg) =>
    RoomMenuMsg.match(msg, {
      ToggleRead: () =>
        $.emit(
          $.props.unread
            ? RoomMenuEvents.MarkRead({ chatId: $.props.chatId })
            : RoomMenuEvents.MarkUnread({ chatId: $.props.chatId }),
        ),
      CopyLink: () => $.emit(RoomMenuEvents.CopyLink({ chatId: $.props.chatId })),
      TogglePinned: () => $.emit(RoomMenuEvents.TogglePinned({ chatId: $.props.chatId })),
      ToggleMuted: () => $.emit(RoomMenuEvents.ToggleMuted({ chatId: $.props.chatId })),
      ToggleArchived: () => $.emit(RoomMenuEvents.ToggleArchived({ chatId: $.props.chatId })),
    }),
  view: (h) => {
    const { chatId, name, unread, canCopyLink, canPin, pinned, muted, archived } = h.props;
    return h.div
      .class("actions menu live-message-menu")
      .attr("role", "menu")
      .attr("aria-label", name)
      .children(
        h.button
          .attr("type", "button")
          .attr("role", "menuitem")
          .attr("data-action", unread ? "read" : "unread")
          .attr("data-value", chatId)
          .attr("data-eui-action", "1")
          .on("click", RoomMenuMsg.ToggleRead())
          .children(unread ? "Mark as read" : "Mark as unread"),
        Boolean(canPin) &&
          h.button
            .attr("type", "button")
            .attr("role", "menuitem")
            .attr("data-action", "chat-setting")
            .attr("data-value", "pinned")
            .attr("data-eui-action", "1")
            .on("click", RoomMenuMsg.TogglePinned())
            .children(pinned ? "Unpin chat" : "Pin chat"),
        h.button
          .attr("type", "button")
          .attr("role", "menuitem")
          .attr("data-action", "chat-setting")
          .attr("data-value", "muted")
          .attr("data-eui-action", "1")
          .on("click", RoomMenuMsg.ToggleMuted())
          .children(muted ? "Unmute" : "Mute"),
        Boolean(canCopyLink) &&
          h.button
            .attr("type", "button")
            .attr("role", "menuitem")
            .attr("data-action", "copy-chat-link")
            .attr("data-value", chatId)
            .attr("data-eui-action", "1")
            .on("click", RoomMenuMsg.CopyLink())
            .children("Copy link"),
        h.button
          .attr("type", "button")
          .attr("role", "menuitem")
          .attr("data-action", "open-chat-notifications")
          .attr("data-value", chatId)
          .children("Notifications…"),
        h.button
          .attr("type", "button")
          .attr("role", "menuitem")
          .attr("data-action", "chat-setting")
          .attr("data-value", "archived")
          .attr("data-eui-action", "1")
          .on("click", RoomMenuMsg.ToggleArchived())
          .children(archived ? "Unarchive chat" : "Archive chat"),
      );
  },
});

// ---------------------------------------------------------------------------
// ReactionPickerDialog
// ---------------------------------------------------------------------------

const ReactionMsg = UiSchema.TaggedEnum({
  Choose: { emoji: Schema.String },
  Input: { value: Schema.String },
  Submit: {},
  Close: {},
});

export const ReactionEvents = UiSchema.TaggedEnum({
  Select: { messageId: Schema.String, emoji: Schema.String },
  Close: {},
});

export const ReactionPickerDialog = Html.component({
  name: "WorkspaceReactionPickerDialog",
  props: Schema.Struct({
    messageId: Schema.String,
    emojis: Schema.Array(Schema.String),
    accountId: Schema.optionalKey(Schema.String),
  }),
  model: Schema.String,
  message: ReactionMsg,
  events: ReactionEvents,
}).make({
  init: () => "",
  update: ($, msg) =>
    ReactionMsg.match(msg, {
      Choose: ({ emoji }) =>
        $.emit(ReactionEvents.Select({ messageId: $.props.messageId, emoji })),
      Input: ({ value }) => value,
      Submit: () => {
        const trimmed = $.model.trim();
        return trimmed
          ? $.emit(ReactionEvents.Select({ messageId: $.props.messageId, emoji: trimmed }))
          : $.model;
      },
      Close: () => $.emit(ReactionEvents.Close()),
    }),
  view: (h, custom) =>
    h.dialog
      .class("pref-dialog action-dialog reaction-dialog")
      .attr("aria-label", "Choose reaction")
      .on("cancel", ReactionMsg.Close(), { preventDefault: true })
      .children(
        h.form
          .attr("data-form", "choose-reaction")
          .attr("data-eui-form", "1")
          .on("submit", ReactionMsg.Submit())
          .children(
            h.header.children(
              h.h2.children("Choose reaction"),
              h.button
                .attr("type", "button")
                .class("tool")
                .attr("data-action", "close-reactions")
                .attr("data-eui-action", "1")
                .attr("aria-label", "Close")
                .attr("title", "Close")
                .on("click", ReactionMsg.Close())
                .children(icon(h, "x")),
            ),
            h.div.class("expression-assets reaction-grid").children(
              ...h.props.emojis.map((emoji) => {
                const customUrl = rocketCustomEmojiUrl(h.props.accountId, emoji);
                return h.button
                  .attr("type", "button")
                  .attr("data-action", "reaction")
                  .attr("data-value", JSON.stringify([h.props.messageId, emoji]))
                  .attr("data-eui-action", "1")
                  .attr("title", emoji)
                  .on("click", ReactionMsg.Choose({ emoji }))
                  .children(
                    customUrl
                      ? h.img
                          .class("reaction-custom-emoji")
                          .attr("src", customUrl)
                          .attr("alt", emoji)
                          .attr("loading", "lazy")
                          .attr("decoding", "async")
                      : emoji,
                  );
              }),
            ),
            h.div.class("reaction-custom-row").children(
              h.input
                .attr("name", "reaction")
                .attr("aria-label", "Custom emoji")
                .attr("placeholder", "Custom emoji…")
                .attr("required", "")
                .attr("maxlength", "64")
                .value(custom)
                .on("input", ({ value }) => ReactionMsg.Input({ value })),
              h.button.attr("type", "submit").class("reaction-submit").children("React"),
            ),
          ),
      ),
});

// ---------------------------------------------------------------------------
// ForwardDialog
// ---------------------------------------------------------------------------

const ForwardChatItem = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  avatar: Schema.optionalKey(Schema.String),
  source: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(Schema.String),
  username: Schema.optionalKey(Schema.String),
  summary: Schema.optionalKey(Schema.String),
  pinned: Schema.optionalKey(Schema.Boolean),
  archived: Schema.optionalKey(Schema.Boolean),
  inFolder: Schema.optionalKey(Schema.Boolean),
});

const ForwardModel = Schema.Struct({
  selectedTarget: Schema.String,
  query: Schema.String,
  scope: Schema.Literals(["folder", "all"]),
});

const ForwardMsg = UiSchema.TaggedEnum({
  SelectTarget: { chatId: Schema.String },
  PickAndSubmit: { chatId: Schema.String },
  UpdateQuery: { query: Schema.String },
  SetScope: { scope: Schema.Literals(["folder", "all"]) },
  Submit: {},
  Cancel: {},
});

export const ForwardEvents = UiSchema.TaggedEnum({
  Submit: { targetChatId: Schema.String },
  Cancel: {},
});

function forwardChatSubtitle(chat: Schema.Schema.Type<typeof ForwardChatItem>, isCurrent: boolean) {
  const cleanSummary = (chat.summary ?? "")
    .replace(/^\[\s*\]\(https?:\/\/[^\s)]+\)\s*/i, "")
    .trim();
  const base =
    cleanSummary ||
    (chat.username ? "@" + chat.username : "") ||
    chat.type ||
    "";
  const prefix = [isCurrent ? "Current chat" : "", chat.archived ? "Archived" : ""]
    .filter(Boolean)
    .join(" · ");
  if (prefix && base) return `${prefix} · ${base}`;
  return prefix || base;
}

function filterForwardChats(
  chats: readonly Schema.Schema.Type<typeof ForwardChatItem>[],
  query: string,
  scope: "folder" | "all",
  hasFolderScope: boolean,
) {
  const needle = query.trim().toLowerCase();
  if (!needle) {
    return hasFolderScope && scope === "folder"
      ? chats.filter((chat) => chat.inFolder)
      : [...chats];
  }
  const matches = chats.filter((chat) => {
    const name = chat.name.toLowerCase();
    const username = (chat.username ?? "").toLowerCase();
    const type = (chat.type ?? "").toLowerCase();
    return name.includes(needle) || username.includes(needle) || type.includes(needle);
  });
  if (hasFolderScope && scope === "folder") {
    return [
      ...matches.filter((chat) => chat.inFolder),
      ...matches.filter((chat) => !chat.inFolder),
    ];
  }
  return matches;
}

export const ForwardDialog = Html.component({
  name: "WorkspaceForwardDialog",
  props: Schema.Struct({
    mode: Schema.Literals(["forward", "choose-chat"]),
    chats: Schema.Array(ForwardChatItem),
    folderName: Schema.optionalKey(Schema.String),
    activeChatId: Schema.optionalKey(Schema.String),
  }),
  model: ForwardModel,
  message: ForwardMsg,
  events: ForwardEvents,
}).make({
  init: () => ({ selectedTarget: "", query: "", scope: "folder" as const }),
  update: ($, msg) =>
    ForwardMsg.match(msg, {
      SelectTarget: ({ chatId }) => ({ ...$.model, selectedTarget: chatId }),
      PickAndSubmit: ({ chatId }) =>
        $.evolve({ selectedTarget: chatId }).emit(ForwardEvents.Submit({ targetChatId: chatId })),
      UpdateQuery: ({ query }) => ({ ...$.model, query }),
      SetScope: ({ scope }) => ({ ...$.model, scope }),
      Submit: () => {
        if ($.model.selectedTarget) {
          return $.emit(ForwardEvents.Submit({ targetChatId: $.model.selectedTarget }));
        }
        const hasFolderScope =
          Boolean($.props.folderName) && $.props.chats.some((chat) => chat.inFolder);
        const visible = filterForwardChats(
          $.props.chats,
          $.model.query,
          $.model.scope,
          hasFolderScope,
        );
        if ($.model.query.trim() && visible.length === 1) {
          return $.evolve({ selectedTarget: visible[0]!.id }).emit(
            ForwardEvents.Submit({ targetChatId: visible[0]!.id }),
          );
        }
        return $.model;
      },
      Cancel: () => $.emit(ForwardEvents.Cancel()),
    }),
  view: (h, model) => {
    const isChoose = h.props.mode === "choose-chat";
    const hasFolderScope =
      Boolean(h.props.folderName) && h.props.chats.some((chat) => chat.inFolder);
    const visible = filterForwardChats(h.props.chats, model.query, model.scope, hasFolderScope);
    const selectedChat = h.props.chats.find((chat) => chat.id === model.selectedTarget);
    const canSubmit =
      Boolean(model.selectedTarget) || (Boolean(model.query.trim()) && visible.length === 1);
    return h.dialog
      .class("pref-dialog action-dialog forward-dialog")
      .attr("aria-label", isChoose ? "Choose chat" : "Forward message")
      .on("cancel", ForwardMsg.Cancel(), { preventDefault: true })
      .children(
        h.form
          .attr("data-form", "forward")
          .attr("data-eui-form", "1")
          .on("submit", ForwardMsg.Submit())
          .children(
            h.header.children(
              h.h2.children(isChoose ? "Choose chat" : "Forward message"),
              h.button
                .attr("type", "button")
                .class("tool")
                .attr("data-action", "action-dismiss")
                .attr("data-eui-action", "1")
                .attr("aria-label", "Close")
                .on("click", ForwardMsg.Cancel())
                .children(icon(h, "x")),
            ),
            h.div.class("forward-controls").children(
              h.label.class("inbox-search forward-search").children(
                icon(h, "search"),
                h.input
                  .attr("type", "search")
                  .attr("name", "query")
                  .attr("autocomplete", "off")
                  .attr("aria-label", "Search chats")
                  .attr("placeholder", "Search chats…")
                  .value(model.query)
                  .on("input", ({ value }) => ForwardMsg.UpdateQuery({ query: value })),
                model.query.length > 0 &&
                  h.button
                    .attr("type", "button")
                    .class("search-clear")
                    .attr("aria-label", "Clear chat search")
                    .on("click", ForwardMsg.UpdateQuery({ query: "" }))
                    .children(icon(h, "x")),
              ),
              hasFolderScope &&
                h.div
                  .class("forward-scope-tabs")
                  .attr("role", "group")
                  .attr("aria-label", "Chat scope")
                  .children(
                    h.button
                      .attr("type", "button")
                      .attr("aria-pressed", String(model.scope === "folder"))
                      .on("click", ForwardMsg.SetScope({ scope: "folder" }))
                      .children(h.props.folderName!),
                    h.button
                      .attr("type", "button")
                      .attr("aria-pressed", String(model.scope === "all"))
                      .on("click", ForwardMsg.SetScope({ scope: "all" }))
                      .children("All chats"),
                  ),
            ),
            h.div
              .class("forward-chat-list")
              .attr("role", "listbox")
              .attr("aria-label", "Chats")
              .children(
                ...visible.map((chat) => {
                  const isSelected = model.selectedTarget === chat.id;
                  const isCurrent = h.props.activeChatId === chat.id;
                  const subtitle = forwardChatSubtitle(chat, isCurrent);
                  const tone =
                    Array.from(chat.name).reduce((n, v) => n + v.charCodeAt(0), 0) % 4;
                  return h.button
                    .key(chat.id)
                    .attr("type", "button")
                    .class("forward-chat-row" + (isSelected ? " selected" : ""))
                    .attr("role", "option")
                    .attr("aria-selected", String(isSelected))
                    .attr("data-forward-chat", chat.id)
                    .on("click", ForwardMsg.SelectTarget({ chatId: chat.id }))
                    .on("dblclick", ForwardMsg.PickAndSubmit({ chatId: chat.id }))
                    .children(
                      h.span.class("room-identity tone" + tone).children(
                        h.span.children(initials(chat.name)),
                        telegramAvatar(h, chat.avatar),
                        chat.pinned &&
                          h.span
                            .class("pin-mark")
                            .attr("title", "Pinned")
                            .attr("aria-hidden", "true")
                            .children(icon(h, "pin")),
                        chat.source &&
                          h.span
                            .class(
                              "source-mark " +
                                (chat.source === "Telegram" ? "telegram" : "rocket"),
                            )
                            .children(icon(h, brand(chat.source))),
                      ),
                      h.span.class("forward-chat-meta").children(
                        h.strong.children(chat.name),
                        subtitle && h.small.children(subtitle),
                      ),
                      h.span
                        .class("forward-chat-check" + (isSelected ? " checked" : ""))
                        .attr("aria-hidden", "true")
                        .children(isSelected && icon(h, "check")),
                    );
                }),
                !visible.length &&
                  h.p
                    .class("forward-empty")
                    .children(model.query.trim() ? "No matching chats" : "No available chats"),
              ),
            h.footer.children(
              selectedChat &&
                h.span.class("forward-selected-summary").children("To: " + selectedChat.name),
              h.button
                .attr("type", "button")
                .attr("data-action", "action-dismiss")
                .attr("data-eui-action", "1")
                .on("click", ForwardMsg.Cancel())
                .children("Cancel"),
              (canSubmit ? h.button : h.button.attr("disabled", ""))
                .attr("type", "submit")
                .children(isChoose ? "Choose" : "Forward"),
            ),
          ),
      );
  },
});

// ---------------------------------------------------------------------------
// CreateRoomDialog
// ---------------------------------------------------------------------------

const CreateRoomModel = Schema.Struct({
  accountId: Schema.String,
  roomName: Schema.String,
  roomType: Schema.Literals(["c", "p"]),
  members: Schema.String,
});

const CreateRoomMsg = UiSchema.TaggedEnum({
  SetAccount: { accountId: Schema.String },
  SetName: { roomName: Schema.String },
  SetType: { roomType: Schema.Literals(["c", "p"]) },
  SetMembers: { members: Schema.String },
  Submit: {},
  Cancel: {},
});

export const CreateRoomEvents = UiSchema.TaggedEnum({
  Create: {
    accountId: Schema.String,
    name: Schema.String,
    type: Schema.Literals(["c", "p"]),
    members: Schema.Array(Schema.String),
  },
  Cancel: {},
});

export const CreateRoomDialog = Html.component({
  name: "WorkspaceCreateRoomDialog",
  props: Schema.Struct({
    accounts: Schema.Array(
      Schema.Struct({ id: Schema.String, name: Schema.String, url: Schema.String }),
    ),
    initialAccountId: Schema.String,
    busy: Schema.Boolean,
    error: Schema.String,
  }),
  model: CreateRoomModel,
  message: CreateRoomMsg,
  events: CreateRoomEvents,
}).make({
  init: ({ props }) => ({
    accountId: props.initialAccountId,
    roomName: "",
    roomType: "c" as const,
    members: "",
  }),
  update: ($, msg) =>
    CreateRoomMsg.match(msg, {
      SetAccount: ({ accountId }) => $.evolve({ accountId }),
      SetName: ({ roomName }) => $.evolve({ roomName }),
      SetType: ({ roomType }) => $.evolve({ roomType }),
      SetMembers: ({ members }) => $.evolve({ members }),
      Submit: () => {
        const name = $.model.roomName.trim();
        if (!name || $.props.busy) return $.model;
        return $.emit(
          CreateRoomEvents.Create({
            accountId: $.model.accountId || $.props.initialAccountId,
            name,
            type: $.model.roomType,
            members: $.model.members
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
          }),
        );
      },
      Cancel: () => $.emit(CreateRoomEvents.Cancel()),
    }),
  view: (h, model) => {
    const { accounts, busy, error } = h.props;
    return h.dialog
      .class("folder-dialog room-dialog")
      .attr("aria-label", "Create room")
      .on("cancel", CreateRoomMsg.Cancel(), { preventDefault: true })
      .children(
        h.form
          .attr("data-form", "create-room")
          .attr("data-eui-form", "1")
          .on("submit", CreateRoomMsg.Submit())
          .children(
            h.header.children(
              h.h2.children("Create room"),
              h.button
                .attr("type", "button")
                .class("tool")
                .attr("data-action", "action-dismiss")
                .attr("data-eui-action", "1")
                .attr("aria-label", "Close")
                .on("click", CreateRoomMsg.Cancel())
                .children(icon(h, "x")),
            ),
            h.div.class("folder-body").children(
              accounts.length > 1 &&
                h.label.children(
                  "Account",
                  h.select
                    .attr("name", "accountId")
                    .value(model.accountId)
                    .on("change", ({ value }) => CreateRoomMsg.SetAccount({ accountId: value }))
                    .children(
                      ...accounts.map((a) =>
                        h.option.attr("value", a.id).children(a.name + " · " + a.url),
                      ),
                    ),
                ),
              h.label.children(
                "Name",
                h.input
                  .attr("name", "roomName")
                  .attr("required", "")
                  .value(model.roomName)
                  .on("input", ({ value }) => CreateRoomMsg.SetName({ roomName: value })),
              ),
              h.label.children(
                "Visibility",
                h.select
                  .attr("name", "type")
                  .value(model.roomType)
                  .on("change", ({ value }) =>
                    CreateRoomMsg.SetType({ roomType: value === "p" ? "p" : "c" }),
                  )
                  .children(
                    h.option.attr("value", "c").children("Public channel"),
                    h.option.attr("value", "p").children("Private group"),
                  ),
              ),
              h.label.children(
                "Members",
                h.input
                  .attr("name", "members")
                  .attr("placeholder", "Usernames, separated by commas")
                  .value(model.members)
                  .on("input", ({ value }) => CreateRoomMsg.SetMembers({ members: value })),
              ),
              error && h.p.attr("role", "alert").children(error),
            ),
            h.footer.children(
              h.button
                .attr("type", "button")
                .attr("data-action", "action-dismiss")
                .attr("data-eui-action", "1")
                .on("click", CreateRoomMsg.Cancel())
                .children("Cancel"),
              (busy || !model.roomName.trim() ? h.button.attr("disabled", "") : h.button)
                .class("folder-primary")
                .attr("type", "submit")
                .children(busy ? "Creating…" : "Create"),
            ),
          ),
      );
  },
});
