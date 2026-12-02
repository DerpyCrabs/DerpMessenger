import { UiSchema, type View } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { brand, initials, telegramAvatar } from "../messages";
import { button, icon, tool, type ViewHelper } from "../ui/controls";
import { contains } from "../ui/folder-dialog";
import { resizeHandle } from "../ui/pane-sizing";
import { SearchFiltersSchema } from "./model";
import type { Account, Chat, Folder, Message } from "../types";
import { formatShortDate } from "./conversation";

// ---------------------------------------------------------------------------
// WorkspaceSearchPanel (@effect/ui component)
// ---------------------------------------------------------------------------

const SearchFilterKey = Schema.Literals(["accountId", "kind", "minDate", "maxDate", "fromPeerId"]);

const SearchHitSchema = Schema.Struct({
  chatId: Schema.String,
  messageId: Schema.String,
  heading: Schema.String,
  dateLabel: Schema.String,
  text: Schema.String,
});

const SearchMsg = UiSchema.TaggedEnum({
  Close: {},
  ToggleFilters: {},
  ToggleScope: {},
  UpdateTerm: { term: Schema.String },
  UpdateFilter: { key: SearchFilterKey, value: Schema.String },
  Submit: {},
  LoadMore: {},
  SelectResult: { chatId: Schema.String, messageId: Schema.String },
});

export const SearchEvents = UiSchema.TaggedEnum({
  Close: {},
  ToggleFilters: {},
  ToggleScope: {},
  UpdateTerm: { term: Schema.String },
  UpdateFilter: { key: SearchFilterKey, value: Schema.String },
  Submit: {},
  LoadMore: {},
  SelectResult: { chatId: Schema.String, messageId: Schema.String },
});

