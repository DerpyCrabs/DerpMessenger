import { list } from "effectweb";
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
export type FolderPage =
  | "list"
  | "edit"
  | "include"
  | "exclude"
  | "notifications"
  | "delete"
  | "membership";
const includes = ["Contacts", "Non-contacts", "Groups", "Channels", "Bots"];
const excludes = ["Muted", "Read", "Archived"];
export { contains } from "../../shared/folder-membership.mjs";
import { contains } from "../../shared/folder-membership.mjs";
const checkRow = (
  text: string,
  action: string,
  value: string,
  checked: boolean,
  glyph?: string,
  attrs: { "data-folder-chat"?: string; style?: string } = {},
) => (
  <button
    type="button"
    data-action={action}
    data-value={value}
    class="folder-row"
    role="checkbox"
    aria-checked={checked}
    {...attrs}
  >
    {glyph && icon(glyph)}
    <span>{text}</span>
    <span class="folder-check">{checked && icon("check")}</span>
  </button>
);
export function folderDialog(state: {
  page?: FolderPage;
  draft: Folder;
  folders: Folder[];
  chats: FolderChat[];
  selection: Rules;
  query: string;
  member?: FolderChat;
  busy?: boolean;
  error?: string;
}) {
  const { page, draft, folders, chats, selection, member, query, busy, error } = state;
  const saveable = () =>
    !busy && !!draft.name.trim() && !!(draft.include.types.length || draft.include.chats.length);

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
  const row = (label: string, action: string, value: string, glyph: string, tail?: string) => (
    <button type="button" data-action={action} data-value={value} class="folder-row">
      {icon(glyph)}
      <span>{label}</span>
      {tail && <small>{tail}</small>}
      {icon("chevron-right")}
    </button>
  );
  const selectionPage = page === "include" || page === "exclude";
  const summary = (r: Rules) =>
    [...r.types, ...r.chats.map((id) => chats.find((c) => c.id === id)?.name).filter(Boolean)].join(
      ", ",
    );
  return (
    <dialog class="folder-dialog" aria-labelledby="folder-title">
      <header>
        <h2 id="folder-title">{title}</h2>
        {tool("x", "Close chat folders", "folder-close")}
      </header>
      <div class="folder-body">
        {error && <p role="alert">{error}</p>}
        {page === "list" && (
          <div>
            {list(
              folders,
              (f) => f.id,
              (f) =>
                row(
                  f.name,
                  "folder-edit",
                  f.id,
                  "folder-open",
                  String(chats.filter((c) => contains(f, c)).length),
                ),
            )}
            {row("Create folder", "folder-edit", "", "folders")}
          </div>
        )}
        {page === "edit" && (
          <div>
            <label>
              Folder name
              <input name="folder-name" maxlength={12} value={draft.name} />
            </label>
            {row(
              "Included chats",
              "folder-rules",
              "include",
              "messages-square",
              summary(draft.include),
            )}
            {row("Excluded chats", "folder-rules", "exclude", "bell-off", summary(draft.exclude))}
            {row(
              "Notifications",
              "folder-notifications",
              "",
              "bell-off",
              summarizePolicy(draft.notifications),
            )}
            {!adding && control("Delete folder", "folder-delete", "", "folder-delete")}
          </div>
        )}
        {page === "notifications" &&
          renderNotificationEditor({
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
          })}
        {selectionPage && (
          <div>
            <input
              type="search"
              name="folder-search"
              aria-label="Search chats"
              placeholder="Search chats"
              value={query}
            />
            <h3>Chat types</h3>
            {list(page === "include" ? includes : excludes, (t) =>
              checkRow(t, "folder-select-type", t, selection.types.includes(t)),
            )}
            <h3>Chats</h3>
            {list(
              chats,
              (c) => c.id,
              (c) =>
                checkRow(
                  c.name,
                  "folder-select-chat",
                  c.id,
                  selection.chats.includes(c.id),
                  c.source === "Telegram" ? "telegram" : "rocketchat",
                  {
                    "data-folder-chat": c.name.toLowerCase(),
                    style:
                      query && !c.name.toLowerCase().includes(query.trim().toLowerCase())
                        ? "display:none"
                        : "",
                  },
                ),
            )}
          </div>
        )}
        {page === "delete" && (
          <p>{"Delete “" + draft.name + "”? Your chats will stay in the inbox."}</p>
        )}
        {page === "membership" && (
          <div>
            {list(
              folders,
              (f) => f.id,
              (f) =>
                checkRow(
                  f.name,
                  "folder-toggle-membership",
                  f.id,
                  !!member && contains(f, member),
                  "folder-open",
                ),
            )}
            {row("Create folder", "folder-edit", "", "folders")}
          </div>
        )}
      </div>
      {(selectionPage || page === "edit" || page === "delete" || page === "notifications") && (
        <footer>
          {control(page === "notifications" ? "Back" : "Cancel", "folder-cancel")}
          {selectionPage ? (
            control("Done", "folder-apply", "", "folder-primary")
          ) : page === "notifications" ? (
            control("Done", "folder-back", "", "folder-primary")
          ) : page === "delete" ? (
            control("Delete", "folder-confirm-delete", "", "folder-delete")
          ) : (
            <button
              type="button"
              data-action="folder-save"
              class="folder-primary"
              disabled={!saveable()}
            >
              Save
            </button>
          )}
        </footer>
      )}
    </dialog>
  );
}
