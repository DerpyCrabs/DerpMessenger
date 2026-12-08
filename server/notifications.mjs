import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { contains } from "../shared/folder-membership.mjs";

const MAX_BODY_LENGTH = 180;
const DAY_NAMES = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function trimText(value, max = MAX_BODY_LENGTH) {
  const clean = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!clean) return "";
  return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
}

function parseHHMM(value) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? ""));
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

function localDayAndMinutes(now, timezone) {
  const date = new Date(now);
  if (timezone) {
    try {
      const parts = new Intl.DateTimeFormat("en-US", {
        timeZone: timezone,
        weekday: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      }).formatToParts(date);
      const weekday = parts.find((p) => p.type === "weekday")?.value;
      const hour = Number(parts.find((p) => p.type === "hour")?.value);
      const minute = Number(parts.find((p) => p.type === "minute")?.value);
      if (weekday && weekday in DAY_NAMES && Number.isFinite(hour) && Number.isFinite(minute)) {
        return { day: DAY_NAMES[weekday], minutes: (hour % 24) * 60 + minute };
      }
    } catch {
      // Fall back to system timezone when timezone string is invalid.
    }
  }
  return { day: date.getDay(), minutes: date.getHours() * 60 + date.getMinutes() };
}

export function evaluateSchedule(schedule, now = Date.now()) {
  if (!schedule?.enabled || !Array.isArray(schedule.windows) || !schedule.windows.length) {
    return { active: false, suppressed: false, inWindow: false, kind: schedule?.kind ?? "quiet_hours" };
  }
  const { day, minutes } = localDayAndMinutes(now, schedule.timezone);
  const prevDay = (day + 6) % 7;
  let inWindow = false;
  for (const w of schedule.windows) {
    if (!Array.isArray(w?.days) || !w.days.length) continue;
    const start = parseHHMM(w.start);
    const end = parseHHMM(w.end);
    if (start === null || end === null) continue;
    if (start === end) {
      if (w.days.includes(day)) {
        inWindow = true;
        break;
      }
    } else if (start < end) {
      if (w.days.includes(day) && minutes >= start && minutes < end) {
        inWindow = true;
        break;
      }
    } else {
      // Overnight window (e.g. 22:00 -> 09:00)
      if ((w.days.includes(day) && minutes >= start) || (w.days.includes(prevDay) && minutes < end)) {
        inWindow = true;
        break;
      }
    }
  }
  const kind = schedule.kind === "active_hours" ? "active_hours" : "quiet_hours";
  const suppressed = kind === "active_hours" ? !inWindow : inWindow;
  return { active: true, suppressed, inWindow, kind };
}

export function isChatEffectivelyMuted(room, prefs, now = Date.now()) {
  if (prefs && typeof prefs.muteUntil === "number") {
    return prefs.muteUntil > now;
  }
  if (prefs && prefs.muteUntil === null) {
    return false;
  }
  if (prefs && typeof prefs.muted === "boolean") {
    return prefs.muted;
  }
  return Boolean(room?.muted);
}

function isPolicyMuted(policy, now) {
  if (!policy || typeof policy !== "object") return undefined;
  if (typeof policy.muteUntil === "number") return policy.muteUntil > now;
  if (policy.muteUntil === null) return false;
  if (typeof policy.muted === "boolean") return policy.muted;
  return undefined;
}