export const WorkspaceSearchPanel = Html.component({
  name: "WorkspaceSearchPanel",
  props: Schema.Struct({
    term: Schema.String,
    global: Schema.Boolean,
    filtersOpen: Schema.Boolean,
    chatName: Schema.String,
    isTelegram: Schema.Boolean,
    accounts: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String })),
    senders: Schema.Array(Schema.Struct({ id: Schema.String, author: Schema.String })),
    filters: SearchFiltersSchema,
    busy: Schema.Boolean,
    warnings: Schema.String,
    hasCursor: Schema.Boolean,
    hits: Schema.Array(SearchHitSchema),
  }),
  model: Schema.Struct({}),
  message: SearchMsg,
  events: SearchEvents,
}).make({
  init: () => ({}),
  update: ($, msg) =>
    SearchMsg.match(msg, {
      Close: () => $.emit(SearchEvents.Close()),
      ToggleFilters: () => $.emit(SearchEvents.ToggleFilters()),
      ToggleScope: () => $.emit(SearchEvents.ToggleScope()),
      UpdateTerm: ({ term }) => $.emit(SearchEvents.UpdateTerm({ term })),
      UpdateFilter: ({ key, value }) => $.emit(SearchEvents.UpdateFilter({ key, value })),
      Submit: () => $.emit(SearchEvents.Submit()),
      LoadMore: () => $.emit(SearchEvents.LoadMore()),
      SelectResult: ({ chatId, messageId }) =>
        $.emit(SearchEvents.SelectResult({ chatId, messageId })),
    }),
  view: (h) => {
    const p = h.props;
    return h.section.class("workspace-search").children(
      h.form
        .attr("data-form", "search")
        .attr("data-eui-form", "1")
        .on("submit", SearchMsg.Submit())
        .children(
          h.header.children(
            h.button
              .attr("type", "button")
              .class("tool ")
              .attr("data-action", "close-search")
              .attr("data-eui-action", "1")
              .attr("aria-label", "Back to chats")
              .attr("title", "Back to chats")
              .on("click", SearchMsg.Close())
              .children(icon(h, "chevron-left")),
            h.label.class("inbox-search").children(
              icon(h, "search"),
              h.input
                .attr("type", "search")
                .attr("name", "term")
                .attr("aria-label", "Search messages")
                .attr("placeholder", p.global ? "Search all chats" : "Search this chat")
                .value(p.term)
                .on("input", ({ value }) => SearchMsg.UpdateTerm({ term: value })),
            ),
            h.button
              .attr("type", "button")
              .class("tool ")
              .attr("data-action", "search-filters")
              .attr("data-eui-action", "1")
              .attr("aria-label", "Search filters")
              .attr("title", "Search filters")
              .attr("aria-expanded", String(p.filtersOpen))
              .on("click", SearchMsg.ToggleFilters())
              .children(icon(h, "sliders-horizontal")),
          ),
          p.filtersOpen &&
            h.div.class("search-filters").children(
              h.button
                .attr("type", "button")
                .attr("data-action", "search-scope")
                .attr("data-eui-action", "1")
                .on("click", SearchMsg.ToggleScope())
                .children(p.global ? "All chats" : p.chatName || "This chat"),
              p.global &&
                h.label.children(
                  "Account",
                  h.select
                    .attr("name", "accountId")
                    .value(p.filters.accountId)
                    .on("change", ({ value }) =>
                      SearchMsg.UpdateFilter({ key: "accountId", value }),
                    )
                    .children(
                      ...[{ id: "", name: "All accounts" }, ...p.accounts].map((a) =>
                        h.option.attr("value", a.id).children(a.name),
                      ),
                    ),
                ),
              h.label.children(
                "Type",
                h.select
                  .attr("name", "kind")
                  .value(p.filters.kind)
                  .on("change", ({ value }) => SearchMsg.UpdateFilter({ key: "kind", value }))
                  .children(
                    ...["", "photos", "videos", "files", "audio", "links", "voice", "gifs"].map(
                      (k) => h.option.attr("value", k).children(k || "All types"),
                    ),
                  ),
              ),
              ...(
                [
                  ["minDate", "From date"],
                  ["maxDate", "To date"],
                ] as const
              ).map(([key, label]) =>
                h.label.children(
                  label,
                  h.input
                    .attr("type", "date")
                    .attr("name", key)
                    .value(p.filters[key])
                    .on("change", ({ value }) => SearchMsg.UpdateFilter({ key, value })),
                ),
              ),
              p.isTelegram &&
                !p.global &&
                h.label.children(
                  "Sender",
                  h.select
                    .attr("name", "fromPeerId")
                    .value(p.filters.fromPeerId)
                    .on("change", ({ value }) =>
                      SearchMsg.UpdateFilter({ key: "fromPeerId", value }),
                    )
                    .children(
                      h.option.attr("value", "").children("Anyone"),
                      ...p.senders.map((s) => h.option.attr("value", s.id).children(s.author)),
                    ),
                ),
            ),
        ),
      h.div.class("search-hits").children(
        p.busy && h.p.children("Searching…"),
        p.warnings && h.p.attr("role", "status").children(p.warnings),
        p.hasCursor &&
          h.button
            .attr("type", "button")
            .attr("data-action", "search-more")
            .attr("data-eui-action", "1")
            .on("click", SearchMsg.LoadMore())
            .children("More results"),
        !p.busy && p.term && !p.hits.length && h.p.children("No matching messages"),
        ...p.hits.map((hit) =>
          h.button
            .attr("type", "button")
            .attr("data-action", "search-result")
            .attr("data-value", JSON.stringify([hit.chatId, hit.messageId]))
            .attr("data-eui-action", "1")
            .on("click", SearchMsg.SelectResult({ chatId: hit.chatId, messageId: hit.messageId }))
            .children(
              h.span
                .class("hit-copy")
                .children(
                  h.strong.children(hit.heading),
                  h.time.children(hit.dateLabel),
                  h.span.children(hit.text),
                ),
            ),
        ),
      ),
    );
  },
});

// ---------------------------------------------------------------------------
// Sidebar renderer
// ---------------------------------------------------------------------------

export function isChatUnread(c: Chat) {
  return Boolean(
    (c.unread && c.unread > 0) ||
      c.unreadMark ||
      (c.unreadMentions && c.unreadMentions > 0) ||
      (c.unreadReactions && c.unreadReactions > 0) ||
      (c.unreadThreads && c.unreadThreads.length > 0),
  );
}

/**
 * Important unread (warrants a prominent blue counter on the account switcher):
 * - Rocket.Chat Direct messages: any unread or unreadMark or unreadThreads (unless muted)
 * - Rocket.Chat Channels / Private rooms: ONLY explicit unread/mentions/participating threads
 *   (NOT passive `unreadMark` with `unread === 0`, which Rocket.Chat treats as low-priority activity)
 * - Telegram: any unmuted unread chat
 */
