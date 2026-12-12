import { keyedContent } from "./ui/component";
import { sequence, list } from "effectweb";
import { TgsPlayer } from "./ui/TgsPlayer";
import { api, chatPath } from "./api";
import { button, icon, tool } from "./ui/controls";
import { rocketEmojiNames, rocketCustomEmojiUrl } from "./messages";
import { emojiEntries, emojiGroups } from "../telegram/src/ui/composer/emojiData";
import { ExpressionCache } from "../shared/expression-cache";
import type { Chat } from "./types";

type Asset = { id: string; emoji?: string; title?: string; mimeType?: string };
type Pack = {
  stickers: Asset[];
  title: string;
  shortName: string;
  installed: boolean;
  count?: number;
};
type IndexProgress = { total: number; indexed: number; paused: string; failed: number };
type Page = {
  index?: IndexProgress;
  stickers?: Asset[];
  gifs?: Asset[];
  packs?: Pack[];
  nextOffset?: number;
};
const groups = [
  "Smileys",
  "People",
  "Hearts",
  "Animals",
  "Nature",
  "Food",
  "Sports",
  "Travel",
  "Objects",
  "Symbols",
];
const popular = ["👍", "❤️", "😂", "🔥", "🥰", "🙏", "🎉", "👀"];
const tabs = [
  ["emoji", "Emoji", "smile"],
  ["stickers", "Stickers", "sticker"],
  ["gifs", "GIFs", "images"],
] as const;

type PickerPosition = {
  tab: string;
  category: number;
  tops: Record<string, number>;
  rail: number;
  section?: string;
  within?: number;
};

export class Expressions {
  tab = "emoji";
  private mode: "mine" | "telegram" | "packs" = "mine";
  private index?: IndexProgress;
  private get searchPacks() {
    return this.mode === "packs";
  }

  searchIn(mode: string) {
    if (mode !== "mine" && mode !== "telegram" && mode !== "packs") return;
    if (mode === this.mode) return;
    this.mode = mode;
    this.pack = "";
    return this.load("stickers");
  }
  private sections: {
    id: string;
    title: string;
    glyph?: string;
    items: Asset[];
    top: number;
    height: number;
  }[] = [];
  private scrollTop = 0;
  private active = 0;
  private viewport = 400;
  private width = 352;
  private railLeft = 0;
  // Scrolling triggers a workspace render. Advance the window in batches.
  private static readonly row = 80;
  private static readonly feedStep = 3 * Expressions.row;
  private static readonly gridStep = 160;
  // Keep recently decoded frames around for reversals. Only visible media plays.
  private static readonly mediaBuffer = 10 * Expressions.row;
  private static readonly coverStep = 44; // 41px cover + 3px gap
  private feedHeight = 0;
  pack = "";
  packs: Pack[] = [];
  query = "";
  offset: number | null = null;
  assets: Asset[] = [];
  busy = false;
  category = 0;
  private revision = 0;
  private searchRequest?: { key: string; controller: AbortController };
  private cancelSearch() {
    clearTimeout(this.timer);
    if (!this.searchRequest) return;
    this.searchRequest.controller.abort();
    this.cache.forget(this.searchRequest.key);
    this.searchRequest = undefined;
  }
  private cache = new ExpressionCache<Page>(40, 60_000);
  private timer?: ReturnType<typeof setTimeout>;
  private recent = new Map<string, string[]>();

  constructor(
    private chat: () => Chat | undefined,
    private draw: () => void,
    private report: (e: unknown) => void,
  ) {}

  get custom() {
    const c = this.chat();
    return c?.source === "Rocket.Chat" ? rocketEmojiNames(c.accountId) : [];
  }

  remember(value: string) {
    const id = this.chat()?.accountId;
    if (id)
      this.recent.set(
        id,
        [value, ...(this.recent.get(id) ?? []).filter((e) => e !== value)].slice(0, 8),
      );
  }

  private position: PickerPosition = { tab: "emoji", category: 0, tops: {}, rail: 0 };
  private storageKey = "";
  private saveTimer?: ReturnType<typeof setTimeout>;
  private restored = new WeakSet<HTMLElement>();

  flushPosition() {
    if (this.saveTimer === undefined) return;
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    try {
      localStorage.setItem(this.storageKey, JSON.stringify(this.position));
    } catch {}
  }

