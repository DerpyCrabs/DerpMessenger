import { button, type ViewHelper } from "./ui/controls";
import type { Message, BotButton } from "./types";
export function keyboard<Msg>(h: ViewHelper<Msg>, m: Message) {
  if (!m.botKeyboard || m.botKeyboard.hidden) return false;
  return h.div
    .class("live-bot-keys")
    .attr("role", "group")
    .attr("aria-label", m.botKeyboard.kind === "inline" ? "Inline actions" : "Bot keyboard")
    .children(
      ...m.botKeyboard.rows.map((row, r) =>
        h.div.children(
          ...row.map((b, col) => {
            const supported = [
              "callback",
              "text",
              "url",
              "copy",
              "switch-inline",
              "url-auth",
              "web-app",
              "simple-web-app",
            ].includes(b.kind);
            const el = button(h, b.text, "bot", JSON.stringify([m.id, r, col]));
            return supported
              ? el
              : el.attr("disabled", "").attr("title", "Unavailable for this account");
          }),
        ),
      ),
    );
}
export function latestKeyboard(rows: Message[]) {
  for (let i = rows.length - 1; i >= 0; i--)
    if (rows[i].botKeyboard?.kind === "reply")
      return rows[i].botKeyboard?.hidden ? undefined : rows[i];
}
export function selectedButton(
  m: Message | undefined,
  row: number,
  column: number,
): BotButton | undefined {
  return m?.botKeyboard?.rows[row]?.[column];
}
