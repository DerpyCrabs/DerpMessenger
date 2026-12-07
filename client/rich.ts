import type { RichBlock, RichText, RichMessage } from "../telegram/src/domain/richMessage";
import type { TelegramTextFormat } from "../telegram/src/telegram/types";
import { parseTelegramLink } from "../telegram/src/ui/shared/telegramLink";
import { safeLink } from "./ui/safe-link";
import { button } from "./ui/controls";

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
function decorate(
  h: any,
  kind: string,
  child: any,
  url?: string,
  rawSlice?: string,
  userId?: string,
) {
  const href = kind === "link" || kind === "textUrl" ? safeRichLink(url) : undefined;
  if (href) {
    const link = h.a.attr("href", href);
    return (/^tg:\/\//i.test(href)
      ? link
      : link.attr("target", "_blank").attr("rel", "noopener noreferrer")
    ).children(child);
  }
  if (kind === "mention") {
    const uname = rawSlice ? /^@([A-Za-z0-9_]{3,64})$/.exec(rawSlice.trim())?.[1] : undefined;
    if (uname) {
      return h.a
        .class("md-mention tg-mention")
        .attr("href", "https://t.me/" + uname)
        .attr("target", "_blank")
        .attr("rel", "noopener noreferrer")
        .children(child);
    }
    return h.span.class("md-mention tg-mention").children(child);
  }
  if (kind === "mentionName") {
    const numericId = userId ? userId.replace(/^u:/i, "") : "";
    if (/^[1-9]\d*$/.test(numericId)) {
      return h.a
        .class("md-mention tg-mention")
        .attr("href", "tg://user?id=" + numericId)
        .attr("data-peer-id", userId || undefined)
        .children(child);
    }
    return h.span
      .class("md-mention tg-mention")
      .attr("data-peer-id", userId || undefined)
      .children(child);
  }
  if (kind === "botCommand") {
    const cmd = rawSlice?.trim();
    if (cmd && cmd.startsWith("/")) {
      return h.button
        .attr("type", "button")
        .class("md-mention tg-command")
        .attr("data-action", "insert-command")
        .attr("data-value", cmd)
        .children(child);
    }
    return h.span.class("md-mention tg-command").children(child);
  }
  if (kind === "spoiler")
    return h.details.class("inline-spoiler").children(h.summary.children("Spoiler"), child);
  return tags[kind] ? h[tags[kind]].children(child) : child;
}
const BLOCK_KINDS = new Set(["blockquote", "expandableBlockquote", "pre"]);

function renderInlineRanges(
  h: any,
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
      .reduce<any>(
        (value, r) => decorate(h, r.kind, value, r.url, text.slice(r.offset, r.offset + r.length), r.userId),
        slice,
      );
  });
}