  private savePosition() {
    if (!this.storageKey || this.saveTimer !== undefined) return;
    this.saveTimer = setTimeout(() => this.flushPosition(), 250);
  }

  open() {
    this.reset();
    const chat = this.chat();
    if (!chat) return;
    const key = "derp:expressions:" + chat.accountId;
    if (key !== this.storageKey) {
      this.flushPosition();
      this.storageKey = key;
      this.position = { tab: "emoji", category: 0, tops: {}, rail: 0 };
      try {
        const saved = JSON.parse(localStorage.getItem(key) ?? "null");
        if (
          saved?.tops &&
          typeof saved.tops === "object" &&
          tabs.some(([tab]) => tab === saved.tab)
        )
          this.position = saved;
      } catch {}
    }
    const category = this.position.category;
    if (
      Number.isInteger(category) &&
      category >= 0 &&
      category < groups.length + Number(!!this.custom.length)
    )
      this.category = category;
    return this.load(chat.source === "Telegram" ? this.position.tab : "emoji");
  }

  selectTab(tab: string) {
    this.mode = "mine";
    this.query = this.pack = "";
    this.position.tab = tab;
    this.savePosition();
    return this.load(tab);
  }

  selectCategory(category: number) {
    this.position.category = this.category = category;
    this.scrollTop = this.savedTop();
    this.savePosition();
  }

  private get listKey() {
    return this.tab === "emoji" ? "emoji-" + this.category : this.tab;
  }

  trackScroll(el: HTMLElement) {
    if (!el.isConnected) return;
    if (el.classList.contains("sticker-rail")) {
      this.position.rail = el.scrollLeft;
      if (Math.abs(el.scrollLeft - this.railLeft) >= Expressions.coverStep * 2) {
        this.railLeft = el.scrollLeft;
        this.draw();
      }
    } else {
      const search = !!this.query.trim();
      if (el.dataset.list !== (search ? "search" : this.listKey)) return;
      if (!search && this.tab === "stickers") {
        this.scrollFeed(el);
        const section = this.sections[this.active];
        this.position.section = section?.id;
        this.position.within = el.scrollTop - (section?.top ?? 0);
      } else if (Math.abs(el.scrollTop - this.scrollTop) >= Expressions.gridStep) {
        this.scrollTop = el.scrollTop;
        this.draw();
      }
      if (search) return;
      this.position.tops[this.listKey] = el.scrollTop;
    }
    this.savePosition();
  }

  restorePosition(root: HTMLElement) {
    const el = root.querySelector<HTMLElement>(".expression-scroll");
    if (!el) return;
    if (
      el.clientHeight &&
      el.clientWidth &&
      (this.viewport !== el.clientHeight || this.width !== el.clientWidth)
    ) {
      this.viewport = el.clientHeight;
      this.width = el.clientWidth;
      this.draw();
    }
    if (this.query.trim() || this.busy || this.restored.has(el) || el.dataset.list !== this.listKey)
      return;
    this.restored.add(el);
    el.scrollTop = this.savedTop();
    if (this.tab !== "stickers") return;
    const rail = el.parentElement?.querySelector<HTMLElement>(".sticker-rail");
    if (rail && Number.isFinite(this.position.rail)) rail.scrollLeft = this.position.rail;
    this.scrollFeed(el);
  }

  private savedTop() {
    const { section, within, tops } = this.position;
    if (this.tab === "stickers" && section && typeof within === "number") {
      const match = this.sections.find((s) => s.id === section);
      if (match) return match.top + Math.max(0, Math.min(match.height - 1, within));
    }
    const top = tops[this.listKey] ?? 0;
    return Number.isFinite(top) ? Math.max(top, 0) : 0;
  }

  reset() {
    this.cancelSearch();
    this.revision++;
    this.tab = "emoji";
    this.mode = "mine";
    this.index = undefined;
    this.category = 0;
    this.pack = this.query = "";
    this.packs = [];
    this.offset = null;
    this.assets = [];
    this.sections = [];
    this.busy = false;
  }

  invalidate() {
    this.cache.clear();
  }

