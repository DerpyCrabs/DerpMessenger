import { domMount, list, component, byKey, view } from "effectweb";
import { icon } from "../ui/controls";
import HistoryIcon from "../ui/icons/history.svg?url";
import UsersIcon from "../ui/icons/users.svg?url";
import ShieldIcon from "../ui/icons/shield.svg?url";
import ArrowLeftIcon from "../ui/icons/arrow-left.svg?url";
import ChevronRightIcon from "../ui/icons/chevron-right.svg?url";
import LinkIcon from "../ui/icons/link.svg?url";
import UserPlusIcon from "../ui/icons/user-plus.svg?url";

import {
  expandedRestrictions,
  permissionKeys,
  permissionLabels,
} from "../../telegram/src/ui/groups/participantEditor";
import type { ChatRestrictions } from "../../telegram/src/telegram/chatManagement";
import { createParticipantsDialog } from "./ParticipantsDialog";
import type { ChatParticipantFilter } from "../../telegram/src/telegram/chatManagement";
import type { EffectMessagingClient } from "./group-api";
import type {
  ChatManagementSettings,
  ChatSettingChange,
} from "../../telegram/src/telegram/chatManagement";
import type { TelegramPeer, TelegramDialog } from "../../telegram/src/telegram/types";

import { Effect, Queue, Stream } from "effect";
import { activateFocusScope } from "../../telegram/src/ui/shared/focusScope";
import {
  panelClass,
  panelHeaderClass,
  panelCloseButtonClass,
  openPanelCommand,
  ClientProps,
  type ClientContext,
} from "./context";
type Setting = ChatSettingChange["kind"];
interface Props {
  api: EffectMessagingClient;
  dialog: TelegramDialog;
  online: boolean;
  dialogs: TelegramDialog[];
  close: () => void;
  links: () => void;
  requests: () => void;
  changed: (change: ChatSettingChange) => void;
  initialSetting?: Setting | undefined;
  upgraded: (peer: TelegramPeer, setting: Setting) => void;
}
interface State {
  participants: ChatParticipantFilter | undefined;
  log: boolean;
  upgradeFor: Setting | undefined;
  settings: ChatManagementSettings | undefined;
  editing: Setting | undefined;
  value: string;
  publicChat: boolean;
  restrictions: ChatRestrictions;
  loading: boolean;
  busy: boolean;
  error: string;
}
type Message =
  | { type: "Log"; open: boolean }
  | { type: "Upgrade" }
  | { type: "Upgraded"; peer: TelegramPeer; setting: Setting }
  | { type: "Participants"; filter: ChatParticipantFilter | undefined }
  | { type: "Permission"; key: keyof ChatRestrictions; allowed: boolean }
  | { type: "Load" }
  | { type: "Loaded"; settings: ChatManagementSettings }
  | { type: "Edit"; kind: Setting }
  | { type: "Back" }
  | { type: "Value"; value: string }
  | { type: "Public"; value: boolean }
  | { type: "Save" }
  | { type: "Saved"; change: ChatSettingChange }
  | { type: "Failed"; error: string };
