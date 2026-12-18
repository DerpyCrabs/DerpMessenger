import { describe, expect, it } from "vitest";
import {
  AUTO_OLDER_THRESHOLD_PX,
  adjustScrollAnchorForUserScroll,
  captureScrollAnchor,
  compensateAboveViewportResize,
  restoreScrollAnchor,
  shouldLoadOlderTimeline,
  type ScrollAnchor,
} from "./scroll-anchor";
import { createTimelinePinController } from "./browser-host";

type MockItem = {
  id?: string;
  height: number;
  tag?: string;
};

/**
 * Lightweight, deterministic DOM-geometry harness for a scrollable timeline.
 * Each item's bounding rect is computed live from its cumulative Y offset minus scrollTop,
 * matching real browser layout math without needing jsdom/happy-dom.
 */
function createVirtualTimeline(initialItems: MockItem[], initialClientHeight = 500) {
  let items = initialItems.map((it) => ({ ...it }));
  let clientHeight = initialClientHeight;
  let scrollTop = 0;
  let connected = true;
  const listeners = new Map<string, Set<(event: Event) => void>>();

  const contentHeight = () => items.reduce((sum, it) => sum + it.height, 0);
  const topOffsetOf = (index: number) => {
    let y = 0;
    for (let i = 0; i < index; i++) y += items[i]!.height;
    return y;
  };
  const clampScroll = () => {
    const max = Math.max(0, contentHeight() - clientHeight);
    scrollTop = Math.max(0, Math.min(max, scrollTop));
  };

  const makeRow = (index: number): HTMLElement => {
    const item = items[index]!;
    return {
      tagName: (item.tag ?? "ARTICLE").toUpperCase(),
      dataset: item.id ? { message: item.id } : {},
      getBoundingClientRect: () => {
        const top = topOffsetOf(index) - scrollTop;
        return {
          top,
          bottom: top + item.height,
          left: 0,
          right: 600,
          width: 600,
          height: item.height,
          x: 0,
          y: top,
          toJSON: () => ({}),
        } as DOMRect;
      },
    } as unknown as HTMLElement;
  };

  const container = {
    get isConnected() {
      return connected;
    },
    get clientHeight() {
      return clientHeight;
    },
    get scrollHeight() {
      return contentHeight();
    },
    get scrollTop() {
      return scrollTop;
    },
    set scrollTop(value: number) {
      const max = Math.max(0, contentHeight() - clientHeight);
      scrollTop = Math.max(0, Math.min(max, value));
    },
    getBoundingClientRect: () =>
      ({
        top: 0,
        bottom: clientHeight,
        left: 0,
        right: 600,
        width: 600,
        height: clientHeight,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect,
    querySelectorAll: (selector: string) => {
      if (selector !== "[data-message]") return [];
      const out: HTMLElement[] = [];
      for (let i = 0; i < items.length; i++) {
        if (items[i]!.id) out.push(makeRow(i));
      }
      return out;
    },
    querySelector: (selector: string) => {
      const match = /^\[data-message="(.+)"\]$/.exec(selector);
      if (!match) return null;
      const targetId = match[1]!.replace(/\\(.)/g, "$1");
      const idx = items.findIndex((it) => it.id === targetId);
      return idx >= 0 ? makeRow(idx) : null;
    },
    addEventListener: (type: string, fn: (event: Event) => void) => {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(fn);
    },
    removeEventListener: (type: string, fn: (event: Event) => void) => {
      listeners.get(type)?.delete(fn);
    },
  } as unknown as HTMLElement;

  return {
    container,
    get items() {
      return items;
    },
    setClientHeight(next: number) {
      clientHeight = next;
      clampScroll();
    },
    setItems(next: MockItem[]) {
      items = next.map((it) => ({ ...it }));
      clampScroll();
    },
    prepend(older: MockItem[]) {
      items = [...older.map((it) => ({ ...it })), ...items];
    },
    append(newer: MockItem[]) {
      items = [...items, ...newer.map((it) => ({ ...it }))];
    },
    setDisconnected() {
      connected = false;
    },
    visualTopOf(id: string): number {
      const idx = items.findIndex((it) => it.id === id);
      if (idx < 0) throw new Error(`Missing message ${id}`);
      return topOffsetOf(idx) - scrollTop;
    },
    visualBottomOf(id: string): number {
      const idx = items.findIndex((it) => it.id === id);
      if (idx < 0) throw new Error(`Missing message ${id}`);
      return topOffsetOf(idx) + items[idx]!.height - scrollTop;
    },
    visibleMessageIds(): string[] {
      const out: string[] = [];
      for (let i = 0; i < items.length; i++) {
        const it = items[i]!;
        if (!it.id) continue;
        const top = topOffsetOf(i) - scrollTop;
        const bottom = top + it.height;
        if (bottom > 1 && top < clientHeight - 1) out.push(it.id);
      }
      return out;
    },
    rowAt(index: number) {
      return makeRow(index);
    },
    dispatchLoad(target: HTMLElement) {
      const event = { target } as unknown as Event;
      for (const fn of listeners.get("load") ?? []) fn(event);
    },
    dispatchLoadedMetadata(target: HTMLElement) {
      const event = { target } as unknown as Event;
      for (const fn of listeners.get("loadedmetadata") ?? []) fn(event);
    },
  };
}

function makeMessages(start: number, count: number, height = 60): MockItem[] {
  return Array.from({ length: count }, (_, i) => ({ id: `m${start + i}`, height }));
}

function createMulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("timeline scroll stability and anchoring", () => {
  it("keeps the topmost visible message pixel-locked when fast scrolling hits scrollTop=0 during older load", () => {
    // Top button (40px) + 30 messages (1800px) = 1840px total
    const tl = createVirtualTimeline([{ height: 40 }, ...makeMessages(51, 30, 60)], 500);

    // User scrolls rapidly past threshold (300px) all the way to the ceiling (scrollTop=0)
    // while the network request for older messages is still in flight.
    tl.container.scrollTop = 300;
    tl.container.scrollTop = 0;

    // Right before DOM update commits 50 older messages, capture the live anchor:
    const anchor = captureScrollAnchor(tl.container, "chat-1");
    expect(anchor?.messageId).toBe("m51");
    const visualBefore = tl.visualTopOf("m51");
    expect(visualBefore).toBe(40); // right below the 40px "Loading…" header

    // Commit 50 prepended older messages (50 * 60 = 3000px) below the header:
    tl.setItems([{ height: 40 }, ...makeMessages(1, 50, 60), ...makeMessages(51, 30, 60)]);

    const applied = restoreScrollAnchor(anchor, "chat-1");
    expect(applied).toBe(3000);
    expect(tl.container.scrollTop).toBe(3000);
    // m51 stays at the exact same pixel (40px) — zero jump back down to 300px!
    expect(tl.visualTopOf("m51")).toBe(visualBefore);
  });

  it("anchors to live mid-fetch scroll position instead of stale trigger position", () => {
    const tl = createVirtualTimeline([{ height: 40 }, ...makeMessages(51, 30, 60)], 500);
    // Trigger happened at 320px, user kept scrolling up to 110px during fetch
    tl.container.scrollTop = 320;
    tl.container.scrollTop = 110;

    const anchor = captureScrollAnchor(tl.container, "chat-1");
    expect(anchor?.messageId).toBe("m52"); // m51 is [40..100], m52 is [100..160] -> visible at 110!
    const visualBefore = tl.visualTopOf("m52");

    // Prepend 25 older messages of varying heights (total 1750px)
    const older = makeMessages(26, 25, 70);
    tl.setItems([{ height: 40 }, ...older, ...makeMessages(51, 30, 60)]);

    restoreScrollAnchor(anchor, "chat-1");
    expect(tl.visualTopOf("m52")).toBe(visualBefore);
    expect(tl.container.scrollTop).toBe(110 + 1750);
  });

  it("prevents vertical jump when the 'Earlier messages' button disappears upon reaching oldest history", () => {
    const tl = createVirtualTimeline([{ height: 40 }, ...makeMessages(11, 25, 60)], 500);
    tl.container.scrollTop = 0;

    const anchor = captureScrollAnchor(tl.container, "chat-1");
    expect(anchor?.messageId).toBe("m11");
    const visualBefore = tl.visualTopOf("m11"); // 40px

    // Prepend final 10 oldest messages AND remove the 40px "Earlier messages" button (cursor === null)
    tl.setItems([...makeMessages(1, 10, 60), ...makeMessages(11, 25, 60)]);

    restoreScrollAnchor(anchor, "chat-1");
    // 10 * 60 = 600px added, 40px header removed => net +560px so m11 stays at 40px!
    expect(tl.container.scrollTop).toBe(560);
    expect(tl.visualTopOf("m11")).toBe(visualBefore);
  });

  it("keeps reading position completely stationary when live messages append at bottom while scrolled up", () => {
    const tl = createVirtualTimeline(makeMessages(1, 30, 60), 500);
    tl.container.scrollTop = 420;

    const anchor = captureScrollAnchor(tl.container, "chat-1");
    const visualBefore = tl.visualTopOf(anchor!.messageId!);

    tl.append(makeMessages(31, 5, 60));
    const applied = restoreScrollAnchor(anchor, "chat-1");

    expect(applied).toBe(0);
    expect(tl.container.scrollTop).toBe(420);
    expect(tl.visualTopOf(anchor!.messageId!)).toBe(visualBefore);
  });

  it("compensates smoothly when a message above the viewport expands or shrinks", () => {
    const tl = createVirtualTimeline(makeMessages(1, 30, 60), 500);
    tl.container.scrollTop = 600; // viewing m11..m19

    const anchor = captureScrollAnchor(tl.container, "chat-1");
    expect(anchor?.messageId).toBe("m11");
    const visualBefore = tl.visualTopOf("m11");

    // m3 above the viewport is edited and grows by +90px
    const updated = makeMessages(1, 30, 60);
    updated[2]!.height = 150;
    tl.setItems(updated);

    const applied = restoreScrollAnchor(anchor, "chat-1");
    expect(applied).toBe(90);
    expect(tl.container.scrollTop).toBe(690);
    expect(tl.visualTopOf("m11")).toBe(visualBefore);
  });

  it("falls back to scrollHeight delta when the anchored message itself was deleted", () => {
    const tl = createVirtualTimeline(makeMessages(1, 25, 60), 500);
    tl.container.scrollTop = 300; // m6 is anchored

    const anchor = captureScrollAnchor(tl.container, "chat-1");
    expect(anchor?.messageId).toBe("m6");

    // Prepend 5 messages (+300px) and remove m6 (-60px) => net +240px
    tl.setItems([...makeMessages(100, 5, 60), ...makeMessages(1, 25, 60).filter((m) => m.id !== "m6")]);

    const applied = restoreScrollAnchor(anchor, "chat-1");
    expect(applied).toBe(240);
    expect(tl.container.scrollTop).toBe(540);
  });

  it("never applies a stale anchor after switching to another chat or detaching", () => {
    const tl = createVirtualTimeline(makeMessages(1, 25, 60), 500);
    tl.container.scrollTop = 200;
    const anchor = captureScrollAnchor(tl.container, "chat-A");

    tl.prepend(makeMessages(100, 10, 60));
    expect(restoreScrollAnchor(anchor, "chat-B")).toBe(0);
    expect(tl.container.scrollTop).toBe(200);

    tl.setDisconnected();
    expect(restoreScrollAnchor(anchor, "chat-A")).toBe(0);
  });

  it("compensates scrollTop when an off-screen image above the viewport grows after loading, but ignores below-viewport loads", () => {
    const tl = createVirtualTimeline(makeMessages(1, 30, 60), 500);
    tl.container.scrollTop = 600; // m1..m10 are above viewport top (0)

    const prevHeight = tl.container.scrollHeight;
    // Simulate m2 (above viewport) image decoding and growing from 60px to 280px (+220px)
    const grown = makeMessages(1, 30, 60);
    grown[1]!.height = 280;
    tl.setItems(grown);

    const deltaAbove = compensateAboveViewportResize(tl.container, tl.rowAt(1), prevHeight);
    expect(deltaAbove).toBe(220);
    expect(tl.container.scrollTop).toBe(820);

    // Now simulate m15 (inside/below viewport top) growing by +100px -> scrollTop must NOT jump
    const prevHeight2 = tl.container.scrollHeight;
    grown[14]!.height = 160;
    tl.setItems(grown);
    const deltaBelow = compensateAboveViewportResize(tl.container, tl.rowAt(14), prevHeight2);
    expect(deltaBelow).toBe(0);
    expect(tl.container.scrollTop).toBe(820);
  });

  it("gates automatic older-history loading cleanly without double-fetching or firing at bottom", () => {
    const base = {
      scrollTop: AUTO_OLDER_THRESHOLD_PX,
      scrollHeight: 2000,
      clientHeight: 500,
      atBottom: false,
      hasCursor: true,
      loading: false,
      suppressedCursor: "",
      activeCursorKey: "chat-1:c1",
    };

    expect(shouldLoadOlderTimeline(base)).toBe(true);
    expect(shouldLoadOlderTimeline({ ...base, scrollTop: 0 })).toBe(true);
    expect(shouldLoadOlderTimeline({ ...base, scrollTop: AUTO_OLDER_THRESHOLD_PX + 1 })).toBe(false);
    expect(shouldLoadOlderTimeline({ ...base, loading: true })).toBe(false);
    expect(shouldLoadOlderTimeline({ ...base, atBottom: true })).toBe(false);
    expect(shouldLoadOlderTimeline({ ...base, hasCursor: false })).toBe(false);
    expect(shouldLoadOlderTimeline({ ...base, scrollHeight: 550 })).toBe(false);
    expect(shouldLoadOlderTimeline({ ...base, suppressedCursor: "chat-1:c1" })).toBe(false);
    expect(shouldLoadOlderTimeline({ ...base, suppressedCursor: "chat-1:c0" })).toBe(true);
  });

  it("does not restore the old reading position over a search jump during render", () => {
    const tl = createVirtualTimeline(makeMessages(1, 150), 500);
    tl.container.scrollTop = 3000;
    const pending = captureScrollAnchor(tl.container, "chat");
    tl.container.scrollTop = 6650;
    expect(restoreScrollAnchor(pending, "chat")).toBe(0);
    expect(tl.container.scrollTop).toBe(6650);
  });

  it("keeps a search jump when an image loads before the scroll event", () => {
    const tl = createVirtualTimeline(makeMessages(1, 30), 500);
    let nearEnd = true;
    const pin = createTimelinePinController((value) => { nearEnd = value; });
    pin.sync(tl.container, { chatId: "chat", anchored: false, nearEnd });
    tl.container.scrollTop = 320;
    tl.dispatchLoad({ tagName: "IMG" } as HTMLElement);
    expect(tl.container.scrollTop).toBe(320);
    expect(nearEnd).toBe(false);
    pin.disconnect();
  });

  it("preserves wheel movement during a prepend and subsequent media load before scroll fires", () => {
    const tl = createVirtualTimeline(makeMessages(51, 30), 500);
    const pin = createTimelinePinController(() => {});
    const opts = { chatId: "chat", anchored: false, nearEnd: false };
    tl.container.scrollTop = 310;
    pin.sync(tl.container, opts);
    tl.container.scrollTop -= 80;
    const before = tl.visualTopOf("m56");
    tl.prepend(makeMessages(1, 50));
    pin.sync(tl.container, opts);
    expect(tl.visualTopOf("m56")).toBe(before);
    tl.container.scrollTop -= 60;
    tl.dispatchLoad({ tagName: "IMG" } as HTMLElement);
    expect(tl.visualTopOf("m56")).toBe(before + 60);
    pin.disconnect();
  });

  it("createTimelinePinController pins to bottom when nearEnd, unlocks on scroll-up, and compensates off-screen media loads", () => {
    const tl = createVirtualTimeline(makeMessages(1, 30, 60), 500);
    let nearEnd = true;
    const pin = createTimelinePinController((atBottom) => {
      nearEnd = atBottom;
    });

    // Initial sync pins to bottom (1800 - 500 = 1300)
    pin.sync(tl.container, { chatId: "chat-1", anchored: false, nearEnd });
    expect(tl.container.scrollTop).toBe(1300);

    // Appending a new message while nearEnd keeps pinned at new bottom
    tl.append([{ id: "m31", height: 80 }]);
    pin.sync(tl.container, { chatId: "chat-1", anchored: false, nearEnd });
    expect(tl.container.scrollTop).toBe(1380);

    // User scrolls up to read older history
    tl.container.scrollTop = 600;
    const atBottom = pin.noteScroll(tl.container, { anchored: false, nearEnd });
    expect(atBottom).toBe(false);
    expect(nearEnd).toBe(false);

    // An image above the viewport (m2) finishes loading and grows by +150px
    const grown = tl.items.map((it) => ({ ...it }));
    grown[1]!.height = 210;
    grown[1]!.tag = "IMG";
    tl.setItems(grown);
    tl.dispatchLoad(tl.rowAt(1));

    // Must NOT yank back to bottom, and must compensate by +150px so visible rows don't jump
    expect(nearEnd).toBe(false);
    expect(tl.container.scrollTop).toBe(750);

    pin.disconnect();
  });

  it("preserves user scroll momentum when user scrolls between draw() and async DOM prepend commit", () => {
    const tl = createVirtualTimeline([{ height: 40 }, ...makeMessages(51, 30, 60)], 500);
    tl.container.scrollTop = 260;

    // draw() captures anchor before async DOM commit
    let pending = captureScrollAnchor(tl.container, "chat-1");
    const m56Before = tl.visualTopOf("m56");

    // User keeps wheel-scrolling UP (-140px) BEFORE EffectWeb patches the DOM!
    tl.container.scrollTop = 120;
    const userDelta = 120 - 260; // -140
    pending = adjustScrollAnchorForUserScroll(pending, tl.container.scrollTop);

    // Now DOM commits 40 prepended older messages (+2400px)
    tl.setItems([{ height: 40 }, ...makeMessages(11, 40, 60), ...makeMessages(51, 30, 60)]);
    restoreScrollAnchor(pending, "chat-1");

    // Existing element moved ONLY by -userDelta (+140px), zero jump!
    expect(tl.visualTopOf("m56")).toBe(m56Before - userDelta);
    expect(tl.container.scrollTop).toBe(120 + 2400);
  });

  it("keeps visible messages stationary when rows[0] shrinks from author-group merge on prepend", () => {
    // m51 is rows[0] with author header (88px tall); m52..m80 are 60px each
    const initial: MockItem[] = [
      { height: 40 },
      { id: "m51", height: 88 },
      ...makeMessages(52, 29, 60),
    ];
    const tl = createVirtualTimeline(initial, 500);
    tl.container.scrollTop = 0; // m51 at 40..128, m52 at 128..188

    const anchor = captureScrollAnchor(tl.container, "chat-1");
    expect(anchor?.messageId).toBe("m51");
    const m52Before = tl.visualTopOf("m52");
    const m51BottomBefore = tl.visualBottomOf("m51");

    // Older messages prepend AND m51 merges with m50 (same author), collapsing its header (-28px -> 60px)!
    const next: MockItem[] = [
      { height: 40 },
      ...makeMessages(1, 50, 60), // +3000px
      { id: "m51", height: 60 }, // -28px at top
      ...makeMessages(52, 29, 60),
    ];
    tl.setItems(next);
    restoreScrollAnchor(anchor, "chat-1");

    // m52 and everything below stay at the EXACT same pixel; m51's bottom stays aligned too!
    expect(tl.visualTopOf("m52")).toBe(m52Before);
    expect(tl.visualBottomOf("m51")).toBe(m51BottomBefore);
    expect(tl.container.scrollTop).toBe(3000 - 28);
  });

  it("compensates video loadedmetadata and straddling-top media resizes without jumping below rows", () => {
    const tl = createVirtualTimeline(makeMessages(1, 30, 80), 500);
    let nearEnd = true;
    const pin = createTimelinePinController((atBottom) => {
      nearEnd = atBottom;
    });
    pin.sync(tl.container, { chatId: "chat-1", anchored: false, nearEnd });

    // User scrolls up so m10 straddles the top edge: m10 is [720..800], scrollTop = 750 -> top=-30, bottom=+50
    tl.container.scrollTop = 750;
    pin.noteScroll(tl.container, { anchored: false, nearEnd });
    expect(nearEnd).toBe(false);

    const m11Before = tl.visualTopOf("m11");
    expect(m11Before).toBe(50);

    // m10's <video> fires loadedmetadata and grows from 80px to 260px (+180px) while straddling top edge
    const grown = tl.items.map((it) => ({ ...it }));
    grown[9]!.height = 260;
    grown[9]!.tag = "VIDEO";
    tl.setItems(grown);
    tl.dispatchLoadedMetadata(tl.rowAt(9));

    // m11 (fully visible below) must NOT jump down!
    expect(tl.visualTopOf("m11")).toBe(m11Before);
    expect(tl.container.scrollTop).toBe(750 + 180);

    // Now an in-viewport message (m12, fully inside viewport) grows by +100px: m11 must NOT jump up!
    const grownInView = tl.items.map((it) => ({ ...it }));
    grownInView[11]!.height = 180;
    grownInView[11]!.tag = "IMG";
    tl.setItems(grownInView);
    tl.dispatchLoad(tl.rowAt(11));

    expect(tl.visualTopOf("m11")).toBe(m11Before);
    expect(tl.container.scrollTop).toBe(750 + 180);

    pin.disconnect();
  });

  it("never yanks the user back to bottom when scrolling up on the same tick scrollHeight increases", () => {
    const tl = createVirtualTimeline(makeMessages(1, 30, 60), 500);
    let nearEnd = true;
    const pin = createTimelinePinController((atBottom) => {
      nearEnd = atBottom;
    });
    pin.sync(tl.container, { chatId: "chat-1", anchored: false, nearEnd });
    expect(tl.container.scrollTop).toBe(1300);

    // Same tick: new message appends (+80px -> scrollHeight 1880) AND user scrolls UP from 1300 to 1180
    tl.append([{ id: "m31", height: 80 }]);
    tl.container.scrollTop = 1180;
    const atBottom = pin.noteScroll(tl.container, { anchored: false, nearEnd });

    expect(atBottom).toBe(false);
    expect(nearEnd).toBe(false);
    expect(tl.container.scrollTop).toBe(1180);

    pin.disconnect();
  });

  it("skips nested album tiles when selecting anchor candidates so album merges stay stable", () => {
    const tl = createVirtualTimeline(
      [
        { height: 40 },
        { id: "a102", height: 220 },
        { id: "m104", height: 64 },
        { id: "m105", height: 64 },
        ...makeMessages(106, 6, 64),
      ],
      500,
    );
    // Inject a nested album tile inside a102 via custom querySelectorAll
    const origAll = tl.container.querySelectorAll.bind(tl.container);
    const fakeTile = {
      tagName: "DIV",
      dataset: { message: "a103" },
      parentElement: { closest: (sel: string) => (sel === "[data-message]" ? {} : null) },
      getBoundingClientRect: () => ({ top: 150, bottom: 260, height: 110 }) as DOMRect,
    } as unknown as HTMLElement;
    (tl.container as unknown as { querySelectorAll: (s: string) => HTMLElement[] }).querySelectorAll = (
      sel: string,
    ) => {
      const base = Array.from(origAll(sel)) as HTMLElement[];
      if (sel === "[data-message]") base.splice(1, 0, fakeTile);
      return base;
    };

    tl.container.scrollTop = 0;
    const anchor = captureScrollAnchor(tl.container, "chat-1");
    expect(anchor?.candidates.map((c) => c.messageId)).toEqual(["a102", "m104", "m105", "m106"]);
  });

  it("fuzz: existing visible elements move ONLY with user scroll across 250 randomized sessions", () => {
    const SESSIONS = 250;
    const STEPS_PER_SESSION = 50;

    for (let seed = 1; seed <= SESSIONS; seed++) {
      const rand = createMulberry32(seed * 7919 + 17);
      const randInt = (min: number, max: number) => min + Math.floor(rand() * (max - min + 1));

      let oldestId = 1000;
      let newestId = 1049;
      let hasHeader = true;

      const makeRow = (idNum: number): MockItem => ({
        id: `m${idNum}`,
        height: randInt(44, 240),
      });

      const initialItems: MockItem[] = [
        ...(hasHeader ? [{ height: 40 }] : []),
        ...Array.from({ length: newestId - oldestId + 1 }, (_, i) => makeRow(oldestId + i)),
      ];
      const tl = createVirtualTimeline(initialItems, randInt(420, 760));
      let nearEnd = true;
      const pin = createTimelinePinController((atBottom) => {
        nearEnd = atBottom;
      });
      pin.sync(tl.container, { chatId: "fuzz", anchored: false, nearEnd });

      // Start scrolled up into history so the user-scroll-only invariant is active
      const startScroll = Math.max(
        0,
        Math.min(tl.container.scrollHeight - tl.container.clientHeight - 120, randInt(80, 900)),
      );
      tl.container.scrollTop = startScroll;
      pin.noteScroll(tl.container, { anchored: false, nearEnd });

      let pendingAnchor: ScrollAnchor | undefined;
      let pendingCommit:
        | {
            apply: () => {
              mergedFirstId?: string;
              mutatedInViewMinTop?: number;
              ceilingLimitedShrink?: boolean;
            };
            kind: string;
          }
        | undefined;
      let pendingProgrammaticEcho = false;

      const snapshotVisible = () => {
        const map = new Map<string, { top: number; bottom: number; height: number }>();
        for (const id of tl.visibleMessageIds()) {
          const top = tl.visualTopOf(id);
          const bottom = tl.visualBottomOf(id);
          map.set(id, { top, bottom, height: bottom - top });
        }
        return map;
      };

      const assertInvariant = (
        step: number,
        label: string,
        before: Map<string, { top: number; bottom: number; height: number }>,
        userScrollDelta: number,
        opts: {
          skipIds?: Set<string>;
          mutatedInViewMinTop?: number;
        } = {},
      ) => {
        for (const [id, prev] of before) {
          if (opts.skipIds?.has(id)) continue;
          if (!tl.items.some((it) => it.id === id)) continue;
          // If an element INSIDE the viewport grew/shrank, elements below it naturally move down/up
          if (opts.mutatedInViewMinTop !== undefined && prev.top > opts.mutatedInViewMinTop + 0.5) {
            continue;
          }
          const actualTop = tl.visualTopOf(id);
          const expectedTop = prev.top - userScrollDelta;
          const err = Math.abs(actualTop - expectedTop);
          if (err > 1) {
            throw new Error(
              `Scroll invariant violated (seed=${seed}, step=${step}, op=${label}, id=${id}, scrollTop=${tl.container.scrollTop}, scrollH=${tl.container.scrollHeight}, clientH=${tl.container.clientHeight}, nearEnd=${nearEnd}): ` +
                `beforeTop=${prev.top}, userScrollDelta=${userScrollDelta}, expectedTop=${expectedTop}, actualTop=${actualTop}, err=${err}`,
            );
          }
        }
      };

      const scheduleDraw = (
        kind: string,
        apply: () => {
          mergedFirstId?: string;
          mutatedInViewMinTop?: number;
          ceilingLimitedShrink?: boolean;
        },
      ) => {
        if (!nearEnd) {
          if (pendingAnchor) {
            pendingAnchor = adjustScrollAnchorForUserScroll(pendingAnchor, tl.container.scrollTop);
          } else {
            pendingAnchor = captureScrollAnchor(tl.container, "fuzz");
          }
        } else {
          pendingAnchor = undefined;
        }
        pendingCommit = { kind, apply };
      };

      const flushCommit = (step: number) => {
        if (!pendingCommit) return;
        const { kind, apply } = pendingCommit;
        pendingCommit = undefined;
        const wasReadingHistory = !nearEnd;
        const before = wasReadingHistory ? snapshotVisible() : new Map();

        const { mergedFirstId, mutatedInViewMinTop, ceilingLimitedShrink } = apply();
        if (pendingAnchor && !nearEnd) {
          const shift = restoreScrollAnchor(pendingAnchor, "fuzz");
          pin.markProgrammaticScroll(tl.container, Math.abs(shift) >= 0.5);
          if (Math.abs(shift) >= 0.5) pendingProgrammaticEcho = true;
          pendingAnchor = undefined;
        }
        pin.sync(tl.container, { chatId: "fuzz", anchored: false, nearEnd });

        if (wasReadingHistory && !nearEnd && !ceilingLimitedShrink) {
          assertInvariant(step, `commit:${kind}`, before, 0, {
            skipIds: mergedFirstId ? new Set([mergedFirstId]) : undefined,
            mutatedInViewMinTop,
          });
        }
      };

      for (let step = 0; step < STEPS_PER_SESSION; step++) {
        // Occasionally deliver a delayed programmatic scroll event echo
        if (pendingProgrammaticEcho && rand() < 0.5) {
          pendingProgrammaticEcho = false;
          const isProg = pin.isProgrammaticScroll(tl.container);
          if (pendingAnchor && !isProg) {
            pendingAnchor = adjustScrollAnchorForUserScroll(pendingAnchor, tl.container.scrollTop);
          }
          pin.noteScroll(tl.container, { anchored: false, nearEnd });
        }

        // If a commit is pending, either let user scroll BEFORE it commits (interleaving!) or commit now
        if (pendingCommit && rand() < 0.65) {
          flushCommit(step);
          continue;
        }

        const roll = rand();

        if (roll < 0.36) {
          // User wheel scroll (mostly UP, sometimes DOWN, sometimes slamming into ceiling scrollTop=0)
          const wasReadingHistory = !nearEnd;
          const before = wasReadingHistory ? snapshotVisible() : new Map();
          const prevScroll = tl.container.scrollTop;
          const delta =
            rand() < 0.15
              ? -prevScroll // slam to ceiling
              : rand() < 0.7
                ? -randInt(15, 340) // scroll UP
                : randInt(15, 220); // scroll DOWN
          tl.container.scrollTop = prevScroll + delta;
          const actualUserDelta = tl.container.scrollTop - prevScroll;

          const isProg = pin.isProgrammaticScroll(tl.container);
          if (pendingAnchor && !isProg) {
            pendingAnchor = adjustScrollAnchorForUserScroll(pendingAnchor, tl.container.scrollTop);
          }
          pin.noteScroll(tl.container, { anchored: false, nearEnd });

          if (wasReadingHistory) {
            assertInvariant(step, "user-scroll", before, actualUserDelta);
          }
          continue;
        }

        if (roll < 0.56 && !pendingCommit) {
          // Async older history prepend (with optional header swap/removal, date dividers, and rows[0] group merge!)
          const count = randInt(5, 35);
          const removeHeader = hasHeader && rand() < 0.18;
          const mergeFirstRow = rand() < 0.45;
          const insertDateDivider = rand() < 0.4;
          const headerHeightChange = !removeHeader && hasHeader && rand() < 0.3;

          scheduleDraw("prepend-older", () => {
            const existing = tl.items.map((it) => ({ ...it }));
            let headerOffset = 0;
            if (hasHeader) {
              headerOffset = 1;
              if (removeHeader) {
                existing.shift();
                hasHeader = false;
                headerOffset = 0;
              } else if (headerHeightChange) {
                existing[0]!.height = randInt(32, 56);
              }
            }
            const firstMsg = existing.find((it) => Boolean(it.id));
            let mergedFirstId: string | undefined;
            if (mergeFirstRow && firstMsg && firstMsg.height > 56) {
              firstMsg.height -= randInt(16, 32);
              mergedFirstId = firstMsg.id;
            }
            const olderBatch: MockItem[] = [];
            for (let i = 0; i < count; i++) {
              if (insertDateDivider && i > 0 && i % 12 === 0) {
                olderBatch.push({ height: 28 });
              }
              olderBatch.push(makeRow(oldestId - count + i));
            }
            oldestId -= count;
            const next = [
              ...existing.slice(0, headerOffset),
              ...olderBatch,
              ...existing.slice(headerOffset),
            ];
            tl.setItems(next);
            return { mergedFirstId };
          });
          continue;
        }

        if (roll < 0.76 && !nearEnd) {
          // Late image/video media load resizing a row (above viewport, straddling top, in viewport, or below)
          const msgIndices: number[] = [];
          for (let i = 0; i < tl.items.length; i++) {
            if (tl.items[i]!.id) msgIndices.push(i);
          }
          if (msgIndices.length < 3) continue;
          const targetIdx = msgIndices[randInt(0, msgIndices.length - 1)]!;
          const targetId = tl.items[targetIdx]!.id!;
          const targetTopBefore = tl.visualTopOf(targetId);
          const targetBottomBefore = tl.visualBottomOf(targetId);
          const before = snapshotVisible();

          const heightDelta = rand() < 0.8 ? randInt(24, 220) : -randInt(16, 40);
          const next = tl.items.map((it) => ({ ...it }));
          const oldH = next[targetIdx]!.height;
          const nextH = Math.max(32, oldH + heightDelta);
          const actualDeltaH = nextH - oldH;
          if (actualDeltaH === 0) continue;
          const ceilingLimitedShrink = actualDeltaH < 0 && tl.container.scrollTop + actualDeltaH < 0;
          next[targetIdx]!.height = nextH;
          const isVideo = rand() < 0.35;
          next[targetIdx]!.tag = isVideo ? "VIDEO" : "IMG";
          tl.setItems(next);

          if (pendingAnchor) {
            // Even if a render is pending, live media load fires before commit — flush via timelinePin
            if (isVideo) tl.dispatchLoadedMetadata(tl.rowAt(targetIdx));
            else tl.dispatchLoad(tl.rowAt(targetIdx));
            // Keep pendingAnchor synced to current scrollTop after media load compensation
            pendingAnchor = captureScrollAnchor(tl.container, "fuzz");
          } else {
            if (isVideo) tl.dispatchLoadedMetadata(tl.rowAt(targetIdx));
            else tl.dispatchLoad(tl.rowAt(targetIdx));
          }

          if (ceilingLimitedShrink) continue;
          const isAbove = targetBottomBefore <= 1;
          const isStraddlingTop = targetTopBefore < -1 && targetBottomBefore > 1;
          const isInsideViewport = targetTopBefore >= -1 && targetTopBefore < tl.container.clientHeight;
          if (isAbove) {
            assertInvariant(step, "media-above", before, 0);
          } else if (isStraddlingTop) {
            // The straddling row itself changed height; all fully visible rows below it must stay locked!
            assertInvariant(step, "media-straddling-top", before, 0, {
              skipIds: new Set([targetId]),
            });
          } else if (isInsideViewport) {
            // Rows at or above the resized in-viewport item must NOT jump!
            assertInvariant(
              step,
              `media-inside-viewport(target=${targetId},targetTop=${targetTopBefore},delta=${actualDeltaH})`,
              before,
              0,
              {
                mutatedInViewMinTop: targetTopBefore,
              },
            );
          } else {
            // Below viewport: zero visible rows should move!
            assertInvariant(step, "media-below", before, 0);
          }
          continue;
        }

        if (roll < 0.88 && !pendingCommit) {
          // Live incoming message appended at bottom while reading older history
          scheduleDraw("append-live", () => {
            newestId += 1;
            tl.append([makeRow(newestId)]);
            return {};
          });
          continue;
        }

        if (roll < 0.95 && !pendingCommit && !nearEnd) {
          // Edit or delete a message strictly above the viewport
          const aboveIndices: number[] = [];
          for (let i = 0; i < tl.items.length; i++) {
            const it = tl.items[i]!;
            if (it.id && tl.visualBottomOf(it.id) <= -10) aboveIndices.push(i);
          }
          if (aboveIndices.length > 0) {
            const targetId = tl.items[aboveIndices[randInt(0, aboveIndices.length - 1)]!]!.id!;
            const deleteIt = rand() < 0.35;
            const heightDelta = randInt(-24, 120);
            scheduleDraw(deleteIt ? "delete-above" : "edit-above", () => {
              const curIdx = tl.items.findIndex((it) => it.id === targetId);
              if (curIdx < 0) return {};
              const topAtCommit = tl.visualTopOf(targetId);
              const bottomAtCommit = tl.visualBottomOf(targetId);
              const oldH = tl.items[curIdx]!.height;
              const next = tl.items.map((it) => ({ ...it }));
              let deltaH = 0;
              if (deleteIt) {
                deltaH = -oldH;
                next.splice(curIdx, 1);
              } else {
                const newH = Math.max(36, oldH + heightDelta);
                deltaH = newH - oldH;
                next[curIdx]!.height = newH;
              }
              const ceilingLimitedShrink = deltaH < 0 && tl.container.scrollTop + deltaH < 0;
              tl.setItems(next);
              const straddlingTop = topAtCommit < -1 && bottomAtCommit > 1;
              // If the user scrolled up before commit so the target is now inside the viewport,
              // rows below it naturally shift with the in-viewport edit.
              const mutatedInViewMinTop =
                topAtCommit >= -1 && topAtCommit < tl.container.clientHeight
                  ? topAtCommit
                  : undefined;
              return {
                mergedFirstId: straddlingTop ? targetId : undefined,
                mutatedInViewMinTop,
                ceilingLimitedShrink,
              };
            });
            continue;
          }
        }

        // Viewport height resize (e.g. composer expanding/collapsing)
        if (!nearEnd) {
          const before = snapshotVisible();
          const prevScroll = tl.container.scrollTop;
          const nextClientH = randInt(380, 760);
          const maxNextScroll = Math.max(0, tl.container.scrollHeight - nextClientH);
          // Only assert zero movement when scrollTop wasn't forced to clamp by hitting bottom ceiling
          const clamped = prevScroll > maxNextScroll;
          tl.setClientHeight(nextClientH);
          pin.sync(tl.container, { chatId: "fuzz", anchored: false, nearEnd });
          if (!clamped && !nearEnd) {
            assertInvariant(step, "viewport-resize", before, 0);
          }
        }
      }

      // Flush any trailing pending commit cleanly
      flushCommit(STEPS_PER_SESSION);
      pin.disconnect();
    }
  });

  it("uses binary search to capture visible rows in O(log N) layout reads on long timelines", () => {
    const items: MockItem[] = Array.from({ length: 400 }, (_, i) => ({
      id: `m${i}`,
      height: i === 299 ? 0 : 60,
    }));
    const tl = createVirtualTimeline(items, 500);
    tl.container.scrollTop = 299 * 60 + 15; // m300 starts at 299*60 (since m299 has height 0) and straddles top edge

    let rectReads = 0;
    const origQsa = tl.container.querySelectorAll.bind(tl.container);
    tl.container.querySelectorAll = ((selector: string) => {
      const rows = origQsa(selector);
      return Array.from(rows).map((row) => {
        const origRect = row.getBoundingClientRect.bind(row);
        row.getBoundingClientRect = () => {
          rectReads++;
          return origRect();
        };
        return row;
      });
    }) as unknown as typeof tl.container.querySelectorAll;

    const anchor = captureScrollAnchor(tl.container, "c1");
    expect(anchor?.messageId).toBe("m300");
    expect(anchor?.candidates.map((c) => c.messageId)).toEqual(["m300", "m301", "m302", "m303"]);
    expect(rectReads).toBeLessThan(30);
  });
});