  search(value: string) {
    this.cancelSearch();
    this.query = value;
    this.scrollTop = 0;
    if (!value.trim()) this.mode = this.index ? "mine" : "telegram";
    this.revision++;
    if (this.tab === "emoji") return this.draw();
    if (!value.trim()) return void this.load(this.tab);
    this.busy = true;
    this.offset = null;
    this.assets = [];
    this.packs = [];
    this.draw();
    this.timer = setTimeout(() => void this.load(this.tab), 220);
  }

  private static readonly heading = 28;
  private static readonly columns = 4;

  private async loadFeed(path: string, revision: number) {
    const pages: Page[] = [];
    const render = () => {
      if (pages[2]) {
        this.index = pages[2].index;
        this.mode = this.index ? "mine" : "telegram";
      }
      // Publish only the contiguous prefix so a late response never shifts a visible pack.
      const sections = [
        { id: "recent", title: "Recent", glyph: "history", items: pages[0]?.stickers ?? [] },
        {
          id: "favorites",
          title: "Favorites",
          glyph: "heart",
          items: pages[0] ? (pages[1]?.stickers ?? []) : [],
        },
        ...(pages[0] && pages[1] ? (pages[2]?.packs ?? []) : []).map((p) => ({
          id: "pack-" + p.shortName,
          title: p.title,
          items: p.stickers,
        })),
      ];
      let top = 0;
      this.sections = sections
        .filter((s) => s.items.length)
        .map((s) => {
          const height =
            Expressions.heading + Math.ceil(s.items.length / Expressions.columns) * Expressions.row;
          const section = { ...s, top, height };
          top += height;
          return section;
        });
      this.feedHeight = top;
      // Build the saved rows on the first paint, without downloading the start of the feed.
      if (pages[0] && pages[1] && pages[2])
        this.scrollTop = Math.min(this.savedTop(), Math.max(0, top - 1));
      this.assets = this.sections.flatMap((s) => s.items);
      this.draw();
    };
    this.active = this.scrollTop = 0;
    this.railLeft = this.position.rail || 0;
    this.sections = [];
    this.feedHeight = 0;
    const bodies = [
      { action: "stickers", source: "recent" },
      { action: "stickers", source: "favorites" },
      { action: "sticker-packs" },
    ];
    const pending = bodies.map(async (body, i) => {
      const key = JSON.stringify([path, body]);
      const cached = this.cache.peek(key);
      if (cached) {
        pages[i] = cached;
        return;
      }
      this.busy = true;
      try {
        const page = await this.cache.read(key, () => api<Page>(path, "POST", body));
        if (revision !== this.revision) return;
        pages[i] = page;
        render();
      } catch (reason) {
        if (revision !== this.revision) return;
        pages[i] = {};
        render();
        this.report(reason);
      }
    });
    render();
    await Promise.all(pending);
  }

  scrollFeed(el: HTMLElement) {
    if (!this.sections.length) return;
    const top = el.scrollTop;
    const previous = this.active;
    this.active = Math.max(
      0,
      this.sections.findLastIndex((section) => section.top <= top + 1),
    );
    if (previous !== this.active) {
      const rail = el.parentElement?.querySelector(".sticker-rail");
      if (rail) {
        const left = this.active * Expressions.coverStep;
        if (left < rail.scrollLeft || left + 41 > rail.scrollLeft + rail.clientWidth) {
          rail.scrollLeft = left - (rail.clientWidth - 41) / 2;
          this.railLeft = rail.scrollLeft;
        }
      }
    }
    if (previous !== this.active || Math.abs(this.scrollTop - top) >= Expressions.feedStep) {
      this.scrollTop = top;
      this.draw();
    }
  }

  jump(el: HTMLElement, index: number) {
    const section = this.sections[index];
    if (!section) return;
    el.scrollTop = section.top;
    this.scrollFeed(el);
  }