export function resolveEffectivePolicy({
  chatId,
  room,
  prefs = {},
  folders = [],
  settings = {},
  now = Date.now(),
}) {
  const chatLike = {
    id: chatId || room?.id || "",
    type: room?.type || "",
    contact: Boolean(room?.contact),
    muted: isChatEffectivelyMuted(room, prefs, now),
    unread: room?.unread ?? 0,
    archived: typeof prefs?.archived === "boolean" ? prefs.archived : Boolean(room?.archived),
  };
  const matchingFolders = Array.isArray(folders)
    ? folders.filter((f) => f && contains(f, chatLike))
    : [];
  const policyFolders = matchingFolders.filter((f) => f.notifications && typeof f.notifications === "object");

  const sources = {};
  const isRocket =
    room?.source === "Rocket.Chat" || String(chatId ?? "").startsWith("rc-");
  const isRocketChannel =
    isRocket && (room?.type === "Channel" || room?.type === "Private room");

  // 1. Mode
  let mode;
  if (prefs?.notifications) {
    mode = prefs.notifications;
    sources.mode = "chat";
  } else {
    const f = policyFolders.find((folder) => folder.notifications?.mode);
    if (f) {
      mode = f.notifications.mode;
      sources.mode = "folder:" + f.name;
    } else if (settings?.notifications === "none") {
      mode = "none";
      sources.mode = "global";
    } else if (isRocket && room?.rocketDesktopNotifications === "nothing") {
      mode = "none";
      sources.mode = "rocket_room";
    } else if (isRocketChannel && room?.rocketDesktopNotifications !== "all") {
      // Rocket.Chat channels & private rooms default to mentions + participating threads
      // unless explicitly configured to "all" in Rocket.Chat or via a chat/folder override.
      mode = "mentions";
      sources.mode =
        room?.rocketDesktopNotifications === "mentions" ? "rocket_room" : "rocket_channel_default";
    } else if (settings?.notifications) {
      mode = settings.notifications;
      sources.mode = "global";
    } else {
      mode = "all";
      sources.mode = "default";
    }
  }

  // 2. Muted
  let muted;
  let muteUntil = null;
  const chatMuted = isPolicyMuted(prefs, now);
  if (chatMuted !== undefined) {
    muted = chatMuted;
    muteUntil = typeof prefs?.muteUntil === "number" && prefs.muteUntil > now ? prefs.muteUntil : null;
    sources.muted = "chat";
  } else {
    const f = policyFolders.find((folder) => isPolicyMuted(folder.notifications, now) !== undefined);
    if (f) {
      muted = isPolicyMuted(f.notifications, now);
      muteUntil =
        typeof f.notifications?.muteUntil === "number" && f.notifications.muteUntil > now
          ? f.notifications.muteUntil
          : null;
      sources.muted = "folder:" + f.name;
    } else if (room?.muted) {
      muted = true;
      sources.muted = "provider";
    } else {
      muted = false;
      sources.muted = "default";
    }
  }

  // 3. Exceptions (per-field cascade: chat -> first folder defining it -> global -> default)
  const resolveExField = (field, fallback) => {
    if (prefs?.notificationExceptions && prefs.notificationExceptions[field] !== undefined) {
      sources["exceptions." + field] = "chat";
      return prefs.notificationExceptions[field];
    }
    const f = policyFolders.find(
      (folder) => folder.notifications?.exceptions && folder.notifications.exceptions[field] !== undefined,
    );
    if (f) {
      sources["exceptions." + field] = "folder:" + f.name;
      return f.notifications.exceptions[field];
    }
    if (settings?.notificationExceptions && settings.notificationExceptions[field] !== undefined) {
      sources["exceptions." + field] = "global";
      return settings.notificationExceptions[field];
    }
    sources["exceptions." + field] = "default";
    return fallback;
  };

  const exceptions = {
    directMentions: Boolean(resolveExField("directMentions", false)),
    broadcastMentions: resolveExField(
      "broadcastMentions",
      room?.muteGroupMentions ? false : undefined,
    ),
    threadRepliesParticipating: Boolean(
      resolveExField("threadRepliesParticipating", isRocketChannel),
    ),
    repliesToMe: Boolean(resolveExField("repliesToMe", false)),
    keywords: Array.isArray(resolveExField("keywords", []))
      ? resolveExField("keywords", []).filter((k) => typeof k === "string" && k.trim())
      : [],
  };

  // 4. Schedule
  let schedule = null;
  if (prefs?.notificationSchedule) {
    schedule = prefs.notificationSchedule;
    sources.schedule = "chat";
  } else {
    const f = policyFolders.find((folder) => folder.notifications?.schedule);
    if (f) {
      schedule = f.notifications.schedule;
      sources.schedule = "folder:" + f.name;
    } else if (settings?.notificationSchedule) {
      schedule = settings.notificationSchedule;
      sources.schedule = "global";
    } else {
      sources.schedule = "default";
    }
  }

  // 5. Sound, previews, urgency
  let sound;
  if (typeof prefs?.sound === "boolean") {
    sound = prefs.sound;
    sources.sound = "chat";
  } else {
    const f = policyFolders.find((folder) => typeof folder.notifications?.sound === "boolean");
    if (f) {
      sound = f.notifications.sound;
      sources.sound = "folder:" + f.name;
    } else if (typeof settings?.sound === "boolean") {
      sound = settings.sound;
      sources.sound = "global";
    } else {
      sound = true;
      sources.sound = "default";
    }
  }

  let showPreviews;
  if (typeof prefs?.showPreviews === "boolean") {
    showPreviews = prefs.showPreviews;
    sources.showPreviews = "chat";
  } else {
    const f = policyFolders.find((folder) => typeof folder.notifications?.showPreviews === "boolean");
    if (f) {
      showPreviews = f.notifications.showPreviews;
      sources.showPreviews = "folder:" + f.name;
    } else if (typeof settings?.showPreviews === "boolean") {
      showPreviews = settings.showPreviews;
      sources.showPreviews = "global";
    } else {
      showPreviews = true;
      sources.showPreviews = "default";
    }
  }

  let urgency = null;
  if (prefs?.urgency) {
    urgency = prefs.urgency;
    sources.urgency = "chat";
  } else {
    const f = policyFolders.find((folder) => folder.notifications?.urgency);
    if (f) {
      urgency = f.notifications.urgency;
      sources.urgency = "folder:" + f.name;
    } else {
      sources.urgency = "default";
    }
  }

  // 6. AI Triage mode & prompt
  const globalAi = settings?.aiTriage && typeof settings.aiTriage === "object" ? settings.aiTriage : {};
  let aiTriage = "off";
  if (prefs?.aiTriage) {
    aiTriage = prefs.aiTriage;
    sources.aiTriage = "chat";
  } else {
    const f = policyFolders.find((folder) => folder.notifications?.aiTriage);
    if (f) {
      aiTriage = f.notifications.aiTriage;
      sources.aiTriage = "folder:" + f.name;
    } else if (globalAi.enabled) {
      aiTriage = globalAi.mode || "on";
      sources.aiTriage = "global";
    } else {
      sources.aiTriage = "default";
    }
  }

  const promptParts = [];
  if (typeof globalAi.prompt === "string" && globalAi.prompt.trim()) {
    promptParts.push(globalAi.prompt.trim());
  }
  const folderWithPrompt = policyFolders.find(
    (folder) => typeof folder.notifications?.aiPrompt === "string" && folder.notifications.aiPrompt.trim(),
  );
  if (folderWithPrompt) {
    promptParts.push(`Folder "${folderWithPrompt.name}": ${folderWithPrompt.notifications.aiPrompt.trim()}`);
  }
  if (typeof prefs?.aiPrompt === "string" && prefs.aiPrompt.trim()) {
    promptParts.push(`Chat override: ${prefs.aiPrompt.trim()}`);
  }

  const scheduleState = evaluateSchedule(schedule, now);

  return {
    effective: {
      mode,
      muted,
      muteUntil,
      exceptions,
      schedule,
      scheduleState,
      sound,
      showPreviews,
      urgency,
      aiTriage,
      aiPrompt: promptParts.join("\n"),
    },
    sources,
    matchingFolders: matchingFolders.map((f) => ({ id: f.id, name: f.name })),
  };
}

