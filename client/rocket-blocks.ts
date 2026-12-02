import {
  visibleBlocks,
  controls,
  choices,
  ref,
  dynamicKind,
  type KitBlock,
} from "../server/rocket/blocks.ts";

const array = (value: unknown): KitBlock[] =>
  Array.isArray(value) ? value.filter((v) => v && typeof v === "object") : [];
const txt = (obj: any): string =>
  typeof obj === "string" ? obj : typeof obj?.text === "string" ? obj.text : "";
function href(value: unknown) {
  if (typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
      return url.href;
  } catch {}
}
export function rocketBlocks(
  h: any,
  blocks: unknown,
  mid: string,
  view?: { id: string; appId: string; state: Record<string, Record<string, any>> },
  renderIcon?: (h: any, name: string) => any,
  trailingMeta?: any,
): any[] {
  function link(label: string, url: string) {
    return h.a
      .attr("href", url)
      .attr("target", "_blank")
      .attr("rel", "noopener noreferrer")
      .children(label);
  }
  function words(item: KitBlock) {
    const text = txt(item);
    if (item?.type !== "mrkdwn") return text;
    return text.split(/(<https?:\/\/[^<>]+>|\*[^*\n]+\*|`[^`\n]+`)/g).map((p: string) => {
      if (p.startsWith("<") && p.endsWith(">")) {
        const [url, label] = p.slice(1, -1).split("|");
        const safe = href(url);
        return safe ? link(label || url, safe) : p;
      }
      if (p.startsWith("*") && p.endsWith("*")) return h.strong.children(p.slice(1, -1));
      if (p.startsWith("`") && p.endsWith("`")) return h.code.children(p.slice(1, -1));
      return p;
    });
  }
  const renderText = (el: KitBlock) => [].concat(words(el) as any);
  function picture(el: KitBlock) {
    const url = href(el.imageUrl);
    return url
      ? h.img
          .attr("src", url)
          .attr("loading", "lazy")
          .attr("referrerpolicy", "no-referrer")
          .attr("alt", el.altText || "")
      : txt(el.altText);
  }
  function control(source: KitBlock, owning?: KitBlock) {
    const el = view
      ? { appId: view.appId, blockId: owning?.blockId ?? "default", ...source }
      : source;
    const value = view?.state?.[el.blockId]?.[el.actionId];
    if (value !== undefined) {
      el.initialValue = value;
      el.initialOption = undefined;
      el.initialOptions = undefined;
      el.initialDate = value;
      el.initialTime = value;
    }
    if (el.type === "image") return picture(el);
    const key = ref(el);
    const label =
      txt(el.text) || txt(el.placeholder) || txt(el.label) || el.actionId || "Choose an option";
    if (!key || !mid) return h.span.children(label);
    const data = JSON.stringify({ mid, ...key, viewId: view?.id });
    const setup = (node: any) => node.attr("data-rocket-input", data).attr("aria-label", label);
    if (dynamicKind(el.type))
      return h.button
        .attr("type", "button")
        .attr("data-action", "rocket-picker")
        .attr("data-value", data)
        .attr("aria-label", label)
        .children(value?.length ? String(value) : label);
    if (el.type === "plain_text_input") {
      const node = el.multiline
        ? h.textarea.children(el.initialValue ?? "")
        : h.input.attr("type", "text").attr("value", el.initialValue ?? "");
      return setup(node.attr("placeholder", txt(el.placeholder)));
    }
    if (el.type === "button" || el.type === "icon_button") {
      const url = href(el.url);
      if (el.url && !url) return h.span.children(label);
      // URL navigation occurs after confirmation when the element requests one.
      const node =
        url && !el.confirm ? link(label, url) : h.button.attr("type", "button").children(label);
      return node
        .attr("data-action", "rocket-block")
        .attr("data-value", data)
        .attr("data-kit-value", el.value ?? "");
    }
    if (["datepicker", "time_picker"].includes(el.type))
      return setup(
        h.input
          .attr("type", el.type === "datepicker" ? "date" : "time")
          .attr("value", el.initialDate || el.initialTime || ""),
      );
    if (["checkbox", "toggle_switch", "radio_button"].includes(el.type))
      return h.div.children(
        ...choices(el).map((o) => {
          let input = setup(
            h.input
              .attr("type", el.type === "radio_button" ? "radio" : "checkbox")
              .attr("name", mid + key.blockId + key.actionId)
              .attr("value", o.value),
          ).attr("aria-label", txt(o.text));
          if (
            el.initialValue === o.value ||
            el.initialOption?.value === o.value ||
            (Array.isArray(el.initialValue) && el.initialValue.includes(o.value)) ||
            (Array.isArray(el.initialOption) &&
              el.initialOption.some((v: any) => v?.value === o.value)) ||
            (Array.isArray(el.initialOptions) &&
              el.initialOptions.some((v: any) => v?.value === o.value))
          )
            input = input.attr("checked", "");
          return h.label.children(input, txt(o.text));
        }),
      );
    if (["static_select", "multi_static_select", "overflow", "linear_scale"].includes(el.type)) {
      let node = setup(h.select);
      const multi = el.type === "multi_static_select";
      if (multi) node = node.attr("multiple", "");
      const options =
        el.type === "linear_scale"
          ? Array.from(
              { length: Math.min(100, Math.max(0, (el.maxValue ?? 10) - (el.minValue ?? 0) + 1)) },
              (_, i) => ({
                value: String(i + (el.minValue ?? 0)),
                text: String(i + (el.minValue ?? 0)),
              }),
            )
          : choices(el);
      return node.children(
        !multi &&
          h.option.attr("value", "").attr("disabled", "").attr("selected", "").children(label),
        ...options.map((o) => {
          let entry = h.option.attr("value", o.value);
          if (
            String(el.initialValue ?? el.initialOption?.value ?? "") === o.value ||
            (Array.isArray(el.initialValue) && el.initialValue.includes(o.value)) ||
            (Array.isArray(el.initialOption) &&
              el.initialOption.some((v: any) => v?.value === o.value)) ||
            (Array.isArray(el.initialOptions) &&
              el.initialOptions.some((v: any) => v?.value === o.value))
          )
            entry = entry.attr("selected", "");
          return entry.children(txt(o.text));
        }),
      );
    }
    return h.span.children(label);
  }
  return visibleBlocks(blocks).map((b) => {
    switch (b.type) {
      case "input":
        return (
          view &&
          b.element &&
          h.label
            .class("rocket-block-section")
            .children(
              h.span.children(txt(b.label)),
              control(b.element, b),
              b.hint && h.small.children(txt(b.hint)),
            )
        );
      case "divider":
        return h.hr;
      case "image":
        return h.figure.children(picture(b), b.title && h.figcaption.children(txt(b.title)));
      case "actions":
        return h.div
          .class("rocket-block-actions")
          .children(...controls(b).map((el) => control(el, b)));
      case "context":
        return h.small.children(
          ...array(b.elements).flatMap((el: any) =>
            el.type === "image" ? [picture(el)] : [...renderText(el), " "],
          ),
        );
      case "section":
      case "callout":
        return h.div
          .class("rocket-block-section")
          .children(
            b.title && h.strong.children(txt(b.title)),
            b.text && h.p.children(...renderText(b.text)),
            ...array(b.fields).map((f: any) => h.p.children(...renderText(f))),
            ...controls(b).map((el) => control(el, b)),
          );
      case "preview":
        return h.blockquote.children(
          h.strong.children(...array(b.title).flatMap(renderText)),
          h.p.children(...array(b.description).flatMap(renderText)),
          href(b.externalUrl) && link("Open preview", b.externalUrl),
          b.footer && rocketBlocks(h, [b.footer], "")[0],
        );
      case "info_card":
        return h.div.children(
          ...array(b.rows).map((r: any) => h.p.children(...array(r.elements).flatMap(renderText))),
        );
      case "video_conf": {
        const callId = typeof b.callId === "string" ? b.callId : "";
        const info = b.info && typeof b.info === "object" ? b.info : undefined;
        const safeUrl = href(info?.url);
        const title = txt(info?.title) || "Video conference";
        const host = (() => {
          if (!safeUrl) return "";
          try {
            return new URL(safeUrl).host;
          } catch {
            return "";
          }
        })();
        const providerLabel = host || (typeof info?.providerName === "string" ? info.providerName : "");
        const users: { id?: string; name?: string; username?: string; avatar?: string }[] =
          Array.isArray(info?.users) ? info.users : [];
        const ended = Boolean(info?.ended);
        const glyph = (name: string) => (renderIcon ? renderIcon(h, name) : false);
        const personInitials = (name: string) =>
          name
            .trim()
            .split(/\s+/)
            .slice(0, 2)
            .map((part) => Array.from(part)[0] || "")
            .join("")
            .toUpperCase() || "?";
        const participantsNode =
          users.length > 0
            ? h.span
                .class("vc-participants-trigger hover-people-trigger")
                .attr("tabindex", "0")
                .children(
                  h.span
                    .class("vc-participants-label")
                    .children(`${users.length} ${users.length === 1 ? "participant" : "participants"}`),
                  h.div
                    .class("hover-people-popover")
                    .attr("role", "tooltip")
                    .children(
                      h.div
                        .class("hover-people-head")
                        .children(`Participants (${users.length})`),
                      h.div.class("hover-people-list").children(
                        ...users.map((u, idx) => {
                          const displayName = u.name || u.username || "Participant";
                          const tone = (displayName.charCodeAt(0) || 0) % 4;
                          const avatarSrc =
                            typeof u.avatar === "string" && u.avatar.startsWith("/api/accounts/")
                              ? u.avatar
                              : undefined;
                          return h.div
                            .key(u.id || u.username || String(idx))
                            .class("hover-people-row")
                            .children(
                              h.span
                                .class("hover-people-avatar tone" + tone)
                                .children(
                                  h.span.children(personInitials(displayName)),
                                  avatarSrc &&
                                    h.img
                                      .class("telegram-avatar-image")
                                      .attr("src", avatarSrc)
                                      .attr("alt", "")
                                      .attr("loading", "lazy"),
                                ),
                              h.span.class("hover-people-name").children(displayName),
                            );
                        }),
                      ),
                    ),
                )
            : false;
        return h.div
          .class("rocket-videoconf-card" + (ended ? " ended" : ""))
          .children(
            h.div.class("rocket-videoconf-head").children(
              h.span.class("rocket-videoconf-icon").children(glyph("video")),
              h.div.class("rocket-videoconf-copy").children(
                h.div.class("rocket-videoconf-title-row").children(
                  h.strong.children(title),
                  info &&
                    h.span
                      .class("rocket-videoconf-status " + (ended ? "ended" : "active"))
                      .children(ended ? "Ended" : "Live"),
                ),
                (providerLabel || participantsNode) &&
                  h.div.class("rocket-videoconf-sub").children(
                    providerLabel && h.span.children(providerLabel),
                    providerLabel && participantsNode && h.span.class("vc-dot").children("·"),
                    participantsNode,
                  ),
              ),
            ),
            (callId || safeUrl || trailingMeta) &&
              h.div.class("rocket-videoconf-actions").children(
                callId
                  ? h.button
                      .attr("type", "button")
                      .class("rocket-videoconf-join")
                      .attr("data-action", "rocket-videoconf-join")
                      .attr("data-value", callId)
                      .attr("data-url", safeUrl || "")
                      .children(glyph("video"), h.span.children(ended ? "Rejoin call" : "Join call"))
                  : false,
                safeUrl &&
                  h.a
                    .class("rocket-videoconf-link")
                    .attr("href", safeUrl)
                    .attr("target", "_blank")
                    .attr("rel", "noopener noreferrer")
                    .children(glyph("link"), h.span.children(host || "Open link")),
                trailingMeta && h.span.class("rocket-videoconf-meta").children(trailingMeta),
              ),
          );
      }
      default:
        return false;
    }
  });
}
