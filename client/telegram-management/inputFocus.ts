import { Mount, Component } from "@effect/ui";
import { Effect } from "effect";
export const selectOnFocus = Mount.make(
  "Select invitation URL",
  { args: {} },
  (node: HTMLInputElement) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const select = () => node.select();
        node.addEventListener("focus", select);
        return select;
      }),
      (select) => Effect.sync(() => node.removeEventListener("focus", select)),
    ).pipe(Effect.as(Component.noop)),
);
