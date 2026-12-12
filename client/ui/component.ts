import { list, type JSX } from "effectweb";
export type Content = JSX.Element;
type Tagged = { readonly _tag: string };
export type Actions<E extends Tagged> = {
  [K in E["_tag"]]: keyof Omit<Extract<E, { _tag: K }>, "_tag"> extends never
    ? () => void
    : (input: Omit<Extract<E, { _tag: K }>, "_tag">) => void;
};

// Evaluate controller output before list compares its captures. The controller itself
// keeps its identity when its queue, filters or child dialogs change.
export function keyedContent(identity: string, content: Content): Content {
  return list([identity], () => content);
}
