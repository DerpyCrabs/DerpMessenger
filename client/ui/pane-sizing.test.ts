// @vitest-environment happy-dom
import { afterEach, expect, it } from "vitest";
import { installPaneSizing } from "./pane-sizing";

const key = "derpmessenger-width-";
let controller: AbortController;
afterEach(() => {
  controller.abort();
  document.body.replaceChildren();
  localStorage.clear();
});

function mountPanes() {
  controller = new AbortController();
  const root = document.createElement("div");
  document.body.append(root);
  root.innerHTML = `<main class="workspace">
    <aside id="sidebar-pane" class="sidebar"><div class="folder-rail"></div><div data-resize="sidebar"></div></aside>
    <section class="conversation"></section>
  </main>`;
  const sidebar = root.querySelector<HTMLElement>(".sidebar")!;
  const handle = root.querySelector<HTMLElement>("[data-resize]")!;
  Object.defineProperty(root, "clientWidth", { configurable: true, value: 1200 });
  Object.defineProperty(root.querySelector(".folder-rail"), "offsetWidth", { value: 72 });
  sidebar.getBoundingClientRect = () => new DOMRect(0, 0, 312, 800);
  const layout = installPaneSizing(root, controller.signal);
  layout();
  const pointer = (type: string, clientX: number) =>
    handle.dispatchEvent(new PointerEvent(type, { bubbles: true, isPrimary: true, pointerId: 1, clientX }));
  return { root, sidebar, pointer, layout };
}

it("keeps compact width under the pointer and rolls back Escape without saving", () => {
  const { sidebar, pointer } = mountPanes();
  pointer("pointerdown", 312);
  pointer("pointermove", 244);
  expect(sidebar.classList.contains("avatar-list")).toBe(true);
  expect(sidebar.style.getPropertyValue("--sidebar-width")).toBe("244px");
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  pointer("pointerup", 244);
  expect(sidebar.style.getPropertyValue("--sidebar-width")).toBe("312px");
  expect(sidebar.classList.contains("avatar-list")).toBe(false);
  expect(localStorage.getItem(key + "sidebar")).toBeNull();
  pointer("pointerdown", 312);
  pointer("pointermove", 105);
  pointer("pointerup", 105);
  expect(localStorage.getItem(key + "sidebar")).toBe("132");
});

it("reserves the saved drawer width before mount and only disables covered panes on mobile", () => {
  localStorage.setItem(key + "inspector", "499");
  localStorage.setItem(key + "sidebar", "250");
  const { root, sidebar, layout } = mountPanes();
  expect(root.style.getPropertyValue("--inspector-width")).toBe("499px");
  const inspector = document.createElement("aside");
  inspector.id = "inspector-pane";
  inspector.innerHTML = '<div data-resize="inspector"></div>';
  root.querySelector("main")!.append(inspector);
  layout();
  expect(root.style.getPropertyValue("--inspector-width")).toBe("499px");
  Object.defineProperty(root, "clientWidth", { value: 390 });
  layout();
  expect(sidebar.inert).toBe(true);
  expect(root.querySelector<HTMLElement>(".conversation")!.inert).toBe(true);
  inspector.remove();
  layout();
  expect(sidebar.inert).toBe(false);
  expect(root.querySelector<HTMLElement>(".conversation")!.inert).toBe(false);
});
