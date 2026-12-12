import { sequence, list } from "effectweb";

import type { Message, BotButton } from "./types";
export function keyboard(m: Message) {
  if (!m.botKeyboard || m.botKeyboard.hidden) return false;
  return (
    <div
      class="live-bot-keys"
      role="group"
      aria-label={m.botKeyboard.kind === "inline" ? "Inline actions" : "Bot keyboard"}
    >
      {list(sequence(m.botKeyboard.rows), (row, r) => (
        <div>
          {list(sequence(row), (b, col) => {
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
            return (
              <button
                type="button"
                data-action="bot"
                data-value={JSON.stringify([m.id, r, col])}
                disabled={!supported}
                title={supported ? undefined : "Unavailable for this account"}
              >
                {b.text}
              </button>
            );
          })}
        </div>
      ))}
    </div>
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
