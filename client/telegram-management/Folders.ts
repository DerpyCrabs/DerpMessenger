import { icon } from "../ui/controls";
import type { ChatFoldersApi } from "./folder-contract";
import { modalFocus } from "./modalFocus";
import { panelClass, panelHeaderClass, panelCloseButtonClass } from "./context";
import { createAvatar, avatarKey } from "./context";
import FolderIcon from "../ui/icons/folder.svg?url";
import PlusIcon from "../ui/icons/plus.svg?url";
import ArrowLeftIcon from "../ui/icons/arrow-left.svg?url";
import ArrowUpIcon from "../ui/icons/arrow-up.svg?url";
import ChevronRightIcon from "../ui/icons/chevron-right.svg?url";
import LinkIcon from "../ui/icons/link.svg?url";
import { Command, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Queue, Schema, Stream } from "effect";
import { ClientProps, type ClientContext } from "./context";
import {
  folderCategories,
  folderExclusions,
  folderInviteSlug,
  type TelegramChatFolder,
  type TelegramFolderLink,
  type TelegramFolderInvite,
} from "../../telegram/src/telegram/chatFolders";
import type {
  TelegramDialog,
  TelegramPeer,
  TelegramPeerSearchResult,
} from "../../telegram/src/telegram/types";

type Page =
  | "list"
  | "edit"
  | "include"
  | "exclude"
  | "links"
  | "share"
  | "join"
  | "preview"
  | "delete";
interface Props {
  initialInvite?: string;
  onJoined?: () => void;
  api: ChatFoldersApi;
  online: boolean;
  dialogs: readonly TelegramDialog[];
}
interface State {
  folders: TelegramChatFolder[];
  page: Page;
  draft: TelegramChatFolder | undefined;
  busy: boolean;
  error: string;
  query: string;
  links: TelegramFolderLink[];
  invite: TelegramFolderInvite | undefined;
  updates: TelegramFolderInvite | undefined;
  selected: TelegramPeer[];
  linkInput: string;
  linkTitle: string;
  notice: string;
}
type Message =
  | { type: "CopyLink"; url: string }
  | { type: "Close" }
  | { type: "Load" }
  | { type: "Loaded"; folders: TelegramChatFolder[] }
  | { type: "Open"; folder?: TelegramChatFolder }
  | { type: "Page"; page: Page }
  | { type: "Title"; value: string }
  | { type: "Query"; value: string }
  | { type: "ToggleFlag"; key: string }
  | { type: "TogglePeer"; peer: TelegramPeer }
  | { type: "Save" }
  | { type: "Delete" }
  | { type: "Order"; index: number }
  | { type: "Links" }
  | { type: "Linked"; links: TelegramFolderLink[] }
  | { type: "Export" }
  | { type: "Revoke"; url: string }
  | { type: "Input"; value: string }
  | { type: "LinkTitle"; value: string }
  | { type: "CheckInvite" }
  | { type: "Invite"; invite: TelegramFolderInvite }
  | { type: "Updates"; invite: TelegramFolderInvite }
  | { type: "Join" }
  | { type: "Done"; page: Page; notice?: string; folders?: TelegramChatFolder[] }
  | { type: "Failed"; error: string };
const labels: Record<string, string> = {
  contacts: "Contacts",
  nonContacts: "Non-contacts",
  groups: "Groups",
  broadcasts: "Channels",
  bots: "Bots",
  excludeMuted: "Muted",
  excludeRead: "Read",
  excludeArchived: "Archived",
};
const toggle = <T>(values: T[], value: T) =>
  values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
const togglePeer = (values: TelegramPeer[], peer: TelegramPeer) =>
  values.some((item) => item.id === peer.id)
    ? values.filter((item) => item.id !== peer.id)
    : [...values, peer];
