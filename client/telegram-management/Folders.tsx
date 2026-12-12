import { selectOnFocus } from "./inputFocus";
import { list, component, byKey, view } from "effectweb";
import { icon } from "../ui/controls";
import type { ChatFoldersApi } from "./folder-contract";
import { modalFocus } from "./modalFocus";
import {
  panelClass,
  panelHeaderClass,
  panelCloseButtonClass,
  Avatar,
  avatarKey,
  openPanelCommand,
  ClientProps,
  type ClientContext,
} from "./context";
import FolderIcon from "../ui/icons/folder.svg?url";
import PlusIcon from "../ui/icons/plus.svg?url";
import ArrowLeftIcon from "../ui/icons/arrow-left.svg?url";
import ArrowUpIcon from "../ui/icons/arrow-up.svg?url";
import ChevronRightIcon from "../ui/icons/chevron-right.svg?url";
import LinkIcon from "../ui/icons/link.svg?url";

import { Effect, Queue, Stream } from "effect";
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
const toggle = <T,>(values: T[], value: T) =>
  values.includes(value) ? values.filter((item) => item !== value) : [...values, value];
const togglePeer = (values: TelegramPeer[], peer: TelegramPeer) =>
  values.some((item) => item.id === peer.id)
    ? values.filter((item) => item.id !== peer.id)
    : [...values, peer];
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
  const api = ctx.api;
  const propsFor = (p: ClientProps): Props => ({
    api,
    online: p.snapshot.online,
    dialogs: p.snapshot.dialogs,
    ...(p.panel.startsWith("folder-invite:")
      ? { initialInvite: p.panel.slice(14), onJoined: () => ctx.openPanel("") }
      : {}),
  });
  const run = (work: Effect.Effect<Message, unknown>, name = "mutation") => ({
    key: "Telegram folder " + name,
    policy: "replace" as const,
    effect: work.pipe(
      Effect.match({
        onSuccess: (result) => result,
        onFailure: (error): Message => ({
          type: "Failed",
          error: error instanceof Error ? error.message : "Could not update folders.",
        }),
      }),
    ),
  });
  const changes = {
    key: "Telegram folder changes",
    stream: Stream.callback<Message>((queue) =>
      Effect.gen(function* () {
        const reload = () => Queue.offerUnsafe(queue, { type: "Load" });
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
  };

  return component<{ identity: string; data: ClientProps }, { state: State }, Message>(
    {
      identity: (input) => input.identity,
      init: ({ data: props }) => ({ state: initial(propsFor(props)) }),
      subscriptions: ({ props: { data: props } }) => byKey(props.snapshot.online ? [changes] : []),
      update: (current, message) => {
        const model = { ...current.state, props: propsFor(current.props.data) };
        const execute = (work: Effect.Effect<Message, unknown>, name?: string) => ({
          model: { ...current, state: { ...current.state, busy: true, error: "" } },
          commands: [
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
          ],
        });
        switch (message.type) {
          case "Close":
            return { model: current, commands: [openPanelCommand(ctx, "")] };
          case "CopyLink":
            return execute(
              Effect.tryPromise({
                try: () => navigator.clipboard.writeText(message.url),
                catch: (cause) => new Error("Could not copy link.", { cause }),
              }).pipe(Effect.as({ type: "Done", page: "links", notice: "Link copied." })),
            );
          case "Load":
            if (model.props.initialInvite && model.page === "join" && !model.invite)
              return execute(
                model.props.api
                  .checkFolderInvite(model.props.initialInvite)
                  .pipe(Effect.map((invite) => ({ type: "Invite", invite }))),
              );
            return {
              model: current,
              commands: [
                run(
                  model.props.api
                    .getChatFolders()
                    .pipe(Effect.map((folders) => ({ type: "Loaded", folders }))),
                  "load",
                ),
              ],
            };
          case "Loaded":
            return { model: { ...current, state: { ...current.state, folders: message.folders } } };
          case "Failed":
            return {
              model: { ...current, state: { ...current.state, busy: false, error: message.error } },
            };
          case "Done":
            return {
              model: {
                ...current,
                state: {
                  ...current.state,
                  busy: false,
                  page: message.page,
                  notice: message.notice ?? "",
                  folders: message.folders ?? model.folders,
                },
              },
            };
          case "Page":
            return {
              model: {
                ...current,
                state: {
                  ...current.state,
                  page: message.page,
                  query: "",
                  error: "",
                  selected:
                    message.page === "share"
                      ? (model.draft?.included.filter((peer) => peer.kind !== "user") ?? [])
                      : model.selected,
                },
              },
            };
          case "Open":
            return (() => {
              const changed: { model: typeof current } = {
                model: {
                  ...current,
                  state: {
                    ...current.state,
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
                  },
                },
              };
              return message.folder?.shared && model.props.online
                ? {
                    ...changed,
                    commands: [
                      run(
                        model.props.api
                          .getFolderUpdates(message.folder.id)
                          .pipe(Effect.map((invite): Message => ({ type: "Updates", invite }))),
                        "updates",
                      ),
                    ],
                  }
                : changed;
            })();
          case "Title":
            return {
              model: {
                ...current,
                state: {
                  ...current.state,
                  draft: model.draft ? { ...model.draft, title: message.value } : undefined,
                },
              },
            };
          case "Query":
            return { model: { ...current, state: { ...current.state, query: message.value } } };
          case "Input":
            return { model: { ...current, state: { ...current.state, linkInput: message.value } } };
          case "LinkTitle":
            return { model: { ...current, state: { ...current.state, linkTitle: message.value } } };
          case "ToggleFlag": {
            const draft = model.draft;
            if (!draft) return { model: current };
            return {
              model: {
                ...current,
                state: {
                  ...current.state,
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
                },
              },
            };
          }
          case "TogglePeer": {
            if (model.page === "share" || model.page === "preview")
              return {
                model: {
                  ...current,
                  state: { ...current.state, selected: togglePeer(model.selected, message.peer) },
                },
              };
            if (!model.draft) return { model: current };
            const key = model.page === "include" ? "included" : "excluded";
            const values = togglePeer(model.draft[key], message.peer);
            return {
              model: {
                ...current,
                state: {
                  ...current.state,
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
                },
              },
            };
          }
          case "Save":
            return model.draft
              ? execute(
                  model.props.api
                    .saveChatFolder(model.draft)
                    .pipe(Effect.as({ type: "Done", page: "list" })),
                )
              : { model: current };
          case "Delete":
            return model.draft
              ? execute(
                  model.props.api
                    .deleteChatFolder(model.draft.id)
                    .pipe(Effect.as({ type: "Done", page: "list" })),
                )
              : { model: current };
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
              : { model: current };
          case "Linked":
            return {
              model: {
                ...current,
                state: {
                  ...current.state,
                  links: message.links,
                  busy: false,
                  page: "links",
                  draft:
                    model.draft && message.links.length
                      ? { ...model.draft, shared: true }
                      : model.draft,
                },
              },
            };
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
              : { model: current };
          case "Revoke": {
            const slug = folderInviteSlug(message.url);
            return model.draft && slug
              ? execute(
                  model.props.api.deleteFolderLink(model.draft.id, slug).pipe(
                    Effect.andThen(model.props.api.getFolderLinks(model.draft.id)),
                    Effect.map((links) => ({ type: "Linked", links })),
                  ),
                )
              : { model: current };
          }
          case "CheckInvite": {
            const slug = folderInviteSlug(model.linkInput);
            return slug
              ? execute(
                  model.props.api
                    .checkFolderInvite(slug)
                    .pipe(Effect.map((invite) => ({ type: "Invite", invite }))),
                )
              : {
                  model: {
                    ...current,
                    state: { ...current.state, error: "Enter a Telegram folder invitation link." },
                  },
                };
          }
          case "Updates":
            return message.invite.folderId === model.draft?.id
              ? { model: { ...current, state: { ...current.state, updates: message.invite } } }
              : { model: current };
          case "Invite":
            return {
              model: {
                ...current,
                state: {
                  ...current.state,
                  busy: false,
                  page: "preview",
                  invite: message.invite,
                  selected: message.invite.peers
                    .filter((person) => !message.invite.already.includes(person.peer.id))
                    .map((person) => person.peer),
                },
              },
            };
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
              : { model: current };
        }
      },
    },
    view(({ props: { data: input }, state: data }, dispatch) => {
      const model = { ...data, props: propsFor(input) };
      const title = model.props.initialInvite ? "Add Chat Folder" : "Chat Folders";
      return (
        <div class="telegram-management-overlay" tabindex={-1} role="presentation" use={modalFocus}>
          <section class={panelClass} role="dialog" aria-modal="true" aria-label={title}>
            <header class={panelHeaderClass}>
              <strong>{title}</strong>
              <button
                class={panelCloseButtonClass}
                aria-label="Close dialog"
                onClick={() => {
                  dispatch({ type: "Close" });
                }}
              >
                {icon("x")}
              </button>
            </header>
            <div class="settings-scroll">
              {(() => {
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
                return (
                  <div class="folder-settings" aria-busy={String(model.busy)}>
                    {model.page !== "list" && !model.props.initialInvite ? (
                      <button
                        class="folder-back"
                        onClick={() => {
                          dispatch({
                            type: "Page",
                            page: ["include", "exclude", "links", "delete"].includes(model.page)
                              ? "edit"
                              : model.page === "share"
                                ? "links"
                                : "list",
                          });
                        }}
                      >
                        <img alt="" aria-hidden="true" src={ArrowLeftIcon} width={18} height={18} />
                        {model.page === "edit" || model.page === "join" || model.page === "preview"
                          ? "Chat Folders"
                          : "Back"}
                      </button>
                    ) : null}
                    {model.error ? (
                      <p role="alert" class="folder-error">
                        {model.error}
                      </p>
                    ) : null}
                    {model.notice ? (
                      <p role="status" class="folder-help">
                        {model.notice}
                      </p>
                    ) : null}
                    {model.page === "list"
                      ? [
                          list(
                            model.folders,
                            (folder) => folder.id,
                            (folder, index) => (
                              <div class="folder-row">
                                <button
                                  class="folder-main"
                                  data-folder-title={folder.title}
                                  onClick={() => {
                                    dispatch({ type: "Open", folder });
                                  }}
                                >
                                  <img
                                    alt=""
                                    aria-hidden="true"
                                    src={FolderIcon}
                                    width={22}
                                    height={22}
                                  />
                                  <span>
                                    {folder.title}
                                    <small>
                                      {folder.shared
                                        ? "Shared folder"
                                        : folder.categories.length
                                          ? folder.categories.map((key) => labels[key]).join(", ")
                                          : `${folder.included.length} selected chats`}
                                    </small>
                                  </span>
                                  <img
                                    alt=""
                                    aria-hidden="true"
                                    src={ChevronRightIcon}
                                    width={18}
                                    height={18}
                                  />
                                </button>
                                {index > 0 ? (
                                  <button
                                    class="icon-button"
                                    disabled={model.busy}
                                    title={`Move ${folder.title} up`}
                                    aria-label={String(`Move ${folder.title} up`)}
                                    onClick={() => {
                                      dispatch({ type: "Order", index });
                                    }}
                                  >
                                    <img
                                      alt=""
                                      aria-hidden="true"
                                      src={ArrowUpIcon}
                                      width={18}
                                      height={18}
                                    />
                                  </button>
                                ) : null}
                              </div>
                            ),
                          ),
                          <button
                            class="settings-navigation-row text-accent"
                            aria-label="Create New Folder"
                            onClick={() => {
                              dispatch({ type: "Open" });
                            }}
                          >
                            <img alt="" aria-hidden="true" src={PlusIcon} width={22} height={22} />
                            Create New Folder
                          </button>,
                          <button
                            class="settings-navigation-row"
                            aria-label="Add Folder by Link"
                            onClick={() => {
                              dispatch({ type: "Page", page: "join" });
                            }}
                          >
                            <img alt="" aria-hidden="true" src={LinkIcon} width={22} height={22} />
                            Add Folder by Link
                          </button>,
                        ].flat()
                      : null}
                    {model.page === "edit" && draft
                      ? [
                          <label class="folder-field">
                            Folder name
                            <input
                              aria-label="Folder name"
                              maxlength={24}
                              value={draft.title}
                              onInput={(event) => {
                                dispatch({ type: "Title", value: event.currentTarget.value });
                              }}
                            />
                          </label>,
                          model.updates?.peers.length ? (
                            <button
                              class="settings-navigation-row"
                              aria-label="New Chats"
                              onClick={() => {
                                dispatch({ type: "Invite", invite: model.updates! });
                              }}
                            >
                              <img
                                alt=""
                                aria-hidden="true"
                                src={PlusIcon}
                                width={20}
                                height={20}
                              />
                              <span>
                                New Chats
                                <small>
                                  {String(model.updates.peers.length)}
                                  {" chats available to add"}
                                </small>
                              </span>
                              <img
                                alt=""
                                aria-hidden="true"
                                src={ChevronRightIcon}
                                width={18}
                                height={18}
                              />
                            </button>
                          ) : null,
                          <button
                            class="settings-navigation-row"
                            aria-label="Included Chats"
                            onClick={() => {
                              dispatch({ type: "Page", page: "include" });
                            }}
                          >
                            <img alt="" aria-hidden="true" src={PlusIcon} width={20} height={20} />
                            <span>
                              Included Chats
                              <small>
                                {draft.categories.map((key) => labels[key]).join(", ") ||
                                  `${draft.included.length} ${draft.included.length === 1 ? "chat" : "chats"}`}
                              </small>
                            </span>
                            <img
                              alt=""
                              aria-hidden="true"
                              src={ChevronRightIcon}
                              width={18}
                              height={18}
                            />
                          </button>,
                          !draft.shared ? (
                            <button
                              class="settings-navigation-row"
                              onClick={() => {
                                dispatch({ type: "Page", page: "exclude" });
                              }}
                            >
                              <span>
                                Excluded Chats
                                <small>
                                  {draft.exclusions.map((key) => labels[key]).join(", ") ||
                                    `${draft.excluded.length} chats`}
                                </small>
                              </span>
                              <img
                                alt=""
                                aria-hidden="true"
                                src={ChevronRightIcon}
                                width={18}
                                height={18}
                              />
                            </button>
                          ) : null,
                          model.folders.some((folder) => folder.id === draft.id)
                            ? [
                                <button
                                  class="settings-navigation-row"
                                  disabled={model.busy || !model.props.online}
                                  aria-label="Invite Links"
                                  onClick={() => {
                                    dispatch({ type: "Links" });
                                  }}
                                >
                                  <img
                                    alt=""
                                    aria-hidden="true"
                                    src={LinkIcon}
                                    width={20}
                                    height={20}
                                  />
                                  <span>Invite Links</span>
                                  <img
                                    alt=""
                                    aria-hidden="true"
                                    src={ChevronRightIcon}
                                    width={18}
                                    height={18}
                                  />
                                </button>,
                                <button
                                  class="settings-navigation-row text-red-400"
                                  onClick={() => {
                                    dispatch({ type: "Page", page: "delete" });
                                  }}
                                >
                                  Delete Folder
                                </button>,
                              ].flat()
                            : null,
                          <div class="folder-footer">
                            <button
                              class="primary-button"
                              disabled={model.busy || !model.props.online || !draft.title.trim()}
                              onClick={() => {
                                dispatch({ type: "Save" });
                              }}
                            >
                              Save
                            </button>
                          </div>,
                        ].flat()
                      : null}
                    {picking
                      ? [
                          <h3>
                            {model.page === "include"
                              ? "Included Chats"
                              : model.page === "exclude"
                                ? "Excluded Chats"
                                : model.page === "share"
                                  ? "Share Folder"
                                  : model.invite?.title}
                          </h3>,
                          model.page === "share" ? (
                            <label class="folder-field">
                              Link name
                              <input
                                value={model.linkTitle}
                                onInput={(event) => {
                                  dispatch({ type: "LinkTitle", value: event.currentTarget.value });
                                }}
                              />
                            </label>
                          ) : null,
                          <label class="folder-field">
                            <input
                              aria-label="Search folder chats"
                              placeholder="Search chats"
                              value={model.query}
                              onInput={(event) => {
                                dispatch({ type: "Query", value: event.currentTarget.value });
                              }}
                            />
                          </label>,
                          !model.query &&
                          !draft?.shared &&
                          (model.page === "include" || model.page === "exclude")
                            ? list(
                                model.page === "include" ? folderCategories : folderExclusions,
                                (key) => (
                                  <label class="folder-choice">
                                    <input
                                      type="checkbox"
                                      aria-label={labels[key]}
                                      checked={Boolean(
                                        draft?.categories.includes(
                                          key as (typeof folderCategories)[number],
                                        ) ||
                                        draft?.exclusions.includes(
                                          key as (typeof folderExclusions)[number],
                                        ),
                                      )}
                                      onChange={() => {
                                        dispatch({ type: "ToggleFlag", key });
                                      }}
                                    />
                                    <span>{labels[key]}</span>
                                  </label>
                                ),
                              )
                            : null,
                          list(
                            people.filter((person) =>
                              person.title
                                .toLocaleLowerCase()
                                .includes(model.query.toLocaleLowerCase()),
                            ),
                            (person) => person.peer.id,
                            (person) => (
                              <label class="folder-choice">
                                <input
                                  type="checkbox"
                                  disabled={
                                    model.page === "preview" &&
                                    Boolean(model.invite?.already.includes(person.peer.id))
                                  }
                                  checked={
                                    selected.some((peer) => peer.id === person.peer.id) ||
                                    (model.page === "preview" &&
                                      Boolean(model.invite?.already.includes(person.peer.id)))
                                  }
                                  onChange={() => {
                                    dispatch({ type: "TogglePeer", peer: person.peer });
                                  }}
                                />
                                <Avatar
                                  account={input.account}
                                  identity={avatarKey(
                                    person.peer.id,
                                    person.avatarId,
                                    person.hasAvatar,
                                    input.snapshot.online,
                                  )}
                                  data={{
                                    peer: person.peer,
                                    avatarId: person.avatarId,
                                    hasAvatar: person.hasAvatar,
                                    initials: person.initials,
                                    color: person.color,
                                    size: "sm",
                                    online: input.snapshot.online,
                                  }}
                                />
                                <span>{person.title}</span>
                              </label>
                            ),
                          ),
                          <div class="folder-footer">
                            <button
                              class="primary-button"
                              disabled={
                                model.busy ||
                                ((model.page === "share" || model.page === "preview") &&
                                  (!model.props.online || !selected.length))
                              }
                              onClick={() => {
                                dispatch(
                                  model.page === "share"
                                    ? { type: "Export" }
                                    : model.page === "preview"
                                      ? { type: "Join" }
                                      : { type: "Page", page: "edit" },
                                );
                              }}
                            >
                              {model.page === "share"
                                ? "Create Link"
                                : model.page === "preview"
                                  ? model.invite?.folderId !== undefined
                                    ? "Add Chats"
                                    : "Add Folder"
                                  : "Done"}
                            </button>
                          </div>,
                        ].flat()
                      : null}
                    {model.page === "links"
                      ? [
                          <h3>Invite Links</h3>,
                          <p class="folder-help">
                            Share selected groups and channels with one link. People can choose
                            which chats to join.
                          </p>,
                          list(
                            model.links,
                            (link) => link.url,
                            (link) => (
                              <div class="folder-link">
                                <strong>{link.title || "Folder link"}</strong>
                                <input
                                  aria-label="Folder invitation link"
                                  readonly={true}
                                  value={link.url}
                                  use={selectOnFocus}
                                />
                                <button
                                  onClick={() => {
                                    dispatch({ type: "CopyLink", url: link.url });
                                  }}
                                >
                                  Copy
                                </button>
                                <button
                                  disabled={model.busy}
                                  aria-label="Revoke"
                                  onClick={() => {
                                    dispatch({ type: "Revoke", url: link.url });
                                  }}
                                >
                                  Revoke
                                </button>
                              </div>
                            ),
                          ),
                          draft?.categories.length ||
                          draft?.exclusions.length ||
                          draft?.excluded.length ? (
                            <p class="folder-help">
                              Sharing requires a folder with individually selected chats and no
                              automatic filters or exclusions. Save those changes before creating a
                              link.
                            </p>
                          ) : (
                            <button
                              class="settings-navigation-row"
                              disabled={model.busy || !model.props.online}
                              aria-label="Create Invite Link"
                              onClick={() => {
                                dispatch({ type: "Page", page: "share" });
                              }}
                            >
                              <img
                                alt=""
                                aria-hidden="true"
                                src={PlusIcon}
                                width={20}
                                height={20}
                              />
                              Create Invite Link
                            </button>
                          ),
                        ].flat()
                      : null}
                    {model.page === "join"
                      ? [
                          <p class="folder-help">
                            Paste a Telegram folder link to preview its chats before joining.
                          </p>,
                          <label class="folder-field">
                            Folder link
                            <input
                              value={model.linkInput}
                              placeholder="https://t.me/addlist/…"
                              onInput={(event) => {
                                dispatch({ type: "Input", value: event.currentTarget.value });
                              }}
                            />
                          </label>,
                          <div class="folder-footer">
                            <button
                              class="primary-button"
                              disabled={model.busy || !model.props.online}
                              onClick={() => {
                                dispatch({ type: "CheckInvite" });
                              }}
                            >
                              Preview Folder
                            </button>
                          </div>,
                        ].flat()
                      : null}
                    {model.page === "delete"
                      ? [
                          <p class="folder-help">
                            {"Delete “"}
                            {draft?.title}
                            {"”? Your chats and messages will be kept."}
                          </p>,
                          <div class="folder-footer">
                            <button
                              disabled={model.busy}
                              onClick={() => {
                                dispatch({ type: "Page", page: "edit" });
                              }}
                            >
                              Cancel
                            </button>
                            <button
                              class="text-red-400"
                              disabled={model.busy || !model.props.online}
                              onClick={() => {
                                dispatch({ type: "Delete" });
                              }}
                            >
                              Delete Folder
                            </button>
                          </div>,
                        ].flat()
                      : null}
                  </div>
                );
              })()}
            </div>
          </section>
        </div>
      );
    }),
  );
}
