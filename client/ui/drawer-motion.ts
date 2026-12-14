const pending = new WeakMap<HTMLElement, object>();

// Keep the drawer mounted until its exit transition finishes. A second toggle
// reverses the same transition from its current position.
export function dismissDrawer(root: HTMLElement, finish: () => void, toggle = false) {
  const drawer = root.querySelector<HTMLElement>(".inspector");
  if (
    !drawer ||
    root.dataset.inputMode === "keyboard" ||
    matchMedia("(prefers-reduced-motion: reduce)").matches
  ) {
    finish();
    return;
  }
  if (!toggle && drawer.classList.contains("drawer-closing")) return;
  const attempt = {};
  pending.set(drawer, attempt);
  if (drawer.classList.toggle("drawer-closing")) {
    void getComputedStyle(drawer).transform;
    Promise.allSettled(drawer.getAnimations().map((animation) => animation.finished)).then(() => {
      if (
        pending.get(drawer) === attempt &&
        drawer.isConnected &&
        drawer.classList.contains("drawer-closing")
      ) {
        drawer.classList.remove("drawer-closing");
        finish();
      }
    });
  }
}