export function isImportantUnread(c: Chat) {
  if (c.muted || c.archived) return false;
  if (c.source === "Rocket.Chat") {
    if (c.type === "Direct message") return isChatUnread(c);
    return Boolean(
      (c.unread && c.unread > 0) ||
        (c.unreadMentions && c.unreadMentions > 0) ||
        (c.unreadThreads && c.unreadThreads.length > 0),
    );
  }
  return isChatUnread(c);
}

function isSidebarOutgoingRead(
  last: NonNullable<Chat["lastMessage"]>,
  chat: Chat,
) {
  if (chat.readOutboxMaxId !== undefined) {
    const id = Number(last.id);
    return Number.isFinite(id) && id > 0 && id <= chat.readOutboxMaxId;
  }
  if (typeof last.raw?.unread === "boolean") {
    return !last.raw.unread;
  }
  return false;
}

export interface SidebarRenderParams<Msg> {
  readonly chats: readonly Chat[];
  readonly accounts: readonly Account[];
  readonly availableFolders: readonly Folder[];
  readonly selectedChat?: Chat;
  readonly activeChatId: string;
  readonly accountFilter: string;
  readonly folderFilter: string;
  readonly archiveView: boolean;
  readonly unreadOnly?: boolean;
  readonly query: string;
  readonly initialized: boolean;
  readonly pendingPreviews: ReadonlyMap<string, Message>;
  readonly windowRange: { start: number; end: number; before: number; after: number };
  readonly topicsEnabled: boolean;
  readonly topicsView: unknown;
  readonly searchOpen: boolean;
  readonly searchPanelView: unknown;
  readonly _msgBrand?: Msg;
}

export function buildSearchHits(
  hits: readonly Message[],
  chats: readonly Chat[],
  activeChatId: string,
  global: boolean,
) {
  return hits.map((m) => ({
    chatId: m.chatId || activeChatId,
    messageId: m.id,
    heading: global ? chats.find((c) => c.id === m.chatId)?.name || m.author : m.author,
    dateLabel: formatShortDate(m.timestamp),
    text: m.text,
  }));
}

