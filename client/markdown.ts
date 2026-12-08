import type { View } from "@effect/ui";
import { parseTelegramLink } from "../telegram/src/ui/shared/telegramLink";
import { displayReaction } from "./emoji-shortcodes";
import { icon, type ViewHelper } from "./ui/controls";
import { safeLink } from "./ui/safe-link";

type InlineNode<Msg> = string | View.Content<Msg, never>;
export type MentionRenderer<Msg> = (username: string, raw: string) => InlineNode<Msg>;
export type EmojiRenderer<Msg> = (shortcode: string) => InlineNode<Msg> | undefined;

function safeMarkdownLink(url: string): string | undefined {
  const http = safeLink(url);
  if (http) return http;
  const trimmed = url.trim();
  if (/^tg:\/\//i.test(trimmed) && parseTelegramLink(trimmed)) {
    return trimmed;
  }
  return undefined;
}

const INLINE_RE =
  /`([^`\n]+)`|\[([^\]\n]+)\]\(((?:https?|tg):\/\/[^\s)]+)\)|<((?:https?|tg):\/\/[^>\s|]+)(?:\|([^>\n]+))?>|((?:https?|tg):\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)|\*\*([^*\n](?:[^*\n]*?[^*\n])?)\*\*|~~([^~\n](?:[^~\n]*?[^~\n])?)~~|(?<![\w~])~([^~\n\s](?:[^~\n]*?[^~\n\s])?)~(?!~)|(?<![\w*])\*([^*\n\s](?:[^*\n]*?[^*\n\s])?)\*(?!\*)|(?<![\w])_([^_\n\s](?:[^_\n]*?[^_\n\s])?)_(?![\w])|(?<![\w.@])(@[A-Za-z0-9_.-]{2,32})\b|(:[a-z0-9_+-]+(?:::skin-tone-[2-6])?:)/gi;

function trimTrailingPunctuation(raw: string): [string, string] {
  let url = raw;
  let tail = "";
  while (url.length > 8 && /[.,;:!?]$/.test(url)) {
    tail = url.slice(-1) + tail;
    url = url.slice(0, -1);
  }
  return [url, tail];
}

export function renderInlineMarkdown<Msg>(
  h: ViewHelper<Msg>,
  text: string,
  depth = 0,
  renderMention?: MentionRenderer<Msg>,
  renderEmoji?: EmojiRenderer<Msg>,
): InlineNode<Msg>[] {
  if (!text) return [];
  if (depth > 3) return [text];
  const out: InlineNode<Msg>[] = [];
  let last = 0;
  const re = new RegExp(INLINE_RE.source, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const [
      full,
      code,
      linkLabel,
      linkHref,
      angleUrl,
      angleLabel,
      autoUrl,
      bold,
      doubleStrike,
      singleStrike,
      italicStar,
      italicUnder,
      mention,
      emojiCode,
    ] = m;
    if (code !== undefined) {
      out.push(h.code.class("md-inline-code").children(code));
    } else if (linkLabel !== undefined && linkHref !== undefined) {
      const safe = safeMarkdownLink(linkHref);
      if (safe) {
        const anchor = h.a.attr("href", safe);
        out.push(
          (/^tg:\/\//i.test(safe)
            ? anchor
            : anchor.attr("target", "_blank").attr("rel", "noopener noreferrer")
          ).children(...renderInlineMarkdown(h, linkLabel, depth + 1, renderMention, renderEmoji)),
        );
      } else {
        out.push(full);
      }
    } else if (angleUrl !== undefined) {
      const safe = safeMarkdownLink(angleUrl);
      if (safe) {
        const anchor = h.a.attr("href", safe);
        out.push(
          (/^tg:\/\//i.test(safe)
            ? anchor
            : anchor.attr("target", "_blank").attr("rel", "noopener noreferrer")
          ).children(
            ...(angleLabel
              ? renderInlineMarkdown(h, angleLabel, depth + 1, renderMention, renderEmoji)
              : [angleUrl]),
          ),
        );
      } else {
        out.push(full);
      }
    } else if (autoUrl !== undefined) {
      const [cleanUrl, tail] = trimTrailingPunctuation(autoUrl);
      const safe = safeMarkdownLink(cleanUrl);
      if (safe) {
        const anchor = h.a.attr("href", safe);
        out.push(
          (/^tg:\/\//i.test(safe)
            ? anchor
            : anchor.attr("target", "_blank").attr("rel", "noopener noreferrer")
          ).children(cleanUrl),
        );
        if (tail) out.push(tail);
      } else {
        out.push(full);
      }
    } else if (bold !== undefined) {
      out.push(
        h.strong.children(...renderInlineMarkdown(h, bold, depth + 1, renderMention, renderEmoji)),
      );
    } else if (doubleStrike !== undefined || singleStrike !== undefined) {
      const strikeText = doubleStrike ?? singleStrike ?? "";
      out.push(
        h.del.children(...renderInlineMarkdown(h, strikeText, depth + 1, renderMention, renderEmoji)),
      );
    } else if (italicStar !== undefined) {
      out.push(
        h.em.children(...renderInlineMarkdown(h, italicStar, depth + 1, renderMention, renderEmoji)),
      );
    } else if (italicUnder !== undefined) {
      out.push(
        h.em.children(...renderInlineMarkdown(h, italicUnder, depth + 1, renderMention, renderEmoji)),
      );
    } else if (mention !== undefined) {
      out.push(
        renderMention
          ? renderMention(mention.slice(1), mention)
          : h.span.class("md-mention").children(mention),
      );
    } else if (emojiCode !== undefined) {
      const custom = renderEmoji?.(emojiCode);
      if (custom !== undefined) {
        out.push(custom);
      } else {
        const resolved = displayReaction(emojiCode);
        out.push(resolved);
      }
    } else {
      out.push(full);
    }
    last = m.index + full.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

type TableAlign = "left" | "center" | "right" | undefined;

type Block =
  | { kind: "code"; lang: string; content: string }
  | { kind: "quote"; lines: string[] }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; start: number; items: string[] }
  | { kind: "heading"; level: number; text: string }
  | { kind: "table"; headers: string[]; align: TableAlign[]; rows: string[][] }
  | { kind: "hr" }
  | { kind: "paragraph"; text: string };

function splitTableRow(line: string): string[] {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  const cells: string[] = [];
  let cur = "";
  let inCode = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\\" && !inCode && s[i + 1] === "|") {
      cur += "|";
      i++;
      continue;
    }
    if (ch === "`") {
      inCode = !inCode;
      cur += ch;
      continue;
    }
    if (ch === "|" && !inCode) {
      cells.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur.trim());
  return cells;
}

