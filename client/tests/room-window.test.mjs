import test from "node:test";
import assert from "node:assert/strict";
import { RoomWindow, roomRange } from "../room-window.ts";

test("short inboxes stay mounted including the last room", () => {
  assert.deepEqual(roomRange(120, 500, 600, 52), { start: 0, end: 120 });
});
test("a scrolled compact inbox retains overscan and includes its final row", () => {
  const result = roomRange(2001, 2001 * 40 - 600, 600, 40);
  assert.equal(result.end, 2001);
  assert.equal(result.start, 1978);
});
test("RoomWindow.reveal skips already-visible rows and scrolls offscreen promoted rows into view", () => {
  const rw = new RoomWindow(() => {});
  rw.range(200, "all");
  const scrollCalls = [];
  const makeNav = ({ scrollTop, rowTop, mounted = true, archiveHeight = 40 }) => ({
    scrollTop,
    clientHeight: 500,
    getBoundingClientRect: () => ({ top: 100, bottom: 600, height: 500 }),
    querySelector: (sel) => {
      if (sel === ".room") return { offsetHeight: 52 };
      if (sel === ".archive-row") return { offsetHeight: archiveHeight };
      if (mounted && sel.startsWith('[data-room-index="')) {
        return { getBoundingClientRect: () => ({ top: rowTop, bottom: rowTop + 52 }) };
      }
      return null;
    },
    querySelectorAll: () => (archiveHeight ? [{ offsetHeight: archiveHeight }] : []),
    scrollTo(opts) {
      scrollCalls.push(opts);
      this.scrollTop = opts.top;
    },
  });

  // 1. Already visible row -> no scroll
  const visibleNav = makeNav({ scrollTop: 300, rowTop: 200 });
  assert.equal(rw.reveal(visibleNav, 5, { smooth: true }), false);
  assert.equal(scrollCalls.length, 0);

  // 2. Mounted row above viewport -> smooth-scrolls up to reveal it
  const aboveNav = makeNav({ scrollTop: 600, rowTop: -40 });
  assert.equal(rw.reveal(aboveNav, 2, { smooth: true }), true);
  assert.deepEqual(scrollCalls[0], { top: 452, behavior: "smooth" });

  // 3. Unmounted virtualized row near top -> scrolls using index * row height
  const virtualNav = makeNav({ scrollTop: 2400, rowTop: 0, mounted: false, archiveHeight: 40 });
  assert.equal(rw.reveal(virtualNav, 3, { smooth: true }), true);
  assert.deepEqual(scrollCalls[1], { top: 40 + 3 * 52 - 8, behavior: "smooth" });

  // 4. Index 0 always scrolls all the way to top=0 even if scrollTop was only slightly offset (e.g. 4px padding)
  const clippedTopNav = makeNav({ scrollTop: 4, rowTop: 100 });
  assert.equal(rw.reveal(clippedTopNav, 0, { smooth: true }), true);
  assert.deepEqual(scrollCalls[2], { top: 0, behavior: "smooth" });
});