const names: Record<Setting, string> = {
  defaultRestrictions: "Permissions",
  title: "Name",
  about: "Description",
  username: "Chat type",
  forum: "Topics",
  slowModeSeconds: "Slow mode",
  hiddenHistory: "History for new members",
  protectedContent: "Content protection",
};
const durations: Record<string, string> = {
  0: "Off",
  10: "10 seconds",
  30: "30 seconds",
  60: "1 minute",
  300: "5 minutes",
  900: "15 minutes",
  3600: "1 hour",
};
function changeFor(
  kind: Setting,
  value: string,
  publicChat: boolean,
  restrictions: ChatRestrictions,
): ChatSettingChange {
  if (kind === "defaultRestrictions") return { kind, value: restrictions };
  if (kind === "title" || kind === "about" || kind === "username")
    return { kind, value: kind === "username" && !publicChat ? "" : value.trim() };
  if (kind === "slowModeSeconds") return { kind, value: Number(value) };
  return { kind, value: value === "true" };
}
export function createChatManagementDialog(ctx: ClientContext) {
  const Participants = createParticipantsDialog(ctx);
  const api = ctx.api;
  const propsFor = (p: ClientProps): Props => ({
    api,
    dialog: p.snapshot.dialogs.find((d) => d.peer.id === p.peerId)!,
    dialogs: p.snapshot.dialogs,
    online: p.snapshot.online,
    close: () => ctx.openPanel(""),
    links: () => ctx.openPanel("management/invite-links"),
    requests: () => ctx.openPanel("management/join-requests"),
    changed: (change) => {
      if (change.kind === "forum") {
        ctx.openPanel("");
        ctx.selectPeer(p.peerId);
      }
    },
    upgraded: (peer, setting) => {
      ctx.selectPeer(peer.id);
      ctx.openPanel("management:" + setting);
    },
    ...(p.panel.startsWith("management:") ? { initialSetting: p.panel.slice(11) as Setting } : {}),
  });
  const focusDialog = domMount((root: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => activateFocusScope({ root, close: () => ctx.openPanel(""), modal: true })),
      (release) => Effect.sync(release),
    ).pipe(Effect.as(undefined)),
  );
  const initial: () => State = () => ({
    settings: undefined,
    log: false,
    upgradeFor: undefined,
    participants: undefined,
    editing: undefined,
    value: "",
    publicChat: false,
    restrictions: {},
    loading: false,
    busy: false,
    error: "",
  });

  return component<{ identity: string; data: ClientProps }, { state: State }, Message>(
    {
      identity: (input) => input.identity,
      init: () => ({ state: initial() }),
      subscriptions: ({ props: { data: props } }) =>
        byKey(
          props.snapshot.online
            ? [
                {
                  key: ["Chat management updates", props.peerId],
                  stream: Stream.callback<Message>((queue) =>
                    Effect.gen(function* () {
                      const load = () => {
                        Queue.offerUnsafe(queue, { type: "Load" });
                      };
                      const release = yield* api.subscribeResources((event) => {
                        if (event.peerId === props.peerId && event.kind === "chat-management")
                          load();
                      });
                      yield* Effect.addFinalizer(() => release);
                      window.addEventListener("focus", load);
                      yield* Effect.addFinalizer(() =>
                        Effect.sync(() => window.removeEventListener("focus", load)),
                      );
                      load();
                    }).pipe(Effect.orDie),
                  ),
                },
              ]
            : [],
        ),
      update: (current, message) => {
        const model = { ...current.state, props: propsFor(current.props.data) };
        const peer = model.props.dialog.peer;
        switch (message.type) {
          case "Permission":
            return {
              model: {
                ...current,
                state: {
                  ...current.state,
                  restrictions: { ...model.restrictions, [message.key]: !message.allowed },
                },
              },
            };
          case "Log":
            return {
              model: current,
              commands: [openPanelCommand(ctx, message.open ? "admin-log" : "management")],
            };
          case "Participants":
            return {
              model: current,
              commands: [
                openPanelCommand(
                  ctx,
                  message.filter ? "participants:" + message.filter : "management",
                ),
              ],
            };
          case "Load":
            return !model.props.online
              ? { model: current }
              : {
                  model: { ...current, state: { ...current.state, loading: true, error: "" } },
                  commands: [
                    {
                      key: "management" + "/" + peer.id,
                      policy: "replace" as const,
                      effect: model.props.api.getChatManagement(peer).pipe(
                        Effect.match({
                          onSuccess: (settings): Message => ({ type: "Loaded", settings }),
                          onFailure: (error): Message => ({
                            type: "Failed",
                            error: error.message,
                          }),
                        }),
                      ),
                    },
                  ],
                };
          case "Loaded": {
            const editing = !model.settings ? model.props.initialSetting : model.editing;
            return {
              model: {
                ...current,
                state: { ...current.state, loading: false, settings: message.settings, editing },
              },
            };
          }
          case "Upgrade": {
            if (!model.upgradeFor || model.busy || !model.props.online) return { model: current };
            const setting = model.upgradeFor;
            return {
              model: { ...current, state: { ...current.state, busy: true, error: "" } },
              commands: [
                {
                  key: "upgrade" + "/" + peer.id,
                  policy: "parallel" as const,
                  effect: model.props.api.upgradeChat(peer).pipe(
                    Effect.match({
                      onSuccess: (peer): Message => ({ type: "Upgraded", peer, setting }),
                      onFailure: (error): Message => ({ type: "Failed", error: error.message }),
                    }),
                  ),
                },
              ],
            };
          }
          case "Upgraded":
            return {
              model: { ...current, state: { ...current.state, busy: false } },
              commands: [
                {
                  key: "upgraded" + "/" + peer.id,
                  policy: "parallel" as const,
                  effect: Effect.sync(() =>
                    model.props.upgraded(message.peer, message.setting),
                  ).pipe(Effect.as({ type: "Back" } as Message)),
                },
              ],
            };

          case "Edit":
            if (
              peer.kind === "group" &&
              ["username", "forum", "slowModeSeconds", "hiddenHistory"].includes(message.kind)
            )
              return {
                model: {
                  ...current,
                  state: { ...current.state, upgradeFor: message.kind, error: "" },
                },
              };
            return !model.settings
              ? { model: current }
              : {
                  model: {
                    ...current,
                    state: {
                      ...current.state,
                      editing: message.kind,
                      restrictions: expandedRestrictions(model.settings.defaultRestrictions ?? {}),
                      value:
                        message.kind === "defaultRestrictions"
                          ? ""
                          : String(model.settings[message.kind]),
                      publicChat: Boolean(model.settings.username),
                      error: "",
                    },
                  },
                };
          case "Back":
            return model.busy
              ? { model: current }
              : {
                  model: {
                    ...current,
                    state: {
                      ...current.state,
                      editing: undefined,
                      upgradeFor: undefined,
                      error: "",
                    },
                  },
                };
          case "Value":
            return { model: { ...current, state: { ...current.state, value: message.value } } };
          case "Public":
            return {
              model: { ...current, state: { ...current.state, publicChat: message.value } },
            };
          case "Failed":
            return {
              model: {
                ...current,
                state: { ...current.state, loading: false, busy: false, error: message.error },
              },
            };
          case "Save": {
            if (!model.editing || model.busy || !model.props.online) return { model: current };
            const change = changeFor(
              model.editing,
              model.value,
              model.publicChat,
              model.restrictions,
            );
            return {
              model: { ...current, state: { ...current.state, busy: true, error: "" } },
              commands: [
                {
                  key: "setting" + "/" + peer.id,
                  policy: "parallel" as const,
                  effect: model.props.api.setChatSetting(peer, change).pipe(
                    Effect.match({
                      onSuccess: (): Message => ({ type: "Saved", change }),
                      onFailure: (error): Message => ({ type: "Failed", error: error.message }),
                    }),
                  ),
                },
              ],
            };
          }
          case "Saved":
            return {
              model: { ...current, state: { ...current.state, editing: undefined, busy: false } },
              commands: [
                {
                  key: "setting-saved" + "/" + peer.id,
                  policy: "replace" as const,
                  effect: Effect.sync(() => model.props.changed(message.change)).pipe(
                    Effect.as({ type: "Load" } as Message),
                  ),
                },
              ],
            };
        }
      },
    },
    view(({ props: { data: input }, state }, dispatch) => {
      const model = { ...state, props: propsFor(input) };
      const props = model.props;
      const settings = model.settings;
      const editing = model.editing;
      if (model.upgradeFor)
        return (
          <div class="telegram-management-overlay" use={focusDialog}>
            <section
              class={panelClass}
              role="dialog"
              aria-modal="true"
              aria-label="Enable advanced group settings?"
            >
              <header class={panelHeaderClass}>
                {undefined}
                <strong>Enable advanced group settings?</strong>
                <button
                  class={panelCloseButtonClass}
                  aria-label="Close dialog"
                  onClick={() => {
                    if (!model.busy) dispatch({ type: "Back" });
                  }}
                >
                  {icon("x")}
                </button>
              </header>
              <div class="chat-management-body">
                <p class="management-help">
                  {"To change "}
                  {names[model.upgradeFor].toLowerCase()}
                  {
                    ", Telegram needs to upgrade this group to a supergroup. Members and messages are kept. This upgrade cannot be undone."
                  }
                </p>
                {model.error ? (
                  <p role="alert" class="text-sm text-red-400">
                    {model.error}
                  </p>
                ) : null}
                <div class="folder-footer">
                  <button
                    class="secondary-button"
                    disabled={model.busy}
                    onClick={() => {
                      dispatch({ type: "Back" });
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    class="primary-button"
                    disabled={model.busy || !props.online}
                    onClick={() => {
                      dispatch({ type: "Upgrade" });
                    }}
                  >
                    {model.busy ? "Upgrading…" : "Continue"}
                  </button>
                </div>
              </div>
              {undefined}
            </section>
          </div>
        );
      if (input.panel.startsWith("participants:") && settings) {
        const filter = input.panel.slice(13) as ChatParticipantFilter;
        return (
          <Participants identity={input.peerId + filter} data={{ ...input, settings, filter }} />
        );
      }
      const rows = settings
        ? [
            ...(!settings.broadcast && settings.rights.restrictMembers
              ? [{ id: "defaultRestrictions" as const, value: "What members can do" }]
              : []),
            ...(settings.rights.changeInfo
              ? [
                  { id: "title" as const, value: settings.title },
                  { id: "about" as const, value: settings.about || "Add a description" },
                ]
              : []),
            ...(settings.rights.changeType
              ? [
                  {
                    id: "username" as const,
                    value: settings.username ? `Public · t.me/${settings.username}` : "Private",
                  },
                ]
              : []),
            ...(!settings.broadcast &&
            (props.dialog.peer.kind === "channel" || settings.rights.changeType) &&
            settings.rights.manageTopics
              ? [{ id: "forum" as const, value: settings.forum ? "Enabled" : "Disabled" }]
              : []),
            ...(!settings.broadcast &&
            (props.dialog.peer.kind === "channel" || settings.rights.changeType) &&
            settings.rights.restrictMembers
              ? [
                  {
                    id: "slowModeSeconds" as const,
                    value:
                      durations[String(settings.slowModeSeconds)] ??
                      `${settings.slowModeSeconds} seconds`,
                  },
                ]
              : []),
            ...(!settings.broadcast &&
            !settings.forum &&
            !settings.username &&
            settings.rights.changeType
              ? [
                  {
                    id: "hiddenHistory" as const,
                    value: settings.hiddenHistory ? "Hidden" : "Visible",
                  },
                ]
              : []),
            ...(settings.rights.changeType
              ? [
                  {
                    id: "protectedContent" as const,
                    value: settings.protectedContent ? "Enabled" : "Disabled",
                  },
                ]
              : []),
          ]
        : [];
      return (
        <div class="telegram-management-overlay" use={focusDialog}>
          <section
            class={panelClass}
            role="dialog"
            aria-modal="true"
            aria-label={
              editing ? names[editing] : settings?.broadcast ? "Manage channel" : "Manage group"
            }
          >
            <header class={panelHeaderClass}>
              {editing ? (
                <button
                  class="icon-button"
                  aria-label="Back"
                  disabled={model.busy}
                  onClick={() => {
                    dispatch({ type: "Back" });
                  }}
                >
                  <img alt="" aria-hidden="true" src={ArrowLeftIcon} width={20} height={20} />
                </button>
              ) : undefined}
              <strong>
                {editing ? names[editing] : settings?.broadcast ? "Manage channel" : "Manage group"}
              </strong>
              <button
                class={panelCloseButtonClass}
                aria-label="Close dialog"
                onClick={() => {
                  if (!model.busy) props.close();
                }}
              >
                {icon("x")}
              </button>
            </header>
            <div class="chat-management-body scroll-area">
              {!editing ? (
                [
                  list(
                    rows,
                    (row) => row.id,
                    (row) => (
                      <button
                        class="chat-management-row"
                        data-setting={row.id}
                        onClick={() => {
                          dispatch({ type: "Edit", kind: row.id });
                        }}
                      >
                        <span>
                          <strong>{names[row.id]}</strong>
                          <small>{row.value}</small>
                        </span>
                        <img
                          alt=""
                          aria-hidden="true"
                          src={ChevronRightIcon}
                          width={18}
                          height={18}
                        />
                      </button>
                    ),
                  ),
                  settings ? (
                    <div class="chat-management-section">
                      <button
                        class="folder-main"
                        aria-label="Members"
                        onClick={() => {
                          dispatch({ type: "Participants", filter: "members" });
                        }}
                      >
                        <img alt="" aria-hidden="true" src={UsersIcon} width={20} height={20} />
                        <span>Members</span>
                        <img
                          alt=""
                          aria-hidden="true"
                          src={ChevronRightIcon}
                          width={18}
                          height={18}
                        />
                      </button>
                      <button
                        class="folder-main"
                        onClick={() => {
                          dispatch({ type: "Participants", filter: "admins" });
                        }}
                      >
                        <img alt="" aria-hidden="true" src={ShieldIcon} width={20} height={20} />
                        <span>Administrators</span>
                        <img
                          alt=""
                          aria-hidden="true"
                          src={ChevronRightIcon}
                          width={18}
                          height={18}
                        />
                      </button>
                      {settings.rights.restrictMembers && props.dialog.peer.kind === "channel" ? (
                        <button
                          class="folder-main"
                          onClick={() => {
                            dispatch({ type: "Participants", filter: "restricted" });
                          }}
                        >
                          <img alt="" aria-hidden="true" src={ShieldIcon} width={20} height={20} />
                          <span>Restricted users</span>
                          <img
                            alt=""
                            aria-hidden="true"
                            src={ChevronRightIcon}
                            width={18}
                            height={18}
                          />
                        </button>
                      ) : null}
                    </div>
                  ) : null,
                  settings?.rights.viewLog ? (
                    <button
                      class="folder-main"
                      onClick={() => {
                        dispatch({ type: "Log", open: true });
                      }}
                    >
                      <img alt="" aria-hidden="true" src={HistoryIcon} width={20} height={20} />
                      <span>Recent actions</span>
                      <img
                        alt=""
                        aria-hidden="true"
                        src={ChevronRightIcon}
                        width={18}
                        height={18}
                      />
                    </button>
                  ) : null,
                  settings?.rights.manageInvites ? (
                    <div class="chat-management-section">
                      <button
                        class="folder-main"
                        onClick={() => {
                          props.links();
                        }}
                      >
                        <img alt="" aria-hidden="true" src={LinkIcon} width={20} height={20} />
                        <span>Invitation links</span>
                        <img
                          alt=""
                          aria-hidden="true"
                          src={ChevronRightIcon}
                          width={18}
                          height={18}
                        />
                      </button>
                      <button
                        class="folder-main"
                        onClick={() => {
                          props.requests();
                        }}
                      >
                        <img alt="" aria-hidden="true" src={UserPlusIcon} width={20} height={20} />
                        <span>Join requests</span>
                        <img
                          alt=""
                          aria-hidden="true"
                          src={ChevronRightIcon}
                          width={18}
                          height={18}
                        />
                      </button>
                    </div>
                  ) : null,
                ].flat()
              ) : (
                <form
                  onSubmit={(event) => {
                    event.preventDefault();
                    dispatch({ type: "Save" });
                  }}
                >
                  {editing === "defaultRestrictions" ? (
                    [
                      <p class="management-help">
                        Choose what all members can do. Individual restrictions can limit these
                        permissions further.
                      </p>,
                      list(
                        permissionKeys.filter((key) => settings?.forum || key !== "manageTopics"),
                        (key) => (
                          <label class="participant-permission">
                            <span>{permissionLabels[key]}</span>
                            <input
                              type="checkbox"
                              checked={!model.restrictions[key]}
                              disabled={model.busy}
                              onChange={(event) => {
                                dispatch({
                                  type: "Permission",
                                  key,
                                  allowed: event.currentTarget.checked,
                                });
                              }}
                            />
                          </label>
                        ),
                      ),
                    ].flat()
                  ) : editing === "title" || editing === "about" ? (
                    <label class="create-chat-field">
                      <span>{names[editing]}</span>
                      {editing === "title" ? (
                        <input
                          value={model.value}
                          required={true}
                          maxlength={128}
                          disabled={model.busy}
                          onInput={(event) => {
                            dispatch({ type: "Value", value: event.currentTarget.value });
                          }}
                        />
                      ) : (
                        <textarea
                          rows={4}
                          maxlength={255}
                          value={model.value}
                          disabled={model.busy}
                          onInput={(event) => {
                            dispatch({ type: "Value", value: event.currentTarget.value });
                          }}
                        />
                      )}
                    </label>
                  ) : editing === "username" ? (
                    [
                      <label class="management-choice">
                        <input
                          type="radio"
                          name="chat-type"
                          checked={!model.publicChat}
                          disabled={model.busy}
                          onChange={() => {
                            dispatch({ type: "Public", value: false });
                          }}
                        />
                        <span>
                          Private
                          <small>People can join using an invitation link.</small>
                        </span>
                      </label>,
                      <label class="management-choice">
                        <input
                          type="radio"
                          name="chat-type"
                          checked={model.publicChat}
                          disabled={model.busy}
                          onChange={() => {
                            dispatch({ type: "Public", value: true });
                          }}
                        />
                        <span>
                          Public
                          <small>Anyone can find the chat and open its public link.</small>
                        </span>
                      </label>,
                      model.publicChat ? (
                        <label class="create-chat-field">
                          <span>Public username</span>
                          <input
                            value={model.value}
                            placeholder="username"
                            required={true}
                            minlength={5}
                            maxlength={32}
                            disabled={model.busy}
                            onInput={(event) => {
                              dispatch({
                                type: "Value",
                                value: event.currentTarget.value.replace(/^@/, ""),
                              });
                            }}
                          />
                          <small>
                            {"t.me/"}
                            {model.value || "username"}
                          </small>
                        </label>
                      ) : null,
                    ].flat()
                  ) : editing === "slowModeSeconds" ? (
                    [
                      <p class="text-sm text-muted">
                        Choose how long members must wait between messages.
                      </p>,
                      <label class="create-chat-field">
                        <span>Message interval</span>
                        <select
                          value={model.value}
                          disabled={model.busy}
                          onChange={(event) => {
                            dispatch({ type: "Value", value: event.currentTarget.value });
                          }}
                        >
                          {list(["0", "10", "30", "60", "300", "900", "3600"], (value) => (
                            <option value={value}>{durations[value]}</option>
                          ))}
                        </select>
                      </label>,
                    ].flat()
                  ) : (
                    [
                      <p class="management-help">
                        {editing === "forum"
                          ? "Organize conversations into separate topics. Existing messages remain in General."
                          : editing === "hiddenHistory"
                            ? "Choose whether new members can see messages sent before they joined."
                            : "Restrict forwarding and saving content from this chat."}
                      </p>,
                      list(["false", "true"], (value) => (
                        <label class="management-choice">
                          <input
                            type="radio"
                            name="setting-value"
                            value={value}
                            checked={model.value === value}
                            disabled={model.busy}
                            onChange={() => {
                              dispatch({ type: "Value", value });
                            }}
                          />
                          <span>
                            {editing === "hiddenHistory"
                              ? value === "true"
                                ? "Hidden"
                                : "Visible"
                              : value === "true"
                                ? "Enabled"
                                : "Disabled"}
                          </span>
                        </label>
                      )),
                    ].flat()
                  )}
                  <div class="folder-footer">
                    <button
                      class="secondary-button"
                      type="button"
                      disabled={model.busy}
                      onClick={() => {
                        dispatch({ type: "Back" });
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      class="primary-button"
                      type="submit"
                      disabled={model.busy || !props.online}
                    >
                      {model.busy ? "Saving…" : "Save"}
                    </button>
                  </div>
                </form>
              )}
              {model.loading && !settings ? <p role="status">{"Loading settings…"}</p> : null}
              {model.error ? (
                <p role="alert" class="text-sm text-red-400">
                  {model.error}
                </p>
              ) : null}
              {!props.online ? (
                <p role="status" class="text-sm text-muted">
                  Connect to Telegram to manage this chat.
                </p>
              ) : null}
            </div>
            {undefined}
          </section>
        </div>
      );
    }),
  );
}
