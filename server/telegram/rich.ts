import type {
  TelegramBotButton,
  TelegramMedia,
  TelegramMessage,
} from "../../telegram/src/telegram/types.ts";

// Index only the typed rich-message button and media containers. The client receives positions,
// while the transport keeps ownership of document references and bot peer access hashes.
export function richControls(message: TelegramMessage) {
  const rows: TelegramBotButton[][] = [];
  const assets: TelegramMedia[] = [];
  const buttonAddress = new Map<object, { row: number; column: number }>();
  const assetId = new Map<object, string>();
  const first = message.botKeyboard?.rows.length ?? 0;
  function row(buttons: TelegramBotButton[]) {
    const n = first + rows.length;
    buttons.forEach((button, column) => buttonAddress.set(button, { row: n, column }));
    rows.push(buttons);
  }
  function visit(node: unknown) {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as Record<string, unknown>;
    if (record.kind === "buttons" && Array.isArray(record.buttons))
      row(record.buttons as TelegramBotButton[]);
    if (record.kind === "button" && record.button) row([record.button as TelegramBotButton]);
    if (record.kind === "media" && record.attachment && typeof record.attachment === "object") {
      assetId.set(record.attachment, "rich-" + assets.length);
      assets.push(record.attachment as TelegramMedia);
    }
    Object.values(record).forEach(visit);
  }
  visit(message.richMessage);
  return { rows: [...(message.botKeyboard?.rows ?? []), ...rows], assets, buttonAddress, assetId };
}
