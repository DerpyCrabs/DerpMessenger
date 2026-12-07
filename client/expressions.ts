import { TgsPlayer } from "./ui/TgsPlayer";
import { api, chatPath } from "./api";
import { button } from "./ui/controls";
import { rememberRocketCustomEmojis, rocketCustomEmojiUrl } from "./messages";
import { emojiEntries } from "../telegram/src/ui/composer/emojiData";
import type { Chat } from "./types";
type Asset = { id: string; emoji?: string; title?: string; mimeType?: string };
export class Expressions {
  tab = "emoji";
  source = "recent";
  pack = "";
  packs: { title: string; shortName: string; installed: boolean }[] = [];
  query = "";
  offset: number | null = null;
  assets: Asset[] = [];
  custom: string[] = [];
  busy = false;
  private revision = 0;
  constructor(
    private chat: () => Chat | undefined,
    private draw: () => void,
    private report: (e: unknown) => void,
  ) {}
  reset() {
    this.revision++;
    this.tab = "emoji";
    this.source = "recent";
    this.pack = "";
    this.packs = [];
    this.query = "";
    this.offset = null;
    this.assets = [];
    this.custom = [];
    this.busy = false;
  }
  async load(tab: string, more = false) {
    const c = this.chat();
    if (!c) return;
    const revision = ++this.revision;
    this.tab = tab;
    this.busy = true;
    if (!more) this.assets = [];
    this.draw();
    try {
      const path = "accounts/" + encodeURIComponent(c.accountId);
      if (tab === "emoji" && c.source === "Rocket.Chat") {
        const result = await api<{
          emojis: { name: string; aliases?: string[]; extension?: string }[];
        }>(path + "/emojis");
        rememberRocketCustomEmojis(c.accountId, result.emojis || []);
        if (revision === this.revision) {
          this.custom = (result.emojis || []).map((e) => ":" + e.name + ":");
        }
      } else if (tab === "stickers" && this.source === "packs") {
        if (this.pack) {
          const result = await api<{ stickers: Asset[] }>(path + "/telegram", "POST", {
            action: "sticker-pack",
            shortName: this.pack,
          });
          if (revision === this.revision) this.assets = result.stickers;
        } else {
          const result = await api<{
            packs: { title: string; shortName: string; installed: boolean }[];
          }>(path + "/telegram", "POST", {
            action: "sticker-packs",
            ...(this.query ? { query: this.query } : {}),
          });
          if (revision === this.revision) this.packs = result.packs;
        }
        this.offset = null;
      } else if (tab !== "emoji") {
        const body =
          tab === "gifs"
            ? { action: "gifs", ...(this.query ? { query: this.query } : {}) }
            : {
                action: "stickers",
                source: this.query ? "search" : this.source,
                ...(this.query ? { query: this.query } : {}),
                ...(more && this.offset != null ? { offset: this.offset } : {}),
              };
        const result = await api<{ stickers?: Asset[]; gifs?: Asset[]; nextOffset?: number }>(
          tab === "gifs" && this.query ? chatPath(c.id, "/telegram") : path + "/telegram",
          "POST",
          body,
        );
        if (revision === this.revision) {
          this.assets = [...(more ? this.assets : []), ...(result.stickers || result.gifs || [])];
          this.offset = result.nextOffset ?? null;
        }
      }
    } catch (e) {
      if (revision === this.revision) this.report(e);
    } finally {
      if (revision === this.revision) {
        this.busy = false;
        this.draw();
      }
    }
  }
  view(h: any) {
    const c = this.chat();
    if (!c) return false;
    const tabs = c.source === "Telegram" ? ["emoji", "stickers", "gifs"] : ["emoji"];
    const term = this.query.trim().toLowerCase();
    const emoji = this.tab === "emoji" ? [
      ...emojiEntries.filter(item => (item.value + " " + item.keywords).includes(term)).map(item => item.value),
      ...this.custom.filter(value => value.toLowerCase().includes(term)),
    ] : [];
    return h.div.class("picker expression-picker").attr("role", "dialog").attr("aria-label", "Expressions").children(
      tabs.length > 1 &&
        h.div
          .class("expression-tabs")
          .children(
            ...tabs.map((t) =>
              button(
                h,
                { emoji: "Emoji", stickers: "Stickers", gifs: "GIFs" }[t] || t,
                "expression-tab",
                t,
              ).attr("aria-pressed", String(t === this.tab)),
            ),
          ),
      this.tab === "stickers" &&
        h.div.class("expression-tabs").children(
          ...[
            ["recent", "Recent"],
            ["favorites", "Favorites"],
            ["packs", "Packs"],
          ].map(([v, t]) =>
            button(h, t, "expression-source", v).attr("aria-pressed", String(v === this.source)),
          ),
        ),
      this.tab === "stickers" &&
        this.source === "packs" &&
        !this.pack &&
        h.div
          .class("pack-list")
          .children(...this.packs.map((p) => button(h, p.title, "expression-pack", p.shortName))),
      this.tab === "stickers" && this.pack && button(h, "Back to packs", "expression-pack", ""),
      !this.pack &&
        h.label.children(
          h.input
            .attr("type", "search")
            .attr("name", "expression-search")
            .attr("placeholder", "Search " + this.tab)
            .attr("aria-label", "Search expressions")
            .prop("value", this.query),
        ),
      h.div.class("expression-assets").children(
        ...(this.tab === "emoji"
          ? emoji.length
            ? emoji.map((value) => {
                const customUrl =
                  c.source === "Rocket.Chat" ? rocketCustomEmojiUrl(c.accountId, value) : undefined;
                const btn = button(h, customUrl ? "" : value, "insert-emoji", value)
                  .attr("aria-label", "Insert " + value)
                  .attr("title", value);
                return customUrl
                  ? btn.children(
                      h.img
                        .class("reaction-custom-emoji")
                        .attr("src", customUrl)
                        .attr("alt", value)
                        .attr("loading", "lazy")
                        .attr("decoding", "async"),
                    )
                  : btn;
              })
            : [h.p.children("No emoji found")]
          : this.assets.map((asset) => {
              const path =
                "/api/accounts/" +
                encodeURIComponent(c.accountId) +
                "/telegram-media/" +
                encodeURIComponent(asset.id);
              const name = asset.title || asset.emoji || this.tab;
              return button(h, "", "expression-send", asset.id)
                .attr("aria-label", "Send " + name)
                .children(
                  asset.mimeType?.startsWith("video/")
                    ? h.video.attr("src", path).attr("preload", "metadata").attr("muted", "")
                    : asset.mimeType === "application/x-tgsticker"
                      ? TgsPlayer(h, { key: asset.id, props: { source: path, label: name } })
                      : h.img.attr("src", path).attr("loading", "lazy").attr("alt", name),
                );
            })),
      ),
      this.tab !== "emoji" &&
        !this.assets.length &&
        !(this.tab === "stickers" && this.source === "packs" && this.packs.length && !this.pack) &&
        h.small.children(this.busy ? "Loading…" : "No results"),
      this.offset != null && button(h, "More", "expression-more"),
    );
  }
}
