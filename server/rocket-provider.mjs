import {setInterval as ticks} from "node:timers/promises";
import {interact,optionsFor,viewInteraction} from "./rocket/interactions.ts";
import { globalSearch } from "./rocket/search.mjs";
import { filterRocket, rocketSearchText } from "./search.mjs";
import { ApiError, publicChatId } from "./store.mjs";

export function rocketMessage(message, userId, accountId) {
  const file = message.file ?? message.files?.[0];
  const attach = message.attachments?.[0];
  const files = [...(message.files ?? []), ...(message.file ? [message.file] : [])];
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
  const type = file?.type?.split("/")[0];
  const kind = file
    ? ({ image: "photo", video: "video", audio: "voice" }[type] ?? "file")
    : message.t === "rm"
      ? "removed"
      : message.t
        ? "system"
        : message.blocks?.length
          ? "blocks"
          : attach?.image_url
            ? "photo"
            : attach?.title_link
              ? "preview"
              : "text";
  const entries = Object.entries(message.reactions ?? {});
  const avatar =
    accountId && message.u?.username
      ? "/api/accounts/" +
        encodeURIComponent(accountId) +
        "/rocket-avatar?u=" +
        encodeURIComponent(message.u.username)
      : undefined;
  const dims = attach?.image_dimensions;
  const mediaWidth = Number(dims?.width);
  const mediaHeight = Number(dims?.height);
  return {
    id: message._id,
    senderId: message.u?._id,
    author: message.u?.name || message.u?.username || (message.u?._id === userId ? "You" : "Unknown sender"),
    ...(avatar ? { avatar } : {}),
    text: message.msg ?? "",
    timestamp: new Date(message.ts ?? message._updatedAt).getTime(),
    kind,
    mine: message.u?._id === userId,
    parent: message.tmid ?? null,
    fileName: file?.name,
    attachment: asset ?? attachmentUrl(attach?.image_url ?? attach?.title_link, attach?.title),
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
    raw: {
      t: message.t,
      tcount: message.tcount,
      tlm: message.tlm,
      replies: message.replies,
      mentions: message.mentions,
      pinned: message.pinned,
      blocks: message.blocks,
      reactions: message.reactions,
      attachments: message.attachments?.map((a) => ({
        title: a.title,
        text: a.text,
        description: a.description,
        author_name: a.author_name,
        title_link: attachmentUrl(a.title_link, a.title),
        author_link: attachmentUrl(a.author_link),
        fields: a.fields,
      })),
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
  const roomUnreadThreads = new Map();
  const messageRooms = new Map();
  const videoConfCache = new Map();
  const userInfoCache = new Map();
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
        "Cache-Control": "private, max-age=86400",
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
  const rememberMessage = (doc) => {
    if (!doc?._id || !doc?.rid) return;
    messageRooms.delete(doc._id);
    messageRooms.set(doc._id, doc.rid);
    if (messageRooms.size > 2000) messageRooms.delete(messageRooms.keys().next().value);
  };
  const message = (value) => {
    rememberMessage(value);
    return rocketMessage(value, account.session.userId, account.id);
  };
  return {
    blockAction:(rid,mid,input)=>interact(client,rid,mid,input),
    blockOptions:(rid,mid,input)=>optionsFor(client,rid,mid,input),
    blockView:(rid,mid,input)=>viewInteraction(client,rid,mid,input),
    createRoom: (type, name, members) => client.createRoom(type, name, members),
    join: (id, code) => client.join(id, code),
    async emojis(opts = {}) {
      const key = JSON.stringify([opts.count ?? 50, opts.offset ?? 0]);
      const cached = store?.cachedValue?.(account.id, "emojis", key);
      if (cached) return cached;
      const result = await client.emojis(opts);
      store?.cacheValue?.(account.id, "emojis", key, result, 6 * 3600_000);
      return result;
    },
    async avatar(kind, key) {
      const cacheKey = `avatar:${kind}:${key}`;
      const cached = store?.cachedAsset?.(account.id, cacheKey);
      if (cached) {
        if (cached.status === 200 && cached.data) {
          return buildAvatarResponse(cached.contentType || "image/png", cached.data);
        }
        throw new ApiError(404, "Avatar not found");
      }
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
                  ttlMs: 24 * 3600_000,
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
                  ttlMs: 10 * 60_000,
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
      const entry = await pending;
      return buildAvatarResponse(entry.contentType, entry.bytes);
    },
    async members(id, opts) {
      return client.members(await roomType(id), id, opts);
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
      return { ...page, messages: page.messages.map(message) };
    },
    async pinned(id, opts) {
      const page = await client.pinned(id, opts);
      return { ...page, messages: page.messages.map(message) };
    },
    async rooms() {
      const list = await client.rooms();
      roomTypes.clear();
      roomUnreadThreads.clear();
      for (const r of list) {
        roomTypes.set(r.id, r.type);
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
          : "/api/accounts/" +
            encodeURIComponent(account.id) +
            "/rocket-avatar?room=" +
            encodeURIComponent(r.id);
        const tunread = Array.isArray(r.subscription?.tunread) ? r.subscription.tunread : [];
        const userMentions = Number(r.subscription?.userMentions) || 0;
        const groupMentions = Number(r.subscription?.groupMentions) || 0;
        const unreadMentions = userMentions + groupMentions;
        const desktopNotif = r.subscription?.desktopNotifications;
        const lmTs = r.raw?.lm ? new Date(r.raw.lm).getTime() : 0;
        const lastMsgTs = r.raw?.lastMessage?.ts ? new Date(r.raw.lastMessage.ts).getTime() : 0;
        const bestTs =
          tunread.length > 0
            ? Math.max(Number.isFinite(lmTs) ? lmTs : 0, Number.isFinite(lastMsgTs) ? lastMsgTs : 0)
            : Number.isFinite(lastMsgTs) && lastMsgTs > 0
              ? lastMsgTs
              : Number.isFinite(lmTs) && lmTs > 0
                ? lmTs
                : 0;
        return {
          id: r.id,
          name: r.name,
          avatar,
          type: { c: "Channel", d: "Direct message", p: "Private room" }[r.type] ?? "Room",
          summary: r.raw?.lastMessage?.msg ?? "",
          unread: r.unread ?? 0,
          unreadMark: Boolean(r.subscription?.alert),
          ...(unreadMentions > 0 ? { unreadMentions } : {}),
          ...(userMentions > 0 ? { userMentions } : {}),
          ...(groupMentions > 0 ? { groupMentions } : {}),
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
                  ...(typeof r.raw.lastMessage.unread === "boolean"
                    ? { raw: { unread: r.raw.lastMessage.unread } }
                    : {}),
                },
              }
            : {}),
          ...(tunread.length ? { unreadThreads: tunread } : {}),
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
        status: typeof user.status === "string" ? user.status : "offline",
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
      const sent = message(await client.send(id, text, options));
      if (options?.threadId) {
        const unreadSet = roomUnreadThreads.get(id);
        if (unreadSet) {
          unreadSet.delete(options.threadId);
          if (!unreadSet.size) roomUnreadThreads.delete(id);
        }
        void client.readThread(options.threadId).catch(() => {});
      }
      return sent;
    },
    async upload(id, file, text, threadId) {
      if (threadId) await verifyRoom(id, threadId);
      const staged = await client.stageUpload(id, file, file.name);
      const sent = message(await client.confirmUpload(id, staged.id, { text, threadId }));
      if (threadId) {
        const unreadSet = roomUnreadThreads.get(id);
        if (unreadSet) {
          unreadSet.delete(threadId);
          if (!unreadSet.size) roomUnreadThreads.delete(id);
        }
        void client.readThread(threadId).catch(() => {});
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
    async edit(id, mid, text) {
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
      const offset=Number(opts.cursor??opts.offset??0);
      if(!Number.isSafeInteger(offset)||offset<0)throw new ApiError(400,"Invalid thread cursor");
      const result=await client.thread(mid,{count:opts.count,offset});
      if (result.messages.length > 0) {
        if (result.messages.some((m) => m.rid && m.rid !== id))
          throw new ApiError(404, "Message not found in chat");
        rememberMessage({ _id: mid, rid: id });
      } else if (cachedRoom === undefined) {
        await verifyRoom(id, mid);
      }
      const next=offset+result.messages.length;
      return {
        messages: await enrichVideoConfs(result.messages.map(message), id),
        cursor: next < result.total && next > offset ? String(next) : null,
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
      await verifyRoom(id, mid);
      const page = await client.history(id, { aroundId: mid, count: opts.count });
      return {
        messages: await enrichVideoConfs(
          page.messages.map(message).sort((a, b) => a.timestamp - b.timestamp),
          id,
        ),
        cursor: page.cursor?.previous ?? null,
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
    typing:(id,active,threadId)=>{activity.dispatchEvent(new CustomEvent("typing",{detail:{id,name:account.name,active,threadId}}));},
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
              if (event.type === "message" && event.message) {
                cb({ ...event, liveMessages: [message(event.message)] });
                return;
              }
              cb(event);
            },
            { ...options, activity },
          ),
    logout: () => client.logout(),
  };
  async function roomType(id) {
    let type = roomTypes.get(id);
    if (!type) {
      const list = await client.rooms();
      roomTypes.clear();
      for (const r of list) roomTypes.set(r.id, r.type);
      type = roomTypes.get(id);
    }
    if (!type) throw new ApiError(404, "Chat not found");
    if (type !== "c" && type !== "p")
      throw new ApiError(422, "Channel or private room required");
    return type;
  }
  async function verifyRoom(roomId, messageId) {
    const cachedRoom = messageRooms.get(messageId);
    if (cachedRoom !== undefined) {
      if (cachedRoom !== roomId) throw new ApiError(404, "Message not found in chat");
      return;
    }
    const target = await client.message(messageId);
    rememberMessage(target);
    if (target.rid !== roomId) throw new ApiError(404, "Message not found in chat");
  }
}
