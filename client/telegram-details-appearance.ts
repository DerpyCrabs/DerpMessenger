import { ChatResource } from "./chat-resource";
import { api, chatPath } from "./api";
import type { Chat } from "./types";
import type {
  TelegramChatAppearance,
  TelegramTheme,
  TelegramWallpaper,
} from "../telegram/src/telegram/types";
type Local = { theme?: TelegramTheme; wallpaper?: TelegramWallpaper };
const key = (id: string) => "derpmessenger.appearance." + id;
function colors(source?: readonly string[]) {
  return (source ?? []).filter((v) => /^#[0-9a-f]{6}$/i.test(v));
}
export class TelegramAppearance {
  chat?: Chat;
  remote: TelegramChatAppearance = {};
  local: Local = {};
  readonly reads = new ChatResource<TelegramChatAppearance>();
  private revision = 0;
  async select(chat: Chat | undefined, draw: () => void) {
    const version = ++this.revision;
    this.chat = chat;
    this.remote = {};
    this.local = {};
    if (chat?.source !== "Telegram") return;
    try {
      this.local = JSON.parse(localStorage.getItem(key(chat.id)) || "{}") || {};
    } catch {}
    const cached = this.reads.peek(chat.id);
    if (cached) {
      this.remote = cached.value ?? {};
      return;
    }
    try {
      const value = await this.reads.read(chat.id, () => api<TelegramChatAppearance>(chatPath(chat.id, "/telegram"), "POST", {
        action: "appearance",
      }));
      if (version === this.revision) {
        this.remote = value ?? {};
        draw();
      }
    } catch {}
  }
  set(patch: Local) {
    if (!this.chat) return;
    this.local = { ...this.local, ...patch };
    localStorage.setItem(key(this.chat.id), JSON.stringify(this.local));
  }
  style(dark: boolean) {
    const theme = this.local.theme || this.remote.theme;
    const mode =
      theme?.settings.find((t) => ["night", "tinted"].includes(t.baseTheme) === dark) ||
      theme?.settings[0];
    const paper =
      this.local.wallpaper ||
      (this.local.theme ? mode?.wallpaper : this.remote.wallpaper || mode?.wallpaper);
    const shades = colors(paper?.settings?.backgroundColors);
    const accent = colors(mode ? [mode.accentColor] : [])[0];
    const url =
      paper?.hasFile && this.chat
        ? "/api/accounts/" +
          encodeURIComponent(this.chat.accountId) +
          "/telegram-media/" +
          encodeURIComponent("wallpaper:" + paper.id)
        : "";
    const bg =
      shades.length > 1
        ? "linear-gradient(" +
          Number(paper?.settings?.rotation ?? 135) +
          "deg," +
          shades.join(",") +
          ")"
        : shades.length
          ? "linear-gradient(" + shades[0] + "," + shades[0] + ")"
          : "";
    return [
      accent && "--tg-chat-accent:" + accent,
      (url || bg) &&
        "background-image:" + [url && 'url("' + url + '")', bg].filter(Boolean).join(","),
      (url || bg) && "background-size:cover",
    ]
      .filter(Boolean)
      .join(";");
  }
}
