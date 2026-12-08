// TeleVecha keeps eight rows of overscan on both sides of long inboxes.
export function roomRange(count: number, top: number, height: number, row: number) {
  if (count <= 120) return { start: 0, end: count };
  const start = Math.max(0, Math.min(count - 1, Math.floor(top / row)) - 8);
  return { start, end: Math.min(count, start + Math.ceil(height / row) + 16) };
}
export class RoomWindow {
  private height = 800;
  private row = 52;
  private top = 0;
  private scope = "";
  private count = 0;
  private observed?: HTMLElement;
  private observer?: ResizeObserver;
  private redraw: () => void;
  constructor(redraw: () => void) {
    this.redraw = redraw;
  }
  range(count: number, scope: string) {
    if (scope !== this.scope) {
      this.scope = scope;
      this.top = 0;
      if (this.observed) this.observed.scrollTop = 0;
    }
    this.count = count;
    const { start, end } = roomRange(count, this.top, this.height, this.row);
    return { start, end, before: start * this.row, after: (count - end) * this.row };
  }
  measure(nav: HTMLElement | null) {
    if (this.observed !== nav) {
      this.observer?.disconnect();
      this.observed = nav ?? undefined;
      if (nav && typeof ResizeObserver !== "undefined") {
        this.observer = new ResizeObserver(() => this.measure(nav));
        this.observer.observe(nav);
      }
    }
    if (!nav || this.count <= 120) return;
    const rowHeight = nav.querySelector<HTMLElement>(".room")?.offsetHeight;
    if (!rowHeight || !nav.clientHeight) return;
    const gap =
      typeof getComputedStyle === "function" ? parseFloat(getComputedStyle(nav).rowGap) || 0 : 0;
    const row = rowHeight + gap;
    const before = roomRange(this.count, this.top, this.height, this.row);
    const changed = this.row !== row;
    this.row = row;
    this.height = nav.clientHeight;
    const prefix =
      (nav.querySelector<HTMLElement>(".archive-row")?.offsetHeight ?? 0) +
      (nav.querySelector<HTMLElement>(".stacked-archive-banner")?.offsetHeight ?? 0);
    this.top = Math.max(0, nav.scrollTop - prefix);
    const next = roomRange(this.count, this.top, this.height, this.row);
    if (changed || next.start !== before.start || next.end !== before.end) this.redraw();
  }
  move(nav: HTMLElement, index: number, key: string) {
    const page = Math.max(1, Math.floor(this.height / this.row));
    const moves: Record<string, number> = {
      End: this.count - 1,
      Home: 0,
      ArrowDown: index + 1,
      ArrowUp: index - 1,
      PageDown: index + page,
      PageUp: index - page,
    };
    if (!(key in moves)) return false;
    const target = Math.max(0, Math.min(this.count - 1, moves[key]));
    const selector = '[data-room-index="' + target + '"]';
    const row = nav.querySelector<HTMLElement>(selector);
    if (row) {
      row.focus({ preventScroll: target === 0 });
      if (target === 0) nav.scrollTop = 0;
      else row.scrollIntoView({ block: "nearest" });
    } else {
      nav.scrollTop =
        target === 0
          ? 0
          : target * this.row + (nav.querySelector<HTMLElement>(".archive-row")?.offsetHeight ?? 0);
      this.measure(nav);
      requestAnimationFrame(() =>
        nav.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true }),
      );
    }
    return true;
  }
  reveal(nav: HTMLElement, index: number, opts?: { smooth?: boolean }): boolean {
    if (index < 0 || index >= this.count) return false;
    const selector = '[data-room-index="' + index + '"]';
    const row = nav.querySelector<HTMLElement>(selector);
    const paddingTop =
      typeof getComputedStyle === "function" ? parseFloat(getComputedStyle(nav).paddingTop) || 0 : 0;
    let targetTop: number;
    if (index === 0) {
      targetTop = 0;
    } else if (
      row &&
      typeof nav.getBoundingClientRect === "function" &&
      typeof row.getBoundingClientRect === "function"
    ) {
      const navRect = nav.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      const visibleTop = navRect.top + paddingTop;
      if (navRect.height > 0 && rowRect.top >= visibleTop && rowRect.bottom <= navRect.bottom) {
        return false;
      }
      targetTop = Math.max(
        0,
        nav.scrollTop + (rowRect.top - navRect.top) - Math.max(paddingTop, 8),
      );
      if (targetTop <= paddingTop + 4) targetTop = 0;
    } else {
      let prefixHeight = 0;
      for (const el of nav.querySelectorAll<HTMLElement>(
        ".account-status-banner, .archive-row, .stacked-archive-banner",
      )) {
        prefixHeight += el.offsetHeight;
      }
      targetTop = Math.max(0, prefixHeight + index * this.row - Math.max(paddingTop, 8));
      if (targetTop <= paddingTop + 4) targetTop = 0;
    }
    if (Math.abs(nav.scrollTop - targetTop) < 2 && !(targetTop === 0 && nav.scrollTop > 0)) {
      return false;
    }
    if (opts?.smooth && typeof nav.scrollTo === "function") {
      nav.scrollTo({ top: targetTop, behavior: "smooth" });
    } else {
      nav.scrollTop = targetTop;
    }
    this.measure(nav);
    return true;
  }
  close() {
    this.observer?.disconnect();
  }
}