  async load(tab: string, more = false) {
    const c = this.chat();
    if (!c || (more && (this.busy || this.offset == null))) return;
    this.cancelSearch();
    const revision = ++this.revision;
    this.tab = tab;
    if (!more) this.scrollTop = this.query.trim() ? 0 : this.savedTop();
    const offset = more ? this.offset : null;
    this.offset = null;
    if (!more) this.assets = [];
    this.busy = false;
    if (tab === "emoji") return this.draw();

    const query = this.query.trim();
    const path =
      tab === "gifs" && query
        ? chatPath(c.id, "/telegram")
        : "accounts/" + encodeURIComponent(c.accountId) + "/telegram";
    if (tab === "stickers" && !query) {
      try {
        await this.loadFeed(path, revision);
      } finally {
        if (revision === this.revision) {
          this.busy = false;
          this.draw();
        }
      }
      return;
    }
    const body =
      tab === "gifs"
        ? { action: "gifs", query: query || undefined }
        : this.mode === "mine"
          ? { action: "local-stickers", query }
          : this.searchPacks
            ? this.pack
              ? { action: "sticker-pack", shortName: this.pack }
              : { action: "sticker-packs", query: query || undefined }
            : {
                action: "stickers",
                source: "search",
                query: query || undefined,
                offset: offset ?? undefined,
              };
    const key = JSON.stringify([path, body]);
    try {
      let page = this.cache.peek(key);
      if (!page) {
        this.busy = true;
        if (!this.pack) this.packs = [];
        this.draw();
        const controller = query ? new AbortController() : undefined;
        if (controller) this.searchRequest = { key, controller };
        page = await this.cache.read(key, () => api<Page>(path, "POST", body, controller?.signal));
      }
      if (revision !== this.revision) return;
      if (body.action === "local-stickers") {
        this.index = page.index;
        // The background index grows while the picker is open.
        if (!page.index || page.index.paused || page.index.indexed < page.index.total)
          this.cache.forget(key);
      }
      if (page.packs) this.packs = page.packs;
      const items = page.stickers ?? page.gifs ?? [];
      this.assets = more ? [...this.assets, ...items] : items;
      this.offset = page.nextOffset ?? null;
    } catch (e) {
      if (revision === this.revision) {
        this.offset = offset;
        this.report(e);
      }
    } finally {
      if (revision === this.revision) {
        this.busy = false;
        this.searchRequest = undefined;
        this.draw();
      }
    }
  }

