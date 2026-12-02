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
import { Command, Mount, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Queue, Schema, Stream } from "effect";
import { activateFocusScope } from "../../telegram/src/ui/shared/focusScope";
import { panelClass, panelHeaderClass, panelCloseButtonClass } from "./context";
import { ClientProps, type ClientContext } from "./context";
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
const modelSchema = Schema.declare<State>(
  (s): s is State => typeof s === "object" && s !== null && "error" in s,
);
const action = Schema.declare<Message>(
  (s): s is Message => typeof s === "object" && s !== null && "type" in s,
);
const Msg = UiSchema.TaggedEnum({ Action: { event: action } });
const send = (event: Message) => Msg.Action({ event });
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
  const focusDialog = Mount.make("Focus ChatManagementDialog", { args: {} }, (root: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => activateFocusScope({ root, close: () => ctx.openPanel(""), modal: true })),
      (release) => Effect.sync(release),
    ).pipe(Effect.as(Component.noop)),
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
  const Def = Html.component({
    name: "ChatManagementDialog",
    props: ClientProps,
    model: modelSchema,
    message: Msg,
  });
  return Def.make({
    init: () => initial(),
    subscriptions: ({ props }) =>
      props.snapshot.online
        ? [
            Subscription.make("Chat management updates", [props.peerId], ([peerId]) =>
              Stream.callback<typeof Msg.Type>((queue) =>
                Effect.gen(function* () {
                  const load = () => {
                    Queue.offerUnsafe(queue, send({ type: "Load" }));
                  };
                  const release = yield* api.subscribeResources((event) => {
                    if (event.peerId === peerId && event.kind === "chat-management") load();
                  });
                  yield* Effect.addFinalizer(() => release);
                  window.addEventListener("focus", load);
                  yield* Effect.addFinalizer(() =>
                    Effect.sync(() => window.removeEventListener("focus", load)),
                  );
                  load();
                }).pipe(Effect.orDie),
              ),
            ),
          ]
        : [],
    update: {
      Action: ($, { event: message }) => {
        const model = { ...$.model, props: propsFor($.props) };
        const peer = model.props.dialog.peer;
        switch (message.type) {
          case "Permission":
            return $.evolve({
              restrictions: { ...model.restrictions, [message.key]: !message.allowed },
            });
          case "Log":
            ctx.openPanel(message.open ? "admin-log" : "management");
            return $.model;
          case "Participants":
            ctx.openPanel(message.filter ? "participants:" + message.filter : "management");
            return $.model;
          case "Load":
            return !model.props.online
              ? $.model
              : $.evolve({ loading: true, error: "" }).run(
                  Command.make("management" + "/" + peer.id, { args: {}, mode: "switch" }, () =>
                    model.props.api
                      .getChatManagement(peer)
                      .pipe(
                        Effect.match({
                          onSuccess: (settings): Message => ({ type: "Loaded", settings }),
                          onFailure: (error): Message => ({ type: "Failed", error: error.message }),
                        }),
                      )
                      .pipe(Effect.map(send)),
                  ).make({}),
                );
          case "Loaded": {
            const editing = !model.settings ? model.props.initialSetting : model.editing;
            return $.evolve({ loading: false, settings: message.settings, editing });
          }
          case "Upgrade": {
            if (!model.upgradeFor || model.busy || !model.props.online) return $.model;
            const setting = model.upgradeFor;
            return $.evolve({ busy: true, error: "" }).run(
              Command.make("upgrade" + "/" + peer.id, { args: {}, mode: "concurrent" }, () =>
                model.props.api
                  .upgradeChat(peer)
                  .pipe(
                    Effect.match({
                      onSuccess: (peer): Message => ({ type: "Upgraded", peer, setting }),
                      onFailure: (error): Message => ({ type: "Failed", error: error.message }),
                    }),
                  )
                  .pipe(Effect.map(send)),
              ).make({}),
            );
          }
          case "Upgraded":
            return $.evolve({ busy: false }).run(
              Command.make("upgraded" + "/" + peer.id, { args: {}, mode: "concurrent" }, () =>
                Effect.sync(() => model.props.upgraded(message.peer, message.setting))
                  .pipe(Effect.as({ type: "Back" } as Message))
                  .pipe(Effect.map(send)),
              ).make({}),
            );

          case "Edit":
            if (
              peer.kind === "group" &&
              ["username", "forum", "slowModeSeconds", "hiddenHistory"].includes(message.kind)
            )
              return $.evolve({ upgradeFor: message.kind, error: "" });
            return !model.settings
              ? $.model
              : $.evolve({
                  editing: message.kind,
                  restrictions: expandedRestrictions(model.settings.defaultRestrictions ?? {}),
                  value:
                    message.kind === "defaultRestrictions"
                      ? ""
                      : String(model.settings[message.kind]),
                  publicChat: Boolean(model.settings.username),
                  error: "",
                });
          case "Back":
            return model.busy
              ? $.model
              : $.evolve({ editing: undefined, upgradeFor: undefined, error: "" });
          case "Value":
            return $.evolve({ value: message.value });
          case "Public":
            return $.evolve({ publicChat: message.value });
          case "Failed":
            return $.evolve({ loading: false, busy: false, error: message.error });
          case "Save": {
            if (!model.editing || model.busy || !model.props.online) return $.model;
            const change = changeFor(
              model.editing,
              model.value,
              model.publicChat,
              model.restrictions,
            );
            return $.evolve({ busy: true, error: "" }).run(
              Command.make("setting" + "/" + peer.id, { args: {}, mode: "concurrent" }, () =>
                model.props.api
                  .setChatSetting(peer, change)
                  .pipe(
                    Effect.match({
                      onSuccess: (): Message => ({ type: "Saved", change }),
                      onFailure: (error): Message => ({ type: "Failed", error: error.message }),
                    }),
                  )
                  .pipe(Effect.map(send)),
              ).make({}),
            );
          }
          case "Saved":
            return $.evolve({ editing: undefined, busy: false }).run(
              Command.make("setting-saved" + "/" + peer.id, { args: {}, mode: "switch" }, () =>
                Effect.sync(() => model.props.changed(message.change))
                  .pipe(Effect.as({ type: "Load" } as Message))
                  .pipe(Effect.map(send)),
              ).make({}),
            );
        }
      },
    },
    view: (h, state) => {
      const model = { ...state, props: propsFor(h.props) };
      const props = model.props;
      const settings = model.settings;
      const editing = model.editing;
      if (model.upgradeFor)
        return h.div
          .class("telegram-management-overlay")
          .onMount(focusDialog())
          .children(
            h.section
              .class(panelClass)
              .attr("role", "dialog")
              .attr("aria-modal", "true")
              .attr("aria-label", "Enable advanced group settings?")
              .children(
                h.header.class(panelHeaderClass).children(
                  undefined,
                  h.strong.children("Enable advanced group settings?"),
                  h.button
                    .class(panelCloseButtonClass)
                    .attr("aria-label", "Close dialog")
                    .on("click", () => {
                      return model.busy ? undefined : send({ type: "Back" });
                    })
                    .children(icon(h, "x")),
                ),
                h.div.class("chat-management-body").children(
                  h.p
                    .class("management-help")
                    .children(
                      "To change ",
                      names[model.upgradeFor].toLowerCase(),
                      ", Telegram needs to upgrade this group to a supergroup. Members and messages are kept. This upgrade cannot be undone.",
                    ),
                  model.error
                    ? h.p.attr("role", "alert").class("text-sm text-red-400").children(model.error)
                    : null,
                  h.div.class("folder-footer").children(
                    h.button
                      .class("secondary-button")
                      .disabled(model.busy)
                      .on("click", () => send({ type: "Back" }))
                      .children("Cancel"),
                    h.button
                      .class("primary-button")
                      .disabled(model.busy || !props.online)
                      .on("click", () => send({ type: "Upgrade" }))
                      .children(model.busy ? "Upgrading…" : "Continue"),
                  ),
                ),
                undefined,
              ),
          );
      if (h.props.panel.startsWith("participants:") && settings) {
        const filter = h.props.panel.slice(13) as ChatParticipantFilter;
        return Participants(h, {
          key: h.props.peerId + filter,
          props: { ...h.props, settings, filter },
        });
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
      return h.div
        .class("telegram-management-overlay")
        .onMount(focusDialog())
        .children(
          h.section
            .class(panelClass)
            .attr("role", "dialog")
            .attr("aria-modal", "true")
            .attr(
              "aria-label",
              editing ? names[editing] : settings?.broadcast ? "Manage channel" : "Manage group",
            )
            .children(
              h.header.class(panelHeaderClass).children(
                editing
                  ? h.button
                      .class("icon-button")
                      .attr("aria-label", "Back")
                      .disabled(model.busy)
                      .on("click", () => send({ type: "Back" }))
                      .children(
                        h.img
                          .attr("alt", "")
                          .attr("aria-hidden", "true")
                          .attr("src", ArrowLeftIcon)
                          .attr("width", "20")
                          .attr("height", "20"),
                      )
                  : undefined,
                h.strong.children(
                  editing
                    ? names[editing]
                    : settings?.broadcast
                      ? "Manage channel"
                      : "Manage group",
                ),
                h.button
                  .class(panelCloseButtonClass)
                  .attr("aria-label", "Close dialog")
                  .on("click", () => {
                    (() => {
                      if (!model.busy) props.close();
                    })();
                    return undefined;
                  })
                  .children(icon(h, "x")),
              ),
              h.div.class("chat-management-body scroll-area").children(
                !editing
                  ? [
                      rows.map((row) =>
                        h.button
                          .class("chat-management-row")
                          .attr("data-setting", row.id)
                          .on("click", () => send({ type: "Edit", kind: row.id }))
                          .children(
                            h.span.children(
                              h.strong.children(names[row.id]),
                              h.small.children(row.value),
                            ),
                            h.img
                              .attr("alt", "")
                              .attr("aria-hidden", "true")
                              .attr("src", ChevronRightIcon)
                              .attr("width", "18")
                              .attr("height", "18"),
                          )
                          .key(String(row.id)),
                      ),
                      settings
                        ? h.div.class("chat-management-section").children(
                            h.button
                              .class("folder-main")
                              .attr("aria-label", "Members")
                              .on("click", () => send({ type: "Participants", filter: "members" }))
                              .children(
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", UsersIcon)
                                  .attr("width", "20")
                                  .attr("height", "20"),
                                h.span.children("Members"),
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", ChevronRightIcon)
                                  .attr("width", "18")
                                  .attr("height", "18"),
                              ),
                            h.button
                              .class("folder-main")
                              .on("click", () => send({ type: "Participants", filter: "admins" }))
                              .children(
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", ShieldIcon)
                                  .attr("width", "20")
                                  .attr("height", "20"),
                                h.span.children("Administrators"),
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", ChevronRightIcon)
                                  .attr("width", "18")
                                  .attr("height", "18"),
                              ),
                            settings.rights.restrictMembers && props.dialog.peer.kind === "channel"
                              ? h.button
                                  .class("folder-main")
                                  .on("click", () =>
                                    send({ type: "Participants", filter: "restricted" }),
                                  )
                                  .children(
                                    h.img
                                      .attr("alt", "")
                                      .attr("aria-hidden", "true")
                                      .attr("src", ShieldIcon)
                                      .attr("width", "20")
                                      .attr("height", "20"),
                                    h.span.children("Restricted users"),
                                    h.img
                                      .attr("alt", "")
                                      .attr("aria-hidden", "true")
                                      .attr("src", ChevronRightIcon)
                                      .attr("width", "18")
                                      .attr("height", "18"),
                                  )
                              : null,
                          )
                        : null,
                      settings?.rights.viewLog
                        ? h.button
                            .class("folder-main")
                            .on("click", () => send({ type: "Log", open: true }))
                            .children(
                              h.img
                                .attr("alt", "")
                                .attr("aria-hidden", "true")
                                .attr("src", HistoryIcon)
                                .attr("width", "20")
                                .attr("height", "20"),
                              h.span.children("Recent actions"),
                              h.img
                                .attr("alt", "")
                                .attr("aria-hidden", "true")
                                .attr("src", ChevronRightIcon)
                                .attr("width", "18")
                                .attr("height", "18"),
                            )
                        : null,
                      settings?.rights.manageInvites
                        ? h.div.class("chat-management-section").children(
                            h.button
                              .class("folder-main")
                              .on("click", () => {
                                props.links();
                                return undefined;
                              })
                              .children(
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", LinkIcon)
                                  .attr("width", "20")
                                  .attr("height", "20"),
                                h.span.children("Invitation links"),
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", ChevronRightIcon)
                                  .attr("width", "18")
                                  .attr("height", "18"),
                              ),
                            h.button
                              .class("folder-main")
                              .on("click", () => {
                                props.requests();
                                return undefined;
                              })
                              .children(
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", UserPlusIcon)
                                  .attr("width", "20")
                                  .attr("height", "20"),
                                h.span.children("Join requests"),
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", ChevronRightIcon)
                                  .attr("width", "18")
                                  .attr("height", "18"),
                              ),
                          )
                        : null,
                    ].flat()
                  : h.form
                      .on("submit", () => send({ type: "Save" }))
                      .children(
                        editing === "defaultRestrictions"
                          ? [
                              h.p
                                .class("management-help")
                                .children(
                                  "Choose what all members can do. Individual restrictions can limit these permissions further.",
                                ),
                              permissionKeys
                                .filter((key) => settings?.forum || key !== "manageTopics")
                                .map((key) =>
                                  h.label.class("participant-permission").children(
                                    h.span.children(permissionLabels[key]),
                                    h.input
                                      .attr("type", "checkbox")
                                      .checked(!model.restrictions[key])
                                      .disabled(model.busy)
                                      .on("change", (event) =>
                                        send({ type: "Permission", key, allowed: event.checked }),
                                      ),
                                  ),
                                ),
                            ].flat()
                          : editing === "title" || editing === "about"
                            ? h.label.class("create-chat-field").children(
                                h.span.children(names[editing]),
                                editing === "title"
                                  ? h.input
                                      .value(model.value)
                                      .attr("required", "")
                                      .attr("maxlength", "128")
                                      .disabled(model.busy)
                                      .on("input", (event) =>
                                        send({ type: "Value", value: event.value }),
                                      )
                                  : h.textarea
                                      .attr("rows", "4")
                                      .attr("maxlength", "255")
                                      .value(model.value)
                                      .disabled(model.busy)
                                      .on("input", (event) =>
                                        send({ type: "Value", value: event.value }),
                                      ),
                              )
                            : editing === "username"
                              ? [
                                  h.label.class("management-choice").children(
                                    h.input
                                      .attr("type", "radio")
                                      .attr("name", "chat-type")
                                      .checked(!model.publicChat)
                                      .disabled(model.busy)
                                      .on("change", () => send({ type: "Public", value: false })),
                                    h.span.children(
                                      "Private",
                                      h.small.children("People can join using an invitation link."),
                                    ),
                                  ),
                                  h.label.class("management-choice").children(
                                    h.input
                                      .attr("type", "radio")
                                      .attr("name", "chat-type")
                                      .checked(model.publicChat)
                                      .disabled(model.busy)
                                      .on("change", () => send({ type: "Public", value: true })),
                                    h.span.children(
                                      "Public",
                                      h.small.children(
                                        "Anyone can find the chat and open its public link.",
                                      ),
                                    ),
                                  ),
                                  model.publicChat
                                    ? h.label.class("create-chat-field").children(
                                        h.span.children("Public username"),
                                        h.input
                                          .value(model.value)
                                          .attr("placeholder", "username")
                                          .attr("required", "")
                                          .attr("minlength", "5")
                                          .attr("maxlength", "32")
                                          .disabled(model.busy)
                                          .on("input", (event) =>
                                            send({
                                              type: "Value",
                                              value: event.value.replace(/^@/, ""),
                                            }),
                                          ),
                                        h.small.children("t.me/", model.value || "username"),
                                      )
                                    : null,
                                ].flat()
                              : editing === "slowModeSeconds"
                                ? [
                                    h.p
                                      .class("text-sm text-muted")
                                      .children(
                                        "Choose how long members must wait between messages.",
                                      ),
                                    h.label.class("create-chat-field").children(
                                      h.span.children("Message interval"),
                                      h.select
                                        .value(model.value)
                                        .disabled(model.busy)
                                        .on("change", (event) =>
                                          send({ type: "Value", value: event.value }),
                                        )
                                        .children(
                                          ["0", "10", "30", "60", "300", "900", "3600"].map(
                                            (value) =>
                                              h.option
                                                .attr("value", value)
                                                .children(durations[value]),
                                          ),
                                        ),
                                    ),
                                  ].flat()
                                : [
                                    h.p
                                      .class("management-help")
                                      .children(
                                        editing === "forum"
                                          ? "Organize conversations into separate topics. Existing messages remain in General."
                                          : editing === "hiddenHistory"
                                            ? "Choose whether new members can see messages sent before they joined."
                                            : "Restrict forwarding and saving content from this chat.",
                                      ),
                                    ["false", "true"].map((value) =>
                                      h.label.class("management-choice").children(
                                        h.input
                                          .attr("type", "radio")
                                          .attr("name", "setting-value")
                                          .value(value)
                                          .checked(model.value === value)
                                          .disabled(model.busy)
                                          .on("change", () => send({ type: "Value", value })),
                                        h.span.children(
                                          editing === "hiddenHistory"
                                            ? value === "true"
                                              ? "Hidden"
                                              : "Visible"
                                            : value === "true"
                                              ? "Enabled"
                                              : "Disabled",
                                        ),
                                      ),
                                    ),
                                  ].flat(),
                        h.div.class("folder-footer").children(
                          h.button
                            .class("secondary-button")
                            .attr("type", "button")
                            .disabled(model.busy)
                            .on("click", () => send({ type: "Back" }))
                            .children("Cancel"),
                          h.button
                            .class("primary-button")
                            .attr("type", "submit")
                            .disabled(model.busy || !props.online)
                            .children(model.busy ? "Saving…" : "Save"),
                        ),
                      ),
                model.loading && !settings
                  ? h.p.attr("role", "status").children("Loading settings…")
                  : null,
                model.error
                  ? h.p.attr("role", "alert").class("text-sm text-red-400").children(model.error)
                  : null,
                !props.online
                  ? h.p
                      .attr("role", "status")
                      .class("text-sm text-muted")
                      .children("Connect to Telegram to manage this chat.")
                  : null,
              ),
              undefined,
            ),
        );
    },
  });
}
