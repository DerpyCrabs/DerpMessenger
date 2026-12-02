import { createVoice } from "./Voice";
import { createRoundVideo } from "./RoundVideo";
import { createLinkPreview, previewKey } from "./LinkPreview";
import type { Message } from "../types";
import { createPlayedReceipts, type MediaContext } from "./media-api";
import "./media.css";
export function createTelegramMedia(ctx: MediaContext) {
  const receipts = createPlayedReceipts();
  const voice = createVoice(ctx, receipts),
    Round = createRoundVideo(receipts),
    Preview = createLinkPreview();
  let last: Message[] | undefined;
  return {
    global(h: any, id: string) {
      const messages = ctx.messages();
      if (last !== messages) {
        last = messages;
        voice.updateQueue(id, messages);
      }
      return voice.component(h, { key: "voice-player", props: {} });
    },
    body(h: any, m: Message, scope: string) {
      if (m.kind === "voice" && m.attachment)
        return voice.component(h, { key: m.chatId + ":" + m.id, props: { source: m } });
      if (m.kind === "round-video" && m.attachment)
        return Round(h, {
          key: m.chatId + ":" + m.id,
          props: {
            id: m.id,
            peerId: m.chatId,
            playerKey: scope + ":" + m.chatId + ":" + m.id,
            url: m.attachment,
            duration: m.media?.duration || 0,
            unread: m.mediaUnread,
          },
        });
      if (m.linkPreview) return Preview(h, { key: previewKey(m), props: { source: m } });
    },
  };
}
export type TelegramMedia = ReturnType<typeof createTelegramMedia>;
