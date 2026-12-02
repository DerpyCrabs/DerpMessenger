import "./history-edges.css";

// Paint on the surrounding pane so menus, scrollbars and focus rings stay unobstructed.
export function watchHistoryEdges(root: HTMLElement, signal?: AbortSignal) {
  const selector =
    '.sidebar > nav, .forum-navigation > nav, .timeline, .thread-body, [data-testid="message-scroller"]';
  let frame = 0;
  let known = new Map<HTMLElement, HTMLElement>();
  const sizes = new ResizeObserver(schedule);

  function schedule() {
    if (!frame) frame = requestAnimationFrame(measure);
  }

  function measure() {
    frame = 0;
    const next = new Map<HTMLElement, HTMLElement>();
    for (const scroller of root.querySelectorAll<HTMLElement>(selector)) {
      const surface = scroller.parentElement;
      if (!surface) continue;
      next.set(scroller, surface);
      if (!known.has(scroller)) {
        sizes.observe(scroller);
        scroller.addEventListener("scroll", schedule, { passive: true, signal });
      }
      const range = scroller.scrollHeight - scroller.clientHeight;
      const bounds = scroller.getBoundingClientRect();
      const outer = surface.getBoundingClientRect();
      surface.style.setProperty(
        "--history-left",
        bounds.left - outer.left - surface.clientLeft + "px",
      );
      surface.style.setProperty("--history-top", bounds.top - outer.top - surface.clientTop + "px");
      surface.style.setProperty("--history-bottom", outer.bottom - bounds.bottom + "px");
      const remaining = range - scroller.scrollTop;
      surface.toggleAttribute(
        "data-history-above",
        scroller.clientHeight > 0 && scroller.scrollTop > 2,
      );
      surface.toggleAttribute(
        "data-history-below",
        scroller.clientHeight > 0 && remaining > 4,
      );
      surface.toggleAttribute(
        "data-history-far-below",
        scroller.clientHeight > 0 && remaining > 56,
      );
    }
    for (const [scroller, surface] of known) {
      if (next.has(scroller)) continue;
      sizes.unobserve(scroller);
      scroller.removeEventListener("scroll", schedule);
      if (![...next.values()].includes(surface)) {
        surface.removeAttribute("data-history-above");
        surface.removeAttribute("data-history-below");
        surface.removeAttribute("data-history-far-below");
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
