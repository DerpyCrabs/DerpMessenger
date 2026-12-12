import { domMount, sequence, list, component, byKey, view } from "effectweb";
import { icon } from "../ui/controls";
import {
  Avatar,
  avatarKey,
  panelClass,
  panelHeaderClass,
  panelCloseButtonClass,
  ClientProps,
  type ClientContext,
} from "./context";
import ArrowLeftIcon from "../ui/icons/arrow-left.svg?url";
import SlidersHorizontalIcon from "../ui/icons/sliders-horizontal.svg?url";
import type { EffectMessagingClient } from "./group-api";
import {
  adminLogFilters,
  type AdminLogFilter,
  type AdminLogPage,
  type AdminLogActor,
} from "../../telegram/src/telegram/adminLog";
import type { TelegramPeer, TelegramDialog } from "../../telegram/src/telegram/types";

import { Effect, Queue, Stream } from "effect";
import { activateFocusScope } from "../../telegram/src/ui/shared/focusScope";
interface Props {
  api: EffectMessagingClient;
  dialog: TelegramDialog;
  online: boolean;
  close: () => void;
}
interface State {
  query: string;
  filter: AdminLogFilter;
  actorId: string;
  actors: AdminLogActor[];
  filtersOpen: boolean;
  page: AdminLogPage | undefined;
  loading: boolean;
  error: string;
}
type Message =
  | { type: "Load"; more?: boolean }
  | { type: "Query"; value: string }
  | { type: "Filter"; value: AdminLogFilter }
  | { type: "Actor"; value: string }
  | { type: "ToggleFilters" }
  | { type: "Loaded"; page: AdminLogPage; more: boolean; actors: AdminLogActor[] }
  | { type: "Failed"; error: string };
