import { api, chatPath } from "./api";
import { button, tool, panelRow } from "./ui/controls";
import type {
  ChatManagementSettings,
  ManagedParticipantsPage,
  ChatInviteLinksPage,
  JoinRequestsPage,
} from "../telegram/src/telegram/chatManagement";
type Page = "management" | "members" | "invite-links" | "join-requests";
export class ChatAdmin {
  page: Page | "" = "";
  settings?: ChatManagementSettings;
  members?: ManagedParticipantsPage;
  invites?: ChatInviteLinksPage;
  requests?: JoinRequestsPage;
  busy = false;
  error = "";
  private version = 0;
  constructor(
    private chat: () => string,
    private render: () => void,
    private refresh: () => Promise<void>,
  ) {}
  close() {
    this.version++;
    this.page = "";
    this.settings = undefined;
    this.members = undefined;
    this.invites = undefined;
    this.requests = undefined;
  }
  private call<T>(body: object) {
    return api<T>(chatPath(this.chat(), "/telegram"), "POST", body);
  }
  async open(page: Page, more = false) {
    this.page = page;
    this.error = "";
    this.busy = true;
    const version = ++this.version;
    this.render();
    try {
      if (page === "management") {
        const r = await this.call<ChatManagementSettings>({ action: page });
        if (version === this.version) this.settings = r;
      }
      if (page === "members") {
        const r = await this.call<ManagedParticipantsPage>({
          action: page,
          ...(more ? { offset: this.members?.nextOffset } : {}),
        });
        if (version === this.version)
          this.members = {
            ...r,
            people: [...(more ? this.members?.people || [] : []), ...r.people],
          };
      }
      if (page === "invite-links") {
        const r = await this.call<ChatInviteLinksPage>({
          action: page,
          ...(more ? { offset: this.invites?.nextOffset } : {}),
        });
        if (version === this.version)
          this.invites = { ...r, links: [...(more ? this.invites?.links || [] : []), ...r.links] };
      }
      if (page === "join-requests") {
        const r = await this.call<JoinRequestsPage>({
          action: page,
          ...(more ? { offset: this.requests?.nextOffset } : {}),
        });
        if (version === this.version)
          this.requests = {
            ...r,
            people: [...(more ? this.requests?.people || [] : []), ...r.people],
          };
      }
    } catch (e) {
      if (version === this.version) this.error = (e as Error).message;
    } finally {
      if (version === this.version) {
        this.busy = false;
        this.render();
      }
    }
  }
  async resolve(id: string, approved: boolean) {
    await this.call({ action: "resolve-join-request", userId: id, approved });
    await this.open("join-requests");
  }
  async save(data: FormData) {
    if (this.page === "management" && this.settings?.rights.changeInfo) {
      const title = String(data.get("title") || "").trim(),
        about = String(data.get("about") || "").trim();
      if (!title) return;
      for (const [kind, value] of [
        ["title", title],
        ["about", about],
      ] as const) {
        if (value !== this.settings[kind])
          await this.call({ action: "chat-setting", change: { kind, value } });
      }
      await this.open("management");
      await this.refresh();
    } else if (this.page === "invite-links") {
      const title = String(data.get("inviteTitle") || "").trim();
      await this.call({
        action: "create-invite",
        draft: {
          title,
          requestNeeded: data.has("requestNeeded"),
          usageLimit: Number(data.get("limit") || 0),
          expireDate: 0,
        },
      });
      await this.open("invite-links");
    }
  }
  view(h: any) {
    if (!this.page) return false;
    const label = {
        management: "Manage chat",
        members: "Members",
        "invite-links": "Invite links",
        "join-requests": "Join requests",
      }[this.page],
      s = this.settings;
    const empty = (list: unknown[] | undefined) =>
      !this.busy && !this.error && list && !list.length && h.p.children("None");
    return h.dialog
      .class("pref-dialog action-dialog chat-admin")
      .attr("aria-label", label)
      .children(
        h.form
          .attr("data-form", "chat-admin")
          .children(
            h.header.children(
              this.page !== "management" &&
                tool(h, "chevron-left", "Manage chat", "chat-admin", "management"),
              h.h2.children(label),
              tool(h, "x", "Close", "admin-close"),
            ),
            this.error && h.p.attr("role", "alert").children(this.error),
            this.page === "management" &&
              s &&
              h.div
                .class("admin-fields")
                .children(
                  s.rights.changeInfo
                    ? h.label.children(
                        "Name",
                        h.input.attr("name", "title").attr("value", s.title).attr("required", ""),
                      )
                    : h.strong.children(s.title),
                  s.rights.changeInfo
                    ? h.label.children(
                        "Description",
                        h.textarea.attr("name", "about").children(s.about),
                      )
                    : h.p.children(s.about),
                  panelRow(h, "users", "Members", "chat-admin", "members"),
                  s.rights.manageInvites &&
                    panelRow(h, "forward", "Invite links", "chat-admin", "invite-links"),
                  s.rights.manageInvites &&
                    panelRow(h, "users", "Join requests", "chat-admin", "join-requests"),
                  s.rights.changeInfo && h.footer.children(h.button.attr("type", "submit").children("Save")),
                ),
            this.page === "members" &&
              h.div
                .class("device-list")
                .children(
                  ...(this.members?.people || []).map((p) =>
                    h.div.children(h.strong.children(p.title), h.small.children(p.rank || p.role)),
                  ),
                  empty(this.members?.people),
                  this.members?.nextOffset != null && button(h, "More members", "admin-more"),
                ),
            this.page === "join-requests" &&
              h.div
                .class("device-list")
                .children(
                  ...(this.requests?.people || []).map((p) =>
                    h.div.children(
                      h.strong.children(p.title),
                      button(h, "Approve", "join-approve", p.peer.id),
                      button(h, "Decline", "join-decline", p.peer.id),
                    ),
                  ),
                  empty(this.requests?.people),
                  this.requests?.nextOffset && button(h, "More requests", "admin-more"),
                ),
            this.page === "invite-links" &&
              h.div
                .class("admin-fields")
                .children(
                  ...(this.invites?.links || []).map((l) =>
                    h.div.children(
                      h.strong.children(l.title || "Invite link"),
                      button(h, "Copy link", "copy-invite", l.url),
                    ),
                  ),
                  this.invites?.nextOffset && button(h, "More links", "admin-more"),
                  h.label.children("New link name", h.input.attr("name", "inviteTitle")),
                  h.label.children(
                    "Usage limit",
                    h.input
                      .attr("type", "number")
                      .attr("name", "limit")
                      .attr("min", "0")
                      .attr("value", "0"),
                  ),
                  h.label.children(
                    h.input.attr("type", "checkbox").attr("name", "requestNeeded"),
                    "Require approval",
                  ),
                  h.footer.children(h.button.attr("type", "submit").children("Create link")),
                ),
          ),
      );
  }
}
