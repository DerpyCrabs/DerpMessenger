import { api } from "./api";
import type {
  AiTriageMode,
  Chat,
  Folder,
  NotificationExceptions,
  NotificationMode,
  NotificationPolicy,
  Rules,
  Workspace,
} from "./types";
import { contains, folderDialog, type FolderPage } from "./ui/folder-dialog";
import {
  applySchedulePreset,
  parseKeywordsList,
  toggleExceptionField,
  toggleScheduleDay,
  updateScheduleMode,
  updateScheduleTime,
} from "./ui/notification-editor";
export function createFolders(
  workspace: () => Workspace,
  refresh: () => Promise<void>,
  render: () => void,
) {
  const current = () => workspace().folders;
  const rules = (): Rules => ({ types: [], chats: [] });
  const blank = (): Folder => ({ id: "", name: "", include: rules(), exclude: rules() });
  const toggle = (items: string[], id: string) =>
    items.includes(id) ? items.filter((s) => s !== id) : [...items, id];
  let page: FolderPage | undefined,
    draft = blank(),
    selection = rules(),
    query = "",
    error = "",
    busy = false,
    member: Chat | undefined;
  function back() {
    if (busy) return;
    error = "";
    if (page === "include" || page === "exclude" || page === "notifications" || page === "delete")
      page = "edit";
    else if (page === "edit") page = "list";
    else page = undefined;
    render();
  }
  function ensureNotif(): NotificationPolicy {
    if (!draft.notifications) draft.notifications = {};
    return draft.notifications;
  }
  function pruneEmptyNotif() {
    const p = draft.notifications;
    if (!p) return;
    const hasValue = Object.values(p).some((v) => v !== undefined && v !== null);
    if (!hasValue) draft.notifications = null;
  }
  async function act(action: string, id: string, chat?: Chat) {
    if (busy) return;
    error = "";
    if (action === "folder-close") page = undefined;
    if (action === "folder-back" || action === "folder-cancel") return back();
    if (action === "folder-manager") {
      page = "list";
    }
    if (action === "folder-membership") {
      member = chat;
      page = "membership";
    }
    if (action === "folder-edit") {
      draft = structuredClone(current().find((f) => f.id === id) || blank());
      page = "edit";
    }
    if (action === "folder-delete") page = "delete";
    if (action === "folder-notifications") page = "notifications";
    if (action === "folder-notif-mode") {
      const p = ensureNotif();
      p.mode = id ? (id as NotificationMode) : null;
      pruneEmptyNotif();
    }
    if (action === "folder-notif-mute") {
      const p = ensureNotif();
      if (id === "inherit") {
        p.muted = null;
        p.muteUntil = null;
      } else if (id === "unmute") {
        p.muted = false;
        p.muteUntil = null;
      } else if (id === "always") {
        p.muted = true;
        p.muteUntil = null;
      } else if (id === "1h") {
        p.muted = true;
        p.muteUntil = Date.now() + 3600_000;
      } else if (id === "8h") {
        p.muted = true;
        p.muteUntil = Date.now() + 8 * 3600_000;
      }
      pruneEmptyNotif();
    }
    if (action === "folder-notif-sound") {
      const p = ensureNotif();
      p.sound = id === "on" ? true : id === "off" ? false : null;
      pruneEmptyNotif();
    }
    if (action === "folder-notif-previews") {
      const p = ensureNotif();
      p.showPreviews = id === "on" ? true : id === "off" ? false : null;
      pruneEmptyNotif();
    }
    if (action === "folder-notif-ex-toggle") {
      const p = ensureNotif();
      p.exceptions = toggleExceptionField(p.exceptions, id as keyof NotificationExceptions);
    }
    if (action === "folder-notif-sched-mode") {
      const p = ensureNotif();
      p.schedule = updateScheduleMode(p.schedule, id);
      pruneEmptyNotif();
    }
    if (action === "folder-notif-sched-preset") {
      const p = ensureNotif();
      p.schedule = applySchedulePreset(p.schedule, id);
    }
    if (action === "folder-notif-sched-day") {
      const p = ensureNotif();
      p.schedule = toggleScheduleDay(p.schedule, Number(id));
    }
    if (action === "folder-notif-sched-allow-ex") {
      const p = ensureNotif();
      if (p.schedule) {
        p.schedule = {
          ...p.schedule,
          allowExceptionsDuringQuiet: !p.schedule.allowExceptionsDuringQuiet,
        };
      }
    }
    if (action === "folder-notif-ai-mode") {
      const p = ensureNotif();
      p.aiTriage = id === "inherit" ? null : (id as AiTriageMode);
      pruneEmptyNotif();
    }
    if (action === "folder-rules" && (id === "include" || id === "exclude")) {
      page = id;
      selection = structuredClone(draft[id]);
      query = "";
    }
    if (action === "folder-select-type") selection.types = toggle(selection.types, id);
    if (action === "folder-select-chat") selection.chats = toggle(selection.chats, id);
    if (action === "folder-apply" && (page === "include" || page === "exclude")) {
      draft[page] = selection;
      const other = draft[page === "include" ? "exclude" : "include"];
      other.chats = other.chats.filter((c) => !selection.chats.includes(c));
      page = "edit";
    }
    if (["folder-save", "folder-confirm-delete", "folder-toggle-membership"].includes(action)) {
      busy = true;
      render();
      try {
        if (action === "folder-toggle-membership") {
          const edited = structuredClone(current().find((f) => f.id === id));
          if (!edited || !member) return;
          const key = contains(edited, member) ? "exclude" : "include";
          edited.include.chats = edited.include.chats.filter((x) => x !== member!.id);
          edited.exclude.chats = edited.exclude.chats.filter((x) => x !== member!.id);
          edited[key].chats.push(member.id);
          await api("folders/" + encodeURIComponent(id), "PATCH", {
            name: edited.name,
            include: edited.include,
            exclude: edited.exclude,
          });
        } else {
          const path = draft.id ? "folders/" + encodeURIComponent(draft.id) : "folders";
          if (action === "folder-confirm-delete") await api(path, "DELETE");
          else
            await api(path, draft.id ? "PATCH" : "POST", {
              name: draft.name.trim(),
              include: draft.include,
              exclude: draft.exclude,
              notifications: draft.notifications ?? null,
            });
          page = "list";
        }
        await refresh();
      } catch (e) {
        error = (e as Error).message;
      } finally {
        busy = false;
      }
    }
    render();
  }
  return {
    active: () => !!page,
    back,
    act,
    input(el: HTMLInputElement | HTMLTextAreaElement) {
      if (el.name === "folder-name") {
        draft.name = el.value;
        const save = el
          .closest("dialog")
          ?.querySelector<HTMLButtonElement>("[data-action=folder-save]");
        if (save)
          save.disabled =
            !el.value.trim() || !(draft.include.types.length || draft.include.chats.length);
      }
      if (el.name === "folder-search") {
        query = el.value;
        for (const row of el.closest("dialog")!.querySelectorAll<HTMLElement>("[data-folder-chat]"))
          row.style.display = row.dataset.folderChat!.includes(query.trim().toLowerCase())
            ? ""
            : "none";
      }
      if (el.name === "folder-notif-keywords") {
        const p = ensureNotif();
        p.exceptions = { ...(p.exceptions ?? {}), keywords: parseKeywordsList(el.value) };
      }
      if (el.name === "folder-notif-sched-start" || el.name === "folder-notif-sched-end") {
        const p = ensureNotif();
        const next = updateScheduleTime(
          p.schedule,
          el.name.endsWith("-start") ? "start" : "end",
          el.value,
        );
        if (next) p.schedule = next;
      }
      if (el.name === "folder-notif-ai-prompt") {
        const p = ensureNotif();
        p.aiPrompt = el.value.trim() ? el.value : null;
        pruneEmptyNotif();
      }
    },
    view: (h: any) =>
      folderDialog(h, {
        page,
        draft,
        selection,
        member,
        query,
        busy,
        error,
        chats: workspace().chats,
        folders: current(),
      }),
  };
}
