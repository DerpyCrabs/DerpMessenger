import { UiSchema, type View } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { initials, safeLink, telegramAvatar } from "../messages";
import { buildRocketLink } from "../rocket-links";
import { button, icon, panelRow, tool, type ViewHelper } from "../ui/controls";
import { resizeHandle } from "../ui/pane-sizing";
import type { Chat, Message } from "../types";
import type { Panel } from "./model";

const providerName = (a: Chat) => a.type || a.source;

export const NotificationModeSchema = Schema.Literals(["all", "mentions", "none"]);
const ChatNotificationOverrideSchema = Schema.Literals(["", "all", "mentions", "none"]);
const PreviewOverrideSchema = Schema.Literals(["", "on", "off"]);

// ---------------------------------------------------------------------------
// SettingsDialog (@effect/ui component)
// ---------------------------------------------------------------------------

const SettingsMsg = UiSchema.TaggedEnum({
  Close: {},
  ToggleTheme: {},
  ToggleDensity: {},
  SetNotifications: { mode: NotificationModeSchema },
  ToggleSound: {},
  ToggleShowPreviews: {},
  OpenAccounts: {},
  CreateRoom: {},
  OpenFolders: {},
});

export const SettingsEvents = UiSchema.TaggedEnum({
  Close: {},
  ToggleTheme: {},
  ToggleDensity: {},
  SetNotifications: { mode: NotificationModeSchema },
  ToggleSound: {},
  ToggleShowPreviews: {},
  OpenAccounts: {},
  CreateRoom: { accountId: Schema.String },
  OpenFolders: {},
});

