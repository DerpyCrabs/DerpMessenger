import { captureScrollAnchor, restoreScrollAnchor, type ScrollAnchor } from "./scroll-anchor";

type Position = { top: number; anchor?: Omit<ScrollAnchor, "container"> };

// Keep only geometry and IDs. A detached thread DOM may own dozens of media elements.
export class ThreadPositions {
  private positions = new Map<string, Position>();

  save(key: string, body: HTMLElement, nearEnd: boolean) {
    this.positions.delete(key);
    if (nearEnd) return;
    const captured = captureScrollAnchor(body, key);
    const position: Position = { top: body.scrollTop };
    if (captured) {
      const { container: _container, ...anchor } = captured;
      position.anchor = anchor;
    }
    this.positions.set(key, position);
    if (this.positions.size > 40) this.positions.delete(this.positions.keys().next().value!);
  }

  has(key: string) { return this.positions.has(key); }

  restore(key: string, body: HTMLElement) {
    const position = this.positions.get(key);
    if (!position) return;
    body.scrollTop = position.top;
    if (position.anchor) restoreScrollAnchor({ ...position.anchor, container: body }, key);
  }
}

export function visibleThreadTail(body: HTMLElement | null, threadId: string, lastId?: string) {
  if (!body?.clientHeight || body.dataset.thread !== threadId || !lastId) return false;
  const last = body.querySelector<HTMLElement>('[data-message="' + (typeof CSS === "undefined" ? lastId : CSS.escape(lastId)) + '"]');
  if (!last) return false;
  const rect = last.getBoundingClientRect();
  const viewport = body.getBoundingClientRect();
  return rect.height > 0 && rect.bottom > viewport.top && rect.bottom <= viewport.bottom + 1;
}
