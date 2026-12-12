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
    global(id: string) {
      const messages = ctx.messages();
      if (last !== messages) {
        last = messages;
        voice.updateQueue(id, messages);
      }
      return <voice.component identity={"voice-player"} data={{}} />;
    },
    body(m: Message, scope: string) {
      if (m.kind === "voice" && m.attachment)
        return <voice.component identity={m.chatId + ":" + m.id} data={{ source: m }} />;
      if (m.kind === "round-video" && m.attachment)
        return (
          <Round
            identity={m.chatId + ":" + m.id}
            data={{
              id: m.id,
              peerId: m.chatId,
              playerKey: scope + ":" + m.chatId + ":" + m.id,
              url: m.attachment,
              duration: m.media?.duration || 0,
              unread: m.mediaUnread,
            }}
          />
        );
      if (m.linkPreview) return <Preview identity={previewKey(m)} data={{ source: m }} />;
    },
  };
}
export type TelegramMedia = ReturnType<typeof createTelegramMedia>;
