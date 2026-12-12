import { list, view, component } from "effectweb";
import { messages } from "effectweb/advanced";
import type { Actions } from "../ui/component";
import { Schema, Effect } from "effect";
import { icon } from "../ui/controls";
import { brand, initials, rocketCustomEmojiUrl, telegramAvatar } from "../messages";

// ---------------------------------------------------------------------------
// RoomContextMenu
// ---------------------------------------------------------------------------

export const RoomMenuEvents = messages({
  MarkRead: { chatId: Schema.String },
  MarkUnread: { chatId: Schema.String },
  CopyLink: { chatId: Schema.String },
  TogglePinned: { chatId: Schema.String },
  ToggleMuted: { chatId: Schema.String },
  ToggleArchived: { chatId: Schema.String },
});

const RoomContextMenuProps = Schema.Struct({
  chatId: Schema.String,
  name: Schema.String,
  unread: Schema.Boolean,
  canCopyLink: Schema.optionalKey(Schema.Boolean),
  canPin: Schema.optionalKey(Schema.Boolean),
  pinned: Schema.optionalKey(Schema.Boolean),
  muted: Schema.Boolean,
  archived: Schema.Boolean,
});
export const RoomContextMenu = view<{
  data: typeof RoomContextMenuProps.Type;
  actions: Actions<typeof RoomMenuEvents.Type>;
}>(({ data, actions }) => {
  const { chatId, name, unread, canCopyLink, canPin, pinned, muted, archived } = data;
  return (
    <div class="actions menu live-message-menu" role="menu" aria-label={name}>
      <button
        type="button"
        role="menuitem"
        data-action={unread ? "read" : "unread"}
        data-value={chatId}
        data-local-action="1"
        onClick={() => {
          if (unread) actions.MarkRead({ chatId });
          else actions.MarkUnread({ chatId });
        }}
      >
        {unread ? "Mark as read" : "Mark as unread"}
      </button>
      {Boolean(canPin) && (
        <button
          type="button"
          role="menuitem"
          data-action="chat-setting"
          data-value="pinned"
          data-local-action="1"
          onClick={() => {
            actions.TogglePinned({ chatId });
          }}
        >
          {pinned ? "Unpin chat" : "Pin chat"}
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        data-action="chat-setting"
        data-value="muted"
        data-local-action="1"
        onClick={() => {
          actions.ToggleMuted({ chatId });
        }}
      >
        {muted ? "Unmute" : "Mute"}
      </button>
      {Boolean(canCopyLink) && (
        <button
          type="button"
          role="menuitem"
          data-action="copy-chat-link"
          data-value={chatId}
          data-local-action="1"
          onClick={() => {
            actions.CopyLink({ chatId });
          }}
        >
          Copy link
        </button>
      )}
      <button
        type="button"
        role="menuitem"
        data-action="open-chat-notifications"
        data-value={chatId}
      >
        {"Notifications…"}
      </button>
      <button
        type="button"
        role="menuitem"
        data-action="chat-setting"
        data-value="archived"
        data-local-action="1"
        onClick={() => {
          actions.ToggleArchived({ chatId });
        }}
      >
        {archived ? "Unarchive chat" : "Archive chat"}
      </button>
    </div>
  );
});

// ---------------------------------------------------------------------------
// ReactionPickerDialog
// ---------------------------------------------------------------------------

const ReactionMsg = messages({
  Choose: { emoji: Schema.String },
  Input: { value: Schema.String },
  Submit: {},
  Close: {},
});

export const ReactionEvents = messages({
  Select: { messageId: Schema.String, emoji: Schema.String },
  Close: {},
});

const WorkspaceReactionPickerDialogInput = Schema.Struct({
  messageId: Schema.String,
  emojis: Schema.Array(Schema.String),
  accountId: Schema.optionalKey(Schema.String),
});
const WorkspaceReactionPickerDialogState = Schema.String;
export const ReactionPickerDialog = component<
  {
    identity: string;
    data: typeof WorkspaceReactionPickerDialogInput.Type;
    actions: Actions<typeof ReactionEvents.Type>;
  },
  { state: typeof WorkspaceReactionPickerDialogState.Type },
  typeof ReactionMsg.Type
>(
  {
    identity: (input) => input.identity,
    init: () => ({ state: "" }),
    update: (current, msg) =>
      ReactionMsg.match(msg, {
        Choose: ({ emoji }) => ({
          model: current,
          commands: [
            {
              key: "Select",
              policy: "queue" as const,
              effect: Effect.sync(() =>
                current.props.actions.Select({ messageId: current.props.data.messageId, emoji }),
              ),
            },
          ],
        }),
        Input: ({ value }) => ({ model: { ...current, state: value } }),
        Submit: () => {
          const trimmed = current.state.trim();
          return trimmed
            ? {
                model: current,
                commands: [
                  {
                    key: "Select",
                    policy: "queue" as const,
                    effect: Effect.sync(() =>
                      current.props.actions.Select({
                        messageId: current.props.data.messageId,
                        emoji: trimmed,
                      }),
                    ),
                  },
                ],
              }
            : { model: current };
        },
        Close: () => ({
          model: current,
          commands: [
            {
              key: "Close",
              policy: "queue" as const,
              effect: Effect.sync(() => current.props.actions.Close()),
            },
          ],
        }),
      }),
  },
  view(({ props: { data: input }, state: custom }, dispatch) => (
    <dialog
      class="pref-dialog action-dialog reaction-dialog"
      aria-label="Choose reaction"
      onCancel={(event) => {
        event.preventDefault();
        dispatch(ReactionMsg.create.Close());
      }}
    >
      <form
        data-form="choose-reaction"
        data-local-form="1"
        onSubmit={(event) => {
          event.preventDefault();
          dispatch(ReactionMsg.create.Submit());
        }}
      >
        <header>
          <h2>Choose reaction</h2>
          <button
            type="button"
            class="tool"
            data-action="close-reactions"
            data-local-action="1"
            aria-label="Close"
            title="Close"
            onClick={() => {
              dispatch(ReactionMsg.create.Close());
            }}
          >
            {icon("x")}
          </button>
        </header>
        <div class="expression-assets reaction-grid">
          {list(input.emojis, (emoji) => {
            const customUrl = rocketCustomEmojiUrl(input.accountId, emoji);
            return (
              <button
                type="button"
                data-action="reaction"
                data-value={JSON.stringify([input.messageId, emoji])}
                data-local-action="1"
                title={emoji}
                onClick={() => {
                  dispatch(ReactionMsg.create.Choose({ emoji }));
                }}
              >
                {customUrl ? (
                  <img
                    class="reaction-custom-emoji"
                    src={customUrl}
                    alt={emoji}
                    loading="lazy"
                    decoding="async"
                  />
                ) : (
                  emoji
                )}
              </button>
            );
          })}
        </div>
        <div class="reaction-custom-row">
          <input
            name="reaction"
            aria-label="Custom emoji"
            placeholder="Custom emoji…"
            required={true}
            maxlength={64}
            value={custom}
            onInput={(event) => {
              const { value } = event.currentTarget;
              dispatch(ReactionMsg.create.Input({ value }));
            }}
          />
          <button type="submit" class="reaction-submit">
            React
          </button>
        </div>
      </form>
    </dialog>
  )),
);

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

const ForwardMsg = messages({
  SelectTarget: { chatId: Schema.String },
  PickAndSubmit: { chatId: Schema.String },
  UpdateQuery: { query: Schema.String },
  SetScope: { scope: Schema.Literals(["folder", "all"]) },
  Submit: {},
  Cancel: {},
});

export const ForwardEvents = messages({
  Submit: { targetChatId: Schema.String },
  Cancel: {},
});

function forwardChatSubtitle(chat: Schema.Schema.Type<typeof ForwardChatItem>, isCurrent: boolean) {
  const cleanSummary = (chat.summary ?? "")
    .replace(/^\[\s*\]\(https?:\/\/[^\s)]+\)\s*/i, "")
    .trim();
  const base = cleanSummary || (chat.username ? "@" + chat.username : "") || chat.type || "";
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

const WorkspaceForwardDialogInput = Schema.Struct({
  mode: Schema.Literals(["forward", "choose-chat"]),
  chats: Schema.Array(ForwardChatItem),
  folderName: Schema.optionalKey(Schema.String),
  activeChatId: Schema.optionalKey(Schema.String),
});
const WorkspaceForwardDialogState = ForwardModel;
export const ForwardDialog = component<
  {
    identity: string;
    data: typeof WorkspaceForwardDialogInput.Type;
    actions: Actions<typeof ForwardEvents.Type>;
  },
  { state: typeof WorkspaceForwardDialogState.Type },
  typeof ForwardMsg.Type
>(
  {
    identity: (input) => input.identity,
    init: () => ({ state: { selectedTarget: "", query: "", scope: "folder" as const } }),
    update: (current, msg) =>
      ForwardMsg.match(msg, {
        SelectTarget: ({ chatId }) => ({
          model: { ...current, state: { ...current.state, selectedTarget: chatId } },
        }),
        PickAndSubmit: ({ chatId }) => ({
          model: { ...current, state: { ...current.state, selectedTarget: chatId } },
          commands: [
            {
              key: "Submit",
              policy: "queue" as const,
              effect: Effect.sync(() => current.props.actions.Submit({ targetChatId: chatId })),
            },
          ],
        }),
        UpdateQuery: ({ query }) => ({ model: { ...current, state: { ...current.state, query } } }),
        SetScope: ({ scope }) => ({ model: { ...current, state: { ...current.state, scope } } }),
        Submit: () => {
          if (current.state.selectedTarget) {
            return {
              model: current,
              commands: [
                {
                  key: "Submit",
                  policy: "queue" as const,
                  effect: Effect.sync(() =>
                    current.props.actions.Submit({ targetChatId: current.state.selectedTarget }),
                  ),
                },
              ],
            };
          }
          const hasFolderScope =
            Boolean(current.props.data.folderName) &&
            current.props.data.chats.some((chat) => chat.inFolder);
          const visible = filterForwardChats(
            current.props.data.chats,
            current.state.query,
            current.state.scope,
            hasFolderScope,
          );
          if (current.state.query.trim() && visible.length === 1) {
            return {
              model: { ...current, state: { ...current.state, selectedTarget: visible[0]!.id } },
              commands: [
                {
                  key: "Submit",
                  policy: "queue" as const,
                  effect: Effect.sync(() =>
                    current.props.actions.Submit({ targetChatId: visible[0]!.id }),
                  ),
                },
              ],
            };
          }
          return { model: current };
        },
        Cancel: () => ({
          model: current,
          commands: [
            {
              key: "Cancel",
              policy: "queue" as const,
              effect: Effect.sync(() => current.props.actions.Cancel()),
            },
          ],
        }),
      }),
  },
  view(({ props: { data: input }, state: model }, dispatch) => {
    const isChoose = input.mode === "choose-chat";
    const hasFolderScope = Boolean(input.folderName) && input.chats.some((chat) => chat.inFolder);
    const visible = filterForwardChats(input.chats, model.query, model.scope, hasFolderScope);
    const selectedChat = input.chats.find((chat) => chat.id === model.selectedTarget);
    const canSubmit =
      Boolean(model.selectedTarget) || (Boolean(model.query.trim()) && visible.length === 1);
    return (
      <dialog
        class="pref-dialog action-dialog forward-dialog"
        aria-label={isChoose ? "Choose chat" : "Forward message"}
        onCancel={(event) => {
          event.preventDefault();
          dispatch(ForwardMsg.create.Cancel());
        }}
      >
        <form
          data-form="forward"
          data-local-form="1"
          onSubmit={(event) => {
            event.preventDefault();
            dispatch(ForwardMsg.create.Submit());
          }}
        >
          <header>
            <h2>{isChoose ? "Choose chat" : "Forward message"}</h2>
            <button
              type="button"
              class="tool"
              data-action="action-dismiss"
              data-local-action="1"
              aria-label="Close"
              onClick={() => {
                dispatch(ForwardMsg.create.Cancel());
              }}
            >
              {icon("x")}
            </button>
          </header>
          <div class="forward-controls">
            <label class="inbox-search forward-search">
              {icon("search")}
              <input
                type="search"
                name="query"
                autocomplete="off"
                aria-label="Search chats"
                placeholder="Search chats…"
                value={model.query}
                onInput={(event) => {
                  const { value } = event.currentTarget;
                  dispatch(ForwardMsg.create.UpdateQuery({ query: value }));
                }}
              />
              {model.query.length > 0 && (
                <button
                  type="button"
                  class="search-clear"
                  aria-label="Clear chat search"
                  onClick={() => {
                    dispatch(ForwardMsg.create.UpdateQuery({ query: "" }));
                  }}
                >
                  {icon("x")}
                </button>
              )}
            </label>
            {hasFolderScope && (
              <div class="forward-scope-tabs" role="group" aria-label="Chat scope">
                <button
                  type="button"
                  aria-pressed={String(model.scope === "folder")}
                  onClick={() => {
                    dispatch(ForwardMsg.create.SetScope({ scope: "folder" }));
                  }}
                >
                  {input.folderName!}
                </button>
                <button
                  type="button"
                  aria-pressed={String(model.scope === "all")}
                  onClick={() => {
                    dispatch(ForwardMsg.create.SetScope({ scope: "all" }));
                  }}
                >
                  All chats
                </button>
              </div>
            )}
          </div>
          <div class="forward-chat-list" role="listbox" aria-label="Chats">
            {list(
              visible,
              (chat) => chat.id,
              (chat) => {
                const isSelected = model.selectedTarget === chat.id;
                const isCurrent = input.activeChatId === chat.id;
                const subtitle = forwardChatSubtitle(chat, isCurrent);
                const tone = Array.from(chat.name).reduce((n, v) => n + v.charCodeAt(0), 0) % 4;
                return (
                  <button
                    type="button"
                    class={"forward-chat-row" + (isSelected ? " selected" : "")}
                    role="option"
                    aria-selected={String(isSelected)}
                    data-forward-chat={chat.id}
                    onClick={() => {
                      dispatch(ForwardMsg.create.SelectTarget({ chatId: chat.id }));
                    }}
                    onDblClick={() => {
                      dispatch(ForwardMsg.create.PickAndSubmit({ chatId: chat.id }));
                    }}
                  >
                    <span class={"room-identity tone" + tone}>
                      <span>{initials(chat.name)}</span>
                      {telegramAvatar(chat.avatar)}
                      {chat.pinned && (
                        <span class="pin-mark" title="Pinned" aria-hidden="true">
                          {icon("pin")}
                        </span>
                      )}
                      {chat.source && (
                        <span
                          class={
                            "source-mark " + (chat.source === "Telegram" ? "telegram" : "rocket")
                          }
                        >
                          {icon(brand(chat.source))}
                        </span>
                      )}
                    </span>
                    <span class="forward-chat-meta">
                      <strong>{chat.name}</strong>
                      {subtitle && <small>{subtitle}</small>}
                    </span>
                    <span
                      class={"forward-chat-check" + (isSelected ? " checked" : "")}
                      aria-hidden="true"
                    >
                      {isSelected && icon("check")}
                    </span>
                  </button>
                );
              },
            )}
            {!visible.length && (
              <p class="forward-empty">
                {model.query.trim() ? "No matching chats" : "No available chats"}
              </p>
            )}
          </div>
          <footer>
            {selectedChat && (
              <span class="forward-selected-summary">{"To: " + selectedChat.name}</span>
            )}
            <button
              type="button"
              data-action="action-dismiss"
              data-local-action="1"
              onClick={() => {
                dispatch(ForwardMsg.create.Cancel());
              }}
            >
              Cancel
            </button>
            <button disabled={!canSubmit} type="submit">
              {isChoose ? "Choose" : "Forward"}
            </button>
          </footer>
        </form>
      </dialog>
    );
  }),
);

// ---------------------------------------------------------------------------
// CreateRoomDialog
// ---------------------------------------------------------------------------

const CreateRoomModel = Schema.Struct({
  accountId: Schema.String,
  roomName: Schema.String,
  roomType: Schema.Literals(["c", "p"]),
  members: Schema.String,
});

const CreateRoomMsg = messages({
  SetAccount: { accountId: Schema.String },
  SetName: { roomName: Schema.String },
  SetType: { roomType: Schema.Literals(["c", "p"]) },
  SetMembers: { members: Schema.String },
  Submit: {},
  Cancel: {},
});

export const CreateRoomEvents = messages({
  Create: {
    accountId: Schema.String,
    name: Schema.String,
    type: Schema.Literals(["c", "p"]),
    members: Schema.Array(Schema.String),
  },
  Cancel: {},
});

const WorkspaceCreateRoomDialogInput = Schema.Struct({
  accounts: Schema.Array(
    Schema.Struct({ id: Schema.String, name: Schema.String, url: Schema.String }),
  ),
  initialAccountId: Schema.String,
  busy: Schema.Boolean,
  error: Schema.String,
});
const WorkspaceCreateRoomDialogState = CreateRoomModel;
export const CreateRoomDialog = component<
  {
    identity: string;
    data: typeof WorkspaceCreateRoomDialogInput.Type;
    actions: Actions<typeof CreateRoomEvents.Type>;
  },
  { state: typeof WorkspaceCreateRoomDialogState.Type },
  typeof CreateRoomMsg.Type
>(
  {
    identity: (input) => input.identity,
    init: ({ data: props }) => ({
      state: {
        accountId: props.initialAccountId,
        roomName: "",
        roomType: "c" as const,
        members: "",
      },
    }),
    update: (current, msg) =>
      CreateRoomMsg.match(msg, {
        SetAccount: ({ accountId }) => ({
          model: { ...current, state: { ...current.state, accountId } },
        }),
        SetName: ({ roomName }) => ({
          model: { ...current, state: { ...current.state, roomName } },
        }),
        SetType: ({ roomType }) => ({
          model: { ...current, state: { ...current.state, roomType } },
        }),
        SetMembers: ({ members }) => ({
          model: { ...current, state: { ...current.state, members } },
        }),
        Submit: () => {
          const name = current.state.roomName.trim();
          if (!name || current.props.data.busy) return { model: current };
          return {
            model: current,
            commands: [
              {
                key: "Create",
                policy: "queue" as const,
                effect: Effect.sync(() =>
                  current.props.actions.Create({
                    accountId: current.state.accountId || current.props.data.initialAccountId,
                    name,
                    type: current.state.roomType,
                    members: current.state.members
                      .split(",")
                      .map((s) => s.trim())
                      .filter(Boolean),
                  }),
                ),
              },
            ],
          };
        },
        Cancel: () => ({
          model: current,
          commands: [
            {
              key: "Cancel",
              policy: "queue" as const,
              effect: Effect.sync(() => current.props.actions.Cancel()),
            },
          ],
        }),
      }),
  },
  view(({ props: { data: input }, state: model }, dispatch) => {
    const { accounts, busy, error } = input;
    return (
      <dialog
        class="folder-dialog room-dialog"
        aria-label="Create room"
        onCancel={(event) => {
          event.preventDefault();
          dispatch(CreateRoomMsg.create.Cancel());
        }}
      >
        <form
          data-form="create-room"
          data-local-form="1"
          onSubmit={(event) => {
            event.preventDefault();
            dispatch(CreateRoomMsg.create.Submit());
          }}
        >
          <header>
            <h2>Create room</h2>
            <button
              type="button"
              class="tool"
              data-action="action-dismiss"
              data-local-action="1"
              aria-label="Close"
              onClick={() => {
                dispatch(CreateRoomMsg.create.Cancel());
              }}
            >
              {icon("x")}
            </button>
          </header>
          <div class="folder-body">
            {accounts.length > 1 && (
              <label>
                Account
                <select
                  name="accountId"
                  value={model.accountId}
                  onChange={(event) => {
                    const { value } = event.currentTarget;
                    dispatch(CreateRoomMsg.create.SetAccount({ accountId: value }));
                  }}
                >
                  {list(
                    accounts,
                    (a) => a.id,
                    (a) => (
                      <option value={a.id}>{a.name + " · " + a.url}</option>
                    ),
                  )}
                </select>
              </label>
            )}
            <label>
              Name
              <input
                name="roomName"
                required={true}
                value={model.roomName}
                onInput={(event) => {
                  const { value } = event.currentTarget;
                  dispatch(CreateRoomMsg.create.SetName({ roomName: value }));
                }}
              />
            </label>
            <label>
              Visibility
              <select
                name="type"
                value={model.roomType}
                onChange={(event) => {
                  const { value } = event.currentTarget;
                  dispatch(CreateRoomMsg.create.SetType({ roomType: value === "p" ? "p" : "c" }));
                }}
              >
                <option value="c">Public channel</option>
                <option value="p">Private group</option>
              </select>
            </label>
            <label>
              Members
              <input
                name="members"
                placeholder="Usernames, separated by commas"
                value={model.members}
                onInput={(event) => {
                  const { value } = event.currentTarget;
                  dispatch(CreateRoomMsg.create.SetMembers({ members: value }));
                }}
              />
            </label>
            {error && <p role="alert">{error}</p>}
          </div>
          <footer>
            <button
              type="button"
              data-action="action-dismiss"
              data-local-action="1"
              onClick={() => {
                dispatch(CreateRoomMsg.create.Cancel());
              }}
            >
              Cancel
            </button>
            <button disabled={busy || !model.roomName.trim()} class="folder-primary" type="submit">
              {busy ? "Creating…" : "Create"}
            </button>
          </footer>
        </form>
      </dialog>
    );
  }),
);
