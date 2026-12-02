import type { ChatFoldersApi } from "./folder-contract";
import { Effect } from "effect";
import { api } from "../api";
import type {
  TelegramChatFolder,
  TelegramFolderLink,
} from "../../telegram/src/telegram/chatFolders";
import type { TelegramPeer } from "../../telegram/src/telegram/types";

type WireFolder = Omit<TelegramChatFolder, "pinned" | "included" | "excluded"> & {
  pinned: string[];
  included: string[];
  excluded: string[];
};
export const peer = (id: string): TelegramPeer => ({
  id,
  kind: id.startsWith("u:") ? "user" : id.startsWith("g:") ? "group" : "channel",
});
const ids = (peers: TelegramPeer[]) => peers.map((p) => p.id);
export function folderApi(
  account: () => string,
  changes: EventTarget,
  selectedPeer: () => string,
): ChatFoldersApi {
  const request = <T>(endpoint: string, body?: unknown) =>
    Effect.tryPromise({
      try: (signal) =>
        api<T>(
          "accounts/" + encodeURIComponent(account()) + "/" + endpoint,
          body ? "POST" : "GET",
          body,
          signal,
        ),
      catch: (e) => e,
    });
  const tool = <T>(action: string, args: object) => request<T>("telegram", { action, ...args });
  return {
    getChatFolders: () =>
      request<WireFolder[]>("folders").pipe(
        Effect.map((rows) =>
          rows.map((f) => ({
            ...f,
            pinned: f.pinned.map(peer),
            included: f.included.map(peer),
            excluded: f.excluded.map(peer),
          })),
        ),
      ),
    saveChatFolder: (f) =>
      request<void>("folders", {
        action: "save",
        folder: {
          ...f,
          pinned: ids(f.pinned),
          included: ids(f.included),
          excluded: ids(f.excluded),
        },
      }),
    deleteChatFolder: (id) => request<void>("folders", { action: "delete", id }),
    reorderChatFolders: (order) => request<void>("folders", { action: "reorder", ids: order }),
    getFolderUpdates: (folderId) => tool("folder-updates", { folderId }),
    joinFolderUpdates: (folderId, peers) =>
      tool("join-folder-updates", { folderId, peers: ids(peers) }),
    getFolderLinks: (folderId) =>
      tool<{ links: TelegramFolderLink[] }>("folder-links", { folderId }).pipe(
        Effect.map((r) => r.links),
      ),
    exportFolderLink: (folderId, title, peers) =>
      tool("export-folder-link", { folderId, title, peers: ids(peers) }),
    deleteFolderLink: (folderId, slug) => tool("delete-folder-link", { folderId, slug }),
    checkFolderInvite: (slug) => tool("check-folder-invite", { slug }),
    joinFolderInvite: (slug, peers) => tool("join-folder-invite", { slug, peers: ids(peers) }),
    subscribeResources: (listener) =>
      Effect.sync(() => {
        const load = () => {
          listener({ kind: "chat-folders" });
          if (selectedPeer()) {
            listener({ kind: "chat-management", peerId: selectedPeer() });
            listener({ kind: "group-members", peerId: selectedPeer() });
          }
        };
        changes.addEventListener("workspace", load);
        return Effect.sync(() => changes.removeEventListener("workspace", load));
      }),
  };
}