export function formatted(h: any, text: string, ranges: TelegramTextFormat[], trailing?: any) {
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
    return h.p
      .class(trailing ? "has-inline-meta" : "")
      .children(...renderInlineRanges(h, text, 0, text.length, inlineRanges), trailing || false);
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

  const nodes: any[] = [];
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
          nodes.push(h.p.children(...renderInlineRanges(h, text, trimStart, trimEnd, inlineRanges)));
        }
      }
    }
    if (b.kind === "pre") {
      nodes.push(h.pre.class("md-pre").children(h.code.children(text.slice(bStart, bEnd))));
    } else {
      nodes.push(
        h.blockquote
          .class("md-quote tg-quote")
          .children(...renderInlineRanges(h, text, bStart, bEnd, inlineRanges)),
      );
    }
    cursor = bEnd;
  }
  if (cursor < text.length) {
    const tail = text.slice(cursor);
    const trimStart = cursor + (tail.startsWith("\n") ? 1 : 0);
    if (trimStart < text.length && text.slice(trimStart).trim()) {
      nodes.push(
        h.p
          .class(trailing ? "has-inline-meta" : "")
          .children(...renderInlineRanges(h, text, trimStart, text.length, inlineRanges), trailing || false),
      );
      trailing = undefined;
    }
  }
  return h.div.class("tg-formatted").children(...nodes, trailing || false);
}
function richButton(
  h: any,
  v: import("../telegram/src/telegram/types").TelegramBotButton,
  child: any,
) {
  const command = v as typeof v & { row?: number; column?: number };
  if (command.row == null || command.column == null) return decorate(h, "link", child, v.url);
  return button(h, "", "rich-bot", JSON.stringify(command)).children(child);
}
function inline(h: any, node?: RichText): any {
  if (!node) return "";
  switch (node.kind) {
    case "text":
      return node.text;
    case "concat":
      return h.span.children(...node.children.map((n) => inline(h, n)));
    case "math":
      return h.code.children(node.source);
    case "customEmoji":
      return node.alt;
    case "command":
      return button(h, "", "insert-command", node.command).children(inline(h, node.child));
    case "button":
      return richButton(h, node.button, inline(h, node.child));
    default:
      return decorate(
        h,
        node.kind,
        inline(h, node.child),
        node.kind === "link" ? node.url : undefined,
      );
  }
}
function block(h: any, b: RichBlock): any {
  switch (b.kind) {
    case "text":
      return h.p.children(inline(h, b.text));
    case "heading":
      return h["h" + b.level].children(inline(h, b.text));
    case "pre":
      return h.pre.children(inline(h, b.text));
    case "divider":
      return h.hr;
    case "anchor":
      return false;
    case "author":
      return h.small.children(inline(h, b.author));
    case "buttons":
      return h.div.children(...b.buttons.map((v) => richButton(h, v, v.text)));
    case "list":
      return (b.ordered ? h.ol : h.ul).children(
        ...b.items.map((i) =>
          h.li.children(
            i.checkbox ? (i.checked ? "☑ " : "☐ ") : "",
            inline(h, i.text),
            ...(i.blocks || []).map((v) => block(h, v)),
          ),
        ),
      );
    case "quote":
      return h.blockquote.children(...b.blocks.map((v) => block(h, v)), inline(h, b.caption));
    case "details":
      return (b.open ? h.details.attr("open", "") : h.details).children(
        h.summary.children(inline(h, b.title)),
        ...b.blocks.map((v) => block(h, v)),
      );
    case "table":
      return h.table.children(
        b.title && h.caption.children(inline(h, b.title)),
        h.tbody.children(
          ...b.rows.map((r) =>
            h.tr.children(
              ...r.map((c) =>
                (c.header ? h.th : h.td)
                  .attr("colspan", c.colSpan || 1)
                  .attr("rowspan", c.rowSpan || 1)
                  .children(inline(h, c.text)),
              ),
            ),
          ),
        ),
      );
    case "math":
      return h.code.children(b.source);
    case "media": {
      const url = safeLink((b.attachment as { url?: string } | undefined)?.url || b.url);
      const name = b.attachment?.name || b.mediaKind;
      const caption = inline(h, b.caption?.text);
      const credit = inline(h, b.caption?.credit);
      const hasCaption = Boolean(caption || credit);
      return h.figure.class("rich-media").children(
        url && b.mediaKind === "photo"
          ? h.a
              .class("rich-photo-link")
              .attr("href", url)
              .attr("target", "_blank")
              .attr("rel", "noopener noreferrer")
              .children(
                h.img
                  .class("rich-photo")
                  .attr("src", url)
                  .attr("alt", name)
                  .attr("loading", "lazy")
                  .attr("decoding", "async"),
              )
          : url && (b.mediaKind === "audio" || b.mediaKind === "video")
            ? h[b.mediaKind].attr("src", url).attr("controls", "").attr("preload", "none")
            : url
              ? decorate(h, "link", name, url)
              : h.span.class("rich-media-fallback").children(name),
        hasCaption &&
          h.figcaption.children(
            caption || false,
            credit ? h.small.class("rich-media-credit").children(caption ? " " : "", credit) : false,
          ),
      );
    }
    case "group":
      return h.section.children(...b.blocks.map((v) => block(h, v)), inline(h, b.caption?.text));
  }
}
export function richDocument(h: any, doc: RichMessage) {
  return h.article
    .class("rich-document")
    .attr("dir", doc.rtl ? "rtl" : "auto")
    .children(...doc.blocks.map((b) => block(h, b)));
}
