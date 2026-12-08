import { UiSchema, type View } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { brand, initials, isOutgoingMessageRead, telegramAvatar } from "../messages";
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
  avatar: Schema.optional(Schema.String),
  tone: Schema.optional(Schema.Number),
});

function nameTone(name: string): number {
  return Array.from(name || "?").reduce((n, v) => n + v.charCodeAt(0), 0) % 4;
}

export function buildHighlightedSnippet(
  rawText: string,
  rawQuery: string,
): Array<{ text: string; match: boolean }> {
  const text = rawText.replace(/\s+/g, " ").trim();
  if (!text) return [];
  const query = rawQuery.trim();
  if (!query) return [{ text, match: false }];

  const lower = text.toLowerCase();
  const phrase = query.toLowerCase();
  let needles: string[] = [];
  if (lower.includes(phrase)) {
    needles = [phrase];
  } else {
    const tokens = Array.from(
      new Set(
        phrase
          .split(/\s+/)
          .filter((t) => t.length >= 2)
          .sort((a, b) => b.length - a.length),
      ),
    );
    needles = tokens.filter((t) => lower.includes(t));
  }
  if (!needles.length) return [{ text, match: false }];

  // Center the preview window around the first match when it sits deep inside a long message
  let firstIdx = text.length;
  for (const n of needles) {
    const idx = lower.indexOf(n);
    if (idx >= 0 && idx < firstIdx) firstIdx = idx;
  }

  let windowed = text;
  if (firstIdx > 36) {
    let start = Math.max(0, firstIdx - 24);
    const space = text.indexOf(" ", start);
    if (space > start && space < firstIdx - 4) start = space + 1;
    windowed = "…" + text.slice(start);
  }

  const escaped = needles.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(${escaped.join("|")})`, "gi");
  const segments: Array<{ text: string; match: boolean }> = [];
  let lastIndex = 0;
  for (const m of windowed.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > lastIndex) {
      segments.push({ text: windowed.slice(lastIndex, idx), match: false });
    }
    if (m[0]) {
      segments.push({ text: m[0], match: true });
    }
    lastIndex = idx + m[0].length;
  }
  if (lastIndex < windowed.length) {
    segments.push({ text: windowed.slice(lastIndex), match: false });
  }
  return segments.length ? segments : [{ text: windowed, match: false }];
}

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
    const hasActiveFilters = Boolean(
      p.filters.accountId ||
        p.filters.kind ||
        p.filters.minDate ||
        p.filters.maxDate ||
        p.filters.fromPeerId,
    );
    const resultCountLabel = p.busy
      ? p.hits.length
        ? `${p.hits.length} loaded…`
        : "Searching…"
      : p.hits.length
        ? `${p.hits.length}${p.hasCursor ? "+" : ""} ${p.hits.length === 1 && !p.hasCursor ? "result" : "results"}`
        : p.term.trim() || hasActiveFilters
          ? "No results"
          : "";
    return h.section.class("workspace-search").children(
      h.form
        .attr("data-form", "search")
        .attr("data-eui-form", "1")
        .on("submit", SearchMsg.Submit())
        .children(
          h.header.children(
            h.button
              .attr("type", "button")
              .class("tool")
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
              p.term.length > 0 &&
                h.button
                  .attr("type", "button")
                  .class("search-clear")
                  .attr("data-action", "search-clear")
                  .attr("data-eui-action", "1")
                  .attr("aria-label", "Clear search")
                  .attr("title", "Clear search")
                  .on("click", SearchMsg.UpdateTerm({ term: "" }))
                  .children(icon(h, "x")),
            ),
            h.button
              .attr("type", "button")
              .class("tool")
              .attr("data-action", "search-filters")
              .attr("data-eui-action", "1")
              .attr("data-active", String(p.filtersOpen || hasActiveFilters))
              .attr("aria-label", "Search filters")
              .attr("title", "Search filters")
              .attr("aria-expanded", String(p.filtersOpen))
              .on("click", SearchMsg.ToggleFilters())
              .children(icon(h, "sliders-horizontal")),
          ),
          h.div.class("search-meta").children(
            h.button
              .attr("type", "button")
              .class("search-scope-pill" + (p.global ? " is-global" : ""))
              .attr("data-action", "search-scope")
              .attr("data-eui-action", "1")
              .attr("title", p.global ? "Switch to current chat" : "Switch to all chats")
              .on("click", SearchMsg.ToggleScope())
              .children(
                icon(h, p.global ? "messages-square" : "message-circle"),
                h.span.children(p.global ? "All chats" : p.chatName || "This chat"),
              ),
            resultCountLabel && h.span.class("search-count").children(resultCountLabel),
          ),
          p.filtersOpen &&
            h.div.class("search-filters").children(
              p.global &&
                h.label.children(
                  h.span.children("Account"),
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
                h.span.children("Type"),
                h.select
                  .attr("name", "kind")
                  .value(p.filters.kind)
                  .on("change", ({ value }) => SearchMsg.UpdateFilter({ key: "kind", value }))
                  .children(
                    ...["", "photos", "videos", "files", "audio", "links", "voice", "gifs"].map(
                      (k) => h.option.attr("value", k).children(k ? k[0]!.toUpperCase() + k.slice(1) : "All types"),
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
                  h.span.children(label),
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
                  h.span.children("Sender"),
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
        p.warnings && h.p.class("search-warning").attr("role", "status").children(p.warnings),
        p.busy && !p.hits.length && h.p.class("search-empty").children("Searching…"),
        !p.busy && p.term && !p.hits.length && h.p.class("search-empty").children("No matching messages"),
        ...p.hits.map((hit) => {
          const avatarImg = telegramAvatar(h, hit.avatar);
          const tone = hit.tone ?? nameTone(hit.heading);
          const segments = buildHighlightedSnippet(hit.text, p.term);
          return h.button
            .attr("type", "button")
            .class("search-hit")
            .attr("data-action", "search-result")
            .attr("data-value", JSON.stringify([hit.chatId, hit.messageId]))
            .attr("data-eui-action", "1")
            .on("click", SearchMsg.SelectResult({ chatId: hit.chatId, messageId: hit.messageId }))
            .children(
              h.span
                .class("hit-avatar tone" + tone)
                .attr("aria-hidden", "true")
                .children(avatarImg || initials(hit.heading) || "?"),
              h.span.class("hit-copy").children(
                h.span
                  .class("hit-head")
                  .children(h.strong.children(hit.heading), h.time.children(hit.dateLabel)),
                h.span
                  .class("hit-snippet")
                  .children(
                    ...segments.map((seg) =>
                      seg.match ? h.mark.class("search-match").children(seg.text) : seg.text,
                    ),
                  ),
              ),
            );
        }),
        p.hasCursor &&
          h.button
            .attr("type", "button")
            .class("search-more-btn")
            .attr("data-action", "search-more")
            .attr("data-eui-action", "1")
            .attr("disabled", p.busy ? "true" : undefined)
            .on("click", SearchMsg.LoadMore())
            .children(p.busy ? "Loading…" : "More results"),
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
 * - Rocket.Chat Channels / Private rooms: ONLY explicit mentions (@user, or @all/@here when not muted)
 *   or unread participating threads (`unreadThreads`)
 *   (regular room messages and passive unreadMark use the subtle gray badge)
 * - Telegram: any unmuted unread chat
 */
export function rocketRoomMentionCount(c: Pick<Chat, "userMentions" | "groupMentions" | "unreadMentions" | "muteGroupMentions">) {
  const direct = c.userMentions !== undefined ? Math.max(0, c.userMentions) : Math.max(0, c.unreadMentions ?? 0);
  const group = !c.muteGroupMentions && c.groupMentions ? Math.max(0, c.groupMentions) : 0;
  return direct + group;
}

export function isImportantUnread(c: Chat) {
  if (c.muted || c.archived) return false;
  if (c.source === "Rocket.Chat") {
    if (c.type === "Direct message") return isChatUnread(c);
    return rocketRoomMentionCount(c) > 0 || (c.unreadThreads?.length ?? 0) > 0;
  }
  return isChatUnread(c);
}

export function chatImportantUnreadCount(c: Chat): number {
  if (c.muted) return 0;
  const base = Math.max(0, Math.trunc(c.unread || 0));
  if (c.source === "Rocket.Chat") {
    const threads = c.unreadThreads?.length ?? 0;
    if (c.type && c.type !== "Direct message") {
      return rocketRoomMentionCount(c) + threads;
    }
    const dmFallback = !base && !threads && c.unreadMark ? 1 : 0;
    return base + threads + dmFallback;
  }
  return base + (!base && c.unreadMark ? 1 : 0);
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
  readonly tgWindowRange?: { start: number; end: number; before: number; after: number };
  readonly rcWindowRange?: { start: number; end: number; before: number; after: number };
  readonly topicsEnabled: boolean;
  readonly topicsView: unknown;
  readonly searchOpen: boolean;
  readonly searchPanelView: unknown;
  readonly splitRatio?: number;
  readonly splitDragging?: boolean;
  readonly splitSnapped?: boolean;
  readonly tgCollapsed?: boolean;
  readonly rcCollapsed?: boolean;
  readonly tgArchive?: boolean;
  readonly rcArchive?: boolean;
  readonly _msgBrand?: Msg;
}

export function buildSearchHits(
  hits: readonly Message[],
  chats: readonly Chat[],
  activeChatId: string,
  global: boolean,
) {
  return hits.map((m) => {
    const chatId = m.chatId || activeChatId;
    const chat = chats.find((c) => c.id === chatId);
    const heading = global ? chat?.name || m.author : m.author;
    const avatar = global ? chat?.avatar || m.avatar : m.avatar || (chat?.type === "Direct message" && !m.mine ? chat.avatar : undefined);
    const text = m.text || m.attachment || "";
    return {
      chatId,
      messageId: m.id,
      heading,
      dateLabel: formatShortDate(m.timestamp),
      text,
      ...(avatar ? { avatar } : {}),
      tone: nameTone(heading),
    };
  });
}

export function computeSplitIntervals(available: number, rowPitch = 52): number {
  const pitch = Math.max(40, rowPitch);
  const rawEven = Math.round(Math.max(0, available) / pitch / 2) * 2;
  return Math.max(2, Math.min(10, rawEven));
}

export function snapSplitRatio(ratio: number, intervals: number): number {
  const clamped = Math.max(0, Math.min(1, ratio));
  return Math.round(clamped * intervals) / intervals;
}

function sectionBadge(chats: readonly Chat[]): { count: number; important: boolean } {
  const active = chats.filter((c) => !c.archived);
  const importantChats = active.filter(isImportantUnread);
  const allUnread = active.filter(isChatUnread);
  const important = importantChats.length > 0;
  const list = important ? importantChats : allUnread;
  const count = list.reduce((sum, c) => {
    if (important && c.source === "Rocket.Chat" && c.type !== "Direct message") {
      return sum + Math.max(1, rocketRoomMentionCount(c) + (c.unreadThreads?.length ?? 0));
    }
    return sum + (c.unread || (c.unreadThreads?.length ?? 0) || 1);
  }, 0);
  return { count, important };
}

function renderAccountErrorBanners<Msg>(
  h: ViewHelper<Msg>,
  accounts: readonly Account[],
): View.Content<Msg, never>[] {
  return accounts
    .filter((a) => Boolean(a.error))
    .map((a) =>
      h.div
        .class("account-status-banner")
        .key("account-error-" + a.id)
        .attr("role", "alert")
        .children(
          icon(h, brand(a.source)),
          h.span.class("account-status-copy").children(
            h.strong.children(a.name || a.source),
            h.small.children(a.error!),
          ),
          a.error === "Sign in again" &&
            button(h, "Sign in", "reconnect-account", a.id, "account-status-action"),
        ),
    );
}

type RoomRowCacheEntry<Msg> = {
  name: string;
  avatar: string | undefined;
  summary: string;
  unread: number;
  unreadMark: boolean;
  unreadMentions: number;
  unreadReactions: number;
  unreadThreadsLen: number;
  muted: boolean;
  pinned: boolean;
  archived: boolean;
  lastMessage: Chat["lastMessage"];
  lastMessageRawUnread: unknown;
  readOutboxMaxId: number | undefined;
  isCurrent: boolean;
  pendingPreview: Message | undefined;
  roomIndex: number | undefined;
  showSourceMark: boolean;
  stacked: boolean;
  view: View.Content<Msg, never>;
};
const roomRowCache = new WeakMap<Chat, RoomRowCacheEntry<any>>();

function renderRoomRow<Msg>(
  h: ViewHelper<Msg>,
  c: Chat,
  p: SidebarRenderParams<Msg>,
  opts: { roomIndex?: number; showSourceMark: boolean; stacked: boolean },
): View.Content<Msg, never> {
  const isCurrent = p.activeChatId === c.id;
  const pendingPreview = p.pendingPreviews.get(c.id);
  const unreadThreadsLen = c.unreadThreads?.length ?? 0;
  const lastMessageRawUnread = c.lastMessage?.raw?.unread;
  const cached = roomRowCache.get(c);
  if (
    cached &&
    cached.name === c.name &&
    cached.avatar === c.avatar &&
    cached.summary === (c.summary ?? "") &&
    cached.unread === (c.unread || 0) &&
    cached.unreadMark === Boolean(c.unreadMark) &&
    cached.unreadMentions === (c.unreadMentions || 0) &&
    cached.unreadReactions === (c.unreadReactions || 0) &&
    cached.unreadThreadsLen === unreadThreadsLen &&
    cached.muted === Boolean(c.muted) &&
    cached.pinned === Boolean(c.pinned) &&
    cached.archived === Boolean(c.archived) &&
    cached.lastMessage === c.lastMessage &&
    cached.lastMessageRawUnread === lastMessageRawUnread &&
    cached.readOutboxMaxId === c.readOutboxMaxId &&
    cached.isCurrent === isCurrent &&
    cached.pendingPreview === pendingPreview &&
    cached.roomIndex === opts.roomIndex &&
    cached.showSourceMark === opts.showSourceMark &&
    cached.stacked === opts.stacked
  ) {
    return cached.view as View.Content<Msg, never>;
  }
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
  const lastOutgoing = pendingPreview?.mine
    ? pendingPreview
    : c.lastMessage?.mine && !c.unread
      ? c.lastMessage
      : undefined;
  const pendingSend =
    lastOutgoing?.delivery === "queued" || lastOutgoing?.delivery === "sending";
  const outgoingRead = Boolean(
    lastOutgoing && !lastOutgoing.delivery && isOutgoingMessageRead(lastOutgoing, c),
  );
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
  const btn = button(
    h,
    "",
    "room",
    c.id,
    "room" +
      (opts.stacked ? " stacked-room" : "") +
      (p.activeChatId === c.id ? " current" : ""),
  ).key(c.id);
  if (opts.roomIndex !== undefined) {
    btn.attr("data-room-index", String(opts.roomIndex));
  }
  const view = btn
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
          opts.showSourceMark &&
            h.span
              .class("source-mark " + (c.source === "Telegram" ? "telegram" : "rocket"))
              .children(icon(h, brand(c.source))),
        ),
      h.span.class("room-label").children(
        h.span.class("room-head").children(
          h.strong.children(c.name, c.muted && icon(h, "bell-off")),
          outgoingReceipt,
        ),
        h.small.children(
          (pendingPreview?.text ?? c.summary ?? "")
            .replace(/^\[\s*\]\(https?:\/\/[^\s)]+\)\s*/i, "")
            .trim() || (c.summary?.startsWith("[ ](") ? "Quoted message" : ""),
        ),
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
  roomRowCache.set(c, {
    name: c.name,
    avatar: c.avatar,
    summary: c.summary ?? "",
    unread: c.unread || 0,
    unreadMark: Boolean(c.unreadMark),
    unreadMentions: c.unreadMentions || 0,
    unreadReactions: c.unreadReactions || 0,
    unreadThreadsLen,
    muted: Boolean(c.muted),
    pinned: Boolean(c.pinned),
    archived: Boolean(c.archived),
    lastMessage: c.lastMessage,
    lastMessageRawUnread,
    readOutboxMaxId: c.readOutboxMaxId,
    isCurrent,
    pendingPreview,
    roomIndex: opts.roomIndex,
    showSourceMark: opts.showSourceMark,
    stacked: opts.stacked,
    view,
  });
  return view;
}

export function renderSidebar<Msg>(
  h: ViewHelper<Msg>,
  p: SidebarRenderParams<Msg>,
): View.Content<Msg, never> {
  const selectedFolder = p.availableFolders.find((f) => f.id === p.folderFilter);
  const searchNeedle = p.query.trim().toLowerCase();
  const hasTg =
    p.accounts.some((a) => a.source === "Telegram") ||
    p.chats.some((c) => c.source === "Telegram");
  const hasRc =
    p.accounts.some((a) => a.source === "Rocket.Chat") ||
    p.chats.some((c) => c.source === "Rocket.Chat");
  const useStacked =
    !p.accountFilter && !selectedFolder && !p.archiveView && hasTg && hasRc;

  const scoped = p.chats.filter(
    (c) =>
      (!p.accountFilter || c.accountId === p.accountFilter) &&
      (selectedFolder ? contains(selectedFolder, c) : !!c.archived === p.archiveView),
  );
  const unreadChatsCount = useStacked
    ? p.chats.filter((c) => !c.archived && isChatUnread(c)).length
    : scoped.filter(isChatUnread).length;
  const visible = scoped.filter(
    (c) =>
      (!p.unreadOnly || isChatUnread(c) || c.id === p.activeChatId) &&
      c.name.toLowerCase().includes(searchNeedle),
  );
  const range = p.windowRange;
  const spacer = (size: number, key: string) =>
    size > 0 &&
    h.div
      .key(key)
      .attr("aria-hidden", "true")
      .style({ height: size + "px", flex: "0 0 auto" });

  const renderStackedBody = () => {
    const splitRatio = Math.max(0, Math.min(1, p.splitRatio ?? 0.5));
    const tgCollapsed = Boolean(p.tgCollapsed);
    const rcCollapsed = Boolean(p.rcCollapsed);
    const tgArchive = Boolean(p.tgArchive);
    const rcArchive = Boolean(p.rcArchive);

    const tgAll = p.chats.filter((c) => c.source === "Telegram");
    const rcAll = p.chats.filter((c) => c.source === "Rocket.Chat");
    const tgHasArchived = tgAll.some((c) => c.archived);
    const rcHasArchived = rcAll.some((c) => c.archived);

    const filterSection = (list: readonly Chat[], showArchived: boolean) =>
      list.filter(
        (c) =>
          Boolean(c.archived) === showArchived &&
          (!p.unreadOnly || isChatUnread(c) || c.id === p.activeChatId) &&
          (!searchNeedle ||
            c.name.toLowerCase().includes(searchNeedle) ||
            (c.summary ?? "").toLowerCase().includes(searchNeedle)),
      );

    const tgVisible = filterSection(tgAll, tgArchive);
    const rcVisible = filterSection(rcAll, rcArchive);
    const tgBadge = sectionBadge(tgAll);
    const rcBadge = sectionBadge(rcAll);

    const bothExpanded = !tgCollapsed && !rcCollapsed;
    const tgZero = tgCollapsed || (bothExpanded && splitRatio <= 0.001);
    const rcZero = rcCollapsed || (bothExpanded && splitRatio >= 0.999);
    const tgFlex = tgCollapsed
      ? "0 0 32px"
      : bothExpanded
        ? `${splitRatio.toFixed(4)} 1 32px`
        : "1 1 32px";
    const rcFlex = rcCollapsed
      ? "0 0 32px"
      : bothExpanded
        ? `${(1 - splitRatio).toFixed(4)} 1 32px`
        : "1 1 32px";

    const renderSection = (opts: {
      key: "tg" | "rc";
      source: "Telegram" | "Rocket.Chat";
      label: string;
      collapsed: boolean;
      zeroHeight: boolean;
      archive: boolean;
      hasArchived: boolean;
      badge: { count: number; important: boolean };
      visible: readonly Chat[];
      windowRange?: { start: number; end: number; before: number; after: number };
      flex: string;
    }) => {
      const sectionAccounts = p.accounts.filter((a) => a.source === opts.source);
      const secRange = opts.windowRange ?? {
        start: 0,
        end: opts.visible.length,
        before: 0,
        after: 0,
      };
      return h.section
        .key(opts.key)
        .class(
          `stacked-section stacked-${opts.key}` +
            (opts.collapsed ? " is-collapsed" : "") +
            (opts.zeroHeight ? " is-zero" : ""),
        )
        .style({ flex: opts.flex })
        .children(
          h.div.class("stacked-section-head").children(
            button(h, "", `toggle-${opts.key}`, "", "stacked-section-toggle")
              .attr("aria-expanded", String(!opts.zeroHeight))
              .children(
                h.span
                  .class(`stacked-brand-icon ${opts.key === "tg" ? "telegram" : "rocket"}`)
                  .attr("aria-hidden", "true")
                  .children(icon(h, brand(opts.source))),
                h.span.class("stacked-section-title").children(opts.label),
                opts.badge.count > 0 &&
                  h.span
                    .class(
                      `stacked-section-badge ${opts.key === "tg" ? "telegram" : "rocket"}` +
                        (opts.badge.important ? " is-important" : ""),
                    )
                    .children(opts.badge.count > 99 ? "99+" : String(opts.badge.count)),
                h.span
                  .class("stacked-chevron" + (!opts.zeroHeight ? " is-expanded" : ""))
                  .attr("aria-hidden", "true")
                  .children(icon(h, "chevron-right")),
              ),
            (opts.hasArchived || opts.archive) &&
              button(
                h,
                "",
                `archive-${opts.key}`,
                "",
                "stacked-archive-btn" + (opts.archive ? " is-active" : ""),
              )
                .attr("aria-pressed", String(opts.archive))
                .attr("title", opts.archive ? "Back to active chats" : "Archived chats")
                .attr("aria-label", opts.archive ? "Back to active chats" : "Archived chats")
                .children(icon(h, opts.archive ? "chevron-left" : "folder-open")),
          ),
          !opts.zeroHeight &&
            h.nav
              .class("stacked-list")
              .attr("data-stacked-section", opts.key)
              .attr("aria-label", `${opts.label} chats`)
              .children(
                ...renderAccountErrorBanners(h, sectionAccounts),
                opts.archive &&
                  h.div.key("archive-banner").class("stacked-archive-banner").children(
                    icon(h, "folder-open"),
                    h.span.children("Archived"),
                  ),
                spacer(secRange.before, `${opts.key}-before`),
                ...opts.visible.slice(secRange.start, secRange.end).map((c, idx) =>
                  renderRoomRow(h, c, p, {
                    roomIndex: secRange.start + idx,
                    showSourceMark: false,
                    stacked: true,
                  }),
                ),
                spacer(secRange.after, `${opts.key}-after`),
                p.initialized &&
                  opts.visible.length === 0 &&
                  h.p
                    .key(`${opts.key}-empty`)
                    .class("inbox-empty stacked-empty")
                    .children(
                      p.unreadOnly
                        ? "No unread chats"
                        : searchNeedle
                          ? "No matching chats"
                          : opts.archive
                            ? "No archived chats"
                            : "No chats",
                    ),
              ),
        );
    };

    return h.div.class("stacked-sections").children(
      renderSection({
        key: "tg",
        source: "Telegram",
        label: "Telegram",
        collapsed: tgCollapsed,
        zeroHeight: tgZero,
        archive: tgArchive,
        hasArchived: tgHasArchived,
        badge: tgBadge,
        visible: tgVisible,
        windowRange: p.tgWindowRange,
        flex: tgFlex,
      }),
      bothExpanded &&
        h.div
          .key("splitter")
          .class("stacked-splitter" + (p.splitDragging ? " is-dragging" : ""))
          .attr("role", "separator")
          .attr("aria-orientation", "horizontal")
          .attr("aria-label", "Resize Telegram and Rocket.Chat lists")
          .attr("data-action", "resize-split")
          .attr("data-snapped", p.splitSnapped ? "true" : "false")
          .attr("title", "Drag to resize · Double-click to reset")
          .children(h.span.class("stacked-splitter-pill").attr("aria-hidden", "true")),
      renderSection({
        key: "rc",
        source: "Rocket.Chat",
        label: "Rocket.Chat",
        collapsed: rcCollapsed,
        zeroHeight: rcZero,
        archive: rcArchive,
        hasArchived: rcHasArchived,
        badge: rcBadge,
        visible: rcVisible,
        windowRange: p.rcWindowRange,
        flex: rcFlex,
      }),
    );
  };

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
                .reduce((sum, chat) => sum + chatImportantUnreadCount(chat), 0);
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
              .prop("value", p.query),
            p.query.length > 0 &&
              button(h, "", "clear-inbox-search", "", "search-clear")
                .attr("aria-label", "Clear chat search")
                .attr("title", "Clear chat search")
                .children(icon(h, "x")),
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
          tool(h, "settings-2", "Settings", "panel", "settings", "sidebar-settings-btn"),
        ),
      !p.topicsEnabled &&
        (useStacked
          ? renderStackedBody()
          : h.nav.attr("aria-label", "Chat list").children(
              ...renderAccountErrorBanners(
                h,
                p.accounts.filter((a) => !p.accountFilter || a.id === p.accountFilter),
              ),
              (p.archiveView ||
                (!p.folderFilter &&
                  p.chats.some(
                    (c) => c.archived && (!p.accountFilter || c.accountId === p.accountFilter),
                  ))) &&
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
              ...visible.slice(range.start, range.end).map((c, index) =>
                renderRoomRow(h, c, p, {
                  roomIndex: range.start + index,
                  showSourceMark: hasTg && hasRc && !p.accountFilter,
                  stacked: false,
                }),
              ),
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
            )),
    );
}
