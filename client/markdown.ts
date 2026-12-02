import type { View } from "@effect/ui";
import { icon, type ViewHelper } from "./ui/controls";
import { safeLink } from "./ui/safe-link";

type InlineNode<Msg> = string | View.Content<Msg, never>;
export type MentionRenderer<Msg> = (username: string, raw: string) => InlineNode<Msg>;

const INLINE_RE =
  /`([^`\n]+)`|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()]+(?:\([^\s<>()]*\)[^\s<>()]*)*)|\*\*([^*\n](?:[^*\n]*?[^*\n])?)\*\*|~~([^~\n](?:[^~\n]*?[^~\n])?)~~|(?<![\w*])\*([^*\n]+?)\*(?!\*)|(?<![\w])_([^_\n]+?)_(?![\w])|(?<![\w.@])(@[A-Za-z0-9_.-]{2,32})\b/g;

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
): InlineNode<Msg>[] {
  if (!text) return [];
  if (depth > 3) return [text];
  const out: InlineNode<Msg>[] = [];
  let last = 0;
  const re = new RegExp(INLINE_RE.source, "g");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const [full, code, linkLabel, linkHref, autoUrl, bold, strike, italicStar, italicUnder, mention] = m;
    if (code !== undefined) {
      out.push(h.code.class("md-inline-code").children(code));
    } else if (linkLabel !== undefined && linkHref !== undefined) {
      const safe = safeLink(linkHref);
      if (safe) {
        out.push(
          h.a
            .attr("href", safe)
            .attr("target", "_blank")
            .attr("rel", "noopener noreferrer")
            .children(...renderInlineMarkdown(h, linkLabel, depth + 1, renderMention)),
        );
      } else {
        out.push(full);
      }
    } else if (autoUrl !== undefined) {
      const [cleanUrl, tail] = trimTrailingPunctuation(autoUrl);
      const safe = safeLink(cleanUrl);
      if (safe) {
        out.push(
          h.a
            .attr("href", safe)
            .attr("target", "_blank")
            .attr("rel", "noopener noreferrer")
            .children(cleanUrl),
        );
        if (tail) out.push(tail);
      } else {
        out.push(full);
      }
    } else if (bold !== undefined) {
      out.push(h.strong.children(...renderInlineMarkdown(h, bold, depth + 1, renderMention)));
    } else if (strike !== undefined) {
      out.push(h.del.children(...renderInlineMarkdown(h, strike, depth + 1, renderMention)));
    } else if (italicStar !== undefined) {
      out.push(h.em.children(...renderInlineMarkdown(h, italicStar, depth + 1, renderMention)));
    } else if (italicUnder !== undefined) {
      out.push(h.em.children(...renderInlineMarkdown(h, italicUnder, depth + 1, renderMention)));
    } else if (mention !== undefined) {
      out.push(renderMention ? renderMention(mention.slice(1), mention) : h.span.class("md-mention").children(mention));
    } else {
      out.push(full);
    }
    last = m.index + full.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

type Block =
  | { kind: "code"; lang: string; content: string }
  | { kind: "quote"; lines: string[] }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; start: number; items: string[] }
  | { kind: "heading"; level: number; text: string }
  | { kind: "hr" }
  | { kind: "paragraph"; text: string };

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
    if (/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(line)) {
      blocks.push({ kind: "hr" });
      i++;
      continue;
    }
    const heading = /^(#{1,3})\s+(.+)$/.exec(line);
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
      !/^\s*(?:---+|___+|\*\*\*+)\s*$/.test(lines[i]!) &&
      !/^#{1,3}\s+/.test(lines[i]!) &&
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

export function renderMarkdown<Msg>(
  h: ViewHelper<Msg>,
  text: string,
  trailing?: View.Content<Msg, never>,
  renderMention?: MentionRenderer<Msg>,
): View.Content<Msg, never>[] {
  const blocks = parseBlocks(text);
  if (!blocks.length) {
    return [h.p.class(trailing ? "has-inline-meta" : "").children(text, trailing || false)];
  }
  const lastBlockIndex = blocks.length - 1;
  const lastBlock = blocks[lastBlockIndex]!;
  const trailingFitsLast =
    Boolean(trailing) &&
    (lastBlock.kind === "paragraph" || lastBlock.kind === "heading" || lastBlock.kind === "ul" || lastBlock.kind === "ol");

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
      case "heading":
        return h.p
          .class(`md-h md-h${b.level}` + (attach ? " has-inline-meta" : ""))
          .children(...renderInlineMarkdown(h, b.text, 0, renderMention), attach);
      case "quote":
        return h.blockquote
          .class("md-quote")
          .children(...renderInlineMarkdown(h, b.lines.join("\n"), 0, renderMention));
      case "ul":
        return h.ul.class("md-list md-ul").children(
          ...b.items.map((item, j) => {
            const liAttach = attach && j === b.items.length - 1 ? attach : false;
            return h.li
              .class(liAttach ? "has-inline-meta" : "")
              .children(...renderInlineMarkdown(h, item, 0, renderMention), liAttach);
          }),
        );
      case "ol": {
        let ol = h.ol.class("md-list md-ol");
        if (b.start !== 1) ol = ol.attr("start", String(b.start));
        return ol.children(
          ...b.items.map((item, j) => {
            const liAttach = attach && j === b.items.length - 1 ? attach : false;
            return h.li
              .class(liAttach ? "has-inline-meta" : "")
              .children(...renderInlineMarkdown(h, item, 0, renderMention), liAttach);
          }),
        );
      }
      case "paragraph":
        return h.p
          .class(attach ? "has-inline-meta" : "")
          .children(...renderInlineMarkdown(h, b.text, 0, renderMention), attach);
    }
  });

  if (trailing && !trailingFitsLast) {
    nodes.push(h.div.class("md-trailing-meta").children(trailing));
  }
  return nodes;
}
