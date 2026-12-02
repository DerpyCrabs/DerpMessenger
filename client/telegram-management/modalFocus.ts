import { Component, Mount } from "@effect/ui";
import { Effect } from "effect";
import { activateFocusScope } from "../../telegram/src/ui/shared/focusScope";

/** Portals and inline overlays both need to isolate interaction outside the dialog. */
export const modalFocus = Mount.make(
  "Dialog focus and dismissal",
  { args: {} },
  (root: HTMLElement) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const siblings: HTMLElement[] = [];
        for (let el: HTMLElement | null = root; el?.parentElement; el = el.parentElement) {
          for (const sibling of el.parentElement.children)
            if (sibling !== el && sibling instanceof HTMLElement) siblings.push(sibling);
          if (el.parentElement === document.body) break;
        }
        const close = () =>
          root.querySelector<HTMLButtonElement>('[aria-label="Close dialog"]')?.click();
        const release = activateFocusScope({ root, modal: true, close, inert: siblings });
        const backdrop = (event: PointerEvent) => {
          if (event.target === root) close();
        };
        root.addEventListener("pointerdown", backdrop);
        return () => {
          root.removeEventListener("pointerdown", backdrop);
          release();
        };
      }),
      (dispose) => Effect.sync(dispose),
    ).pipe(Effect.as(Component.noop)),
);