function buildPayload({ account, chatId, room, effective, message, matchedException }) {
  const chatName = room?.name || message.peerTitle || account?.name || "DerpMessenger";
  const source = account?.source || "";
  const title = source ? `${chatName} · ${source}` : chatName;

  let body;
  if (!effective.showPreviews) {
    body = "New message";
  } else {
    const preview =
      trimText(message.text) ||
      (message.mediaKind ? `Sent ${message.mediaKind}` : "New message");
    const author = trimText(message.author);
    body = author && author !== chatName ? `${author}: ${preview}` : preview;
  }

  const directOrImportant = Boolean(
    message.directMention || message.mentioned || message.replyToMe || matchedException,
  );
  return {
    chatId,
    messageId: message.id ? String(message.id) : undefined,
    title,
    body,
    urgency: effective.urgency || (directOrImportant ? "normal" : "low"),
    sound: Boolean(effective.sound),
    source,
  };
}

export function evaluateNotificationDetailed({
  account,
  chatId,
  room,
  prefs = {},
  folders = [],
  settings = {},
  message,
  now = Date.now(),
}) {
  const resolved = resolveEffectivePolicy({ chatId, room, prefs, folders, settings, now });
  const { effective, sources, matchingFolders } = resolved;

  if (!message || message.mine || message.system || message.kind === "removed") {
    return {
      show: false,
      reason: message?.mine
        ? "own_message"
        : message?.kind === "removed"
          ? "removed_message"
          : "system_message",
      payload: null,
      candidatePayload: null,
      effective,
      sources,
      matchingFolders,
      skipTriage: true,
    };
  }

  const isDirectMention = Boolean(
    message.directMention ?? (message.mentioned && !message.broadcastMention),
  );
  const isBroadcastMention = Boolean(message.broadcastMention);
  const isThreadParticipating = Boolean(message.threadParticipating);
  const isReplyToMe = Boolean(message.replyToMe);
  const lowerText = String(message.text ?? "").toLowerCase();
  const matchedKeyword = effective.exceptions.keywords.find(
    (kw) => kw && lowerText.includes(kw.toLowerCase()),
  );

  let matchedException = "";
  if (effective.exceptions.directMentions && isDirectMention) {
    matchedException = "exception:direct_mention";
  } else if (effective.exceptions.broadcastMentions === true && isBroadcastMention) {
    matchedException = "exception:broadcast_mention";
  } else if (effective.exceptions.threadRepliesParticipating && isThreadParticipating) {
    matchedException = "exception:participating_thread";
  } else if (effective.exceptions.repliesToMe && isReplyToMe) {
    matchedException = "exception:reply_to_me";
  } else if (matchedKeyword) {
    matchedException = "exception:keyword:" + matchedKeyword;
  }

  const candidatePayload = buildPayload({
    account,
    chatId,
    room,
    effective,
    message,
    matchedException,
  });

  // 1. Schedule gate
  if (effective.scheduleState.suppressed) {
    const canPierceQuiet = Boolean(effective.schedule?.allowExceptionsDuringQuiet && matchedException);
    if (!canPierceQuiet) {
      return {
        show: false,
        reason:
          effective.scheduleState.kind === "active_hours"
            ? "outside_active_hours"
            : "quiet_hours",
        payload: null,
        candidatePayload,
        effective,
        sources,
        matchingFolders,
        skipTriage: false,
      };
    }
  }

  // 2. Mute gate
  if (effective.muted) {
    if (matchedException) {
      return {
        show: true,
        reason: matchedException,
        payload: candidatePayload,
        candidatePayload,
        effective,
        sources,
        matchingFolders,
        skipTriage: false,
      };
    }
    return {
      show: false,
      reason: effective.muteUntil ? "snoozed" : "muted",
      payload: null,
      candidatePayload,
      effective,
      sources,
      matchingFolders,
      skipTriage: false,
    };
  }

  // 3. Mode gate
  if (effective.mode === "none") {
    if (matchedException) {
      return {
        show: true,
        reason: matchedException,
        payload: candidatePayload,
        candidatePayload,
        effective,
        sources,
        matchingFolders,
        skipTriage: false,
      };
    }
    return {
      show: false,
      reason: "mode_off",
      payload: null,
      candidatePayload,
      effective,
      sources,
      matchingFolders,
      skipTriage: false,
    };
  }

  if (effective.mode === "mentions") {
    if (matchedException) {
      return {
        show: true,
        reason: matchedException,
        payload: candidatePayload,
        candidatePayload,
        effective,
        sources,
        matchingFolders,
        skipTriage: false,
      };
    }
    const allowBroadcast = effective.exceptions.broadcastMentions !== false;
    if (isDirectMention || (allowBroadcast && isBroadcastMention)) {
      return {
        show: true,
        reason: isDirectMention ? "mode:direct_mention" : "mode:broadcast_mention",
        payload: candidatePayload,
        candidatePayload,
        effective,
        sources,
        matchingFolders,
        skipTriage: false,
      };
    }
    return {
      show: false,
      reason: "mode_mentions_unmatched",
      payload: null,
      candidatePayload,
      effective,
      sources,
      matchingFolders,
      skipTriage: false,
    };
  }

  // 4. Thread gate: replies inside unfollowed threads (e.g. Rocket.Chat tmid without tshow)
  // should not notify even in mode: "all" unless participating, directly mentioned, or matching an exception.
  if (message.isThreadReply && !isThreadParticipating) {
    if (matchedException) {
      return {
        show: true,
        reason: matchedException,
        payload: candidatePayload,
        candidatePayload,
        effective,
        sources,
        matchingFolders,
        skipTriage: false,
      };
    }
    const allowBroadcast = effective.exceptions.broadcastMentions !== false;
    if (isDirectMention || (allowBroadcast && isBroadcastMention)) {
      return {
        show: true,
        reason: isDirectMention ? "mode:direct_mention" : "mode:broadcast_mention",
        payload: candidatePayload,
        candidatePayload,
        effective,
        sources,
        matchingFolders,
        skipTriage: false,
      };
    }
    return {
      show: false,
      reason: "unfollowed_thread",
      payload: null,
      candidatePayload,
      effective,
      sources,
      matchingFolders,
      skipTriage: false,
    };
  }

  return {
    show: true,
    reason: matchedException || "mode:all",
    payload: candidatePayload,
    candidatePayload,
    effective,
    sources,
    matchingFolders,
    skipTriage: false,
  };
}

