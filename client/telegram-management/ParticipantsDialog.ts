import { icon } from "../ui/controls";
import { createAvatar, avatarKey } from "./context";
import ArrowLeftIcon from "../ui/icons/arrow-left.svg?url";
import PlusIcon from "../ui/icons/plus.svg?url";
import ChevronRightIcon from "../ui/icons/chevron-right.svg?url";
import type { EffectMessagingClient } from "./group-api";
import type {
  ChatAdminRights,
  ChatRestrictions,
  ChatParticipantFilter,
  ChatParticipantChange,
  ChatManagementSettings,
  ManagedParticipant,
  ManagedParticipantsPage,
} from "../../telegram/src/telegram/chatManagement";
import type { TelegramDialog, TelegramPeerSearchResult } from "../../telegram/src/telegram/types";
import {
  adminLabels,
  permissionLabels,
  permissionKeys,
  expandedRestrictions,
  visibleAdminRights,
  newAdminRights,
} from "../../telegram/src/ui/groups/participantEditor";
import { Command, Mount, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Queue, Schema, Stream } from "effect";
import { activateFocusScope } from "../../telegram/src/ui/shared/focusScope";
import { panelClass, panelHeaderClass, panelCloseButtonClass } from "./context";
import { ClientProps, type ClientContext } from "./context";
interface Props {
  api: EffectMessagingClient;
  dialog: TelegramDialog;
  settings: ChatManagementSettings;
  initialFilter: ChatParticipantFilter;
  dialogs: TelegramDialog[];
  online: boolean;
  close: () => void;
}
interface State {
  page: "list" | "person" | "admin" | "restrict" | "confirm" | "add";
  filter: ChatParticipantFilter;
  query: string;
  people: ManagedParticipantsPage | undefined;
  selected: ManagedParticipant | undefined;
  rights: ChatAdminRights;
  restrictions: ChatRestrictions;
  rank: string;
  until: string;
  confirm: "remove" | "demote" | "unban";
  found: TelegramPeerSearchResult[];
  loading: boolean;
  busy: boolean;
  error: string;
  notice: string;
}
type Message =
  | { type: "Load"; more?: boolean }
  | { type: "Loaded"; people: ManagedParticipantsPage; more: boolean }
  | { type: "Filter"; value: ChatParticipantFilter }
  | { type: "Query"; value: string }
  | { type: "Open"; person: ManagedParticipant }
  | { type: "Back" }
  | { type: "Admin" | "Restrict" | "Add" | "SaveAdmin" | "SaveRestriction" | "ConfirmSave" }
  | { type: "Right"; key: keyof ChatAdminRights; value: boolean }
  | { type: "Permission"; key: keyof ChatRestrictions; value: boolean }
  | { type: "Rank" | "Until"; value: string }
  | { type: "Confirm"; action: State["confirm"] }
  | { type: "Found"; people: TelegramPeerSearchResult[] }
  | { type: "Invite"; person: TelegramPeerSearchResult | TelegramDialog }
  | { type: "Done"; missing?: string }
  | { type: "Error"; error: string };
