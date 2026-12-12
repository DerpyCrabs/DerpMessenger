const icons = import.meta.glob("./icons/*.svg", {
  eager: true,
  import: "default",
  query: "?url&inline",
}) as Record<string, string>;

export function icon(name: string, extra = "", title?: string) {
  return (
    <span
      class={["icon", extra].filter(Boolean).join(" ") || undefined}
      title={title}
      aria-hidden="true"
      style={"--icon:url(" + JSON.stringify(icons["./icons/" + name + ".svg"]) + ")"}
    />
  );
}

export function button(label: string, action: string, value = "", cls = "") {
  return (
    <button type="button" data-action={action} data-value={value} class={cls}>
      {label}
    </button>
  );
}

export function tool(
  name: string,
  label: string,
  action: string,
  value = "",
  cls = "",
  disabled = false,
) {
  return (
    <button
      disabled={disabled}
      tabindex={disabled ? -1 : undefined}
      type="button"
      data-action={action}
      data-value={value}
      class={"tool " + cls}
      aria-label={label}
      title={label}
    >
      {icon(name)}
    </button>
  );
}

export function panelRow(glyph: string, label: string, action: string, value = "") {
  return (
    <button type="button" data-action={action} data-value={value} class="inspector-row">
      {icon(glyph)}
      <span class="row-label">{label}</span>
    </button>
  );
}
