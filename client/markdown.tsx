import { sequence, list } from "effectweb";
import type { Content } from "./ui/component";
import { parseTelegramLink } from "../telegram/src/ui/shared/telegramLink";
import { displayReaction } from "./emoji-shortcodes";
import { icon } from "./ui/controls";
import { safeLink } from "./ui/safe-link";

type InlineNode = string | Content;
export type MentionRenderer = (username: string, raw: string) => InlineNode;
export type EmojiRenderer = (shortcode: string) => InlineNode | undefined;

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

export function renderInlineMarkdown(
  text: string,
  depth = 0,
  renderMention?: MentionRenderer,
  renderEmoji?: EmojiRenderer,
): InlineNode[] {
  if (!text) return [];
  if (depth > 3) return [text];
  const out: InlineNode[] = [];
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
      out.push(<code class="md-inline-code">{code}</code>);
    } else if (linkLabel !== undefined && linkHref !== undefined) {
      const safe = safeMarkdownLink(linkHref);
      if (safe) {
        out.push(
          <a
            href={safe}
            target={safe.startsWith("tg:") ? undefined : "_blank"}
            rel={safe.startsWith("tg:") ? undefined : "noopener noreferrer"}
          >
            {renderInlineMarkdown(linkLabel, depth + 1, renderMention, renderEmoji)}
          </a>,
        );
      } else {
        out.push(full);
      }
    } else if (angleUrl !== undefined) {
      const safe = safeMarkdownLink(angleUrl);
      if (safe) {
        out.push(
          <a
            href={safe}
            target={safe.startsWith("tg:") ? undefined : "_blank"}
            rel={safe.startsWith("tg:") ? undefined : "noopener noreferrer"}
          >
            {angleLabel
              ? renderInlineMarkdown(angleLabel, depth + 1, renderMention, renderEmoji)
              : angleUrl}
          </a>,
        );
      } else {
        out.push(full);
      }
    } else if (autoUrl !== undefined) {
      const [cleanUrl, tail] = trimTrailingPunctuation(autoUrl);
      const safe = safeMarkdownLink(cleanUrl);
      if (safe) {
        out.push(
          <a
            href={safe}
            target={safe.startsWith("tg:") ? undefined : "_blank"}
            rel={safe.startsWith("tg:") ? undefined : "noopener noreferrer"}
          >
            {cleanUrl}
          </a>,
        );
        if (tail) out.push(tail);
      } else {
        out.push(full);
      }
    } else if (bold !== undefined) {
      out.push(
        <strong>{renderInlineMarkdown(bold, depth + 1, renderMention, renderEmoji)}</strong>,
      );
    } else if (doubleStrike !== undefined || singleStrike !== undefined) {
      const strikeText = doubleStrike ?? singleStrike ?? "";
      out.push(
        <del>{renderInlineMarkdown(strikeText, depth + 1, renderMention, renderEmoji)}</del>,
      );
    } else if (italicStar !== undefined) {
      out.push(<em>{renderInlineMarkdown(italicStar, depth + 1, renderMention, renderEmoji)}</em>);
    } else if (italicUnder !== undefined) {
      out.push(<em>{renderInlineMarkdown(italicUnder, depth + 1, renderMention, renderEmoji)}</em>);
    } else if (mention !== undefined) {
      out.push(
        renderMention ? (
          renderMention(mention.slice(1), mention)
        ) : (
          <span class="md-mention">{mention}</span>
        ),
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

function isTableStart(
  lines: string[],
  index: number,
): { headers: string[]; align: TableAlign[] } | null {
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

export function renderMarkdown(
  text: string,
  trailing?: Content,
  renderMention?: MentionRenderer,
  renderEmoji?: EmojiRenderer,
  blockDepth = 0,
): Content[] {
  const blocks = parseBlocksCached(text);
  if (!blocks.length) {
    return [
      <p class={trailing ? "has-inline-meta" : ""}>
        {text}
        {trailing || false}
      </p>,
    ];
  }
  const lastBlockIndex = blocks.length - 1;
  const lastBlock = blocks[lastBlockIndex]!;
  const trailingFitsLast =
    Boolean(trailing) &&
    (lastBlock.kind === "paragraph" ||
      lastBlock.kind === "heading" ||
      lastBlock.kind === "ul" ||
      lastBlock.kind === "ol");

  const paragraph = (value: string, meta: Content) => {
    const parts = renderInlineMarkdown(value, 0, renderMention, renderEmoji);
    const body = parts.length === 1 ? parts[0] : parts;
    return meta ? (
      <p class="has-inline-meta">
        {body}
        {meta}
      </p>
    ) : (
      <p class="">{body}</p>
    );
  };
  if (blocks.length === 1 && lastBlock.kind === "paragraph")
    return [paragraph(lastBlock.text, trailing)];
  const nodes: Content[] = [
    list(sequence(blocks), (b, idx) => {
      const isLast = idx === lastBlockIndex;
      const attach = isLast && trailingFitsLast ? trailing : false;
      switch (b.kind) {
        case "code":
          return (
            <div class="md-codeblock">
              <div class="md-codeblock-head">
                <span class="md-codeblock-lang">{b.lang || "code"}</span>
                <button
                  type="button"
                  class="md-codeblock-copy"
                  data-action="copy-code"
                  data-value={b.content}
                  aria-label="Copy code"
                  title="Copy code"
                >
                  {icon("copy")}
                  <span>Copy</span>
                </button>
              </div>
              <pre>
                <code>{b.content}</code>
              </pre>
            </div>
          );
        case "hr":
          return <hr class="md-hr" />;
        case "heading": {
          const visualLevel = Math.min(4, b.level);
          return (
            <p class={`md-h md-h${visualLevel}` + (attach ? " has-inline-meta" : "")}>
              {renderInlineMarkdown(b.text, 0, renderMention, renderEmoji)}
              {attach}
            </p>
          );
        }
        case "table":
          return (
            <div class="md-table-wrap">
              <table class="md-table">
                <thead>
                  <tr>
                    {list(sequence(b.headers), (cell, ci) => {
                      const align = b.align[ci];
                      return (
                        <th style={{ textAlign: align }}>
                          {renderInlineMarkdown(cell, 0, renderMention, renderEmoji)}
                        </th>
                      );
                    })}
                  </tr>
                </thead>
                {b.rows.length > 0 && (
                  <tbody>
                    {list(sequence(b.rows), (row) => (
                      <tr>
                        {list(sequence(row), (cell, ci) => {
                          const align = b.align[ci];
                          return (
                            <td style={{ textAlign: align }}>
                              {renderInlineMarkdown(cell, 0, renderMention, renderEmoji)}
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                )}
              </table>
            </div>
          );
        case "quote": {
          const inner = b.lines.join("\n");
          if (blockDepth < 2) {
            return (
              <blockquote class="md-quote">
                {renderMarkdown(inner, undefined, renderMention, renderEmoji, blockDepth + 1)}
              </blockquote>
            );
          }
          return (
            <blockquote class="md-quote">
              {renderInlineMarkdown(inner, 0, renderMention, renderEmoji)}
            </blockquote>
          );
        }
        case "ul": {
          const hasTasks = b.items.some((item) => /^\[[ xX]\]\s+/.test(item));
          return (
            <ul class={"md-list md-ul" + (hasTasks ? " md-task-list" : "")}>
              {list(sequence(b.items), (item, j) => {
                const liAttach = attach && j === b.items.length - 1 ? attach : false;
                const taskMatch = /^\[([ xX])\]\s+([\s\S]+)$/.exec(item);
                if (taskMatch) {
                  const checked = taskMatch[1]!.toLowerCase() === "x";
                  return (
                    <li
                      class={
                        "md-task-item" +
                        (checked ? " checked" : "") +
                        (liAttach ? " has-inline-meta" : "")
                      }
                    >
                      <span class={"md-task-box" + (checked ? " checked" : "")} aria-hidden="true">
                        {checked ? "✓" : ""}
                      </span>
                      <span class="md-task-text">
                        {renderInlineMarkdown(taskMatch[2]!, 0, renderMention, renderEmoji)}
                        {liAttach}
                      </span>
                    </li>
                  );
                }
                return (
                  <li class={liAttach ? "has-inline-meta" : ""}>
                    {renderInlineMarkdown(item, 0, renderMention, renderEmoji)}
                    {liAttach}
                  </li>
                );
              })}
            </ul>
          );
        }
        case "ol": {
          const maxNum = Math.max(1, b.start + b.items.length - 1);
          const maxDigits = String(maxNum).length;
          return (
            <ol
              class="md-list md-ol"
              start={b.start !== 1 ? b.start : undefined}
              style={maxDigits > 1 ? { "--ol-digits": String(maxDigits) } : undefined}
            >
              {list(sequence(b.items), (item, j) => {
                const liAttach = attach && j === b.items.length - 1 ? attach : false;
                return (
                  <li class={liAttach ? "has-inline-meta" : ""}>
                    {renderInlineMarkdown(item, 0, renderMention, renderEmoji)}
                    {liAttach}
                  </li>
                );
              })}
            </ol>
          );
        }
        case "paragraph":
          return paragraph(b.text, attach);
      }
    }),
  ];

  if (trailing && !trailingFitsLast) {
    nodes.push(<div class="md-trailing-meta">{trailing}</div>);
  }
  return nodes;
}
