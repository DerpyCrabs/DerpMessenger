import { createChatManagementDialog } from "./ChatManagementDialog";
import { createAdminLogDialog } from "./AdminLogDialog";
import { groupApi } from "./group-api";
import { createFolders } from "./Folders";
import { folderApi, peer } from "./folder-api";
import type { TelegramDialog } from "../../telegram/src/telegram/types";
import type { Chat } from "../types";
import "./management.css";

export function createTelegramManagement(
  chats: () => Chat[],
  online: () => boolean,
  draw: () => void,
  onClose: () => void,
  select: (id: string) => Promise<void>,
  openInvites: (page: "invite-links" | "join-requests") => void,
) {
  let account = "",
    page = "",
    peerId = "";
  const changes = new EventTarget();
  const context = {
    api: {
      ...folderApi(
        () => account,
        changes,
        () => peerId,
      ),
      ...groupApi(() => account),
    },
    selectPeer: (id: string) => {
      peerId = id;
      void select(account + ":" + id);
    },
    openPanel: (next: string) => {
      if (next === "management/invite-links" || next === "management/join-requests") {
        page = "";
        openInvites(next === "management/invite-links" ? "invite-links" : "join-requests");
        return;
      }
      page = next;
      if (!next) {
        account = "";
        onClose();
      }
      draw();
    },
  };
  const Folders = createFolders(context),
    Group = createChatManagementDialog(context),
    Log = createAdminLogDialog(context);
  function dialogs(): TelegramDialog[] {
    return chats()
      .filter((c) => c.accountId === account)
      .map((c) => {
        const id = c.id.slice(account.length + 1),
          avatar = c.avatar;
        return {
          peer: peer(id),
          title: c.name,
          initials: c.name
            .split(/\s+/)
            .slice(0, 2)
            .map((word) => word.charAt(0))
            .join(""),
          color: "var(--pref-raised)",
          hasAvatar: !!avatar,
          avatarId: avatar ? decodeURIComponent(avatar).split("@").at(-1) : undefined,
          topMessageId: 0,
          unreadCount: c.unread,
          readInboxMaxId: 0,
          readOutboxMaxId: 0,
          pinned: !!c.pinned,
          muted: c.muted,
          archived: c.archived,
          bot: c.type === "Bot",
          broadcast: c.type === "Channel",
          forum: c.type === "Forum",
          isContact: c.isContact,
        };
      });
  }
  return {
    get active() {
      return Boolean(page);
    },
    openFolders(id: string) {
      account = id;
      page = "folders";
      draw();
    },
    openChat(chat: Chat) {
      account = chat.accountId;
      peerId = chat.id.slice(account.length + 1);
      page = "management";
      draw();
    },
    notify() {
      if (account) changes.dispatchEvent(new Event("workspace"));
    },
    view() {
      if (!page) return false;
      const rows = dialogs();
      if (page !== "folders" && !rows.some((r) => r.peer.id === peerId)) return false;
      const Current = page === "folders" ? Folders : page === "admin-log" ? Log : Group;
      return (
        <Current
          identity={account + ":" + peerId}
          data={{ account, panel: page, peerId, snapshot: { online: online(), dialogs: rows } }}
        />
      );
    },
  };
}