const filterLabels = {
  members: "Members",
  admins: "Administrators",
  restricted: "Restricted users",
  removed: "Removed users",
};
const modelSchema = Schema.declare<State>(
  (s): s is State => typeof s === "object" && s !== null && "error" in s,
);
const action = Schema.declare<Message>(
  (s): s is Message => typeof s === "object" && s !== null && "type" in s,
);
const Msg = UiSchema.TaggedEnum({ Action: { event: action } });
const send = (event: Message) => Msg.Action({ event });
export function createParticipantsDialog(ctx: ClientContext) {
  const Avatar = createAvatar(ctx);
  const api = ctx.api;
  const ParticipantProps = Schema.Struct({
    ...ClientProps.fields,
    settings: Schema.declare<ChatManagementSettings>(
      (v): v is ChatManagementSettings => typeof v === "object" && v !== null && "rights" in v,
    ),
    filter: Schema.Literals(["members", "admins", "restricted", "removed"]),
  });
  const propsFor = (p: typeof ParticipantProps.Type): Props => ({
    api,
    dialog: p.snapshot.dialogs.find((d) => d.peer.id === p.peerId)!,
    dialogs: p.snapshot.dialogs,
    settings: p.settings,
    initialFilter: p.filter,
    online: p.snapshot.online,
    close: () => ctx.openPanel("management"),
  });
  const focusDialog = Mount.make("Focus ParticipantsDialog", { args: {} }, (root: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() =>
        activateFocusScope({ root, close: () => ctx.openPanel("management"), modal: true }),
      ),
      (release) => Effect.sync(release),
    ).pipe(Effect.as(Component.noop)),
  );
  const initial: (props: Props) => State = (props) => ({
    page: "list",
    filter: props.initialFilter,
    query: "",
    people: undefined,
    selected: undefined,
    rights: {},
    restrictions: {},
    rank: "",
    until: "0",
    confirm: "remove",
    found: [],
    loading: false,
    busy: false,
    error: "",
    notice: "",
  });
  const Def = Html.component({
    name: "ParticipantsDialog",
    props: ParticipantProps,
    model: modelSchema,
    message: Msg,
  });
  return Def.make({
    init: ({ props }) => initial(propsFor(props)),
    subscriptions: ({ props }) =>
      props.snapshot.online
        ? [
            Subscription.make("ParticipantsDialog changes", [props.peerId], () =>
              Stream.callback<typeof Msg.Type>((q) =>
                Effect.gen(function* () {
                  const load = () => Queue.offerUnsafe(q, send({ type: "Load" }));
                  const release = yield* api.subscribeResources((e) => {
                    if (e.kind === "group-members" && e.peerId === props.peerId) load();
                  });
                  yield* Effect.addFinalizer(() => release);
                  load();
                }).pipe(Effect.orDie),
              ),
            ),
          ]
        : [],
    update: {
      Action: ($, { event: message }) => {
        const model = { ...$.model, props: propsFor($.props) };
        const props = model.props,
          peer = props.dialog.peer;
        const run = (effect: Effect.Effect<Message, unknown>) =>
          $.evolve({ busy: true, error: "", notice: "" }).run(
            Command.make("member-write" + "/" + peer.id, { args: {}, mode: "concurrent" }, () =>
              effect
                .pipe(
                  Effect.catch((error) =>
                    Effect.succeed({
                      type: "Error",
                      error:
                        error instanceof Error
                          ? error.message
                          : "Could not update this participant.",
                    } as Message),
                  ),
                )
                .pipe(Effect.map(send)),
            ).make({}),
          );
        const apply = (change: ChatParticipantChange) =>
          model.selected
            ? run(
                props.api
                  .editChatParticipant(peer, model.selected.peer, change)
                  .pipe(Effect.as({ type: "Done" } as Message)),
              )
            : $.model;
        switch (message.type) {
          case "Load":
          case "Filter":
          case "Query": {
            const query =
              message.type === "Query"
                ? message.value
                : message.type === "Filter"
                  ? ""
                  : model.query;
            const filter = message.type === "Filter" ? message.value : model.filter;
            const more = message.type === "Load" && Boolean(message.more);
            if (!props.online || (more && model.people?.nextOffset === undefined)) return $.model;
            const effect =
              model.page === "add"
                ? props.api
                    .searchPeers(query)
                    .pipe(Effect.map((people): Message => ({ type: "Found", people })))
                : props.api
                    .getManagedParticipants(
                      peer,
                      filter,
                      query,
                      more ? model.people?.nextOffset : undefined,
                    )
                    .pipe(Effect.map((people): Message => ({ type: "Loaded", people, more })));
            return $.evolve({
              filter,
              query,
              loading: true,
              error: "",
              people: message.type === "Filter" ? undefined : model.people,
            }).run(
              Command.make("members-load" + "/" + peer.id, { args: {}, mode: "switch" }, () =>
                Effect.sleep(message.type === "Query" ? 200 : 0)
                  .pipe(
                    Effect.andThen(effect),
                    Effect.catch((error) =>
                      Effect.succeed({ type: "Error", error: error.message } as Message),
                    ),
                  )
                  .pipe(Effect.map(send)),
              ).make({}),
            );
          }
          case "Loaded":
            return $.evolve({
              loading: false,
              people: {
                ...message.people,
                people: message.more
                  ? [
                      ...new Map(
                        [...(model.people?.people ?? []), ...message.people.people].map(
                          (person) => [person.peer.id, person],
                        ),
                      ).values(),
                    ]
                  : message.people.people,
              },
            });
          case "Found":
            return $.evolve({ loading: false, found: message.people });
          case "Open":
            return $.evolve({ page: "person", selected: message.person, error: "", notice: "" });
          case "Back":
            return model.busy
              ? $.model
              : $.evolve({
                  page: ["admin", "restrict", "confirm"].includes(model.page) ? "person" : "list",
                  query: "",
                  error: "",
                  notice: "",
                }).run(
                  Command.make("back-load", { args: {}, mode: "switch" }, () =>
                    Effect.succeed({ type: "Load" } as Message).pipe(Effect.map(send)),
                  ).make({}),
                );
          case "Admin":
            return !model.selected
              ? $.model
              : $.evolve({
                  page: "admin",
                  rights:
                    model.selected.role === "admin"
                      ? model.selected.adminRights
                      : newAdminRights(props.settings),
                  rank: model.selected.rank,
                });
          case "Restrict":
            return !model.selected
              ? $.model
              : $.evolve({
                  page: "restrict",
                  restrictions: expandedRestrictions(model.selected.restrictions),
                  until: model.selected.untilDate ? String(model.selected.untilDate) : "0",
                });
          case "Add":
            return $.evolve({ page: "add", query: "", found: [], error: "", notice: "" });
          case "Right":
            return $.evolve({ rights: { ...model.rights, [message.key]: message.value } });
          case "Permission":
            return $.evolve({
              restrictions: { ...model.restrictions, [message.key]: !message.value },
            });
          case "Rank":
            return $.evolve({ rank: message.value });
          case "Until":
            return $.evolve({ until: message.value });
          case "SaveAdmin": {
            if (peer.kind === "channel" && !Object.values(model.rights).some(Boolean))
              return $.evolve({
                error:
                  "Select at least one permission. Use Remove administrator to revoke the role.",
              });
            return apply({
              kind: "admin",
              rights: peer.kind === "group" ? { changeInfo: true } : model.rights,
              rank: model.rank,
            });
          }
          case "SaveRestriction":
            return run(
              Effect.sync(() =>
                model.until === "day"
                  ? Math.floor(Date.now() / 1000) + 86400
                  : model.until === "week"
                    ? Math.floor(Date.now() / 1000) + 604800
                    : Number(model.until),
              ).pipe(
                Effect.flatMap((untilDate) =>
                  props.api.editChatParticipant(peer, model.selected!.peer, {
                    kind: "restrict",
                    restrictions: model.restrictions,
                    untilDate,
                  }),
                ),
                Effect.as({ type: "Done" } as Message),
              ),
            );
          case "Confirm":
            return $.evolve({ page: "confirm", confirm: message.action, error: "" });
          case "ConfirmSave":
            return apply(
              model.confirm === "demote"
                ? { kind: "admin", rights: {}, rank: "" }
                : { kind: model.confirm },
            );
          case "Invite":
            return run(
              props.api.addChatMember(peer, message.person.peer).pipe(
                Effect.map((result): Message => ({
                  type: "Done",
                  ...(result.missingUserIds.length ? { missing: message.person.title } : {}),
                })),
              ),
            );
          case "Done":
            return $.evolve({
              busy: false,
              page: message.missing ? "add" : "list",
              selected: undefined,
              query: "",
              notice: message.missing
                ? `Telegram could not add ${message.missing}. Share an invitation link with them instead.`
                : "",
              error: "",
            }).run(
              Command.make("after-write", { args: {}, mode: "switch" }, () =>
                Effect.succeed({ type: "Load" } as Message).pipe(Effect.map(send)),
              ).make({}),
            );
          case "Error":
            return $.evolve({ busy: false, loading: false, error: message.error });
        }
      },
    },
    view: (h, state) => {
      const model = { ...state, props: propsFor(h.props) };
      const props = model.props,
        person = model.selected,
        settings = props.settings;
      const defaults = expandedRestrictions(settings.defaultRestrictions ?? {});
      const candidates = [
        ...new Map(
          [...props.dialogs, ...model.found]
            .filter((item) => item.peer.kind === "user")
            .map((item) => [item.peer.id, item]),
        ).values(),
      ].filter(
        (item) =>
          !model.query ||
          item.title.toLowerCase().includes(model.query.toLowerCase()) ||
          model.found.some((found) => found.peer.id === item.peer.id),
      );
      const title =
        model.page === "list"
          ? filterLabels[model.filter]
          : model.page === "add"
            ? "Add member"
            : model.page === "admin"
              ? "Administrator permissions"
              : model.page === "restrict"
                ? "User permissions"
                : model.page === "confirm"
                  ? model.confirm === "remove"
                    ? "Remove member?"
                    : model.confirm === "demote"
                      ? "Remove administrator?"
                      : "Allow this user to rejoin?"
                  : (person?.title ?? "Participant");
      return h.div
        .class("telegram-management-overlay")
        .onMount(focusDialog())
        .children(
          h.section
            .class(panelClass)
            .attr("role", "dialog")
            .attr("aria-modal", "true")
            .attr("aria-label", title)
            .children(
              h.header.class(panelHeaderClass).children(
                h.button
                  .class("icon-button")
                  .attr("aria-label", "Back")
                  .disabled(model.busy)
                  .on("click", () => {
                    if (model.page !== "list") return send({ type: "Back" });
                    props.close();
                    return undefined;
                  })
                  .children(
                    h.img
                      .attr("alt", "")
                      .attr("aria-hidden", "true")
                      .attr("src", ArrowLeftIcon)
                      .attr("width", "20")
                      .attr("height", "20"),
                  ),
                h.strong.children(title),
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
              h.div.class("participants-body scroll-area").children(
                model.page === "list" || model.page === "add"
                  ? [
                      model.page === "list"
                        ? h.nav
                            .class("participant-tabs")
                            .attr("aria-label", "Participant filter")
                            .children(
                              (props.dialog.peer.kind === "channel"
                                ? (["members", "admins", "restricted", "removed"] as const)
                                : (["members", "admins"] as const)
                              ).map((filter) =>
                                h.button
                                  .attr("aria-pressed", String(model.filter === filter))
                                  .on("click", () => send({ type: "Filter", value: filter }))
                                  .children(filterLabels[filter]),
                              ),
                            )
                        : null,
                      h.label.class("create-chat-field").children(
                        h.span.children(
                          model.page === "add" ? "Search people" : "Search participants",
                        ),
                        h.input
                          .value(model.query)
                          .on("input", (event) => send({ type: "Query", value: event.value })),
                      ),
                      model.page === "list" && settings.rights.manageInvites
                        ? h.button
                            .class("folder-main text-accent")
                            .disabled(!props.online)
                            .on("click", () => send({ type: "Add" }))
                            .children(
                              h.img
                                .attr("alt", "")
                                .attr("aria-hidden", "true")
                                .attr("src", PlusIcon)
                                .attr("width", "20")
                                .attr("height", "20"),
                              h.span.children("Add member"),
                            )
                        : null,
                      model.page === "list"
                        ? (model.people?.people ?? []).map((item) =>
                            h.button
                              .class("participant-row")
                              .attr("data-participant", item.peer.id)
                              .on("click", () => send({ type: "Open", person: item }))
                              .children(
                                Avatar(h, {
                                  key: avatarKey(
                                    item.peer.id,
                                    item.avatarId,
                                    item.hasAvatar,
                                    h.props.snapshot.online,
                                  ),
                                  props: {
                                    peer: item.peer,
                                    avatarId: item.avatarId,
                                    hasAvatar: item.hasAvatar,
                                    initials: item.initials,
                                    color: item.color,
                                    size: "sm",
                                    online: h.props.snapshot.online,
                                  },
                                }),
                                h.span.children(
                                  h.strong.children(item.title),
                                  h.small.children(
                                    item.self ? "You · " : "",
                                    item.rank || item.role,
                                  ),
                                ),
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", ChevronRightIcon)
                                  .attr("width", "18")
                                  .attr("height", "18"),
                              )
                              .key(String(item.peer.id)),
                          )
                        : candidates.map((item) =>
                            h.button
                              .class("participant-row")
                              .disabled(model.busy || !props.online)
                              .on("click", () => send({ type: "Invite", person: item }))
                              .children(
                                Avatar(h, {
                                  key: avatarKey(
                                    item.peer.id,
                                    item.avatarId,
                                    item.hasAvatar,
                                    h.props.snapshot.online,
                                  ),
                                  props: {
                                    peer: item.peer,
                                    avatarId: item.avatarId,
                                    hasAvatar: item.hasAvatar,
                                    initials: item.initials,
                                    color: item.color,
                                    size: "sm",
                                    online: h.props.snapshot.online,
                                  },
                                }),
                                h.span.children(h.strong.children(item.title)),
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", PlusIcon)
                                  .attr("width", "18")
                                  .attr("height", "18"),
                              )
                              .key(String(item.peer.id)),
                          ),
                      model.loading
                        ? h.p.attr("role", "status").children("Loading people…")
                        : model.page === "list" && !model.people?.people.length
                          ? h.p.class("join-requests-empty").children("No participants found")
                          : null,
                      model.page === "list" && model.people?.nextOffset !== undefined
                        ? h.button
                            .class("secondary-button")
                            .disabled(model.loading || !props.online)
                            .on("click", () => send({ type: "Load", more: true }))
                            .children("Load more")
                        : null,
                    ].flat()
                  : model.page === "person" && person
                    ? [
                        h.div.class("participant-profile").children(
                          Avatar(h, {
                            key: avatarKey(
                              person.peer.id,
                              person.avatarId,
                              person.hasAvatar,
                              h.props.snapshot.online,
                            ),
                            props: {
                              peer: person.peer,
                              avatarId: person.avatarId,
                              hasAvatar: person.hasAvatar,
                              initials: person.initials,
                              color: person.color,
                              size: "lg",
                              online: h.props.snapshot.online,
                            },
                          }),
                          h.strong.children(person.title),
                          h.small.children(person.rank || person.role),
                        ),
                        person.editable
                          ? [
                              settings.rights.manageAdmins &&
                              person.peer.kind === "user" &&
                              person.role !== "removed"
                                ? h.button
                                    .class("folder-main")
                                    .disabled(!props.online)
                                    .attr(
                                      "aria-label",
                                      person.role === "admin"
                                        ? "Edit administrator"
                                        : "Add as administrator",
                                    )
                                    .on("click", () => send({ type: "Admin" }))
                                    .children(
                                      h.span.children(
                                        person.role === "admin"
                                          ? "Edit administrator"
                                          : "Add as administrator",
                                      ),
                                      h.img
                                        .attr("alt", "")
                                        .attr("aria-hidden", "true")
                                        .attr("src", ChevronRightIcon)
                                        .attr("width", "18")
                                        .attr("height", "18"),
                                    )
                                : null,
                              settings.rights.restrictMembers && person.role !== "admin"
                                ? [
                                    props.dialog.peer.kind === "channel" &&
                                    person.role !== "removed"
                                      ? h.button
                                          .class("folder-main")
                                          .disabled(!props.online)
                                          .on("click", () => send({ type: "Restrict" }))
                                          .children(
                                            h.span.children("Restrict user"),
                                            h.img
                                              .attr("alt", "")
                                              .attr("aria-hidden", "true")
                                              .attr("src", ChevronRightIcon)
                                              .attr("width", "18")
                                              .attr("height", "18"),
                                          )
                                      : null,
                                    h.button
                                      .class("folder-main text-red-400")
                                      .disabled(!props.online)
                                      .on("click", () =>
                                        send({
                                          type: "Confirm",
                                          action: person.role === "removed" ? "unban" : "remove",
                                        }),
                                      )
                                      .children(
                                        h.span.children(
                                          person.role === "removed"
                                            ? "Allow to rejoin"
                                            : "Remove member",
                                        ),
                                      ),
                                  ].flat()
                                : null,
                            ].flat()
                          : h.p
                              .class("text-sm text-muted")
                              .children(
                                person.self
                                  ? "You cannot change your own role here."
                                  : person.role === "owner"
                                    ? "The owner cannot be changed here."
                                    : "You do not have permission to edit this administrator.",
                              ),
                      ].flat()
                    : model.page === "admin" && person
                      ? h.form
                          .on("submit", () => send({ type: "SaveAdmin" }))
                          .children(
                            h.p.class("participant-editor-name").children(person.title),
                            props.dialog.peer.kind === "group"
                              ? h.p
                                  .class("management-help")
                                  .children(
                                    "Administrators in this basic group share the same role.",
                                  )
                              : [
                                  visibleAdminRights(settings).map((key) =>
                                    h.label.class("participant-permission").children(
                                      h.span.children(adminLabels[key]),
                                      h.input
                                        .attr("type", "checkbox")
                                        .checked(Boolean(model.rights[key]))
                                        .disabled(
                                          model.busy || !settings.grantableAdminRights?.[key],
                                        )
                                        .on("change", (event) =>
                                          send({ type: "Right", key, value: event.checked }),
                                        ),
                                    ),
                                  ),
                                  h.label.class("create-chat-field").children(
                                    h.span.children("Administrator title (optional)"),
                                    h.input
                                      .value(model.rank)
                                      .attr("maxlength", "16")
                                      .disabled(model.busy)
                                      .on("input", (event) =>
                                        send({ type: "Rank", value: event.value }),
                                      ),
                                  ),
                                ].flat(),
                            person.role === "admin"
                              ? h.button
                                  .attr("type", "button")
                                  .class("invite-link-danger")
                                  .disabled(model.busy)
                                  .on("click", () => send({ type: "Confirm", action: "demote" }))
                                  .children("Remove administrator")
                              : null,
                            h.div.class("folder-footer").children(
                              h.button
                                .attr("type", "button")
                                .class("secondary-button")
                                .disabled(model.busy)
                                .on("click", () => send({ type: "Back" }))
                                .children("Cancel"),
                              h.button
                                .class("primary-button")
                                .attr("type", "submit")
                                .disabled(model.busy || !props.online)
                                .children(model.busy ? "Saving…" : "Save"),
                            ),
                          )
                      : model.page === "restrict" && person
                        ? h.form
                            .on("submit", () => send({ type: "SaveRestriction" }))
                            .children(
                              h.p.class("participant-editor-name").children(person.title),
                              h.p
                                .class("management-help")
                                .children(
                                  "Choose what this user is allowed to do. Group-wide restrictions still apply.",
                                ),
                              permissionKeys
                                .filter((key) => settings.forum || key !== "manageTopics")
                                .map((key) =>
                                  h.label.class("participant-permission").children(
                                    h.span.children(permissionLabels[key]),
                                    h.input
                                      .attr("type", "checkbox")
                                      .checked(!model.restrictions[key] && !defaults[key])
                                      .disabled(model.busy || Boolean(defaults[key]))
                                      .on("change", (event) =>
                                        send({ type: "Permission", key, value: event.checked }),
                                      ),
                                  ),
                                ),
                              h.label.class("create-chat-field").children(
                                h.span.children("Restriction duration"),
                                h.select
                                  .value(model.until)
                                  .disabled(model.busy)
                                  .on("change", (event) =>
                                    send({ type: "Until", value: event.value }),
                                  )
                                  .children(
                                    h.option.attr("value", "0").children("Forever"),
                                    h.option.attr("value", "day").children("1 day"),
                                    h.option.attr("value", "week").children("1 week"),
                                    person.untilDate
                                      ? h.option
                                          .attr("value", String(person.untilDate))
                                          .children(
                                            "Until ",
                                            new Date(person.untilDate * 1000).toLocaleString(),
                                          )
                                      : null,
                                  ),
                              ),
                              h.div.class("folder-footer").children(
                                h.button
                                  .attr("type", "button")
                                  .class("secondary-button")
                                  .disabled(model.busy)
                                  .on("click", () => send({ type: "Back" }))
                                  .children("Cancel"),
                                h.button
                                  .class("primary-button")
                                  .attr("type", "submit")
                                  .disabled(model.busy || !props.online)
                                  .children(model.busy ? "Saving…" : "Save"),
                              ),
                            )
                        : model.page === "confirm" && person
                          ? [
                              h.p.children(
                                model.confirm === "demote"
                                  ? `${person.title} will lose administrator permissions and remain a member.`
                                  : model.confirm === "unban"
                                    ? `${person.title} will be able to join again using an invitation. This does not add them automatically.`
                                    : `${person.title} will be removed from ${props.dialog.title}. Their existing messages will remain.`,
                              ),
                              h.div.class("folder-footer").children(
                                h.button
                                  .class("secondary-button")
                                  .disabled(model.busy)
                                  .on("click", () => send({ type: "Back" }))
                                  .children("Cancel"),
                                h.button
                                  .class("secondary-button text-red-400")
                                  .disabled(model.busy || !props.online)
                                  .on("click", () => send({ type: "ConfirmSave" }))
                                  .children(
                                    model.busy
                                      ? "Please wait…"
                                      : model.confirm === "demote"
                                        ? "Remove administrator"
                                        : model.confirm === "unban"
                                          ? "Allow to rejoin"
                                          : "Remove member",
                                  ),
                              ),
                            ].flat()
                          : null,
                model.notice
                  ? h.p.attr("role", "status").class("text-sm text-muted").children(model.notice)
                  : null,
                model.error
                  ? h.p.attr("role", "alert").class("text-sm text-red-400").children(model.error)
                  : null,
                !props.online
                  ? h.p
                      .attr("role", "status")
                      .class("text-sm text-muted")
                      .children("Connect to Telegram to manage participants.")
                  : null,
              ),
              undefined,
            ),
        );
    },
  });
}
