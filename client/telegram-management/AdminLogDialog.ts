import { icon } from "../ui/controls";
import { createAvatar, avatarKey } from "./context";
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
import { Command, Mount, Component, Subscription, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Effect, Queue, Schema, Stream } from "effect";
import { activateFocusScope } from "../../telegram/src/ui/shared/focusScope";
import { panelClass, panelHeaderClass, panelCloseButtonClass } from "./context";
import { ClientProps, type ClientContext } from "./context";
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
const modelSchema = Schema.declare<State>(
  (s): s is State => typeof s === "object" && s !== null && "error" in s,
);
const action = Schema.declare<Message>(
  (s): s is Message => typeof s === "object" && s !== null && "type" in s,
);
const Msg = UiSchema.TaggedEnum({ Action: { event: action } });
const send = (event: Message) => Msg.Action({ event });
export function createAdminLogDialog(ctx: ClientContext) {
  const Avatar = createAvatar(ctx);
  const api = ctx.api;
  const propsFor = (p: ClientProps): Props => ({
    api,
    dialog: p.snapshot.dialogs.find((d) => d.peer.id === p.peerId)!,
    online: p.snapshot.online,
    close: () => ctx.openPanel("management"),
  });
  const focusDialog = Mount.make("Focus AdminLogDialog", { args: {} }, (root: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => activateFocusScope({ root, close: () => ctx.openPanel(""), modal: true })),
      (release) => Effect.sync(release),
    ).pipe(Effect.as(Component.noop)),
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
  const Def = Html.component({
    name: "AdminLogDialog",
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
        switch (message.type) {
          case "ToggleFilters":
            return $.evolve({ filtersOpen: !model.filtersOpen });
          case "Load":
          case "Query":
          case "Filter":
          case "Actor": {
            const more = message.type === "Load" && Boolean(message.more);
            const query = message.type === "Query" ? message.value : model.query;
            const filter = message.type === "Filter" ? message.value : model.filter;
            const actorId = message.type === "Actor" ? message.value : model.actorId;
            const beforeId = more ? model.page?.nextId : undefined;
            if (!model.props.online || (more && (!beforeId || model.loading))) return $.model;
            return $.evolve({
              query,
              filter,
              actorId,
              loading: true,
              error: "",
              page: message.type === "Load" ? model.page : undefined,
            }).run(
              Command.make(
                "admin-log" + "/" + model.props.dialog.peer.id,
                { args: {}, mode: "switch" },
                () =>
                  Effect.sleep(message.type === "Query" ? 200 : 0)
                    .pipe(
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
                    )
                    .pipe(Effect.map(send)),
              ).make({}),
            );
          }
          case "Loaded":
            return $.evolve({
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
            });
          case "Failed":
            return $.evolve({ loading: false, error: message.error });
        }
      },
    },
    view: (h, state) => {
      const model = { ...state, props: propsFor(h.props) };
      return h.div
        .class("telegram-management-overlay")
        .onMount(focusDialog())
        .children(
          h.section
            .class(panelClass + " admin-log-panel")
            .attr("role", "dialog")
            .attr("aria-modal", "true")
            .attr("aria-label", "Recent actions")
            .children(
              h.header.class(panelHeaderClass).children(
                h.button
                  .class("icon-button")
                  .attr("aria-label", "Back")
                  .on("click", () => {
                    model.props.close();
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
                h.strong.children("Recent actions"),
                h.button
                  .class(panelCloseButtonClass)
                  .attr("aria-label", "Close dialog")
                  .on("click", () => {
                    model.props.close();
                    return undefined;
                  })
                  .children(icon(h, "x")),
              ),
              h.div.class("admin-log-toolbar").children(
                h.input
                  .attr("aria-label", "Search recent actions")
                  .attr("placeholder", "Search")
                  .value(model.query)
                  .on("input", (event) => send({ type: "Query", value: event.value })),
                h.button
                  .class("icon-button")
                  .attr("aria-label", "Filter actions")
                  .attr("aria-expanded", String(model.filtersOpen))
                  .attr("title", "Filter actions")
                  .on("click", () => send({ type: "ToggleFilters" }))
                  .children(
                    h.img
                      .attr("alt", "")
                      .attr("aria-hidden", "true")
                      .attr("src", SlidersHorizontalIcon)
                      .attr("width", "20")
                      .attr("height", "20"),
                  ),
              ),
              model.filtersOpen
                ? h.div.class("admin-log-filters").children(
                    h.label.class("create-chat-field").children(
                      h.span.children("Action type"),
                      h.select
                        .value(model.filter)
                        .on("change", (event) =>
                          send({ type: "Filter", value: event.value as AdminLogFilter }),
                        )
                        .children(
                          filterOptions.map((option) =>
                            h.option
                              .attr("value", option.id)
                              .children(option.title)
                              .key(String(option.id)),
                          ),
                        ),
                    ),
                    h.label.class("create-chat-field").children(
                      h.span.children("Author"),
                      h.select
                        .value(model.actorId)
                        .on("change", (event) => send({ type: "Actor", value: event.value }))
                        .children(
                          h.option.attr("value", "").children("All authors"),
                          model.actors.map((actor) =>
                            h.option
                              .attr("value", actor.peer.id)
                              .children(actor.title)
                              .key(String(actor.peer.id)),
                          ),
                        ),
                    ),
                  )
                : model.filter !== "all" || model.actorId
                  ? h.p
                      .class("admin-log-filter-summary")
                      .children(
                        adminLogFilters[model.filter],
                        model.actorId
                          ? ` · ${model.actors.find((actor) => actor.peer.id === model.actorId)?.title ?? ""}`
                          : "",
                      )
                  : null,
              h.div
                .class("admin-log-body scroll-area")
                .attr("aria-busy", String(model.loading))
                .children(
                  h.p
                    .class("management-help")
                    .children("Recent changes, member activity and administrator actions."),
                  (model.page?.events ?? []).map((event) =>
                    h.article
                      .class("admin-log-event")
                      .attr("data-testid", "admin-log-event")
                      .children(
                        Avatar(h, {
                          key: avatarKey(
                            event.actor.peer.id,
                            event.actor.avatarId,
                            event.actor.hasAvatar,
                            h.props.snapshot.online,
                          ),
                          props: {
                            peer: event.actor.peer,
                            avatarId: event.actor.avatarId,
                            hasAvatar: event.actor.hasAvatar,
                            initials: event.actor.initials,
                            color: event.actor.color,
                            size: "sm",
                            online: h.props.snapshot.online,
                          },
                        }),
                        h.div.class("admin-log-content").children(
                          h.p.children(h.strong.children(event.actor.title), " ", event.action),
                          h.time
                            .attr("dateTime", new Date(event.date * 1000).toISOString())
                            .attr("title", new Date(event.date * 1000).toLocaleString())
                            .children(new Date(event.date * 1000).toLocaleString()),
                          event.details.length
                            ? h.details.children(
                                h.summary.children("Details"),
                                event.details.map((detail) =>
                                  h.div
                                    .class("admin-log-detail")
                                    .children(
                                      h.span.children(detail.label),
                                      h.p.children(detail.text),
                                    ),
                                ),
                              )
                            : null,
                        ),
                      )
                      .key(String(event.id)),
                  ),
                  !model.loading && !model.error && model.page && !model.page.events.length
                    ? h.p.class("join-requests-empty").children("No recent actions found")
                    : null,
                  model.loading ? h.p.attr("role", "status").children("Loading actions…") : null,
                  model.error
                    ? h.p.attr("role", "alert").class("text-sm text-red-400").children(model.error)
                    : null,
                  !model.props.online
                    ? h.p
                        .attr("role", "status")
                        .class("text-sm text-muted")
                        .children("Connect to Telegram to view recent actions.")
                    : null,
                  model.page?.nextId
                    ? h.button
                        .class("secondary-button")
                        .disabled(model.loading || !model.props.online)
                        .on("click", () => send({ type: "Load", more: true }))
                        .children("Earlier actions")
                    : null,
                ),
              undefined,
            ),
        );
    },
  });
}