export const SettingsDialog = Html.component({
  name: "WorkspaceSettingsDialog",
  props: Schema.Struct({
    darkTheme: Schema.Boolean,
    compactDensity: Schema.Boolean,
    notifications: NotificationModeSchema,
    sound: Schema.Boolean,
    showPreviews: Schema.Boolean,
    rocketRoomAccountId: Schema.String,
  }),
  model: Schema.Struct({}),
  message: SettingsMsg,
  events: SettingsEvents,
}).make({
  init: () => ({}),
  update: ($, msg) =>
    SettingsMsg.match(msg, {
      Close: () => $.emit(SettingsEvents.Close()),
      ToggleTheme: () => $.emit(SettingsEvents.ToggleTheme()),
      ToggleDensity: () => $.emit(SettingsEvents.ToggleDensity()),
      SetNotifications: ({ mode }) => $.emit(SettingsEvents.SetNotifications({ mode })),
      ToggleSound: () => $.emit(SettingsEvents.ToggleSound()),
      ToggleShowPreviews: () => $.emit(SettingsEvents.ToggleShowPreviews()),
      OpenAccounts: () => $.emit(SettingsEvents.OpenAccounts()),
      CreateRoom: () =>
        $.props.rocketRoomAccountId
          ? $.emit(SettingsEvents.CreateRoom({ accountId: $.props.rocketRoomAccountId }))
          : $.model,
      OpenFolders: () => $.emit(SettingsEvents.OpenFolders()),
    }),
  view: (h) => {
    const p = h.props;
    const navButton = (
      glyph: string,
      label: string,
      action: string,
      value: string,
      msg: typeof SettingsMsg.Type,
    ) =>
      h.button
        .attr("type", "button")
        .class("inspector-row")
        .attr("data-action", action)
        .attr("data-value", value)
        .attr("data-eui-action", "1")
        .on("click", msg)
        .children(
          icon(h, glyph),
          h.span.class("row-label").children(label),
          icon(h, "chevron-right").class("icon row-chevron"),
        );

    return h.dialog
      .class("pref-dialog settings-dialog")
      .attr("aria-label", "Settings")
      .on("cancel", SettingsMsg.Close(), { preventDefault: true })
      .children(
        h.header.children(
          h.h2.children("Settings"),
          h.button
            .attr("type", "button")
            .class("tool ")
            .attr("data-action", "close-panel")
            .attr("data-eui-action", "1")
            .attr("aria-label", "Close settings")
            .attr("title", "Close settings")
            .on("click", SettingsMsg.Close())
            .children(icon(h, "x")),
        ),
        h.div.class("settings-list").children(
          h.div.class("inspector-group").children(
            h.div.class("inspector-group-title").children("Appearance"),
            h.div.class("inspector-card").children(
              h.button
                .attr("type", "button")
                .class("inspector-row")
                .attr("role", "switch")
                .attr("aria-checked", String(p.darkTheme))
                .attr("data-action", "setting")
                .attr("data-value", "theme")
                .attr("data-eui-action", "1")
                .on("click", SettingsMsg.ToggleTheme())
                .children(
                  icon(h, "sliders-horizontal"),
                  h.span.class("row-label").children("Dark theme"),
                  h.span.class("switch-track"),
                ),
              h.button
                .attr("type", "button")
                .class("inspector-row")
                .attr("role", "switch")
                .attr("aria-checked", String(p.compactDensity))
                .attr("data-action", "setting")
                .attr("data-value", "density")
                .attr("data-eui-action", "1")
                .on("click", SettingsMsg.ToggleDensity())
                .children(
                  icon(h, "layers"),
                  h.span.class("row-label").children("Compact density"),
                  h.span.class("switch-track"),
                ),
            ),
          ),
          h.div.class("inspector-group").children(
            h.div.class("inspector-group-title").children("Desktop notifications"),
            h.div.class("inspector-card").children(
              h.div.class("notif-row").children(
                h.span.class("notif-label").children("Notify for"),
                h.div.class("notif-segmented").attr("role", "group").attr("aria-label", "Desktop notification mode").children(
                  ...(
                    [
                      ["all", "All"],
                      ["mentions", "Mentions"],
                      ["none", "Off"],
                    ] as const
                  ).map(([mode, label]) =>
                    h.button
                      .attr("type", "button")
                      .class(p.notifications === mode ? "notif-pill active" : "notif-pill")
                      .attr("aria-pressed", String(p.notifications === mode))
                      .attr("data-eui-action", "1")
                      .on("click", SettingsMsg.SetNotifications({ mode }))
                      .children(label),
                  ),
                ),
              ),
              h.button
                .attr("type", "button")
                .class("inspector-row")
                .attr("role", "switch")
                .attr("aria-checked", String(p.showPreviews))
                .attr("data-action", "setting")
                .attr("data-value", "showPreviews")
                .attr("data-eui-action", "1")
                .on("click", SettingsMsg.ToggleShowPreviews())
                .children(
                  icon(h, "message-circle"),
                  h.span.class("row-label").children("Message previews"),
                  h.span.class("switch-track"),
                ),
              h.button
                .attr("type", "button")
                .class("inspector-row")
                .attr("role", "switch")
                .attr("aria-checked", String(p.sound))
                .attr("data-action", "setting")
                .attr("data-value", "sound")
                .attr("data-eui-action", "1")
                .on("click", SettingsMsg.ToggleSound())
                .children(
                  icon(h, "bell-off"),
                  h.span.class("row-label").children("Notification sound"),
                  h.span.class("switch-track"),
                ),
              h.button
                .attr("type", "button")
                .class("inspector-row")
                .attr("data-action", "open-global-notifications")
                .children(
                  icon(h, "settings-2"),
                  h.span.class("row-label").children("Rules, schedule & AI triage"),
                  icon(h, "chevron-right").class("icon row-chevron"),
                ),
            ),
          ),
          h.div.class("inspector-group").children(
            h.div.class("inspector-group-title").children("Workspace"),
            h.div.class("inspector-card").children(
              navButton("user-round", "Accounts", "panel", "accounts", SettingsMsg.OpenAccounts()),
              p.rocketRoomAccountId &&
                navButton(
                  "plus",
                  "Create room",
                  "create-room",
                  p.rocketRoomAccountId,
                  SettingsMsg.CreateRoom(),
                ),
              navButton("folders", "Chat folders", "folder-manager", "", SettingsMsg.OpenFolders()),
            ),
          ),
        ),
      );
  },
});

// ---------------------------------------------------------------------------
// ChatNotificationsCard (@effect/ui component for per-chat notification rules)
// ---------------------------------------------------------------------------

const ChatNotifMsg = UiSchema.TaggedEnum({
  SetMode: { mode: ChatNotificationOverrideSchema },
  Snooze: { durationMs: Schema.NullOr(Schema.Number) },
  SetPreviews: { value: PreviewOverrideSchema },
});

