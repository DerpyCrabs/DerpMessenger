import { list } from "effectweb";
import { api, chatPath } from "./api";
import { findMention, shiftFormats } from "../telegram/src/ui/composer/mentions";
import type { Drafts } from "./drafts";
import { initials } from "./messages";
import type { Chat } from "./types";
import "./mention-picker.css";

type Member = {
  id?: string;
  _id?: string;
  name?: string;
  firstName?: string;
  username?: string;
  initials?: string;
  color?: string;
  hasAvatar?: boolean;
  avatarId?: string;
  avatar?: string;
  isSelf?: boolean;
};
type MemberPage = { members: Member[]; total?: number; count?: number };

export function hasRocketMembers(room: Pick<Chat, "source" | "type">) {
  return room.source === "Rocket.Chat" &&
    ["c", "p", "channel", "group", "private", "private room"].includes(room.type.toLowerCase());
}

const normalize = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase();

function memberAvatarUrl(
  member: Member,
  accountId: string,
  source: Chat["source"],
): string | undefined {
  if (source === "Telegram") {
    if (!member.hasAvatar || !member.id) return undefined;
    return (
      "/api/accounts/" +
      encodeURIComponent(accountId) +
      "/telegram-media/" +
      encodeURIComponent("avatar:" + member.id + "@" + (member.avatarId ?? ""))
    );
  }
  if (member.avatar) return member.avatar;
  if (member.username) {
    return (
      "/api/accounts/" +
      encodeURIComponent(accountId) +
      "/rocket-avatar?u=" +
      encodeURIComponent(member.username)
    );
  }
  return undefined;
}

export class MentionPicker {
  private cache = new Map<string, Promise<Member[]>>();

  private active?: {
    key: string;
    accountId: string;
    source: Chat["source"];
    range: NonNullable<ReturnType<typeof findMention>>;
    matches: Member[];
    index: number;
  };
  constructor(
    private drafts: Drafts,
    private draw: () => void,
  ) {}

  clear() {
    if (this.active) {
      this.active = undefined;
      this.draw();
    }
  }
  update(field: HTMLTextAreaElement, key: string, room?: Chat) {
    const text = field.value;
    if (
      !room ||
      !(room.source === "Telegram" ? /^(Group|Forum)$/i.test(room.type) : hasRocketMembers(room))
    )
      return this.clear();
    const range = findMention(text, field.selectionStart, field.selectionEnd);
    if (
      !range ||
      this.drafts
        .mentions(key)
        .some((f) => range.offset >= f.offset && range.offset < f.offset + f.length)
    )
      return this.clear();
    if (
      this.active?.key === key &&
      this.active.range.offset === range.offset &&
      this.active.range.query === range.query
    )
      return;
    const state = (this.active = {
      key,
      accountId: room.accountId,
      source: room.source,
      range,
      index: 0,
      matches: [] as Member[],
    });
    this.draw();
    let pending = this.cache.get(room.id);
    if (!pending) {
      const path = chatPath(room.id, "/members?count=100&offset=");
      pending = api<MemberPage>(path + "0").then(async (first) =>
        first.members.length === 100 && (first.total ?? 200) > 100
          ? first.members.concat((await api<MemberPage>(path + "100")).members)
          : first.members,
      );
      this.cache.delete(room.id);
      this.cache.set(room.id, pending);
      if (this.cache.size > 60) {
        this.cache.delete(this.cache.keys().next().value!);
      }
    }
    void pending.then(
      (members) => {
        if (this.active !== state) return;
        const query = normalize(range.query);
        state.matches = members.filter(
          (m) =>
            !m.isSelf &&
            !!(m.id || m._id) &&
            (room.source === "Telegram" || !!m.username) &&
            [m.username || "", ...(m.name || "").split(/\s+/)].some((s) =>
              normalize(s).startsWith(query),
            ),
        );
        this.draw();
      },
      () => {
        this.cache.delete(room.id);
        if (this.active === state) this.clear();
      },
    );
  }
  choose(field: HTMLTextAreaElement, key: string, index: number) {
    const s = this.active,
      m = s?.matches[index];
    if (!s || s.key !== key || !m) return;
    const name = m.username ? "@" + m.username : m.firstName || m.name;
    if (!name) return;
    const before = field.value;
    this.active = undefined;
    field.setRangeText(name + " ", s.range.offset, s.range.end, "end");
    const old = shiftFormats(this.drafts.mentions(key), before, field.value);
    if (m.id?.startsWith("u:"))
      old.push({ peerId: m.id, offset: s.range.offset, length: name.length });
    this.drafts.set(key, field.value, old);
    field.focus({ preventScroll: true });
    field.dispatchEvent(new Event("input", { bubbles: true }));
    this.draw();
  }
  key(event: KeyboardEvent, field: HTMLTextAreaElement, key: string) {
    const s = this.active;
    if (!s || s.key !== key || event.isComposing) return false;
    if (event.key === "Escape") this.clear();
    else if (!s.matches.length) return false;
    else if (event.key === "Enter" || event.key === "Tab") this.choose(field, key, s.index);
    else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      s.index =
        (s.index + s.matches.length + (event.key === "ArrowDown" ? 1 : -1)) % s.matches.length;
      this.draw();
      requestAnimationFrame(() =>
        field.form?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" }),
      );
    } else return false;
    event.preventDefault();
    return true;
  }
  listId(key: string) {
    return this.active?.key === key && this.active.matches.length ? "mention-options" : undefined;
  }
  selectedId(key: string) {
    return this.listId(key) ? "mention-option-" + this.active!.index : undefined;
  }
  view(key: string) {
    const s = this.active;
    if (!s || !this.listId(key)) return false;
    return (
      <div
        class="mention-options"
        id="mention-options"
        role="listbox"
        aria-label="Mention a member"
      >
        {list(
          s.matches,
          (m) => m.id || m._id || m.username || m.name || m.firstName || "",
          (m, i) => {
            const label = m.name || m.username || "User";
            const avatarUrl = memberAvatarUrl(m, s.accountId, s.source);
            const avatarStyle = m.color ? `background:${m.color}` : undefined;
            return (
              <button
                type="button"
                role="option"
                id={"mention-option-" + i}
                aria-selected={String(i === s.index)}
                tabindex={-1}
                data-action="mention-member"
                data-value={String(i)}
              >
                <span
                  class={"mention-avatar tone" + ((label.charCodeAt(0) || 0) % 4)}
                  style={avatarStyle}
                  aria-hidden="true"
                >
                  <span>{m.initials || initials(label)}</span>
                  {avatarUrl && (
                    <img
                      class="telegram-avatar-image"
                      src={avatarUrl}
                      alt=""
                      loading="lazy"
                      decoding="async"
                    />
                  )}
                </span>
                <span class="mention-name">{m.name || m.username}</span>
                {m.username && <small class="mention-handle">{"@" + m.username}</small>}
              </button>
            );
          },
        )}
      </div>
    );
  }
}
