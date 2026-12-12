import type { JSX } from "effectweb";
export type Content = JSX.Element;
type Tagged = { readonly _tag: string };
export type Actions<E extends Tagged> = {
  [K in E["_tag"]]: keyof Omit<Extract<E, { _tag: K }>, "_tag"> extends never
    ? () => void
    : (input: Omit<Extract<E, { _tag: K }>, "_tag">) => void;
};
