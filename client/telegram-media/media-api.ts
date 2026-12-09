import { api, chatPath } from "../api";
import type { Message } from "../types";
export function createPlayedReceipts() {
  const receipts = new Map<string, Promise<unknown>>();
  return (chat: string, id: number) => {
    const key = chat + ":" + id;
    const pending = receipts.get(key);
    if (pending) return pending;
    const receipt = api(chatPath(chat, "/telegram"), "POST", {
      action: "read-contents",
      messageIds: [id],
    }).catch((error) => {
      receipts.delete(key);
      throw error;
    });
    receipts.set(key, receipt);
    if (receipts.size > 2048) receipts.delete(receipts.keys().next().value!);
    return receipt;
  };
}
export type MediaContext = {
  messages: () => Message[];
  title: (chat: string) => string;
  signal: AbortSignal;
};
export type VoicePage = {
  messages: Message[];
  hasMore: boolean;
  nextOffset?: { messageId: number; peerId?: string; rate?: number };
};
export const moreVoices = (chat: string, offset?: VoicePage["nextOffset"]) =>
  api<VoicePage>(chatPath(chat, "/telegram"), "POST", {
    action: "shared-media",
    kind: "voice",
    count: 50,
    offset,
  });
export type VoiceTranscription = {
  text: string;
  language?: string;
  model?: string;
  created?: number;
  cached?: boolean;
};
export const transcribeVoice = (
  chat: string,
  messageId: string,
  options?: { force?: boolean; language?: string },
) =>
  api<VoiceTranscription>(
    chatPath(chat, "/messages/" + encodeURIComponent(messageId) + "/transcribe"),
    "POST",
    options ?? {},
  );
