import { view } from "effectweb";
import { initials, telegramAvatar } from "../messages";
import { icon } from "../ui/controls";

interface HeaderProps {
  hasChat: boolean;
  chatName: string;
  chatAvatar: string;
  source: "" | "Telegram" | "Rocket.Chat";
  subtitle: string;
  typingStatus: string;
  isForum: boolean;
  topicsEnabled: boolean;
  topicTitle: string;
  threadsOpen?: boolean;
  unreadThreadsCount?: number;
  searchOpen: boolean;
  detailsOpen: boolean;
}
type Action = "OpenList" | "OpenTopics" | "OpenThreads" | "ToggleSearch" | "OpenDetails";
export const ConversationHeader = view<{ data: HeaderProps; actions: Record<Action, () => void> }>(
  ({ data: p, actions }) => {
    const tone = Array.from(p.chatName).reduce((n, v) => n + v.charCodeAt(0), 0) % 4;
    const heading = p.topicsEnabled
      ? p.topicTitle || "All messages"
      : p.chatName || "DerpMessenger";
    const count = p.unreadThreadsCount ?? 0;
    return (
      <header class="top">
        <button
          type="button"
          class="tool mobile"
          data-action="list"
          data-local-action="1"
          aria-label="Chat list"
          title="Chat list"
          onClick={() => actions.OpenList()}
        >
          {icon("panel-left-open")}
        </button>
        <div class="chat-title">
          {p.hasChat && (
            <span class={"top-avatar tone" + tone} aria-hidden="true">
              {initials(p.chatName)}
              {telegramAvatar(p.chatAvatar)}
            </span>
          )}
          <div class="chat-title-copy">
            <div class="chat-title-line">
              <h2>{heading}</h2>
              {p.hasChat && p.source && (
                <span class={"source-tag " + (p.source === "Telegram" ? "telegram" : "rocket")}>
                  {p.source}
                </span>
              )}
            </div>
            {p.hasChat &&
              (p.typingStatus ? (
                <small class="typing-indicator" role="status">
                  {p.typingStatus}
                </small>
              ) : (
                <small class="chat-subtitle">{p.subtitle}</small>
              ))}
          </div>
        </div>
        {p.isForum && !p.topicsEnabled && (
          <button
            type="button"
            class="tool"
            data-action="topics-open"
            data-local-action="1"
            aria-label="Forum topics"
            title="Forum topics"
            onClick={() => actions.OpenTopics()}
          >
            {icon("hash")}
          </button>
        )}
        {p.hasChat && p.source === "Rocket.Chat" && (
          <button
            type="button"
            class={count > 0 ? "tool has-badge" : "tool"}
            data-action="panel"
            data-value="threads"
            data-local-action="1"
            aria-label="Threads"
            title="Threads"
            aria-expanded={!!p.threadsOpen}
            onClick={() => actions.OpenThreads()}
          >
            {icon("messages-square")}
            {count > 0 && <span class="tool-badge">{count}</span>}
          </button>
        )}
        {p.hasChat && (
          <button
            type="button"
            class="tool"
            data-action="open-shared-media"
            aria-label="Shared media"
            title="Shared media"
          >
            {icon("images")}
          </button>
        )}
        {p.hasChat && (
          <button
            type="button"
            class="tool"
            data-action="search"
            data-local-action="1"
            aria-label="Search messages"
            title="Search messages"
            aria-expanded={p.searchOpen}
            aria-controls="sidebar-pane"
            onClick={() => actions.ToggleSearch()}
          >
            {icon("search")}
          </button>
        )}
        {p.hasChat && (
          <button
            type="button"
            class="tool"
            data-action="panel"
            data-value="details"
            data-local-action="1"
            aria-label="Chat details"
            title="Chat details"
            aria-expanded={p.detailsOpen}
            onClick={() => actions.OpenDetails()}
          >
            {icon("info")}
          </button>
        )}
      </header>
    );
  },
);