function parseTableSeparator(line: string): TableAlign[] | null {
  if (!line || !line.includes("|")) return null;
  const raw = splitTableRow(line);
  if (!raw.length) return null;
  const aligns: TableAlign[] = [];
  for (const cell of raw) {
    if (!/^:?-{3,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : left ? "left" : undefined);
  }
  return aligns;
}

function isTableStart(lines: string[], index: number): { headers: string[]; align: TableAlign[] } | null {
  const headerLine = lines[index];
  const sepLine = lines[index + 1];
  if (!headerLine || !sepLine || !headerLine.includes("|")) return null;
  const align = parseTableSeparator(sepLine);
  if (!align) return null;
  const headers = splitTableRow(headerLine);
  if (headers.length !== align.length) return null;
  return { headers, align };
}

function parseBlocks(input: string): Block[] {
  const blocks: Block[] = [];
  const fenceRe = /```([^\n`]*)\n?([\s\S]*?)(?:\n?```|$)/g;
  let pos = 0;
  let match: RegExpExecArray | null;
  while ((match = fenceRe.exec(input)) !== null) {
    if (match.index > pos) {
      parsePlainBlocks(input.slice(pos, match.index), blocks);
    }
    blocks.push({
      kind: "code",
      lang: (match[1] || "").trim(),
      content: (match[2] || "").replace(/\n$/, ""),
    });
    pos = match.index + match[0].length;
  }
  if (pos < input.length) {
    parsePlainBlocks(input.slice(pos), blocks);
  }
  return blocks;
}

function parsePlainBlocks(chunk: string, blocks: Block[]) {
  const lines = chunk.replace(/^\n+|\n+$/g, "").split("\n");
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (!line.trim()) {
      i++;
      continue;
    }
    const tableHead = isTableStart(lines, i);
    if (tableHead) {
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length) {
        const rowLine = lines[i]!;
        if (!rowLine.trim() || !rowLine.includes("|")) break;
        if (
          /^\s*>\s?/.test(rowLine) ||
          /^#{1,6}\s+/.test(rowLine) ||
          /^\s*(?:---+|___+|\*\*\*+)\s*$/.test(rowLine)
        ) {
          break;
        }
        const cells = splitTableRow(rowLine);
        while (cells.length < tableHead.headers.length) cells.push("");
        rows.push(cells.slice(0, tableHead.headers.length));
        i++;
      }
      blocks.push({ kind: "table", headers: tableHead.headers, align: tableHead.align, rows });
      continue;
    }
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push({ kind: "hr" });
      i++;
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1]!.length, text: heading[2]!.trim() });
      i++;
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      const qLines: string[] = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
        qLines.push(lines[i]!.replace(/^\s*>\s?/, ""));
        i++;
      }
      blocks.push({ kind: "quote", lines: qLines });
      continue;
    }
    const ulMatch = /^\s*[-*•]\s+(.+)$/.exec(line);
    if (ulMatch) {
      const items: string[] = [];
      while (i < lines.length) {
        const m = /^\s*[-*•]\s+(.+)$/.exec(lines[i]!);
        if (m) {
          items.push(m[1]!);
          i++;
        } else if (!lines[i]!.trim() && /^\s*[-*•]\s+/.test(lines[i + 1] ?? "")) {
          i++;
        } else if (lines[i]!.trim() && /^\s{2,}/.test(lines[i]!) && items.length) {
          items[items.length - 1] += "\n" + lines[i]!.trim();
          i++;
        } else break;
      }
      blocks.push({ kind: "ul", items });
      continue;
    }
    const olMatch = /^\s*(\d+)[.)]\s+(.+)$/.exec(line);
    if (olMatch) {
      const start = Number(olMatch[1]);
      const items: string[] = [];
      while (i < lines.length) {
        const m = /^\s*\d+[.)]\s+(.+)$/.exec(lines[i]!);
        if (m) {
          items.push(m[1]!);
          i++;
        } else if (!lines[i]!.trim() && /^\s*\d+[.)]\s+/.test(lines[i + 1] ?? "")) {
          i++;
        } else if (lines[i]!.trim() && /^\s{2,}/.test(lines[i]!) && items.length) {
          items[items.length - 1] += "\n" + lines[i]!.trim();
          i++;
        } else break;
      }
      blocks.push({ kind: "ol", start, items });
      continue;
    }
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i]!.trim() &&
      !isTableStart(lines, i) &&
      !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i]!) &&
      !/^#{1,6}\s+/.test(lines[i]!) &&
      !/^\s*>\s?/.test(lines[i]!) &&
      !/^\s*[-*•]\s+/.test(lines[i]!) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]!)
    ) {
      paraLines.push(lines[i]!);
      i++;
    }
    if (paraLines.length) {
      blocks.push({ kind: "paragraph", text: paraLines.join("\n") });
    }
  }
}

const parsedBlocksCache = new Map<string, Block[]>();

function parseBlocksCached(input: string): Block[] {
  const hit = parsedBlocksCache.get(input);
  if (hit) return hit;
  const blocks = parseBlocks(input);
  if (parsedBlocksCache.size >= 500) {
    parsedBlocksCache.delete(parsedBlocksCache.keys().next().value!);
  }
  parsedBlocksCache.set(input, blocks);
  return blocks;
}

export function renderMarkdown<Msg>(
  h: ViewHelper<Msg>,
  text: string,
  trailing?: View.Content<Msg, never>,
  renderMention?: MentionRenderer<Msg>,
  renderEmoji?: EmojiRenderer<Msg>,
  blockDepth = 0,
): View.Content<Msg, never>[] {
  const blocks = parseBlocksCached(text);
  if (!blocks.length) {
    return [h.p.class(trailing ? "has-inline-meta" : "").children(text, trailing || false)];
  }
  const lastBlockIndex = blocks.length - 1;
  const lastBlock = blocks[lastBlockIndex]!;
  const trailingFitsLast =
    Boolean(trailing) &&
    (lastBlock.kind === "paragraph" ||
      lastBlock.kind === "heading" ||
      lastBlock.kind === "ul" ||
      lastBlock.kind === "ol");

  const nodes = blocks.map((b, idx) => {
    const isLast = idx === lastBlockIndex;
    const attach = isLast && trailingFitsLast ? trailing : false;
    switch (b.kind) {
      case "code":
        return h.div.class("md-codeblock").children(
          h.div.class("md-codeblock-head").children(
            h.span.class("md-codeblock-lang").children(b.lang || "code"),
            h.button
              .attr("type", "button")
              .class("md-codeblock-copy")
              .attr("data-action", "copy-code")
              .attr("data-value", b.content)
              .attr("aria-label", "Copy code")
              .attr("title", "Copy code")
              .children(icon(h, "copy"), h.span.children("Copy")),
          ),
          h.pre.children(h.code.children(b.content)),
        );
      case "hr":
        return h.hr.class("md-hr");
      case "heading": {
        const visualLevel = Math.min(4, b.level);
        return h.p
          .class(`md-h md-h${visualLevel}` + (attach ? " has-inline-meta" : ""))
          .children(...renderInlineMarkdown(h, b.text, 0, renderMention, renderEmoji), attach);
      }
      case "table":
        return h.div.class("md-table-wrap").children(
          h.table.class("md-table").children(
            h.thead.children(
              h.tr.children(
                ...b.headers.map((cell, ci) => {
                  const align = b.align[ci];
                  const th = align ? h.th.style({ textAlign: align }) : h.th;
                  return th.children(
                    ...renderInlineMarkdown(h, cell, 0, renderMention, renderEmoji),
                  );
                }),
              ),
            ),
            b.rows.length > 0 &&
              h.tbody.children(
                ...b.rows.map((row) =>
                  h.tr.children(
                    ...row.map((cell, ci) => {
                      const align = b.align[ci];
                      const td = align ? h.td.style({ textAlign: align }) : h.td;
                      return td.children(
                        ...renderInlineMarkdown(h, cell, 0, renderMention, renderEmoji),
                      );
                    }),
                  ),
                ),
              ),
          ),
        );
      case "quote": {
        const inner = b.lines.join("\n");
        if (blockDepth < 2) {
          return h.blockquote
            .class("md-quote")
            .children(
              ...renderMarkdown(h, inner, undefined, renderMention, renderEmoji, blockDepth + 1),
            );
        }
        return h.blockquote
          .class("md-quote")
          .children(...renderInlineMarkdown(h, inner, 0, renderMention, renderEmoji));
      }
      case "ul": {
        const hasTasks = b.items.some((item) => /^\[[ xX]\]\s+/.test(item));
        return h.ul.class("md-list md-ul" + (hasTasks ? " md-task-list" : "")).children(
          ...b.items.map((item, j) => {
            const liAttach = attach && j === b.items.length - 1 ? attach : false;
            const taskMatch = /^\[([ xX])\]\s+([\s\S]+)$/.exec(item);
            if (taskMatch) {
              const checked = taskMatch[1]!.toLowerCase() === "x";
              return h.li
                .class("md-task-item" + (checked ? " checked" : "") + (liAttach ? " has-inline-meta" : ""))
                .children(
                  h.span
                    .class("md-task-box" + (checked ? " checked" : ""))
                    .attr("aria-hidden", "true")
                    .children(checked ? "✓" : ""),
                  h.span
                    .class("md-task-text")
                    .children(
                      ...renderInlineMarkdown(h, taskMatch[2]!, 0, renderMention, renderEmoji),
                      liAttach,
                    ),
                );
            }
            return h.li
              .class(liAttach ? "has-inline-meta" : "")
              .children(...renderInlineMarkdown(h, item, 0, renderMention, renderEmoji), liAttach);
          }),
        );
      }
      case "ol": {
        const maxNum = Math.max(1, b.start + b.items.length - 1);
        const maxDigits = String(maxNum).length;
        let ol = h.ol.class("md-list md-ol");
        if (b.start !== 1) ol = ol.attr("start", String(b.start));
        if (maxDigits > 1) ol = ol.style({ "--ol-digits": String(maxDigits) });
        return ol.children(
          ...b.items.map((item, j) => {
            const liAttach = attach && j === b.items.length - 1 ? attach : false;
            return h.li
              .class(liAttach ? "has-inline-meta" : "")
              .children(...renderInlineMarkdown(h, item, 0, renderMention, renderEmoji), liAttach);
          }),
        );
      }
      case "paragraph":
        return h.p
          .class(attach ? "has-inline-meta" : "")
          .children(...renderInlineMarkdown(h, b.text, 0, renderMention, renderEmoji), attach);
    }
  });

  if (trailing && !trailingFitsLast) {
    nodes.push(h.div.class("md-trailing-meta").children(trailing));
  }
  return nodes;
}