export function evaluateNotification(params) {
  return evaluateNotificationDetailed(params).payload;
}

export function buildNotifySendArgs(payload) {
  const args = [
    "--app-name=DerpMessenger",
    "--category=im.received",
    "--urgency=" + (payload.urgency || "normal"),
  ];
  if (!payload.sound) {
    args.push("--hint=boolean:suppress-sound:true");
  }
  args.push("--", payload.title, payload.body);
  return args;
}

function parseJsonObject(text) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  try {
    return JSON.parse(trimmed);
  } catch {}
  const match = /\{[\s\S]*\}/.exec(trimmed);
  if (!match) return null;
  try {
    return JSON.parse(match[0]);
  } catch {
    return null;
  }
}

export async function runLlmTriage({ config, event, fetchImpl = fetch }) {
  const endpoint = String(config?.endpoint ?? "").trim();
  if (!endpoint) return null;
  const parsed = new URL(endpoint);
  if (!["http:", "https:"].includes(parsed.protocol)) {
    throw new Error("AI triage endpoint must use HTTP or HTTPS");
  }
  const url = /\/chat\/completions\/?$/i.test(parsed.pathname)
    ? parsed.href
    : parsed.href.replace(/\/$/, "") + "/chat/completions";
  const timeoutMs = Math.max(500, Math.min(30_000, Number(config.timeoutMs) || 4500));
  const systemPrompt = [
    "You are a desktop notification triage assistant for a personal messenger.",
    "Decide whether to SHOW or SUPPRESS a desktop notification for the incoming message.",
    "Reply ONLY with a compact JSON object:",
    '{"action":"show"|"suppress","urgency":"low"|"normal"|"critical","summary":"optional concise body <=140 chars","reason":"short reason"}',
    event.prompt ? "\nUser rules:\n" + event.prompt : "",
  ]
    .filter(Boolean)
    .join("\n");

  const contextLines = (event.contextMessages || [])
    .slice(-Math.min(30, Number(config.contextMessages ?? 12)))
    .map((m) => `${m.mine ? "Me" : m.author || "User"}: ${trimText(m.text, 200)}`);

  const userContent = JSON.stringify({
    chat: event.chatName,
    source: event.source,
    folders: event.folders,
    baselineDecision: event.baseline,
    recentContext: contextLines,
    incomingMessage: {
      author: event.message.author,
      text: trimText(event.message.text, 500),
      directMention: Boolean(event.message.directMention),
      broadcastMention: Boolean(event.message.broadcastMention),
      threadParticipating: Boolean(event.message.threadParticipating),
      replyToMe: Boolean(event.message.replyToMe),
      threadId: event.message.threadId || null,
    },
  });

  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (config.apiKey) headers.Authorization = "Bearer " + config.apiKey;

  const response = await fetchImpl(url, {
    method: "POST",
    headers,
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({
      model: config.model || "gpt-4o-mini",
      temperature: 0,
      max_tokens: 180,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userContent },
      ],
    }),
  });
  if (!response.ok) throw new Error(`LLM triage HTTP ${response.status}`);
  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content ?? data?.message?.content ?? "";
  const verdict = parseJsonObject(content);
  if (!verdict || (verdict.action !== "show" && verdict.action !== "suppress")) {
    throw new Error("Invalid LLM triage verdict");
  }
  return {
    action: verdict.action,
    ...(verdict.urgency && ["low", "normal", "critical"].includes(verdict.urgency)
      ? { urgency: verdict.urgency }
      : {}),
    ...(typeof verdict.summary === "string" && verdict.summary.trim()
      ? { body: trimText(verdict.summary) }
      : {}),
    reason: trimText(verdict.reason || "llm_triage", 120),
  };
}