const StateSchema = Schema.declare<State>(
  (s): s is State =>
    typeof s === "object" &&
    s !== null &&
    "folders" in s &&
    Array.isArray(s.folders) &&
    "page" in s,
);
const EventSchema = Schema.declare<Message>(
  (s): s is Message =>
    typeof s === "object" && s !== null && "type" in s && typeof s.type === "string",
);
const Messages = UiSchema.TaggedEnum({ Action: { event: EventSchema } });
const send = (event: Message) => Messages.Action({ event });
import { selectOnFocus } from "./inputFocus";
const initial = (props: Props): State => ({
  folders: [],
  page: props.initialInvite ? "join" : "list",
  draft: undefined,
  busy: false,
  error: "",
  query: "",
  links: [],
  invite: undefined,
  updates: undefined,
  selected: [],
  linkInput: props.initialInvite ?? "",
  linkTitle: "",
  notice: "",
});
export function createFolders(ctx: ClientContext) {
  const Avatar = createAvatar(ctx);
  const api = ctx.api;
  const propsFor = (p: ClientProps): Props => ({
    api,
    online: p.snapshot.online,
    dialogs: p.snapshot.dialogs,
    ...(p.panel.startsWith("folder-invite:")
      ? { initialInvite: p.panel.slice(14), onJoined: () => ctx.openPanel("") }
      : {}),
  });
  const run = (work: Effect.Effect<Message, unknown>, name = "mutation") =>
    Command.make("Telegram folder " + name, { args: {}, mode: "switch" }, () =>
      work.pipe(
        Effect.match({
          onSuccess: send,
          onFailure: (error) =>
            send({
              type: "Failed",
              error: error instanceof Error ? error.message : "Could not update folders.",
            }),
        }),
      ),
    ).make({});
  const changes = Subscription.make(
    "Telegram folder changes",
    Stream.callback<typeof Messages.Type>((queue) =>
      Effect.gen(function* () {
        const reload = () => Queue.offerUnsafe(queue, send({ type: "Load" }));
        const release = yield* api.subscribeResources((event) => {
          if (event.kind === "chat-folders" && document.visibilityState === "visible") reload();
        });
        yield* Effect.addFinalizer(() => release);
        yield* Effect.acquireRelease(
          Effect.sync(() => window.addEventListener("focus", reload)),
          () => Effect.sync(() => window.removeEventListener("focus", reload)),
        );
        reload();
      }).pipe(Effect.orDie),
    ),
  );
  return Html.component({
    name: "ChatFolders",
    props: ClientProps,
    model: StateSchema,
    message: Messages,
  }).make({
    init: ({ props }) => initial(propsFor(props)),
    subscriptions: ({ props }) => (props.snapshot.online ? [changes] : []),
    update: {
      Action: ($, { event: message }) => {
        const model = { ...$.model, props: propsFor($.props) };
        const execute = (work: Effect.Effect<Message, unknown>, name?: string) =>
          $.evolve({ busy: true, error: "" }).run(
            run(
              work.pipe(
                Effect.flatMap((result): Effect.Effect<Message, unknown> =>
                  result.type === "Done" && result.page === "list"
                    ? model.props.api
                        .getChatFolders()
                        .pipe(Effect.map((folders) => ({ ...result, folders })))
                    : Effect.succeed(result),
                ),
              ),
              name,
            ),
          );
        switch (message.type) {
          case "Close":
            ctx.openPanel("");
            return $.model;
          case "CopyLink":
            return execute(
              Effect.tryPromise(() => navigator.clipboard.writeText(message.url)).pipe(
                Effect.as({ type: "Done", page: "links", notice: "Link copied." }),
              ),
            );
          case "Load":
            if (model.props.initialInvite && model.page === "join" && !model.invite)
              return execute(
                model.props.api
                  .checkFolderInvite(model.props.initialInvite)
                  .pipe(Effect.map((invite) => ({ type: "Invite", invite }))),
              );
            return $.run(
              run(
                model.props.api
                  .getChatFolders()
                  .pipe(Effect.map((folders) => ({ type: "Loaded", folders }))),
                "load",
              ),
            );
          case "Loaded":
            return $.evolve({ folders: message.folders });
          case "Failed":
            return $.evolve({ busy: false, error: message.error });
          case "Done":
            return $.evolve({
              busy: false,
              page: message.page,
              notice: message.notice ?? "",
              folders: message.folders ?? model.folders,
            });
          case "Page":
            return $.evolve({
              page: message.page,
              query: "",
              error: "",
              selected:
                message.page === "share"
                  ? (model.draft?.included.filter((peer) => peer.kind !== "user") ?? [])
                  : model.selected,
            });
          case "Open":
            return (() => {
              const changed = $.evolve({
                page: "edit",
                updates: undefined,
                error: "",
                notice: "",
                draft: message.folder
                  ? structuredClone(message.folder)
                  : {
                      id: Math.max(1, ...model.folders.map((folder) => folder.id)) + 1,
                      title: "",
                      shared: false,
                      categories: [],
                      exclusions: [],
                      pinned: [],
                      included: [],
                      excluded: [],
                    },
              });
              return message.folder?.shared && model.props.online
                ? changed.run(
                    run(
                      model.props.api
                        .getFolderUpdates(message.folder.id)
                        .pipe(Effect.map((invite): Message => ({ type: "Updates", invite }))),
                      "updates",
                    ),
                  )
                : changed;
            })();
          case "Title":
            return $.evolve({
              draft: model.draft ? { ...model.draft, title: message.value } : undefined,
            });
          case "Query":
            return $.evolve({ query: message.value });
          case "Input":
            return $.evolve({ linkInput: message.value });
          case "LinkTitle":
            return $.evolve({ linkTitle: message.value });
          case "ToggleFlag": {
            const draft = model.draft;
            if (!draft) return $.model;
            return $.evolve({
              draft:
                model.page === "include"
                  ? {
                      ...draft,
                      categories: toggle(
                        draft.categories,
                        message.key as (typeof folderCategories)[number],
                      ),
                    }
                  : {
                      ...draft,
                      exclusions: toggle(
                        draft.exclusions,
                        message.key as (typeof folderExclusions)[number],
                      ),
                    },
            });
          }
          case "TogglePeer": {
            if (model.page === "share" || model.page === "preview")
              return $.evolve({ selected: togglePeer(model.selected, message.peer) });
            if (!model.draft) return $.model;
            const key = model.page === "include" ? "included" : "excluded";
            const values = togglePeer(model.draft[key], message.peer);
            return $.evolve({
              draft: {
                ...model.draft,
                [key]: values,
                ...(key === "included"
                  ? {
                      pinned: model.draft.pinned.filter((peer) =>
                        values.some((item) => item.id === peer.id),
                      ),
                      excluded: model.draft.excluded.filter(
                        (peer) => !values.some((item) => item.id === peer.id),
                      ),
                    }
                  : {
                      included: model.draft.included.filter(
                        (peer) => !values.some((item) => item.id === peer.id),
                      ),
                      pinned: model.draft.pinned.filter(
                        (peer) => !values.some((item) => item.id === peer.id),
                      ),
                    }),
              },
            });
          }
          case "Save":
            return model.draft
              ? execute(
                  model.props.api
                    .saveChatFolder(model.draft)
                    .pipe(Effect.as({ type: "Done", page: "list" })),
                )
              : $.model;
          case "Delete":
            return model.draft
              ? execute(
                  model.props.api
                    .deleteChatFolder(model.draft.id)
                    .pipe(Effect.as({ type: "Done", page: "list" })),
                )
              : $.model;
          case "Order": {
            const ids = model.folders.map((folder) => folder.id);
            [ids[message.index - 1], ids[message.index]] = [
              ids[message.index]!,
              ids[message.index - 1]!,
            ];
            return execute(
              model.props.api
                .reorderChatFolders(ids)
                .pipe(Effect.as({ type: "Done", page: "list" })),
            );
          }
          case "Links":
            return model.draft
              ? execute(
                  model.props.api
                    .getFolderLinks(model.draft.id)
                    .pipe(Effect.map((links) => ({ type: "Linked", links }))),
                )
              : $.model;
          case "Linked":
            return $.evolve({
              links: message.links,
              busy: false,
              page: "links",
              draft:
                model.draft && message.links.length
                  ? { ...model.draft, shared: true }
                  : model.draft,
            });
          case "Export":
            return model.draft
              ? execute(
                  model.props.api
                    .exportFolderLink(model.draft.id, model.linkTitle, model.selected)
                    .pipe(
                      Effect.andThen(model.props.api.getFolderLinks(model.draft.id)),
                      Effect.map((links) => ({ type: "Linked", links })),
                    ),
                )
              : $.model;
          case "Revoke": {
            const slug = folderInviteSlug(message.url);
            return model.draft && slug
              ? execute(
                  model.props.api.deleteFolderLink(model.draft.id, slug).pipe(
                    Effect.andThen(model.props.api.getFolderLinks(model.draft.id)),
                    Effect.map((links) => ({ type: "Linked", links })),
                  ),
                )
              : $.model;
          }
          case "CheckInvite": {
            const slug = folderInviteSlug(model.linkInput);
            return slug
              ? execute(
                  model.props.api
                    .checkFolderInvite(slug)
                    .pipe(Effect.map((invite) => ({ type: "Invite", invite }))),
                )
              : $.evolve({ error: "Enter a Telegram folder invitation link." });
          }
          case "Updates":
            return message.invite.folderId === model.draft?.id
              ? $.evolve({ updates: message.invite })
              : $.model;
          case "Invite":
            return $.evolve({
              busy: false,
              page: "preview",
              invite: message.invite,
              selected: message.invite.peers
                .filter((person) => !message.invite.already.includes(person.peer.id))
                .map((person) => person.peer),
            });
          case "Join":
            return model.invite
              ? execute(
                  (model.invite.folderId !== undefined && !model.invite.slug
                    ? model.props.api.joinFolderUpdates(model.invite.folderId, model.selected)
                    : model.props.api.joinFolderInvite(model.invite.slug, model.selected)
                  ).pipe(
                    Effect.tap(() => Effect.sync(() => model.props.onJoined?.())),
                    Effect.as({
                      type: "Done",
                      page: "list",
                      notice:
                        model.invite.folderId !== undefined ? "Chats added." : "Folder added.",
                    }),
                  ),
                )
              : $.model;
        }
      },
    },
    view: (h, data) => {
      const model = { ...data, props: propsFor(h.props) };
      const title = model.props.initialInvite ? "Add Chat Folder" : "Chat Folders";
      return h.div
        .class("telegram-management-overlay")
        .attr("tabindex", "-1")
        .attr("role", "presentation")
        .onMount(modalFocus())
        .children(
          h.section
            .class(panelClass)
            .attr("role", "dialog")
            .attr("aria-modal", "true")
            .attr("aria-label", title)
            .children(
              h.header.class(panelHeaderClass).children(
                h.strong.children(title),
                h.button
                  .class(panelCloseButtonClass)
                  .attr("aria-label", "Close dialog")
                  .on("click", send({ type: "Close" }))
                  .children(icon(h, "x")),
              ),
              h.div.class("settings-scroll").children(
                (() => {
                  const draft = model.draft;
                  const picking = ["include", "exclude", "share", "preview"].includes(model.page);
                  const people: readonly (TelegramDialog | TelegramPeerSearchResult)[] =
                    model.page === "preview"
                      ? (model.invite?.peers ?? [])
                      : model.page === "share"
                        ? model.props.dialogs.filter(
                            (dialog) =>
                              dialog.peer.kind !== "user" &&
                              draft?.included.some((peer) => peer.id === dialog.peer.id),
                          )
                        : model.props.dialogs;
                  const selected =
                    model.page === "include"
                      ? (draft?.included ?? [])
                      : model.page === "exclude"
                        ? (draft?.excluded ?? [])
                        : model.selected;
                  return h.div
                    .class("folder-settings")
                    .attr("aria-busy", String(model.busy))
                    .children(
                      model.page !== "list" && !model.props.initialInvite
                        ? h.button
                            .class("folder-back")
                            .on("click", () =>
                              send({
                                type: "Page",
                                page: ["include", "exclude", "links", "delete"].includes(model.page)
                                  ? "edit"
                                  : model.page === "share"
                                    ? "links"
                                    : "list",
                              }),
                            )
                            .children(
                              h.img
                                .attr("alt", "")
                                .attr("aria-hidden", "true")
                                .attr("src", ArrowLeftIcon)
                                .attr("width", "18")
                                .attr("height", "18"),
                              model.page === "edit" ||
                                model.page === "join" ||
                                model.page === "preview"
                                ? "Chat Folders"
                                : "Back",
                            )
                        : null,
                      model.error
                        ? h.p.attr("role", "alert").class("folder-error").children(model.error)
                        : null,
                      model.notice
                        ? h.p.attr("role", "status").class("folder-help").children(model.notice)
                        : null,
                      model.page === "list"
                        ? [
                            model.folders.map((folder, index) =>
                              h.div
                                .class("folder-row")
                                .children(
                                  h.button
                                    .class("folder-main")
                                    .attr("data-folder-title", folder.title)
                                    .on("click", () => send({ type: "Open", folder }))
                                    .children(
                                      h.img
                                        .attr("alt", "")
                                        .attr("aria-hidden", "true")
                                        .attr("src", FolderIcon)
                                        .attr("width", "22")
                                        .attr("height", "22"),
                                      h.span.children(
                                        folder.title,
                                        h.small.children(
                                          folder.shared
                                            ? "Shared folder"
                                            : folder.categories.length
                                              ? folder.categories
                                                  .map((key) => labels[key])
                                                  .join(", ")
                                              : `${folder.included.length} selected chats`,
                                        ),
                                      ),
                                      h.img
                                        .attr("alt", "")
                                        .attr("aria-hidden", "true")
                                        .attr("src", ChevronRightIcon)
                                        .attr("width", "18")
                                        .attr("height", "18"),
                                    ),
                                  index > 0
                                    ? h.button
                                        .class("icon-button")
                                        .disabled(model.busy)
                                        .attr("title", `Move ${folder.title} up`)
                                        .attr("aria-label", String(`Move ${folder.title} up`))
                                        .on("click", () => send({ type: "Order", index }))
                                        .children(
                                          h.img
                                            .attr("alt", "")
                                            .attr("aria-hidden", "true")
                                            .attr("src", ArrowUpIcon)
                                            .attr("width", "18")
                                            .attr("height", "18"),
                                        )
                                    : null,
                                )
                                .key(String(folder.id)),
                            ),
                            h.button
                              .class("settings-navigation-row text-accent")
                              .attr("aria-label", "Create New Folder")
                              .on("click", () => send({ type: "Open" }))
                              .children(
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", PlusIcon)
                                  .attr("width", "22")
                                  .attr("height", "22"),
                                "Create New Folder",
                              ),
                            h.button
                              .class("settings-navigation-row")
                              .attr("aria-label", "Add Folder by Link")
                              .on("click", () => send({ type: "Page", page: "join" }))
                              .children(
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", LinkIcon)
                                  .attr("width", "22")
                                  .attr("height", "22"),
                                "Add Folder by Link",
                              ),
                          ].flat()
                        : null,
                      model.page === "edit" && draft
                        ? [
                            h.label.class("folder-field").children(
                              "Folder name",
                              h.input
                                .attr("aria-label", "Folder name")
                                .attr("maxlength", "24")
                                .value(draft.title)
                                .on("input", (event) =>
                                  send({ type: "Title", value: event.value }),
                                ),
                            ),
                            model.updates?.peers.length
                              ? h.button
                                  .class("settings-navigation-row")
                                  .attr("aria-label", "New Chats")
                                  .on("click", () =>
                                    send({ type: "Invite", invite: model.updates! }),
                                  )
                                  .children(
                                    h.img
                                      .attr("alt", "")
                                      .attr("aria-hidden", "true")
                                      .attr("src", PlusIcon)
                                      .attr("width", "20")
                                      .attr("height", "20"),
                                    h.span.children(
                                      "New Chats",
                                      h.small.children(
                                        String(model.updates.peers.length),
                                        " chats available to add",
                                      ),
                                    ),
                                    h.img
                                      .attr("alt", "")
                                      .attr("aria-hidden", "true")
                                      .attr("src", ChevronRightIcon)
                                      .attr("width", "18")
                                      .attr("height", "18"),
                                  )
                              : null,
                            h.button
                              .class("settings-navigation-row")
                              .attr("aria-label", "Included Chats")
                              .on("click", () => send({ type: "Page", page: "include" }))
                              .children(
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", PlusIcon)
                                  .attr("width", "20")
                                  .attr("height", "20"),
                                h.span.children(
                                  "Included Chats",
                                  h.small.children(
                                    draft.categories.map((key) => labels[key]).join(", ") ||
                                      `${draft.included.length} ${draft.included.length === 1 ? "chat" : "chats"}`,
                                  ),
                                ),
                                h.img
                                  .attr("alt", "")
                                  .attr("aria-hidden", "true")
                                  .attr("src", ChevronRightIcon)
                                  .attr("width", "18")
                                  .attr("height", "18"),
                              ),
                            !draft.shared
                              ? h.button
                                  .class("settings-navigation-row")
                                  .on("click", () => send({ type: "Page", page: "exclude" }))
                                  .children(
                                    h.span.children(
                                      "Excluded Chats",
                                      h.small.children(
                                        draft.exclusions.map((key) => labels[key]).join(", ") ||
                                          `${draft.excluded.length} chats`,
                                      ),
                                    ),
                                    h.img
                                      .attr("alt", "")
                                      .attr("aria-hidden", "true")
                                      .attr("src", ChevronRightIcon)
                                      .attr("width", "18")
                                      .attr("height", "18"),
                                  )
                              : null,
                            model.folders.some((folder) => folder.id === draft.id)
                              ? [
                                  h.button
                                    .class("settings-navigation-row")
                                    .disabled(model.busy || !model.props.online)
                                    .attr("aria-label", "Invite Links")
                                    .on("click", () => send({ type: "Links" }))
                                    .children(
                                      h.img
                                        .attr("alt", "")
                                        .attr("aria-hidden", "true")
                                        .attr("src", LinkIcon)
                                        .attr("width", "20")
                                        .attr("height", "20"),
                                      h.span.children("Invite Links"),
                                      h.img
                                        .attr("alt", "")
                                        .attr("aria-hidden", "true")
                                        .attr("src", ChevronRightIcon)
                                        .attr("width", "18")
                                        .attr("height", "18"),
                                    ),
                                  h.button
                                    .class("settings-navigation-row text-red-400")
                                    .on("click", () => send({ type: "Page", page: "delete" }))
                                    .children("Delete Folder"),
                                ].flat()
                              : null,
                            h.div.class("folder-footer").children(
                              h.button
                                .class("primary-button")
                                .disabled(model.busy || !model.props.online || !draft.title.trim())
                                .on("click", () => send({ type: "Save" }))
                                .children("Save"),
                            ),
                          ].flat()
                        : null,
                      picking
                        ? [
                            h.h3.children(
                              model.page === "include"
                                ? "Included Chats"
                                : model.page === "exclude"
                                  ? "Excluded Chats"
                                  : model.page === "share"
                                    ? "Share Folder"
                                    : model.invite?.title,
                            ),
                            model.page === "share"
                              ? h.label.class("folder-field").children(
                                  "Link name",
                                  h.input
                                    .value(model.linkTitle)
                                    .on("input", (event) =>
                                      send({ type: "LinkTitle", value: event.value }),
                                    ),
                                )
                              : null,
                            h.label.class("folder-field").children(
                              h.input
                                .attr("aria-label", "Search folder chats")
                                .attr("placeholder", "Search chats")
                                .value(model.query)
                                .on("input", (event) =>
                                  send({ type: "Query", value: event.value }),
                                ),
                            ),
                            !model.query &&
                            !draft?.shared &&
                            (model.page === "include" || model.page === "exclude")
                              ? (model.page === "include"
                                  ? folderCategories
                                  : folderExclusions
                                ).map((key) =>
                                  h.label.class("folder-choice").children(
                                    h.input
                                      .attr("type", "checkbox")
                                      .attr("aria-label", labels[key])
                                      .checked(
                                        Boolean(
                                          draft?.categories.includes(
                                            key as (typeof folderCategories)[number],
                                          ) ||
                                          draft?.exclusions.includes(
                                            key as (typeof folderExclusions)[number],
                                          ),
                                        ),
                                      )
                                      .on("change", () => send({ type: "ToggleFlag", key })),
                                    h.span.children(labels[key]),
                                  ),
                                )
                              : null,
                            people
                              .filter((person) =>
                                person.title
                                  .toLocaleLowerCase()
                                  .includes(model.query.toLocaleLowerCase()),
                              )
                              .map((person) =>
                                h.label
                                  .class("folder-choice")
                                  .children(
                                    h.input
                                      .attr("type", "checkbox")
                                      .disabled(
                                        model.page === "preview" &&
                                          Boolean(model.invite?.already.includes(person.peer.id)),
                                      )
                                      .checked(
                                        selected.some((peer) => peer.id === person.peer.id) ||
                                          (model.page === "preview" &&
                                            Boolean(
                                              model.invite?.already.includes(person.peer.id),
                                            )),
                                      )
                                      .on("change", () =>
                                        send({ type: "TogglePeer", peer: person.peer }),
                                      ),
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
                                        size: "sm",
                                        online: h.props.snapshot.online,
                                      },
                                    }),
                                    h.span.children(person.title),
                                  )
                                  .key(String(person.peer.id)),
                              ),
                            h.div.class("folder-footer").children(
                              h.button
                                .class("primary-button")
                                .disabled(
                                  model.busy ||
                                    ((model.page === "share" || model.page === "preview") &&
                                      (!model.props.online || !selected.length)),
                                )
                                .on("click", () =>
                                  send(
                                    model.page === "share"
                                      ? { type: "Export" }
                                      : model.page === "preview"
                                        ? { type: "Join" }
                                        : { type: "Page", page: "edit" },
                                  ),
                                )
                                .children(
                                  model.page === "share"
                                    ? "Create Link"
                                    : model.page === "preview"
                                      ? model.invite?.folderId !== undefined
                                        ? "Add Chats"
                                        : "Add Folder"
                                      : "Done",
                                ),
                            ),
                          ].flat()
                        : null,
                      model.page === "links"
                        ? [
                            h.h3.children("Invite Links"),
                            h.p
                              .class("folder-help")
                              .children(
                                "Share selected groups and channels with one link. People can choose which chats to join.",
                              ),
                            model.links.map((link) =>
                              h.div
                                .class("folder-link")
                                .children(
                                  h.strong.children(link.title || "Folder link"),
                                  h.input
                                    .attr("aria-label", "Folder invitation link")
                                    .attr("readonly", "")
                                    .value(link.url)
                                    .onMount(selectOnFocus()),
                                  h.button
                                    .on("click", send({ type: "CopyLink", url: link.url }))
                                    .children("Copy"),
                                  h.button
                                    .disabled(model.busy)
                                    .attr("aria-label", "Revoke")
                                    .on("click", () => send({ type: "Revoke", url: link.url }))
                                    .children("Revoke"),
                                )
                                .key(String(link.url)),
                            ),
                            draft?.categories.length ||
                            draft?.exclusions.length ||
                            draft?.excluded.length
                              ? h.p
                                  .class("folder-help")
                                  .children(
                                    "Sharing requires a folder with individually selected chats and no automatic filters or exclusions. Save those changes before creating a link.",
                                  )
                              : h.button
                                  .class("settings-navigation-row")
                                  .disabled(model.busy || !model.props.online)
                                  .attr("aria-label", "Create Invite Link")
                                  .on("click", () => send({ type: "Page", page: "share" }))
                                  .children(
                                    h.img
                                      .attr("alt", "")
                                      .attr("aria-hidden", "true")
                                      .attr("src", PlusIcon)
                                      .attr("width", "20")
                                      .attr("height", "20"),
                                    "Create Invite Link",
                                  ),
                          ].flat()
                        : null,
                      model.page === "join"
                        ? [
                            h.p
                              .class("folder-help")
                              .children(
                                "Paste a Telegram folder link to preview its chats before joining.",
                              ),
                            h.label.class("folder-field").children(
                              "Folder link",
                              h.input
                                .value(model.linkInput)
                                .attr("placeholder", "https://t.me/addlist/…")
                                .on("input", (event) =>
                                  send({ type: "Input", value: event.value }),
                                ),
                            ),
                            h.div.class("folder-footer").children(
                              h.button
                                .class("primary-button")
                                .disabled(model.busy || !model.props.online)
                                .on("click", () => send({ type: "CheckInvite" }))
                                .children("Preview Folder"),
                            ),
                          ].flat()
                        : null,
                      model.page === "delete"
                        ? [
                            h.p
                              .class("folder-help")
                              .children(
                                "Delete “",
                                draft?.title,
                                "”? Your chats and messages will be kept.",
                              ),
                            h.div.class("folder-footer").children(
                              h.button
                                .disabled(model.busy)
                                .on("click", () => send({ type: "Page", page: "edit" }))
                                .children("Cancel"),
                              h.button
                                .class("text-red-400")
                                .disabled(model.busy || !model.props.online)
                                .on("click", () => send({ type: "Delete" }))
                                .children("Delete Folder"),
                            ),
                          ].flat()
                        : null,
                    );
                })(),
              ),
            ),
        );
    },
  });
}
