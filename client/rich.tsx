import type { Content } from "./ui/component";
import { sequence, list } from "effectweb";
import type { RichBlock, RichText, RichMessage } from "../telegram/src/domain/richMessage";
import type { TelegramTextFormat } from "../telegram/src/telegram/types";
import { parseTelegramLink } from "../telegram/src/ui/shared/telegramLink";
import { safeLink } from "./ui/safe-link";

function safeRichLink(url: unknown): string | undefined {
  const http = safeLink(url);
  if (http) return http;
  if (typeof url === "string") {
    const trimmed = url.trim();
    if (/^tg:\/\//i.test(trimmed) && parseTelegramLink(trimmed)) {
      return trimmed;
    }
  }
  return undefined;
}

const tags: Record<string, string> = {
  bold: "strong",
  italic: "em",
  underline: "u",
  strike: "s",
  code: "code",
  pre: "pre",
  subscript: "sub",
  superscript: "sup",
  marked: "mark",
  diff: "mark",
  blockquote: "blockquote",
  expandableBlockquote: "blockquote",
  diffInsert: "ins",
  diffDelete: "del",
  diffReplace: "mark",
};
function decorate(kind: string, child: Content, url?: string, rawSlice?: string, userId?: string) {
  const href = kind === "link" || kind === "textUrl" ? safeRichLink(url) : undefined;
  if (href) {
    return (
      <a
        href={href}
        target={href.startsWith("tg:") ? undefined : "_blank"}
        rel={href.startsWith("tg:") ? undefined : "noopener noreferrer"}
      >
        {child}
      </a>
    );
  }
  if (kind === "mention") {
    const uname = rawSlice ? /^@([A-Za-z0-9_]{3,64})$/.exec(rawSlice.trim())?.[1] : undefined;
    if (uname) {
      return (
        <a
          class="md-mention tg-mention"
          href={"https://t.me/" + uname}
          target="_blank"
          rel="noopener noreferrer"
        >
          {child}
        </a>
      );
    }
    return <span class="md-mention tg-mention">{child}</span>;
  }
  if (kind === "mentionName") {
    const numericId = userId ? userId.replace(/^u:/i, "") : "";
    if (/^[1-9]\d*$/.test(numericId)) {
      return (
        <a
          class="md-mention tg-mention"
          href={"tg://user?id=" + numericId}
          data-peer-id={userId || undefined}
        >
          {child}
        </a>
      );
    }
    return (
      <span class="md-mention tg-mention" data-peer-id={userId || undefined}>
        {child}
      </span>
    );
  }
  if (kind === "botCommand") {
    const cmd = rawSlice?.trim();
    if (cmd && cmd.startsWith("/")) {
      return (
        <button
          type="button"
          class="md-mention tg-command"
          data-action="insert-command"
          data-value={cmd}
        >
          {child}
        </button>
      );
    }
    return <span class="md-mention tg-command">{child}</span>;
  }
  if (kind === "spoiler")
    return (
      <details class="inline-spoiler">
        <summary>Spoiler</summary>
        {child}
      </details>
    );
  switch (tags[kind]) {
    case "strong":
      return <strong>{child}</strong>;
    case "em":
      return <em>{child}</em>;
    case "u":
      return <u>{child}</u>;
    case "s":
      return <s>{child}</s>;
    case "code":
      return <code>{child}</code>;
    case "pre":
      return <pre>{child}</pre>;
    case "sub":
      return <sub>{child}</sub>;
    case "sup":
      return <sup>{child}</sup>;
    case "mark":
      return <mark>{child}</mark>;
    case "blockquote":
      return <blockquote>{child}</blockquote>;
    case "ins":
      return <ins>{child}</ins>;
    case "del":
      return <del>{child}</del>;
    default:
      return child;
  }
}
const BLOCK_KINDS = new Set(["blockquote", "expandableBlockquote", "pre"]);

