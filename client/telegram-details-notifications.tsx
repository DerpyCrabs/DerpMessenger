import { list } from "effectweb";
import { api, chatPath } from "./api";
import { icon } from "./ui/controls";
import type { Chat, Message } from "./types";

type Kind = "mention" | "reaction";
export class TelegramNotifications {
  private menu = false;
  private busy = false;
  private revision = 0;
  private trigger?: HTMLButtonElement;
  constructor(
    private root: HTMLElement,
    signal: AbortSignal,
    private draw: () => void,
    private jump: (chat: Chat, target: Message) => Promise<boolean>,
    private refresh: () => Promise<void>,
  ) {
    let held = false;
    let start: { x: number; y: number } | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      clearTimeout(timer);
      start = undefined;
    };
    const target = (event: Event) =>
      (event.target as Element)?.closest<HTMLButtonElement>("[data-action=tg-notification]");
    const open = (trigger: HTMLButtonElement) => {
      this.trigger = trigger;
      this.menu = true;
      this.draw();
      requestAnimationFrame(() =>
        root.querySelector<HTMLElement>("[data-action=tg-notification-all]")?.focus(),
      );
    };
    root.addEventListener(
      "contextmenu",
      (event) => {
        const el = target(event);
        if (el) {
          event.preventDefault();
          open(el);
        }
      },
      { signal },
    );
    root.addEventListener(
      "keydown",
      (event) => {
        const el = target(event);
        if (el && (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10"))) {
          event.preventDefault();
          open(el);
        } else if (event.key === "Escape" && this.menu) {
          event.preventDefault();
          this.menu = false;
          this.draw();
          this.trigger?.focus();
        }
      },
      { signal },
    );
    root.addEventListener(
      "pointerdown",
      (event) => {
        const el = target(event);
        if (this.menu && !(event.target as Element).closest(".tg-notifications")) {
          this.menu = false;
          this.draw();
        }
        cancel();
        held = false;
        if (el && event.pointerType === "touch") {
          start = { x: event.clientX, y: event.clientY };
          timer = setTimeout(() => {
            held = true;
            open(el);
          }, 500);
        }
      },
      { signal },
    );
    root.addEventListener(
      "pointermove",
      (event) => {
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 10) cancel();
      },
      { signal },
    );
    root.addEventListener("pointerup", cancel, { signal });
    root.addEventListener("pointercancel", cancel, { signal });
    root.addEventListener(
      "click",
      (event) => {
        if (held && target(event)) {
          held = false;
          event.preventDefault();
          event.stopImmediatePropagation();
        }
      },
      { signal, capture: true },
    );
    signal.addEventListener("abort", cancel, { once: true });
  }
  reset() {
    this.revision++;
    this.menu = false;
    this.busy = false;
  }
  async act(chat: Chat, kind: Kind | "all") {
    if (this.busy) return;
    const rev = this.revision;
    this.busy = true;
    this.menu = false;
    this.draw();
    const call = <T,>(action: string, fields: object) =>
      api<T>(chatPath(chat.id, "/telegram"), "POST", { action, ...fields });
    try {
      if (kind === "all") {
        if (chat.unreadMentions) await call("read-notifications", { kind: "mention" });
        if (chat.unreadReactions) await call("read-notifications", { kind: "reaction" });
      } else {
        const { messages } = await call<{ messages: Message[] }>("unread-notifications", { kind });
        const target = messages.reduce<Message | undefined>(
          (first, m) => (!first || Number(m.id) < Number(first.id) ? m : first),
          undefined,
        );
        if (target && rev === this.revision && (await this.jump(chat, target)))
          await call("read-contents", { messageIds: [Number(target.id)] });
      }
    } finally {
      if (rev === this.revision) {
        this.busy = false;
        await this.refresh();
        this.draw();
      }
    }
  }
  view(chat: Chat, online: boolean) {
    if (!chat.unreadMentions && !chat.unreadReactions) return false;
    return (
      <div class="tg-notifications" role="group" aria-label="Unread replies and reactions">
        {this.menu && (
          <div class="tg-notification-menu" role="menu">
            <button type="button" data-action="tg-notification-all" data-value="" role="menuitem">
              Mark all as read
            </button>
          </div>
        )}
        {list(["mention", "reaction"] as const, (kind) => {
          const count = (kind === "mention" ? chat.unreadMentions : chat.unreadReactions) || 0;
          if (!count) return false;
          const label =
            (kind === "mention" ? "Unread replies and mentions" : "Unread reactions") +
            ": " +
            count +
            ". Go to message";
          return (
            <button
              type="button"
              data-action="tg-notification"
              data-value={kind}
              aria-label={label}
              title={label}
              aria-haspopup="menu"
              aria-expanded={String(this.menu)}
              disabled={!online || this.busy}
            >
              {kind === "mention" ? "@" : icon("heart")}
              {count > 999 ? "999+" : String(count)}
            </button>
          );
        })}
      </div>
    );
  }
}
