const ROCKET_KINDS = new Set(["channel", "group", "direct", "live"]);
const TELEGRAM_HOSTS = new Set(["t.me", "www.t.me", "telegram.me", "www.telegram.me", "telegram.dog", "www.telegram.dog"]);
const TELEGRAM_RESERVED_PATHS = new Set([
  "addstickers",
  "addemoji",
  "addtheme",
  "addlist",
  "proxy",
  "socks",
  "share",
  "iv",
  "joinchat",
  "login",
  "contact",
  "setlanguage",
  "boost",
  "giftcode",
  "nft",
  "invoice",
]);

function normalizeBaseUrl(raw) {
  if (!raw || typeof raw !== "string" || !raw.trim()) return undefined;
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

function safeDecodeSegment(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function cleanHref(raw) {
  if (typeof raw !== "string") return "";
  let href = raw.trim();
  if (href.startsWith("<") && href.endsWith(">") && href.length > 2) {
    href = href.slice(1, -1).trim();
  }
  return href;
}

function positiveIntString(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!/^[1-9]\d{0,18}$/.test(trimmed)) return undefined;
  return trimmed;
}

export function rawChatId(chat) {
  const prefix = `${chat.accountId}:`;
  return chat.id.startsWith(prefix) ? chat.id.slice(prefix.length) : chat.id;
}

function dmAvatarUsername(avatar) {
  if (typeof avatar !== "string" || !avatar) return undefined;
  const match = /[?&]u=([^&]+)/.exec(avatar);
  if (!match) return undefined;
  return safeDecodeSegment(match[1]).trim().toLowerCase() || undefined;
}

export function parseRocketLink(rawHref, accounts) {
  const href = cleanHref(rawHref);
  if (!href) return undefined;
  let parsedUrl;
  try {
    parsedUrl = new URL(href);
  } catch {
    return undefined;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") return undefined;

  let matched;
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

  const kind = segments[0].toLowerCase();
  if (!ROCKET_KINDS.has(kind)) return undefined;
  const target = segments[1];
  if (!target) return undefined;

  let threadId;
  let messageId;
  if (segments.length === 2) {
    // Plain room link (with optional ?msg= or ?tmid= below).
  } else if (
    (segments.length === 4 || segments.length === 5) &&
    segments[2].toLowerCase() === "thread"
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
    source: "Rocket.Chat",
    accountId: matched.accountId,
    kind,
    target,
    ...(threadId ? { threadId } : {}),
    ...(messageId ? { messageId } : {}),
  };
}

export function findRocketChatForLink(parsed, chats) {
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
  const pools =
    preferred.length && preferred.length < accountChats.length
      ? [preferred, accountChats]
      : [accountChats];

  const target = parsed.target.trim();
  const targetLower = target.toLowerCase();
  const cleanTargetLower = targetLower.replace(/^@+/, "");

  for (const pool of pools) {
    const byId = pool.find((c) => rawChatId(c) === target);
    if (byId) return byId;

    const bySlug = pool.find((c) => c.slug?.trim().toLowerCase() === targetLower);
    if (bySlug) return bySlug;

    const byUser = pool.find(
      (c) => c.username?.trim().replace(/^@+/, "").toLowerCase() === cleanTargetLower,
    );
    if (byUser) return byUser;

    const byName = pool.find((c) => c.name?.trim().toLowerCase() === targetLower);
    if (byName) return byName;

    if (parsed.kind === "direct") {
      const byAvatarUser = pool.find((c) => dmAvatarUsername(c.avatar) === cleanTargetLower);
      if (byAvatarUser) return byAvatarUser;
    }
  }
  return undefined;
}

export function parseTelegramLink(rawHref) {
  const href = cleanHref(rawHref);
  if (!href) return undefined;
  let parsedUrl;
  try {
    parsedUrl = new URL(href);
  } catch {
    return undefined;
  }

  if (parsedUrl.protocol === "tg:") {
    const host = (parsedUrl.hostname || parsedUrl.pathname.replace(/^\/+/, "")).toLowerCase();
    const params = parsedUrl.searchParams;
    if (host === "resolve") {
      const domain = params.get("domain")?.trim().replace(/^@+/, "");
      if (!domain) return undefined;
      const post = positiveIntString(params.get("post") ?? "");
      const thread = positiveIntString(params.get("thread") ?? "");
      const comment = positiveIntString(params.get("comment") ?? "");
      return {
        source: "Telegram",
        kind: "username",
        username: domain,
        ...(thread ? { topicId: thread } : {}),
        ...(comment && post
          ? { threadId: post, messageId: comment }
          : post
            ? { messageId: post }
            : {}),
      };
    }
    if (host === "privatepost") {
      const channel = positiveIntString(params.get("channel") ?? "");
      if (!channel) return undefined;
      const post = positiveIntString(params.get("post") ?? "");
      const thread = positiveIntString(params.get("thread") ?? "");
      return {
        source: "Telegram",
        kind: "channel",
        peerId: `c:${channel}`,
        channelId: channel,
        ...(thread ? { topicId: thread } : {}),
        ...(post ? { messageId: post } : {}),
      };
    }
    if (host === "openmessage") {
      const userId = positiveIntString(params.get("user_id") ?? "");
      const chatId = positiveIntString(params.get("chat_id") ?? "");
      const msgId = positiveIntString(params.get("message_id") ?? "");
      if (userId) {
        return {
          source: "Telegram",
          kind: "user",
          peerId: `u:${userId}`,
          ...(msgId ? { messageId: msgId } : {}),
        };
      }
      if (chatId) {
        return {
          source: "Telegram",
          kind: "chat",
          peerIds: [`g:${chatId}`, `c:${chatId}`],
          ...(msgId ? { messageId: msgId } : {}),
        };
      }
    }
    return undefined;
  }

  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") return undefined;
  if (!TELEGRAM_HOSTS.has(parsedUrl.hostname.toLowerCase())) return undefined;

  const segments = parsedUrl.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => safeDecodeSegment(segment).trim());
  if (!segments.length) return undefined;

  const queryThread = positiveIntString(parsedUrl.searchParams.get("thread") ?? "");
  const queryComment = positiveIntString(parsedUrl.searchParams.get("comment") ?? "");

  if (segments[0].startsWith("+") || segments[0].toLowerCase() === "joinchat") {
    return { source: "Telegram", kind: "invite" };
  }

  // https://t.me/c/<channelId>[/<msgId> | /<topicId>/<msgId>]
  if (segments[0].toLowerCase() === "c") {
    const channelId = positiveIntString(segments[1] ?? "");
    if (!channelId || segments.length > 4) return undefined;
    let topicId = queryThread;
    let messageId;
    let threadId;
    if (segments.length === 3) {
      const first = positiveIntString(segments[2]);
      if (!first) return undefined;
      messageId = first;
    } else if (segments.length === 4) {
      const first = positiveIntString(segments[2]);
      const second = positiveIntString(segments[3]);
      if (!first || !second) return undefined;
      topicId = first;
      messageId = second;
    }
    if (queryComment && messageId) {
      threadId = messageId;
      messageId = queryComment;
    }
    return {
      source: "Telegram",
      kind: "channel",
      peerId: `c:${channelId}`,
      channelId,
      ...(topicId ? { topicId } : {}),
      ...(threadId ? { threadId } : {}),
      ...(messageId ? { messageId } : {}),
    };
  }

  // Optional web preview prefix: https://t.me/s/<username>[/<msgId>]
  const offset = segments[0].toLowerCase() === "s" && segments.length >= 2 ? 1 : 0;
  const username = segments[offset]?.replace(/^@+/, "");
  if (!username || TELEGRAM_RESERVED_PATHS.has(username.toLowerCase())) return undefined;
  const rest = segments.slice(offset + 1);
  if (rest.length > 2) return undefined;

  let topicId = queryThread;
  let messageId;
  let threadId;
  if (rest.length === 1) {
    const first = positiveIntString(rest[0]);
    if (!first) return undefined;
    messageId = first;
  } else if (rest.length === 2) {
    const first = positiveIntString(rest[0]);
    const second = positiveIntString(rest[1]);
    if (!first || !second) return undefined;
    topicId = first;
    messageId = second;
  }
  if (queryComment && messageId) {
    threadId = messageId;
    messageId = queryComment;
  }

  return {
    source: "Telegram",
    kind: "username",
    username,
    ...(topicId ? { topicId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(messageId ? { messageId } : {}),
  };
}

export function findTelegramChatForLink(parsed, chats, accountId) {
  const tgChats = chats.filter(
    (c) => c.source === "Telegram" && (!accountId || c.accountId === accountId),
  );
  if (!tgChats.length) return undefined;

  if (parsed.peerId) {
    const byPeer = tgChats.find((c) => rawChatId(c) === parsed.peerId);
    if (byPeer) return byPeer;
  }
  if (Array.isArray(parsed.peerIds)) {
    for (const peerId of parsed.peerIds) {
      const byPeer = tgChats.find((c) => rawChatId(c) === peerId);
      if (byPeer) return byPeer;
    }
  }
  if (parsed.username) {
    const needle = parsed.username.trim().replace(/^@+/, "").toLowerCase();
    const byUser = tgChats.find(
      (c) => c.username?.trim().replace(/^@+/, "").toLowerCase() === needle,
    );
    if (byUser) return byUser;
  }
  return undefined;
}

export function parseLink(rawHref, accounts) {
  return parseRocketLink(rawHref, accounts) ?? parseTelegramLink(rawHref);
}

function queryPath(path, params) {
  const values = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") values.set(k, String(v));
  }
  return path + (values.size ? "?" + values : "");
}

const chatApiPath = (chatId) => "/api/chats/" + encodeURIComponent(chatId);
const msgApiPath = (chatId, mid) => chatApiPath(chatId) + "/messages/" + encodeURIComponent(mid);

async function lookupChats(call, accountId, cachedOnly) {
  return call(
    "GET",
    queryPath("/api/chats", {
      accountId,
      cached: cachedOnly ? "1" : undefined,
    }),
  );
}

/**
 * Resolve a Rocket.Chat or Telegram URL to a workspace chat / thread / topic / message
 * and optionally fetch its messages in a single MCP call.
 */
export async function resolveAndReadLink(call, input) {
  const rawUrl = cleanHref(input.url);
  const read = input.read !== false;
  const accounts = await call("GET", "/api/accounts");
  const filteredAccounts = input.accountId
    ? accounts.filter((a) => a.id === input.accountId)
    : accounts;

  if (input.accountId && !filteredAccounts.length) {
    throw new Error(`Account "${input.accountId}" not found`);
  }

  const parsed = parseLink(rawUrl, filteredAccounts);
  if (!parsed) {
    throw new Error(
      "Unsupported or unrecognized link. Provide a link to a connected Rocket.Chat server (/direct/, /channel/, /group/, /live/, optional /thread/ or ?msg=) or Telegram (t.me/..., tg://...).",
    );
  }
  if (parsed.source === "Telegram" && parsed.kind === "invite") {
    throw new Error("Telegram invite links cannot be resolved to an existing chat");
  }

  let accountId = parsed.accountId;
  let chat;
  let chatId;

  if (parsed.source === "Rocket.Chat") {
    const cachedChats = await lookupChats(call, accountId, true);
    chat = findRocketChatForLink(parsed, cachedChats);
    if (!chat) {
      const liveChats = await lookupChats(call, accountId, false);
      chat = findRocketChatForLink(parsed, liveChats);
    }
    if (chat) {
      chatId = chat.id;
    } else if (
      (parsed.kind === "direct" || parsed.kind === "live" || /^[A-Za-z0-9]{10,64}$/.test(parsed.target)) &&
      !parsed.target.startsWith("@")
    ) {
      // Allow direct Rocket.Chat room IDs (e.g. archived/unlisted DM rooms) to be queried directly.
      chatId = `${accountId}:${parsed.target}`;
    } else {
      throw new Error(`Rocket.Chat room "${parsed.target}" was not found in account "${accountId}"`);
    }
  } else {
    const tgAccounts = filteredAccounts.filter((a) => a.source === "Telegram");
    if (!tgAccounts.length) {
      throw new Error("No connected Telegram account found");
    }
    const cachedChats = await lookupChats(call, input.accountId, true);
    chat = findTelegramChatForLink(parsed, cachedChats, input.accountId);
    if (!chat) {
      const liveChats = await lookupChats(call, input.accountId, false);
      chat = findTelegramChatForLink(parsed, liveChats, input.accountId);
    }
    if (chat) {
      accountId = chat.accountId;
      chatId = chat.id;
    } else if (parsed.peerId && tgAccounts.length === 1) {
      accountId = tgAccounts[0].id;
      chatId = `${accountId}:${parsed.peerId}`;
    } else {
      const label = parsed.username ? `@${parsed.username}` : parsed.peerId || rawUrl;
      throw new Error(`Telegram chat "${label}" was not found in connected accounts`);
    }
  }

  const base = {
    url: rawUrl,
    source: parsed.source,
    accountId,
    chatId,
    ...(chat ? { chat } : {}),
    ...(parsed.threadId ? { threadId: parsed.threadId } : {}),
    ...(parsed.topicId ? { topicId: parsed.topicId } : {}),
    ...(parsed.messageId ? { messageId: parsed.messageId } : {}),
  };

  const targetType = parsed.threadId
    ? parsed.messageId
      ? "thread_message"
      : "thread"
    : parsed.topicId
      ? parsed.messageId
        ? "topic_message"
        : "topic"
      : parsed.messageId
        ? "message"
        : "chat";

  if (!read) {
    return { ...base, targetType };
  }

  // 1. Thread link (Rocket.Chat /thread/<id>[/<msgId>] or Telegram ?comment=<id>)
  if (parsed.threadId) {
    const [threadPage, rootPage] = await Promise.all([
      call(
        "GET",
        queryPath(msgApiPath(chatId, parsed.threadId) + "/thread", {
          count: input.count,
          cursor: input.cursor,
          offset: input.offset,
        }),
      ),
      call("GET", queryPath(msgApiPath(chatId, parsed.threadId) + "/around", { count: 5 })).catch(
        () => null,
      ),
    ]);
    const rootMessage =
      rootPage?.messages?.find((m) => m.id === parsed.threadId) ?? null;
    const targetMessage = parsed.messageId
      ? (threadPage.messages?.find((m) => m.id === parsed.messageId) ?? null)
      : undefined;
    return {
      ...base,
      targetType,
      ...(rootMessage ? { rootMessage } : {}),
      ...(targetMessage !== undefined ? { targetMessage } : {}),
      messages: threadPage.messages ?? [],
      cursor: threadPage.cursor ?? null,
    };
  }

  // 2. Telegram forum topic link
  if (parsed.source === "Telegram" && parsed.topicId) {
    if (parsed.messageId) {
      const around = await call(
        "GET",
        queryPath(msgApiPath(chatId, parsed.messageId) + "/around", { count: input.count }),
      );
      const targetMessage =
        around.messages?.find((m) => m.id === parsed.messageId) ?? null;
      return {
        ...base,
        targetType,
        targetMessage,
        messages: around.messages ?? [],
        cursor: around.cursor ?? null,
      };
    }
    const topicPage = await call(
      "GET",
      queryPath(chatApiPath(chatId) + "/topics/" + encodeURIComponent(parsed.topicId), {
        count: input.count,
        cursor: input.cursor,
      }),
    );
    return {
      ...base,
      targetType,
      ...(topicPage.topic ? { topic: topicPage.topic } : {}),
      messages: topicPage.messages ?? [],
      cursor: topicPage.cursor ?? null,
    };
  }

  // 3. Specific message link (Rocket.Chat ?msg=<id> or Telegram /<msgId>)
  if (parsed.messageId) {
    let around;
    try {
      around = await call(
        "GET",
        queryPath(msgApiPath(chatId, parsed.messageId) + "/around", { count: input.count }),
      );
    } catch (error) {
      // On Telegram forums, a single numeric ID link (t.me/c/<ch>/<topicId>) may refer to a topic.
      if (parsed.source === "Telegram" && chat?.forum) {
        const topicPage = await call(
          "GET",
          queryPath(chatApiPath(chatId) + "/topics/" + encodeURIComponent(parsed.messageId), {
            count: input.count,
            cursor: input.cursor,
          }),
        );
        return {
          ...base,
          topicId: parsed.messageId,
          targetType: "topic",
          ...(topicPage.topic ? { topic: topicPage.topic } : {}),
          messages: topicPage.messages ?? [],
          cursor: topicPage.cursor ?? null,
        };
      }
      throw error;
    }

    const anchorParent = around.anchorParent ? String(around.anchorParent) : undefined;
    const targetInMain = around.messages?.find((m) => m.id === parsed.messageId) ?? null;

    // Rocket.Chat ?msg=<replyId> pointing to a thread reply: also fetch the thread so the reply is visible!
    if (anchorParent) {
      const threadPage = await call(
        "GET",
        queryPath(msgApiPath(chatId, anchorParent) + "/thread", {
          count: input.count,
          cursor: input.cursor,
          offset: input.offset,
        }),
      );
      let rootMessage = around.messages?.find((m) => m.id === anchorParent) ?? null;
      if (!rootMessage) {
        const rootPage = await call(
          "GET",
          queryPath(msgApiPath(chatId, anchorParent) + "/around", { count: 5 }),
        ).catch(() => null);
        rootMessage = rootPage?.messages?.find((m) => m.id === anchorParent) ?? null;
      }
      const targetMessage =
        threadPage.messages?.find((m) => m.id === parsed.messageId) ?? targetInMain;
      return {
        ...base,
        threadId: anchorParent,
        targetType: "thread_message",
        ...(rootMessage ? { rootMessage } : {}),
        targetMessage,
        messages: threadPage.messages ?? [],
        cursor: threadPage.cursor ?? null,
      };
    }

    return {
      ...base,
      targetType,
      targetMessage: targetInMain,
      messages: around.messages ?? [],
      cursor: around.cursor ?? null,
    };
  }

  // 4. Plain chat link -> read latest page of messages
  const page = await call(
    "GET",
    queryPath(chatApiPath(chatId) + "/messages", {
      count: input.count,
      cursor: input.cursor,
    }),
  );
  return {
    ...base,
    targetType,
    messages: page.messages ?? [],
    cursor: page.cursor ?? null,
  };
}
