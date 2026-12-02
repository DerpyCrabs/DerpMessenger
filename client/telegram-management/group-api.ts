import { Effect } from "effect";
import { api, chatPath } from "../api";
import type { TelegramPeer, TelegramPeerSearchResult } from "../../telegram/src/telegram/types";
import type { AdminLogPage, AdminLogRequest } from "../../telegram/src/telegram/adminLog";
import type {
  ChatManagementSettings,
  ManagedParticipantsPage,
  ChatSettingChange,
  ChatParticipantFilter,
  ChatParticipantChange,
} from "../../telegram/src/telegram/chatManagement";
import type { ChatFoldersApi } from "./folder-contract";
import { peer } from "./folder-api";
export function groupApi(account: () => string) {
  const post = <T>(path: string, body: object) =>
    Effect.tryPromise({
      try: (signal) => api<T>(path, "POST", body, signal),
      catch: (e) => (e instanceof Error ? e : new Error(String(e))),
    });
  const room = (p: TelegramPeer, suffix = "/telegram") => chatPath(account() + ":" + p.id, suffix);
  return {
    getChatManagement: (p: TelegramPeer) =>
      post<ChatManagementSettings>(room(p), { action: "management" }),
    getManagedParticipants: (
      p: TelegramPeer,
      filter: ChatParticipantFilter,
      query: string,
      offset?: number,
    ) => post<ManagedParticipantsPage>(room(p), { action: "members", filter, query, offset }),
    editChatParticipant: (p: TelegramPeer, user: TelegramPeer, change: ChatParticipantChange) =>
      post<void>(room(p), { action: "edit-member", userId: user.id, change }),
    addChatMember: (p: TelegramPeer, user: TelegramPeer) =>
      post<{ missingUserIds: string[] }>(room(p, "/members"), { userId: user.id }),
    searchPeers: (query: string) =>
      post<{ peers: TelegramPeerSearchResult[] }>(
        "accounts/" + encodeURIComponent(account()) + "/telegram",
        { action: "search-peers", query },
      ).pipe(Effect.map((r) => r.peers)),
    setChatSetting: (p: TelegramPeer, change: ChatSettingChange) =>
      post<void>(room(p), { action: "chat-setting", change }),
    upgradeChat: (p: TelegramPeer) =>
      post<{ peerId: string }>(room(p), { action: "upgrade" }).pipe(
        Effect.map((r) => peer(r.peerId)),
      ),
    getAdminLog: (p: TelegramPeer, { actor, ...request }: AdminLogRequest) =>
      post<AdminLogPage>(room(p), { action: "admin-log", ...request, actorId: actor?.id }),
  };
}
export type EffectMessagingClient = ReturnType<typeof groupApi> & ChatFoldersApi;