export function createDesktopNotifier({
  enabled = process.platform === "linux",
  run = (file, args) =>
    new Promise((resolve) => {
      execFile(file, args, { timeout: 5000 }, () => resolve());
    }),
  now = () => Date.now(),
  onLog,
  appLogger,
  fetchImpl = fetch,
} = {}) {
  let logger = onLog;
  const seen = new Set();
  const lastPerChat = new Map();
  const pendingTriage = new Map();
  const triageWaiters = new Set();

  function notifyWaiters() {
    if (!pendingTriage.size || !triageWaiters.size) return;
    const snapshot = listPendingTriage();
    for (const waiter of [...triageWaiters]) {
      triageWaiters.delete(waiter);
      waiter(snapshot);
    }
  }

  function listPendingTriage() {
    const t = now();
    const out = [];
    for (const [eventId, entry] of pendingTriage) {
      if (entry.expiresAt <= t) continue;
      out.push(entry.publicEvent);
    }
    return out;
  }

  function deliverPayload(payload, { bypassRateLimit = false, logMeta } = {}) {
    if (payload.messageId) {
      const dedupKey = payload.chatId + "\0" + payload.messageId;
      if (seen.has(dedupKey)) return null;
      seen.add(dedupKey);
      if (seen.size > 500) seen.delete(seen.values().next().value);
    }
    const ts = now();
    if (!bypassRateLimit) {
      const prev = lastPerChat.get(payload.chatId) ?? 0;
      if (ts - prev < 500) {
        logger?.({ ...logMeta, ts, action: "suppress", reason: "rate_limited" });
        return null;
      }
      lastPerChat.set(payload.chatId, ts);
    }
    if (enabled) {
      const args = buildNotifySendArgs(payload);
      void Promise.resolve(run("notify-send", args)).catch((error) => {
        appLogger?.warn?.("notify_send.error", { chatId: payload.chatId, error });
      });
    }
    logger?.({ ...logMeta, ts, action: "show" });
    return payload;
  }

  function resolveTriageDecision(entry, decision, via) {
    if (entry.settled) return false;
    entry.settled = true;
    clearTimeout(entry.timer);
    pendingTriage.delete(entry.eventId);

    const base = entry.evaluated;
    const action = decision?.action === "show" || decision?.action === "suppress"
      ? decision.action
      : base.show
        ? "show"
        : "suppress";
    const reason = decision
      ? `${via}:${decision.action}`
      : `ai_fallback:${base.reason}`;
    const aiReason = decision?.reason || "";

    if (action !== "show" || !base.candidatePayload) {
      logger?.({
        ts: now(),
        chatId: entry.chatId,
        messageId: base.candidatePayload?.messageId,
        chatName: entry.chatName,
        author: entry.author,
        preview: entry.preview,
        action: "suppress",
        reason,
        source: entry.source,
        aiReason,
      });
      return true;
    }

    const finalPayload = {
      ...base.candidatePayload,
      ...(typeof decision?.title === "string" && decision.title.trim()
        ? { title: trimText(decision.title, 120) }
        : {}),
      ...(typeof decision?.body === "string" && decision.body.trim()
        ? { body: trimText(decision.body) }
        : {}),
      ...(decision?.urgency && ["low", "normal", "critical"].includes(decision.urgency)
        ? { urgency: decision.urgency }
        : {}),
      ...(typeof decision?.sound === "boolean" ? { sound: decision.sound } : {}),
    };
    deliverPayload(finalPayload, {
      bypassRateLimit: true,
      logMeta: {
        chatId: entry.chatId,
        messageId: finalPayload.messageId,
        chatName: entry.chatName,
        author: entry.author,
        preview: finalPayload.body,
        reason,
        source: entry.source,
        aiReason,
      },
    });
    return true;
  }

  return {
    notify(context) {
      const evaluated = evaluateNotificationDetailed({ ...context, now: now() });
      if (evaluated.skipTriage) return null;

      const chatName =
        context.room?.name || context.message?.peerTitle || context.account?.name || context.chatId;
      const author = trimText(context.message?.author || "", 80);
      const preview = trimText(context.message?.text || context.message?.mediaKind || "", 160);
      const source = context.account?.source || "";

      const aiMode = evaluated.effective.aiTriage;
      const shouldTriage =
        aiMode === "override" || (aiMode === "on" && evaluated.show);

      if (!shouldTriage) {
        if (!evaluated.show || !evaluated.payload) {
          logger?.({
            ts: now(),
            chatId: context.chatId,
            messageId: evaluated.candidatePayload?.messageId,
            chatName,
            author,
            preview,
            action: "suppress",
            reason: evaluated.reason,
            source,
          });
          return null;
        }
        return deliverPayload(evaluated.payload, {
          bypassRateLimit: Boolean(context.message?.mentioned || context.message?.directMention),
          logMeta: {
            chatId: context.chatId,
            messageId: evaluated.payload.messageId,
            chatName,
            author,
            preview: evaluated.payload.body,
            reason: evaluated.reason,
            source,
          },
        });
      }

      // Async AI triage pipeline (MCP queue and/or HTTP LLM with fail-safe timeout)
      const aiConfig =
        context.settings?.aiTriage && typeof context.settings.aiTriage === "object"
          ? context.settings.aiTriage
          : {};
      const backend = aiConfig.backend || (aiConfig.endpoint ? "both" : "mcp");
      const timeoutMs = Math.max(500, Math.min(30_000, Number(aiConfig.timeoutMs) || 5000));
      const eventId = randomUUID();
      const createdAt = now();
      const publicEvent = {
        eventId,
        createdAt,
        expiresAt: createdAt + timeoutMs,
        chatId: context.chatId,
        chatName,
        source,
        folders: evaluated.matchingFolders.map((f) => f.name),
        prompt: evaluated.effective.aiPrompt,
        baseline: { show: evaluated.show, reason: evaluated.reason },
        message: {
          id: context.message?.id,
          author,
          text: trimText(context.message?.text || "", 500),
          mediaKind: context.message?.mediaKind,
          directMention: Boolean(context.message?.directMention),
          broadcastMention: Boolean(context.message?.broadcastMention),
          threadParticipating: Boolean(context.message?.threadParticipating),
          replyToMe: Boolean(context.message?.replyToMe),
          threadId: context.message?.threadId || null,
        },
        contextMessages: (context.contextMessages || []).slice(
          -Math.min(30, Number(aiConfig.contextMessages ?? 12)),
        ),
      };

      const entry = {
        eventId,
        chatId: context.chatId,
        chatName,
        author,
        preview,
        source,
        evaluated,
        publicEvent,
        expiresAt: createdAt + timeoutMs,
        settled: false,
        timer: setTimeout(() => {
          resolveTriageDecision(entry, null, "timeout");
        }, timeoutMs),
      };
      entry.timer.unref?.();

      if (backend === "mcp" || backend === "both") {
        pendingTriage.set(eventId, entry);
        notifyWaiters();
      }
      appLogger?.info?.("triage.enqueue", {
        eventId,
        chatId: context.chatId,
        backend,
        timeoutMs,
        baseline: publicEvent.baseline,
      });
      if ((backend === "llm" || backend === "both") && aiConfig.endpoint) {
        void runLlmTriage({ config: aiConfig, event: publicEvent, fetchImpl })
          .then((verdict) => {
            if (verdict) resolveTriageDecision(entry, verdict, "ai_llm");
          })
          .catch((error) => {
            appLogger?.warn?.("triage.llm_error", { eventId, chatId: context.chatId, error });
            if (backend === "llm") resolveTriageDecision(entry, null, "llm_error");
          });
      } else if (backend === "llm" && !aiConfig.endpoint) {
        resolveTriageDecision(entry, null, "llm_unconfigured");
      }

      return null;
    },

    sendManual({ chatId = "", title, body, urgency = "normal", sound = true }) {
      const payload = {
        chatId: String(chatId || "manual"),
        title: trimText(title || "DerpMessenger", 120),
        body: trimText(body || "", MAX_BODY_LENGTH),
        urgency: ["low", "normal", "critical"].includes(urgency) ? urgency : "normal",
        sound: Boolean(sound),
        source: "MCP",
      };
      return deliverPayload(payload, {
        bypassRateLimit: true,
        logMeta: {
          chatId: payload.chatId,
          chatName: payload.title,
          author: "AI",
          preview: payload.body,
          reason: "mcp:manual_send",
          source: "MCP",
        },
      });
    },

    listPendingTriage,

    waitPendingTriage(waitMs = 0, signal) {
      const current = listPendingTriage();
      if (current.length || !waitMs || waitMs <= 0) return Promise.resolve(current);
      const capped = Math.min(25_000, Number(waitMs) || 0);
      return new Promise((resolve) => {
        const done = (items) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          triageWaiters.delete(done);
          resolve(items);
        };
        const onAbort = () => done([]);
        const timer = setTimeout(() => done(listPendingTriage()), capped);
        timer.unref?.();
        signal?.addEventListener("abort", onAbort, { once: true });
        triageWaiters.add(done);
      });
    },

    decideTriage(eventId, decision) {
      const entry = pendingTriage.get(eventId);
      if (!entry || entry.settled) return false;
      return resolveTriageDecision(entry, decision, "ai_mcp");
    },

    setLogger(fn) {
      logger = fn;
    },
  };
}
