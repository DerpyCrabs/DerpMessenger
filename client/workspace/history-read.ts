import { firstUnreadRow } from "../../telegram/src/ui/conversation/messageGroups";
import type { Chat, Message } from "../types";

export function hasUnread(chat?: Chat) {
  return Boolean(chat && (chat.unread || chat.unreadMark || chat.unreadReactions ||
    chat.unreadMentions || chat.userMentions || chat.groupMentions));
}

export function renderedHead(timeline: HTMLElement | null, confirmed: boolean, chat: string, head: string) {
  return Boolean(confirmed && timeline?.clientHeight && timeline.dataset.readChat === chat &&
    head && timeline.dataset.readHead === head && timeline.querySelector("[data-message]"));
}

export function revealFirstUnread(timeline: HTMLElement, messages: readonly Message[], maxId: number) {
  const first = firstUnreadRow(messages.map(m => ({
    id: m.id, outgoing: Boolean(m.mine), groupedId: m.groupedId,
  })), maxId);
  const row = first && timeline.querySelector<HTMLElement>('[data-message="' + CSS.escape(first.id) + '"]');
  if (!row) return;
  const delta = row.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
  if (delta >= 0) return;
  timeline.scrollTop += delta;
  return timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 40;
}

export class ReadRequests {
  private key = "";
  private at = 0;
  private active = new Set<string>();
  private forced = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private retryChat = "";
  private delay = 2000;

  constructor(signal: AbortSignal) {
    signal.addEventListener("abort", () => this.reset(), { once: true });
  }

  get waiting() { return this.timer !== undefined; }

  private reset() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.retryChat = "";
    this.delay = 2000;
  }

  select(chat: string) {
    if (this.retryChat && this.retryChat !== chat) this.reset();
  }

  begin(chat: Chat, head: string, force: boolean, unreadRevision = 0) {
    if (this.active.has(chat.id)) {
      if (force) this.forced.add(chat.id);
      return;
    }
    const key = JSON.stringify([chat.id, head, unreadRevision, chat.unread ?? 0, !!chat.unreadMark,
      chat.unreadReactions ?? 0, chat.unreadMentions ?? 0, chat.userMentions ?? 0, chat.groupMentions ?? 0]);
    if (this.key === key && Date.now() - this.at < 2000) return;
    if (this.retryChat === chat.id) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    this.key = key;
    this.at = Date.now();
    this.active.add(chat.id);
    return key;
  }

  success(chat: string) {
    if (this.retryChat === chat) this.reset();
  }

  failed(chat: string, key: string, retry?: () => void) {
    if (this.key === key) this.key = "";
    if (!retry) return;
    const delay = this.retryChat === chat ? this.delay : 2000;
    this.retryChat = chat;
    this.delay = Math.min(delay * 2, 15000);
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      retry();
    }, delay);
  }

  finish(chat: string) {
    this.active.delete(chat);
    return this.forced.delete(chat);
  }
}
