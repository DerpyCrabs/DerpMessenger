import "./history-edges.css";

// Paint on the surrounding pane so menus, scrollbars and focus rings stay unobstructed.
export function watchHistoryEdges(root: HTMLElement, signal?: AbortSignal) {
  const selector =
    '.sidebar > nav, .forum-navigation > nav, .timeline, .thread-body, [data-testid="message-scroller"]';
  let frame = 0;
  let known = new Map<HTMLElement, HTMLElement>();
  const surfaceState = new WeakMap<
    HTMLElement,
    { left: string; top: string; bottom: string; above: boolean; below: boolean; farBelow: boolean }
  >();
  const sizes = new ResizeObserver(schedule);

  function schedule() {
    if (!frame) frame = requestAnimationFrame(measure);
  }

  function measure() {
    frame = 0;
    const next = new Map<HTMLElement, HTMLElement>();
    const reads: Array<{
      surface: HTMLElement;
      left: string;
      top: string;
      bottom: string;
      above: boolean;
      below: boolean;
      farBelow: boolean;
    }> = [];

    // Phase 1: batch all DOM layout reads before any writes to avoid layout thrashing.
    for (const scroller of root.querySelectorAll<HTMLElement>(selector)) {
      const surface = scroller.parentElement;
      if (!surface) continue;
      next.set(scroller, surface);
      if (!known.has(scroller)) {
        sizes.observe(scroller);
        scroller.addEventListener("scroll", schedule, { passive: true, signal });
      }
      const clientHeight = scroller.clientHeight;
      const scrollTop = scroller.scrollTop;
      const range = scroller.scrollHeight - clientHeight;
      const bounds = scroller.getBoundingClientRect();
      const outer = surface.getBoundingClientRect();
      const remaining = range - scrollTop;
      reads.push({
        surface,
        left: bounds.left - outer.left - surface.clientLeft + "px",
        top: bounds.top - outer.top - surface.clientTop + "px",
        bottom: outer.bottom - bounds.bottom + "px",
        above: clientHeight > 0 && scrollTop > 2,
        below: clientHeight > 0 && remaining > 4,
        farBelow: clientHeight > 0 && remaining > 56,
      });
    }

    // Phase 2: apply only changed style/attribute writes.
    for (const item of reads) {
      const { surface } = item;
      const prev = surfaceState.get(surface);
      if (!prev || prev.left !== item.left) surface.style.setProperty("--history-left", item.left);
      if (!prev || prev.top !== item.top) surface.style.setProperty("--history-top", item.top);
      if (!prev || prev.bottom !== item.bottom)
        surface.style.setProperty("--history-bottom", item.bottom);
      if (!prev || prev.above !== item.above)
        surface.toggleAttribute("data-history-above", item.above);
      if (!prev || prev.below !== item.below)
        surface.toggleAttribute("data-history-below", item.below);
      if (!prev || prev.farBelow !== item.farBelow)
        surface.toggleAttribute("data-history-far-below", item.farBelow);
      surfaceState.set(surface, {
        left: item.left,
        top: item.top,
        bottom: item.bottom,
        above: item.above,
        below: item.below,
        farBelow: item.farBelow,
      });
    }

    const activeSurfaces = new Set(next.values());
    for (const [scroller, surface] of known) {
      if (next.has(scroller)) continue;
      sizes.unobserve(scroller);
      scroller.removeEventListener("scroll", schedule);
      if (!activeSurfaces.has(surface)) {
        surface.removeAttribute("data-history-above");
        surface.removeAttribute("data-history-below");
        surface.removeAttribute("data-history-far-below");
        surfaceState.delete(surface);
      }
    }
    known = next;
  }

  const tree = new MutationObserver(schedule);
  tree.observe(root, { subtree: true, childList: true, characterData: true });
  root.addEventListener("load", schedule, { capture: true, signal });
  window.addEventListener("resize", schedule, { signal });
  signal?.addEventListener(
    "abort",
    () => {
      tree.disconnect();
      sizes.disconnect();
      cancelAnimationFrame(frame);
    },
    { once: true },
  );
  schedule();
}
