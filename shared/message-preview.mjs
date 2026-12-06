function formatShortDuration(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return "";
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0
    ? `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
    : `${m}:${String(s).padStart(2, "0")}`;
}

function extractRichText(node) {
  if (!node || typeof node !== "object") return "";
  if (typeof node.text === "string") return node.text;
  if (node.kind === "customEmoji" && typeof node.alt === "string") return node.alt;
  if (node.kind === "math" && typeof node.source === "string") return node.source;
  if (Array.isArray(node.children)) return node.children.map(extractRichText).join("");
  if (node.child) return extractRichText(node.child);
  return "";
}

function richMessageSnippet(doc) {
  if (!doc?.blocks?.length) return "";
  for (const b of doc.blocks) {
    if (!b || typeof b !== "object") continue;
    const text =
      (b.text ? extractRichText(b.text) : "") ||
      (b.title ? extractRichText(b.title) : "") ||
      (b.caption?.text ? extractRichText(b.caption.text) : "") ||
      (b.caption ? extractRichText(b.caption) : "");
    const clean = text.replace(/\s+/g, " ").trim();
    if (clean) return clean;
  }
  return "";
}

/**
 * Single source of truth for chat-list summaries and reply/pin previews across
 * both server (`roomDto`, Rocket.Chat `rooms()`, `recordLiveRoomPatch`, `snapshot`)
 * and client (`messagePreview`, `reconcileChatWithTimelineHead`).
 */
export function formatMessagePreview(m, album) {
  if (!m) return "";
  if (m.kind === "removed" || m.raw?.t === "rm") return "Message removed";
  const stripped = typeof m.text === "string"
    ? m.text.replace(/^\[\s*\]\(https?:\/\/[^\s)]+\)\s*/i, "")
    : "";
  const text = stripped.replace(/\s+/g, " ").trim();
  if (text) return text;
  const mediaKind = String(m.media?.kind || m.kind || "").toLowerCase();
  const isVisualMedia =
    mediaKind === "photo" ||
    mediaKind === "image" ||
    mediaKind === "video" ||
    mediaKind === "round-video" ||
    mediaKind === "round" ||
    mediaKind === "voice" ||
    mediaKind === "animation" ||
    mediaKind === "sticker";
  const quoted = Array.isArray(m.raw?.attachments)
    ? m.raw.attachments
        .map((a) => {
          if (!a || typeof a !== "object") return "";
          if (a.text && String(a.text).trim()) return a.text;
          if (a.description && String(a.description).trim()) return a.description;
          // Ignore redundant filename title on visual media attachments so a photo shows "Photo"
          // consistently both before and after entering a chat.
          if (a.title && !(isVisualMedia && m.fileName && a.title === m.fileName)) return a.title;
          return "";
        })
        .find((s) => typeof s === "string" && s.trim())
    : "";
  if (quoted) return String(quoted).replace(/\s+/g, " ").trim();
  const albumCaption = album?.find((p) => p.text?.trim())?.text.replace(/\s+/g, " ").trim();
  if (albumCaption) return albumCaption;
  if (m.service?.text?.trim()) return m.service.text.trim();
  if (m.poll?.question) return `${m.poll.quiz ? "Quiz" : "Poll"}: ${m.poll.question}`;
  if (m.story) {
    if (m.story.caption?.trim()) return `Story: ${m.story.caption.trim()}`;
    if (m.story.expired) return "Expired story";
    return m.story.authorName ? `Story · ${m.story.authorName}` : "Story";
  }
  if (m.contact) {
    const who = [m.contact.firstName, m.contact.lastName].filter(Boolean).join(" ").trim();
    return who ? `Contact: ${who}` : "Contact";
  }
  if (album && album.length > 1) {
    const kinds = new Set(album.map((p) => (p.media?.kind || p.kind || "").toLowerCase()));
    if (kinds.size === 1) {
      const only = Array.from(kinds)[0];
      if (only === "photo" || only === "image") return `${album.length} photos`;
      if (only === "video") return `${album.length} videos`;
      if (only === "file") return `${album.length} files`;
    }
    return `Album (${album.length})`;
  }
  const dur = formatShortDuration(m.media?.duration);
  switch (mediaKind) {
    case "photo":
    case "image":
      return "Photo";
    case "video":
      return ["Video", dur].filter(Boolean).join(" · ");
    case "round-video":
    case "round":
      return ["Video message", dur].filter(Boolean).join(" · ");
    case "voice":
      return ["Voice message", dur].filter(Boolean).join(" · ");
    case "audio":
      return [m.media?.name || m.fileName || "Audio", dur].filter(Boolean).join(" · ");
    case "animation":
      return "GIF";
    case "sticker":
      return "Sticker";
    case "file":
    case "document":
      return m.media?.name || m.fileName || "File";
  }
  if (m.linkPreview) {
    return m.linkPreview.title || m.linkPreview.siteName || m.linkPreview.url || "Link";
  }
  const richSnippet = richMessageSnippet(m.richMessage);
  if (richSnippet) return richSnippet;
  if (m.attachment) return m.fileName || "Attachment";
  return "";
}
