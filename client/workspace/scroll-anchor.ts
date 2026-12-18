export interface ScrollAnchorCandidate {
  readonly messageId: string;
  readonly offsetTop: number;
  readonly offsetBottom: number;
  readonly height: number;
  readonly isFirstRow: boolean;
}

export interface ScrollAnchor {
  readonly chatId: string;
  readonly container: HTMLElement;
  readonly messageId: string | null;
  readonly offsetTop: number;
  readonly candidates: readonly ScrollAnchorCandidate[];
  readonly prevScrollTop: number;
  readonly prevScrollHeight: number;
}

export interface AutoOlderParams {
  readonly scrollTop: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
  readonly atBottom: boolean;
  readonly hasCursor: boolean;
  readonly loading: boolean;
  readonly suppressedCursor: string;
  readonly activeCursorKey: string;
  readonly thresholdPx?: number;
}

export const AUTO_OLDER_THRESHOLD_PX = 600;
export const AUTO_OLDER_RESET_PX = 760;

export function shouldLoadOlderTimeline(p: AutoOlderParams): boolean {
  const threshold = p.thresholdPx ?? AUTO_OLDER_THRESHOLD_PX;
  return (
    !p.atBottom &&
    p.hasCursor &&
    !p.loading &&
    p.scrollHeight > p.clientHeight + 80 &&
    p.scrollTop <= threshold &&
    p.suppressedCursor !== p.activeCursorKey
  );
}

