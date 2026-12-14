import type {} from "./controls";

type Side = "sidebar" | "inspector";
const sides: Side[] = ["sidebar", "inspector"];
const minimum = { sidebar: 60, inspector: 280 };
const maximum = { sidebar: 480, inspector: 520 };
const defaultMax = { sidebar: 320, inspector: 400 };
const defaultMin = { sidebar: 248, inspector: 280 };
const MIN_CONVERSATION_WIDTH = 440;
const INSPECTOR_DOCK_MIN_WIDTH = 1141;

export function resizeHandle(side: Side) {
  return (
    <div
      class="pane-separator"
      role="separator"
      tabindex={0}
      aria-orientation="vertical"
      aria-label={side === "sidebar" ? "Resize chat list" : "Resize side panel"}
      aria-controls={side + "-pane"}
      data-resize={side}
    />
  );
}

export function installPaneSizing(root: HTMLElement, signal: AbortSignal) {
  root.addEventListener(
    "keydown",
    () => {
      root.dataset.inputMode = "keyboard";
    },
    { capture: true, signal },
  );
  root.addEventListener(
    "pointerdown",
    () => {
      delete root.dataset.inputMode;
    },
    { capture: true, signal },
  );
  const preferred = new Map<Side, number>();
  for (const side of sides) {
    const width = Number(localStorage.getItem("derpmessenger-width-" + side));
    if (Number.isFinite(width) && width >= minimum[side])
      preferred.set(side, Math.min(maximum[side], width));
  }
  const widthFor = (side: Side) =>
    preferred.get(side) ??
    Math.max(defaultMin[side], Math.min(defaultMax[side], root.clientWidth * 0.26));
  const minimumFor = (side: Side) => {
    if (side === "sidebar" && root.querySelector(".forum-navigation")) return 304;
    if (side === "sidebar" && root.querySelector(".workspace-search")) return defaultMax.sidebar;
    if (side === "sidebar")
      return (
        minimum.sidebar +
        (root.querySelector<HTMLElement>(".sidebar > .folder-rail")?.offsetWidth ?? 0)
      );
    return minimum[side];
  };
  const inspectorDocked = () => root.clientWidth >= INSPECTOR_DOCK_MIN_WIDTH;
  const available = (side: Side) => {
    const other = side === "sidebar" ? "inspector" : "sidebar";
    const otherDocked = other === "sidebar" || inspectorDocked();
    const reserve =
      otherDocked && root.querySelector("#" + other + "-pane") ? minimumFor(other) : 0;
    return Math.min(maximum[side], root.clientWidth - MIN_CONVERSATION_WIDTH - reserve);
  };
  function layout(priority: Side = "sidebar") {
    const covered = root.clientWidth <= 640 && !!root.querySelector("#inspector-pane");
    for (const pane of root.querySelectorAll<HTMLElement>(".workspace > .conversation, #sidebar-pane")) {
      if (pane.inert !== covered) pane.inert = covered;
    }
    if (!inspectorDocked()) root.style.removeProperty("--inspector-width");
    if (root.clientWidth <= 940) {
      for (const side of sides) {
        const handle = root.querySelector<HTMLElement>('[data-resize="' + side + '"]');
        const pane = handle?.parentElement;
        if (pane) {
          pane.style.removeProperty("--" + side + "-width");
          if (side === "sidebar") pane.classList.remove("avatar-list");
        }
      }
      return;
    }
    const dockInspector = inspectorDocked();
    let room = root.clientWidth - MIN_CONVERSATION_WIDTH;
    const activeSides: Side[] = dockInspector
      ? [priority, priority === "sidebar" ? "inspector" : "sidebar"]
      : ["sidebar"];
    for (const side of activeSides) {
      const handle = root.querySelector<HTMLElement>('[data-resize="' + side + '"]');
      // Seed the inherited width before the drawer mounts and @starting-style runs.
      const max = available(side);
      let width = Math.round(Math.min(room, max, widthFor(side)));
      if (side === "inspector") {
        width = Math.max(width, minimum.inspector);
        if (root.style.getPropertyValue("--inspector-width") !== width + "px")
          root.style.setProperty("--inspector-width", width + "px");
      }
      if (!handle) continue;
      if (side === "sidebar") {
        const needsList = root.querySelector(".workspace-search, .forum-navigation");
        width = Math.min(room, max, Math.max(width, minimumFor(side)));
        const narrow = width < 248 && !needsList;
        const pane = handle.parentElement!;
        pane.classList.toggle("avatar-list", narrow);
        if (pane.style.getPropertyValue("--sidebar-width") !== width + "px")
          pane.style.setProperty("--sidebar-width", width + "px");
      }
      room -= width;
      const minText = String(minimumFor(side));
      const maxText = String(max);
      const nowText = String(width);
      const valueText = width + " pixels";
      if (handle.getAttribute("aria-valuemin") !== minText)
        handle.setAttribute("aria-valuemin", minText);
      if (handle.getAttribute("aria-valuemax") !== maxText)
        handle.setAttribute("aria-valuemax", maxText);
      if (handle.getAttribute("aria-valuenow") !== nowText)
        handle.setAttribute("aria-valuenow", nowText);
      if (handle.getAttribute("aria-valuetext") !== valueText)
        handle.setAttribute("aria-valuetext", valueText);
    }
  }
  let priority: Side = "sidebar";
  let drag: { side: Side; x: number; width: number; id: number; previous: number | undefined; priority: Side } | undefined;
  const handleFor = (e: Event) =>
    e.target instanceof Element ? e.target.closest<HTMLElement>("[data-resize]") : null;
  const setWidth = (side: Side, value: number) => {
    priority = side;
    preferred.set(side, Math.round(Math.max(minimumFor(side), Math.min(available(side), value))));
    layout(priority);
  };
  const persist = (side: Side) => {
    if (!preferred.has(side)) return;
    for (const visible of sides) {
      const width = root
        .querySelector('[data-resize="' + visible + '"]')
        ?.getAttribute("aria-valuenow");
      if (width) localStorage.setItem("derpmessenger-width-" + visible, width);
    }
  };
  root.addEventListener(
    "pointerdown",
    (e) => {
      const handle = handleFor(e);
      if (!handle || drag || !e.isPrimary || e.button !== 0) return;
      const side = handle.dataset.resize as Side;
      drag = {
        side,
        x: e.clientX,
        width: handle.parentElement!.getBoundingClientRect().width,
        id: e.pointerId,
        previous: preferred.get(side),
        priority,
      };
      handle.dataset.pointerFocus = "";
      handle.focus({ preventScroll: true });
      handle.setPointerCapture?.(e.pointerId);
      root.classList.add("resizing-pane");
      e.preventDefault();
    },
    { signal },
  );
  window.addEventListener(
    "pointermove",
    (e) => {
      if (!drag || e.pointerId !== drag.id) return;
      setWidth(drag.side, drag.width + (drag.side === "sidebar" ? 1 : -1) * (e.clientX - drag.x));
    },
    { signal },
  );
  const finish = (commit: boolean) => {
    if (!drag) return;
    const { side, previous, priority: oldPriority } = drag;
    drag = undefined;
    root.classList.remove("resizing-pane");
    if (commit) persist(side);
    else {
      if (previous === undefined) preferred.delete(side);
      else preferred.set(side, previous);
      priority = oldPriority;
      layout(priority);
    }
  };
  const release = (event: PointerEvent) => {
    if (drag?.id === event.pointerId) finish(event.type === "pointerup");
  };
  window.addEventListener("pointerup", release, { signal });
  window.addEventListener("pointercancel", release, { signal });
  root.addEventListener("lostpointercapture", release, { signal });
  window.addEventListener("blur", () => finish(false), { signal });
  window.addEventListener("keydown", (e) => {
    if (!drag || e.key !== "Escape") return;
    e.preventDefault();
    e.stopPropagation();
    finish(false);
  }, { capture: true, signal });
  root.addEventListener(
    "keydown",
    (e) => {
      const handle = handleFor(e);
      if (!handle || !["Home", "End", "ArrowLeft", "ArrowRight"].includes(e.key)) return;
      const side = handle.dataset.resize as Side;
      const step =
        (e.key === "ArrowRight" ? 1 : -1) * (side === "sidebar" ? 1 : -1) * (e.shiftKey ? 32 : 8);
      delete handle.dataset.pointerFocus;
      const width = Number(handle.getAttribute("aria-valuenow"));
      setWidth(
        side,
        e.key === "Home"
          ? minimumFor(side)
          : e.key === "End"
            ? available(side)
            : side === "sidebar" && width === minimumFor(side) && step > 0
              ? 248
              : width + step,
      );
      persist(side);
      e.preventDefault();
    },
    { signal },
  );
  root.addEventListener(
    "focusout",
    (e) => {
      const handle = handleFor(e);
      if (handle) delete handle.dataset.pointerFocus;
    },
    { signal },
  );
  window.addEventListener("resize", () => layout(priority), { signal });
  signal.addEventListener("abort", () => finish(false), { once: true });
  return () => layout(priority);
}
