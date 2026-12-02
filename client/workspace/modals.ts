import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { icon } from "../ui/controls";

// ---------------------------------------------------------------------------
// RoomContextMenu
// ---------------------------------------------------------------------------

const RoomMenuMsg = UiSchema.TaggedEnum({
  ToggleRead: {},
  TogglePinned: {},
  ToggleMuted: {},
  ToggleArchived: {},
});

export const RoomMenuEvents = UiSchema.TaggedEnum({
  MarkRead: { chatId: Schema.String },
  MarkUnread: { chatId: Schema.String },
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
      TogglePinned: () => $.emit(RoomMenuEvents.TogglePinned({ chatId: $.props.chatId })),
      ToggleMuted: () => $.emit(RoomMenuEvents.ToggleMuted({ chatId: $.props.chatId })),
      ToggleArchived: () => $.emit(RoomMenuEvents.ToggleArchived({ chatId: $.props.chatId })),
    }),
  view: (h) => {
    const { chatId, name, unread, canPin, pinned, muted, archived } = h.props;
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
      .class("pref-dialog action-dialog")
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
                .class("tool ")
                .attr("data-action", "close-reactions")
                .attr("data-eui-action", "1")
                .attr("aria-label", "Close")
                .attr("title", "Close")
                .on("click", ReactionMsg.Close())
                .children(icon(h, "x")),
            ),
            h.div.class("expression-assets").children(
              ...h.props.emojis.map((emoji) =>
                h.button
                  .attr("type", "button")
                  .attr("data-action", "reaction")
                  .attr("data-value", JSON.stringify([h.props.messageId, emoji]))
                  .attr("data-eui-action", "1")
                  .on("click", ReactionMsg.Choose({ emoji }))
                  .children(emoji),
              ),
            ),
            h.label.children(
              "Emoji",
              h.input
                .attr("name", "reaction")
                .attr("required", "")
                .attr("maxlength", "64")
                .value(custom)
                .on("input", ({ value }) => ReactionMsg.Input({ value })),
            ),
            h.footer.children(h.button.attr("type", "submit").children("React")),
          ),
      ),
});

// ---------------------------------------------------------------------------
// ForwardDialog
// ---------------------------------------------------------------------------

const ForwardMsg = UiSchema.TaggedEnum({
  SelectTarget: { chatId: Schema.String },
  Submit: {},
  Cancel: {},
});

export const ForwardEvents = UiSchema.TaggedEnum({
  Submit: { targetChatId: Schema.String },
  Cancel: {},
});

export const ForwardDialog = Html.component({
  name: "WorkspaceForwardDialog",
  props: Schema.Struct({
    mode: Schema.Literals(["forward", "choose-chat"]),
    chats: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
  }),
  model: Schema.String,
  message: ForwardMsg,
  events: ForwardEvents,
}).make({
  init: () => "",
  update: ($, msg) =>
    ForwardMsg.match(msg, {
      SelectTarget: ({ chatId }) => chatId,
      Submit: () =>
        $.model ? $.emit(ForwardEvents.Submit({ targetChatId: $.model })) : $.model,
      Cancel: () => $.emit(ForwardEvents.Cancel()),
    }),
  view: (h, selectedTarget) => {
    const isChoose = h.props.mode === "choose-chat";
    return h.dialog
      .class("pref-dialog action-dialog")
      .attr("aria-label", isChoose ? "Choose chat" : "Forward message")
      .on("cancel", ForwardMsg.Cancel(), { preventDefault: true })
      .children(
        h.form
          .attr("data-form", "forward")
          .attr("data-eui-form", "1")
          .on("submit", ForwardMsg.Submit())
          .children(
            h.h2.children(isChoose ? "Choose chat" : "Forward message"),
            h.label.children(
              "Chat",
              h.select
                .attr("name", "target")
                .attr("required", "")
                .value(selectedTarget)
                .on("change", ({ value }) => ForwardMsg.SelectTarget({ chatId: value }))
                .children(
                  h.option.attr("value", "").children("Choose a chat"),
                  ...h.props.chats.map((chat) =>
                    h.option.attr("value", chat.id).children(chat.name),
                  ),
                ),
            ),
            h.footer.children(
              h.button
                .attr("type", "button")
                .attr("data-action", "action-dismiss")
                .attr("data-eui-action", "1")
                .on("click", ForwardMsg.Cancel())
                .children("Cancel"),
              h.button.attr("type", "submit").children(isChoose ? "Choose" : "Forward"),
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
            h.header.children(h.h2.children("Create room")),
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
