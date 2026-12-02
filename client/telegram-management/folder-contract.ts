import type { Effect } from "effect";
import type { TelegramResourceInvalidation, TelegramPeer } from "../../telegram/src/telegram/types";
import type {
  TelegramChatFolder,
  TelegramFolderInvite,
  TelegramFolderLink,
} from "../../telegram/src/telegram/chatFolders";
export interface ChatFoldersApi {
  getChatFolders(): Effect.Effect<TelegramChatFolder[], unknown>;
  saveChatFolder(folder: TelegramChatFolder): Effect.Effect<void, unknown>;
  deleteChatFolder(id: number): Effect.Effect<void, unknown>;
  reorderChatFolders(ids: number[]): Effect.Effect<void, unknown>;
  getFolderUpdates(id: number): Effect.Effect<TelegramFolderInvite, unknown>;
  joinFolderUpdates(id: number, peers: TelegramPeer[]): Effect.Effect<void, unknown>;
  getFolderLinks(id: number): Effect.Effect<TelegramFolderLink[], unknown>;
  exportFolderLink(
    id: number,
    title: string,
    peers: TelegramPeer[],
  ): Effect.Effect<TelegramFolderLink, unknown>;
  deleteFolderLink(id: number, slug: string): Effect.Effect<void, unknown>;
  checkFolderInvite(slug: string): Effect.Effect<TelegramFolderInvite, unknown>;
  joinFolderInvite(slug: string, peers: TelegramPeer[]): Effect.Effect<void, unknown>;
  subscribeResources(
    listener: (event: TelegramResourceInvalidation) => void,
  ): Effect.Effect<Effect.Effect<void>, unknown>;
}