function renderInlineRanges(
  text: string,
  start: number,
  end: number,
  inlineRanges: readonly TelegramTextFormat[],
) {
  if (start >= end) return [];
  const active = inlineRanges.filter((r) => r.offset < end && r.offset + r.length > start);
  const cuts = Array.from(
    new Set([
      start,
      end,
      ...active
        .flatMap((r) => [Math.max(start, r.offset), Math.min(end, r.offset + r.length)])
        .filter((n) => Number.isSafeInteger(n) && n >= start && n <= end),
    ]),
  ).sort((a, b) => a - b);
  return cuts.slice(0, -1).map((from, i) => {
    const to = cuts[i + 1]!;
    const slice = text.slice(from, to);
    return active
      .filter((r) => r.offset <= from && r.offset + r.length >= to)
      .reduce<Content>(
        (value, r) =>
          decorate(r.kind, value, r.url, text.slice(r.offset, r.offset + r.length), r.userId),
        slice,
      );
  });
}

export function formatted(text: string, ranges: TelegramTextFormat[], trailing?: Content) {
  const valid = ranges.filter(
    (r) =>
      Number.isSafeInteger(r.offset) &&
      Number.isSafeInteger(r.length) &&
      r.length > 0 &&
      r.offset >= 0 &&
      r.offset < text.length,
  );
  const blockRanges = valid
    .filter((r) => BLOCK_KINDS.has(r.kind))
    .sort((a, b) => a.offset - b.offset || b.length - a.length);
  const inlineRanges = valid.filter((r) => !BLOCK_KINDS.has(r.kind));

  if (!blockRanges.length) {
    return (
      <p class={trailing ? "has-inline-meta" : ""}>
        {renderInlineRanges(text, 0, text.length, inlineRanges)}
        {trailing || false}
      </p>
    );
  }

  // Deduplicate/skip nested overlapping block ranges so each top-level block renders once
  const topBlocks: TelegramTextFormat[] = [];
  let lastEnd = 0;
  for (const b of blockRanges) {
    const start = Math.max(0, b.offset);
    const end = Math.min(text.length, b.offset + b.length);
    if (start < lastEnd || end <= start) continue;
    topBlocks.push({ ...b, offset: start, length: end - start });
    lastEnd = end;
  }

  const nodes: Content[] = [];
  let cursor = 0;
  for (const b of topBlocks) {
    const bStart = b.offset;
    const bEnd = b.offset + b.length;
    if (bStart > cursor) {
      const slice = text.slice(cursor, bStart);
      if (slice.trim()) {
        const trimStart = cursor + (slice.startsWith("\n") ? 1 : 0);
        const trimEnd = bStart - (slice.endsWith("\n") ? 1 : 0);
        if (trimEnd > trimStart) {
          nodes.push(<p>{renderInlineRanges(text, trimStart, trimEnd, inlineRanges)}</p>);
        }
      }
    }
    if (b.kind === "pre") {
      nodes.push(
        <pre class="md-pre">
          <code>{text.slice(bStart, bEnd)}</code>
        </pre>,
      );
    } else {
      nodes.push(
        <blockquote class="md-quote tg-quote">
          {renderInlineRanges(text, bStart, bEnd, inlineRanges)}
        </blockquote>,
      );
    }
    cursor = bEnd;
  }
  if (cursor < text.length) {
    const tail = text.slice(cursor);
    const trimStart = cursor + (tail.startsWith("\n") ? 1 : 0);
    if (trimStart < text.length && text.slice(trimStart).trim()) {
      nodes.push(
        <p class={trailing ? "has-inline-meta" : ""}>
          {renderInlineRanges(text, trimStart, text.length, inlineRanges)}
          {trailing || false}
        </p>,
      );
      trailing = undefined;
    }
  }
  return (
    <div class="tg-formatted">
      {nodes}
      {trailing || false}
    </div>
  );
}
function richButton(v: import("../telegram/src/telegram/types").TelegramBotButton, child: Content) {
  const command = v as typeof v & { row?: number; column?: number };
  if (command.row == null || command.column == null) return decorate("link", child, v.url);
  return (
    <button type="button" data-action="rich-bot" data-value={JSON.stringify(command)}>
      {child}
    </button>
  );
}
function inline(node?: RichText): Content {
  if (!node) return "";
  switch (node.kind) {
    case "text":
      return node.text;
    case "concat":
      return <span>{list(sequence(node.children), (n) => inline(n))}</span>;
    case "math":
      return <code>{node.source}</code>;
    case "customEmoji":
      return node.alt;
    case "command":
      return (
        <button type="button" data-action="insert-command" data-value={node.command}>
          {inline(node.child)}
        </button>
      );
    case "button":
      return richButton(node.button, inline(node.child));
    default:
      return decorate(node.kind, inline(node.child), node.kind === "link" ? node.url : undefined);
  }
}
function block(b: RichBlock): Content {
  switch (b.kind) {
    case "text":
      return <p>{inline(b.text)}</p>;
    case "heading":
      const text = inline(b.text);
      switch (b.level) {
        case 1:
          return <h1>{text}</h1>;
        case 2:
          return <h2>{text}</h2>;
        case 3:
          return <h3>{text}</h3>;
        case 4:
          return <h4>{text}</h4>;
        case 5:
          return <h5>{text}</h5>;
        default:
          return <h6>{text}</h6>;
      }
    case "pre":
      return <pre>{inline(b.text)}</pre>;
    case "divider":
      return <hr />;
    case "anchor":
      return false;
    case "author":
      return <small>{inline(b.author)}</small>;
    case "buttons":
      return <div>{list(sequence(b.buttons), (v) => richButton(v, v.text))}</div>;
    case "list":
      const items = list(sequence(b.items), (i) => (
        <li>
          {i.checkbox ? (i.checked ? "☑ " : "☐ ") : ""}
          {inline(i.text)}
          {list(sequence(i.blocks || []), (v) => block(v))}
        </li>
      ));
      return b.ordered ? <ol>{items}</ol> : <ul>{items}</ul>;
    case "quote":
      return (
        <blockquote>
          {list(sequence(b.blocks), (v) => block(v))}
          {inline(b.caption)}
        </blockquote>
      );
    case "details":
      return (
        <details open={b.open}>
          <summary>{inline(b.title)}</summary>
          {list(sequence(b.blocks), (v) => block(v))}
        </details>
      );
    case "table":
      return (
        <table>
          {b.title && <caption>{inline(b.title)}</caption>}
          <tbody>
            {list(sequence(b.rows), (r) => (
              <tr>
                {list(sequence(r), (c) =>
                  c.header ? (
                    <th colspan={c.colSpan || 1} rowspan={c.rowSpan || 1}>
                      {inline(c.text)}
                    </th>
                  ) : (
                    <td colspan={c.colSpan || 1} rowspan={c.rowSpan || 1}>
                      {inline(c.text)}
                    </td>
                  ),
                )}
              </tr>
            ))}
          </tbody>
        </table>
      );
    case "math":
      return <code>{b.source}</code>;
    case "media": {
      const url = safeLink((b.attachment as { url?: string } | undefined)?.url || b.url);
      const name = b.attachment?.name || b.mediaKind;
      const caption = inline(b.caption?.text);
      const credit = inline(b.caption?.credit);
      const hasCaption = Boolean(caption || credit);
      return (
        <figure class="rich-media">
          {url && b.mediaKind === "photo" ? (
            <a class="rich-photo-link" href={url} target="_blank" rel="noopener noreferrer">
              <img class="rich-photo" src={url} alt={name} loading="lazy" decoding="async" />
            </a>
          ) : url && (b.mediaKind === "audio" || b.mediaKind === "video") ? (
            b.mediaKind === "audio" ? (
              <audio src={url} controls preload="none" />
            ) : (
              <video src={url} controls preload="none" />
            )
          ) : url ? (
            decorate("link", name, url)
          ) : (
            <span class="rich-media-fallback">{name}</span>
          )}
          {hasCaption && (
            <figcaption>
              {caption || false}
              {credit ? (
                <small class="rich-media-credit">
                  {caption ? " " : ""}
                  {credit}
                </small>
              ) : (
                false
              )}
            </figcaption>
          )}
        </figure>
      );
    }
    case "group":
      return (
        <section>
          {list(sequence(b.blocks), (v) => block(v))}
          {inline(b.caption?.text)}
        </section>
      );
  }
}
export function richDocument(doc: RichMessage) {
  return (
    <article class="rich-document" dir={doc.rtl ? "rtl" : "auto"}>
      {list(sequence(doc.blocks), (b) => block(b))}
    </article>
  );
}
