import { Effect } from "effect";
import { mount, view, type JSX } from "effectweb";

type Match = (el: Element) => boolean;
function inspect(el: Element) {
  return {
    el,
    tag: el.localName,
    attrs: Object.fromEntries([...el.attributes].map((a) => [a.name, a.value])),
    props: { value: (el as HTMLInputElement).value },
    get children(): ReturnType<typeof inspect>[] {
      return [...el.children].map(inspect);
    },
  };
}
type Item = ReturnType<typeof inspect>;

export const Locator = {
  attr:
    (name: string, value?: string): Match =>
    (el) =>
      value === undefined ? el.hasAttribute(name) : el.getAttribute(name) === value,
  tag:
    (tag: string): Match =>
    (el) =>
      el.localName === tag,
  text:
    (text: string): Match =>
    (el) =>
      el.textContent === text && ![...el.children].some((child) => child.textContent === text),
  textOf: (item: Item) => item.el.textContent,
  inside:
    (outer: Match, inner: Match): Match =>
    (el) => {
      if (!inner(el)) return false;
      for (let parent = el.parentElement; parent; parent = parent.parentElement)
        if (outer(parent)) return true;
      return false;
    },
  fire: ({ el }: Item, name: string, fields = {}) => {
    Object.assign(el, fields);
    el.dispatchEvent(new Event(name, { bubbles: true, cancelable: true }));
  },
};

export const TestHost = {
  settle: Effect.yieldNow,
  mount: (content: JSX.Element) =>
    Effect.gen(function* () {
      const root = document.createElement("div");
      document.body.append(root);
      yield* Effect.addFinalizer(() => Effect.sync(() => root.remove()));
      yield* Effect.acquireRelease(
        Effect.sync(() =>
          mount(
            root,
            view((input: { content: JSX.Element }) => input.content),
            { content },
          ),
        ),
        (mounted) => mounted.close(),
      );
      const all = (match: Match) => [...root.querySelectorAll("*")].filter(match).map(inspect);
      return {
        all,
        query: (match: Match) => all(match).at(0),
        get(match: Match) {
          const item = all(match).at(0);
          if (!item) throw new Error("No matching element in " + root.innerHTML.slice(0, 400));
          return item;
        },
        text: () => root.textContent,
      };
    }),
};
