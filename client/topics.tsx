import { list } from "effectweb";
import { ChatResource } from "./chat-resource";
import { api, chatPath } from "./api";
import { button, tool, icon } from "./ui/controls";
import { mergeMessages } from "./history";
import type { Message } from "./types";
type Topic = {
  id: number;
  title: string;
  unreadCount: number;
  closed: boolean;
  pinned: boolean;
  hidden: boolean;
  own: boolean;
  topMessageId: number;
};
type TopicPage = { topics: Topic[]; canCreate: boolean; canManage: boolean; cursor: string | null };
export class Topics {
  readonly firstPage = new ChatResource<TopicPage>();
  enabled = false;
  items: Topic[] = [];
  active = "";
  rows: Message[] = [];
  canCreate = false;
  canManage = false;
  managing = false;
  deleting = false;
  creating = false;
  cursor: string | null = null;
  nextTopics: string | null = null;
  private version = 0;
  constructor(
    private chat: () => string,
    private render: () => void,
    private report: (e: unknown) => void,
  ) {}
  reset() {
    this.version++;
    this.enabled = false;
    this.canManage = this.managing = this.deleting = false;
    this.items = [];
    this.active = "";
    this.rows = [];
    this.creating = false;
    this.canCreate = false;
    this.nextTopics = this.cursor = null;
  }
  async list(more = false) {
    this.enabled = true;
    this.creating = false;
    const cached = !more && this.firstPage.peek(this.chat());
    if (!cached) this.render();
    const version = ++this.version;
    try {
      const cid = this.chat();
      const fetch = () =>
        api<TopicPage>(
          chatPath(
            cid,
            "/topics" +
              (more && this.nextTopics ? "?cursor=" + encodeURIComponent(this.nextTopics) : ""),
          ),
        );
      const result = cached
        ? cached.value
        : await (more ? fetch() : this.firstPage.read(cid, fetch));
      if (version !== this.version) return;
      this.items = more
        ? [...new Map([...this.items, ...result.topics].map((t) => [t.id, t])).values()]
        : result.topics;
      this.nextTopics = result.cursor;
      this.canCreate = result.canCreate;
      this.canManage = result.canManage;
      this.render();
    } catch (e) {
      if (version === this.version) this.report(e);
    }
  }
  async select(id: string, more = false) {
    const version = ++this.version;
    if (this.active !== id) {
      this.rows = [];
      this.cursor = null;
    }
    this.active = id;
    this.render();
    if (!id) return;
    try {
      const result = await api<{ messages: Message[]; cursor: string | null }>(
        chatPath(
          this.chat(),
          "/topics/" +
            encodeURIComponent(id) +
            (more && this.cursor ? "?cursor=" + encodeURIComponent(this.cursor) : ""),
        ),
      );
      if (version !== this.version) return;
      this.rows = mergeMessages(more ? [...result.messages, ...this.rows] : result.messages);
      this.cursor = result.cursor;
      this.render();
    } catch (e) {
      if (version === this.version) this.report(e);
    }
  }
  async create(title: string) {
    const cid = this.chat();
    await api(chatPath(cid, "/topics"), "POST", { action: "create", title });
    this.firstPage.invalidate(cid);
    if (cid === this.chat()) await this.list();
  }
  async change(action: string, title?: string) {
    const t = this.items.find((row) => String(row.id) === this.active);
    if (!t) return;
    const cid = this.chat();
    const body =
      action === "rename"
        ? { action: "edit", title }
        : action === "close"
          ? { action: "edit", closed: !t.closed }
          : action === "pin"
            ? { action: "pin", pinned: !t.pinned }
            : action === "read"
              ? { action: "read", maxMessageId: t.topMessageId }
              : { action: "delete" };
    await api(chatPath(cid, "/topics"), "POST", { ...body, topicId: t.id });
    this.firstPage.invalidate(cid);
    if (cid !== this.chat()) return;
    this.managing = this.deleting = false;
    if (action === "delete") await this.select("");
    await this.list();
  }
  manageView() {
    const t = this.items.find((row) => String(row.id) === this.active);
    if (!this.managing || !t) return false;
    return (
      <dialog class="pref-dialog action-dialog" aria-label="Manage topic">
        <form data-form="topic-edit">
          <header>
            <h2>{this.deleting ? "Delete topic?" : "Manage topic"}</h2>
            {tool("x", "Close", "topic-dismiss")}
          </header>
          {this.deleting ? (
            <p>{t.title}</p>
          ) : (
            <label>
              Topic name
              <input name="title" value={t.title} required={true} maxlength={128} />
            </label>
          )}
          {!this.deleting &&
            t.id !== 1 &&
            button(t.closed ? "Reopen topic" : "Close topic", "topic-change", "close")}
          {!this.deleting &&
            this.canManage &&
            button(t.pinned ? "Unpin" : "Pin", "topic-change", "pin")}
          {!this.deleting && !!t.unreadCount && button("Mark as read", "topic-change", "read")}
          {!this.deleting && t.id !== 1 && button("Delete topic", "topic-delete")}
          <footer>
            {this.deleting ? (
              button("Delete", "topic-change", "delete")
            ) : (
              <button type="submit">Save</button>
            )}
          </footer>
        </form>
      </dialog>
    );
  }
  view(title: string) {
    return (
      <section class="topic-sidebar">
        <header>
          {tool("chevron-left", "All chats", "topics-close")}
          <h2>{title}</h2>
          {this.active &&
            (this.canManage || this.items.find((t) => String(t.id) === this.active)?.own) &&
            tool("settings-2", "Manage topic", "topic-manage")}
          {this.canCreate && tool("pencil", "Create topic", "topic-create")}
        </header>
        {this.creating && (
          <form data-form="topic-create">
            <input
              name="title"
              placeholder="Topic name"
              aria-label="Topic name"
              required={true}
              maxlength={128}
            />
            <button type="submit">Create</button>
          </form>
        )}
        <nav aria-label="Forum topics">
          <button
            type="button"
            data-action="topic"
            data-value=""
            class={"room" + (!this.active ? " current" : "")}
          >
            {icon("messages-square")}
            All messages
          </button>
          {list(
            this.items,
            (t) => t.id,
            (t) => (
              <button
                type="button"
                data-action="topic"
                data-value={String(t.id)}
                class={"room" + (this.active === String(t.id) ? " current" : "")}
              >
                {icon("hash")}
                <span>{t.title}</span>
                {!!t.unreadCount && <small>{String(t.unreadCount)}</small>}
              </button>
            ),
          )}
          {this.nextTopics && button("More topics", "topic-more")}
        </nav>
      </section>
    );
  }
}
