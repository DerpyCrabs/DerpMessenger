import { list } from "effectweb";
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
  view() {
    if (!this.page) return false;
    const label = {
        management: "Manage chat",
        members: "Members",
        "invite-links": "Invite links",
        "join-requests": "Join requests",
      }[this.page],
      s = this.settings;
    const empty = (list: unknown[] | undefined) =>
      !this.busy && !this.error && list && !list.length && <p>None</p>;
    return (
      <dialog class="pref-dialog action-dialog chat-admin" aria-label={label}>
        <form data-form="chat-admin">
          <header>
            {this.page !== "management" &&
              tool("chevron-left", "Manage chat", "chat-admin", "management")}
            <h2>{label}</h2>
            {tool("x", "Close", "admin-close")}
          </header>
          {this.error && <p role="alert">{this.error}</p>}
          {this.page === "management" && s && (
            <div class="admin-fields">
              {s.rights.changeInfo ? (
                <label>
                  Name
                  <input name="title" value={s.title} required={true} />
                </label>
              ) : (
                <strong>{s.title}</strong>
              )}
              {s.rights.changeInfo ? (
                <label>
                  Description
                  <textarea name="about">{s.about}</textarea>
                </label>
              ) : (
                <p>{s.about}</p>
              )}
              {panelRow("users", "Members", "chat-admin", "members")}
              {s.rights.manageInvites &&
                panelRow("forward", "Invite links", "chat-admin", "invite-links")}
              {s.rights.manageInvites &&
                panelRow("users", "Join requests", "chat-admin", "join-requests")}
              {s.rights.changeInfo && (
                <footer>
                  <button type="submit">Save</button>
                </footer>
              )}
            </div>
          )}
          {this.page === "members" && (
            <div class="device-list">
              {list(
                this.members?.people || [],
                (p) => p.peer.id,
                (p) => (
                  <div>
                    <strong>{p.title}</strong>
                    <small>{p.rank || p.role}</small>
                  </div>
                ),
              )}
              {empty(this.members?.people)}
              {this.members?.nextOffset != null && button("More members", "admin-more")}
            </div>
          )}
          {this.page === "join-requests" && (
            <div class="device-list">
              {list(
                this.requests?.people || [],
                (p) => p.peer.id,
                (p) => (
                  <div>
                    <strong>{p.title}</strong>
                    {button("Approve", "join-approve", p.peer.id)}
                    {button("Decline", "join-decline", p.peer.id)}
                  </div>
                ),
              )}
              {empty(this.requests?.people)}
              {this.requests?.nextOffset && button("More requests", "admin-more")}
            </div>
          )}
          {this.page === "invite-links" && (
            <div class="admin-fields">
              {list(
                this.invites?.links || [],
                (l) => l.url,
                (l) => (
                  <div>
                    <strong>{l.title || "Invite link"}</strong>
                    {button("Copy link", "copy-invite", l.url)}
                  </div>
                ),
              )}
              {this.invites?.nextOffset && button("More links", "admin-more")}
              <label>
                New link name
                <input name="inviteTitle" />
              </label>
              <label>
                Usage limit
                <input type="number" name="limit" min="0" value="0" />
              </label>
              <label>
                <input type="checkbox" name="requestNeeded" />
                Require approval
              </label>
              <footer>
                <button type="submit">Create link</button>
              </footer>
            </div>
          )}
        </form>
      </dialog>
    );
  }
}