const loadAuthors = Effect.fn("AdminLog.loadAuthors")(function* (
  api: EffectMessagingClient,
  peer: TelegramPeer,
) {
  const actors: AdminLogActor[] = [];
  let offset: number | undefined;
  do {
    const page = yield* api.getManagedParticipants(peer, "admins", "", offset);
    actors.push(...page.people);
    if (page.nextOffset === undefined || page.nextOffset === offset) break;
    offset = page.nextOffset;
  } while (true);
  return actors;
});
const filterOptions = Object.entries(adminLogFilters).map(([id, title]) => ({
  id: id as AdminLogFilter,
  title,
}));
export function createAdminLogDialog(ctx: ClientContext) {
  const api = ctx.api;
  const propsFor = (p: ClientProps): Props => ({
    api,
    dialog: p.snapshot.dialogs.find((d) => d.peer.id === p.peerId)!,
    online: p.snapshot.online,
    close: () => ctx.openPanel("management"),
  });
  const focusDialog = domMount((root: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => activateFocusScope({ root, close: () => ctx.openPanel(""), modal: true })),
      (release) => Effect.sync(release),
    ).pipe(Effect.as(undefined)),
  );
  const initial: () => State = () => ({
    query: "",
    filter: "all",
    actorId: "",
    actors: [],
    filtersOpen: false,
    page: undefined,
    loading: false,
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
        switch (message.type) {
          case "ToggleFilters":
            return {
              model: { ...current, state: { ...current.state, filtersOpen: !model.filtersOpen } },
            };
          case "Load":
          case "Query":
          case "Filter":
          case "Actor": {
            const more = message.type === "Load" && Boolean(message.more);
            const query = message.type === "Query" ? message.value : model.query;
            const filter = message.type === "Filter" ? message.value : model.filter;
            const actorId = message.type === "Actor" ? message.value : model.actorId;
            const beforeId = more ? model.page?.nextId : undefined;
            if (!model.props.online || (more && (!beforeId || model.loading)))
              return { model: current };
            return {
              model: {
                ...current,
                state: {
                  ...current.state,
                  query,
                  filter,
                  actorId,
                  loading: true,
                  error: "",
                  page: message.type === "Load" ? model.page : undefined,
                },
              },
              commands: [
                {
                  key: "admin-log" + "/" + model.props.dialog.peer.id,
                  policy: "replace" as const,
                  effect: Effect.sleep(message.type === "Query" ? 200 : 0).pipe(
                    Effect.andThen(
                      model.props.api.getAdminLog(model.props.dialog.peer, {
                        query,
                        filter,
                        ...(beforeId ? { beforeId } : {}),
                        ...(actorId
                          ? (() => {
                              const found = model.actors.find((actor) => actor.peer.id === actorId);
                              return found ? { actor: found.peer } : {};
                            })()
                          : {}),
                      }),
                    ),
                    Effect.flatMap((page) =>
                      (message.type === "Load" && !more
                        ? loadAuthors(model.props.api, model.props.dialog.peer).pipe(
                            Effect.catch(() => Effect.succeed([] as AdminLogActor[])),
                          )
                        : Effect.succeed([] as AdminLogActor[])
                      ).pipe(Effect.map((actors) => ({ page, actors }))),
                    ),
                    Effect.match({
                      onSuccess: ({ page, actors }): Message => ({
                        type: "Loaded",
                        page,
                        more,
                        actors,
                      }),
                      onFailure: (error): Message => ({ type: "Failed", error: error.message }),
                    }),
                  ),
                },
              ],
            };
          }
          case "Loaded":
            return {
              model: {
                ...current,
                state: {
                  ...current.state,
                  loading: false,
                  actors: [
                    ...new Map(
                      [
                        ...model.actors,
                        ...message.actors,
                        ...message.page.events.map((event) => event.actor),
                      ].map((actor) => [actor.peer.id, actor]),
                    ).values(),
                  ],
                  page: {
                    ...message.page,
                    events: message.more
                      ? [
                          ...new Map(
                            [...(model.page?.events ?? []), ...message.page.events].map((event) => [
                              event.id,
                              event,
                            ]),
                          ).values(),
                        ]
                      : message.page.events,
                  },
                },
              },
            };
          case "Failed":
            return {
              model: {
                ...current,
                state: { ...current.state, loading: false, error: message.error },
              },
            };
        }
      },
    },
    view(({ props: { data: input }, state }, dispatch) => {
      const model = { ...state, props: propsFor(input) };
      return (
        <div class="telegram-management-overlay" use={focusDialog}>
          <section
            class={panelClass + " admin-log-panel"}
            role="dialog"
            aria-modal="true"
            aria-label="Recent actions"
          >
            <header class={panelHeaderClass}>
              <button
                class="icon-button"
                aria-label="Back"
                onClick={() => {
                  model.props.close();
                }}
              >
                <img alt="" aria-hidden="true" src={ArrowLeftIcon} width={20} height={20} />
              </button>
              <strong>Recent actions</strong>
              <button
                class={panelCloseButtonClass}
                aria-label="Close dialog"
                onClick={() => {
                  model.props.close();
                }}
              >
                {icon("x")}
              </button>
            </header>
            <div class="admin-log-toolbar">
              <input
                aria-label="Search recent actions"
                placeholder="Search"
                value={model.query}
                onInput={(event) => {
                  dispatch({ type: "Query", value: event.currentTarget.value });
                }}
              />
              <button
                class="icon-button"
                aria-label="Filter actions"
                aria-expanded={String(model.filtersOpen)}
                title="Filter actions"
                onClick={() => {
                  dispatch({ type: "ToggleFilters" });
                }}
              >
                <img alt="" aria-hidden="true" src={SlidersHorizontalIcon} width={20} height={20} />
              </button>
            </div>
            {model.filtersOpen ? (
              <div class="admin-log-filters">
                <label class="create-chat-field">
                  <span>Action type</span>
                  <select
                    value={model.filter}
                    onChange={(event) => {
                      dispatch({
                        type: "Filter",
                        value: event.currentTarget.value as AdminLogFilter,
                      });
                    }}
                  >
                    {list(
                      filterOptions,
                      (option) => option.id,
                      (option) => (
                        <option value={option.id}>{option.title}</option>
                      ),
                    )}
                  </select>
                </label>
                <label class="create-chat-field">
                  <span>Author</span>
                  <select
                    value={model.actorId}
                    onChange={(event) => {
                      dispatch({ type: "Actor", value: event.currentTarget.value });
                    }}
                  >
                    <option value="">All authors</option>
                    {list(
                      model.actors,
                      (actor) => actor.peer.id,
                      (actor) => (
                        <option value={actor.peer.id}>{actor.title}</option>
                      ),
                    )}
                  </select>
                </label>
              </div>
            ) : model.filter !== "all" || model.actorId ? (
              <p class="admin-log-filter-summary">
                {adminLogFilters[model.filter]}
                {model.actorId
                  ? ` · ${model.actors.find((actor) => actor.peer.id === model.actorId)?.title ?? ""}`
                  : ""}
              </p>
            ) : null}
            <div class="admin-log-body scroll-area" aria-busy={String(model.loading)}>
              <p class="management-help">
                Recent changes, member activity and administrator actions.
              </p>
              {list(
                model.page?.events ?? [],
                (event) => event.id,
                (event) => (
                  <article class="admin-log-event" data-testid="admin-log-event">
                    <Avatar
                      account={input.account}
                      identity={avatarKey(
                        event.actor.peer.id,
                        event.actor.avatarId,
                        event.actor.hasAvatar,
                        input.snapshot.online,
                      )}
                      data={{
                        peer: event.actor.peer,
                        avatarId: event.actor.avatarId,
                        hasAvatar: event.actor.hasAvatar,
                        initials: event.actor.initials,
                        color: event.actor.color,
                        size: "sm",
                        online: input.snapshot.online,
                      }}
                    />
                    <div class="admin-log-content">
                      <p>
                        <strong>{event.actor.title}</strong> {event.action}
                      </p>
                      <time
                        dateTime={new Date(event.date * 1000).toISOString()}
                        title={new Date(event.date * 1000).toLocaleString()}
                      >
                        {new Date(event.date * 1000).toLocaleString()}
                      </time>
                      {event.details.length ? (
                        <details>
                          <summary>Details</summary>
                          {list(sequence(event.details), (detail) => (
                            <div class="admin-log-detail">
                              <span>{detail.label}</span>
                              <p>{detail.text}</p>
                            </div>
                          ))}
                        </details>
                      ) : null}
                    </div>
                  </article>
                ),
              )}
              {!model.loading && !model.error && model.page && !model.page.events.length ? (
                <p class="join-requests-empty">No recent actions found</p>
              ) : null}
              {model.loading ? <p role="status">{"Loading actions…"}</p> : null}
              {model.error ? (
                <p role="alert" class="text-sm text-red-400">
                  {model.error}
                </p>
              ) : null}
              {!model.props.online ? (
                <p role="status" class="text-sm text-muted">
                  Connect to Telegram to view recent actions.
                </p>
              ) : null}
              {model.page?.nextId ? (
                <button
                  class="secondary-button"
                  disabled={model.loading || !model.props.online}
                  onClick={() => {
                    dispatch({ type: "Load", more: true });
                  }}
                >
                  Earlier actions
                </button>
              ) : null}
            </div>
            {undefined}
          </section>
        </div>
      );
    }),
  );
}
