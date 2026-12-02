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
      const fetch = () => api<TopicPage>(chatPath(cid, "/topics" +
        (more && this.nextTopics ? "?cursor=" + encodeURIComponent(this.nextTopics) : "")));
      const result = cached ? cached.value : await (more ? fetch() : this.firstPage.read(cid, fetch));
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
  manageView(h: any) {
    const t = this.items.find((row) => String(row.id) === this.active);
    if (!this.managing || !t) return false;
    return h.dialog
      .class("pref-dialog action-dialog")
      .attr("aria-label", "Manage topic")
      .children(
        h.form
          .attr("data-form", "topic-edit")
          .children(
            h.header.children(
              h.h2.children(this.deleting ? "Delete topic?" : "Manage topic"),
              tool(h, "x", "Close", "topic-dismiss"),
            ),
            this.deleting
              ? h.p.children(t.title)
              : h.label.children(
                  "Topic name",
                  h.input
                    .attr("name", "title")
                    .attr("value", t.title)
                    .attr("required", "")
                    .attr("maxlength", "128"),
                ),
            !this.deleting &&
              t.id !== 1 &&
              button(h, t.closed ? "Reopen topic" : "Close topic", "topic-change", "close"),
            !this.deleting &&
              this.canManage &&
              button(h, t.pinned ? "Unpin" : "Pin", "topic-change", "pin"),
            !this.deleting && !!t.unreadCount && button(h, "Mark as read", "topic-change", "read"),
            !this.deleting && t.id !== 1 && button(h, "Delete topic", "topic-delete"),
            h.footer.children(this.deleting
              ? button(h, "Delete", "topic-change", "delete")
              : h.button.attr("type", "submit").children("Save")),
          ),
      );
  }
  view(h: any, title: string) {
    return h.section
      .class("topic-sidebar")
      .children(
        h.header.children(
          tool(h, "chevron-left", "All chats", "topics-close"),
          h.h2.children(title),
          this.active &&
            (this.canManage || this.items.find((t) => String(t.id) === this.active)?.own) &&
            tool(h, "settings-2", "Manage topic", "topic-manage"),
          this.canCreate && tool(h, "pencil", "Create topic", "topic-create"),
        ),
        this.creating &&
          h.form
            .attr("data-form", "topic-create")
            .children(
              h.input
                .attr("name", "title")
                .attr("placeholder", "Topic name")
                .attr("aria-label", "Topic name")
                .attr("required", "")
                .attr("maxlength", "128"),
              h.button.attr("type", "submit").children("Create"),
            ),
        h.nav
          .attr("aria-label", "Forum topics")
          .children(
            button(h, "", "topic", "", "room" + (!this.active ? " current" : "")).children(
              icon(h, "messages-square"),
              "All messages",
            ),
            ...this.items.map((t) =>
              button(
                h,
                "",
                "topic",
                String(t.id),
                "room" + (this.active === String(t.id) ? " current" : ""),
              ).children(
                icon(h, "hash"),
                h.span.children(t.title),
                !!t.unreadCount && h.small.children(String(t.unreadCount)),
              ),
            ),
            this.nextTopics && button(h, "More topics", "topic-more"),
          ),
      );
  }
}
