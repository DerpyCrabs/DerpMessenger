import type { ViewHelper } from "./controls";

type Side = "sidebar" | "inspector";
const sides: Side[] = ["sidebar", "inspector"];
const minimum = { sidebar: 60, inspector: 280 };
const maximum = { sidebar: 480, inspector: 520 };
const defaultMax = { sidebar: 320, inspector: 400 };
const defaultMin = { sidebar: 248, inspector: 280 };
const MIN_CONVERSATION_WIDTH = 440;
const INSPECTOR_DOCK_MIN_WIDTH = 1141;

export function resizeHandle<Msg>(h: ViewHelper<Msg>, side: Side) {
  return h.div
    .class("pane-separator")
    .attr("role", "separator")
    .attr("tabindex", "0")
    .attr("aria-orientation", "vertical")
    .attr("aria-label", side === "sidebar" ? "Resize chat list" : "Resize side panel")
    .attr("aria-controls", side + "-pane")
    .attr("data-resize", side);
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
    if (side === "sidebar") return minimum.sidebar + (root.querySelector<HTMLElement>(".sidebar > .folder-rail")?.offsetWidth ?? 0);
    return minimum[side];
  };
  const inspectorDocked = () => root.clientWidth >= INSPECTOR_DOCK_MIN_WIDTH;
  const available = (side: Side) => {
    const other = side === "sidebar" ? "inspector" : "sidebar";
    const otherDocked = other === "sidebar" || inspectorDocked();
    const reserve = otherDocked && root.querySelector("#" + other + "-pane") ? minimumFor(other) : 0;
    return Math.min(maximum[side], root.clientWidth - MIN_CONVERSATION_WIDTH - reserve);
  };
  function layout(priority: Side = "sidebar") {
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
    if (!dockInspector) {
      const inspectorPane = root.querySelector<HTMLElement>('[data-resize="inspector"]')?.parentElement;
      if (inspectorPane) inspectorPane.style.removeProperty("--inspector-width");
    }
    let room = root.clientWidth - MIN_CONVERSATION_WIDTH;
    const activeSides: Side[] = dockInspector
      ? [priority, priority === "sidebar" ? "inspector" : "sidebar"]
      : ["sidebar"];
    for (const side of activeSides) {
      const handle = root.querySelector<HTMLElement>('[data-resize="' + side + '"]');
      if (!handle) continue;
      const max = available(side);
      let width = Math.round(Math.min(room, max, widthFor(side)));
      if (side === "sidebar") {
        const needsList = root.querySelector(".workspace-search, .forum-navigation");
        if (needsList) width = Math.min(room, max, Math.max(width, minimumFor(side)));
        const narrow = width < 248 && !needsList;
        if (narrow) width = minimumFor(side);
        handle.parentElement!.classList.toggle("avatar-list", narrow);
      }
      room -= width;
      const pane = handle.parentElement!;
      const property = "--" + side + "-width";
      if (pane.style.getPropertyValue(property) !== width + "px")
        pane.style.setProperty(property, width + "px");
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
  let drag: { side: Side; x: number; width: number; id: number } | undefined;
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
  const finish = () => {
    if (drag) persist(drag.side);
    drag = undefined;
    root.classList.remove("resizing-pane");
  };
  const release = (event: PointerEvent) => {
    if (drag?.id === event.pointerId) finish();
  };
  window.addEventListener("pointerup", release, { signal });
  window.addEventListener("pointercancel", release, { signal });
  root.addEventListener("lostpointercapture", release, { signal });
  window.addEventListener("blur", finish, { signal });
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
  signal.addEventListener("abort", finish, { once: true });
  return () => layout(priority);
}
