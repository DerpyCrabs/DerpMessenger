import { button as control, icon, tool } from "./controls";
import type { Folder, Rules } from "../types";
import { renderNotificationEditor, summarizePolicy } from "./notification-editor";
import "./chat-folders.css";
export type FolderChat = {
  id: string;
  name: string;
  source: string;
  type: string;
  unread?: number;
  muted?: boolean;
  archived?: boolean;
  contact?: boolean;
  telegramPeer?: string;
};
export type FolderPage = "list" | "edit" | "include" | "exclude" | "notifications" | "delete" | "membership";
const includes = ["Contacts", "Non-contacts", "Groups", "Channels", "Bots"];
const excludes = ["Muted", "Read", "Archived"];
export { contains } from "../../shared/folder-membership.mjs";
import { contains } from "../../shared/folder-membership.mjs";
const checkRow = (
  h: any,
  text: string,
  action: string,
  value: string,
  checked: boolean,
  glyph?: string,
) =>
  control(h, "", action, value, "folder-row")
    .attr("role", "checkbox")
    .attr("aria-checked", String(checked))
    .children(
      glyph && icon(h, glyph),
      h.span.children(text),
      h.span.class("folder-check").children(checked && icon(h, "check")),
    );
export function folderDialog(
  h: any,
  state: {
    page?: FolderPage;
    draft: Folder;
    folders: Folder[];
    chats: FolderChat[];
    selection: Rules;
    query: string;
    member?: FolderChat;
    busy?: boolean;
    error?: string;
  },
) {
  const { page, draft, folders, chats, selection, member, query, busy, error } = state;
  const saveable = () =>
    !busy && !!draft.name.trim() && !!(draft.include.types.length || draft.include.chats.length);
  const enabled = (b: any, allowed: boolean) => (allowed ? b : b.attr("disabled", ""));
  if (!page) return false;
  const adding = !draft.id;
  const title =
    page === "edit"
      ? adding
        ? "New folder"
        : "Edit folder"
      : page === "include"
        ? "Include chats"
        : page === "exclude"
          ? "Exclude chats"
          : page === "notifications"
            ? "Folder notifications"
            : page === "delete"
              ? "Delete folder?"
              : "Chat folders";
  const row = (label: string, action: string, value: string, glyph: string, tail?: string) =>
    control(h, "", action, value, "folder-row").children(
      icon(h, glyph),
      h.span.children(label),
      tail && h.small.children(tail),
      icon(h, "chevron-right"),
    );
  const selectionPage = page === "include" || page === "exclude";
  const summary = (r: Rules) =>
    [...r.types, ...r.chats.map((id) => chats.find((c) => c.id === id)?.name).filter(Boolean)].join(
      ", ",
    );
  return h.dialog
    .class("folder-dialog")
    .attr("aria-labelledby", "folder-title")
    .children(
      h.header.children(
        h.h2.attr("id", "folder-title").children(title),
        tool(h, "x", "Close chat folders", "folder-close"),
      ),
      h.div.class("folder-body").children(
        error && h.p.attr("role", "alert").children(error),
        page === "list" &&
          h.div.children(
            ...folders.map((f) =>
              row(
                f.name,
                "folder-edit",
                f.id,
                "folder-open",
                String(chats.filter((c) => contains(f, c)).length),
              ),
            ),
            row("Create folder", "folder-edit", "", "folders"),
          ),
        page === "edit" &&
          h.div.children(
            h.label.children(
              "Folder name",
              h.input
                .attr("name", "folder-name")
                .attr("maxlength", "12")
                .attr("value", draft.name),
            ),
            row(
              "Included chats",
              "folder-rules",
              "include",
              "messages-square",
              summary(draft.include),
            ),
            row("Excluded chats", "folder-rules", "exclude", "bell-off", summary(draft.exclude)),
            row(
              "Notifications",
              "folder-notifications",
              "",
              "bell-off",
              summarizePolicy(draft.notifications),
            ),
            !adding && control(h, "Delete folder", "folder-delete", "", "folder-delete"),
          ),
        page === "notifications" &&
          renderNotificationEditor(h, {
            scope: "folder",
            prefix: "folder-notif",
            showBaseControls: true,
            mode: draft.notifications?.mode ?? null,
            muted: draft.notifications?.muted ?? null,
            muteUntil: draft.notifications?.muteUntil ?? null,
            sound: draft.notifications?.sound ?? null,
            showPreviews: draft.notifications?.showPreviews ?? null,
            exceptions: draft.notifications?.exceptions ?? null,
            schedule: draft.notifications?.schedule ?? null,
            aiTriageMode: draft.notifications?.aiTriage ?? null,
            aiPrompt: draft.notifications?.aiPrompt ?? null,
          }),
        selectionPage &&
          h.div.children(
            h.input
              .attr("type", "search")
              .attr("name", "folder-search")
              .attr("aria-label", "Search chats")
              .attr("placeholder", "Search chats")
              .attr("value", query),
            h.h3.children("Chat types"),
            ...(page === "include" ? includes : excludes).map((t) =>
              checkRow(h, t, "folder-select-type", t, selection.types.includes(t)),
            ),
            h.h3.children("Chats"),
            ...chats.map((c) =>
              checkRow(
                h,
                c.name,
                "folder-select-chat",
                c.id,
                selection.chats.includes(c.id),
                c.source === "Telegram" ? "telegram" : "rocketchat",
              )
                .attr("data-folder-chat", c.name.toLowerCase())
                .attr(
                  "style",
                  query && !c.name.toLowerCase().includes(query.trim().toLowerCase())
                    ? "display:none"
                    : "",
                ),
            ),
          ),
        page === "delete" &&
          h.p.children("Delete “" + draft.name + "”? Your chats will stay in the inbox."),
        page === "membership" &&
          h.div.children(
            ...folders.map((f) =>
              checkRow(
                h,
                f.name,
                "folder-toggle-membership",
                f.id,
                !!member && contains(f, member),
                "folder-open",
              ),
            ),
            row("Create folder", "folder-edit", "", "folders"),
          ),
      ),
      (selectionPage || page === "edit" || page === "delete" || page === "notifications") &&
        h.footer.children(
          control(h, page === "notifications" ? "Back" : "Cancel", "folder-cancel"),
          selectionPage
            ? control(h, "Done", "folder-apply", "", "folder-primary")
            : page === "notifications"
              ? control(h, "Done", "folder-back", "", "folder-primary")
              : page === "delete"
                ? control(h, "Delete", "folder-confirm-delete", "", "folder-delete")
                : enabled(control(h, "Save", "folder-save", "", "folder-primary"), saveable()),
        ),
    );
}
