import { sequence, list, view } from "effectweb";
import { type Content, type Actions } from "../ui/component";
import { messages } from "effectweb/advanced";

import { Schema } from "effect";
import { brand, initials, isOutgoingMessageRead, telegramAvatar } from "../messages";
import { button, icon, tool } from "../ui/controls";
import { contains } from "../ui/folder-dialog";
import { resizeHandle } from "../ui/pane-sizing";
import { SearchFiltersSchema } from "./model";
import type { Account, Chat, Folder, Message } from "../types";
import { formatShortDate } from "./conversation";

// ---------------------------------------------------------------------------
// WorkspaceSearchPanel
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

export const SearchEvents = messages({
  Close: {},
  ToggleFilters: {},
  ToggleScope: {},
  UpdateTerm: { term: Schema.String },
  UpdateFilter: { key: SearchFilterKey, value: Schema.String },
  Submit: {},
  LoadMore: {},
  SelectResult: { chatId: Schema.String, messageId: Schema.String },
});

const WorkspaceSearchPanelProps = Schema.Struct({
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
});
export const WorkspaceSearchPanel = view<{
  data: typeof WorkspaceSearchPanelProps.Type;
  actions: Actions<typeof SearchEvents.Type>;
}>(({ data, actions }) => {
  const p = data;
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
  return (
    <section class="workspace-search">
      <form
        data-form="search"
        data-eui-form="1"
        onSubmit={(event) => {
          event.preventDefault();
          actions.Submit();
        }}
      >
        <header>
          <button
            type="button"
            class="tool"
            data-action="close-search"
            data-eui-action="1"
            aria-label="Back to chats"
            title="Back to chats"
            onClick={() => {
              actions.Close();
            }}
          >
            {icon("chevron-left")}
          </button>
          <label class="inbox-search">
            {icon("search")}
            <input
              type="search"
              name="term"
              aria-label="Search messages"
              placeholder={p.global ? "Search all chats" : "Search this chat"}
              value={p.term}
              onInput={(event) => {
                (({ value }) => actions.UpdateTerm({ term: value }))(event.currentTarget);
              }}
            />
            {p.term.length > 0 && (
              <button
                type="button"
                class="search-clear"
                data-action="search-clear"
                data-eui-action="1"
                aria-label="Clear search"
                title="Clear search"
                onClick={() => {
                  actions.UpdateTerm({ term: "" });
                }}
              >
                {icon("x")}
              </button>
            )}
          </label>
          <button
            type="button"
            class="tool"
            data-action="search-filters"
            data-eui-action="1"
            data-active={String(p.filtersOpen || hasActiveFilters)}
            aria-label="Search filters"
            title="Search filters"
            aria-expanded={String(p.filtersOpen)}
            onClick={() => {
              actions.ToggleFilters();
            }}
          >
            {icon("sliders-horizontal")}
          </button>
        </header>
        <div class="search-meta">
          <button
            type="button"
            class={"search-scope-pill" + (p.global ? " is-global" : "")}
            data-action="search-scope"
            data-eui-action="1"
            title={p.global ? "Switch to current chat" : "Switch to all chats"}
            onClick={() => {
              actions.ToggleScope();
            }}
          >
            {icon(p.global ? "messages-square" : "message-circle")}
            <span>{p.global ? "All chats" : p.chatName || "This chat"}</span>
          </button>
          {resultCountLabel && <span class="search-count">{resultCountLabel}</span>}
        </div>
        {p.filtersOpen && (
          <div class="search-filters">
            {p.global && (
              <label>
                <span>Account</span>
                <select
                  name="accountId"
                  value={p.filters.accountId}
                  onChange={(event) => {
                    (({ value }) => actions.UpdateFilter({ key: "accountId", value }))(
                      event.currentTarget,
                    );
                  }}
                >
                  {list(
                    [{ id: "", name: "All accounts" }, ...p.accounts],
                    (a) => a.id,
                    (a) => (
                      <option value={a.id}>{a.name}</option>
                    ),
                  )}
                </select>
              </label>
            )}
            <label>
              <span>Type</span>
              <select
                name="kind"
                value={p.filters.kind}
                onChange={(event) => {
                  (({ value }) => actions.UpdateFilter({ key: "kind", value }))(
                    event.currentTarget,
                  );
                }}
              >
                {list(["", "photos", "videos", "files", "audio", "links", "voice", "gifs"], (k) => (
                  <option value={k}>{k ? k[0]!.toUpperCase() + k.slice(1) : "All types"}</option>
                ))}
              </select>
            </label>
            {list(
              [
                ["minDate", "From date"],
                ["maxDate", "To date"],
              ] as const,
              ([id]) => id,
              ([key, label]) => (
                <label>
                  <span>{label}</span>
                  <input
                    type="date"
                    name={key}
                    value={p.filters[key]}
                    onChange={(event) => {
                      (({ value }) => actions.UpdateFilter({ key, value }))(event.currentTarget);
                    }}
                  />
                </label>
              ),
            )}
            {p.isTelegram && !p.global && (
              <label>
                <span>Sender</span>
                <select
                  name="fromPeerId"
                  value={p.filters.fromPeerId}
                  onChange={(event) => {
                    (({ value }) => actions.UpdateFilter({ key: "fromPeerId", value }))(
                      event.currentTarget,
                    );
                  }}
                >
                  <option value="">Anyone</option>
                  {list(
                    p.senders,
                    (s) => s.id,
                    (s) => (
                      <option value={s.id}>{s.author}</option>
                    ),
                  )}
                </select>
              </label>
            )}
          </div>
        )}
      </form>
      <div class="search-hits">
        {p.warnings && (
          <p class="search-warning" role="status">
            {p.warnings}
          </p>
        )}
        {p.busy && !p.hits.length && <p class="search-empty">{"Searching…"}</p>}
        {!p.busy && p.term && !p.hits.length && <p class="search-empty">No matching messages</p>}
        {list(
          p.hits,
          (hit) => JSON.stringify([hit.chatId, hit.messageId]),
          (hit) => {
            const avatarImg = telegramAvatar(hit.avatar);
            const tone = hit.tone ?? nameTone(hit.heading);
            const segments = buildHighlightedSnippet(hit.text, p.term);
            return (
              <button
                type="button"
                class="search-hit"
                data-action="search-result"
                data-value={JSON.stringify([hit.chatId, hit.messageId])}
                data-eui-action="1"
                onClick={() => {
                  actions.SelectResult({
                    chatId: hit.chatId,
                    messageId: hit.messageId,
                  });
                }}
              >
                <span class={"hit-avatar tone" + tone} aria-hidden="true">
                  {avatarImg || initials(hit.heading) || "?"}
                </span>
                <span class="hit-copy">
                  <span class="hit-head">
                    <strong>{hit.heading}</strong>
                    <time>{hit.dateLabel}</time>
                  </span>
                  <span class="hit-snippet">
                    {list(sequence(segments), (seg) =>
                      seg.match ? <mark class="search-match">{seg.text}</mark> : seg.text,
                    )}
                  </span>
                </span>
              </button>
            );
          },
        )}
        {p.hasCursor && (
          <button
            type="button"
            class="search-more-btn"
            data-action="search-more"
            data-eui-action="1"
            disabled={(p.busy ? "true" : undefined) != null}
            onClick={() => {
              actions.LoadMore();
            }}
          >
            {p.busy ? "Loading…" : "More results"}
          </button>
        )}
      </div>
    </section>
  );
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
export function rocketRoomMentionCount(
  c: Pick<Chat, "userMentions" | "groupMentions" | "unreadMentions" | "muteGroupMentions">,
) {
  const direct =
    c.userMentions !== undefined ? Math.max(0, c.userMentions) : Math.max(0, c.unreadMentions ?? 0);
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

export interface SidebarRenderParams {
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
    const avatar = global
      ? chat?.avatar || m.avatar
      : m.avatar || (chat?.type === "Direct message" && !m.mine ? chat.avatar : undefined);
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

function renderAccountErrorBanners(accounts: readonly Account[]): Content {
  return list(
    accounts.filter((a) => Boolean(a.error)),
    (a) => a.id,
    (a) => (
      <div class="account-status-banner" role="alert">
        {icon(brand(a.source))}
        <span class="account-status-copy">
          <strong>{a.name || a.source}</strong>
          <small>{a.error!}</small>
        </span>
        {a.error === "Sign in again" &&
          button("Sign in", "reconnect-account", a.id, "account-status-action")}
      </div>
    ),
  );
}

type RoomRowCacheEntry = {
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
  view: Content;
};
const roomRowCache = new WeakMap<Chat, RoomRowCacheEntry>();

function renderRoomRow(
  c: Chat,
  p: SidebarRenderParams,
  opts: { roomIndex?: number; showSourceMark: boolean; stacked: boolean },
): Content {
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
    return cached.view as Content;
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
  const pendingSend = lastOutgoing?.delivery === "queued" || lastOutgoing?.delivery === "sending";
  const outgoingRead = Boolean(
    lastOutgoing && !lastOutgoing.delivery && isOutgoingMessageRead(lastOutgoing, c),
  );
  const outgoingReceipt = lastOutgoing ? (
    pendingSend ? (
      <span class="room-receipt pending" aria-label="Sending" title="Sending">
        {icon("loader-circle", "delivery-spinner")}
      </span>
    ) : (
      !lastOutgoing.delivery && (
        <span
          class={"room-receipt " + (outgoingRead ? "read" : "sent")}
          aria-label={outgoingRead ? "Read" : "Sent"}
          title={outgoingRead ? "Read" : "Sent"}
        >
          {icon(outgoingRead ? "check-check" : "check")}
        </span>
      )
    )
  ) : (
    false
  );
  const view = (
    <button
      type="button"
      data-action="room"
      data-value={c.id}
      class={
        "room" + (opts.stacked ? " stacked-room" : "") + (p.activeChatId === c.id ? " current" : "")
      }
      data-room-index={opts.roomIndex}
      aria-label={c.name + ", " + c.source}
      aria-current={p.activeChatId === c.id}
      aria-description={[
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
        .join(". ")}
      title={c.name}
    >
      <span
        class={
          "room-identity tone" + (Array.from(c.name).reduce((n, v) => n + v.charCodeAt(0), 0) % 4)
        }
      >
        <span>{initials(c.name)}</span>
        {telegramAvatar(c.avatar)}
        {c.pinned && (
          <span class="pin-mark" title="Pinned" aria-hidden="true">
            {icon("pin")}
          </span>
        )}
        {opts.showSourceMark && (
          <span class={"source-mark " + (c.source === "Telegram" ? "telegram" : "rocket")}>
            {icon(brand(c.source))}
          </span>
        )}
      </span>
      <span class="room-label">
        <span class="room-head">
          <strong>
            {c.name}
            {c.muted && icon("bell-off")}
          </strong>
          {outgoingReceipt}
        </span>
        <small>
          {(pendingPreview?.text ?? c.summary ?? "")
            .replace(/^\[\s*\]\(https?:\/\/[^\s)]+\)\s*/i, "")
            .trim() || (c.summary?.startsWith("[ ](") ? "Quoted message" : "")}
        </small>
      </span>
      {c.unread ||
      c.unreadMark ||
      c.unreadMentions ||
      c.unreadReactions ||
      c.unreadThreads?.length ? (
        <span class="room-badges">
          {c.unread ? (
            <span class={c.muted ? "unread-count muted" : "unread-count"}>{String(c.unread)}</span>
          ) : (
            c.unreadMark && <span class="unread-indicator" aria-label="Unread" />
          )}
          {mentions || reactions || threads ? (
            <span class="room-attention">
              {mentions ? (
                <span class="attention-mention" title={mentions}>
                  {"@"}
                </span>
              ) : (
                false
              )}
              {reactions ? (
                <span class="attention-reaction" title={reactions}>
                  {icon("heart-filled")}
                </span>
              ) : (
                false
              )}
              {threads ? (
                <span class="attention-thread" title={threads}>
                  {icon("messages-square")}
                  {c.unreadThreads!.length > 1 ? String(c.unreadThreads!.length) : false}
                </span>
              ) : (
                false
              )}
            </span>
          ) : (
            false
          )}
        </span>
      ) : (
        false
      )}
    </button>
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

export function renderSidebar(p: SidebarRenderParams): Content {
  const selectedFolder = p.availableFolders.find((f) => f.id === p.folderFilter);
  const searchNeedle = p.query.trim().toLowerCase();
  const hasTg =
    p.accounts.some((a) => a.source === "Telegram") || p.chats.some((c) => c.source === "Telegram");
  const hasRc =
    p.accounts.some((a) => a.source === "Rocket.Chat") ||
    p.chats.some((c) => c.source === "Rocket.Chat");
  const useStacked = !p.accountFilter && !selectedFolder && !p.archiveView && hasTg && hasRc;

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
    list([key], () => <div aria-hidden="true" style={{ height: size + "px", flex: "0 0 auto" }} />);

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
      return list([opts.key], () => (
        <section
          class={
            `stacked-section stacked-${opts.key}` +
            (opts.collapsed ? " is-collapsed" : "") +
            (opts.zeroHeight ? " is-zero" : "")
          }
          style={{ flex: opts.flex }}
        >
          <div class="stacked-section-head">
            <button
              type="button"
              data-action={`toggle-${opts.key}`}
              data-value=""
              class="stacked-section-toggle"
              aria-expanded={String(!opts.zeroHeight)}
            >
              <span
                class={`stacked-brand-icon ${opts.key === "tg" ? "telegram" : "rocket"}`}
                aria-hidden="true"
              >
                {icon(brand(opts.source))}
              </span>
              <span class="stacked-section-title">{opts.label}</span>
              {opts.badge.count > 0 && (
                <span
                  class={
                    `stacked-section-badge ${opts.key === "tg" ? "telegram" : "rocket"}` +
                    (opts.badge.important ? " is-important" : "")
                  }
                >
                  {opts.badge.count > 99 ? "99+" : String(opts.badge.count)}
                </span>
              )}
              <span
                class={"stacked-chevron" + (!opts.zeroHeight ? " is-expanded" : "")}
                aria-hidden="true"
              >
                {icon("chevron-right")}
              </span>
            </button>
            {(opts.hasArchived || opts.archive) && (
              <button
                type="button"
                data-action={`archive-${opts.key}`}
                data-value=""
                class={"stacked-archive-btn" + (opts.archive ? " is-active" : "")}
                aria-pressed={String(opts.archive)}
                title={opts.archive ? "Back to active chats" : "Archived chats"}
                aria-label={opts.archive ? "Back to active chats" : "Archived chats"}
              >
                {icon(opts.archive ? "chevron-left" : "folder-open")}
              </button>
            )}
          </div>
          {!opts.zeroHeight && (
            <nav
              class="stacked-list"
              data-stacked-section={opts.key}
              aria-label={`${opts.label} chats`}
            >
              {renderAccountErrorBanners(sectionAccounts)}
              {opts.archive && (
                <div class="stacked-archive-banner">
                  {icon("folder-open")}
                  <span>Archived</span>
                </div>
              )}
              {spacer(secRange.before, `${opts.key}-before`)}
              {list(
                opts.visible.slice(secRange.start, secRange.end),
                (c) => c.id,
                (c, idx) =>
                  renderRoomRow(c, p, {
                    roomIndex: secRange.start + idx,
                    showSourceMark: false,
                    stacked: true,
                  }),
              )}
              {spacer(secRange.after, `${opts.key}-after`)}
              {p.initialized &&
                opts.visible.length === 0 &&
                list([`${opts.key}-empty`], () => (
                  <p class="inbox-empty stacked-empty">
                    {p.unreadOnly
                      ? "No unread chats"
                      : searchNeedle
                        ? "No matching chats"
                        : opts.archive
                          ? "No archived chats"
                          : "No chats"}
                  </p>
                ))}
            </nav>
          )}
        </section>
      ));
    };

    return (
      <div class="stacked-sections">
        {renderSection({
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
        })}
        {bothExpanded && (
          <div
            class={"stacked-splitter" + (p.splitDragging ? " is-dragging" : "")}
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize Telegram and Rocket.Chat lists"
            data-action="resize-split"
            data-snapped={p.splitSnapped ? "true" : "false"}
            title="Drag to resize · Double-click to reset"
          >
            <span class="stacked-splitter-pill" aria-hidden="true" />
          </div>
        )}
        {renderSection({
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
        })}
      </div>
    );
  };

  return (
    <aside class="sidebar" id="sidebar-pane">
      {resizeHandle("sidebar")}
      {p.searchOpen && (p.searchPanelView as Content)}
      {p.availableFolders.length > 0 && (
        <div class="folder-rail" aria-label="Chat folders">
          {list(
            [{ id: "", name: "All chats" }, ...p.availableFolders],
            (f) => f.id,
            (f) => {
              const unreadCount = p.chats
                .filter(
                  (chat) =>
                    (!p.accountFilter || chat.accountId === p.accountFilter) &&
                    !chat.muted &&
                    (f.id ? contains(f as Folder, chat) : !chat.archived),
                )
                .reduce((sum, chat) => sum + chatImportantUnreadCount(chat), 0);
              return (
                <button
                  type="button"
                  data-action="folder"
                  data-value={f.id}
                  class={f.id === p.folderFilter && !p.archiveView ? "selected" : ""}
                  aria-label={f.name}
                  aria-pressed={String(f.id === p.folderFilter && !p.archiveView)}
                  title={f.name}
                >
                  {icon(f.id ? "folders" : "messages-square")}
                  <span>{f.id ? f.name : "All"}</span>
                  {unreadCount > 0 && (
                    <span class="rail-badge" aria-hidden="true">
                      {unreadCount > 99 ? "99+" : String(unreadCount)}
                    </span>
                  )}
                </button>
              );
            },
          )}
        </div>
      )}
      {p.topicsEnabled && (p.topicsView as Content)}
      {!p.topicsEnabled && (
        <div class="list-controls">
          <label class="inbox-search">
            {icon("search")}
            <input
              type="search"
              name="search"
              placeholder={p.archiveView ? "Search archived chats" : "Search chats"}
              aria-label="Search chats"
              value={p.query}
            />
            {p.query.length > 0 && (
              <button
                type="button"
                data-action="clear-inbox-search"
                data-value=""
                class="search-clear"
                aria-label="Clear chat search"
                title="Clear chat search"
              >
                {icon("x")}
              </button>
            )}
          </label>
          <button
            type="button"
            data-action="unread-filter"
            data-value=""
            class={"unread-filter-btn" + (p.unreadOnly ? " active" : "")}
            aria-pressed={String(Boolean(p.unreadOnly))}
            aria-label={p.unreadOnly ? "Show all chats" : "Filter unread chats"}
            title={
              p.unreadOnly
                ? "Showing unread chats (click to show all)"
                : unreadChatsCount > 0
                  ? `Show unread chats (${unreadChatsCount})`
                  : "Show unread chats"
            }
          >
            {icon("message-circle")}
            {unreadChatsCount > 0 && (
              <span class="unread-filter-count">
                {unreadChatsCount > 99 ? "99+" : String(unreadChatsCount)}
              </span>
            )}
          </button>
          {tool("settings-2", "Settings", "panel", "settings", "sidebar-settings-btn")}
        </div>
      )}
      {!p.topicsEnabled &&
        (useStacked ? (
          renderStackedBody()
        ) : (
          <nav aria-label="Chat list">
            {renderAccountErrorBanners(
              p.accounts.filter((a) => !p.accountFilter || a.id === p.accountFilter),
            )}
            {(p.archiveView ||
              (!p.folderFilter &&
                p.chats.some(
                  (c) => c.archived && (!p.accountFilter || c.accountId === p.accountFilter),
                ))) && (
              <button
                type="button"
                data-action="archive-list"
                data-value=""
                class="archive-row"
                aria-label={p.archiveView ? "Back to chats" : "Archived chats"}
                title={p.archiveView ? "Back to chats" : "Archived chats"}
              >
                {icon(p.archiveView ? "chevron-left" : "folder-open")}
                <span class="archive-label">
                  {p.archiveView ? "Back to chats" : "Archived chats"}
                </span>
              </button>
            )}
            {spacer(range.before, "before")}
            {list(
              visible.slice(range.start, range.end),
              (c) => c.id,
              (c, index) =>
                renderRoomRow(c, p, {
                  roomIndex: range.start + index,
                  showSourceMark: hasTg && hasRc && !p.accountFilter,
                  stacked: false,
                }),
            )}
            {spacer(range.after, "after")}
            {p.initialized && !visible.length && (
              <p class="inbox-empty">
                {p.unreadOnly ? "No unread chats" : p.query ? "No matching chats" : "No chats"}
              </p>
            )}
          </nav>
        ))}
    </aside>
  );
}