export const ChatNotifEvents = UiSchema.TaggedEnum({
  SetMode: { mode: ChatNotificationOverrideSchema },
  Snooze: { durationMs: Schema.NullOr(Schema.Number) },
  SetPreviews: { value: PreviewOverrideSchema },
});

function formatMuteUntil(muteUntil: number | null) {
  if (!muteUntil || muteUntil <= Date.now()) return "";
  return new Date(muteUntil).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

export const ChatNotificationsCard = Html.component({
  name: "WorkspaceChatNotificationsCard",
  props: Schema.Struct({
    muted: Schema.Boolean,
    muteUntil: Schema.NullOr(Schema.Number),
    mode: ChatNotificationOverrideSchema,
    previews: PreviewOverrideSchema,
    advancedChatId: Schema.optionalKey(Schema.String),
    advancedSummary: Schema.optionalKey(Schema.String),
  }),
  model: Schema.Struct({}),
  message: ChatNotifMsg,
  events: ChatNotifEvents,
}).make({
  init: () => ({}),
  update: ($, msg) =>
    ChatNotifMsg.match(msg, {
      SetMode: ({ mode }) => $.emit(ChatNotifEvents.SetMode({ mode })),
      Snooze: ({ durationMs }) => $.emit(ChatNotifEvents.Snooze({ durationMs })),
      SetPreviews: ({ value }) => $.emit(ChatNotifEvents.SetPreviews({ value })),
    }),
  view: (h) => {
    const p = h.props;
    const untilLabel = formatMuteUntil(p.muteUntil);
    return h.div.class("inspector-group").children(
      h.div.class("inspector-group-title").children("Notifications"),
      h.div.class("inspector-card").children(
        h.div.class("notif-row").children(
          h.span.class("notif-label").children("Alerts"),
          h.div.class("notif-segmented").attr("role", "group").attr("aria-label", "Chat notification mode").children(
            ...(
              [
                ["", "Default"],
                ["all", "All"],
                ["mentions", "Mentions"],
                ["none", "Off"],
              ] as const
            ).map(([mode, label]) =>
              h.button
                .attr("type", "button")
                .class(p.mode === mode ? "notif-pill active" : "notif-pill")
                .attr("aria-pressed", String(p.mode === mode))
                .attr("data-eui-action", "1")
                .on("click", ChatNotifMsg.SetMode({ mode }))
                .children(label),
            ),
          ),
        ),
        h.div.class("notif-row").children(
          h.span
            .class("notif-label")
            .children(untilLabel ? `Muted until ${untilLabel}` : p.muted ? "Muted" : "Snooze"),
          h.div.class("notif-segmented").attr("role", "group").attr("aria-label", "Mute duration").children(
            p.muted
              ? h.button
                  .attr("type", "button")
                  .class("notif-pill active")
                  .attr("data-eui-action", "1")
                  .on("click", ChatNotifMsg.Snooze({ durationMs: null }))
                  .children("Unmute")
              : h.button
                  .attr("type", "button")
                  .class("notif-pill")
                  .attr("data-eui-action", "1")
                  .on("click", ChatNotifMsg.Snooze({ durationMs: 3600_000 }))
                  .children("1h"),
            !p.muted &&
              h.button
                .attr("type", "button")
                .class("notif-pill")
                .attr("data-eui-action", "1")
                .on("click", ChatNotifMsg.Snooze({ durationMs: 8 * 3600_000 }))
                .children("8h"),
            !p.muted &&
              h.button
                .attr("type", "button")
                .class("notif-pill")
                .attr("data-eui-action", "1")
                .on("click", ChatNotifMsg.Snooze({ durationMs: -1 }))
                .children("Always"),
          ),
        ),
        h.div.class("notif-row").children(
          h.span.class("notif-label").children("Previews"),
          h.div.class("notif-segmented").attr("role", "group").attr("aria-label", "Chat preview override").children(
            ...(
              [
                ["", "Default"],
                ["on", "Show"],
                ["off", "Hide"],
              ] as const
            ).map(([value, label]) =>
              h.button
                .attr("type", "button")
                .class(p.previews === value ? "notif-pill active" : "notif-pill")
                .attr("aria-pressed", String(p.previews === value))
                .attr("data-eui-action", "1")
                .on("click", ChatNotifMsg.SetPreviews({ value }))
                .children(label),
            ),
          ),
        ),
        p.advancedChatId &&
          panelRow(
            h,
            "settings-2",
            "Exceptions, schedule & AI",
            "open-chat-notifications",
            p.advancedChatId,
          )
            .class("inspector-row notif-advanced-row")
            .children(
              p.advancedSummary &&
                h.small.class("notif-row-tail").children(p.advancedSummary),
              icon(h, "chevron-right").class("icon row-chevron"),
            ),
      ),
    );
  },
});

// ---------------------------------------------------------------------------
// Inspector Panel renderer
// ---------------------------------------------------------------------------

function navRow<Msg>(h: ViewHelper<Msg>, glyph: string, label: string, action: string, value = "") {
  return panelRow(h, glyph, label, action, value).children(
    icon(h, "chevron-right").class("icon row-chevron"),
  );
}

export type ThreadsFilter = "all" | "following" | "unread" | "mentions";

const threadTime = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const threadDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
function formatThreadWhen(ms: number) {
  const now = new Date();
  const d = new Date(ms);
  return d.toDateString() === now.toDateString() ? threadTime.format(d) : threadDate.format(d);
}

export interface ChatShareLink {
  readonly url: string;
  readonly label: string;
  readonly handle?: string;
}

export function chatShareLink(
  chat?: Pick<Chat, "id" | "accountId" | "source" | "type" | "username" | "slug" | "name">,
  accountUrl?: string,
): ChatShareLink | undefined {
  if (!chat) return undefined;
  if (chat.source === "Rocket.Chat") {
    const url = buildRocketLink(accountUrl, chat);
    if (!url) return undefined;
    return {
      url,
      label: url.replace(/^https?:\/\//i, ""),
    };
  }
  if (chat.source !== "Telegram") return undefined;
  const cleanUser = chat.username?.trim().replace(/^@+/, "");
  if (cleanUser) {
    return {
      url: `https://t.me/${encodeURIComponent(cleanUser)}`,
      label: `@${cleanUser}`,
      handle: cleanUser,
    };
  }
  const peer = chat.id.startsWith(chat.accountId + ":")
    ? chat.id.slice(chat.accountId.length + 1)
    : chat.id;
  const match = /^u:([1-9]\d*)$/.exec(peer);
  if (match && ["Direct message", "Bot"].includes(chat.type)) {
    const url = `tg://user?id=${match[1]}`;
    return { url, label: url };
  }
  return undefined;
}

export interface InspectorRenderParams {
  readonly panel: Panel;
  readonly chat?: Chat;
  readonly accountUrl?: string;
  readonly copiedChatLinkId?: string;
  readonly threadId?: string;
  readonly threadShareUrl?: string;
  readonly threadLinkCopied?: boolean;
  readonly chatNotificationsView?: unknown;
  readonly chatNotificationsSummary?: string;
  readonly chatAdvancedNotificationsView?: unknown;
  readonly globalNotificationsView?: unknown;
  readonly telegramDetailsTitle: string;
  readonly telegramDetailsView: unknown;
  readonly threadTypingStatus: string;
  readonly historyMessages: readonly Message[];
  readonly memberNames: readonly string[];
  readonly collection: readonly Message[];
  readonly loadingCollection: boolean;
  readonly collectionError?: string;
  readonly threadCursor: string | null;
  readonly threadLoading: boolean;
  readonly threadError?: string;
  readonly threadBackToList?: boolean;
  readonly threadsList?: readonly Message[];
  readonly threadsFilter?: ThreadsFilter;
  readonly threadsQuery?: string;
  readonly threadsLoading?: boolean;
  readonly threadsError?: string;
  readonly threadsCursor?: string | null;
  readonly collectionTimeline: readonly unknown[];
  readonly threadTimeline: readonly unknown[];
  readonly threadComposer: unknown;
}

export function renderInspectorPanel<Msg>(
  h: ViewHelper<Msg>,
  p: InspectorRenderParams,
): false | View.Content<Msg, never> {
  if (!p.panel || p.panel === "accounts" || p.panel === "settings") return false;
  const c = p.chat;
  const title = {
    accounts: "Accounts",
    settings: "Settings",
    notifications: "Notification rules",
    "chat-notifications": "Chat notifications",
    details: "Details",
    "telegram-details": p.telegramDetailsTitle,
    thread: "Thread",
    threads: "Threads",
    media: "Attachments",
    members: "Members",
    starred: "Saved messages",
    pinned: "Pinned messages",
  }[p.panel];

  const selectedMedia = p.historyMessages.filter((m) => safeLink(m.attachment));
  const chatTone = c ? Array.from(c.name).reduce((n, v) => n + v.charCodeAt(0), 0) % 4 : 0;
  const shareLink = chatShareLink(c, p.accountUrl);
  const linkCopied = Boolean(c && p.copiedChatLinkId === c.id);
  const unreadThreadIds = new Set(c?.unreadThreads ?? []);
  const activeThreadsFilter = p.threadsFilter ?? "all";
  const visibleThreads = (p.threadsList ?? []).filter((m) => {
    if (activeThreadsFilter === "mentions") return Boolean(m.threadMentioned);
    if (activeThreadsFilter === "unread")
      return Boolean(m.threadUnread || unreadThreadIds.has(m.id));
    if (activeThreadsFilter === "following") return Boolean(m.threadParticipating);
    return true;
  });

  return h.aside
    .class("inspector")
    .attr("id", "inspector-pane")
    .children(
      resizeHandle(h, "inspector"),
      h.header.class("top").children(
        p.panel === "thread" &&
          p.threadBackToList &&
          tool(h, "arrow-left", "Back to threads", "panel", "threads"),
        h.h2.children(title),
        p.panel === "thread" &&
          p.threadTypingStatus &&
          h.small.class("typing-indicator").attr("role", "status").children(p.threadTypingStatus),
        p.panel === "thread" &&
          p.threadShareUrl &&
          tool(
            h,
            p.threadLinkCopied ? "check" : "link",
            p.threadLinkCopied ? "Thread link copied" : "Copy thread link",
            "copy-thread-link",
            p.threadId || "",
            p.threadLinkCopied ? "copied" : "",
          ),
        p.panel === "threads" &&
          c &&
          unreadThreadIds.size > 0 &&
          tool(h, "check-check", "Mark all threads read", "read", c.id),
        tool(h, "x", "Close panel", "close-panel"),
      ),
      p.panel === "telegram-details" && (p.telegramDetailsView as View.Content<Msg, never>),
      p.panel === "notifications" &&
        h.div.class("details notif-panel").children(p.globalNotificationsView as View.Content<Msg, never>),
      p.panel === "chat-notifications" &&
        c &&
        h.div.class("details notif-panel").children(p.chatAdvancedNotificationsView as View.Content<Msg, never>),
      p.panel === "details" &&
        c &&
        h.div.class("details").children(
          h.header.class("chat-identity").children(
            h.span
              .class("identity-avatar tone" + chatTone)
              .children(initials(c.name), telegramAvatar(h, c.avatar)),
            h.div.children(
              h.h2.children(c.name),
              h.p.children(c.source + " · " + providerName(c)),
              shareLink &&
                h.button
                  .attr("type", "button")
                  .class("identity-link-btn" + (linkCopied ? " copied" : ""))
                  .attr("data-action", "copy-chat-link")
                  .attr("data-value", c.id)
                  .attr("title", `Copy link (${shareLink.url})`)
                  .children(
                    icon(h, linkCopied ? "check" : "copy"),
                    h.span.children(linkCopied ? "Link copied" : shareLink.label),
                  ),
            ),
          ),
          h.div.class("inspector-quick-grid").children(
            button(h, "", "chat-setting", "muted", "inspector-quick-tile")
              .attr("aria-pressed", String(c.muted))
              .children(icon(h, "bell-off"), h.span.children(c.muted ? "Unmute" : "Mute")),
            button(h, "", "details-search", "", "inspector-quick-tile").children(
              icon(h, "search"),
              h.span.children("Search"),
            ),
            button(h, "", "unread", "", "inspector-quick-tile").children(
              icon(h, "message-circle"),
              h.span.children("Mark unread"),
            ),
          ),
          p.chatNotificationsView
            ? (p.chatNotificationsView as View.Content<Msg, never>)
            : h.div.class("inspector-group").children(
                h.div.class("inspector-group-title").children("Notifications"),
                h.div.class("inspector-card").children(
                  panelRow(
                    h,
                    "settings-2",
                    "Exceptions, schedule & AI",
                    "open-chat-notifications",
                    c.id,
                  ).children(
                    p.chatNotificationsSummary &&
                      h.small.class("notif-row-tail").children(p.chatNotificationsSummary),
                    icon(h, "chevron-right").class("icon row-chevron"),
                  ),
                ),
              ),
          h.div.class("inspector-group").children(
            h.div.class("inspector-group-title").children("Chat"),
            h.div.class("inspector-card").children(
              c.source === "Rocket.Chat" &&
                navRow(h, "messages-square", "Threads", "panel", "threads"),
              c.source === "Rocket.Chat" &&
                ["c", "p", "channel", "group", "private", "private room"].includes(
                  c.type.toLowerCase(),
                ) &&
                navRow(h, "users", "Members", "panel", "members"),
              c.source === "Rocket.Chat" && navRow(h, "pin", "Pinned messages", "panel", "pinned"),
              c.source === "Rocket.Chat" &&
                navRow(h, "bookmark", "Saved messages", "panel", "starred"),
              c.source === "Telegram"
                ? navRow(h, "images", "Shared media", "tg-detail-open", "shared")
                : navRow(h, "images", "Shared media", "open-shared-media", ""),
              c.source === "Telegram" &&
                navRow(h, "bookmark", "Saved chats", "tg-detail-open", "saved"),
              c.source === "Telegram" &&
                ["Direct message", "Bot"].includes(c.type) &&
                navRow(h, "user-round", "Profile", "tg-detail-open", "profile"),
              c.type === "Bot" && navRow(h, "message-circle", "Bot commands", "bot-commands"),
            ),
          ),
          h.div.class("inspector-group").children(
            h.div.class("inspector-group-title").children("Workspace"),
            h.div.class("inspector-card").children(
              navRow(h, "folders", "Chat folders", "folder-membership"),
              c.source === "Telegram" &&
                navRow(h, "message-circle", "Create poll", "poll-create"),
              c.source === "Telegram" &&
                ["Group", "Channel", "Forum"].includes(c.type) &&
                navRow(h, "settings-2", "Manage chat", "chat-admin", "management"),
            ),
          ),
          h.div.class("inspector-group").children(
            h.div.class("inspector-group-title").children("Actions"),
            h.div.class("inspector-card").children(
              shareLink &&
                panelRow(
                  h,
                  linkCopied ? "check" : "link",
                  linkCopied ? "Link copied" : "Copy link",
                  "copy-chat-link",
                  c.id,
                ).children(
                  shareLink.handle &&
                    h.small.class("notif-row-tail").children(`t.me/${shareLink.handle}`),
                ),
              c.source === "Telegram" &&
                panelRow(
                  h,
                  "pin",
                  c.pinned ? "Unpin chat" : "Pin chat",
                  "chat-setting",
                  "pinned",
                ),
              panelRow(
                h,
                "library",
                c.archived ? "Restore chat" : "Archive chat",
                "chat-setting",
                "archived",
              ).class(c.archived ? "inspector-row" : "inspector-row inspector-danger"),
            ),
          ),
        ),
      p.panel === "members" &&
        h.div
          .class("details choices")
          .children(
            ...p.memberNames.map((name) => h.div.class("panel-row").children(name)),
            p.loadingCollection &&
              !p.memberNames.length &&
              h.p.class("thread-status").attr("role", "status").children("Loading members…"),
            !p.loadingCollection &&
              p.collectionError &&
              h.div
                .class("thread-error-box")
                .attr("role", "status")
                .children(
                  h.span.children(p.collectionError),
                  button(h, "Retry", "retry-collection"),
                ),
            !p.loadingCollection &&
              !p.collectionError &&
              !p.memberNames.length &&
              h.p.children("No members"),
          ),
      (p.panel === "pinned" || p.panel === "starred") &&
        h.div
          .class("thread-body")
          .children(
            ...(p.collectionTimeline as ReadonlyArray<View.Content<Msg, never>>),
            p.loadingCollection &&
              !p.collection.length &&
              h.p.class("thread-status").attr("role", "status").children("Loading messages…"),
            !p.loadingCollection &&
              p.collectionError &&
              h.div
                .class("thread-error-box")
                .attr("role", "status")
                .children(
                  h.span.children(p.collectionError),
                  button(h, "Retry", "retry-collection"),
                ),
            !p.loadingCollection &&
              !p.collectionError &&
              !p.collection.length &&
              h.p.children("No messages"),
          ),
      p.panel === "threads" &&
        h.div.class("threads-panel").children(
          h.div.class("threads-toolbar").children(
            h.label.class("threads-search").children(
              icon(h, "search"),
              h.input
                .attr("type", "search")
                .attr("name", "threads-query")
                .attr("placeholder", "Search threads…")
                .attr("aria-label", "Search threads")
                .prop("value", p.threadsQuery ?? ""),
            ),
            h.div.class("threads-filters").attr("role", "group").attr("aria-label", "Filter threads").children(
              ...(
                [
                  ["all", "All"],
                  ["following", "Following"],
                  ["unread", "Unread"],
                  ["mentions", "Mentions"],
                ] as const
              ).map(([value, label]) =>
                button(h, label, "threads-filter", value, "threads-filter-pill").attr(
                  "aria-pressed",
                  String(activeThreadsFilter === value),
                ),
              ),
            ),
          ),
          h.div.class("threads-list").children(
            p.threadsLoading && !visibleThreads.length && h.p.class("empty").children("Loading threads…"),
            !p.threadsLoading &&
              p.threadsError &&
              h.div
                .class("thread-error-box")
                .attr("role", "status")
                .children(
                  h.span.children(p.threadsError),
                  button(h, "Retry", "retry-threads"),
                ),
            !p.threadsLoading &&
              !p.threadsError &&
              !visibleThreads.length &&
              h.p.class("empty").children(
                activeThreadsFilter === "all"
                  ? "No threads in this room"
                  : activeThreadsFilter === "unread"
                    ? "No unread threads"
                    : activeThreadsFilter === "mentions"
                      ? "No threads with mentions"
                      : "No threads you participated in",
              ),
            ...visibleThreads.map((m) => {
              const tone = (m.author.charCodeAt(0) || 0) % 4;
              const replies = m.comments?.count || m.raw?.tcount || 0;
              const isUnread = Boolean(m.threadUnread || unreadThreadIds.has(m.id));
              const lastAt = m.threadLastAt || m.timestamp;
              return h.button
                .key(m.id)
                .attr("type", "button")
                .class("thread-card" + (isUnread ? " unread" : ""))
                .attr("data-action", "thread")
                .attr("data-value", m.id)
                .children(
                  h.span
                    .class("avatar tone" + tone)
                    .children(initials(m.author), telegramAvatar(h, m.avatar)),
                  h.div.class("thread-card-body").children(
                    h.div.class("thread-card-head").children(
                      h.strong.children(m.author),
                      h.time.children(formatThreadWhen(m.timestamp)),
                    ),
                    h.p
                      .class("thread-card-preview")
                      .children(m.text || m.fileName || "Attachment"),
                    h.div.class("thread-card-meta").children(
                      h.span.class("thread-card-replies").children(
                        icon(h, "messages-square"),
                        `${replies} ${replies === 1 ? "reply" : "replies"}`,
                      ),
                      h.span.class("thread-card-last").children(formatThreadWhen(lastAt)),
                      isUnread && h.span.class("thread-badge unread").children("Unread"),
                      m.threadMentioned && h.span.class("thread-badge mention").children("@"),
                    ),
                  ),
                );
            }),
            p.threadsCursor &&
              !p.threadsLoading &&
              button(h, "Load more threads", "threads-more", "", "load-earlier"),
          ),
        ),
      p.panel === "thread" &&
        h.div
          .class("thread-body")
          .attr("data-thread", p.threadId)
          .children(
            p.threadCursor && !p.threadLoading && button(h, "More replies", "thread-more"),
            ...(p.threadTimeline as ReadonlyArray<View.Content<Msg, never>>),
            p.threadLoading &&
              h.p.class("thread-status").attr("role", "status").children("Loading replies…"),
            !p.threadLoading &&
              p.threadError &&
              h.div
                .class("thread-error-box")
                .attr("role", "status")
                .children(
                  h.span.children(p.threadError),
                  button(h, "Retry", "thread-retry"),
                ),
          ),
      p.panel === "thread" && (p.threadComposer as View.Content<Msg, never>),
      p.panel === "media" &&
        h.div
          .class("details choices")
          .children(
            !selectedMedia.length && h.p.children("No attachments in loaded messages"),
            ...selectedMedia.map((m) =>
              panelRow(h, "paperclip", m.fileName || m.text || "Attachment", "attachment", m.id),
            ),
          ),
    );
}
