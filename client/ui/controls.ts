import type { Html } from "@effect/ui/html";

export type ViewHelper<Msg = any> = Html.H<Msg>;

const icons = import.meta.glob("./icons/*.svg", {
  eager: true,
  import: "default",
  query: "?url&inline",
}) as Record<string, string>;

export function icon<Msg>(h: ViewHelper<Msg>, name: string) {
  return h.span
    .class("icon")
    .attr("aria-hidden", "true")
    .attr("style", "--icon:url(" + JSON.stringify(icons["./icons/" + name + ".svg"]) + ")");
}

export function button<Msg>(
  h: ViewHelper<Msg>,
  label: string,
  action: string,
  value = "",
  cls = "",
) {
  return h.button
    .attr("type", "button")
    .attr("data-action", action)
    .attr("data-value", value)
    .class(cls)
    .children(label);
}

export function tool<Msg>(
  h: ViewHelper<Msg>,
  name: string,
  label: string,
  action: string,
  value = "",
  cls = "",
) {
  return button(h, "", action, value, "tool " + cls)
    .attr("aria-label", label)
    .attr("title", label)
    .children(icon(h, name));
}

export function panelRow<Msg>(
  h: ViewHelper<Msg>,
  glyph: string,
  label: string,
  action: string,
  value = "",
) {
  return button(h, "", action, value, "inspector-row").children(
    icon(h, glyph),
    h.span.class("row-label").children(label),
  );
}