function escapeMessageId(id: string): string {
  return typeof CSS !== "undefined" && typeof CSS.escape === "function"
    ? CSS.escape(id)
    : id.replace(/["\\]/g, "\\$&");
}

function topLevelMessageRows(container: HTMLElement): HTMLElement[] {
  const all = container.querySelectorAll<HTMLElement>("[data-message]");
  const out: HTMLElement[] = [];
  for (const row of all) {
    if (row.parentElement?.closest?.("[data-message]")) continue;
    out.push(row);
  }
  return out;
}

/**
 * Capture visible message rows inside a scrollable timeline right before a DOM update
 * (or continuously as a live reading anchor) so scrollTop can be kept pixel-locked across
 * prepends, loading-header swaps, author-group merges on rows[0], late media loads, edits,
 * or deletions above the viewport.
 */
export function captureScrollAnchor(
  container: HTMLElement | null,
  chatId: string,
): ScrollAnchor | undefined {
  if (!container || !container.isConnected || !chatId) return undefined;
  if (container.scrollHeight <= container.clientHeight) return undefined;
  const containerRect = container.getBoundingClientRect();
  const containerTop = containerRect.top;
  const containerBottom = containerRect.bottom;
  const rows = topLevelMessageRows(container);
  const candidates: ScrollAnchorCandidate[] = [];

  // Rows are in document order top-to-bottom; binary-search for the first row intersecting
  // or below containerTop to avoid O(N) getBoundingClientRect() calls in long timelines.
  let start = 0;
  if (rows.length > 16) {
    let lo = 0;
    let hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const rect = rows[mid]!.getBoundingClientRect();
      if (rect.height > 0 && rect.bottom <= containerTop + 1) {
        lo = mid + 1;
      } else if (rect.height <= 0) {
        let probe = mid + 1;
        let probeRect: DOMRect | undefined;
        while (probe < hi) {
          const r = rows[probe]!.getBoundingClientRect();
          if (r.height > 0) {
            probeRect = r;
            break;
          }
          probe++;
        }
        if (probeRect && probeRect.bottom <= containerTop + 1) {
          lo = probe + 1;
        } else {
          hi = mid;
        }
      } else {
        hi = mid;
      }
    }
    start = lo;
  }

  for (let i = start; i < rows.length; i++) {
    const row = rows[i]!;
    const id = row.dataset.message;
    if (!id) continue;
    const rect = row.getBoundingClientRect();
    if (rect.height <= 0) continue;
    if (rect.bottom <= containerTop + 1) continue;
    if (candidates.length > 0 && rect.top >= containerBottom - 1) break;
    candidates.push({
      messageId: id,
      offsetTop: rect.top - containerTop,
      offsetBottom: rect.bottom - containerTop,
      height: rect.height,
      isFirstRow: i === 0,
    });
    if (candidates.length >= 4) break;
  }

  if (candidates.length === 0 && rows.length > 0) {
    const first = rows[0]!;
    const id = first.dataset.message;
    if (id) {
      const rect = first.getBoundingClientRect();
      candidates.push({
        messageId: id,
        offsetTop: rect.top - containerTop,
        offsetBottom: rect.bottom - containerTop,
        height: rect.height,
        isFirstRow: true,
      });
    }
  }

  const primary = candidates[0];
  return {
    chatId,
    container,
    messageId: primary?.messageId ?? null,
    offsetTop: primary?.offsetTop ?? 0,
    candidates,
    prevScrollTop: container.scrollTop,
    prevScrollHeight: container.scrollHeight,
  };
}

/**
 * Shift a pending anchor's expected screen offsets when the user scrolls BEFORE an
 * async DOM patch commits. This preserves continuous wheel/trackpad momentum instead of
 * wiping the anchor and letting a prepend jump the viewport.
 */
export function adjustScrollAnchorForUserScroll(
  anchor: ScrollAnchor | undefined,
  currentScrollTop: number,
): ScrollAnchor | undefined {
  if (!anchor) return undefined;
  const userDelta = currentScrollTop - anchor.prevScrollTop;
  if (Math.abs(userDelta) < 0.01) return anchor;
  // If the DOM has not mutated yet, re-capture candidates at the user's NEW scroll position
  // so we anchor on the rows currently at the top of the viewport (not stale rows that may
  // have scrolled near or past the bottom edge).
  if (
    anchor.container.isConnected &&
    anchor.container.scrollHeight === anchor.prevScrollHeight
  ) {
    const fresh = captureScrollAnchor(anchor.container, anchor.chatId);
    if (fresh) return fresh;
  }
  return {
    ...anchor,
    offsetTop: anchor.offsetTop - userDelta,
    candidates: anchor.candidates.map((c) => ({
      ...c,
      offsetTop: c.offsetTop - userDelta,
      offsetBottom: c.offsetBottom - userDelta,
    })),
    prevScrollTop: currentScrollTop,
  };
}

/**
 * Synchronously restore scroll position immediately after a DOM patch or media resize
 * so the browser never paints a jumped frame. Returns the applied scrollTop delta.
 */
export function restoreScrollAnchor(
  anchor: ScrollAnchor | undefined,
  currentChatId: string,
): number {
  if (!anchor || anchor.chatId !== currentChatId || !anchor.container.isConnected) return 0;
  const { container } = anchor;
  // A jump can land between the render request and its layout callback, before
  // the scroll event refreshes this anchor. Keep the new position in that case.
  if (
    container.scrollHeight === anchor.prevScrollHeight &&
    Math.abs(container.scrollTop - anchor.prevScrollTop) >= 1
  ) return 0;
  const containerTop = container.getBoundingClientRect().top;

  const list: readonly ScrollAnchorCandidate[] =
    anchor.candidates.length > 0
      ? anchor.candidates
      : anchor.messageId
        ? [
            {
              messageId: anchor.messageId,
              offsetTop: anchor.offsetTop,
              offsetBottom: anchor.offsetTop,
              height: 0,
              isFirstRow: false,
            },
          ]
        : [];

  let firstDomRow: HTMLElement | null | undefined;
  const getFirstDomRow = () => {
    if (firstDomRow === undefined) {
      firstDomRow = topLevelMessageRows(container)[0] ?? null;
    }
    return firstDomRow;
  };

  let fallbackBottomShift: number | null = null;

  for (const candidate of list) {
    const row = container.querySelector<HTMLElement>(
      `[data-message="${escapeMessageId(candidate.messageId)}"]`,
    );
    if (!row) continue;
    const rect = row.getBoundingClientRect();
    if (rect.height <= 0) continue;

    const heightChanged = candidate.height > 0 && Math.abs(rect.height - candidate.height) >= 1;
    // Skip a boundary row whose own height mutated in a way that shifts its top relative to
    // the rest of the viewport:
    //  1) A row straddling the top edge (offsetTop < -1) whose media/content resized;
    //  2) The oldest row (isFirstRow) that merged with newly prepended older messages and
    //     collapsed its author header / top margin.
    const straddlingTopResized = candidate.offsetTop < -1 && heightChanged;
    const mergedAfterPrepend =
      candidate.isFirstRow &&
      heightChanged &&
      getFirstDomRow()?.dataset.message !== candidate.messageId;

    if (straddlingTopResized || mergedAfterPrepend) {
      if (fallbackBottomShift === null) {
        fallbackBottomShift = rect.bottom - containerTop - candidate.offsetBottom;
      }
      continue;
    }

    const newOffsetTop = rect.top - containerTop;
    const shift = newOffsetTop - candidate.offsetTop;
    if (Math.abs(shift) >= 0.5) {
      container.scrollTop = Math.max(0, container.scrollTop + shift);
      return shift;
    }
    return 0;
  }

  if (fallbackBottomShift !== null) {
    if (Math.abs(fallbackBottomShift) >= 0.5) {
      container.scrollTop = Math.max(0, container.scrollTop + fallbackBottomShift);
      return fallbackBottomShift;
    }
    return 0;
  }

  const delta = container.scrollHeight - anchor.prevScrollHeight;
  if (Math.abs(delta) >= 0.5) {
    container.scrollTop = Math.max(0, anchor.prevScrollTop + delta);
    return delta;
  }
  return 0;
}

/**
 * When an off-screen media element above the viewport grows after decoding while the
 * user is reading older history (with CSS overflow-anchor disabled), compensate scrollTop
 * so visible messages stay stationary.
 */
export function compensateAboveViewportResize(
  container: HTMLElement,
  target: HTMLElement,
  prevScrollHeight: number,
): number {
  const delta = container.scrollHeight - prevScrollHeight;
  if (delta <= 0) return 0;
  const containerTop = container.getBoundingClientRect().top;
  const targetRect = target.getBoundingClientRect();
  if (targetRect.bottom <= containerTop + 4 || targetRect.top < containerTop - 1) {
    container.scrollTop = Math.max(0, container.scrollTop + delta);
    return delta;
  }
  return 0;
}
