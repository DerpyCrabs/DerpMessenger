import assert from "node:assert/strict";
import test from "node:test";
import { dismissDrawer } from "../ui/drawer-motion.ts";

test("opening again mid-exit cancels unmount, including rapid triple toggles", async (t) => {
  const oldStyle = globalThis.getComputedStyle;
  const oldMedia = globalThis.matchMedia;
  globalThis.matchMedia = () => ({ matches: false });
  globalThis.getComputedStyle = () => ({ transform: "none" });
  t.after(() => {
    if (oldStyle) globalThis.getComputedStyle = oldStyle;
    else delete globalThis.getComputedStyle;
    if (oldMedia) globalThis.matchMedia = oldMedia;
    else delete globalThis.matchMedia;
  });
  const animations = [];
  let closing = false;
  const drawer = {
    isConnected: true,
    classList: {
      toggle() {
        return (closing = !closing);
      },
      contains() {
        return closing;
      },
      remove() {
        closing = false;
      },
    },
    getAnimations() {
      const transition = Promise.withResolvers();
      animations.push(transition);
      return [{ finished: transition.promise }];
    },
  };
  const root = { dataset: {}, querySelector: () => drawer };
  const calls = [];
  dismissDrawer(root, () => calls.push(1));
  dismissDrawer(root, () => calls.push(99));
  assert.equal(closing, true, "repeated close must not reopen the drawer");
  for (const n of [2, 3]) dismissDrawer(root, () => calls.push(n), true);
  animations[0].resolve();
  await new Promise(setImmediate);
  assert.deepEqual(calls, []);
  animations[1].resolve();
  await new Promise(setImmediate);
  assert.deepEqual(calls, [3]);
  root.dataset.inputMode = "keyboard";
  dismissDrawer(root, () => calls.push(4));
  assert.deepEqual(calls, [3, 4]);
});