export function renderSidebar<Msg>(
  h: ViewHelper<Msg>,
  p: SidebarRenderParams<Msg>,
): View.Content<Msg, never> {
  const selectedFolder = p.availableFolders.find((f) => f.id === p.folderFilter);
  const scoped = p.chats.filter(
    (c) =>
      (!p.accountFilter || c.accountId === p.accountFilter) &&
      (selectedFolder ? contains(selectedFolder, c) : !!c.archived === p.archiveView),
  );
  const unreadChatsCount = scoped.filter(isChatUnread).length;
  const searchNeedle = p.query.trim().toLowerCase();
  const visible = scoped.filter(
    (c) =>
      (!p.unreadOnly || isChatUnread(c) || c.id === p.activeChatId) &&
      c.name.toLowerCase().includes(searchNeedle),
  );
  const range = p.windowRange;
  const spacer = (size: number, key: string) =>
    size > 0 && h.div.key(key).attr("aria-hidden", "true").style({ height: size + "px" });

  return h.aside
    .class("sidebar")
    .attr("id", "sidebar-pane")
    .children(
      resizeHandle(h, "sidebar"),
      p.searchOpen && (p.searchPanelView as View.Content<Msg, never>),
      p.availableFolders.length > 0 &&
        h.div
          .class("folder-rail")
          .attr("aria-label", "Chat folders")
          .children(
            ...[{ id: "", name: "All chats" }, ...p.availableFolders].map((f) => {
              const unreadCount = p.chats
                .filter(
                  (chat) =>
                    (!p.accountFilter || chat.accountId === p.accountFilter) &&
                    !chat.muted &&
                    (f.id ? contains(f as Folder, chat) : !chat.archived),
                )
                .reduce((sum, chat) => sum + (chat.unread || 0), 0);
              return button(
                h,
                "",
                "folder",
                f.id,
                f.id === p.folderFilter && !p.archiveView ? "selected" : "",
              )
                .attr("aria-label", f.name)
                .attr("aria-pressed", String(f.id === p.folderFilter && !p.archiveView))
                .attr("title", f.name)
                .children(
                  icon(h, f.id ? "folders" : "messages-square"),
                  h.span.children(f.id ? f.name : "All"),
                  unreadCount > 0 &&
                    h.span
                      .class("rail-badge")
                      .attr("aria-hidden", "true")
                      .children(unreadCount > 99 ? "99+" : String(unreadCount)),
                );
            }),
          ),
      p.topicsEnabled && (p.topicsView as View.Content<Msg, never>),
      !p.topicsEnabled &&
        h.div.class("list-controls").children(
          h.label.class("inbox-search").children(
            icon(h, "search"),
            h.input
              .attr("type", "search")
              .attr("name", "search")
              .attr("placeholder", p.archiveView ? "Search archived chats" : "Search chats")
              .attr("aria-label", "Search chats")
              .attr("value", p.query),
          ),
          button(
            h,
            "",
            "unread-filter",
            "",
            "unread-filter-btn" + (p.unreadOnly ? " active" : ""),
          )
            .attr("aria-pressed", String(Boolean(p.unreadOnly)))
            .attr(
              "aria-label",
              p.unreadOnly ? "Show all chats" : "Filter unread chats",
            )
            .attr(
              "title",
              p.unreadOnly
                ? "Showing unread chats (click to show all)"
                : unreadChatsCount > 0
                  ? `Show unread chats (${unreadChatsCount})`
                  : "Show unread chats",
            )
            .children(
              icon(h, "message-circle"),
              unreadChatsCount > 0 &&
                h.span
                  .class("unread-filter-count")
                  .children(unreadChatsCount > 99 ? "99+" : String(unreadChatsCount)),
            ),
        ),
      !p.topicsEnabled &&
        h.nav.attr("aria-label", "Chat list").children(
          (p.archiveView || (!p.folderFilter && p.chats.some((c) => c.archived))) &&
            button(h, "", "archive-list", "", "archive-row")
              .attr("aria-label", p.archiveView ? "Back to chats" : "Archived chats")
              .attr("title", p.archiveView ? "Back to chats" : "Archived chats")
              .children(
                icon(h, p.archiveView ? "chevron-left" : "folder-open"),
                h.span
                  .class("archive-label")
                  .children(p.archiveView ? "Back to chats" : "Archived chats"),
              ),
          spacer(range.before, "before"),
          ...visible.slice(range.start, range.end).map((c, index) => {
            const mentions = c.unreadMentions
              ? c.unreadMentions === 1
                ? "1 unread reply or mention"
                : c.unreadMentions + " unread replies and mentions"
              : "";
            const reactions = c.unreadReactions
              ? c.unreadReactions === 1
                ? "1 unread reaction"
                : c.unreadReactions + " unread reactions"
              : "";
            const threads = c.unreadThreads?.length
              ? c.unreadThreads.length === 1
                ? "1 unread thread"
                : c.unreadThreads.length + " unread threads"
              : "";
            const pendingPreview = p.pendingPreviews.get(c.id);
            const lastOutgoing = pendingPreview?.mine
              ? pendingPreview
              : c.lastMessage?.mine && !c.unread
                ? c.lastMessage
                : undefined;
            const pendingSend =
              lastOutgoing?.delivery === "queued" || lastOutgoing?.delivery === "sending";
            const outgoingRead =
              Boolean(lastOutgoing && !lastOutgoing.delivery && isSidebarOutgoingRead(lastOutgoing, c));
            const outgoingReceipt = lastOutgoing
              ? pendingSend
                ? h.span
                    .class("room-receipt pending")
                    .attr("aria-label", "Sending")
                    .attr("title", "Sending")
                    .children(icon(h, "loader-circle").class("icon delivery-spinner"))
                : !lastOutgoing.delivery &&
                  h.span
                    .class("room-receipt " + (outgoingRead ? "read" : "sent"))
                    .attr("aria-label", outgoingRead ? "Read" : "Sent")
                    .attr("title", outgoingRead ? "Read" : "Sent")
                    .children(icon(h, outgoingRead ? "check-check" : "check"))
              : false;
            return button(h, "", "room", c.id, "room" + (p.activeChatId === c.id ? " current" : ""))
              .key(c.id)
              .attr("data-room-index", String(range.start + index))
              .attr("aria-label", c.name + ", " + c.source)
              .attr("aria-current", String(p.activeChatId === c.id))
              .attr(
                "aria-description",
                [
                  c.unread
                    ? c.unread + (c.unread === 1 ? " unread message" : " unread messages")
                    : c.unreadMark
                      ? "Unread"
                      : "",
                  mentions,
                  reactions,
                  threads,
                  c.muted && "Muted",
                  c.pinned && "Pinned",
                  c.summary,
                ]
                  .filter(Boolean)
                  .join(". "),
              )
              .attr("title", c.name)
              .children(
                h.span
                  .class(
                    "room-identity tone" +
                      (Array.from(c.name).reduce((n, v) => n + v.charCodeAt(0), 0) % 4),
                  )
                  .children(
                    h.span.children(initials(c.name)),
                    telegramAvatar(h, c.avatar),
                    c.pinned &&
                      h.span
                        .class("pin-mark")
                        .attr("title", "Pinned")
                        .attr("aria-hidden", "true")
                        .children(icon(h, "pin")),
                    h.span
                      .class("source-mark " + (c.source === "Telegram" ? "telegram" : "rocket"))
                      .children(icon(h, brand(c.source))),
                  ),
                h.span
                  .class("room-label")
                  .children(
                    h.span.class("room-head").children(
                      h.strong.children(c.name, c.muted && icon(h, "bell-off")),
                      outgoingReceipt,
                    ),
                    h.small.children(pendingPreview?.text ?? c.summary),
                  ),
                c.unread ||
                  c.unreadMark ||
                  c.unreadMentions ||
                  c.unreadReactions ||
                  c.unreadThreads?.length
                  ? h.span.class("room-badges").children(
                      c.unread
                        ? h.span
                            .class(c.muted ? "unread-count muted" : "unread-count")
                            .children(String(c.unread))
                        : c.unreadMark &&
                            h.span.class("unread-indicator").attr("aria-label", "Unread"),
                      mentions || reactions || threads
                        ? h.span.class("room-attention").children(
                            mentions
                              ? h.span.class("attention-mention").attr("title", mentions).children("@")
                              : false,
                            reactions
                              ? h.span
                                  .class("attention-reaction")
                                  .attr("title", reactions)
                                  .children(icon(h, "heart-filled"))
                              : false,
                            threads
                              ? h.span
                                  .class("attention-thread")
                                  .attr("title", threads)
                                  .children(
                                    icon(h, "messages-square"),
                                    c.unreadThreads!.length > 1 ? String(c.unreadThreads!.length) : false,
                                  )
                              : false,
                          )
                        : false,
                    )
                  : false,
              );
          }),
          spacer(range.after, "after"),
          p.initialized &&
            !visible.length &&
            h.p
              .class("inbox-empty")
              .children(
                p.unreadOnly
                  ? "No unread chats"
                  : p.query
                    ? "No matching chats"
                    : "No chats",
              ),
        ),
      h.footer.class("account").children(
        h.div
          .class("source-accounts")
          .attr("aria-label", "Accounts")
          .children(
            tool(h, "layers", "All accounts", "account-filter", "", p.accountFilter ? "" : "selected"),
            ...p.accounts.map((a) => {
              const accountChats = p.chats.filter((c) => c.accountId === a.id && !c.archived);
              const importantUnreadChats = accountChats.filter(isImportantUnread);
              const allUnreadChats = accountChats.filter(isChatUnread);
              const hasImportantUnread = importantUnreadChats.length > 0;
              const sumImportant = (list: readonly Chat[]) =>
                list.reduce((sum, c) => {
                  const threads = c.unreadThreads?.length ?? 0;
                  const count = (c.unread || 0) + threads;
                  return sum + (count > 0 ? count : 1);
                }, 0);
              const sumAll = (list: readonly Chat[]) =>
                list.reduce((sum, c) => sum + (c.unread || (c.unreadThreads?.length ?? 0) || 1), 0);
              const badgeVal = hasImportantUnread
                ? sumImportant(importantUnreadChats)
                : sumAll(allUnreadChats);
              const accountUnreadChats = allUnreadChats.length;
              return button(
                h,
                "",
                "account-filter",
                a.id,
                "tool " +
                  (p.accountFilter === a.id ? "selected" : "") +
                  (badgeVal > 0 ? " has-badge" : ""),
              )
                .attr(
                  "aria-label",
                  a.name +
                    " · " +
                    a.source +
                    (accountUnreadChats ? ` (${accountUnreadChats} unread)` : ""),
                )
                .attr(
                  "title",
                  a.name +
                    " · " +
                    a.source +
                    (accountUnreadChats ? ` (${accountUnreadChats} unread)` : ""),
                )
                .children(
                  icon(h, brand(a.source)),
                  badgeVal > 0 &&
                    h.span
                      .class("account-badge" + (hasImportantUnread ? "" : " subtle"))
                      .attr("aria-hidden", "true")
                      .children(badgeVal > 99 ? "99+" : String(badgeVal)),
                );
            }),
          ),
        tool(h, "settings-2", "Settings", "panel", "settings"),
      ),
    );
}
