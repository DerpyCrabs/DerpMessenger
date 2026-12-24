import {setInterval as ticks} from "node:timers/promises";
import {interact,optionsFor,viewInteraction} from "./rocket/interactions.ts";
import { globalSearch } from "./rocket/search.mjs";
import { filterRocket, rocketSearchText } from "./search.mjs";
import { ApiError, publicChatId } from "./store.mjs";
import { formatMessagePreview } from "../shared/message-preview.mjs";

function collectQuotedAttachmentFiles(attachments, depth = 0, insideQuote = false, out = []) {
  if (!Array.isArray(attachments) || depth > 3) return out;
  for (const a of attachments) {
    if (!a || typeof a !== "object") continue;
    const isQuote = insideQuote || Boolean(a.message_link || a.author_name || a.author_icon);
    if (isQuote) {
      for (const rawUrl of [a.image_url, a.video_url, a.audio_url, a.title_link]) {
        if (typeof rawUrl !== "string" || !rawUrl.trim()) continue;
        try {
          const parsed = new URL(rawUrl, "http://localhost");
          const match = /^\/file-upload\/([^/]+)(?:\/([^/]+))?\/?$/.exec(parsed.pathname);
          if (!match) continue;
          const id = decodeURIComponent(match[1]);
          const name = match[2]
            ? decodeURIComponent(match[2])
            : typeof a.title === "string"
              ? a.title
              : "";
          if (id && name && !out.some((entry) => entry._id === id)) {
            out.push({ _id: id, name });
          }
        } catch {}
      }
    }
    if (Array.isArray(a.attachments) && a.attachments.length) {
      collectQuotedAttachmentFiles(a.attachments, depth + 1, isQuote, out);
    }
  }
  return out;
}

