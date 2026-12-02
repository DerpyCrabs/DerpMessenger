import { Effect } from "effect";
import { createMtprotoError } from "../src/telegram/mtproto/errors";
import type {
  SendAlbumResult,
  SendTextResult,
  TelegramMessage,
  TelegramPeer,
  TelegramTransport,
  TransportMutationResult,
  TransportUpdate,
  TransportUpdateBatch,
} from "../src/telegram/types";

// Unlike unsolicited updates, RPC acknowledgements are delivered only to the caller.
// Feed them into the engine before returning a successful server mutation to the client.
export function messageMutations(
  raw: TelegramTransport,
  apply: (
    batches: TransportUpdateBatch[] | undefined,
    updates: TransportUpdate[],
  ) => Effect.Effect<void, unknown>,
): TelegramTransport {
  const reconcile = (batches: TransportUpdateBatch[] | undefined, updates: TransportUpdate[]) =>
    apply(batches, updates).pipe(
      Effect.mapError((cause) =>
        createMtprotoError("session", "Could not apply the confirmed Telegram mutation.", {
          cause,
        }),
      ),
    );
  const messageUpdate = (
    message: TelegramMessage,
    type: "new-message" | "edit-message",
  ): TransportUpdate => ({ type, message, pts: 0, ptsCount: 0 });
  const sent = <T extends SendTextResult | SendAlbumResult, E>(result: Effect.Effect<T, E>) =>
    result.pipe(
      Effect.tap((r) =>
        reconcile(
          r.updateBatches,
          ("messages" in r ? r.messages : [r.message]).map((m) => messageUpdate(m, "new-message")),
        ),
      ),
    );
  const changed = <T extends TransportMutationResult, E>(
    peer: TelegramPeer,
    id: number,
    result: Effect.Effect<T, E>,
  ) =>
    result.pipe(
      Effect.tap((r) => {
        if (r.updateBatches?.length) return reconcile(r.updateBatches, []);
        return raw.getHistory(peer, 1, id + 1).pipe(
          Effect.flatMap((page) => {
            const message = page.messages.find((m) => m.id === id && m.peerId === peer.id);
            return reconcile(undefined, message ? [messageUpdate(message, "edit-message")] : []);
          }),
        );
      }),
    );
  return {
    ...raw,
    sendText: (...args) => sent(raw.sendText(...args)),
    sendFile: (...args) => sent(raw.sendFile(...args)),
    sendAlbum: (...args) => sent(raw.sendAlbum(...args)),
    sendSticker: (...args) => sent(raw.sendSticker(...args)),
    forwardMessage: (...args) => sent(raw.forwardMessage(...args)),
    forwardMessages: (...args) => sent(raw.forwardMessages(...args)),
    ...(raw.sendContact && { sendContact: (...args) => sent(raw.sendContact!(...args)) }),
    ...(raw.sendPoll && { sendPoll: (...args) => sent(raw.sendPoll!(...args)) }),
    ...(raw.startBot && { startBot: (...args) => sent(raw.startBot!(...args)) }),
    editMessage: (...args) =>
      raw
        .editMessage(...args)
        .pipe(
          Effect.tap((r) => reconcile(r.updateBatches, [messageUpdate(r.message, "edit-message")])),
        ),
    deleteMessages: (peer, ids, revoke) =>
      raw
        .deleteMessages(peer, ids, revoke)
        .pipe(
          Effect.tap((r) =>
            reconcile(r.updateBatches, [
              { type: "delete-messages", peerId: peer.id, messageIds: ids, pts: 0, ptsCount: 0 },
            ]),
          ),
        ),
    readMessageContents: (peer, ids) =>
      raw
        .readMessageContents(peer, ids)
        .pipe(
          Effect.tap((r) =>
            reconcile(r.updateBatches, [
              {
                type: "read-message-contents",
                peerId: peer.id,
                messageIds: ids,
                pts: 0,
                ptsCount: 0,
              },
            ]),
          ),
        ),
    setReaction: (peer, id, emoji) => changed(peer, id, raw.setReaction(peer, id, emoji)),
    setPinnedMessage: (peer, id, pinned) =>
      changed(peer, id, raw.setPinnedMessage(peer, id, pinned)),
    ...(raw.updatePoll && {
      updatePoll: (peer, id, poll, action, options) =>
        changed(peer, id, raw.updatePoll!(peer, id, poll, action, options)),
    }),
  };
}
