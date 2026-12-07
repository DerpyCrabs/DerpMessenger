import type { Account, Chat } from "./types";

export type RocketLinkKind = "channel" | "group" | "direct" | "live";

export interface ParsedRocketLink {
  readonly accountId: string;
  readonly kind: RocketLinkKind;
  readonly target: string;
  readonly threadId?: string;
  readonly messageId?: string;
}

const VALID_KINDS = new Set<RocketLinkKind>(["channel", "group", "direct", "live"]);

function normalizeBaseUrl(raw?: string): {
  origin: string;
  basePath: string;
  baseUrl: string;
} | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    const basePath = parsed.pathname.replace(/\/+$/, "");
    return {
      origin: parsed.origin,
      basePath,
      baseUrl: `${parsed.origin}${basePath}`,
    };
  } catch {
    return undefined;
  }
}

function safeDecodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function rocketRawRoomId(chat: Pick<Chat, "id" | "accountId">): string {
  const prefix = `${chat.accountId}:`;
  return chat.id.startsWith(prefix) ? chat.id.slice(prefix.length) : chat.id;
}

export function buildRocketLink(
  accountUrl: string | undefined,
  chat:
    | Pick<Chat, "id" | "accountId" | "source" | "type" | "slug" | "username" | "name">
    | undefined,
  opts: { threadId?: string; messageId?: string } = {},
): string | undefined {
  if (!chat || chat.source !== "Rocket.Chat") return undefined;
  const base = normalizeBaseUrl(accountUrl);
  if (!base) return undefined;
  const rawId = rocketRawRoomId(chat).trim();
  const slug = chat.slug?.trim();
  const username = chat.username?.trim().replace(/^@+/, "");
  const name = chat.name?.trim();
  let kind: RocketLinkKind;
  let target: string;
  if (chat.type === "Direct message") {
    kind = "direct";
    target = rawId || slug || username || name || "";
  } else if (chat.type === "Channel") {
    kind = "channel";
    target = slug || username || name || rawId;
  } else {
    kind = "group";
    target = slug || username || name || rawId;
  }
  if (!target) return undefined;

  const roomUrl = `${base.baseUrl}/${kind}/${encodeURIComponent(target)}`;
  const threadId = opts.threadId?.trim();
  const messageId = opts.messageId?.trim();
  if (threadId) {
    if (messageId && messageId !== threadId) {
      return `${roomUrl}/thread/${encodeURIComponent(threadId)}/${encodeURIComponent(messageId)}`;
    }
    return `${roomUrl}/thread/${encodeURIComponent(threadId)}`;
  }
  if (messageId) {
    return `${roomUrl}?msg=${encodeURIComponent(messageId)}`;
  }
  return roomUrl;
}

export function parseRocketLink(
  href: string,
  accounts: readonly Pick<Account, "id" | "source" | "url">[],
): ParsedRocketLink | undefined {
  if (!href?.trim()) return undefined;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(href.trim());
  } catch {
    return undefined;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") return undefined;

  let matched: { accountId: string; basePath: string } | undefined;
  for (const account of accounts) {
    if (account.source !== "Rocket.Chat" || !account.url) continue;
    const base = normalizeBaseUrl(account.url);
    if (!base || base.origin !== parsedUrl.origin) continue;
    const pathMatches =
      base.basePath === ""
        ? true
        : parsedUrl.pathname === base.basePath ||
          parsedUrl.pathname.startsWith(base.basePath + "/");
    if (!pathMatches) continue;
    if (!matched || base.basePath.length > matched.basePath.length) {
      matched = { accountId: account.id, basePath: base.basePath };
    }
  }
  if (!matched) return undefined;

  const relPath = matched.basePath
    ? parsedUrl.pathname.slice(matched.basePath.length)
    : parsedUrl.pathname;
  const segments = relPath
    .split("/")
    .filter(Boolean)
    .map((segment) => safeDecodeSegment(segment).trim());
  if (segments.length < 2) return undefined;

  const rawKind = segments[0]!.toLowerCase() as RocketLinkKind;
  if (!VALID_KINDS.has(rawKind)) return undefined;
  const target = segments[1]!;
  if (!target) return undefined;

  let threadId: string | undefined;
  let messageId: string | undefined;
  if (segments.length === 2) {
    // Plain room link (with optional ?msg= or ?tmid= below).
  } else if (
    (segments.length === 4 || segments.length === 5) &&
    segments[2]!.toLowerCase() === "thread"
  ) {
    threadId = segments[3] || undefined;
    if (segments.length === 5) {
      messageId = segments[4] || undefined;
    }
    if (!threadId) return undefined;
  } else {
    return undefined;
  }

  const queryMsg = parsedUrl.searchParams.get("msg")?.trim();
  const queryTmid = parsedUrl.searchParams.get("tmid")?.trim();
  if (queryTmid && !threadId) threadId = queryTmid;
  if (queryMsg && !messageId) messageId = queryMsg;

  return {
    accountId: matched.accountId,
    kind: rawKind,
    target,
    ...(threadId ? { threadId } : {}),
    ...(messageId ? { messageId } : {}),
  };
}

function dmAvatarUsername(avatar?: string): string | undefined {
  if (!avatar) return undefined;
  const match = /[?&]u=([^&]+)/.exec(avatar);
  if (!match) return undefined;
  return safeDecodeSegment(match[1]!).trim().toLowerCase() || undefined;
}

export function findRocketChatForLink(
  parsed: ParsedRocketLink,
  chats: readonly Chat[],
): Chat | undefined {
  const accountChats = chats.filter(
    (c) => c.accountId === parsed.accountId && c.source === "Rocket.Chat",
  );
  if (!accountChats.length) return undefined;

  const expectedType =
    parsed.kind === "channel"
      ? "Channel"
      : parsed.kind === "group"
        ? "Private room"
        : parsed.kind === "direct"
          ? "Direct message"
          : undefined;
  const preferred = expectedType
    ? accountChats.filter((c) => c.type === expectedType)
    : accountChats;
  const pools = preferred.length && preferred.length < accountChats.length
    ? [preferred, accountChats]
    : [accountChats];

  const target = parsed.target.trim();
  const targetLower = target.toLowerCase();
  const cleanTargetLower = targetLower.replace(/^@+/, "");

  for (const pool of pools) {
    const byId = pool.find((c) => rocketRawRoomId(c) === target);
    if (byId) return byId;

    const bySlug = pool.find((c) => c.slug?.trim().toLowerCase() === targetLower);
    if (bySlug) return bySlug;

    const byUser = pool.find(
      (c) => c.username?.trim().replace(/^@+/, "").toLowerCase() === cleanTargetLower,
    );
    if (byUser) return byUser;

    const byName = pool.find((c) => c.name.trim().toLowerCase() === targetLower);
    if (byName) return byName;

    if (parsed.kind === "direct") {
      const byAvatarUser = pool.find((c) => dmAvatarUsername(c.avatar) === cleanTargetLower);
      if (byAvatarUser) return byAvatarUser;
    }
  }
  return undefined;
}