export function rocketMessage(message, userId, accountId, accountUrl, accountName) {
  const baseUrl = typeof accountUrl === "string" ? accountUrl : accountUrl?.url;
  const username =
    typeof accountName === "string"
      ? accountName
      : typeof accountUrl === "object" && accountUrl
        ? accountUrl.name
        : undefined;
  const isRemoved = message.t === "rm";
  const file = isRemoved ? undefined : (message.file ?? message.files?.[0]);
  const attach = isRemoved ? undefined : message.attachments?.[0];
  const isRichAttach = Boolean(
    attach &&
      (attach.message_link ||
        attach.author_name ||
        attach.text ||
        (Array.isArray(attach.fields) && attach.fields.length > 0)),
  );
  const bareAttach = attach && !isRichAttach ? attach : undefined;
  const files = isRemoved
    ? []
    : [
        ...(message.files ?? []),
        ...(message.file ? [message.file] : []),
        ...collectQuotedAttachmentFiles(message.attachments),
      ];
  const fileUrl = (entry) => entry && accountId ?
    "/api/chats/" + encodeURIComponent(publicChatId(accountId, message.rid)) +
    "/messages/" + encodeURIComponent(message._id) + "/attachment?fileId=" + encodeURIComponent(entry._id) : undefined;
  const asset = fileUrl(file);
  function attachmentUrl(value, title) {
    if (!value) return;
    try {
      const url = new URL(value, "http://localhost");
      const match = /^\/file-upload\/([^/]+)/.exec(url.pathname);
      if (match) return fileUrl(files.find(f => f._id === decodeURIComponent(match[1])));
      if (url.searchParams.has("rc_token") || url.searchParams.has("rc_uid"))
        return fileUrl(files.find(f => f.name === title));
      if (url.protocol === "https:" || url.protocol === "http:") return value;
    } catch {}
  }
  function resolveMessageLink(value) {
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    if (/^https?:\/\//i.test(trimmed)) return trimmed;
    if (baseUrl) {
      try {
        const resolved = new URL(trimmed, baseUrl.endsWith("/") ? baseUrl : baseUrl + "/");
        if (resolved.protocol === "http:" || resolved.protocol === "https:") {
          return resolved.href;
        }
      } catch {}
    }
    return trimmed;
  }
  const type = file?.type?.split("/")[0];
  const kind = isRemoved
    ? "removed"
    : file
      ? ({ image: "photo", video: "video", audio: "voice" }[type] ?? "file")
      : message.t
        ? "system"
        : message.blocks?.length
          ? "blocks"
          : bareAttach?.image_url
            ? "photo"
            : bareAttach?.title_link
              ? "preview"
              : "text";
  const entries = Object.entries(message.reactions ?? {});
  const myEmoji = username
    ? entries
        .filter(([, r]) => Array.isArray(r?.usernames) && r.usernames.includes(username))
        .map(([emoji]) => emoji)
    : [];
  const avatar =
    accountId && message.u?.username
      ? "/api/accounts/" +
        encodeURIComponent(accountId) +
        "/rocket-avatar?u=" +
        encodeURIComponent(message.u.username)
      : undefined;
  const dims = (file ? attach : bareAttach)?.image_dimensions;
  const mediaWidth = Number(dims?.width);
  const mediaHeight = Number(dims?.height);
  const editedAtMs = message.editedAt ? new Date(message.editedAt).getTime() : NaN;
  const mapAttachment = (a, depth = 0) => {
    const messageLink = resolveMessageLink(a.message_link);
    return {
      title: a.title,
      text: a.text,
      description: a.description,
      author_name: a.author_name,
      ...(typeof a.author_icon === "string" ? { author_icon: a.author_icon } : {}),
      ...(messageLink ? { message_link: messageLink } : {}),
      ...(a.ts !== undefined ? { ts: a.ts } : {}),
      title_link: attachmentUrl(a.title_link, a.title),
      ...(a.title_link_download ? { title_link_download: true } : {}),
      ...(typeof a.type === "string" ? { type: a.type } : {}),
      author_link: attachmentUrl(a.author_link),
      ...(a.image_url ? { image_url: attachmentUrl(a.image_url, a.title) } : {}),
      ...(typeof a.image_type === "string" ? { image_type: a.image_type } : {}),
      ...(a.image_dimensions && typeof a.image_dimensions === "object"
        ? { image_dimensions: a.image_dimensions }
        : {}),
      ...(a.video_url ? { video_url: attachmentUrl(a.video_url, a.title) } : {}),
      ...(a.audio_url ? { audio_url: attachmentUrl(a.audio_url, a.title) } : {}),
      fields: a.fields,
      ...(depth < 3 && Array.isArray(a.attachments) && a.attachments.length
        ? { attachments: a.attachments.map((child) => mapAttachment(child, depth + 1)) }
        : {}),
    };
  };
  return {
    id: message._id,
    senderId: message.u?._id,
    author: message.u?.name || message.u?.username || (message.u?._id === userId ? "You" : "Unknown sender"),
    ...(avatar ? { avatar } : {}),
    text: isRemoved ? "" : (message.msg ?? ""),
    timestamp: new Date(message.ts ?? message._updatedAt).getTime(),
    ...(Number.isFinite(editedAtMs) && editedAtMs > 0 ? { editedAt: editedAtMs } : {}),
    kind,
    mine: message.u?._id === userId,
    parent: message.tmid ?? null,
    fileName: file?.name,
    attachment: asset ?? attachmentUrl(bareAttach?.image_url ?? bareAttach?.title_link, bareAttach?.title),
    ...(Number.isFinite(mediaWidth) && mediaWidth > 0 && Number.isFinite(mediaHeight) && mediaHeight > 0
      ? {
          media: {
            kind,
            name: file?.name,
            mimeType: file?.type,
            width: mediaWidth,
            height: mediaHeight,
          },
        }
      : {}),
    pinned: !!message.pinned,
    starred: message.starred?.some((s) => s._id === userId) ?? false,
    emojiCounts: Object.fromEntries(entries.map(([emoji, r]) => [emoji, r.usernames?.length ?? 0])),
    myEmoji,
    raw: {
      t: message.t,
      tcount: message.tcount,
      tlm: message.tlm,
      ...(message.tshow ? { tshow: true } : {}),
      ...(typeof message.unread === "boolean" ? { unread: message.unread } : {}),
      replies: message.replies,
      mentions: message.mentions,
      pinned: message.pinned,
      blocks: isRemoved ? undefined : message.blocks,
      reactions: message.reactions,
      attachments: isRemoved ? undefined : message.attachments?.map((a) => mapAttachment(a, 0)),
    },
  };
}
export async function connectRocket(account, { logger, store } = {}) {
  const { RocketClient } = await import("./rocket/index.ts");
  const activity=new EventTarget();
  const client = new RocketClient(account.url, account.session, {
    logger: logger?.child?.("rocket", { accountId: account.id }),
  });
  const roomTypes = new Map();
  const roomSlugs = new Map();
  const roomUnreadThreads = new Map();
  const messageRooms = new Map();
  const messageParents = new Map();
  const videoConfCache = new Map();
  const userInfoCache = new Map();
  const customEmojiIndex = new Map();
  const avatarInFlight = new Map();
  const MAX_CONCURRENT_AVATARS = 3;
  let activeAvatarFetches = 0;
  const avatarQueue = [];
  const runAvatarSlot = (fn) =>
    new Promise((resolve, reject) => {
      const start = () => {
        activeAvatarFetches++;
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            activeAvatarFetches--;
            const next = avatarQueue.shift();
            if (next) next();
          });
      };
      if (activeAvatarFetches < MAX_CONCURRENT_AVATARS) start();
      else avatarQueue.push(start);
    });
  const buildAvatarResponse = (contentType, data) =>
    new Response(data, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=604800",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  const safeExternalUrl = (value) => {
    if (typeof value !== "string" || !value.trim()) return undefined;
    try {
      const parsed = new URL(value.trim());
      if (["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password) {
        return parsed.href;
      }
    } catch {}
    return undefined;
  };
  const fetchVideoConfInfo = async (callId, expectedRoomId) => {
    if (!callId || typeof callId !== "string") return undefined;
    const now = Date.now();
    const cached = videoConfCache.get(callId);
    if (cached && cached.expiresAt > now) {
      if (expectedRoomId && cached.rid && cached.rid !== expectedRoomId) {
        throw new ApiError(404, "Video conference not found in chat");
      }
      return cached.info;
    }
    const raw = await client.videoConferenceInfo(callId);
    const call = raw?.call && typeof raw.call === "object" ? raw.call : raw;
    if (!call || typeof call !== "object") return undefined;
    const rid = typeof call.rid === "string" ? call.rid : undefined;
    const ended =
      call.status === 2 || call.status === 3 || call.status === 4 || Boolean(call.endedAt);
    const info = {
      callId: typeof call._id === "string" ? call._id : callId,
      url: safeExternalUrl(call.url),
      providerName: typeof call.providerName === "string" ? call.providerName : "",
      title: typeof call.title === "string" ? call.title : "",
      status: typeof call.status === "number" ? call.status : undefined,
      ended,
      ...(call.endedAt ? { endedAt: new Date(call.endedAt).getTime() } : {}),
      users: Array.isArray(call.users)
        ? call.users
            .map((u) => ({
              id: u?._id ?? u?.userId ?? "",
              name: u?.name || u?.username || "",
              username: u?.username || "",
              ...(u?.username
                ? {
                    avatar:
                      "/api/accounts/" +
                      encodeURIComponent(account.id) +
                      "/rocket-avatar?u=" +
                      encodeURIComponent(u.username),
                  }
                : {}),
            }))
            .filter((u) => u.name || u.id)
        : [],
    };
    videoConfCache.set(callId, {
      rid,
      info,
      expiresAt: now + (ended ? 300_000 : 15_000),
    });
    if (videoConfCache.size > 200) videoConfCache.delete(videoConfCache.keys().next().value);
    if (expectedRoomId && rid && rid !== expectedRoomId) {
      throw new ApiError(404, "Video conference not found in chat");
    }
    return info;
  };
  const enrichVideoConfs = async (messages, roomId) => {
    const callIds = new Set();
    for (const msg of messages) {
      for (const block of msg?.raw?.blocks ?? []) {
        if (block?.type === "video_conf" && typeof block.callId === "string" && block.callId) {
          callIds.add(block.callId);
        }
      }
    }
    if (!callIds.size) return messages;
    const resolved = new Map();
    const recentCallIds = [...callIds].slice(-3);
    await Promise.race([
      Promise.all(
        recentCallIds.map(async (callId) => {
          const info = await fetchVideoConfInfo(callId, roomId).catch(() => undefined);
          if (info) resolved.set(callId, info);
        }),
      ),
      new Promise((resolve) => setTimeout(resolve, 2500)),
    ]);
    if (!resolved.size) return messages;
    return messages.map((msg) => {
      if (!Array.isArray(msg?.raw?.blocks)) return msg;
      let changed = false;
      const blocks = msg.raw.blocks.map((block) => {
        if (block?.type === "video_conf" && resolved.has(block.callId)) {
          changed = true;
          return { ...block, info: resolved.get(block.callId) };
        }
        return block;
      });
      return changed ? { ...msg, raw: { ...msg.raw, blocks } } : msg;
    });
  };
  let selfUsername = account.name;
  let selfUsernameResolved = false;
  let selfUsernamePromise = null;
  const resolveSelfUsername = () => {
    if (selfUsernameResolved) return Promise.resolve(selfUsername);
    if (!selfUsernamePromise) {
      selfUsernamePromise = Promise.resolve()
        .then(() => client.me?.())
        .then((profile) => {
          if (typeof profile?.username === "string" && profile.username.trim()) {
            selfUsername = profile.username.trim();
            selfUsernameResolved = true;
          }
          return selfUsername;
        })
        .catch(() => selfUsername)
        .finally(() => {
          selfUsernamePromise = null;
        });
    }
    return selfUsernamePromise;
  };
  const rememberMessage = (doc) => {
    if (
      !selfUsernameResolved &&
      doc?.u?._id === account.session.userId &&
      typeof doc.u?.username === "string" &&
      doc.u.username.trim()
    ) {
      selfUsername = doc.u.username.trim();
      selfUsernameResolved = true;
    }
    if (!doc?._id || !doc?.rid) return;
    messageRooms.delete(doc._id);
    messageRooms.set(doc._id, doc.rid);
    if (messageRooms.size > 2000) messageRooms.delete(messageRooms.keys().next().value);
    if (doc.tmid) {
      messageParents.delete(doc._id);
      messageParents.set(doc._id, doc.tmid);
      if (messageParents.size > 2000) messageParents.delete(messageParents.keys().next().value);
    }
  };
  const message = (value) => {
    rememberMessage(value);
    return rocketMessage(value, account.session.userId, account.id, account.url, account.name);
  };
  return {
    blockAction:(rid,mid,input)=>interact(client,rid,mid,input),
    blockOptions:(rid,mid,input)=>optionsFor(client,rid,mid,input),
    blockView:(rid,mid,input)=>viewInteraction(client,rid,mid,input),
    createRoom: (type, name, members) => client.createRoom(type, name, members),
    join: (id, code) => client.join(id, code),
    async emojis(opts = {}) {
      const hasPaging = opts.count !== undefined || opts.offset !== undefined;
      const key = hasPaging ? JSON.stringify([opts.count ?? 50, opts.offset ?? 0]) : "all";
      const indexResult = (result) => {
        if (!Array.isArray(result?.emojis)) return;
        for (const item of result.emojis) {
          if (!item?.name || !item?.extension) continue;
          const entry = { name: item.name, extension: item.extension };
          customEmojiIndex.set(item.name.toLowerCase(), entry);
          if (Array.isArray(item.aliases)) {
            for (const alias of item.aliases) {
              if (typeof alias === "string" && alias.trim()) {
                customEmojiIndex.set(alias.trim().toLowerCase(), entry);
              }
            }
          }
        }
      };
      const cached = store?.cachedValue?.(account.id, "emojis", key);
      if (cached) {
        indexResult(cached);
        return cached;
      }
      const result = await client.emojis(opts);
      indexResult(result);
      store?.cacheValue?.(account.id, "emojis", key, result, 6 * 3600_000);
      return result;
    },
    async customEmoji(rawName) {
      const lookupKey = String(rawName || "")
        .trim()
        .replace(/^:+|:+$/g, "")
        .toLowerCase();
      if (!lookupKey) throw new ApiError(400, "Missing custom emoji name");
      let entry = customEmojiIndex.get(lookupKey);
      if (!entry) {
        await this.emojis({});
        entry = customEmojiIndex.get(lookupKey);
      }
      if (!entry) throw new ApiError(404, "Custom emoji not found");
      const cacheKey = `emoji:${entry.name}.${entry.extension}`;
      const fetchAndCache = () => {
        let pending = avatarInFlight.get(cacheKey);
        if (!pending) {
          pending = runAvatarSlot(async () => {
            try {
              const res = await client.customEmoji(entry.name, entry.extension);
              const contentType = res.headers.get("Content-Type") || "image/png";
              const bytes = Buffer.from(await res.arrayBuffer());
              if (bytes.length > 0 && bytes.length <= 1024 * 1024) {
                try {
                  store?.cacheAsset?.(account.id, cacheKey, {
                    status: 200,
                    contentType,
                    data: bytes,
                    ttlMs: 7 * 24 * 3600_000,
                  });
                } catch {}
              }
              return { ok: true, contentType, bytes };
            } catch (error) {
              if (error?.status === 404) {
                try {
                  store?.cacheAsset?.(account.id, cacheKey, {
                    status: 404,
                    contentType: "",
                    data: null,
                    ttlMs: 30 * 60_000,
                  });
                } catch {}
              }
              throw error;
            }
          }).finally(() => {
            if (avatarInFlight.get(cacheKey) === pending) avatarInFlight.delete(cacheKey);
          });
          avatarInFlight.set(cacheKey, pending);
        }
        return pending;
      };
      const cached = store?.cachedAsset?.(account.id, cacheKey, Date.now(), { allowStale: true });
      if (cached) {
        if (cached.status === 200 && cached.data) {
          if (cached.stale) void fetchAndCache().catch(() => {});
          return buildAvatarResponse(cached.contentType || "image/png", cached.data);
        }
        throw new ApiError(404, "Custom emoji not found");
      }
      const fetched = await fetchAndCache();
      return buildAvatarResponse(fetched.contentType, fetched.bytes);
    },
    async avatar(kind, key) {
      const cacheKey = `avatar:${kind}:${key}`;
      const fetchAndCache = () => {
        let pending = avatarInFlight.get(cacheKey);
        if (!pending) {
          pending = runAvatarSlot(async () => {
            try {
              const res = await client.avatar(kind, key);
              const contentType = res.headers.get("Content-Type") || "image/png";
              const bytes = Buffer.from(await res.arrayBuffer());
              if (bytes.length > 0 && bytes.length <= 512 * 1024) {
                try {
                  store?.cacheAsset?.(account.id, cacheKey, {
                    status: 200,
                    contentType,
                    data: bytes,
                    ttlMs: 7 * 24 * 3600_000,
                  });
                } catch {}
              }
              return { ok: true, contentType, bytes };
            } catch (error) {
              if (error?.status === 404) {
                try {
                  store?.cacheAsset?.(account.id, cacheKey, {
                    status: 404,
                    contentType: "",
                    data: null,
                    ttlMs: 30 * 60_000,
                  });
                } catch {}
              }
              throw error;
            }
          }).finally(() => {
            if (avatarInFlight.get(cacheKey) === pending) avatarInFlight.delete(cacheKey);
          });
          avatarInFlight.set(cacheKey, pending);
        }
        return pending;
      };
      const cached = store?.cachedAsset?.(account.id, cacheKey, Date.now(), { allowStale: true });
      if (cached) {
        if (cached.status === 200 && cached.data) {
          if (cached.stale) void fetchAndCache().catch(() => {});
          return buildAvatarResponse(cached.contentType || "image/png", cached.data);
        }
        throw new ApiError(404, "Avatar not found");
      }
      // Never hold a browser HTTP/1.1 socket for >1.2s waiting on a cold Rocket.Chat avatar:
      // keep warming the SQLite cache in background and free the socket for chat/message requests.
      const pending = fetchAndCache();
      const SLOW = Symbol("avatar-slow");
      let timer;
      const raced = await Promise.race([
        pending,
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(SLOW), 1200);
          timer.unref?.();
        }),
      ]);
      clearTimeout(timer);
      if (raced === SLOW) {
        void pending.catch(() => {});
        return new Response(null, {
          status: 503,
          headers: { "Cache-Control": "no-store" },
        });
      }
      return buildAvatarResponse(raced.contentType, raced.bytes);
    },
    async members(id, { includeRoles, ...opts } = {}) {
      const type = await roomType(id);
      const page = client.members(type, id, opts);
      // Some workspaces allow listing members but restrict the roles endpoint.
      const [result, data] = await Promise.all([
        page, includeRoles ? client.roomRoles(type, id).catch(() => null) : null,
      ]);
      const roles = new Map(data?.roles?.map(entry => [entry.u._id, entry.roles]));
      return {
        ...result,
        members: result.members.map(member => ({
          ...member,
          roles: roles.get(member._id) ?? member.roles ?? [],
          isSelf: member._id === account.session.userId,
        })),
      };
    },
    async invite(id, userId) {
      return client.invite(await roomType(id), id, userId);
    },
    async kick(id, userId) {
      return client.kick(await roomType(id), id, userId);
    },
    async leave(id) {
      return client.leave(await roomType(id), id);
    },
    async starred(id, opts) {
      const page = await client.starred(id, opts);
      return { ...page, messages: await enrichVideoConfs(page.messages.map(message), id) };
    },
    async pinned(id, opts) {
      const page = await client.pinned(id, opts);
      return { ...page, messages: await enrichVideoConfs(page.messages.map(message), id) };
    },
    async rooms() {
      const list = await client.rooms();
      roomTypes.clear();
      roomSlugs.clear();
      roomUnreadThreads.clear();
      for (const r of list) {
        roomTypes.set(r.id, r.type);
        roomSlugs.set(r.id, r.raw?.name || r.subscription?.name || r.id);
        const tunread = Array.isArray(r.subscription?.tunread) ? r.subscription.tunread : [];
        if (tunread.length) roomUnreadThreads.set(r.id, new Set(tunread));
      }
      return list.map((r) => {
        const dmPeer =
          r.type === "d"
            ? r.subscription?.name ||
              (Array.isArray(r.raw?.usernames)
                ? r.raw.usernames.find((u) => u && u !== account.name)
                : undefined)
            : undefined;
        const avatar = dmPeer
          ? "/api/accounts/" +
            encodeURIComponent(account.id) +
            "/rocket-avatar?u=" +
            encodeURIComponent(dmPeer)
          : typeof r.raw?.avatarETag === "string" && r.raw.avatarETag
            ? "/api/accounts/" +
              encodeURIComponent(account.id) +
              "/rocket-avatar?room=" +
              encodeURIComponent(r.id) +
              "&v=" +
              encodeURIComponent(r.raw.avatarETag)
            : undefined;
        const tunread = Array.isArray(r.subscription?.tunread) ? r.subscription.tunread : [];
        const userMentions = Number(r.subscription?.userMentions) || 0;
        const groupMentions = Number(r.subscription?.groupMentions) || 0;
        const unreadMentions = userMentions + groupMentions;
        const desktopNotif = r.subscription?.desktopNotifications;
        const lmTs = r.raw?.lm ? new Date(r.raw.lm).getTime() : 0;
        const lastMsgTs = r.raw?.lastMessage?.ts ? new Date(r.raw.lastMessage.ts).getTime() : 0;
        const subUpdatedTs = r.subscription?._updatedAt
          ? new Date(r.subscription._updatedAt).getTime()
          : 0;
        const bestTs =
          tunread.length > 0
            ? Math.max(Number.isFinite(lmTs) ? lmTs : 0, Number.isFinite(lastMsgTs) ? lastMsgTs : 0)
            : Number.isFinite(lastMsgTs) && lastMsgTs > 0
              ? lastMsgTs
              : Number.isFinite(lmTs) && lmTs > 0
                ? lmTs
                : 0;
        const rawLastMsg = r.raw?.lastMessage;
        const lastMsgRemoved = rawLastMsg?.t === "rm";
        const suppressRemovedUnread =
          lastMsgRemoved && (r.unread ?? 0) <= 1 && tunread.length === 0;
        const effectiveUnread = suppressRemovedUnread ? 0 : (r.unread ?? 0);
        const effectiveUnreadMark = suppressRemovedUnread ? false : Boolean(r.subscription?.alert);
        const effectiveUserMentions = suppressRemovedUnread ? 0 : userMentions;
        const effectiveGroupMentions = suppressRemovedUnread ? 0 : groupMentions;
        const effectiveUnreadMentions = suppressRemovedUnread ? 0 : unreadMentions;
        const mappedLastMsg = rawLastMsg
          ? rocketMessage(rawLastMsg, account.session.userId, account.id, account.url, account.name)
          : undefined;
        const slug = r.type === "d" ? dmPeer : (r.raw?.name || r.subscription?.name);
        return {
          id: r.id,
          name: r.name,
          ...(slug ? { slug } : {}),
          avatar,
          type: { c: "Channel", d: "Direct message", p: "Private room" }[r.type] ?? "Room",
          summary: formatMessagePreview(mappedLastMsg),
          unread: effectiveUnread,
          unreadMark: effectiveUnreadMark,
          ...(effectiveUnreadMentions > 0 ? { unreadMentions: effectiveUnreadMentions } : {}),
          ...(effectiveUserMentions > 0 ? { userMentions: effectiveUserMentions } : {}),
          ...(effectiveGroupMentions > 0 ? { groupMentions: effectiveGroupMentions } : {}),
          ...(desktopNotif === "all" || desktopNotif === "mentions" || desktopNotif === "nothing"
            ? { rocketDesktopNotifications: desktopNotif }
            : {}),
          ...(r.subscription?.muteGroupMentions ? { muteGroupMentions: true } : {}),
          muted: !!r.subscription?.disableNotifications,
          archived: !!r.raw?.archived,
          timestamp: bestTs > 0 ? new Date(bestTs).toISOString() : r.raw?.lastMessage?.ts,
          ...(r.raw?.lastMessage
            ? {
                lastMessage: {
                  id: r.raw.lastMessage._id,
                  mine: r.raw.lastMessage.u?._id === account.session.userId,
                  ...(Number.isFinite(lastMsgTs) && lastMsgTs > 0 ? { timestamp: lastMsgTs } : {}),
                  ...(typeof r.raw.lastMessage.unread === "boolean"
                    ? { raw: { unread: r.raw.lastMessage.unread } }
                    : {}),
                },
              }
            : {}),
          ...(tunread.length ? { unreadThreads: tunread } : {}),
          ...(tunread.length && Number.isFinite(subUpdatedTs) && subUpdatedTs > 0
            ? { subscriptionUpdatedAt: subUpdatedTs }
            : {}),
        };
      });
    },
    async history(id, opts) {
      const page = await client.history(id, opts);
      const mapped = page.messages.map(message).sort((a, b) => a.timestamp - b.timestamp);
      return {
        messages: await enrichVideoConfs(mapped, id),
        cursor: page.cursor?.previous ?? (typeof page.cursor === "string" ? page.cursor : null),
      };
    },
    async videoConferenceInfo(id, callId) {
      const info = await fetchVideoConfInfo(callId, id);
      if (!info) throw new ApiError(404, "Video conference not found");
      return info;
    },
    async videoConferenceJoin(id, callId, state = {}) {
      const info = await fetchVideoConfInfo(callId, id).catch((err) => {
        if (err instanceof ApiError) throw err;
        return undefined;
      });
      try {
        const joined = await client.videoConferenceJoin(callId, {
          ...(typeof state?.mic === "boolean" ? { mic: state.mic } : {}),
          ...(typeof state?.cam === "boolean" ? { cam: state.cam } : {}),
        });
        const url = safeExternalUrl(joined?.url) ?? info?.url;
        if (!url) throw new ApiError(404, "Video conference link unavailable");
        return {
          url,
          providerName: joined?.providerName || info?.providerName || "",
          ...(info ? { info } : {}),
        };
      } catch (err) {
        if (err instanceof ApiError) throw err;
        if (info?.url) {
          return { url: info.url, providerName: info.providerName || "", info };
        }
        throw err;
      }
    },
    async userInfo(username) {
      const clean = String(username ?? "").trim().replace(/^@+/, "");
      if (!clean) throw new ApiError(400, "Missing username");
      const now = Date.now();
      const key = clean.toLowerCase();
      const cached = userInfoCache.get(key);
      if (cached && cached.expiresAt > now) return cached.info;
      const diskCached = store?.cachedValue?.(account.id, "userInfo", key, now);
      if (diskCached) {
        userInfoCache.set(key, { info: diskCached, expiresAt: now + 60_000 });
        return diskCached;
      }
      const user = await client.userInfo(clean);
      if (!user || typeof user !== "object") throw new ApiError(404, "User not found");
      const resolvedUsername =
        typeof user.username === "string" && user.username.trim() ? user.username.trim() : clean;
      const info = {
        id: typeof user._id === "string" ? user._id : "",
        username: resolvedUsername,
        name: typeof user.name === "string" && user.name.trim() ? user.name.trim() : resolvedUsername,
        ...(typeof user.bio === "string" && user.bio.trim() ? { bio: user.bio.trim() } : {}),
        ...(typeof user.status === "string" ? { status: user.status } : {}),
        statusText: typeof user.statusText === "string" ? user.statusText.trim() : "",
        ...(typeof user.utcOffset === "number" && Number.isFinite(user.utcOffset)
          ? { utcOffset: user.utcOffset }
          : {}),
        avatar:
          "/api/accounts/" +
          encodeURIComponent(account.id) +
          "/rocket-avatar?u=" +
          encodeURIComponent(resolvedUsername),
      };
      userInfoCache.set(key, { info, expiresAt: now + 60_000 });
      if (userInfoCache.size > 500) userInfoCache.delete(userInfoCache.keys().next().value);
      try {
        store?.cacheValue?.(account.id, "userInfo", key, info, 30 * 60_000, now);
      } catch {}
      return info;
    },
    async openDirectMessage(username) {
      const clean = String(username ?? "").trim().replace(/^@+/, "");
      if (!clean) throw new ApiError(400, "Missing username");
      const room = await client.createDirectMessage(clean);
      const roomId = room?.rid || room?._id;
      if (!roomId || typeof roomId !== "string") {
        throw new ApiError(404, "Direct message room unavailable");
      }
      return { roomId, chatId: publicChatId(account.id, roomId) };
    },
    async send(id, text, options) {
      if (options?.threadId) await verifyRoom(id, options.threadId);
      let finalText = text;
      if (options?.quoteMessageId) {
        finalText = (await quotePrefix(id, options.quoteMessageId)) + finalText;
      }
      const sent = message(await client.send(id, finalText, options));
      if (options?.threadId) {
        const unreadSet = roomUnreadThreads.get(id);
        if (unreadSet) {
          unreadSet.delete(options.threadId);
          if (!unreadSet.size) roomUnreadThreads.delete(id);
        }
        await client.readThread(options.threadId).catch(() => {});
      }
      return sent;
    },
    async upload(id, file, text, threadId, _mediaKind, _mentions, quoteMessageId, onProgress, delivery) {
      if (threadId) await verifyRoom(id, threadId);
      let finalText = text;
      if (quoteMessageId) {
        finalText = (await quotePrefix(id, quoteMessageId)) + (finalText || "");
      }
      delivery?.signal.throwIfAborted();
      onProgress?.(-1, "uploading");
      const staged = await client.stageUpload(id, file, file.name);
      delivery?.signal.throwIfAborted();
      onProgress?.(0.95, "sending");
      const sent = message(await client.confirmUpload(id, staged.id, { text: finalText, threadId }));
      if (threadId) {
        const unreadSet = roomUnreadThreads.get(id);
        if (unreadSet) {
          unreadSet.delete(threadId);
          if (!unreadSet.size) roomUnreadThreads.delete(id);
        }
        await client.readThread(threadId).catch(() => {});
      }
      return sent;
    },
    download: (...args) => client.download(...args),
    unread: (id) => client.unread(id),
    async pin(id, mid, selected) {
      await verifyRoom(id, mid);
      await client.pin(mid, selected);
    },
    async star(id, mid, selected) {
      await verifyRoom(id, mid);
      await client.star(mid, selected);
    },
    async edit(id, mid, text, opts) {
      if (opts?.file) {
        throw new ApiError(422, "Rocket.Chat does not support replacing media when editing a message");
      }
      if (!String(text ?? "").trim()) {
        throw new ApiError(400, "Enter a message");
      }
      return message(await client.edit(id, mid, text));
    },
    remove: (id, mid, revoke = true) => {
      if (!revoke) throw new ApiError(422, "Rocket.Chat does not support deleting only for yourself");
      return client.remove(id, mid);
    },
    async read(id, opts) {
      if (opts?.threadId) {
        const unreadSet = roomUnreadThreads.get(id);
        if (unreadSet) {
          unreadSet.delete(opts.threadId);
          if (!unreadSet.size) roomUnreadThreads.delete(id);
        }
        await client.readThread(opts.threadId);
        return;
      }
      const readThreads = opts?.readThreads ?? true;
      await client.read(id, readThreads);
      if (readThreads) roomUnreadThreads.delete(id);
    },
    setMuted:(id,selected)=>client.setMuted(id,selected),
    async react(id, mid, emoji, react) {
      await verifyRoom(id, mid);
      return client.react(mid, emoji, react);
    },
    async thread(id, mid, opts) {
      const cachedRoom = messageRooms.get(mid);
      if (cachedRoom !== undefined && cachedRoom !== id)
        throw new ApiError(404, "Message not found in chat");
      // Rocket.Chat offsets start at the oldest reply. Keep the upper bound fixed
      // when paging backwards so appended replies cannot shift older pages.
      const count = opts.count ?? 50;
      const before = opts.cursor?.startsWith("before:") ? Number(opts.cursor.slice(7)) : undefined;
      const latest = opts.cursor == null && opts.offset == null;
      let offset = before === undefined
        ? Number(opts.cursor ?? opts.offset ?? 0)
        : Math.max(0, before - count);
      if (!Number.isSafeInteger(offset) || offset < 0 ||
          (before !== undefined && (!Number.isSafeInteger(before) || before <= 0))) {
        throw new ApiError(400, "Invalid thread cursor");
      }
      const readPage = async (start, size) => {
        const page = await client.thread(mid, { count: size, offset: start });
        if (page.messages.some((m) => m.rid && m.rid !== id))
          throw new ApiError(404, "Message not found in chat");
        return page;
      };
      let result = await readPage(offset, before === undefined ? count : before - offset);
      if (latest && result.total > count) {
        offset = result.total - count;
        result = await readPage(offset, count);
      }
      if (result.messages.length > 0) {
        rememberMessage({ _id: mid, rid: id });
      } else if (cachedRoom === undefined) {
        await verifyRoom(id, mid);
      }
      const next = offset + result.messages.length;
      return {
        messages: await enrichVideoConfs(result.messages.map(message), id),
        cursor: latest || before !== undefined
          ? offset > 0 ? "before:" + offset : null
          : next < result.total && next > offset ? String(next) : null,
      };
    },
    async threads(id, opts = {}) {
      const offset = Number(opts.cursor ?? opts.offset ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0) throw new ApiError(400, "Invalid threads cursor");
      const type = ["all", "following", "unread"].includes(opts.type) ? opts.type : "all";
      const result = await client.threads(id, {
        type,
        text: typeof opts.text === "string" ? opts.text.trim() || undefined : undefined,
        count: opts.count ?? 50,
        offset,
      });
      const list = Array.isArray(result.threads) ? result.threads : [];
      const next = offset + list.length;
      const unreadSet = roomUnreadThreads.get(id);
      return {
        messages: list.map((doc) => {
          const dto = message(doc);
          const replies = Array.isArray(doc.replies) ? doc.replies : [];
          const mentions = Array.isArray(doc.mentions) ? doc.mentions : [];
          const participating =
            doc.u?._id === account.session.userId || replies.includes(account.session.userId);
          const mentioned = mentions.some(
            (m) =>
              m?._id === account.session.userId ||
              m?.username === account.name ||
              m?._id === "all" ||
              m?._id === "here",
          );
          return {
            ...dto,
            threadLastAt: doc.tlm ? new Date(doc.tlm).getTime() : dto.timestamp,
            threadParticipating: participating,
            threadMentioned: mentioned,
            threadUnread: type === "unread" ? true : Boolean(unreadSet?.has(doc._id)),
          };
        }),
        total: result.total ?? list.length,
        cursor: next < (result.total ?? 0) && next > offset ? String(next) : null,
      };
    },
    async around(id, mid, opts) {
      const verifiedDoc = await verifyRoom(id, mid);
      const page = await client.history(id, { aroundId: mid, count: opts.count });
      const anchorInPage = page.messages.find((m) => m._id === mid);
      let anchorParent = anchorInPage?.tmid || verifiedDoc?.tmid || messageParents.get(mid);
      if (!anchorInPage && !anchorParent && !verifiedDoc) {
        const target = await client.message(mid).catch(() => undefined);
        if (target) {
          rememberMessage(target);
          if (target.rid === id && target.tmid) anchorParent = target.tmid;
        }
      }
      return {
        messages: await enrichVideoConfs(
          page.messages.map(message).sort((a, b) => a.timestamp - b.timestamp),
          id,
        ),
        cursor: page.cursor?.previous ?? null,
        ...(anchorParent ? { anchorParent } : {}),
      };
    },
    async search(id, query, opts = {}) {
      if (!query && opts.kind && opts.kind !== "links") {
        const page = await client.history(id, {
          count: opts.count ?? 50, cursor: opts.cursor, showThreadMessages: true,
        });
        const docs = page.messages.filter(m => !opts.fromPeerId ||
          (opts.fromPeerId === "me" ? m.u?._id === account.session.userId : m.u?.username === opts.fromPeerId));
        return {messages: filterRocket(docs.map(message),opts), cursor: page.cursor?.previous ?? null};
      }
      const term = rocketSearchText(query, opts);
      const offset = Number(opts.cursor ?? 0);
      if (!Number.isSafeInteger(offset) || offset < 0)
        throw new ApiError(400, "Invalid search cursor");
      const page = await client.search(id, term, { count: opts.count ?? 50, offset });
      return {
        messages: filterRocket(page.map(message), opts),
        cursor: page.length === (opts.count ?? 50) ? String(offset + page.length) : null,
      };
    },
    async searchAll(query, opts = {}) {
      const rooms = await client.rooms();
      if (!rooms.length) return { messages: [], cursor: null };
      const docs = await globalSearch(
        client,
        rocketSearchText(query, opts),
        rooms[0].id,
        opts.count ?? 50,
      );
      const hits = docs.map((doc) => ({
        ...message(doc),
        chatId: publicChatId(account.id, doc.rid),
      }));
      return { messages: filterRocket(hits, opts), cursor: null };
    },
    async typing(id, active, threadId) {
      const name =
        !selfUsernameResolved && typeof selfUsername === "string" && selfUsername.includes("@")
          ? await resolveSelfUsername()
          : (void resolveSelfUsername(), selfUsername);
      activity.dispatchEvent(new CustomEvent("typing", { detail: { id, name, active, threadId } }));
    },
    updates: account.session.oauth
      ? async (_ids,notify,{signal})=>{
          try {
            for await(const _tick of ticks(30000,undefined,{signal,ref:false}))notify({type:"resync"});
          } catch(error){if(!signal.aborted)throw error;}
        }
      : (ids, cb, options) =>
          client.updates(
            ids,
            (event) => {
              if (
                event.type === "activity" &&
                (event.name === selfUsername || event.name === account.name)
              ) {
                return;
              }
              if (event.type === "message" && event.message) {
                const liveMsg = message(event.message);
                const hasVideoConf =
                  Array.isArray(liveMsg.raw?.blocks) &&
                  liveMsg.raw.blocks.some(
                    (b) => b?.type === "video_conf" && typeof b.callId === "string" && b.callId,
                  );
                if (hasVideoConf) {
                  void enrichVideoConfs([liveMsg], event.roomId ?? event.message.rid)
                    .then((enriched) => {
                      if (!options?.signal?.aborted) cb({ ...event, liveMessages: enriched });
                    })
                    .catch(() => {
                      if (!options?.signal?.aborted) cb({ ...event, liveMessages: [liveMsg] });
                    });
                  return;
                }
                cb({ ...event, liveMessages: [liveMsg] });
                return;
              }
              cb(event);
            },
            { ...options, activity },
          ),
    logout: () => client.logout(),
  };
  async function roomMeta(id) {
    let type = roomTypes.get(id);
    let slug = roomSlugs.get(id);
    if (!type) {
      const list = await client.rooms();
      roomTypes.clear();
      roomSlugs.clear();
      for (const r of list) {
        roomTypes.set(r.id, r.type);
        roomSlugs.set(r.id, r.raw?.name || r.subscription?.name || r.id);
      }
      type = roomTypes.get(id);
      slug = roomSlugs.get(id);
    }
    if (!type) throw new ApiError(404, "Chat not found");
    return { type, slug: slug || id };
  }
  async function roomType(id) {
    const { type } = await roomMeta(id);
    if (type !== "c" && type !== "p")
      throw new ApiError(422, "Channel or private room required");
    return type;
  }
  async function quotePrefix(roomId, quoteMessageId) {
    await verifyRoom(roomId, quoteMessageId);
    const { type, slug } = await roomMeta(roomId);
    const base = String(account.url || "").replace(/\/+$/, "");
    const kind = type === "d" ? "direct" : type === "c" ? "channel" : "group";
    const target = type === "d" ? roomId : slug;
    return `[ ](${base}/${kind}/${encodeURIComponent(target)}?msg=${encodeURIComponent(quoteMessageId)}) `;
  }
  async function verifyRoom(roomId, messageId) {
    const cachedRoom = messageRooms.get(messageId);
    if (cachedRoom !== undefined) {
      if (cachedRoom !== roomId) throw new ApiError(404, "Message not found in chat");
      return undefined;
    }
    const target = await client.message(messageId);
    rememberMessage(target);
    if (target.rid !== roomId) throw new ApiError(404, "Message not found in chat");
    return target;
  }
}
