import { sequence, list, view } from "effectweb";
import { type Content, type Actions } from "../ui/component";
import { messages } from "effectweb/advanced";

import { Schema } from "effect";
import { formatRocketLocalTime, initials, rocketStatusMeta, rocketUserProfile, safeLink, telegramAvatar } from "../messages";
import { replaceEmojiShortcodes } from "../emoji-shortcodes";
import { hasRocketMembers } from "../mention-picker";
import { buildRocketLink } from "../rocket-links";
import { button, icon, panelRow, tool } from "../ui/controls";
import { resizeHandle } from "../ui/pane-sizing";
import type { Chat, Message } from "../types";
import type { Panel } from "./model";

const providerName = (a: Chat) => a.type || a.source;

export const NotificationModeSchema = Schema.Literals(["all", "mentions", "none"]);
const ChatNotificationOverrideSchema = Schema.Literals(["", "all", "mentions", "none"]);
const PreviewOverrideSchema = Schema.Literals(["", "on", "off"]);

// ---------------------------------------------------------------------------
// SettingsDialog
// ---------------------------------------------------------------------------

export const SettingsEvents = messages({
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

const SettingsDialogProps = Schema.Struct({
  darkTheme: Schema.Boolean,
  compactDensity: Schema.Boolean,
  notifications: NotificationModeSchema,
  sound: Schema.Boolean,
  showPreviews: Schema.Boolean,
  rocketRoomAccountId: Schema.String,
});
export const SettingsDialog = view<{
  data: typeof SettingsDialogProps.Type;
  actions: Actions<typeof SettingsEvents.Type>;
}>(({ data, actions }) => {
  const p = data;
  const navButton = (
    glyph: string,
    label: string,
    action: string,
    value: string,
    activate: () => void,
  ) => (
    <button
      type="button"
      class="inspector-row"
      data-action={action}
      data-value={value}
      data-local-action="1"
      onClick={() => {
        activate();
      }}
    >
      {icon(glyph)}
      <span class="row-label">{label}</span>
      {icon("chevron-right", "row-chevron")}
    </button>
  );

  return (
    <dialog
      class="pref-dialog settings-dialog"
      aria-label="Settings"
      onCancel={(event) => {
        event.preventDefault();
        actions.Close();
      }}
    >
      <header>
        <h2>Settings</h2>
        <button
          type="button"
          class="tool "
          data-action="close-panel"
          data-local-action="1"
          aria-label="Close settings"
          title="Close settings"
          onClick={() => {
            actions.Close();
          }}
        >
          {icon("x")}
        </button>
      </header>
      <div class="settings-list">
        <div class="inspector-group">
          <div class="inspector-group-title">Appearance</div>
          <div class="inspector-card">
            <button
              type="button"
              class="inspector-row"
              role="switch"
              aria-checked={String(p.darkTheme)}
              data-action="setting"
              data-value="theme"
              data-local-action="1"
              onClick={() => {
                actions.ToggleTheme();
              }}
            >
              {icon("sliders-horizontal")}
              <span class="row-label">Dark theme</span>
              <span class="switch-track" />
            </button>
            <button
              type="button"
              class="inspector-row"
              role="switch"
              aria-checked={String(p.compactDensity)}
              data-action="setting"
              data-value="density"
              data-local-action="1"
              onClick={() => {
                actions.ToggleDensity();
              }}
            >
              {icon("layers")}
              <span class="row-label">Compact density</span>
              <span class="switch-track" />
            </button>
          </div>
        </div>
        <div class="inspector-group">
          <div class="inspector-group-title">Desktop notifications</div>
          <div class="inspector-card">
            <div class="notif-row">
              <span class="notif-label">Notify for</span>
              <div class="notif-segmented" role="group" aria-label="Desktop notification mode">
                {list(
                  [
                    ["all", "All"],
                    ["mentions", "Mentions"],
                    ["none", "Off"],
                  ] as const,
                  ([id]) => String(id),
                  ([mode, label]) => (
                    <button
                      type="button"
                      class={p.notifications === mode ? "notif-pill active" : "notif-pill"}
                      aria-pressed={String(p.notifications === mode)}
                      data-local-action="1"
                      onClick={() => {
                        actions.SetNotifications({ mode });
                      }}
                    >
                      {label}
                    </button>
                  ),
                )}
              </div>
            </div>
            <button
              type="button"
              class="inspector-row"
              role="switch"
              aria-checked={String(p.showPreviews)}
              data-action="setting"
              data-value="showPreviews"
              data-local-action="1"
              onClick={() => {
                actions.ToggleShowPreviews();
              }}
            >
              {icon("message-circle")}
              <span class="row-label">Message previews</span>
              <span class="switch-track" />
            </button>
            <button
              type="button"
              class="inspector-row"
              role="switch"
              aria-checked={String(p.sound)}
              data-action="setting"
              data-value="sound"
              data-local-action="1"
              onClick={() => {
                actions.ToggleSound();
              }}
            >
              {icon("bell-off")}
              <span class="row-label">Notification sound</span>
              <span class="switch-track" />
            </button>
            <button type="button" class="inspector-row" data-action="open-global-notifications">
              {icon("settings-2")}
              <span class="row-label">{"Rules, schedule & AI triage"}</span>
              {icon("chevron-right", "row-chevron")}
            </button>
          </div>
        </div>
        <div class="inspector-group">
          <div class="inspector-group-title">Workspace</div>
          <div class="inspector-card">
            {navButton("user-round", "Accounts", "panel", "accounts", actions.OpenAccounts)}
            {p.rocketRoomAccountId &&
              navButton("plus", "Create room", "create-room", p.rocketRoomAccountId, () =>
                actions.CreateRoom({ accountId: data.rocketRoomAccountId! }),
              )}
            {navButton("folders", "Chat folders", "folder-manager", "", actions.OpenFolders)}
          </div>
        </div>
      </div>
    </dialog>
  );
});

// ---------------------------------------------------------------------------
// ChatNotificationsCard (per-chat notification rules)
// ---------------------------------------------------------------------------

export const ChatNotifEvents = messages({
  SetMode: { mode: ChatNotificationOverrideSchema },
  Snooze: { durationMs: Schema.NullOr(Schema.Number) },
  SetPreviews: { value: PreviewOverrideSchema },
});

export function formatMuteUntil(muteUntil: number | null) {
  if (!muteUntil || muteUntil <= Date.now()) return "";
  return new Date(muteUntil).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

const ChatNotificationsCardProps = Schema.Struct({
  muted: Schema.Boolean,
  muteUntil: Schema.NullOr(Schema.Number),
  untilLabel: Schema.optionalKey(Schema.String),
  mode: ChatNotificationOverrideSchema,
  previews: PreviewOverrideSchema,
  advancedChatId: Schema.optionalKey(Schema.String),
  advancedSummary: Schema.optionalKey(Schema.String),
});
export const ChatNotificationsCard = view<{
  data: typeof ChatNotificationsCardProps.Type;
  actions: Actions<typeof ChatNotifEvents.Type>;
}>(({ data, actions }) => {
  const p = data;
  const untilLabel = p.untilLabel;
  return (
    <div class="inspector-group">
      <div class="inspector-group-title">Notifications</div>
      <div class="inspector-card">
        <div class="notif-row">
          <span class="notif-label">Alerts</span>
          <div class="notif-segmented" role="group" aria-label="Chat notification mode">
            {list(
              [
                ["", "Default"],
                ["all", "All"],
                ["mentions", "Mentions"],
                ["none", "Off"],
              ] as const,
              ([id]) => String(id),
              ([mode, label]) => (
                <button
                  type="button"
                  class={p.mode === mode ? "notif-pill active" : "notif-pill"}
                  aria-pressed={String(p.mode === mode)}
                  data-local-action="1"
                  onClick={() => {
                    actions.SetMode({ mode });
                  }}
                >
                  {label}
                </button>
              ),
            )}
          </div>
        </div>
        <div class="notif-row">
          <span class="notif-label">
            {untilLabel ? `Muted until ${untilLabel}` : p.muted ? "Muted" : "Snooze"}
          </span>
          <div class="notif-segmented" role="group" aria-label="Mute duration">
            {p.muted ? (
              <button
                type="button"
                class="notif-pill active"
                data-local-action="1"
                onClick={() => {
                  actions.Snooze({ durationMs: null });
                }}
              >
                Unmute
              </button>
            ) : (
              <button
                type="button"
                class="notif-pill"
                data-local-action="1"
                onClick={() => {
                  actions.Snooze({ durationMs: 3600_000 });
                }}
              >
                1h
              </button>
            )}
            {!p.muted && (
              <button
                type="button"
                class="notif-pill"
                data-local-action="1"
                onClick={() => {
                  actions.Snooze({ durationMs: 8 * 3600_000 });
                }}
              >
                8h
              </button>
            )}
            {!p.muted && (
              <button
                type="button"
                class="notif-pill"
                data-local-action="1"
                onClick={() => {
                  actions.Snooze({ durationMs: -1 });
                }}
              >
                Always
              </button>
            )}
          </div>
        </div>
        <div class="notif-row">
          <span class="notif-label">Previews</span>
          <div class="notif-segmented" role="group" aria-label="Chat preview override">
            {list(
              [
                ["", "Default"],
                ["on", "Show"],
                ["off", "Hide"],
              ] as const,
              ([id]) => String(id),
              ([value, label]) => (
                <button
                  type="button"
                  class={p.previews === value ? "notif-pill active" : "notif-pill"}
                  aria-pressed={String(p.previews === value)}
                  data-local-action="1"
                  onClick={() => {
                    actions.SetPreviews({ value });
                  }}
                >
                  {label}
                </button>
              ),
            )}
          </div>
        </div>
        {p.advancedChatId && (
          <button
            type="button"
            data-action="open-chat-notifications"
            data-value={p.advancedChatId}
            class="inspector-row notif-advanced-row"
          >
            {icon("settings-2")}
            <span class="row-label">{"Exceptions, schedule & AI"}</span>
            {p.advancedSummary && <small class="notif-row-tail">{p.advancedSummary}</small>}
            {icon("chevron-right", "row-chevron")}
          </button>
        )}
      </div>
    </div>
  );
});

// ---------------------------------------------------------------------------
// Inspector Panel renderer
// ---------------------------------------------------------------------------

function navRow(glyph: string, label: string, action: string, value = "") {
  return (
    <button type="button" data-action={action} data-value={value} class="inspector-row">
      {icon(glyph)}
      <span class="row-label">{label}</span>
      {icon("chevron-right", "row-chevron")}
    </button>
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

export type RocketMember = {
  _id: string;
  username: string;
  name?: string;
  status?: string;
  roles?: string[];
  isSelf?: boolean;
};

function memberRow(m: RocketMember, accountId: string, p: InspectorRenderParams) {
  const username = m.username || "";
  const name = m.name || username || m._id;
  const expanded = !!username && p.memberProfile === username;
  const profile = expanded ? rocketUserProfile(accountId, username) : undefined;
  const status = rocketStatusMeta(m.status || profile?.status);
  const avatar = username && "/api/accounts/" + encodeURIComponent(accountId) +
    "/rocket-avatar?u=" + encodeURIComponent(username);
  const roles = (m.roles ?? []).map(role => role.replace(/[-_]/g, " ").replace(/^./, c => c.toUpperCase()));
  return (
    <div class="member-item">
      <div class="member-line">
        <button type="button" class="member-person" disabled={!username} data-action="member-profile"
          data-value={username} aria-expanded={expanded} title={"View profile · " + name}>
          <span class={"user-card-avatar tone" + (name.charCodeAt(0) % 4)}>
            {initials(name)}{telegramAvatar(avatar)}
          </span>
          <span class="member-label">
            <strong>{name}{m.isSelf && " (you)"}</strong>
            <span class="member-meta">
              <span class={"user-card-dot status-" + status.cls} aria-hidden="true" />
              {status.label}
              {roles.length > 0 && <span class="member-roles">{roles.join(" · ")}</span>}
            </span>
          </span>
        </button>
        {username && !m.isSelf && tool("message-circle", "Message " + name, "rocket-open-dm",
          JSON.stringify([accountId, username]), "member-message")}
      </div>
      {expanded && (
        <div class="member-profile" role="region" aria-label={"Profile of " + name}>
          <strong>{"@" + username}</strong>
          {profile?.statusText && <span>{replaceEmojiShortcodes(profile.statusText)}</span>}
          {profile?.bio && <span>{profile.bio}</span>}
          {typeof profile?.utcOffset === "number" &&
            <span>{"Local time: " + formatRocketLocalTime(profile.utcOffset)}</span>}
          {!profile && <span>{p.memberProfileLoading ? "Loading profile…" : "Profile details unavailable"}</span>}
        </div>
      )}
    </div>
  );
}

export interface InspectorRenderParams {
  readonly panel: Panel;
  readonly chat?: Chat;
  readonly accountUrl?: string;
  readonly copiedChatLinkId?: string;
  readonly threadId?: string;
  readonly threadShareUrl?: string;
  readonly threadLinkCopied?: boolean;
  readonly chatNotificationsView?: Content;
  readonly chatNotificationsSummary?: string;
  readonly chatAdvancedNotificationsView?: Content;
  readonly globalNotificationsView?: Content;
  readonly telegramDetailsTitle: string;
  readonly telegramDetailsView: Content;
  readonly threadTypingStatus: string;
  readonly historyMessages: readonly Message[];
  readonly members: readonly RocketMember[];
  readonly memberTotal?: number;
  readonly memberProfile?: string;
  readonly memberProfileLoading?: boolean;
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
  readonly collectionTimeline: readonly Content[];
  readonly threadTimeline: readonly Content[];
  readonly threadComposer: Content;
}

export function renderInspectorPanel(p: InspectorRenderParams): false | Content {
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
    members: p.memberTotal ? "Members (" + p.memberTotal + ")" : "Members",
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

  return (
    <aside class="inspector" id="inspector-pane">
      {resizeHandle("inspector")}
      <header class="top">
        {p.panel === "thread" &&
          p.threadBackToList &&
          tool("arrow-left", "Back to threads", "panel", "threads")}
        <h2>{title}</h2>
        {p.panel === "thread" && p.threadTypingStatus && (
          <small class="typing-indicator" role="status">
            {p.threadTypingStatus}
          </small>
        )}
        {p.panel === "thread" &&
          p.threadShareUrl &&
          tool(
            p.threadLinkCopied ? "check" : "link",
            p.threadLinkCopied ? "Thread link copied" : "Copy thread link",
            "copy-thread-link",
            p.threadId || "",
            p.threadLinkCopied ? "copied" : "",
          )}
        {p.panel === "threads" &&
          c &&
          unreadThreadIds.size > 0 &&
          tool("check-check", "Mark all threads read", "read", c.id)}
        {tool("x", "Close panel", "close-panel")}
      </header>
      {p.panel === "telegram-details" && p.telegramDetailsView}
      {p.panel === "notifications" && (
        <div class="details notif-panel">{p.globalNotificationsView}</div>
      )}
      {p.panel === "chat-notifications" && c && (
        <div class="details notif-panel">{p.chatAdvancedNotificationsView}</div>
      )}
      {p.panel === "details" && c && (
        <div class="details">
          <header class="chat-identity">
            <span class={"identity-avatar tone" + chatTone}>
              {initials(c.name)}
              {telegramAvatar(c.avatar)}
            </span>
            <div>
              <h2>{c.name}</h2>
              <p>{c.source + " · " + providerName(c)}</p>
              {shareLink && (
                <button
                  type="button"
                  class={"identity-link-btn" + (linkCopied ? " copied" : "")}
                  data-action="copy-chat-link"
                  data-value={c.id}
                  title={`Copy link (${shareLink.url})`}
                >
                  {icon(linkCopied ? "check" : "copy")}
                  <span>{linkCopied ? "Link copied" : shareLink.label}</span>
                </button>
              )}
            </div>
          </header>
          <div class="inspector-quick-grid">
            <button
              type="button"
              data-action="chat-setting"
              data-value="muted"
              class="inspector-quick-tile"
              aria-pressed={String(c.muted)}
            >
              {icon("bell-off")}
              <span>{c.muted ? "Unmute" : "Mute"}</span>
            </button>
            <button
              type="button"
              data-action="details-search"
              data-value=""
              class="inspector-quick-tile"
            >
              {icon("search")}
              <span>Search</span>
            </button>
            <button type="button" data-action="unread" data-value="" class="inspector-quick-tile">
              {icon("message-circle")}
              <span>Mark unread</span>
            </button>
          </div>
          {p.chatNotificationsView ? (
            p.chatNotificationsView
          ) : (
            <div class="inspector-group">
              <div class="inspector-group-title">Notifications</div>
              <div class="inspector-card">
                <button
                  type="button"
                  data-action="open-chat-notifications"
                  data-value={c.id}
                  class="inspector-row"
                >
                  {icon("settings-2")}
                  <span class="row-label">{"Exceptions, schedule & AI"}</span>
                  {p.chatNotificationsSummary && (
                    <small class="notif-row-tail">{p.chatNotificationsSummary}</small>
                  )}
                  {icon("chevron-right", "row-chevron")}
                </button>
              </div>
            </div>
          )}
          <div class="inspector-group">
            <div class="inspector-group-title">Chat</div>
            <div class="inspector-card">
              {c.source === "Rocket.Chat" &&
                navRow("messages-square", "Threads", "panel", "threads")}
              {hasRocketMembers(c) && navRow("users", "Members", "panel", "members")}
              {c.source === "Rocket.Chat" && navRow("pin", "Pinned messages", "panel", "pinned")}
              {c.source === "Rocket.Chat" &&
                navRow("bookmark", "Saved messages", "panel", "starred")}
              {c.source === "Telegram"
                ? navRow("images", "Shared media", "tg-detail-open", "shared")
                : navRow("images", "Shared media", "open-shared-media", "")}
              {c.source === "Telegram" &&
                navRow("bookmark", "Saved chats", "tg-detail-open", "saved")}
              {c.source === "Telegram" &&
                navRow("sliders-horizontal", "Chat appearance", "tg-detail-open", "appearance")}
              {c.source === "Telegram" &&
                ["Direct message", "Bot"].includes(c.type) &&
                navRow("user-round", "Profile", "tg-detail-open", "profile")}
              {c.type === "Bot" && navRow("message-circle", "Bot commands", "bot-commands")}
            </div>
          </div>
          <div class="inspector-group">
            <div class="inspector-group-title">Workspace</div>
            <div class="inspector-card">
              {navRow("folders", "Chat folders", "folder-membership")}
              {c.source === "Telegram" && navRow("message-circle", "Create poll", "poll-create")}
              {c.source === "Telegram" &&
                ["Group", "Channel", "Forum"].includes(c.type) &&
                navRow("settings-2", "Manage chat", "chat-admin", "management")}
            </div>
          </div>
          <div class="inspector-group">
            <div class="inspector-group-title">Actions</div>
            <div class="inspector-card">
              {shareLink && (
                <button
                  type="button"
                  data-action="copy-chat-link"
                  data-value={c.id}
                  class="inspector-row"
                >
                  {icon(linkCopied ? "check" : "link")}
                  <span class="row-label">{linkCopied ? "Link copied" : "Copy link"}</span>
                  {shareLink.handle && (
                    <small class="notif-row-tail">{`t.me/${shareLink.handle}`}</small>
                  )}
                </button>
              )}
              {c.source === "Telegram" &&
                panelRow("pin", c.pinned ? "Unpin chat" : "Pin chat", "chat-setting", "pinned")}
              <button
                type="button"
                data-action="chat-setting"
                data-value="archived"
                class={c.archived ? "inspector-row" : "inspector-row inspector-danger"}
              >
                {icon("library")}
                <span class="row-label">{c.archived ? "Restore chat" : "Archive chat"}</span>
              </button>
            </div>
          </div>
        </div>
      )}
      {p.panel === "members" && c && (
        <div class="details member-list">
          {list(sequence(p.members), (member) => memberRow(member, c.accountId, p))}
          {p.loadingCollection && (
            <p class="thread-status" role="status">
              {"Loading members…"}
            </p>
          )}
          {!p.loadingCollection && p.collectionError && (
            <div class="thread-error-box" role="status">
              <span>{p.collectionError}</span>
              {button("Retry", "retry-collection")}
            </div>
          )}
          {!p.loadingCollection && !p.collectionError && !p.members.length && <p>No members</p>}
          {!p.loadingCollection && !p.collectionError && p.members.length < (p.memberTotal ?? 0) &&
            button("More members", "members-more")}
        </div>
      )}
      {(p.panel === "pinned" || p.panel === "starred") && (
        <div class="thread-body">
          {p.collectionTimeline}
          {p.loadingCollection && !p.collection.length && (
            <p class="thread-status" role="status">
              {"Loading messages…"}
            </p>
          )}
          {!p.loadingCollection && p.collectionError && (
            <div class="thread-error-box" role="status">
              <span>{p.collectionError}</span>
              {button("Retry", "retry-collection")}
            </div>
          )}
          {!p.loadingCollection && !p.collectionError && !p.collection.length && <p>No messages</p>}
        </div>
      )}
      {p.panel === "threads" && (
        <div class="threads-panel">
          <div class="threads-toolbar">
            <label class="threads-search">
              {icon("search")}
              <input
                type="search"
                name="threads-query"
                placeholder="Search threads…"
                aria-label="Search threads"
                value={p.threadsQuery ?? ""}
              />
            </label>
            <div class="threads-filters" role="group" aria-label="Filter threads">
              {list(
                [
                  ["all", "All"],
                  ["following", "Following"],
                  ["unread", "Unread"],
                  ["mentions", "Mentions"],
                ] as const,
                ([id]) => String(id),
                ([value, label]) => (
                  <button
                    type="button"
                    data-action="threads-filter"
                    data-value={value}
                    class="threads-filter-pill"
                    aria-pressed={String(activeThreadsFilter === value)}
                  >
                    {label}
                  </button>
                ),
              )}
            </div>
          </div>
          <div class="threads-list">
            {p.threadsLoading && !visibleThreads.length && (
              <p class="empty">{"Loading threads…"}</p>
            )}
            {!p.threadsLoading && p.threadsError && (
              <div class="thread-error-box" role="status">
                <span>{p.threadsError}</span>
                {button("Retry", "retry-threads")}
              </div>
            )}
            {!p.threadsLoading && !p.threadsError && !visibleThreads.length && (
              <p class="empty">
                {activeThreadsFilter === "all"
                  ? "No threads in this room"
                  : activeThreadsFilter === "unread"
                    ? "No unread threads"
                    : activeThreadsFilter === "mentions"
                      ? "No threads with mentions"
                      : "No threads you participated in"}
              </p>
            )}
            {list(
              visibleThreads,
              (m) => m.id,
              (m) => {
                const tone = (m.author.charCodeAt(0) || 0) % 4;
                const replies = m.comments?.count || m.raw?.tcount || 0;
                const isUnread = Boolean(m.threadUnread || unreadThreadIds.has(m.id));
                const lastAt = m.threadLastAt || m.timestamp;
                return (
                  <button
                    type="button"
                    class={"thread-card" + (isUnread ? " unread" : "")}
                    data-action="thread"
                    data-value={m.id}
                  >
                    <span class={"avatar tone" + tone}>
                      {initials(m.author)}
                      {telegramAvatar(m.avatar)}
                    </span>
                    <div class="thread-card-body">
                      <div class="thread-card-head">
                        <strong>{m.author}</strong>
                        <time>{formatThreadWhen(m.timestamp)}</time>
                      </div>
                      <p class="thread-card-preview">{m.text || m.fileName || "Attachment"}</p>
                      <div class="thread-card-meta">
                        <span class="thread-card-replies">
                          {icon("messages-square")}
                          {`${replies} ${replies === 1 ? "reply" : "replies"}`}
                        </span>
                        <span class="thread-card-last">{formatThreadWhen(lastAt)}</span>
                        {isUnread && <span class="thread-badge unread">Unread</span>}
                        {m.threadMentioned && <span class="thread-badge mention">{"@"}</span>}
                      </div>
                    </div>
                  </button>
                );
              },
            )}
            {p.threadsCursor &&
              !p.threadsLoading &&
              button("Load more threads", "threads-more", "", "load-earlier")}
          </div>
        </div>
      )}
      {p.panel === "thread" && (
        <div class="thread-body" data-thread={p.threadId}>
          {p.threadCursor && !p.threadLoading && button("More replies", "thread-more")}
          {p.threadTimeline}
          {p.threadLoading && (
            <p class="thread-status" role="status">
              {"Loading replies…"}
            </p>
          )}
          {!p.threadLoading && p.threadError && (
            <div class="thread-error-box" role="status">
              <span>{p.threadError}</span>
              {button("Retry", "thread-retry")}
            </div>
          )}
        </div>
      )}
      {p.panel === "thread" && p.threadComposer}
      {p.panel === "media" && (
        <div class="details choices">
          {!selectedMedia.length && <p>No attachments in loaded messages</p>}
          {selectedMedia.map((m) =>
            panelRow("paperclip", m.fileName || m.text || "Attachment", "attachment", m.id),
          )}
        </div>
      )}
    </aside>
  );
}