  view() {
    const c = this.chat();
    if (!c) return false;
    const term = this.query.trim().toLowerCase();
    const emoji = this.tab === "emoji";
    const stickers = this.tab === "stickers";
    const feed = stickers && !term;
    const packs = stickers && !!term && this.searchPacks;
    const mine = stickers && this.mode === "mine";
    const index = this.index;
    const custom = emoji ? this.custom : [];
    const recent = this.recent.get(c.accountId) ?? [];
    const emojis = !emoji
      ? []
      : term
        ? [
            ...emojiEntries
              .filter((item) => (item.value + " " + item.keywords).includes(term))
              .map((item) => item.value),
            ...custom.filter((value) => value.toLowerCase().includes(term)),
          ]
        : this.category === groups.length
          ? custom
          : (emojiGroups[this.category] ?? []);
    // Keep the full scroll extent without mounting offscreen media or their observers.
    const grid = <T,>(
      name: string,
      values: T[],
      cols: number,
      render: (item: T) => ReturnType<typeof button>,
    ) => {
      const gap = name === "expression-emojis" ? 2 : 5;
      const cellWidth = (this.width - (cols - 1) * gap) / cols;
      const height =
        name === "expression-emojis"
          ? 39
          : name === "expression-assets gifs"
            ? cellWidth / 1.55
            : cellWidth;
      const stride = height + gap;
      const rows = Math.ceil(values.length / cols);
      const buffer = name === "expression-emojis" ? Expressions.gridStep : Expressions.mediaBuffer;
      // Allow for the popular emoji row, headings and pending scroll events.
      const first = Math.min(
        Math.max(0, rows - Math.ceil(this.viewport / stride) - 1),
        Math.max(0, Math.floor((this.scrollTop - buffer - 110) / stride)),
      );
      const last = Math.min(rows, Math.ceil((this.scrollTop + this.viewport + buffer) / stride));
      return (
        <div
          class={name}
          style={{
            gridAutoRows: height + "px",
            paddingTop: first * stride + "px",
            paddingBottom: (rows - last) * stride + "px",
          }}
        >
          {list(sequence(values.slice(first * cols, last * cols)), render)}
        </div>
      );
    };
    const emojiGrid = (values: string[]) =>
      grid("expression-emojis", values, 8, (value) => {
        const url =
          c.source === "Rocket.Chat" ? rocketCustomEmojiUrl(c.accountId, value) : undefined;
        return (
          <button
            type="button"
            data-action="insert-emoji"
            data-value={value}
            aria-label={"Insert " + value}
            title={value}
          >
            {url ? (
              <img
                class="reaction-custom-emoji"
                src={url}
                alt={value}
                loading="lazy"
                decoding="async"
              />
            ) : (
              value
            )}
          </button>
        );
      });
    const section = (name: string) => <div class="expression-heading">{name}</div>;
    const title = emoji
      ? "emoji"
      : packs
        ? "packs"
        : mine
          ? "my stickers"
          : stickers
            ? "stickers"
            : "GIFs";
    const empty = packs && !this.pack ? !this.packs.length : !this.assets.length;
    const preview = (asset: Asset, name: string) => {
      const path =
        "/api/accounts/" +
        encodeURIComponent(c.accountId) +
        "/telegram-media/" +
        encodeURIComponent(asset.id);
      const source = typeof IntersectionObserver === "undefined" ? "src" : "data-preview";
      return asset.mimeType?.startsWith("video/") ? (
        keyedContent(
          path,
          <video
            {...{ [source]: path }}
            preload={typeof IntersectionObserver === "undefined" ? "metadata" : "none"}
            muted={true}
            playsinline={true}
            loop={true}
          />,
        )
      ) : asset.mimeType === "application/x-tgsticker" ? (
        <TgsPlayer data={{ source: path, label: name }} />
      ) : (
        keyedContent(
          path,
          <img {...{ [source]: path }} loading="lazy" decoding="async" alt={name} />,
        )
      );
    };
    const send = (asset: Asset) => {
      const name = asset.title || asset.emoji || this.tab;
      return keyedContent(
        asset.id,
        <button
          type="button"
          data-action="expression-send"
          data-value={asset.id}
          aria-label={"Send " + name}
          title={name}
        >
          {preview(asset, name)}
        </button>,
      );
    };
    const { row, columns, heading } = Expressions;
    const start = this.scrollTop - Expressions.mediaBuffer;
    const end = this.scrollTop + this.viewport + Expressions.mediaBuffer;
    const step = Expressions.coverStep;
    const coverCount = Math.ceil(this.width / step) + 20;
    const firstCover = Math.max(
      0,
      Math.min(this.sections.length - coverCount, Math.floor(this.railLeft / step) - 10),
    );
    return (
      <div class="picker expression-picker" role="dialog" aria-label="Expressions">
        {c.source === "Telegram" && (
          <div class="expression-tabs">
            {list(
              tabs,
              ([id]) => id,
              ([key, label, glyph]) => (
                <button
                  type="button"
                  data-action="expression-tab"
                  data-value={key}
                  aria-pressed={String(key === this.tab)}
                >
                  {icon(glyph)}
                  {label}
                </button>
              ),
            )}
          </div>
        )}
        {packs && this.pack ? (
          <button type="button" data-action="expression-pack" data-value="" class="pack-back">
            {icon("arrow-left")}
            {this.packs.find((p) => p.shortName === this.pack)?.title || "Back to packs"}
          </button>
        ) : (
          <div class="expression-search">
            {icon("search")}
            <input
              type="search"
              name="expression-search"
              placeholder={"Search " + title}
              aria-label="Search expressions"
              value={this.query}
            />
            {!!this.query && tool("x", "Clear search", "expression-clear")}
          </div>
        )}
        {stickers && !!term && !this.pack && (
          <div class="expression-modes">
            {list(
              (
                [
                  ["mine", "Mine"],
                  ["telegram", "Telegram"],
                  ["packs", "Packs"],
                ] as const
              ).filter(([key]) => key !== "mine" || index || mine),
              ([id]) => id,
              ([key, label]) => (
                <button
                  type="button"
                  data-action="expression-search-mode"
                  data-value={key}
                  aria-pressed={String(this.mode === key)}
                  title={
                    key === "mine" ? "Search locally in installed packs" : "Search on Telegram"
                  }
                >
                  {label}
                </button>
              ),
            )}
          </div>
        )}
        {feed && this.sections.length > 0 && (
          <div class="expression-assets sticker-rail">
            <div
              class="sticker-covers"
              style={{
                width: this.sections.length * step - 3 + "px",
                paddingLeft: firstCover * step + "px",
              }}
            >
              {list(
                this.sections.slice(firstCover, firstCover + coverCount),
                (s) => s.top,
                (s, offset) => {
                  const i = firstCover + offset;
                  return (
                    <button
                      type="button"
                      data-action="expression-jump"
                      data-value={String(i)}
                      aria-label={s.title}
                      title={s.title}
                      aria-pressed={String(this.active === i)}
                    >
                      {s.glyph ? icon(s.glyph) : preview(s.items[0]!, s.title)}
                    </button>
                  );
                },
              )}
            </div>
          </div>
        )}
        {keyedContent(
          JSON.stringify([this.tab, this.mode, this.pack, this.category, term]),
          <div
            data-list={term ? "search" : this.listKey}
            class={"expression-scroll" + (feed ? " sticker-feed" : "")}
            aria-busy={String(this.busy)}
          >
            {feed && this.sections.length > 0 && (
              <div
                class="sticker-track"
                style={{
                  height: this.feedHeight + "px",
                  minHeight: "calc(100% + " + this.sections.at(-1)!.top + "px)",
                }}
              >
                {this.sections.flatMap((s) => {
                  if (s.top + s.height < start || s.top > end) return [];
                  const first = Math.max(0, Math.floor((start - s.top - heading) / row));
                  const last = Math.max(0, Math.ceil((end - s.top - heading) / row));
                  return [
                    keyedContent(
                      String(s.top),
                      <div
                        class="sticker-section"
                        style={{ top: s.top + "px", height: s.height + "px" }}
                      >
                        <div class="expression-heading" style={{ height: heading + "px" }}>
                          {s.title}
                        </div>
                        <div
                          class="expression-assets"
                          style={{ marginTop: first * row + "px", gridAutoRows: row + "px" }}
                        >
                          {list(
                            s.items.slice(first * columns, last * columns),
                            (asset) => asset.id,
                            send,
                          )}
                        </div>
                      </div>,
                    ),
                  ];
                })}
              </div>
            )}
            {emoji && !term && this.category === 0 && section(recent.length ? "Recent" : "Popular")}
            {emoji && !term && this.category === 0 && emojiGrid(recent.length ? recent : popular)}
            {emoji && section(term ? "Search results" : (groups[this.category] ?? "Custom emoji"))}
            {emoji && (emojis.length ? emojiGrid(emojis) : <p>No emoji found</p>)}
            {mine &&
              !!term &&
              index &&
              (index.paused || index.indexed < index.total) &&
              section(
                (index.paused ? "Paused · " + index.paused : "Indexing") +
                  " · " +
                  index.indexed.toLocaleString() +
                  " / " +
                  index.total.toLocaleString(),
              )}
            {mine && !!term && !index && !this.busy && section("Local index unavailable")}
            {packs &&
              !this.pack &&
              grid("pack-list expression-assets", this.packs, 3, (p) =>
                keyedContent(
                  p.shortName,
                  <button type="button" data-action="expression-pack" data-value={p.shortName}>
                    {p.stickers[0] ? preview(p.stickers[0], p.title) : icon("sticker")}
                    <span>{p.title}</span>
                  </button>,
                ),
              )}
            {!emoji &&
              !feed &&
              !(packs && !this.pack) &&
              grid("expression-assets " + this.tab, this.assets, stickers ? 4 : 2, send)}
            {feed && this.busy && !empty && <p role="status">{"Loading…"}</p>}
            {!emoji && empty && (
              <p role="status">{this.busy ? "Loading…" : "No " + title + " found"}</p>
            )}
            {this.offset != null && button("More", "expression-more")}
          </div>,
        )}
        {emoji && !term && (
          <div class="expression-categories">
            {list([...groups, ...(custom.length ? ["Custom emoji"] : [])], (name, i) => (
              <button
                type="button"
                data-action="expression-category"
                data-value={String(i)}
                aria-label={name}
                title={name}
                aria-pressed={String(this.category === i)}
              >
                {emojiGroups[i]?.[0] ?? "✦"}
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }
}
