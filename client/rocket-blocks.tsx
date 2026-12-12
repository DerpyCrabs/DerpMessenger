import { sequence, list } from "effectweb";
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
  blocks: unknown,
  mid: string,
  view?: { id: string; appId: string; state: Record<string, Record<string, any>> },
  renderIcon?: (name: string) => any,
  trailingMeta?: any,
): import("effectweb").JSX.Element {
  function link(label: string, url: string) {
    return (
      <a href={url} target="_blank" rel="noopener noreferrer">
        {label}
      </a>
    );
  }
  function words(item: KitBlock) {
    const text = txt(item);
    if (item?.type !== "mrkdwn") return text;
    return list(
      sequence(text.split(/(<https?:\/\/[^<>]+>|\*[^*\n]+\*|`[^`\n]+`)/g)),
      (p: string) => {
        if (p.startsWith("<") && p.endsWith(">")) {
          const [url, label] = p.slice(1, -1).split("|");
          const safe = href(url);
          return safe ? link(label || url, safe) : p;
        }
        if (p.startsWith("*") && p.endsWith("*")) return <strong>{p.slice(1, -1)}</strong>;
        if (p.startsWith("`") && p.endsWith("`")) return <code>{p.slice(1, -1)}</code>;
        return p;
      },
    );
  }
  const renderText = (el: KitBlock) => [].concat(words(el) as any);
  function picture(el: KitBlock) {
    const url = href(el.imageUrl);
    return url ? (
      <img src={url} loading="lazy" referrerpolicy="no-referrer" alt={el.altText || ""} />
    ) : (
      txt(el.altText)
    );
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
    if (!key || !mid) return <span>{label}</span>;
    const data = JSON.stringify({ mid, ...key, viewId: view?.id });
    const field = { "data-rocket-input": data, "aria-label": label };
    if (dynamicKind(el.type))
      return (
        <button type="button" data-action="rocket-picker" data-value={data} aria-label={label}>
          {value?.length ? String(value) : label}
        </button>
      );
    if (el.type === "plain_text_input") {
      return el.multiline ? (
        <textarea {...field} placeholder={txt(el.placeholder)}>
          {el.initialValue ?? ""}
        </textarea>
      ) : (
        <input
          {...field}
          type="text"
          value={el.initialValue ?? ""}
          placeholder={txt(el.placeholder)}
        />
      );
    }
    if (el.type === "button" || el.type === "icon_button") {
      const url = href(el.url);
      if (el.url && !url) return <span>{label}</span>;
      // URL navigation occurs after confirmation when the element requests one.
      const attrs = {
        "data-action": "rocket-block",
        "data-value": data,
        "data-kit-value": el.value ?? "",
      };
      return url && !el.confirm ? (
        <a {...attrs} href={url} target="_blank" rel="noopener noreferrer">
          {label}
        </a>
      ) : (
        <button {...attrs} type="button">
          {label}
        </button>
      );
    }
    if (["datepicker", "time_picker"].includes(el.type))
      return (
        <input
          {...field}
          type={el.type === "datepicker" ? "date" : "time"}
          value={el.initialDate || el.initialTime || ""}
        />
      );
    if (["checkbox", "toggle_switch", "radio_button"].includes(el.type))
      return (
        <div>
          {list(
            choices(el),
            (o) => o.value,
            (o) => {
              const input = (
                <input
                  {...field}
                  aria-label={txt(o.text)}
                  type={el.type === "radio_button" ? "radio" : "checkbox"}
                  name={mid + key.blockId + key.actionId}
                  value={o.value}
                  checked={
                    el.initialValue === o.value ||
                    el.initialOption?.value === o.value ||
                    (Array.isArray(el.initialValue) && el.initialValue.includes(o.value)) ||
                    (Array.isArray(el.initialOption) &&
                      el.initialOption.some((v: any) => v?.value === o.value)) ||
                    (Array.isArray(el.initialOptions) &&
                      el.initialOptions.some((v: any) => v?.value === o.value))
                  }
                />
              );
              return (
                <label>
                  {input}
                  {txt(o.text)}
                </label>
              );
            },
          )}
        </div>
      );
    if (["static_select", "multi_static_select", "overflow", "linear_scale"].includes(el.type)) {
      const multi = el.type === "multi_static_select";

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
      return (
        <select {...field} multiple={multi}>
          {!multi && (
            <option value="" disabled={true} selected={true}>
              {label}
            </option>
          )}
          {list(
            options,
            (o) => o.value,
            (o) => {
              const selected =
                String(el.initialValue ?? el.initialOption?.value ?? "") === o.value ||
                (Array.isArray(el.initialValue) && el.initialValue.includes(o.value)) ||
                (Array.isArray(el.initialOption) &&
                  el.initialOption.some((v: any) => v?.value === o.value)) ||
                (Array.isArray(el.initialOptions) &&
                  el.initialOptions.some((v: any) => v?.value === o.value));
              return (
                <option value={o.value} selected={selected}>
                  {txt(o.text)}
                </option>
              );
            },
          )}
        </select>
      );
    }
    return <span>{label}</span>;
  }
  return list(sequence(visibleBlocks(blocks)), (b) => {
    switch (b.type) {
      case "input":
        return (
          view &&
          b.element && (
            <label class="rocket-block-section">
              <span>{txt(b.label)}</span>
              {control(b.element, b)}
              {b.hint && <small>{txt(b.hint)}</small>}
            </label>
          )
        );
      case "divider":
        return <hr />;
      case "image":
        return (
          <figure>
            {picture(b)}
            {b.title && <figcaption>{txt(b.title)}</figcaption>}
          </figure>
        );
      case "actions":
        return <div class="rocket-block-actions">{controls(b).map((el) => control(el, b))}</div>;
      case "context":
        return (
          <small>
            {array(b.elements).flatMap((el: any) =>
              el.type === "image" ? [picture(el)] : [...renderText(el), " "],
            )}
          </small>
        );
      case "section":
      case "callout":
        return (
          <div class="rocket-block-section">
            {b.title && <strong>{txt(b.title)}</strong>}
            {b.text && <p>{renderText(b.text)}</p>}
            {list(sequence(array(b.fields)), (f: any) => (
              <p>{renderText(f)}</p>
            ))}
            {controls(b).map((el) => control(el, b))}
          </div>
        );
      case "preview":
        return (
          <blockquote>
            <strong>{array(b.title).flatMap(renderText)}</strong>
            <p>{array(b.description).flatMap(renderText)}</p>
            {href(b.externalUrl) && link("Open preview", b.externalUrl)}
            {b.footer && rocketBlocks([b.footer], "")}
          </blockquote>
        );
      case "info_card":
        return (
          <div>
            {list(sequence(array(b.rows)), (r: any) => (
              <p>{array(r.elements).flatMap(renderText)}</p>
            ))}
          </div>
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
        const providerLabel =
          host || (typeof info?.providerName === "string" ? info.providerName : "");
        const users: { id?: string; name?: string; username?: string; avatar?: string }[] =
          Array.isArray(info?.users) ? info.users : [];
        const ended = Boolean(info?.ended);
        const glyph = (name: string) => (renderIcon ? renderIcon(name) : false);
        const personInitials = (name: string) =>
          name
            .trim()
            .split(/\s+/)
            .slice(0, 2)
            .map((part) => Array.from(part)[0] || "")
            .join("")
            .toUpperCase() || "?";
        const participantsNode =
          users.length > 0 ? (
            <span class="vc-participants-trigger hover-people-trigger" tabindex={0}>
              <span class="vc-participants-label">{`${users.length} ${users.length === 1 ? "participant" : "participants"}`}</span>
              <div class="hover-people-popover" role="tooltip">
                <div class="hover-people-head">{`Participants (${users.length})`}</div>
                <div class="hover-people-list">
                  {list(
                    users,
                    (u, idx) => u.id || u.username || String(idx),
                    (u) => {
                      const displayName = u.name || u.username || "Participant";
                      const tone = (displayName.charCodeAt(0) || 0) % 4;
                      const avatarSrc =
                        typeof u.avatar === "string" && u.avatar.startsWith("/api/accounts/")
                          ? u.avatar
                          : undefined;
                      return (
                        <div class="hover-people-row">
                          <span class={"hover-people-avatar tone" + tone}>
                            <span>{personInitials(displayName)}</span>
                            {avatarSrc && (
                              <img
                                class="telegram-avatar-image"
                                src={avatarSrc}
                                alt=""
                                loading="lazy"
                              />
                            )}
                          </span>
                          <span class="hover-people-name">{displayName}</span>
                        </div>
                      );
                    },
                  )}
                </div>
              </div>
            </span>
          ) : (
            false
          );
        return (
          <div class={"rocket-videoconf-card" + (ended ? " ended" : "")}>
            <div class="rocket-videoconf-head">
              <span class="rocket-videoconf-icon">{glyph("video")}</span>
              <div class="rocket-videoconf-copy">
                <div class="rocket-videoconf-title-row">
                  <strong>{title}</strong>
                  {info && (
                    <span class={"rocket-videoconf-status " + (ended ? "ended" : "active")}>
                      {ended ? "Ended" : "Live"}
                    </span>
                  )}
                </div>
                {(providerLabel || participantsNode) && (
                  <div class="rocket-videoconf-sub">
                    {providerLabel && <span>{providerLabel}</span>}
                    {providerLabel && participantsNode && <span class="vc-dot">{"·"}</span>}
                    {participantsNode}
                  </div>
                )}
              </div>
            </div>
            {(callId || safeUrl || trailingMeta) && (
              <div class="rocket-videoconf-actions">
                {callId ? (
                  <button
                    type="button"
                    class="rocket-videoconf-join"
                    data-action="rocket-videoconf-join"
                    data-value={callId}
                    data-url={safeUrl || ""}
                  >
                    {glyph("video")}
                    <span>{ended ? "Rejoin call" : "Join call"}</span>
                  </button>
                ) : (
                  false
                )}
                {safeUrl && (
                  <a
                    class="rocket-videoconf-link"
                    href={safeUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {glyph("link")}
                    <span>{host || "Open link"}</span>
                  </a>
                )}
                {trailingMeta && <span class="rocket-videoconf-meta">{trailingMeta}</span>}
              </div>
            )}
          </div>
        );
      }
      default:
        return false;
    }
  });
}
