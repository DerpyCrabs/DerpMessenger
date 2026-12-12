import { list } from "effectweb";
import { api, chatPath } from "./api.ts";
import { icon, tool, panelRow } from "./ui/controls";
import type { Chat, Message } from "./types";
import { TelegramAppearance } from "./telegram-details-appearance";
import type {
  TelegramReadReceipts,
  TelegramPollVotes,
  TelegramReactionPeople,
  TelegramUserDetails,
  SharedMediaCounts,
  SharedMediaKind,
  TelegramTheme,
  TelegramWallpaper,
} from "../telegram/src/telegram/types";
import type { SavedDialog, SavedTags } from "../telegram/src/telegram/savedMessages";
const kinds: SharedMediaKind[] = ["photos", "videos", "files", "audio", "links", "voice", "gifs"];
const pages = {
  shared: "Shared media",
  saved: "Saved chats",
  savedRows: "Saved messages",
  tags: "Message tags",
  receipts: "Read receipts",
  reactors: "Reactions",
  voters: "Poll results",
  profile: "Profile",
  appearance: "Chat appearance",
} as const;
type Page = keyof typeof pages;
type Offset = Record<string, string | number>;
export class TelegramDetails {
  page: Page = "shared";
  chat?: Chat;
  message?: Message;
  busy = false;
  error = "";
  kind: SharedMediaKind = "photos";
  emoji = "";
  option = "";
  source = "";
  filterTag = "";
  selfId = "";
  tagEdit = "";
  contactEdit = false;
  confirmContact = false;
  tab: "theme" | "wallpaper" = "theme";
  rows: Message[] = [];
  dialogs: SavedDialog[] = [];
  tags: SavedTags = { tags: [], recommended: [] };
  selectedTags: string[] = [];
  counts?: SharedMediaCounts;
  profile?: TelegramUserDetails;
  people?: TelegramReadReceipts | TelegramReactionPeople | TelegramPollVotes;
  themes: TelegramTheme[] = [];
  wallpapers: TelegramWallpaper[] = [];
  appearance = new TelegramAppearance();
  private countsByChat = new Map<string, SharedMediaCounts>();
  private countsInFlight = new Set<string>();
  private offset?: Offset;
  private cursor?: string;
  private revision = 0;
  copiedLink = false;
  private copiedLinkTimer?: ReturnType<typeof setTimeout>;
  private draw: () => void;
  private jump: (id: string, mid?: string) => Promise<void>;
  constructor(draw: () => void, jump: (id: string, mid?: string) => Promise<void>) {
    this.draw = draw;
    this.jump = jump;
  }
  get title() {
    return pages[this.page];
  }
  reset() {
    this.revision++;
    this.chat = undefined;
    this.message = undefined;
    this.counts = undefined;
    this.busy = false;
    this.error = "";
  }
  private account<T>(action: string, fields = {}) {
    return api<T>("accounts/" + encodeURIComponent(this.chat!.accountId) + "/telegram", "POST", {
      action,
      ...fields,
    });
  }
  private request<T>(action: string, fields = {}) {
    return api<T>(chatPath(this.chat!.id, "/telegram"), "POST", { action, ...fields });
  }
  async open(page: Page, chat: Chat, message?: Message) {
    this.reset();
    this.chat = chat;
    this.message = message;
    this.page = page;
    this.option = "";
    this.source = "";
    this.filterTag = "";
    this.emoji = Object.keys(message?.emojiCounts || {})[0] || "";
    this.contactEdit = false;
    this.confirmContact = false;
    this.copiedLink = false;
    clearTimeout(this.copiedLinkTimer);
    this.copiedLinkTimer = undefined;
    this.tagEdit = "";
    this.kind = "photos";
    this.tab = "theme";
    this.selectedTags = [...(message?.savedReactions ?? [])];
    this.counts = this.countsByChat.get(chat.id);
    await this.load();
  }
  async load(more = false) {
    if (!this.chat) return;
    const r = ++this.revision;
    this.busy = true;
    this.error = "";
    if (!more) {
      this.profile = undefined;
      this.rows = [];
      this.dialogs = [];
      this.people = undefined;
      this.cursor = undefined;
      this.offset = undefined;
    }
    this.draw();
    try {
      if (this.page === "shared") {
        const chatId = this.chat.id;
        if (!this.counts && !this.countsInFlight.has(chatId)) {
          this.countsInFlight.add(chatId);
          void this.request<SharedMediaCounts>("shared-media-counts")
            .then(
              (counts) => {
                this.countsByChat.delete(chatId);
                this.countsByChat.set(chatId, counts);
                if (this.countsByChat.size > 100) {
                  this.countsByChat.delete(this.countsByChat.keys().next().value!);
                }
                if (this.chat?.id === chatId) {
                  this.counts = counts;
                  this.draw();
                }
              },
              () => {
                /* Ignore count errors so shared-media rows still render. */
              },
            )
            .finally(() => {
              this.countsInFlight.delete(chatId);
            });
        }
        const result = await this.request<{ messages: Message[]; nextOffset?: Offset }>(
          "shared-media",
          {
            kind: this.kind,
            count: 40,
            ...(this.offset && { offset: this.offset }),
          },
        );
        if (r === this.revision) {
          this.rows.push(...result.messages);
          this.offset = result.nextOffset;
        }
      } else if (this.page === "saved") {
        const result = await this.account<{
          dialogs: SavedDialog[];
          selfPeerId?: string;
          nextOffset?: Offset;
        }>("saved-dialogs", this.offset ? { offset: this.offset } : {});
        if (r === this.revision) {
          this.dialogs.push(...result.dialogs);
          this.offset = result.nextOffset;
          this.selfId = result.selfPeerId || "";
        }
      } else if (this.page === "savedRows" && this.filterTag) {
        const result = await api<{ messages: Message[]; nextOffset?: Offset }>(
          chatPath(this.chat.accountId + ":" + this.selfId, "/telegram"),
          "POST",
          {
            action: "search-saved-tag",
            reaction: this.filterTag,
            ...(this.source && { source: this.source }),
            ...(this.offset && { offset: this.offset }),
          },
        );
        if (r === this.revision) {
          this.rows.push(...result.messages);
          this.offset = result.nextOffset;
        }
      } else if (this.page === "savedRows") {
        const id = this.chat.accountId + ":" + (this.source || this.selfId);
        const params = new URLSearchParams({ count: "40" });
        if (this.cursor) params.set("cursor", this.cursor);
        const result = await api<{ messages: Message[]; cursor?: string }>(
          chatPath(id, (this.source ? "/starred" : "/messages") + "?" + params),
        );
        if (r === this.revision) {
          this.rows.push(...result.messages);
          this.cursor = result.cursor;
        }
      } else if (this.page === "tags") {
        const data = await this.account<SavedTags>(
          "saved-tags",
          this.source ? { peerId: this.source } : {},
        );
        if (r === this.revision) this.tags = data;
      } else if (this.page === "profile") {
        const p = await this.request<TelegramUserDetails>("profile");
        if (r === this.revision) this.profile = p;
      } else if (this.page === "voters") {
        const result = await this.request<TelegramPollVotes>("poll-votes", {
          messageId: Number(this.message!.id),
          ...(this.option && { option: this.option }),
          ...(this.cursor && { offset: this.cursor }),
        });
        if (r === this.revision) {
          const previous = more ? (this.people as TelegramPollVotes | undefined)?.people || [] : [];
          this.people = { ...result, people: [...previous, ...result.people] };
          this.cursor = result.nextOffset;
        }
      } else if (this.page === "receipts" || this.page === "reactors") {
        const p = await this.request<TelegramReadReceipts | TelegramReactionPeople>(
          this.page === "receipts" ? "read-receipts" : "reaction-people",
          {
            messageId: Number(this.message!.id),
            ...(this.page === "reactors" && { emoji: this.emoji }),
          },
        );
        if (r === this.revision) this.people = p;
      } else {
        const [t, w] = await Promise.all([
          this.account<{ themes: TelegramTheme[] }>("themes"),
          this.account<{ wallpapers: TelegramWallpaper[] }>("wallpapers"),
        ]);
        if (r === this.revision) {
          this.themes = t.themes;
          this.wallpapers = w.wallpapers;
        }
      }
    } catch (e) {
      if (r === this.revision) this.error = (e as Error).message;
    } finally {
      if (r === this.revision) {
        this.busy = false;
        this.draw();
      }
    }
  }
  async act(name: string, value: string) {
    if (!this.chat) return;
    if (name === "more") return this.load(true);
    if (name === "page") {
      this.page = value as Page;
      this.message = undefined;
      return this.load();
    }
    if (name === "media-kind") {
      this.kind = value as SharedMediaKind;
      return this.load();
    }
    if (name === "saved-source") {
      this.source = value;
      this.page = "savedRows";
      this.filterTag = "";
      return this.load();
    }
    if (name === "jump") {
      const id = this.page === "savedRows" ? this.chat.accountId + ":" + this.selfId : this.chat.id;
      return this.jump(id, value);
    }
    if (name === "person") {
      const person = this.people?.people.find((entry) => entry.peer.id === value);
      if (person)
        await this.open("profile", {
          ...this.chat,
          id: this.chat.accountId + ":" + value,
          name: person.name,
        });
      return;
    }
    if (name === "vote-option") {
      this.option = value;
      return this.load();
    }
    if (name === "emoji") {
      this.emoji = value;
      return this.load();
    }
    if (name === "pin") {
      const d = this.dialogs.find((d) => d.peer.id === value);
      if (d) {
        await this.account("pin-saved-dialog", { peerId: value, pinned: !d.pinned });
        await this.load();
      }
      return;
    }
    if (name === "copy-profile-link") {
      if (!value) return;
      try {
        if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(value);
        } else {
          const area = document.createElement("textarea");
          area.value = value;
          area.setAttribute("readonly", "");
          area.style.position = "fixed";
          area.style.opacity = "0";
          document.body.appendChild(area);
          area.select();
          try {
            document.execCommand("copy");
          } finally {
            area.remove();
          }
        }
        this.copiedLink = true;
        clearTimeout(this.copiedLinkTimer);
        this.copiedLinkTimer = setTimeout(() => {
          this.copiedLink = false;
          this.draw();
        }, 1800);
        this.draw();
      } catch (e) {
        this.error = (e as Error).message;
        this.draw();
      }
      return;
    }
    if (name === "edit-contact") this.contactEdit = !this.contactEdit;
    if (name === "remove-contact") {
      if (this.confirmContact) {
        await this.request("delete-contact");
        this.confirmContact = false;
        this.contactEdit = false;
        await this.load();
      } else this.confirmContact = true;
    }
    if (name === "tag") {
      if (this.message)
        this.selectedTags = this.selectedTags.includes(value)
          ? this.selectedTags.filter((t) => t !== value)
          : [...this.selectedTags, value];
      else {
        this.filterTag = value;
        this.page = "savedRows";
        await this.load();
      }
    }
    if (name === "tag-edit") this.tagEdit = value;
    if (name === "tags-save" && this.message) {
      await this.account("tag-saved-message", {
        messageId: Number(this.message.id),
        reactions: this.selectedTags,
      });
      this.message.savedReactions = [...this.selectedTags];
      await this.load();
    }
    if (name === "appearance-tab") this.tab = value === "theme" ? "theme" : "wallpaper";
    if (name === "appearance-choice") {
      if (this.tab === "theme")
        this.appearance.set({ theme: this.themes.find((t) => t.id === value) });
      else this.appearance.set({ wallpaper: this.wallpapers.find((w) => w.id === value) });
    }
    this.draw();
  }
  async submit(form: FormData) {
    if (this.contactEdit) {
      await this.request("set-contact", {
        firstName: String(form.get("firstName") || ""),
        lastName: String(form.get("lastName") || ""),
        phone: String(form.get("phone") || ""),
      });
      this.contactEdit = false;
    }
    if (this.tagEdit) {
      await this.account("rename-saved-tag", {
        reaction: this.tagEdit,
        title: String(form.get("title") || ""),
      });
      this.tagEdit = "";
    }
    await this.load();
  }
  view() {
    const b = (label: string, n: string, v = "", cls = "", pressed?: boolean) => (
      <button
        type="button"
        class={cls}
        data-action={"tg-detail-" + n}
        data-value={v}
        aria-pressed={pressed}
      >
        {label}
      </button>
    );
    const row = (label: string, n: string, v = "", icon = "chevron-right") =>
      panelRow(icon, label, "tg-detail-" + n, v);
    const empty = (s: string) => !this.busy && !this.error && <p class="inspector-empty">{s}</p>;
    const field = (title: string, key: string, value = "", max = 100, required = false) => {
      const input = <input name={key} value={value} maxlength={max} required={required} />;
      return (
        <label>
          {title}
          {input}
        </label>
      );
    };
    const tabs = (
      labels: string[],
      current: string,
      name: string,
      format: (k: string) => string = (k) => k,
    ) => (
      <div class="tg-detail-tabs">
        {list(labels, (k) => b(format(k), name, k, "", k === current))}
      </div>
    );
    const messages = this.rows;
    const p = this.profile,
      people = this.people;
    return (
      <div class="details tg-details">
        {this.page === "shared" &&
          tabs(
            kinds,
            this.kind,
            "media-kind",
            (k) =>
              k[0].toUpperCase() +
              k.slice(1) +
              (this.counts?.[k as SharedMediaKind]
                ? " · " + this.counts[k as SharedMediaKind]
                : ""),
          )}
        {this.page === "saved" && row("All saved messages", "saved-source", "", "bookmark")}
        {this.page === "saved" && row("Message tags", "page", "tags", "heart")}
        {this.page === "saved" &&
          list(
            this.dialogs,
            (d) => d.peer.id,
            (d) => (
              <div class="tg-detail-split">
                {row(d.title, "saved-source", d.peer.id, "message-circle")}
                <button
                  aria-label={d.pinned ? "Unpin saved chat" : "Pin saved chat"}
                  title={d.pinned ? "Unpin saved chat" : "Pin saved chat"}
                  type="button"
                  data-action="tg-detail-pin"
                  data-value={d.peer.id}
                  class="tool"
                  aria-pressed={String(d.pinned)}
                >
                  {icon("pin")}
                </button>
              </div>
            ),
          )}
        {this.page === "savedRows" && row("Saved chats", "page", "saved", "chevron-left")}
        {this.page === "savedRows" &&
          row(this.filterTag || "Message tags", "page", "tags", "heart")}
        {["shared", "savedRows"].includes(this.page) &&
          list(
            messages,
            (m) => m.id,
            (m) =>
              row(
                m.text || m.fileName || m.kind,
                "jump",
                m.id,
                m.attachment ? "paperclip" : "message-circle",
              ),
          )}
        {["shared", "savedRows"].includes(this.page) &&
          !messages.length &&
          empty(this.page === "shared" ? "No shared " + this.kind : "No saved messages")}
        {this.page === "tags" && (
          <div>
            {list(
              Array.from(
                new Set([
                  ...this.tags.tags.map((t) => t.reaction),
                  ...this.tags.recommended,
                  ...this.selectedTags,
                ]),
              ),
              (v) => {
                const tag = this.tags.tags.find((t) => t.reaction === v);
                return (
                  <div class="tg-detail-split">
                    {b(
                      [v, tag?.title, tag?.count].filter(Boolean).join(" "),
                      "tag",
                      v,
                      "",
                      this.message ? this.selectedTags.includes(v) : this.filterTag === v,
                    )}
                    {!this.message && tag && tool("pencil", "Rename tag", "tg-detail-tag-edit", v)}
                  </div>
                );
              },
            )}
            {this.message && b("Save tags", "tags-save")}
            {this.tagEdit && (
              <form data-form="tg-detail">
                {field(
                  "Tag name",
                  "title",
                  this.tags.tags.find((t) => t.reaction === this.tagEdit)?.title,
                  24,
                )}
                <button type="submit">Save</button>
              </form>
            )}
          </div>
        )}
        {this.page === "profile" &&
          p &&
          (() => {
            const cleanUsername = p.username?.trim().replace(/^@+/, "");
            const peerPart = this.chat
              ? this.chat.id.startsWith(this.chat.accountId + ":")
                ? this.chat.id.slice(this.chat.accountId.length + 1)
                : this.chat.id
              : "";
            const userIdMatch = /^u:([1-9]\d*)$/.exec(peerPart);
            const profileLink = cleanUsername
              ? `https://t.me/${encodeURIComponent(cleanUsername)}`
              : userIdMatch
                ? `tg://user?id=${userIdMatch[1]}`
                : "";
            return (
              <div class="tg-profile">
                <strong>
                  {[p.firstName, p.lastName].filter(Boolean).join(" ") || this.chat?.name}
                </strong>
                {cleanUsername && <p>{"@" + cleanUsername}</p>}
                {p.phone && <p>{p.phone}</p>}
                {p.bio && <p>{p.bio}</p>}
                {p.birthday && (
                  <p>
                    {[p.birthday.day, p.birthday.month, p.birthday.year].filter(Boolean).join(".")}
                  </p>
                )}
                {profileLink &&
                  row(
                    this.copiedLink
                      ? "Link copied"
                      : cleanUsername
                        ? `Copy link (t.me/${cleanUsername})`
                        : "Copy user link",
                    "copy-profile-link",
                    profileLink,
                    this.copiedLink ? "check" : "link",
                  )}
                {!this.contactEdit &&
                  row(
                    p.isContact ? "Edit contact" : "Add contact",
                    "edit-contact",
                    "",
                    "user-round",
                  )}
                {this.contactEdit && (
                  <form data-form="tg-detail">
                    {field("First name", "firstName", p.firstName, 80, true)}
                    {field("Last name", "lastName", p.lastName, 80)}
                    {field("Phone", "phone", p.phone, 32)}
                    <button type="submit">Save</button>
                    {p.isContact &&
                      b(
                        this.confirmContact ? "Confirm removal" : "Remove contact",
                        "remove-contact",
                      )}
                  </form>
                )}
              </div>
            );
          })()}
        {this.page === "voters" && this.message?.poll && (
          <div>
            <strong>{this.message.poll.question}</strong>
            {tabs(
              ["", ...this.message.poll.answers.map((a) => a.option)],
              this.option,
              "vote-option",
              (k) => this.message?.poll?.answers.find((a) => a.option === k)?.text || "All votes",
            )}
            {this.people &&
              "unavailable" in this.people &&
              this.people.unavailable &&
              empty(
                {
                  broadcast: "Voter identities are hidden in channels",
                  "vote-required": "Vote to see participants",
                  deleted: "This poll is no longer available",
                }[this.people.unavailable],
              )}
            {this.people &&
              !this.people.people.length &&
              !("unavailable" in this.people && this.people.unavailable) &&
              empty("No votes")}
          </div>
        )}
        {this.page === "reactors" &&
          tabs(Object.keys(this.message?.emojiCounts || {}), this.emoji, "emoji")}
        {["receipts", "reactors", "voters"].includes(this.page) &&
          list(
            people?.people ?? [],
            (person) => person.peer.id,
            (person) => (
              <div class="tg-person">
                {row(person.name, "person", person.peer.id, "user-round")}
                {"options" in person && Array.isArray(person.options) && (
                  <small>
                    {person.options
                      .map(
                        (opt: string) =>
                          this.message?.poll?.answers.find((a) => a.option === opt)?.text,
                      )
                      .filter(Boolean)
                      .join(", ")}
                  </small>
                )}
                {"readAt" in person && (
                  <small>{new Date(Number(person.readAt) * 1000).toLocaleString()}</small>
                )}
              </div>
            ),
          )}
        {["receipts", "reactors"].includes(this.page) &&
          people &&
          !people.people.length &&
          empty(
            "state" in people
              ? {
                  available: "No readers yet",
                  unread: "Not read yet",
                  expired: "Read dates expired",
                  privacy: "Read dates are private",
                  "own-privacy": "Your read dates are private",
                  "too-large": "Read receipts unavailable in large groups",
                  unavailable: "Read receipts unavailable",
                }[people.state]
              : "anonymous" in people && people.anonymous
                ? "Reactions are anonymous"
                : "No reactions",
          )}
        {this.page === "appearance" &&
          tabs(["theme", "wallpaper"], this.tab, "appearance-tab", (x) =>
            x === "theme" ? "Themes" : "Wallpapers",
          )}
        {this.page === "appearance" && b("Use chat default", "appearance-choice", "")}
        {this.page === "appearance" &&
          list<TelegramTheme | TelegramWallpaper>(
            this.tab === "theme" ? this.themes : this.wallpapers,
            (v) => v.id,
            (v) => {
              const settings = "title" in v ? v.settings[0] : undefined;
              const shades = (
                "title" in v
                  ? [settings?.accentColor, ...(settings?.messageColors || [])]
                  : v.settings.backgroundColors
              ).filter((color): color is string => !!color && /^#[0-9a-f]{6}$/i.test(color));
              const label =
                "title" in v
                  ? v.title
                  : v.settings.emoticon ||
                    v.slug?.replace(/[-_]+/g, " ") ||
                    (v.pattern ? "Pattern" : "Wallpaper");
              const preview =
                shades.length > 1
                  ? "linear-gradient(135deg," + shades.join(",") + ")"
                  : shades[0] || "var(--hover)";
              return (
                <button
                  type="button"
                  data-action="tg-detail-appearance-choice"
                  data-value={v.id}
                  class="tg-appearance-choice"
                  aria-pressed={
                    v.id ===
                    (this.tab === "theme"
                      ? this.appearance.local.theme?.id
                      : this.appearance.local.wallpaper?.id)
                  }
                >
                  <span
                    class="tg-appearance-swatch"
                    aria-hidden="true"
                    style={{ background: preview }}
                  />
                  {label}
                </button>
              );
            },
          )}
        {!!(this.offset || this.cursor) && b("Show more", "more")}
        {this.busy && <p role="status">{"Loading…"}</p>}
        {this.error && <p role="alert">{this.error}</p>}
      </div>
    );
  }
}
