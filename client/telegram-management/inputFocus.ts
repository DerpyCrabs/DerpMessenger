import { domMount } from "effectweb";

import { Effect } from "effect";
export const selectOnFocus = domMount((node: HTMLInputElement) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const select = () => node.select();
      node.addEventListener("focus", select);
      return select;
    }),
    (select) => Effect.sync(() => node.removeEventListener("focus", select)),
  ).pipe(Effect.as(undefined)),
);
