import { ChatResource } from "./chat-resource";
import { api, chatPath } from "./api";
import type { Chat } from "./types";
import type { TelegramChatAppearance, TelegramTheme } from "../telegram/src/telegram/types";
const key = (id: string) => "derpmessenger.appearance." + id;
export class TelegramAppearance {
  chat?: Chat;
  remote: TelegramChatAppearance = {};
  localTheme?: TelegramTheme;
  readonly reads = new ChatResource<TelegramChatAppearance>();
  private revision = 0;
  async select(chat: Chat | undefined, draw: () => void) {
    const version = ++this.revision;
    this.chat = chat;
    this.remote = {};
    this.localTheme = undefined;
    if (chat?.source !== "Telegram") return;
    try {
      this.localTheme = JSON.parse(localStorage.getItem(key(chat.id)) || "{}")?.theme;
    } catch {}
    const cached = this.reads.peek(chat.id);
    if (cached) {
      this.remote = cached.value ?? {};
      return;
    }
    try {
      const value = await this.reads.read(chat.id, () =>
        api<TelegramChatAppearance>(chatPath(chat.id, "/telegram"), "POST", {
          action: "appearance",
        }),
      );
      if (version === this.revision) {
        this.remote = value ?? {};
        draw();
      }
    } catch {}
  }
  setTheme(theme?: TelegramTheme) {
    if (!this.chat) return;
    this.localTheme = theme;
    const id = key(this.chat.id);
    if (theme) localStorage.setItem(id, JSON.stringify({ theme }));
    else localStorage.removeItem(id);
  }
  style(dark: boolean) {
    const theme = this.localTheme || this.remote.theme;
    const mode =
      theme?.settings.find((t) => ["night", "tinted"].includes(t.baseTheme) === dark) ||
      theme?.settings[0];
    const accent = mode?.accentColor;
    return accent && /^#[0-9a-f]{6}$/i.test(accent) ? "--tg-chat-accent:" + accent : "";
  }
}
