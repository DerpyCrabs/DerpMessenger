import { keyedContent } from "./ui/component";
import { galleryItems, mediaViewer } from "./telegram-media/albums";
import { messageTextForClipboard } from "../telegram/src/domain/messageText";
import { parseTelegramLink } from "../telegram/src/ui/shared/telegramLink";
import { ReadRequests, hasUnread, renderedHead, revealFirstUnread } from "./workspace/history-read";
import { MentionPicker } from "./mention-picker";
import { createTelegramMedia } from "./telegram-media";
import { createTelegramManagement } from "./telegram-management";
import { dismissDrawer } from "./ui/drawer-motion";
import { attachImageZoom } from "./ui/image-zoom";
import { TelegramNotifications } from "./telegram-details-notifications";
import { TelegramDetails } from "./telegram-details";
import "./telegram-details.css";
import { SharedMediaExplorer } from "./shared-media-modal";
import "./shared-media.css";
import { RoomWindow } from "./room-window";
import { TypingActivity } from "./activity";
import { createSyncScheduler } from "./workspace/sync";
import { ThreadPositions, visibleThreadTail } from "./workspace/thread-view";
import { Composers, type ComposerScope } from "./workspace/composer-state";
import { MediaUploads } from "./workspace/media-uploads";
import { uploadForm } from "./transfer";
import { canRecordVoice, Recording, type RecordingKind } from "./recording";
import { RocketInteractions } from "./rocket-interactions";
import { buildRocketLink, findRocketChatForLink, parseRocketLink } from "./rocket-links";
import { ImageEditor } from "./image-editor/ImageEditor";
import "./image-editor/editor.css";
import { ChatAdmin } from "./chat-admin";
import { MiniApp } from "./mini-app";
import { InteractiveWidget } from "./widget";
import { AccountTools } from "./account-tools";
import { BotDialogs } from "./bot-dialog";
import { clearPreviewCache, hidePreview, showPreview, warmPreview } from "./ui/expression-preview";
import { Expressions } from "./expressions";
import { Topics } from "./topics";
import { HistoryCache } from "./history-cache";
import { ChatResource } from "./chat-resource";
import { Drafts } from "./drafts";
import { byKey, makeMount, mapSource, program, view } from "effectweb";

import { Effect, Stream } from "effect";
import { api, ApiRequestError, chatPath } from "./api";
import {
  initialWorkspaceModel,
  reduceWorkspaceModel,
  WorkspaceMessage,
  type Panel,
  type StreamChange,
  type WorkspaceMessageType,
} from "./workspace/model";
import { WorkspaceEventSource, workspaceEventsSubscription } from "./workspace/events";
import { SendLifecycle } from "./workspace/send-lifecycle";
import {
  createBrowserHostAdapter,
  createTimelinePinController,
  findMessageElement,
  highlightMessageElement,
} from "./workspace/browser-host";
import {
  AUTO_OLDER_RESET_PX,
  AUTO_OLDER_THRESHOLD_PX,
  adjustScrollAnchorForUserScroll,
  captureScrollAnchor,
  restoreScrollAnchor,
  shouldLoadOlderTimeline,
  type ScrollAnchor,
} from "./workspace/scroll-anchor";
import { ConfirmDialog, ConnectionBanner, NoticeBanner, PinnedBar } from "./workspace/components";
import {
  CreateRoomDialog,
  ForwardDialog,
  ReactionPickerDialog,
  RoomContextMenu,
} from "./workspace/modals";
import {
  ConversationHeader,
  isImageFile,
  isMediaCapableFile,
  isVideoFile,
  recordingTime,
  renderComposer,
  renderTimeline,
  reorderStagedFiles,
  previewUrlFor,
  probeFileMediaDims,
  revokeAllFilePreviewUrls,
  revokeFilePreviewUrl,
  type EditingMediaInfo,
  type StagedSendMode,
} from "./workspace/conversation";
import {
  buildSearchHits,
  computeSplitIntervals,
  isChatUnread,
  renderSidebar,
  snapSplitRatio,
  WorkspaceSearchPanel,
} from "./workspace/sidebar";
import {
  ChatNotificationsCard,
  formatMuteUntil,
  chatShareLink,
  renderInspectorPanel,
  SettingsDialog,
  type ThreadsFilter,
} from "./workspace/inspector";
import { NativeFolders } from "./native-folders";
import { createFolders } from "./folders";
import { Conversation, mergeMessages } from "./history";
import { loginView, type Login } from "./auth";
import { selectedButton } from "./bot";
import {
  canEditMessage,
  fitMediaBox,
  mediaAspectRatio,
  hasFreshReactionPeople,
  hasFreshRocketCustomEmojis,
  hasFreshRocketUserProfile,
  isNewerMessageRef,
  isRocketThreadOnly,
  isSyntheticMessageId,
  isTimelineBehindChatHead,
  messagePreview,
  reconcileChatWithTimelineHead,
  observedImageSize,
  rememberMediaDims,
  rememberReactionPeople,
  rememberRocketCustomEmojis,
  rememberRocketUserProfile,
  rocketReaction,
  quickEmoji,
  buildCompatVideoUrl,
  markCompatVideoUrl,
  safeLink,
  type RocketCustomEmoji,
  type RocketUserProfile,
} from "./messages";
import { attachMseCompatVideo } from "./video-mse";
import { button, tool } from "./ui/controls";
import { createTabIndicator } from "./ui/tab-icon";
import tabIconSvg from "../public/favicon.svg?raw";
import { contains } from "./ui/folder-dialog";
import {
  applySchedulePreset,
  parseKeywordsList,
  renderNotificationEditor,
  summarizePolicy,
  toggleExceptionField,
  toggleScheduleDay,
  updateScheduleMode,
  updateScheduleTime,
} from "./ui/notification-editor";
import { installPaneSizing } from "./ui/pane-sizing";
import { watchHistoryEdges } from "./ui/history-edges";
import type {
  AiTriageBackend,
  AiTriageMode,
  Workspace,
  Message,
  Chat,
  NotificationExceptions,
  NotificationLogEntry,
  NotificationMode,
  NotificationPolicy,
  Settings,
  History,
} from "./types";

const empty: Workspace = {
  accounts: [],
  chats: [],
  folders: [],
  settings: { density: "comfortable", theme: "dark" },
};
const providerName = (a: Chat) => a.type || a.source;

export function createWorkspace(root: HTMLElement, signal: AbortSignal) {
  const host = createBrowserHostAdapter(root);
  const savedView = host.readSavedViewState();
  const updateTab = createTabIndicator(document.querySelector('link[rel="icon"]'), tabIconSvg);
  let snapshot = structuredClone(empty),
    initialized = false,
    revision = 0,
    account = savedView.account,
    folder = savedView.folder,
    archive = savedView.archive,
    unreadOnly = savedView.unreadOnly;
  const persistViewState = (chatId = history.id) =>
    host.saveViewState({
      chatId,
      dialogs: !chatId && host.isNarrowViewport(),
      account,
      folder,
      archive,
      unreadOnly,
    });
  const SPLIT_STORAGE_KEY = "derpmessenger:sidebar-split";
  let splitRatio = 0.5,
    splitDragging = false,
    splitSnapped = false,
    tgCollapsed = false,
    rcCollapsed = false,
    tgArchive = false,
    rcArchive = false;
  try {
    const rawSplit = localStorage.getItem(SPLIT_STORAGE_KEY);
    if (rawSplit) {
      const parsed = JSON.parse(rawSplit) as {
        splitRatio?: unknown;
        tgCollapsed?: unknown;
        rcCollapsed?: unknown;
      };
      if (typeof parsed.splitRatio === "number" && Number.isFinite(parsed.splitRatio)) {
        splitRatio = Math.max(0, Math.min(1, parsed.splitRatio));
      }
      if (typeof parsed.tgCollapsed === "boolean") tgCollapsed = parsed.tgCollapsed;
      if (typeof parsed.rcCollapsed === "boolean") rcCollapsed = parsed.rcCollapsed;
    }
  } catch {
    // Ignore storage read errors in restricted environments.
  }
  const persistSidebarSplit = () => {
    try {
      localStorage.setItem(
        SPLIT_STORAGE_KEY,
        JSON.stringify({ splitRatio, tgCollapsed, rcCollapsed }),
      );
    } catch {
      // Ignore storage write errors.
    }
  };
  let query = "",
    panel: Panel = "",
    login: Login = "",
    list = host.isNarrowViewport();
  let inlineSwitch: string | undefined;
  let forwarding = "",
    creatingRoom = "";
  let botNotice = "",
    botUrl = "",
    hiddenKeyboard = "";
  let error = "",
    errorTransient = false,
    errorClearTimer: ReturnType<typeof setTimeout> | undefined,
    configLoaded = false,
    busy = false,
    live = true,
    menu = "",
    emoji = false,
    thread = "",
    image = "";
  let imagePreview: { url: string; name: string } | null = null;
  let searchGlobal = false,
    filtersOpen = false,
    searchCursor = "",
    searchWarnings = "";
  const searchFilters: Record<string, string> = {
    accountId: "",
    kind: "",
    minDate: "",
    maxDate: "",
    fromPeerId: "",
  };
  let searchOpen = false,
    searchTerm = "",
    searchHits: Message[] = [],
    searchBusy = false,
    searchRevision = 0;
  const composers = new Composers();
  let activeComposerScope: ComposerScope = "main",
    emojiScope: ComposerScope = "main";
  let threadRows: Message[] = [],
    threadRevision = 0,
    threadNearEnd = true;
  const threadPositions = new ThreadPositions();
  function saveThreadPosition() {
    const body = root.querySelector<HTMLElement>(".thread-body");
    if (panel === "thread" && thread && body?.dataset.thread === thread) {
      threadPositions.save(JSON.stringify([history.id, thread]), body, threadNearEnd);
    }
  }
  const threadCache = new Map<string, { rows: Message[]; cursor: string | null; depth: number }>();
  const THREAD_CACHE_LIMIT = 40;
  function rememberThreadCache(
    chatId: string,
    threadId: string,
    rows: Message[],
    cursor: string | null,
  ) {
    if (!chatId || !threadId) return;
    const key = JSON.stringify([chatId, threadId]);
    if (threadCache.has(key)) threadCache.delete(key);
    threadCache.set(key, { rows, cursor, depth: threadDepth });
    while (threadCache.size > THREAD_CACHE_LIMIT) {
      const oldest = threadCache.keys().next().value;
      if (oldest === undefined) break;
      threadCache.delete(oldest);
    }
  }
  let threadsList: Message[] = [],
    threadsFilter: ThreadsFilter = "all",
    threadsQuery = "",
    threadsCursor: string | null = null,
    threadsLoading = false,
    threadsError = "",
    threadsRevision = 0,
    threadsTimer = 0,
    threadBackToList = false;
  const pendingActions = new Set<string>();
  const resolvedProfileUsernames = new Set<string>();
  let copiedChatLinkId = "";
  let copiedChatLinkTimer: ReturnType<typeof setTimeout> | undefined;
  let copiedThreadLinkId = "";
  let copiedThreadLinkTimer: ReturnType<typeof setTimeout> | undefined;
  let copyNoticeTimer: ReturnType<typeof setTimeout> | undefined;
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(copiedChatLinkTimer);
      clearTimeout(copiedThreadLinkTimer);
      clearTimeout(copyNoticeTimer);
    },
    { once: true },
  );
  const accountUrlFor = (chat?: Pick<Chat, "accountId">) =>
    chat ? snapshot.accounts.find((a) => a.id === chat.accountId)?.url : undefined;
  async function ensureTelegramUsername(chat: Chat | undefined) {
    if (
      !chat ||
      chat.source !== "Telegram" ||
      chat.username ||
      !["Direct message", "Bot"].includes(chat.type) ||
      resolvedProfileUsernames.has(chat.id)
    ) {
      return chat?.username;
    }
    resolvedProfileUsernames.add(chat.id);
    try {
      const profile = await api<{ username?: string }>(chatPath(chat.id, "/telegram"), "POST", {
        action: "profile",
      });
      const uname = profile?.username?.trim().replace(/^@+/, "");
      if (uname) {
        const liveChat = snapshot.chats.find((item) => item.id === chat.id);
        if (liveChat && !liveChat.username) {
          liveChat.username = uname;
          if (!signal.aborted) draw();
        }
        return uname;
      }
    } catch {
      resolvedProfileUsernames.delete(chat.id);
    }
    return undefined;
  }
  const chatUnreadRevision = new Map<string, number>();
  const lastReadHead = new Map<string, { headId: string; at: number }>();
  const lastReadThreads = new Map<string, number>();
  const manuallyUnreadChats = new Set<string>();
  function bumpChatUnreadRevision(chatId: string) {
    lastReadHead.delete(chatId);
    chatUnreadRevision.set(chatId, (chatUnreadRevision.get(chatId) ?? 0) + 1);
  }
  let lastUserInteractionAt = 0;
  function isUserActivelyViewing() {
    if (document.hidden) return false;
    if (typeof document.hasFocus !== "function" || document.hasFocus()) return true;
    return Date.now() - lastUserInteractionAt < 3_000;
  }
  let confirmDelete = "",
    confirmDisconnect = "",
    confirming = false,
    nearEnd = true;
  let unreadOnOpen: Chat | undefined;
  let imageEditKey = "";
  let imageIndex = 0;
  const recording = new Recording();
  const systemRecorder =
    !canRecordVoice() && ("DerpAndroid" in window || /Android/i.test(navigator.userAgent));
  const desktopDictation =
    !("DerpAndroid" in window) &&
    !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent) &&
    !window.matchMedia("(pointer: coarse)").matches;
  type Capture = {
    scope: ComposerScope;
    key: string;
    kind: RecordingKind;
    started?: number;
    timer?: ReturnType<typeof setInterval>;
    intent?: "send" | "text" | "preview";
  };
  let capture: Capture | undefined;
  const dictationErrors = new WeakMap<File, string>();
  let dictation:
    | { key: string; scope: ComposerScope; file: File; controller: AbortController }
    | undefined;
  function cancelCapture() {
    clearInterval(capture?.timer);
    capture = undefined;
    recording.cancel();
  }
  function cancelDictation() {
    dictation?.controller.abort();
    dictation = undefined;
  }
  function currentTarget(target: { key: string; scope: ComposerScope }) {
    return (
      !signal.aborted &&
      (target.scope !== "thread" || panel === "thread") &&
      draftKey(target.scope) === target.key &&
      !isSelectedReadOnly()
    );
  }
  let transfer:
    | {
        key: string;
        chatId: string;
        parent?: string;
        preview: string;
        startedAt: number;
        uploadId: string;
        controller: AbortController;
        percent: number;
        label: string;
        indeterminate: boolean;
        remoteStarted: boolean;
        files: ReadonlySet<File>;
      }
    | undefined;
  signal.addEventListener("abort", () => transfer?.controller.abort(), { once: true });
  signal.addEventListener("abort", cancelCapture, { once: true });
  signal.addEventListener("abort", cancelDictation, { once: true });
  window.addEventListener(
    "pagehide",
    () => {
      cancelCapture();
      cancelDictation();
      draw();
    },
    { signal },
  );
  signal.addEventListener("abort", revokeAllFilePreviewUrls, { once: true });
  const files = new Map<string, File[]>();
  const mediaKinds = new WeakMap<File, RecordingKind | StagedSendMode>();
  function effectiveFileMode(file: File): StagedSendMode {
    const kind = mediaKinds.get(file);
    if (kind === "file") return "file";
    if (kind === "media" || kind === "voice" || kind === "round-video") return "media";
    return isMediaCapableFile(file) ? "media" : "file";
  }
  function editingMediaFor(
    message: Message | undefined,
    chat: Chat | undefined,
  ): EditingMediaInfo | undefined {
    if (!message || (!message.attachment && !message.media)) return undefined;
    const kind = (message.media?.kind || message.kind || "").toLowerCase();
    const replaceable =
      chat?.source === "Telegram" &&
      ["photo", "image", "video", "animation", "file", "document", "audio"].includes(kind);
    const url = safeLink(message.attachment);
    const thumbUrl =
      url && (kind === "photo" || kind === "image")
        ? url
        : url && (kind === "video" || kind === "animation") && !/[?&]fileId=/.test(url)
          ? url + (url.includes("?") ? "&" : "?") + "fileId=thumb"
          : undefined;
    return {
      kind: kind || "file",
      name: message.fileName || message.media?.name,
      thumbUrl,
      replaceable,
    };
  }
  function clearStagedFiles(key: string) {
    const existing = files.get(key);
    if (!existing) return;
    for (const file of existing) revokeFilePreviewUrl(file);
    files.delete(key);
  }
  function stage(key: string, added: File[]) {
    if (!added.length) return;
    const editing = JSON.parse(key)[2] as string;
    if (editing) {
      const info = editingMediaFor(getMessage(editing), selected());
      if (!info?.replaceable) {
        report(new Error("This message does not support replacing media"));
        return;
      }
      clearStagedFiles(key);
      files.set(key, [added[0]!]);
      draw();
      return;
    }
    const current = files.get(key) ?? [];
    if (current.length + added.length > 10) {
      report(new Error("Choose up to 10 attachments"));
      return;
    }
    files.set(key, [...current, ...added]);
    for (const file of added) void probeFileMediaDims(file);
    draw();
  }
  const drafts = new Drafts(api, report);
  window.addEventListener("pagehide", () => void drafts.flushAll(), { signal });
  const reactions = new Map<string, boolean>();
  let dispatch: (message: WorkspaceMessageType) => void = () => {};
  const update = () => dispatch(WorkspaceMessage.create.Sync());
  const layout = installPaneSizing(root, signal);
  watchHistoryEdges(root, signal);
  const inboxWindow = new RoomWindow(() => draw());
  const tgWindow = new RoomWindow(() => draw());
  const rcWindow = new RoomWindow(() => draw());
  signal.addEventListener(
    "abort",
    () => {
      inboxWindow.close();
      tgWindow.close();
      rcWindow.close();
    },
    { once: true },
  );
  let roomMenu = "";
  let folderMenu: string | null = null;
  let notifModal:
    | null
    | { scope: "global" }
    | { scope: "folder"; id: string }
    | { scope: "chat"; id: string } = null;
  const expandedDeleted = new Set<string>();
  const markThreadRowsDeleted = (
    chatId: string,
    ids: Iterable<string>,
    tombstones?: readonly Message[],
  ) => {
    const idSet = new Set(Array.from(ids, (id) => String(id)));
    const tombstoneById = new Map((tombstones ?? []).map((t) => [String(t.id), { ...t, chatId }]));
    const now = Date.now();
    const patchList = (rows: Message[]): { next: Message[]; changed: boolean } => {
      let changed = false;
      const next = rows.map((m) => {
        const mid = String(m.id);
        if (!idSet.has(mid)) return m;
        const provided = tombstoneById.get(mid);
        if (provided) {
          changed = true;
          return provided;
        }
        if (m.kind === "removed" || m.raw?.t === "rm") return m;
        changed = true;
        const clean: Message = { ...m };
        delete clean.deletedContent;
        delete clean.deletedAt;
        return {
          id: m.id,
          chatId: m.chatId || chatId,
          author: m.author,
          ...(m.senderId ? { senderId: m.senderId } : {}),
          ...(m.avatar ? { avatar: m.avatar } : {}),
          mine: m.mine,
          timestamp: m.timestamp,
          ...(m.parent ? { parent: m.parent } : {}),
          ...(m.topicId ? { topicId: m.topicId } : {}),
          kind: "removed",
          text: "",
          deletedAt: now,
          deletedContent: clean,
        };
      });
      return { next, changed };
    };
    for (const [cacheKey, entry] of threadCache) {
      if (!cacheKey.startsWith(JSON.stringify([chatId, ""]).slice(0, -3))) continue;
      const res = patchList(entry.rows);
      if (res.changed) threadCache.set(cacheKey, { ...entry, rows: res.next });
    }
    if (chatId !== history.id || !threadRows.length) return;
    const res = patchList(threadRows);
    if (res.changed) {
      threadRows = res.next;
      draw();
    }
  };
  let moreReactions = "",
    menuAnchor: DOMRect | undefined;
  let pendingRoomFlip: {
    viewKey: string;
    scrollTop: number;
    positions: Map<string, number>;
    visibleOrder: string[];
    promotedId?: string;
  } | null = null;
  let pendingSidebarRevealChatId = "";
  const activeFlipCleanups = new WeakMap<HTMLElement, () => void>();
  const clearElementFlip = (el: HTMLElement) => {
    const cleanup = activeFlipCleanups.get(el);
    if (cleanup) cleanup();
    else if (el.style.transform || el.style.transition) {
      el.style.transition = "";
      el.style.transform = "";
      el.style.willChange = "";
    }
  };
  const sidebarViewKey = () =>
    JSON.stringify([
      account,
      folder,
      archive,
      query,
      unreadOnly,
      tgCollapsed,
      rcCollapsed,
      tgArchive,
      rcArchive,
    ]);
  function captureSidebarFlip(promotedId?: string) {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const container =
      root.querySelector<HTMLElement>(".sidebar .stacked-sections") ??
      root.querySelector<HTMLElement>(".sidebar nav");
    if (!container) return;
    const positions = new Map<string, number>();
    const visibleOrder: string[] = [];
    for (const el of container.querySelectorAll<HTMLElement>('.room[data-action="room"]')) {
      clearElementFlip(el);
      const id = el.dataset.value;
      if (id) {
        positions.set(id, el.getBoundingClientRect().top);
        visibleOrder.push(id);
      }
    }
    if (!positions.size) return;
    pendingRoomFlip = {
      viewKey: sidebarViewKey(),
      scrollTop: container.scrollTop,
      positions,
      visibleOrder,
      promotedId,
    };
  }
  function playSidebarFlip(container: HTMLElement) {
    const flip = pendingRoomFlip;
    pendingRoomFlip = null;
    if (!flip || flip.viewKey !== sidebarViewKey()) return;
    if (Math.abs(container.scrollTop - flip.scrollTop) > 4) return;
    const nextOrder: string[] = [];
    const moving: { el: HTMLElement; delta: number }[] = [];
    for (const el of container.querySelectorAll<HTMLElement>('.room[data-action="room"]')) {
      clearElementFlip(el);
      const id = el.dataset.value;
      if (!id) continue;
      nextOrder.push(id);
      const prevTop = flip.positions.get(id);
      const nextTop = el.getBoundingClientRect().top;
      if (prevTop !== undefined) {
        const delta = prevTop - nextTop;
        if (Math.abs(delta) >= 2 && Math.abs(delta) < 1000) {
          moving.push({ el, delta });
        }
      } else if (id === flip.promotedId) {
        moving.push({ el, delta: 24 });
      }
    }
    if (
      !moving.length ||
      (nextOrder.length === flip.visibleOrder.length &&
        nextOrder.every((id, i) => id === flip.visibleOrder[i]))
    ) {
      return;
    }
    for (const { el, delta } of moving) {
      el.style.transition = "none";
      el.style.transform = `translateY(${delta}px)`;
      el.style.willChange = "transform";
    }
    void container.offsetHeight;
    for (const { el } of moving) {
      el.style.transition = "transform 240ms cubic-bezier(0.22, 1, 0.36, 1)";
      el.style.transform = "";
      let done = false;
      let timer = 0;
      const cleanup = () => {
        if (done) return;
        done = true;
        window.clearTimeout(timer);
        el.removeEventListener("transitionend", cleanup);
        if (activeFlipCleanups.get(el) === cleanup) activeFlipCleanups.delete(el);
        el.style.transition = "";
        el.style.transform = "";
        el.style.willChange = "";
      };
      activeFlipCleanups.set(el, cleanup);
      el.addEventListener("transitionend", cleanup, { once: true });
      timer = window.setTimeout(cleanup, 300);
    }
  }
  const chatOrderTime = (chat: Chat): number => {
    const t1 = chat.timestamp ? new Date(chat.timestamp).getTime() : 0;
    const t2 = chat.lastMessage?.timestamp ? new Date(chat.lastMessage.timestamp).getTime() : 0;
    return Math.max(Number.isFinite(t1) ? t1 : 0, Number.isFinite(t2) ? t2 : 0);
  };
  const liveChatUpdates = new Map<
    string,
    {
      timestamp: number;
      summary?: string;
      lastMessage?: Chat["lastMessage"];
      baseLastMessageId?: string;
      recordedAt: number;
      isEdit?: boolean;
    }
  >();
  function updateChatLastMessageSummary(chatId: string, edited: Message) {
    const chat = snapshot.chats.find((c) => c.id === chatId);
    if (!chat) return;
    if (isRocketThreadOnly(chat, edited)) return;
    const existingPatch = liveChatUpdates.get(chatId);
    const currentLastId = String(chat.lastMessage?.id ?? existingPatch?.lastMessage?.id ?? "");
    if (!currentLastId || currentLastId !== String(edited.id)) return;
    const preview = messagePreview(edited) || edited.text || edited.fileName || edited.kind || "";
    if (!preview) return;
    chat.summary = preview;
    const lastMessage = chat.lastMessage
      ? { ...chat.lastMessage, id: edited.id }
      : { id: edited.id, mine: edited.mine, timestamp: edited.timestamp };
    chat.lastMessage = lastMessage;
    liveChatUpdates.set(chatId, {
      timestamp: chatOrderTime(chat) || edited.timestamp,
      summary: preview,
      lastMessage,
      recordedAt: Date.now(),
      isEdit: true,
    });
  }
  function sortChatsInPlace(chats: Chat[], accounts: Workspace["accounts"]) {
    const accountRank = new Map(accounts.map((a, i) => [a.id, i]));
    chats.sort((a, b) => {
      if (a.pinned && b.pinned) {
        if (a.accountId !== b.accountId) {
          return (accountRank.get(a.accountId) ?? 0) - (accountRank.get(b.accountId) ?? 0);
        }
        return (
          (a.pinnedOrder ?? Number.MAX_SAFE_INTEGER) - (b.pinnedOrder ?? Number.MAX_SAFE_INTEGER)
        );
      }
      if (a.pinned || b.pinned) return a.pinned ? -1 : 1;
      return chatOrderTime(b) - chatOrderTime(a);
    });
  }
  function promoteChatToTop(
    chatId: string,
    preview?: string,
    lastMessage?: Chat["lastMessage"],
    activityTimestamp?: number,
    opts?: { follow?: boolean },
  ) {
    const chat = snapshot.chats.find((c) => c.id === chatId);
    if (!chat) return;
    const prevRealId =
      chat.lastMessage && !chat.lastMessage.delivery && !isSyntheticMessageId(chat.lastMessage.id)
        ? chat.lastMessage.id
        : liveChatUpdates.get(chatId)?.baseLastMessageId;
    const ts = Math.max(
      chatOrderTime(chat),
      Number(lastMessage?.timestamp) || 0,
      Number(activityTimestamp) || 0,
    );
    if (preview) chat.summary = preview;
    if (lastMessage) {
      // Never regress a newer real server lastMessage to an older/synthetic one.
      if (
        !chat.lastMessage ||
        isNewerMessageRef(lastMessage, chat.lastMessage) ||
        String(lastMessage.id) === String(chat.lastMessage.id)
      ) {
        chat.lastMessage = lastMessage;
      }
    }
    if (ts > 0) chat.timestamp = ts;
    const prevPatch = liveChatUpdates.get(chatId);
    // Never pair a brand-new preview text with a stale lastMessage from an older message!
    const nextPatchLastMessage = lastMessage
      ? !prevPatch?.lastMessage ||
        isNewerMessageRef(lastMessage, prevPatch.lastMessage) ||
        String(lastMessage.id) === String(prevPatch.lastMessage.id)
        ? lastMessage
        : prevPatch.lastMessage
      : preview
        ? undefined
        : prevPatch?.lastMessage;
    liveChatUpdates.set(chatId, {
      timestamp: ts,
      summary: preview ?? prevPatch?.summary,
      lastMessage: nextPatchLastMessage,
      baseLastMessageId: prevRealId,
      recordedAt: Date.now(),
    });
    if (chat.pinned) return;
    const prevIdx = snapshot.chats.indexOf(chat);
    const nextChats = [...snapshot.chats];
    sortChatsInPlace(nextChats, snapshot.accounts);
    const nextIdx = nextChats.indexOf(chat);
    if (nextIdx !== prevIdx) {
      captureSidebarFlip(chatId);
      snapshot.chats = nextChats;
      if (opts?.follow && chatId === history.id && nextIdx < prevIdx) {
        pendingSidebarRevealChatId = chatId;
      }
    }
  }
  let pendingTimelineAnchor: ScrollAnchor | undefined;
  let pendingThreadAnchor: ScrollAnchor | undefined;
  let renderedTimelineChatId = "";
  let renderedThreadId = "";
  const flushPendingScrollAnchors = (
    timelineEl?: HTMLElement | null,
    targets: { timeline?: boolean; thread?: boolean } = { timeline: true, thread: true },
  ) => {
    if (targets.timeline !== false && pendingTimelineAnchor) {
      const el = timelineEl ?? root.querySelector<HTMLElement>(".timeline");
      if (el && el === pendingTimelineAnchor.container && !nearEnd) {
        const shift = restoreScrollAnchor(pendingTimelineAnchor, history.id);
        timelinePin.markProgrammaticScroll(el, Math.abs(shift) >= 0.5);
      }
      pendingTimelineAnchor = undefined;
    }
    if (targets.thread !== false && pendingThreadAnchor) {
      const body = root.querySelector<HTMLElement>(".thread-body");
      if (body && body === pendingThreadAnchor.container && panel === "thread" && !threadNearEnd) {
        const shift = restoreScrollAnchor(pendingThreadAnchor, thread);
        threadPin.markProgrammaticScroll(body, Math.abs(shift) >= 0.5);
      }
      pendingThreadAnchor = undefined;
    }
  };
  let drawScheduled = false;
  const flushDraw = () => {
    if (!emoji && expressions.busy) expressions.reset();
    if (capture && (!currentTarget(capture) || files.has(capture.key))) cancelCapture();
    if (
      dictation &&
      (!currentTarget(dictation) || !files.get(dictation.key)?.includes(dictation.file))
    )
      cancelDictation();
    const activeEl = document.activeElement;
    const focusedScope =
      activeEl instanceof HTMLTextAreaElement && activeEl.name === "message"
        ? scopeFromElement(activeEl)
        : currentComposerScope();
    const composer = host.captureComposerSelection(draftKey(focusedScope));
    const timelineEl = root.querySelector<HTMLElement>(".timeline");
    if (
      timelineEl &&
      !nearEnd &&
      history.id &&
      renderedTimelineChatId === history.id
    ) {
      if (
        pendingTimelineAnchor &&
        pendingTimelineAnchor.container === timelineEl &&
        pendingTimelineAnchor.chatId === history.id
      ) {
        if (timelineEl.scrollHeight !== pendingTimelineAnchor.prevScrollHeight) {
          flushPendingScrollAnchors(timelineEl, { timeline: true, thread: false });
          pendingTimelineAnchor = captureScrollAnchor(timelineEl, history.id);
        } else {
          pendingTimelineAnchor = adjustScrollAnchorForUserScroll(
            pendingTimelineAnchor,
            timelineEl.scrollTop,
          );
        }
      } else {
        pendingTimelineAnchor = captureScrollAnchor(timelineEl, history.id);
      }
    } else {
      pendingTimelineAnchor = undefined;
    }
    const threadEl = panel === "thread" ? root.querySelector<HTMLElement>(".thread-body") : null;
    if (threadEl && !threadNearEnd && thread && renderedThreadId === thread) {
      const atThreadBottom =
        threadEl.scrollHeight - threadEl.scrollTop - threadEl.clientHeight <= 40;
      if (atThreadBottom) {
        pendingThreadAnchor = undefined;
      } else if (
        pendingThreadAnchor &&
        pendingThreadAnchor.container === threadEl &&
        pendingThreadAnchor.chatId === thread
      ) {
        if (threadEl.scrollHeight !== pendingThreadAnchor.prevScrollHeight) {
          flushPendingScrollAnchors(undefined, { timeline: false, thread: true });
          pendingThreadAnchor = captureScrollAnchor(threadEl, thread);
        } else {
          pendingThreadAnchor = adjustScrollAnchorForUserScroll(
            pendingThreadAnchor,
            threadEl.scrollTop,
          );
        }
      } else {
        pendingThreadAnchor = captureScrollAnchor(threadEl, thread);
      }
    } else {
      pendingThreadAnchor = undefined;
    }
    telegramMedia.syncQueue(history.id);
    renderedTimelineChatId = history.id;
    renderedThreadId = panel === "thread" ? thread : "";
    update();
    host.scheduleAfterRender({
      composer,
      currentDraftKey: () =>
        draftKey(
          composer?.scope === "thread" ? "thread" : composer?.scope === "main" ? "main" : undefined,
        ),
      layout: () => {
        if (emoji) expressions.restorePosition(root);
        flushPendingScrollAnchors();
        layout();
        // Short search windows and direction changes during a request may
        // leave us at the lower edge without another scroll event.
        const timeline = history.anchor && root.querySelector<HTMLElement>(".timeline");
        if (timeline && timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop <= 1)
          loadNewerIfNeeded(timeline);
      },
      markVisibleRead: markVisibleHistoryRead,
      popupOpen: Boolean(menu || roomMenu || folderMenu !== null),
      menuAnchor,
      focusMenu: Boolean(roomMenu || folderMenu !== null),
      measureInbox: (nav) => {
        inboxWindow.measure(nav);
        tgWindow.measure(
          root.querySelector<HTMLElement>('.stacked-list[data-stacked-section="tg"]'),
        );
        rcWindow.measure(
          root.querySelector<HTMLElement>('.stacked-list[data-stacked-section="rc"]'),
        );
        const revealId = pendingSidebarRevealChatId;
        pendingSidebarRevealChatId = "";
        if (nav && revealId) {
          const availableFolders = railFolders();
          const selectedFolder = availableFolders.find((f) => f.id === folder);
          const needle = query.trim().toLowerCase();
          const visible = snapshot.chats.filter(
            (c) =>
              (!account || c.accountId === account) &&
              (selectedFolder ? contains(selectedFolder, c) : !!c.archived === archive) &&
              (!unreadOnly || isChatUnread(c) || c.id === history.id) &&
              c.name.toLowerCase().includes(needle),
          );
          const idx = visible.findIndex((c) => c.id === revealId);
          if (idx >= 0) {
            const scrolled = inboxWindow.reveal(nav, idx, {
              smooth: !matchMedia("(prefers-reduced-motion: reduce)").matches,
            });
            if (scrolled) pendingRoomFlip = null;
          }
        } else if (!nav && revealId) {
          const targetChat = snapshot.chats.find((c) => c.id === revealId);
          if (targetChat) {
            const isTg = targetChat.source === "Telegram";
            const secNav = root.querySelector<HTMLElement>(
              `.stacked-list[data-stacked-section="${isTg ? "tg" : "rc"}"]`,
            );
            const secWindow = isTg ? tgWindow : rcWindow;
            const secArchive = isTg ? tgArchive : rcArchive;
            const needle = query.trim().toLowerCase();
            const secVisible = snapshot.chats.filter(
              (c) =>
                c.source === targetChat.source &&
                Boolean(c.archived) === secArchive &&
                (!unreadOnly || isChatUnread(c) || c.id === history.id) &&
                (!needle ||
                  c.name.toLowerCase().includes(needle) ||
                  (c.summary ?? "").toLowerCase().includes(needle)),
            );
            const idx = secVisible.findIndex((c) => c.id === revealId);
            if (secNav && idx >= 0) {
              const scrolled = secWindow.reveal(secNav, idx, {
                smooth: !matchMedia("(prefers-reduced-motion: reduce)").matches,
              });
              if (scrolled) pendingRoomFlip = null;
            }
          }
        }
        const flipContainer = nav ?? root.querySelector<HTMLElement>(".sidebar .stacked-sections");
        if (flipContainer) playSidebarFlip(flipContainer);
      },
    });
  };
  const draw = () => {
    if (drawScheduled || signal.aborted) return;
    drawScheduled = true;
    queueMicrotask(() => {
      drawScheduled = false;
      if (!signal.aborted) flushDraw();
    });
  };
  const activity = new TypingActivity((chatId) => {
    if (!chatId || chatId === history.id) draw();
  });
  signal.addEventListener("abort", () => activity.close(), { once: true });
  let widgetMessage = "";
  const sends = new SendLifecycle();
  const history = new Conversation(() => {
    if (history.anchor) nearEnd = false;
    if (history.id) sends.reconcileWithHistory(history.id, history.messages);
    draw();
  });
  function currentConfirmedMessages(chatId: string): Message[] {
    const out: Message[] = [];
    if (history.id === chatId) {
      out.push(...history.messages);
      if (threadRows.length) out.push(...threadRows);
      if (topics.rows.length) out.push(...topics.rows);
    }
    return out;
  }
  function restoreChat() {
    if (history.id || (savedView.dialogs && host.isNarrowViewport())) return;
    const id = savedView.chatId || host.readSavedChatId();
    if (id && snapshot.chats.some((chat) => chat.id === id)) choose(id);
  }
  async function restoreInbox() {
    try {
      const cached = await api<Workspace>("workspace?cached=1");
      if (initialized || signal.aborted) return;
      if (
        !Array.isArray(cached.accounts) ||
        !Array.isArray(cached.chats) ||
        !Array.isArray(cached.folders) ||
        !cached.settings
      )
        return;
      snapshot = cached;
      initialized = true;
      restoreChat();
      updateTab(cached.chats);
      draw();
    } catch {
      /* The live workspace snapshot can still initialize the app. */
    }
  }
  signal.addEventListener("abort", () => void history.close(), { once: true });
  const telegramMedia = createTelegramMedia({
    messages: () => history.messages,
    title: (id) => snapshot.chats.find((c) => c.id === id)?.name || "Voice message",
    signal,
  });
  let queueRevision = 0;
  const queueReads = new ChatResource<Message[]>();
  const retryOnReconnect = new Set<string>();
  const sendingChats = new Map<string, Promise<void>>();
  const mediaUploads = new MediaUploads(
    sends,
    sendingChats,
    draw,
    maybeReloadForUpdate,
    report,
    signal,
  );
  const localRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  function clearLocalRetryTimer(id: string) {
    const timer = localRetryTimers.get(id);
    if (timer !== undefined) {
      clearTimeout(timer);
      localRetryTimers.delete(id);
    }
  }
  const PENDING_SENDS_KEY = "derp.pending-sends.v1";
  const PENDING_SEND_MAX_AGE_MS = 24 * 60 * 60 * 1000;
  type PersistedPendingSend = {
    requestId: string;
    chatId: string;
    body: Record<string, unknown>;
    timestamp: number;
    parent?: string;
    text: string;
  };
  let pendingSendsRestored = false;
  function readPendingSends(): PersistedPendingSend[] {
    try {
      const raw = window.localStorage.getItem(PENDING_SENDS_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed.filter(
        (entry): entry is PersistedPendingSend =>
          Boolean(entry) &&
          typeof entry === "object" &&
          typeof entry.requestId === "string" &&
          typeof entry.chatId === "string" &&
          Boolean(entry.body) &&
          typeof entry.body === "object" &&
          typeof entry.timestamp === "number" &&
          typeof entry.text === "string",
      );
    } catch {
      return [];
    }
  }
  function writePendingSends(items: PersistedPendingSend[]) {
    try {
      if (items.length === 0) window.localStorage.removeItem(PENDING_SENDS_KEY);
      else window.localStorage.setItem(PENDING_SENDS_KEY, JSON.stringify(items));
    } catch {}
  }
  function persistPendingSend(entry: PersistedPendingSend) {
    const now = Date.now();
    const next = readPendingSends().filter(
      (item) =>
        item.requestId !== entry.requestId && now - item.timestamp < PENDING_SEND_MAX_AGE_MS,
    );
    next.push(entry);
    writePendingSends(next);
  }
  function removePendingSend(requestId?: string) {
    if (!requestId) return;
    const current = readPendingSends();
    const next = current.filter((item) => item.requestId !== requestId);
    if (next.length !== current.length) writePendingSends(next);
  }
  function restorePendingSends() {
    if (pendingSendsRestored || signal.aborted) return;
    pendingSendsRestored = true;
    const now = Date.now();
    const chatIds = new Set(snapshot.chats.map((c) => c.id));
    const stored = readPendingSends();
    if (!stored.length) return;
    const kept: PersistedPendingSend[] = [];
    const toDeliver: string[] = [];
    for (const entry of stored) {
      if (now - entry.timestamp >= PENDING_SEND_MAX_AGE_MS) continue;
      if (!chatIds.has(entry.chatId)) continue;
      kept.push(entry);
      if (sends.localSends.has(entry.requestId) || sends.hasDelivered(entry.requestId)) continue;
      const message: Message = {
        id: "outbox:" + entry.requestId,
        requestId: entry.requestId,
        chatId: entry.chatId,
        text: entry.text,
        author: "You",
        mine: true,
        timestamp: entry.timestamp,
        kind: "text",
        delivery: "queued",
        parent: entry.parent,
      };
      sends.enqueueLocal(entry.requestId, message, entry.body);
      toDeliver.push(entry.requestId);
    }
    if (kept.length !== stored.length) writePendingSends(kept);
    for (const requestId of toDeliver) deliverLocal(requestId);
  }
  function filterActiveQueue(items: Message[]) {
    return sends.filterActiveQueue(items);
  }
  function displayedQueue() {
    return sends.displayedQueue(history.id, currentConfirmedMessages(history.id));
  }
  let queueReconcileTimer: ReturnType<typeof setTimeout> | undefined;
  let outboxDebounceTimer: ReturnType<typeof setTimeout> | undefined;
  let outboxDebounceChatId = "";
  function cancelOutboxDebounce() {
    clearTimeout(outboxDebounceTimer);
    outboxDebounceTimer = undefined;
    outboxDebounceChatId = "";
  }
  function scheduleLoadQueue(chatId: string) {
    if (!chatId || signal.aborted) return;
    if (outboxDebounceChatId !== chatId) cancelOutboxDebounce();
    outboxDebounceChatId = chatId;
    clearTimeout(outboxDebounceTimer);
    outboxDebounceTimer = setTimeout(() => {
      outboxDebounceTimer = undefined;
      const target = outboxDebounceChatId;
      outboxDebounceChatId = "";
      if (!signal.aborted && history.id === target) void loadQueue();
    }, 150);
  }
  let pendingUpdateReload = false;
  function maybeReloadForUpdate() {
    if (!pendingUpdateReload || signal.aborted) return;
    if (sends.hasAnyPending() || transfer || capture || mediaUploads.hasUploads || files.size)
      return;
    const active = document.activeElement;
    if (
      (active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) &&
      active.value.trim().length > 0
    ) {
      return;
    }
    pendingUpdateReload = false;
    void drafts.flushAll().finally(() => {
      if (!signal.aborted) window.location.reload();
    });
  }
  function scheduleQueueReconcile() {
    clearTimeout(queueReconcileTimer);
    queueReconcileTimer = undefined;
    if (signal.aborted || !history.id) return;
    if (
      !sends.getQueued(history.id).some((m) => m.delivery !== "failed") &&
      sends.settlingSends.size === 0
    ) {
      maybeReloadForUpdate();
      return;
    }
    const cid = history.id;
    queueReconcileTimer = setTimeout(() => {
      queueReconcileTimer = undefined;
      if (signal.aborted || history.id !== cid) return;
      queueReads.invalidate(cid);
      void loadQueue();
    }, 2000);
  }
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(queueReconcileTimer);
      cancelOutboxDebounce();
      for (const timer of localRetryTimers.values()) clearTimeout(timer);
      localRetryTimers.clear();
    },
    { once: true },
  );
  root.addEventListener(
    "focusout",
    () => {
      if (pendingUpdateReload) setTimeout(maybeReloadForUpdate, 50);
    },
    { signal },
  );
  function deliverLocal(id: string) {
    const item = sends.localSends.get(id);
    if (!item) return;
    const cid = item.message.chatId;
    retryOnReconnect.delete(id);
    clearLocalRetryTimer(id);
    item.message.delivery = "queued";
    const job = (sendingChats.get(cid) ?? Promise.resolve()).then(async () => {
      try {
        if (!sends.localSends.has(id)) return;
        item.message.delivery = "sending";
        draw();
        const timeout =
          typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
            ? AbortSignal.timeout(15_000)
            : undefined;
        const accepted = await api<Message>(chatPath(cid, "/outbox"), "POST", item.body, timeout);
        removePendingSend(id);
        clearLocalRetryTimer(id);
        queueReads.invalidate(cid);
        const outcome = sends.onPostOutboxResponse(
          cid,
          id,
          accepted,
          currentConfirmedMessages(cid),
        );
        if (outcome.kind === "confirmed") {
          const delivered = outcome.message;
          const liveChat = snapshot.chats.find((c) => c.id === cid);
          const threadOnly = isRocketThreadOnly(liveChat, delivered);
          if (liveChat && !threadOnly) {
            const deliveredPreview =
              messagePreview(delivered) ||
              delivered.text ||
              delivered.fileName ||
              delivered.kind ||
              "";
            promoteChatToTop(
              cid,
              deliveredPreview || undefined,
              {
                id: delivered.id,
                mine: delivered.mine,
                timestamp: delivered.timestamp,
                raw:
                  typeof delivered.raw?.unread === "boolean"
                    ? { unread: delivered.raw.unread }
                    : undefined,
              },
              delivered.timestamp,
            );
          }
          if (!threadOnly) {
            history.applyDelivered(cid, delivered, id);
          }
          applyThreadMessage(cid, delivered);
          scheduleQueueReconcile();
          draw();
          return;
        }
        if (outcome.kind === "already-confirmed") {
          scheduleQueueReconcile();
          draw();
          return;
        }
        if (outcome.kind === "settling-needs-reload") {
          if (history.id === cid) {
            history.invalidate(cid);
            void history.reload();
            if (panel === "thread" && thread) void loadThread();
          }
          scheduleQueueReconcile();
          draw();
          return;
        }
        if (history.id === cid) {
          const nextQueued = sends.getQueued(cid);
          void queueReads.read(cid, () => Promise.resolve(nextQueued));
          scheduleQueueReconcile();
          draw();
        }
      } catch (reason) {
        if (isTransientError(reason)) {
          retryOnReconnect.add(id);
          item.message.delivery = "queued";
          item.message.error = undefined;
          draw();
          clearLocalRetryTimer(id);
          const retryTimer = setTimeout(() => {
            localRetryTimers.delete(id);
            if (!signal.aborted && retryOnReconnect.has(id)) deliverLocal(id);
          }, 2500);
          localRetryTimers.set(id, retryTimer);
          return;
        }
        item.message.delivery = "failed";
        item.message.error = reason instanceof Error ? reason.message : String(reason);
        draw();
      }
    });
    sendingChats.set(cid, job);
    void job.finally(() => {
      if (sendingChats.get(cid) === job) sendingChats.delete(cid);
      maybeReloadForUpdate();
    });
  }
  async function loadQueue() {
    const cid = history.id,
      seq = ++queueRevision;
    if (!cid) return;
    try {
      const items = filterActiveQueue(
        await queueReads.read(cid, () => api<Message[]>(chatPath(cid, "/outbox"))),
      );
      if (history.id === cid && seq === queueRevision) {
        const { clearedRequestIds, needsReload } = sends.onQueueLoaded(
          cid,
          items,
          currentConfirmedMessages(cid),
        );
        scheduleQueueReconcile();
        draw();
        if (clearedRequestIds.length > 0 || needsReload) {
          history.invalidate(cid);
          void history.reload();
          if (panel === "thread" && thread) void loadThread();
          void refresh(selected()?.accountId);
        }
      }
    } catch (e) {
      if (history.id === cid && seq === queueRevision) {
        if (sends.getQueued(cid).some((m) => m.delivery !== "failed")) scheduleQueueReconcile();
        report(e);
      }
    }
  }
  const topics = new Topics(
    () => history.id,
    () => {
      if (history.id && topics.rows.length) sends.reconcileWithHistory(history.id, topics.rows);
      draw();
    },
    report,
  );
  const mentions = new MentionPicker(drafts, draw);
  const selected = () => snapshot.chats.find((c) => c.id === history.id);
  const isSelectedReadOnly = () => selected()?.permissions?.canSendMessages === false;
  const chatAdmin = new ChatAdmin(() => history.id, draw, refresh);
  const notifications = new TelegramNotifications(
    root,
    signal,
    draw,
    async (chat, message) => {
      if (history.id !== chat.id) return false;
      panel = "";
      list = false;
      if (message.topicId) await topics.select(message.topicId);
      else {
        topics.enabled = false;
        topics.active = "";
      }
      if (history.anchor || !history.messages.some((m) => m.id === message.id)) {
        await history.around(message.id);
      }
      if (history.id !== chat.id || !history.messages.some((m) => m.id === message.id))
        return false;
      if (message.topicId)
        topics.rows = mergeMessages([
          ...topics.rows,
          ...history.messages.filter((m) => m.topicId === message.topicId),
        ]);
      draw();
      return new Promise<boolean>((resolve) =>
        requestAnimationFrame(() => {
          resolve(
            highlightMessageElement(findMessageElement(root, message.id, true), {
              highlight: true,
            }),
          );
        }),
      );
    },
    refresh,
  );
  function reconcileAroundWithActiveTopic(mid: string, activeTopic: string) {
    if (!activeTopic || topics.active !== activeTopic) return;
    const loaded = history.messages.find((m) => m.id === mid);
    const belongsToTopic = Boolean(
      loaded &&
      (String(loaded.topicId || "") === activeTopic ||
        loaded.id === activeTopic ||
        String(loaded.parent || "") === activeTopic),
    );
    if (belongsToTopic) {
      const topicMatches = history.messages.filter(
        (m) =>
          String(m.topicId || "") === activeTopic ||
          m.id === activeTopic ||
          String(m.parent || "") === activeTopic,
      );
      topics.rows = mergeMessages([...topics.rows, ...topicMatches]);
    } else {
      topics.active = "";
    }
  }
  const jumpToChatMessage = async (id: string, mid?: string, topicId?: string) => {
    const chat = snapshot.chats.find((c) => c.id === id);
    if (!chat) throw Error("This conversation is not available in your chat list.");
    if (id !== history.id) choose(id);
    panel = "";
    list = false;
    if (topicId) {
      await topics.select(topicId);
    } else if (!mid && topics.active) {
      topics.active = "";
    }
    if (mid) {
      if (topicId) {
        if (history.id !== id) return;
        if (!topics.rows.some((m) => m.id === mid)) {
          await history.around(mid);
          if (history.id !== id) return;
          reconcileAroundWithActiveTopic(mid, topicId);
        }
        draw();
        requestAnimationFrame(() =>
          highlightMessageElement(findMessageElement(root, mid, true), { highlight: true }),
        );
        return;
      }
      if (topics.active && topics.rows.some((m) => m.id === mid)) {
        draw();
        requestAnimationFrame(() =>
          highlightMessageElement(findMessageElement(root, mid, true), { highlight: true }),
        );
        return;
      }
      const activeTopic = topics.active;
      if (activeTopic || history.anchor || !history.messages.some((m) => m.id === mid)) {
        await history.around(mid);
      }
      if (history.id !== id) return;
      if (activeTopic && topics.active === activeTopic) {
        reconcileAroundWithActiveTopic(mid, activeTopic);
      }
      draw();
      requestAnimationFrame(() =>
        highlightMessageElement(findMessageElement(root, mid, true), { highlight: true }),
      );
    } else draw();
  };
  async function openTelegramLink(href: string): Promise<boolean> {
    const target = parseTelegramLink(href);
    if (!target || (!target.peerId && !target.username && !target.chatInvite)) return false;
    const currentChat = selected();
    const account =
      (currentChat?.source === "Telegram"
        ? snapshot.accounts.find((a) => a.id === currentChat.accountId)
        : undefined) ?? snapshot.accounts.find((a) => a.source === "Telegram");
    if (!account) return false;
    const accountId = account.id;
    const postId = target.messageId ? String(target.messageId) : undefined;
    const commentId = target.commentId ? String(target.commentId) : undefined;
    const topicId = target.topicId ? String(target.topicId) : undefined;
    if (sharedMedia.isOpen) sharedMedia.close();
    const jumpAndOpenComment = async (chatId: string) => {
      await jumpToChatMessage(chatId, postId, topicId);
      if (!commentId || !postId || history.id !== chatId) return;
      threadBackToList = false;
      thread = postId;
      activeComposerScope = "thread";
      threadNearEnd = false;
      const cached = threadCache.get(JSON.stringify([chatId, postId]));
      threadRows = cached ? cached.rows : [];
      threadCursor = cached ? cached.cursor : null;
      openPanel("thread");
      await loadThread();
      if (history.id !== chatId || panel !== "thread" || thread !== postId) return;
      for (
        let extra = 0;
        extra < 3 && threadCursor && !threadRows.some((m) => m.id === commentId);
        extra++
      ) {
        await loadThread(true);
        if (history.id !== chatId || panel !== "thread" || thread !== postId) return;
      }
      draw();
      requestAnimationFrame(() => {
        if (signal.aborted || history.id !== chatId || panel !== "thread" || thread !== postId) {
          return;
        }
        const threadBody = root.querySelector<HTMLElement>(".thread-body");
        const targetEl = threadBody ? findMessageElement(threadBody, commentId, false) : null;
        if (targetEl) highlightMessageElement(targetEl, { highlight: true });
      });
    };

    if (target.peerId) {
      const chatId = `${accountId}:${target.peerId}`;
      if (!snapshot.chats.some((c) => c.id === chatId)) {
        await refresh(accountId);
      }
      if (snapshot.chats.some((c) => c.id === chatId)) {
        await jumpAndOpenComment(chatId);
        return true;
      }
      botNotice =
        "Private Telegram chat is not in your chat list — join it first or open externally.";
      botUrl = href;
      draw();
      return true;
    }

    if (target.username) {
      const needle = target.username.toLowerCase();
      const existing = snapshot.chats.find(
        (c) => c.accountId === accountId && c.username?.toLowerCase() === needle,
      );
      if (existing) {
        await jumpAndOpenComment(existing.id);
        return true;
      }
      const resolved = await api<{
        result?: {
          peer: { id: string; kind?: string };
          title?: string;
          username?: string;
        };
      }>("accounts/" + encodeURIComponent(accountId) + "/telegram", "POST", {
        action: "resolve-username",
        username: target.username,
      });
      const peer = resolved.result?.peer;
      if (!peer?.id) {
        botNotice = `Telegram chat @${target.username} could not be found.`;
        botUrl = href;
        draw();
        return true;
      }
      const chatId = `${accountId}:${peer.id}`;
      if (!snapshot.chats.some((c) => c.id === chatId)) {
        const type =
          peer.kind === "channel"
            ? "Channel"
            : peer.kind === "group" || peer.kind === "supergroup"
              ? "Group"
              : "Direct message";
        snapshot = {
          ...snapshot,
          chats: [
            ...snapshot.chats,
            {
              id: chatId,
              accountId,
              source: "Telegram",
              name: resolved.result?.title || "@" + target.username,
              username: resolved.result?.username || target.username,
              type,
              summary: "",
              unread: 0,
              muted: false,
              archived: false,
            },
          ],
        };
      }
      await jumpAndOpenComment(chatId);
      return true;
    }

    if (target.chatInvite) {
      const invite = await api<{
        status?: string;
        title?: string;
        peer?: { id: string };
      }>("accounts/" + encodeURIComponent(accountId) + "/telegram", "POST", {
        action: "check-invite",
        hash: target.chatInvite,
      });
      if (invite.peer?.id) {
        const chatId = `${accountId}:${invite.peer.id}`;
        if (!snapshot.chats.some((c) => c.id === chatId)) await refresh(accountId);
        if (snapshot.chats.some((c) => c.id === chatId)) {
          await jumpToChatMessage(chatId);
          return true;
        }
      }
      botNotice = invite.title ? `Telegram invite: “${invite.title}”` : "Telegram invite link";
      botUrl = href;
      draw();
      return true;
    }
    return false;
  }
  async function openRocketThreadAndHighlight(
    targetChatId: string,
    targetThreadId: string,
    targetReplyId?: string,
  ) {
    if (history.id !== targetChatId) choose(targetChatId);
    list = false;
    threadBackToList = false;
    thread = targetThreadId;
    activeComposerScope = "thread";
    threadNearEnd = !(targetReplyId && targetReplyId !== targetThreadId);
    const cached = threadCache.get(JSON.stringify([targetChatId, targetThreadId]));
    threadRows = cached ? cached.rows : [];
    threadCursor = cached ? cached.cursor : null;
    openPanel("thread");
    const needsRoot = !history.messages.some((m) => m.id === targetThreadId);
    const aroundTask = needsRoot
      ? history.around(targetThreadId).catch(() => {})
      : Promise.resolve();
    await Promise.all([loadThread(), aroundTask]);
    if (history.id !== targetChatId || panel !== "thread" || thread !== targetThreadId) {
      return;
    }
    const rootMsg = history.messages.find((m) => m.id === targetThreadId);
    if (rootMsg && !threadRows.some((m) => m.id === rootMsg.id)) {
      threadRows = mergeMessages([rootMsg, ...threadRows]);
    }
    if (targetReplyId && targetReplyId !== targetThreadId) {
      for (
        let extra = 0;
        extra < 3 && threadCursor && !threadRows.some((m) => m.id === targetReplyId);
        extra++
      ) {
        await loadThread(true);
        if (history.id !== targetChatId || panel !== "thread" || thread !== targetThreadId) {
          return;
        }
      }
      draw();
      requestAnimationFrame(() => {
        if (
          signal.aborted ||
          history.id !== targetChatId ||
          panel !== "thread" ||
          thread !== targetThreadId
        )
          return;
        const threadBody = root.querySelector<HTMLElement>(".thread-body");
        const targetEl = threadBody ? findMessageElement(threadBody, targetReplyId, false) : null;
        if (targetEl) highlightMessageElement(targetEl, { highlight: true });
        else scrollEnd(targetChatId, targetThreadId);
      });
    } else {
      draw();
      requestAnimationFrame(() => {
        if (
          signal.aborted ||
          history.id !== targetChatId ||
          panel !== "thread" ||
          thread !== targetThreadId
        )
          return;
        const mainEl = findMessageElement(root, targetThreadId, true);
        if (mainEl) highlightMessageElement(mainEl, { highlight: true });
      });
      scrollEnd(targetChatId, targetThreadId);
    }
  }
  async function openRocketLink(href: string): Promise<boolean> {
    const parsed = parseRocketLink(href, snapshot.accounts);
    if (!parsed) return false;
    if (sharedMedia.isOpen) sharedMedia.close();

    let chat = findRocketChatForLink(parsed, snapshot.chats);
    if (!chat) {
      await refresh(parsed.accountId);
      chat = findRocketChatForLink(parsed, snapshot.chats);
    }
    if (!chat) {
      botNotice = "Rocket.Chat room is not in your chat list — open it externally.";
      botUrl = href;
      draw();
      return true;
    }

    const targetChatId = chat.id;
    botNotice = "";
    botUrl = "";

    if (parsed.threadId) {
      await openRocketThreadAndHighlight(targetChatId, parsed.threadId, parsed.messageId);
      return true;
    }

    if (parsed.messageId) {
      const targetMsgId = parsed.messageId;
      await jumpToChatMessage(targetChatId, targetMsgId);
      if (history.id !== targetChatId) return true;
      const loaded = history.messages.find((m) => m.id === targetMsgId);
      const parentId =
        loaded?.parent || (history.anchor === targetMsgId || !loaded ? history.anchorParent : null);
      if (parentId) {
        await openRocketThreadAndHighlight(targetChatId, String(parentId), targetMsgId);
      }
      return true;
    }

    await jumpToChatMessage(targetChatId);
    return true;
  }
  async function openForwardedSource(message: Message): Promise<boolean> {
    const currentChat = selected();
    if (!currentChat || currentChat.source !== "Telegram") return false;
    const fwd = message.forwardedFrom ?? message.story?.forwardedFrom;
    const navigablePeer = (p?: string) => (p && p !== "u:2666000" ? p : undefined);
    const targetPeerId =
      navigablePeer(fwd?.savedPeerId) ||
      navigablePeer(fwd?.peerId) ||
      navigablePeer(message.savedPeerId);
    const targetMsgId = fwd?.messageId !== undefined ? String(fwd.messageId) : undefined;
    const username = fwd?.username?.trim().replace(/^@+/, "");
    if (!targetPeerId && !username) return false;
    const accountId = currentChat.accountId;
    if (sharedMedia.isOpen) sharedMedia.close();

    if (targetPeerId) {
      const chatId = `${accountId}:${targetPeerId}`;
      if (!snapshot.chats.some((c) => c.id === chatId)) {
        await refresh(accountId);
      }
      if (snapshot.chats.some((c) => c.id === chatId)) {
        await jumpToChatMessage(chatId, targetMsgId);
        return true;
      }
    }

    if (username) {
      const existing = snapshot.chats.find(
        (c) => c.accountId === accountId && c.username?.toLowerCase() === username.toLowerCase(),
      );
      if (existing) {
        await jumpToChatMessage(existing.id, targetMsgId);
        return true;
      }
      const resolved = await api<{
        result?: {
          peer: { id: string; kind?: string };
          title?: string;
          username?: string;
        };
      }>("accounts/" + encodeURIComponent(accountId) + "/telegram", "POST", {
        action: "resolve-username",
        username,
      });
      const peer = resolved.result?.peer;
      if (peer?.id) {
        const chatId = `${accountId}:${peer.id}`;
        if (!snapshot.chats.some((c) => c.id === chatId)) {
          const type =
            peer.kind === "channel"
              ? "Channel"
              : peer.kind === "group" || peer.kind === "supergroup"
                ? "Group"
                : "Direct message";
          snapshot = {
            ...snapshot,
            chats: [
              ...snapshot.chats,
              {
                id: chatId,
                accountId,
                source: "Telegram",
                name: resolved.result?.title || fwd?.name || "@" + username,
                username: resolved.result?.username || username,
                type,
                summary: "",
                unread: 0,
                muted: false,
                archived: false,
              },
            ],
          };
        }
        await jumpToChatMessage(chatId, targetMsgId);
        return true;
      }
    }

    botNotice = "Original chat is not in your chat list — join it first or open externally.";
    if (username) {
      botUrl = `https://t.me/${encodeURIComponent(username)}${targetMsgId ? "/" + encodeURIComponent(targetMsgId) : ""}`;
    } else if (targetPeerId?.startsWith("c:") && targetMsgId) {
      botUrl = `https://t.me/c/${encodeURIComponent(targetPeerId.slice(2))}/${encodeURIComponent(targetMsgId)}`;
    } else {
      botUrl = "";
    }
    draw();
    return true;
  }
  const telegramDetails = new TelegramDetails(draw, jumpToChatMessage);
  const sharedMedia = new SharedMediaExplorer(draw, jumpToChatMessage, signal);
  const imageZoom = attachImageZoom(root, {
    signal,
    onZoomChange: (img, scale) => {
      if (img.classList.contains("sm-lightbox-media")) {
        sharedMedia.setZoomed(scale > 1.01);
      }
    },
  });
  const accountTools = new AccountTools(draw);
  const miniApp = new MiniApp(root, draw, signal);
  const botDialogs = new BotDialogs();
  const rocketInteractions = new RocketInteractions(
    (id) => getMessage(id),
    (mid, input, operation = "action") =>
      api(messageRoute(mid) + "/block-" + operation, "POST", input),
    draw,
  );
  const expressions = new Expressions(selected, draw, report);
  window.addEventListener("pagehide", () => expressions.flushPosition(), { signal });

  const nativeRail = new NativeFolders();
  const telegramManagement = createTelegramManagement(
    () => snapshot.chats,
    () => navigator.onLine,
    draw,
    () => void loadNativeRail(true),
    async (id) => {
      await refresh();
      choose(id);
    },
    (page) => void chatAdmin.open(page),
  );
  const railAccount = () =>
    account || (snapshot.accounts.length === 1 ? snapshot.accounts[0]!.id : "");
  const railFolders = () => [
    ...snapshot.folders,
    ...(nativeRail.account && railAccount() === nativeRail.account ? nativeRail.rail() : []),
  ];
  async function loadNativeRail(force = false) {
    const id = railAccount();
    const entry = snapshot.accounts.find((a) => a.id === id && a.source === "Telegram");
    if (!entry || entry.error === "Sign in again" || entry.error === "Permission denied") {
      nativeRail.close();
      return;
    }
    try {
      await nativeRail.load(id, force ? { force: true } : undefined);
      if (railAccount() === id) {
        if (folder && !railFolders().some((f) => f.id === folder)) folder = "";
        draw();
      }
    } catch (e) {
      if (railAccount() === id) report(e);
    }
  }
  const folders = createFolders(
    () => snapshot,
    async () => {
      await refresh();
      await loadNativeRail();
    },
    draw,
  );
  const currentComposerScope = (explicit?: ComposerScope): ComposerScope =>
    explicit ?? (panel === "thread" ? activeComposerScope : "main");
  const scopeFromElement = (el: EventTarget | null | undefined): ComposerScope => {
    const node = el instanceof Element ? el : el instanceof Node ? el.parentElement : null;
    const declared = node?.closest<HTMLElement>("[data-composer-scope]")?.dataset.composerScope;
    if (declared === "thread" || declared === "main") return declared;
    if (node?.closest(".inspector") && panel === "thread") return "thread";
    return currentComposerScope();
  };
  const composerState = (scope?: ComposerScope) =>
    composers.get(history.id, currentComposerScope(scope) === "thread" ? thread : topics.active);
  const draftKey = (scope?: ComposerScope) => composerState(scope).key;
  const composerSelector = (scope?: ComposerScope) =>
    `.composer[data-composer-scope="${currentComposerScope(scope)}"] textarea[name="message"]`;
  const composerTextarea = (scope?: ComposerScope): HTMLTextAreaElement | null =>
    root.querySelector<HTMLTextAreaElement>(composerSelector(scope)) ??
    root.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
  let composerDraftsReady = false;
  let loadedComposerKey = "";
  function loadDrafts(id: string) {
    if (!id) return;
    loadedComposerKey = draftKey("main") + "|" + (panel === "thread" ? draftKey("thread") : "");
    if (drafts.reads.peek(id)) {
      composerDraftsReady = true;
      return;
    }
    void drafts
      .load(id)
      .then(() => {
        if (history.id === id && drafts.reads.peek(id)) {
          composerDraftsReady = true;
          draw();
        }
      })
      .catch((e) => {
        if (history.id === id) report(e);
      });
  }
  const pinReads = new ChatResource<Message[]>();
  const pinCache = new HistoryCache("derp-messenger-pins");
  signal.addEventListener("abort", () => void pinCache.close(), { once: true });
  let openController: AbortController | undefined;
  signal.addEventListener(
    "abort",
    () => {
      openController?.abort();
      expressions.flushPosition();
      expressions.reset();
      expressions.invalidate();
    },
    { once: true },
  );
  function loadPins(id: string) {
    if (selected()?.source !== "Telegram" || pinReads.peek(id)) return;
    const request = pinReads.read(id, async () => {
      const pins: Message[] = [];
      let total: number;
      do {
        const page = await api<{ messages: Message[]; total: number }>(
          chatPath(id, "/pinned?count=100&offset=" + pins.length),
        );
        if (!page.messages.length) break;
        pins.push(...page.messages);
        total = page.total;
      } while (pins.length < total);
      return pins;
    });
    void request
      .then((pins) => {
        if (!pinReads.current(id, request)) return;
        void pinCache.write(id, { messages: pins, cursor: null });
        if (history.id === id) draw();
      })
      .catch(() => {});
  }
  let activePin = "";
  const savedScrolls = new Map<string, { nearEnd: boolean; scrollTop: number }>();
  const prewarmedImages = new Set<string>();
  const prefetchedAt = new Map<string, number>();
  const prefetching = new Set<string>();
  let hoverPrefetchTimer = 0;
  let hoveredRoomId = "";
  function prewarmImage(url?: string) {
    const safe = safeLink(url);
    if (!safe || prewarmedImages.has(safe)) return;
    prewarmedImages.add(safe);
    if (prewarmedImages.size > 300) {
      prewarmedImages.delete(prewarmedImages.values().next().value!);
    }
    const img = new Image();
    img.decoding = "async";
    img.onload = () => {
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        rememberMediaDims(safe, img.naturalWidth, img.naturalHeight);
      }
    };
    img.src = safe;
  }
  function collectAttachmentImageUrls(rawAttachments: unknown, out: string[], depth = 0) {
    if (!Array.isArray(rawAttachments) || depth > 2) return;
    for (const entry of rawAttachments) {
      if (!entry || typeof entry !== "object") continue;
      const a = entry as Record<string, unknown>;
      if (typeof a.image_url === "string" && a.image_url) out.push(a.image_url);
      if (Array.isArray(a.attachments)) collectAttachmentImageUrls(a.attachments, out, depth + 1);
    }
  }
  function prewarmMessagesMedia(msgs: readonly Message[], eagerAll = false) {
    let mediaCount = 0;
    const maxMedia = eagerAll ? 16 : 4;
    const minIndex = eagerAll ? Math.max(0, msgs.length - 30) : Math.max(0, msgs.length - 8);
    for (let i = msgs.length - 1; i >= minIndex; i--) {
      const m = msgs[i]!;
      if (m.avatar) prewarmImage(m.avatar);
      if (
        mediaCount < maxMedia &&
        m.attachment &&
        ["photo", "image", "sticker"].includes(m.kind.toLowerCase())
      ) {
        prewarmImage(m.attachment);
        mediaCount++;
      }
      if (mediaCount < maxMedia && m.raw?.attachments) {
        const urls: string[] = [];
        collectAttachmentImageUrls(m.raw.attachments, urls);
        for (const u of urls) {
          if (mediaCount >= maxMedia) break;
          prewarmImage(u);
          mediaCount++;
        }
      }
    }
  }
  type OpenBundle = {
    history: History | null;
    outbox: Message[];
    drafts: {
      thread: string;
      editing: string;
      text: string;
      mentions?: { peerId: string; offset: number; length: number }[];
    }[];
  };
  const inFlightOpens = new Map<
    string,
    { draftRev: number; promise: Promise<OpenBundle>; aborted?: () => boolean }
  >();
  function prefetchChat(id: string) {
    if (!id || id === history.id || signal.aborted) return;
    const freshEnough = history.hasCached(id) && Date.now() - (prefetchedAt.get(id) ?? 0) < 20_000;
    if (freshEnough || prefetching.has(id) || prefetching.size >= 2 || inFlightOpens.has(id))
      return;
    const chat = snapshot.chats.find((c) => c.id === id);
    if (chat?.avatar) prewarmImage(chat.avatar);
    prefetching.add(id);
    const draftRev = drafts.captureRevision();
    const promise = api<OpenBundle>(chatPath(id, "/open"), "GET", undefined, signal);
    const entry = { draftRev, promise };
    inFlightOpens.set(id, entry);
    void promise
      .then((bundle) => {
        if (signal.aborted) return;
        prefetchedAt.set(id, Date.now());
        if (bundle.history) {
          history.hydrate(id, bundle.history);
        }
        if (!queueReads.peek(id)) {
          void queueReads.read(id, () => Promise.resolve(filterActiveQueue(bundle.outbox)));
        }
        if (!drafts.reads.peek(id)) {
          drafts.hydrate(id, bundle.drafts, draftRev);
        }
      })
      .catch(() => {})
      .finally(() => {
        prefetching.delete(id);
        if (inFlightOpens.get(id) === entry) inFlightOpens.delete(id);
      });
  }
  function showDialogs() {
    if (host.isNarrowViewport() && history.id) {
      choose("");
      return;
    }
    list = true;
  }
  function choose(id: string) {
    saveThreadPosition();
    if (history.id && history.id !== id) {
      manuallyUnreadChats.delete(history.id);
      const prevTimeline = root.querySelector<HTMLElement>(".timeline");
      if (prevTimeline && !history.anchor) {
        savedScrolls.set(history.id, { nearEnd, scrollTop: prevTimeline.scrollTop });
        if (savedScrolls.size > 100) {
          savedScrolls.delete(savedScrolls.keys().next().value!);
        }
      }
    }
    if (id && id !== history.id) {
      manuallyUnreadChats.delete(id);
    }
    openController?.abort();
    openController = undefined;
    cancelOutboxDebounce();
    composerDraftsReady = false;
    activePin = "";
    persistViewState(id);
    mentions.clear();
    widgetMessage = moreReactions = "";
    inlineSwitch = undefined;
    forwarding = creatingRoom = "";
    miniApp.close();
    activity.stop();
    topics.reset();
    telegramDetails.reset();
    notifications.reset();
    rocketInteractions.clear();
    botDialogs.clear();
    chatAdmin.close();
    expressions.reset();
    imageEditKey = "";
    cancelCapture();
    cancelDictation();
    activeComposerScope = "main";
    emojiScope = "main";
    threadNearEnd = true;
    menu = thread = image = botNotice = botUrl = "";
    imagePreview = null;
    threadRows = [];
    loadedThread = "";
    threadCursor = null;
    threadLoading = false;
    threadError = "";
    clearTimeout(threadRetryTimer);
    threadRetryTimer = undefined;
    threadRevision++;
    hiddenKeyboard = "";
    emoji = false;
    cancelSearch();
    searchOpen = false;
    panel = "";
    list = !id && host.isNarrowViewport();
    error = "";
    collection = [];
    collectionError = "";
    const restoredScroll = id ? savedScrolls.get(id) : undefined;
    nearEnd = restoredScroll ? restoredScroll.nearEnd : true;
    threadsList = [];
    loadedThreadsKey = "";
    threadsCursor = null;
    threadsQuery = "";
    threadsFilter = "all";
    threadsLoading = false;
    threadsError = "";
    threadsRevision++;
    clearTimeout(threadsTimer);
    threadBackToList = false;
    pendingTimelineAnchor = undefined;
    pendingThreadAnchor = undefined;
    lastAutoOlderCursor = "";
    const cachedQueue = queueReads.peek(id);
    if (id && cachedQueue) sends.setQueued(id, cachedQueue.value);
    history.select(id);
    {
      const chosenChat = selected();
      void telegramDetails.appearance.select(chosenChat, draw);
      const headId = chosenChat?.lastMessage?.id ?? "";
      if (
        chosenChat &&
        headId &&
        !history.loading &&
        !history.anchor &&
        isTimelineBehindChatHead(chosenChat, history.messages) &&
        lastHeadSelfHeal.get(id) !== headId
      ) {
        lastHeadSelfHeal.set(id, headId);
        history.invalidate(id);
        void history.reload();
      }
    }
    syncActiveChatPresence();
    const needOpenBundle =
      !!id && (!cachedQueue || !drafts.reads.peek(id) || !history.messages.length);
    if (needOpenBundle) {
      loadedComposerKey = draftKey("main") + "|";
      const controller = new AbortController();
      openController = controller;
      const seq = ++queueRevision;
      const existingOpen = inFlightOpens.get(id);
      let openPromise: Promise<OpenBundle>;
      let draftRev: number;
      if (existingOpen && !existingOpen.aborted?.()) {
        openPromise = existingOpen.promise;
        draftRev = existingOpen.draftRev;
      } else {
        draftRev = drafts.captureRevision();
        openPromise = api<OpenBundle>(chatPath(id, "/open"), "GET", undefined, controller.signal);
        const entry = { draftRev, promise: openPromise, aborted: () => controller.signal.aborted };
        inFlightOpens.set(id, entry);
        const releaseOpen = () => {
          if (inFlightOpens.get(id) === entry) inFlightOpens.delete(id);
        };
        void openPromise.then(releaseOpen, releaseOpen);
      }
      void openPromise
        .then((bundle) => {
          if (controller.signal.aborted || history.id !== id) return;
          prefetchedAt.set(id, Date.now());
          if (bundle.history) {
            history.hydrate(id, bundle.history);
            prewarmMessagesMedia(bundle.history.messages);
          }
          if (seq === queueRevision) {
            sends.setQueued(id, bundle.outbox);
            const nextQueued = sends.getQueued(id);
            void queueReads.read(id, () => Promise.resolve(nextQueued));
            scheduleQueueReconcile();
          }
          drafts.hydrate(id, bundle.drafts, draftRev);
          composerDraftsReady = true;
          draw();
        })
        .catch(() => {
          if (controller.signal.aborted || history.id !== id) return;
          if (!cachedQueue) void loadQueue();
          loadDrafts(id);
        });
    } else {
      if (history.messages.length) prewarmMessagesMedia(history.messages);
      loadDrafts(id);
    }
    const chat = selected();
    unreadOnOpen = chat?.unread || chat?.unreadMark ? chat : undefined;
    loadPins(id);
    draw();
    if (restoredScroll && !restoredScroll.nearEnd) {
      const targetTop = restoredScroll.scrollTop;
      requestAnimationFrame(() => {
        if (history.id !== id) return;
        const el = root.querySelector<HTMLElement>(".timeline");
        if (el) {
          el.scrollTop = targetTop;
          timelinePin.markProgrammaticScroll(el, true);
        }
      });
    }
    if (id && !host.isNarrowViewport()) focus(composerSelector("main"));
    if (chat?.type === "Forum") void topics.list();
    if (chat?.source === "Rocket.Chat") loadRocketCustomEmojis(chat.accountId);
  }
  function isTransientError(reason: unknown) {
    if (reason instanceof TypeError) return true;
    if (
      reason instanceof Error &&
      (reason.name === "TimeoutError" || reason.name === "AbortError")
    ) {
      return true;
    }
    if (reason instanceof ApiRequestError) {
      return reason.status >= 500 || reason.status === 408 || reason.status === 429;
    }
    const msg = reason instanceof Error ? reason.message : String(reason);
    return /load failed|unable to connect|failed to fetch|networkerror|network request failed|connection refused|bad gateway|service unavailable|timed out/i.test(
      msg,
    );
  }
  function clearTransientError() {
    clearTimeout(errorClearTimer);
    errorClearTimer = undefined;
    if (errorTransient) {
      error = "";
      errorTransient = false;
    }
  }
  function report(reason: unknown) {
    const transient = isTransientError(reason);
    if (transient && !live) return;
    error = reason instanceof Error ? reason.message : String(reason);
    errorTransient = transient;
    clearTimeout(errorClearTimer);
    if (transient) {
      errorClearTimer = setTimeout(() => {
        if (errorTransient) {
          error = "";
          errorTransient = false;
          draw();
        }
      }, 6000);
    }
    draw();
  }
  let retrySnapshot: ReturnType<typeof setTimeout> | undefined;
  let refreshBackoff = 1000;
  const lastHeadSelfHeal = new Map<string, string>();
  let activeRefresh: Promise<void> | null = null;
  let queuedRefreshAll = false;
  const queuedRefreshAccounts = new Set<string>();
  let trailingRefreshPromise: Promise<void> | null = null;
  let resolveTrailingRefresh: (() => void) | null = null;
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(retrySnapshot);
      clearTimeout(errorClearTimer);
    },
    { once: true },
  );
  async function loadConfig() {
    try {
      config = await api<typeof config>("config");
      configLoaded = true;
      draw();
    } catch {
      /* Retried automatically on reconnect. */
    }
  }
  const reactionsDuringRefresh = new Set<string>();
  async function runRefreshOnce(accountId?: string) {
    reactionsDuringRefresh.clear();
    const startedAt = Date.now();
    const version = ++revision;
    try {
      const path = accountId ? "workspace?accountId=" + encodeURIComponent(accountId) : "workspace";
      const next = await api<Workspace>(path, "GET", undefined, signal);
      if (version !== revision || signal.aborted) return;
      clearTimeout(retrySnapshot);
      refreshBackoff = 1000;
      clearTransientError();
      const unavailable = new Set(
        next.accounts
          .filter(
            (entry) => entry.error && !["Sign in again", "Permission denied"].includes(entry.error),
          )
          .map((entry) => entry.id),
      );
      if (unavailable.size) {
        const listed = new Set(next.chats.map((entry) => entry.id));
        next.chats.push(
          ...snapshot.chats.filter(
            (entry) => unavailable.has(entry.accountId) && !listed.has(entry.id),
          ),
        );
        const now = Date.now();
        const delays = next.accounts
          .filter((entry) => unavailable.has(entry.id))
          .map((entry) => (entry.retryAt ? Math.max(1000, entry.retryAt - now) : 30000));
        retrySnapshot = setTimeout(() => void refresh(), Math.min(2147483647, ...delays));
      }
      const selectableIds = new Set(next.chats.map((chat) => chat.id));
      for (const chat of snapshot.chats) {
        if (selectableIds.has(chat.id)) continue;
        pinReads.invalidate(chat.id);
        drafts.discard(chat.id);
        composers.discard(chat.id);
        queueReads.invalidate(chat.id);
        topics.firstPage.invalidate(chat.id);
        telegramDetails.appearance.reads.invalidate(chat.id);
        chatUnreadRevision.delete(chat.id);
        lastReadHead.delete(chat.id);
        manuallyUnreadChats.delete(chat.id);
        for (const key of [...lastReadThreads.keys()]) {
          if (key.startsWith(chat.id + ":")) lastReadThreads.delete(key);
        }
        for (const key of [...files.keys()]) {
          try {
            if (JSON.parse(key)[0] === chat.id) {
              for (const file of files.get(key) ?? []) revokeFilePreviewUrl(file);
              files.delete(key);
            }
          } catch {}
        }
        for (const key of [...reactions.keys()]) {
          if (key.startsWith(chat.id + "\0") || key.startsWith(chat.id + ":"))
            reactions.delete(key);
        }
      }
      const lostSelection = !!history.id && !selectableIds.has(history.id);
      void history.retain(selectableIds);
      void pinCache.retain(selectableIds);
      // Enforce monotonic Telegram readOutboxMaxId and Rocket.Chat read receipts across snapshot
      // refreshes so a stale cached workspace payload can never flip an already-read message (✓✓)
      // back to sent (✓).
      const prevOutboxRead = new Map<string, number>();
      const prevRocketReadLastId = new Map<string, string>();
      for (const prevChat of snapshot.chats) {
        if (
          typeof prevChat.readOutboxMaxId === "number" &&
          Number.isFinite(prevChat.readOutboxMaxId)
        ) {
          prevOutboxRead.set(prevChat.id, prevChat.readOutboxMaxId);
        }
        if (
          prevChat.source === "Rocket.Chat" &&
          prevChat.lastMessage?.id &&
          prevChat.lastMessage.mine &&
          !prevChat.lastMessage.delivery &&
          !isSyntheticMessageId(prevChat.lastMessage.id) &&
          prevChat.lastMessage.raw?.unread !== true
        ) {
          prevRocketReadLastId.set(prevChat.id, String(prevChat.lastMessage.id));
        }
      }
      for (const nextChat of next.chats) {
        const prevMax = prevOutboxRead.get(nextChat.id);
        if (
          prevMax !== undefined &&
          typeof nextChat.readOutboxMaxId === "number" &&
          nextChat.readOutboxMaxId < prevMax
        ) {
          nextChat.readOutboxMaxId = prevMax;
        }
        const prevReadLastId = prevRocketReadLastId.get(nextChat.id);
        if (
          prevReadLastId &&
          nextChat.source === "Rocket.Chat" &&
          nextChat.lastMessage?.id &&
          String(nextChat.lastMessage.id) === prevReadLastId &&
          nextChat.lastMessage.mine &&
          nextChat.lastMessage.raw?.unread === true
        ) {
          nextChat.lastMessage = {
            ...nextChat.lastMessage,
            raw: undefined,
          };
        }
        const readGuard = lastReadHead.get(nextChat.id);
        if (readGuard) {
          const staleWindow = Date.now() - readGuard.at < 10_000;
          const snapHeadId = nextChat.lastMessage?.id ? String(nextChat.lastMessage.id) : "";
          const sameOrOlderHead =
            !snapHeadId ||
            snapHeadId === readGuard.headId ||
            (/^\d+$/.test(snapHeadId) &&
              /^\d+$/.test(readGuard.headId) &&
              Number(snapHeadId) <= Number(readGuard.headId));
          if (staleWindow && sameOrOlderHead) {
            nextChat.unread = 0;
            nextChat.unreadMark = false;
            // Reactions can arrive on an unchanged head. Only suppress a response
            // that was already in flight when we marked this chat read.
            if (startedAt <= readGuard.at) nextChat.unreadReactions = 0;
            nextChat.unreadMentions = 0;
            nextChat.userMentions = 0;
            nextChat.groupMentions = 0;
          } else {
            lastReadHead.delete(nextChat.id);
          }
        }
        if (nextChat.unreadThreads?.length && lastReadThreads.size) {
          const now = Date.now();
          nextChat.unreadThreads = nextChat.unreadThreads.filter((tid) => {
            const key = `${nextChat.id}:${tid}`;
            const readAt = lastReadThreads.get(key);
            if (readAt === undefined) return true;
            if (now - readAt < 10_000) return false;
            lastReadThreads.delete(key);
            return true;
          });
        }
      }
      if (liveChatUpdates.size) {
        const now = Date.now();
        let needsResort = false;
        for (const nextChat of next.chats) {
          const livePatch = liveChatUpdates.get(nextChat.id);
          if (!livePatch) continue;
          if (now - livePatch.recordedAt > 20_000) {
            liveChatUpdates.delete(nextChat.id);
            continue;
          }
          const nextTime = chatOrderTime(nextChat);
          if (livePatch.isEdit) {
            if (
              nextTime > livePatch.timestamp ||
              String(nextChat.lastMessage?.id ?? "") !== String(livePatch.lastMessage?.id ?? "")
            ) {
              liveChatUpdates.delete(nextChat.id);
              continue;
            }
            if (livePatch.summary && nextChat.summary !== livePatch.summary) {
              nextChat.summary = livePatch.summary;
            } else {
              liveChatUpdates.delete(nextChat.id);
            }
            continue;
          }
          // If the server snapshot already contains the same or a newer real message ID
          // (even when Telegram's 1-second server timestamp is < client Date.now()),
          // always trust the server snapshot and drop the temporary live patch!
          const nextRealId =
            nextChat.lastMessage &&
            !nextChat.lastMessage.delivery &&
            !isSyntheticMessageId(nextChat.lastMessage.id)
              ? nextChat.lastMessage.id
              : undefined;
          const patchLast = livePatch.lastMessage;
          const patchSynthetic =
            !patchLast || Boolean(patchLast.delivery) || isSyntheticMessageId(patchLast.id);
          if (nextRealId) {
            if (
              !patchSynthetic &&
              patchLast &&
              ((String(nextRealId) === String(patchLast.id) && livePatch.timestamp <= nextTime) ||
                isNewerMessageRef(nextChat.lastMessage, patchLast))
            ) {
              liveChatUpdates.delete(nextChat.id);
              continue;
            }
            if (
              patchSynthetic &&
              livePatch.baseLastMessageId &&
              String(nextRealId) !== String(livePatch.baseLastMessageId) &&
              nextTime + 2000 >= livePatch.timestamp
            ) {
              liveChatUpdates.delete(nextChat.id);
              continue;
            }
          }
          if (
            nextTime >= livePatch.timestamp &&
            (!patchLast || !isNewerMessageRef(patchLast, nextChat.lastMessage))
          ) {
            liveChatUpdates.delete(nextChat.id);
            continue;
          }
          nextChat.timestamp = livePatch.timestamp;
          if (livePatch.summary) nextChat.summary = livePatch.summary;
          if (livePatch.lastMessage) nextChat.lastMessage = livePatch.lastMessage;
          needsResort = true;
        }
        if (needsResort) sortChatsInPlace(next.chats, next.accounts);
      }
      const prevChatsById = new Map(snapshot.chats.map((chat) => [chat.id, chat]));
      const sameLastMsg = (a: Chat["lastMessage"], b: Chat["lastMessage"]) =>
        a === b ||
        (Boolean(a) === Boolean(b) &&
          (!a ||
            (String(a.id) === String(b!.id) &&
              Boolean(a.mine) === Boolean(b!.mine) &&
              a.timestamp === b!.timestamp &&
              a.delivery === b!.delivery &&
              a.raw?.unread === b!.raw?.unread)));
      const sameStrArr = (a?: readonly string[], b?: readonly string[]) =>
        a === b ||
        ((a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((v, idx) => v === b?.[idx]));
      const sameChat = (a: Chat, b: Chat) =>
        a === b ||
        (a.id === b.id &&
          a.accountId === b.accountId &&
          a.source === b.source &&
          a.name === b.name &&
          a.type === b.type &&
          a.avatar === b.avatar &&
          a.slug === b.slug &&
          a.username === b.username &&
          (a.summary ?? "") === (b.summary ?? "") &&
          (a.timestamp ?? 0) === (b.timestamp ?? 0) &&
          (a.unread ?? 0) === (b.unread ?? 0) &&
          Boolean(a.unreadMark) === Boolean(b.unreadMark) &&
          (a.unreadMentions ?? 0) === (b.unreadMentions ?? 0) &&
          (a.userMentions ?? 0) === (b.userMentions ?? 0) &&
          (a.groupMentions ?? 0) === (b.groupMentions ?? 0) &&
          (a.unreadReactions ?? 0) === (b.unreadReactions ?? 0) &&
          sameStrArr(a.unreadThreads, b.unreadThreads) &&
          Boolean(a.muted) === Boolean(b.muted) &&
          (a.muteUntil ?? null) === (b.muteUntil ?? null) &&
          a.notifications === b.notifications &&
          a.showPreviews === b.showPreviews &&
          Boolean(a.pinned) === Boolean(b.pinned) &&
          Boolean(a.archived) === Boolean(b.archived) &&
          a.readOutboxMaxId === b.readOutboxMaxId &&
          a.readInboxMaxId === b.readInboxMaxId &&
          sameLastMsg(a.lastMessage, b.lastMessage));
      let chatsChanged = snapshot.chats.length !== next.chats.length;
      for (let i = 0; i < next.chats.length; i++) {
        const incomingChat = next.chats[i]!;
        const existingChat = prevChatsById.get(incomingChat.id);
        if (
          existingChat &&
          (reactionsDuringRefresh.has(incomingChat.id) ||
            (accountId && incomingChat.accountId !== accountId))
        ) {
          incomingChat.unreadReactions = existingChat.unreadReactions ?? 0;
        }
        if (existingChat && sameChat(existingChat, incomingChat)) {
          next.chats[i] = existingChat;
        } else {
          chatsChanged = true;
        }
        if (!chatsChanged && snapshot.chats[i] !== next.chats[i]) {
          chatsChanged = true;
        }
      }
      const orderChanged =
        snapshot.chats.length !== next.chats.length ||
        next.chats.some((c, i) => snapshot.chats[i]?.id !== c.id);
      const snapshotChanged =
        !initialized ||
        chatsChanged ||
        lostSelection ||
        JSON.stringify(snapshot.accounts) !== JSON.stringify(next.accounts) ||
        JSON.stringify(snapshot.folders) !== JSON.stringify(next.folders) ||
        JSON.stringify(snapshot.settings) !== JSON.stringify(next.settings);
      if (initialized && orderChanged) captureSidebarFlip();
      const recoveredAccountIds = new Set<string>();
      for (const nextAcc of next.accounts) {
        const prevAcc = snapshot.accounts.find((a) => a.id === nextAcc.id);
        if ((!prevAcc || prevAcc.error) && !nextAcc.error) {
          recoveredAccountIds.add(nextAcc.id);
        }
      }
      snapshot = next;
      if (recoveredAccountIds.size > 0) {
        for (const img of root.querySelectorAll<HTMLImageElement>(
          "img.telegram-avatar-image[hidden]",
        )) {
          const src = img.getAttribute("src");
          if (!src) continue;
          const matches = [...recoveredAccountIds].some((id) =>
            src.includes("/api/accounts/" + encodeURIComponent(id) + "/"),
          );
          if (!matches) continue;
          img.hidden = false;
          img.removeAttribute("src");
          img.setAttribute("src", src);
        }
      }
      for (const nextChat of next.chats) {
        if (nextChat.id === history.id || !history.hasCached(nextChat.id)) continue;
        const prevChat = prevChatsById.get(nextChat.id);
        const headMoved =
          (Boolean(nextChat.lastMessage?.id) &&
            !nextChat.lastMessage?.delivery &&
            nextChat.lastMessage?.id !== prevChat?.lastMessage?.id) ||
          (!nextChat.lastMessage?.id && (nextChat.timestamp ?? 0) > (prevChat?.timestamp ?? 0)) ||
          (nextChat.unread ?? 0) > (prevChat?.unread ?? 0);
        if (headMoved) {
          history.invalidate(nextChat.id);
        }
      }
      {
        const themeColor = next.settings.theme === "light" ? "#f5f6f8" : "#111317";
        const meta =
          document.querySelector<HTMLMetaElement>('meta[name="theme-color"]:not([media])') ??
          (() => {
            const el = document.createElement("meta");
            el.name = "theme-color";
            document.head.appendChild(el);
            return el;
          })();
        if (meta.content !== themeColor) meta.content = themeColor;
        const androidBridge = (
          window as unknown as { DerpAndroid?: { setTheme?: (isLight: boolean) => void } }
        ).DerpAndroid;
        androidBridge?.setTheme?.(next.settings.theme === "light");
      }
      for (const acc of next.accounts) {
        if (acc.source === "Rocket.Chat" && !acc.error) loadRocketCustomEmojis(acc.id);
      }
      if (!initialized) restoreChat();
      if (!pendingSendsRestored) restorePendingSends();
      updateTab(next.chats);
      telegramManagement.notify();
      initialized = true;
      if (account && next.accounts.length > 0 && !next.accounts.some((a) => a.id === account)) {
        account = "";
        persistViewState();
      }
      const awaitingNativeRail =
        railAccount() !== nativeRail.account &&
        next.accounts.some((a) => a.id === railAccount() && a.source === "Telegram");
      if (awaitingNativeRail) void loadNativeRail();
      if (
        folder &&
        next.accounts.length > 0 &&
        !awaitingNativeRail &&
        !railFolders().some((f) => f.id === folder)
      ) {
        folder = "";
        persistViewState();
      }
      if (lostSelection) {
        if (history.id) sends.clearChatQueue(history.id);
        queueRevision++;
        topics.reset();
        void telegramDetails.appearance.select(undefined, draw);
        thread = "";
        panel = "";
      }
      if (snapshotChanged) draw();
      if (!signal.aborted && history.id && !topics.active) {
        const activeChat = selected();
        const headId = activeChat?.lastMessage?.id ?? "";
        if (
          activeChat &&
          headId &&
          !history.anchor &&
          !history.loading &&
          isTimelineBehindChatHead(activeChat, history.messages) &&
          lastHeadSelfHeal.get(activeChat.id) !== headId
        ) {
          lastHeadSelfHeal.set(activeChat.id, headId);
          history.invalidate(activeChat.id);
          void history.reload();
        }
      }
      if (!signal.aborted && history.id && !topics.active && isUserActivelyViewing()) {
        const activeChat = selected();
        if (
          activeChat &&
          panel === "thread" &&
          thread &&
          activeChat.unreadThreads?.includes(thread)
        ) {
          markThreadReadIfFocused(activeChat.id, thread);
        }
        if (
          nearEnd &&
          activeChat &&
          (activeChat.unread ||
            activeChat.unreadMark ||
            activeChat.unreadReactions ||
            activeChat.unreadMentions ||
            activeChat.userMentions ||
            activeChat.groupMentions) &&
          !readRequests.waiting
        ) {
          markVisibleHistoryRead();
        }
      }
    } catch (e) {
      if (version === revision && !signal.aborted) {
        if (isTransientError(e)) {
          clearTimeout(retrySnapshot);
          const delay = refreshBackoff;
          refreshBackoff = Math.min(refreshBackoff * 2, 15_000);
          retrySnapshot = setTimeout(() => void refresh(accountId), delay);
        }
        report(e);
      }
    }
  }
  function refresh(accountId?: string): Promise<void> {
    if (signal.aborted) return Promise.resolve();
    if (activeRefresh) {
      if (accountId) queuedRefreshAccounts.add(accountId);
      else queuedRefreshAll = true;
      if (!trailingRefreshPromise) {
        trailingRefreshPromise = new Promise<void>((resolve) => {
          resolveTrailingRefresh = resolve;
        });
      }
      return trailingRefreshPromise;
    }
    let run!: Promise<void>;
    run = (async () => {
      let currentAccountId: string | undefined = accountId;
      let currentResolve: (() => void) | null = null;
      try {
        while (!signal.aborted) {
          try {
            await runRefreshOnce(currentAccountId);
          } finally {
            if (currentResolve) {
              const done = currentResolve;
              currentResolve = null;
              done();
            }
          }
          if (!signal.aborted && (queuedRefreshAll || queuedRefreshAccounts.size > 0)) {
            currentAccountId =
              !queuedRefreshAll && queuedRefreshAccounts.size === 1
                ? queuedRefreshAccounts.values().next().value
                : undefined;
            queuedRefreshAll = false;
            queuedRefreshAccounts.clear();
            currentResolve = resolveTrailingRefresh;
            trailingRefreshPromise = null;
            resolveTrailingRefresh = null;
            continue;
          }
          break;
        }
      } finally {
        if (activeRefresh === run) activeRefresh = null;
        if (resolveTrailingRefresh) {
          const done = resolveTrailingRefresh;
          trailingRefreshPromise = null;
          resolveTrailingRefresh = null;
          done();
        }
      }
    })();
    activeRefresh = run;
    return run;
  }
  let threadCursor: string | null = null,
    threadDepth = 1,
    loadedThread = "",
    threadLoading = false,
    threadError = "",
    threadRetryTimer: number | undefined;
  function applyThreadMessage(chatId: string, msg: Message) {
    if (msg.parent) {
      const cacheKey = JSON.stringify([chatId, msg.parent]);
      const cached = threadCache.get(cacheKey);
      if (cached) {
        threadCache.set(cacheKey, { ...cached, rows: mergeMessages([...cached.rows, msg]) });
      }
    }
    if (chatId !== history.id || !thread) return;
    if (msg.parent !== thread && msg.id !== thread) return;
    const prevCount = threadRows.length;
    const wasNew = !threadRows.some((m) => m.id === msg.id);
    threadRows = mergeMessages([...threadRows, msg]);
    rememberThreadCache(chatId, thread, threadRows, threadCursor);
    prewarmMessagesMedia([msg], true);
    if (panel === "thread" && wasNew && (threadNearEnd || prevCount === 0)) {
      threadNearEnd = true;
      scrollEnd(chatId, thread);
    }
  }
  async function loadThread(more = false, retryAttempt = 0) {
    const id = history.id,
      mid = thread,
      version = ++threadRevision;
    clearTimeout(threadRetryTimer);
    threadRetryTimer = undefined;
    if (!mid) return;
    const key = JSON.stringify([id, mid]);
    const sameThread = loadedThread === key;
    const cached = !more ? threadCache.get(key) : undefined;
    if (!sameThread) {
      loadedThread = key;
      threadRows = cached ? cached.rows : [];
      threadDepth = cached?.depth ?? 1;
      threadCursor = cached ? cached.cursor : null;
      if (cached?.rows.length) prewarmMessagesMedia(cached.rows, true);
    }
    const pages = more ? 1 : threadDepth;
    let cursor = more ? threadCursor : null;
    if (more && !cursor) return;
    const original =
      history.messages.find((m) => m.id === mid) ?? threadsList.find((m) => m.id === mid);
    const rows = more ? [...threadRows] : original ? [original] : [];
    const hadLoadedReplies =
      (sameThread || Boolean(cached?.rows.length)) && threadRows.length > 0 && !threadError;
    const silentRefresh = !more && hadLoadedReplies;
    if (!more && !threadRows.length && original) {
      threadRows = [original];
      prewarmMessagesMedia([original], true);
    }
    threadError = "";
    if (!silentRefresh) {
      threadLoading = true;
      draw();
    }
    const rowsAtRequest = new Set(threadRows);
    let scheduledRetry = false;
    try {
      for (let page = 0; page < pages; page++) {
        const query = new URLSearchParams({ count: "50" });
        if (cursor) query.set("cursor", cursor);
        const timeout =
          typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
            ? AbortSignal.timeout(15_000)
            : undefined;
        const result = await api<{ messages: Message[]; cursor?: string | null }>(
          chatPath(id, "/messages/" + encodeURIComponent(mid) + "/thread?" + query),
          "GET",
          undefined,
          timeout,
        );
        if (version !== threadRevision || mid !== thread || id !== history.id) return;
        rows.push(...result.messages);
        if (!result.cursor || result.cursor === cursor) {
          cursor = null;
          break;
        }
        cursor = result.cursor;
      }
      // Live replies and edits may arrive while the requested pages are in flight.
      const updates = threadRows.filter(
        (m) => !rowsAtRequest.has(m) || (!more && sameThread && m.mine && Date.now() - m.timestamp < 15_000),
      );
      const hadLastId = threadRows.at(-1)?.id;
      threadRows = mergeMessages([...rows, ...updates]);
      sends.reconcileWithHistory(id, threadRows);
      threadCursor = cursor;
      threadError = "";
      if (more) threadDepth++;
      rememberThreadCache(id, mid, threadRows, threadCursor);
      prewarmMessagesMedia(threadRows, true);
      requestAnimationFrame(() => markThreadReadIfFocused(id, mid));
      const hasNewTail = threadRows.at(-1)?.id !== hadLastId;
      if (!more && panel === "thread" && threadNearEnd && (hasNewTail || !sameThread)) {
        scrollEnd(id, mid);
      }
    } catch (e) {
      if (version === threadRevision && mid === thread && id === history.id) {
        if (isTransientError(e) && retryAttempt < 1) {
          scheduledRetry = true;
          threadRetryTimer = window.setTimeout(() => {
            if (
              !signal.aborted &&
              version === threadRevision &&
              mid === thread &&
              id === history.id
            ) {
              void loadThread(more, retryAttempt + 1);
            }
          }, 600);
        } else if (!silentRefresh) {
          threadError = e instanceof Error ? e.message : String(e);
          report(e);
        }
      }
    } finally {
      if (version === threadRevision && !scheduledRetry) {
        threadLoading = false;
        draw();
      }
    }
  }
  let loadedThreadsKey = "";
  async function loadThreads(more = false) {
    const id = history.id;
    if (!id) return;
    const cursor = more ? threadsCursor : null;
    if (more && !cursor) return;
    const version = ++threadsRevision;
    const nextKey = JSON.stringify([id, threadsFilter, threadsQuery.trim()]);
    const silentRefresh =
      !more && loadedThreadsKey === nextKey && threadsList.length > 0 && !threadsError;
    threadsError = "";
    if (!more && !silentRefresh) {
      loadedThreadsKey = nextKey;
      threadsList = [];
      threadsCursor = null;
      threadsLoading = true;
      draw();
    } else if (more) {
      threadsLoading = true;
      draw();
    }
    try {
      const apiType = threadsFilter === "mentions" ? "all" : threadsFilter;
      const query = new URLSearchParams({ count: "50", type: apiType });
      if (threadsQuery.trim()) query.set("q", threadsQuery.trim());
      if (cursor) query.set("cursor", cursor);
      const result = await api<{ messages: Message[]; cursor?: string | null }>(
        chatPath(id, "/threads?" + query),
      );
      if (version !== threadsRevision || id !== history.id) return;
      loadedThreadsKey = nextKey;
      const incoming = result.messages || [];
      threadsList = more
        ? [...new Map([...threadsList, ...incoming].map((m) => [m.id, m])).values()]
        : incoming;
      threadsCursor = result.cursor ?? null;
      threadsError = "";
    } catch (e) {
      if (version === threadsRevision && id === history.id && !silentRefresh) {
        threadsError = e instanceof Error ? e.message : String(e);
        report(e);
      }
    } finally {
      if (version === threadsRevision) {
        threadsLoading = false;
        draw();
      }
    }
  }
  const scheduleSync = createSyncScheduler(
    signal,
    () => history.id,
    (accountId) => {
      void refresh(accountId).then(() => {
        if (
          !accountId ||
          snapshot.accounts.find((a) => a.id === accountId)?.source === "Telegram"
        ) {
          return loadNativeRail();
        }
      });
    },
    () => {
      void history.reload();
      if (topics.active) void topics.select(topics.active);
      if (panel === "thread") void loadThread();
      if (panel === "threads") void loadThreads(false);
    },
  );
  function resyncAuxiliary() {
    pinReads.invalidate();
    if (history.id) loadPins(history.id);
    queueReads.invalidate();
    drafts.reads.invalidate();
    telegramDetails.appearance.reads.invalidate();
    topics.firstPage.invalidate();
    if (!history.id) return;
    void loadQueue();
    if (!composerDraftsReady) loadDrafts(history.id);
  }
  function handleStreamReady() {
    expressions.invalidate();
    const wasLive = live;
    const hadError = Boolean(error);
    live = true;
    refreshBackoff = 1000;
    clearTransientError();
    if (!configLoaded) void loadConfig();
    for (const id of [...retryOnReconnect]) deliverLocal(id);
    void drafts.retryPendingClears().then(() => {
      if (!signal.aborted && history.id && !composerDraftsReady) loadDrafts(history.id);
    });
    history.invalidate();
    resyncAuxiliary();
    if (panel === "threads") void loadThreads(false);
    if (panel === "thread" && thread && threadError) void loadThread(false, 0);
    scheduleSync(true, history.id);
    if (wasLive && hadError) draw();
  }
  function handleStreamDisconnected() {
    const wasLive = live;
    const hadError = Boolean(error);
    live = false;
    clearTransientError();
    if (!wasLive && hadError) draw();
  }
  function handleStreamMalformed() {
    history.invalidate();
    scheduleSync(true, history.id);
  }
  function handleStreamChange(change: StreamChange) {
    if (change.kind === "dialog-reactions") {
      const { chatId, unreadReactions } = change;
      if (!chatId || unreadReactions === undefined) return;
      const chat = snapshot.chats.find((c) => c.id === chatId);
      if (!chat) return;
      if (activeRefresh) reactionsDuringRefresh.add(chatId);
      if (unreadReactions === (chat.unreadReactions ?? 0)) return;
      if (unreadReactions > 0) {
        chatUnreadRevision.set(chatId, (chatUnreadRevision.get(chatId) ?? 0) + 1);
      }
      snapshot.chats = snapshot.chats.map((c) => (c === chat ? { ...c, unreadReactions } : c));
      updateTab(snapshot.chats);
      draw();
      if (unreadReactions && history.id === chatId) markVisibleHistoryRead();
      return;
    }
    if (change.kind === "upload-progress") {
      const raw =
        typeof change.progress === "number" && Number.isFinite(change.progress)
          ? change.progress
          : 0;
      if (
        change.uploadId &&
        mediaUploads.progress(change.uploadId, raw, change.stage === "sending")
      ) {
        draw();
        return;
      }
      if (transfer && change.uploadId && transfer.uploadId === change.uploadId) {
        transfer.remoteStarted = true;
        if (raw < 0) {
          transfer.indeterminate = true;
          transfer.percent = 0;
          transfer.label = "Uploading…";
        } else if (change.stage === "sending" || raw >= 1) {
          transfer.indeterminate = false;
          transfer.percent = 99;
          transfer.label = "Sending…";
        } else {
          transfer.indeterminate = false;
          transfer.percent = Math.min(99, Math.max(5, Math.round(5 + raw * 94)));
          transfer.label = "";
        }
      } else return;
      draw();
      return;
    }
    if (change.kind === "pins") {
      if (change.chatId) {
        pinReads.invalidate(change.chatId);
        if (change.chatId === history.id) loadPins(history.id);
      }
      return;
    }
    if (change.kind === "activity" && change.chatId) {
      activity.receive({
        chatId: change.chatId,
        senderId: change.senderId,
        name: change.name ?? "",
        activities: [...(change.activities ?? [])],
        threadId: change.threadId,
      });
      return;
    }
    if (change.kind === "message-live" && change.chatId && change.message) {
      const liveMatch = sends.onMessageLive(change.chatId, change.message as Message);
      const incoming = liveMatch.message;
      const matchedRequestId = liveMatch.matchedRequestId;
      if (matchedRequestId) {
        removePendingSend(matchedRequestId);
        clearLocalRetryTimer(matchedRequestId);
        retryOnReconnect.delete(matchedRequestId);
        queueReads.invalidate(change.chatId);
        scheduleQueueReconcile();
      }
      const isExisting =
        Boolean(change.isUpdate) ||
        history.messages.some((m) => m.chatId === change.chatId && m.id === incoming.id) ||
        threadRows.some((m) => m.chatId === change.chatId && m.id === incoming.id);
      const isWindowFocused = () => isUserActivelyViewing();
      const chat = snapshot.chats.find((c) => c.id === change.chatId);
      const threadOnly = isRocketThreadOnly(chat, incoming);
      if (!threadOnly) {
        history.applyDelivered(change.chatId, incoming, matchedRequestId);
      }
      if (!isExisting && chat?.source === "Rocket.Chat" && incoming.parent) {
        history.bumpThreadCount(change.chatId, incoming.parent, incoming.timestamp);
      }
      applyThreadMessage(change.chatId, incoming);
      const viewingThread =
        Boolean(incoming.parent) &&
        panel === "thread" &&
        thread === incoming.parent &&
        history.id === change.chatId &&
        isWindowFocused();
      const isRemoved = incoming.kind === "removed" || incoming.raw?.t === "rm";
      if (isExisting) {
        if (chat) {
          if (chat.lastMessage && String(chat.lastMessage.id) === String(incoming.id)) {
            chat.lastMessage = {
              ...chat.lastMessage,
              raw:
                typeof incoming.raw?.unread === "boolean"
                  ? { unread: incoming.raw.unread }
                  : undefined,
            };
          }
          if (isRemoved) {
            const isLast = chat.lastMessage && String(chat.lastMessage.id) === String(incoming.id);
            if (isLast && (chat.unread || 0) <= 1 && !chat.unreadThreads?.length) {
              chat.unread = 0;
              chat.unreadMark = false;
              chat.unreadMentions = 0;
              chat.userMentions = 0;
              chat.groupMentions = 0;
              bumpChatUnreadRevision(change.chatId);
              updateTab(snapshot.chats);
            } else if ((chat.unread || 0) > 1) {
              chat.unread = Math.max(0, chat.unread - 1);
              bumpChatUnreadRevision(change.chatId);
              updateTab(snapshot.chats);
            }
          }
          updateChatLastMessageSummary(change.chatId, incoming);
        }
        draw();
      } else if (chat && !isRemoved) {
        const preview =
          messagePreview(incoming) || incoming.text || incoming.fileName || incoming.kind || "";
        const activelyViewing =
          history.id === change.chatId &&
          isWindowFocused() &&
          nearEnd &&
          !topics.active &&
          !manuallyUnreadChats.has(change.chatId);
        if (!incoming.mine) {
          if (chat.source === "Rocket.Chat" && incoming.parent) {
            if (change.threadRelevant !== false) {
              lastReadThreads.delete(`${change.chatId}:${incoming.parent}`);
              const existing = chat.unreadThreads ?? [];
              if (!existing.includes(incoming.parent)) {
                chat.unreadThreads = [...existing, incoming.parent];
                bumpChatUnreadRevision(change.chatId);
              }
            }
          }
          if (!threadOnly && !activelyViewing) {
            if (chat.source === "Rocket.Chat" && chat.type !== "Direct message") {
              chat.unreadMark = true;
            } else {
              chat.unread = (chat.unread || 0) + 1;
            }
            bumpChatUnreadRevision(change.chatId);
          }
        }
        if (!(threadOnly && change.threadRelevant === false)) {
          promoteChatToTop(
            change.chatId,
            threadOnly ? undefined : preview || undefined,
            threadOnly
              ? undefined
              : {
                  id: incoming.id,
                  mine: incoming.mine,
                  timestamp: incoming.timestamp,
                  raw:
                    typeof incoming.raw?.unread === "boolean"
                      ? { unread: incoming.raw.unread }
                      : undefined,
                },
            incoming.timestamp,
          );
        }
        updateTab(snapshot.chats);
        draw();
      }
      if (
        !isExisting &&
        !isRemoved &&
        history.id === change.chatId &&
        !incoming.mine &&
        isWindowFocused()
      ) {
        if (viewingThread && chat?.source === "Rocket.Chat" && incoming.parent) {
          const chatId = change.chatId,
            parent = incoming.parent;
          requestAnimationFrame(() => markThreadReadIfFocused(chatId, parent, true));
        } else if (
          !threadOnly &&
          nearEnd &&
          !topics.active &&
          !manuallyUnreadChats.has(change.chatId)
        ) {
          lastReadHead.set(change.chatId, { headId: incoming.id, at: Date.now() });
          markVisibleHistoryRead(true);
        }
      }
      return;
    }
    if (change.kind === "message-delivered" && change.chatId && change.message) {
      const delivered = sends.onMessageDelivered(
        change.chatId,
        change.message as Message,
        change.requestId,
      );
      const resolvedReqId = change.requestId || sends.requestIdForConfirmed(delivered.id, delivered.chatId);
      if (resolvedReqId) {
        removePendingSend(resolvedReqId);
        clearLocalRetryTimer(resolvedReqId);
        retryOnReconnect.delete(resolvedReqId);
      }
      const liveChat = snapshot.chats.find((c) => c.id === change.chatId);
      const isRocketThread = isRocketThreadOnly(liveChat, delivered);
      if (liveChat) {
        const deliveredPreview =
          messagePreview(delivered) || delivered.text || delivered.fileName || delivered.kind || "";
        promoteChatToTop(
          change.chatId,
          isRocketThread ? undefined : deliveredPreview || undefined,
          isRocketThread
            ? undefined
            : {
                id: delivered.id,
                mine: delivered.mine,
                timestamp: delivered.timestamp,
                raw:
                  typeof delivered.raw?.unread === "boolean"
                    ? { unread: delivered.raw.unread }
                    : undefined,
              },
          delivered.timestamp,
        );
        draw();
      }
      queueReads.invalidate(change.chatId);
      if (!isRocketThread) {
        history.applyDelivered(change.chatId, delivered, resolvedReqId);
      }
      applyThreadMessage(change.chatId, delivered);
      scheduleQueueReconcile();
      return;
    }
    if (change.kind === "outbox" || change.kind === "drafts") {
      if (change.kind === "outbox") {
        const reqId = change.requestId;
        if (change.action === "enqueued" && reqId && sends.hasTrackedRequest(reqId)) {
          return;
        }
        if (
          change.action === "delivered" &&
          change.pendingCount === 0 &&
          reqId &&
          sends.hasDelivered(reqId) &&
          !sends.hasAnyPending(change.chatId)
        ) {
          if (change.chatId) {
            queueReads.invalidate(change.chatId);
            if (change.chatId === history.id) {
              void queueReads.read(change.chatId, () => Promise.resolve([]));
            }
          }
          return;
        }
        queueReads.invalidate(change.chatId);
        if (change.chatId && change.chatId === history.id) {
          scheduleLoadQueue(change.chatId);
        }
      } else {
        drafts.reads.invalidate(change.chatId);
        if (change.chatId === history.id && !composerDraftsReady) loadDrafts(history.id);
      }
      return;
    }
    if (
      change.kind === "messages" &&
      change.chatId &&
      ((change.requestId && sends.hasTrackedRequest(change.requestId)) ||
        (change.uploadId && mediaUploads.owns(change.chatId, change.uploadId)))
    ) {
      // Own sends are reconciled by the outbox or upload receipt, including thread destinations.
      if (topics.active && change.chatId === history.id) void topics.select(topics.active);
      if (panel === "threads" && change.chatId === history.id) void loadThreads(false);
      return;
    }
    if (change.kind === "messages" && change.chatId && change.isUpdate && change.message) {
      const row = change.message as Message;
      const cid = change.chatId;
      if (history.id === cid && history.messages.some((m) => m.id === row.id)) {
        history.applyDelivered(cid, row);
      } else {
        history.invalidate(cid);
      }
      applyThreadMessage(cid, row);
      if (history.id === cid && topics.active) void topics.select(topics.active);
      if (history.id === cid && panel === "threads") void loadThreads(false);
      draw();
      return;
    }
    if (change.kind === "messages" && change.chatId && change.deletedMessageIds?.length) {
      const tombstones = Array.isArray(change.deletedMessages)
        ? (change.deletedMessages as Message[])
        : undefined;
      history.markMessagesDeleted(change.chatId, change.deletedMessageIds, tombstones);
      markThreadRowsDeleted(change.chatId, change.deletedMessageIds, tombstones);
      liveChatUpdates.delete(change.chatId);
    }
    if (change.kind === "messages" && change.fromLive && !change.deletedMessageIds?.length) {
      // Live message payload was already applied via `message-live` — avoid nuking/reloading
      // the active chat history from the backend (which caused visible reload flicker).
      if (change.chatId === history.id) {
        if (topics.active) void topics.select(topics.active);
        if (panel === "threads") void loadThreads(false);
        if (!history.hasConfirmedHead) {
          history.invalidate(change.chatId);
          scheduleSync(false, change.chatId, change.accountId);
        }
      } else if (change.chatId && !history.hasCached(change.chatId)) {
        history.invalidate(change.chatId);
      }
      return;
    }
    if (change.chatId) {
      history.invalidate(change.chatId);
      topics.firstPage.invalidate(change.chatId);
      telegramDetails.appearance.reads.invalidate(change.chatId);
    }
    if (change.kind === "resync") {
      // Provider updates do not modify locally persisted drafts or queued sends.
      history.invalidate(undefined, change.accountId);
      if (change.accountId) {
        pinReads.invalidateAccount(change.accountId);
        topics.firstPage.invalidateAccount(change.accountId);
        telegramDetails.appearance.reads.invalidateAccount(change.accountId);
      }
      if (
        !change.accountId ||
        snapshot.accounts.find((a) => a.id === change.accountId)?.source === "Telegram"
      ) {
        nativeRail.invalidate(change.accountId);
      }
      if (selected()?.accountId === change.accountId) loadPins(history.id);
      scheduleSync(
        true,
        selected()?.accountId === change.accountId ? history.id : undefined,
        change.accountId,
      );
    } else scheduleSync(change.kind === "workspace", change.chatId, change.accountId);
  }
  let searchController: AbortController | undefined;
  function cancelSearch() {
    clearTimeout(searchTimer);
    searchRevision++;
    searchController?.abort();
    searchController = undefined;
    searchBusy = false;
  }
  async function find(more = false) {
    cancelSearch();
    const term = searchTerm.trim(),
      id = history.id,
      version = searchRevision;
    if (
      (!term &&
        !Object.entries(searchFilters).some(([key, value]) => key !== "accountId" && !!value)) ||
      !id
    ) {
      searchHits = [];
      searchCursor = searchWarnings = "";
      searchBusy = false;
      draw();
      return;
    }
    searchController = new AbortController();
    searchBusy = true;
    draw();
    try {
      const params = new URLSearchParams({ q: term, count: "50" });
      for (const [key, value] of Object.entries(searchFilters)) {
        if (!value || (key === "accountId" && !searchGlobal)) continue;
        if (key === "minDate" || key === "maxDate") {
          const d = new Date(value + (key === "minDate" ? "T00:00:00" : "T23:59:59"));
          if (Number.isFinite(+d)) params.set(key, String(Math.floor(+d / 1000)));
        } else params.set(key, value);
      }
      if (more && searchCursor) params.set("cursor", searchCursor);
      const r = await api<{
        messages: Message[];
        cursor?: string | null;
        errors?: { accountId: string; error: string }[];
      }>(
        searchGlobal ? "search?" + params : chatPath(id, "/search?" + params),
        "GET",
        undefined,
        searchController.signal,
      );
      if (version === searchRevision && id === history.id) {
        searchHits = more
          ? [
              ...new Map(
                [...searchHits, ...r.messages].map((m) => [JSON.stringify([m.chatId, m.id]), m]),
              ).values(),
            ]
          : r.messages;
        searchCursor = r.cursor || "";
        searchWarnings = (r.errors || [])
          .map(
            (e) =>
              (snapshot.accounts.find((a) => a.id === e.accountId)?.name || "Account") +
              ": " +
              e.error,
          )
          .join(" · ");
      }
    } catch (e) {
      if (version === searchRevision) report(e);
    } finally {
      if (version === searchRevision) {
        searchBusy = false;
        draw();
      }
    }
  }
  const timeline = (rows: Message[], scope: string) =>
    renderTimeline({
      rows: mediaUploads.expand(rows),
      scope,
      chat: selected(),
      allChats: snapshot.chats,
      pinnedMessages:
        selected()?.source === "Telegram" ? pinReads.peek(history.id)?.value : undefined,
      activeMenuId: menu,
      telegramMedia,
      renderKeyFor: (id) => {
        const fromSend = sends.renderKeyFor(id, history.id);
        return fromSend !== id ? fromSend : history.renderKeyFor(id);
      },
      expandedDeleted,
    });
  const typingText = (topic?: string) =>
    activity.status(history.id, topic || undefined, selected()?.type === "Direct message") || "";
  const composer = (scope: ComposerScope = "main") => {
    const key = draftKey(scope);
    const stagedFiles = files.get(key) ?? [];
    const stagedFileModes = new Map<File, StagedSendMode>(
      stagedFiles.map((f) => [f, effectiveFileMode(f)]),
    );
    const scopedEditing = composerState(scope).editing;
    const scopedReplying = composerState(scope).replying;
    const scopedEmoji = emoji && emojiScope === scope;
    const scopedCapture = capture?.scope === scope && capture.key === key ? capture : undefined;
    const voice =
      stagedFiles.length === 1 && mediaKinds.get(stagedFiles[0]!) === "voice"
        ? stagedFiles[0]
        : undefined;
    const edited = scopedEditing ? getMessage(scopedEditing) : undefined;
    const editingMedia = editingMediaFor(edited, selected());
    const editAlbum = edited?.groupedId ? albumForEdit(edited, scope) : [];
    return renderComposer({
      scope,
      draftKey: key,
      text: drafts.get(key) || "",
      panel: scope === "thread" ? "thread" : "",
      historyMessages: history.messages,
      hiddenKeyboard,
      replying: scopedReplying,
      replyPreview: scopedReplying ? messagePreview(getMessage(scopedReplying)) || "Reply" : "",
      editing: scopedEditing,
      editingMedia,
      editAlbum:
        editAlbum.length > 1
          ? editAlbum.map((part) => ({
              id: part.id,
              ...editingMediaFor(part, selected())!,
              selected: part.id === composerState(scope).mediaId,
            }))
          : undefined,
      emojiOpen: scopedEmoji,
      emojiView: scopedEmoji ? expressions.view() : false,
      stagedFiles,
      stagedFileModes,
      supportsMediaToggle: selected()?.source === "Telegram",
      uploadPercent: transfer?.key === key ? transfer.percent : undefined,
      uploadLabel: transfer?.key === key ? transfer.label : undefined,
      uploadIndeterminate: transfer?.key === key ? transfer.indeterminate : undefined,
      uploadingFiles: transfer?.key === key ? transfer.files : undefined,
      recordingActive: !!scopedCapture,
      recordingKind: scopedCapture?.kind,
      recordingStarted: scopedCapture?.started,
      recordingStopping: !!scopedCapture?.intent,
      voice,
      canDictate: desktopDictation && (!dictation || dictation.key === key),
      transcribing: dictation?.key === key,
      dictationError: voice && dictationErrors.get(voice),
      canRecordVideo: !systemRecorder && typeof MediaRecorder !== "undefined",
      mentionsView: mentions.view(key),
      mentionsListId: mentions.listId(key),
      mentionsSelectedId: mentions.selectedId(key),
      busy,
      readOnly: isSelectedReadOnly(),
      canRecord: !capture && (canRecordVoice() || systemRecorder),
    });
  };
  const sidebar = () => {
    const pendingPreviews = sends.sidebarPendingPreviews(
      (chatId, message) =>
        !message.parent || snapshot.chats.find((c) => c.id === chatId)?.source === "Telegram",
    );
    for (const [chatId, pending] of pendingPreviews) {
      if (!pending.text && pending.id.startsWith("upload:")) {
        pendingPreviews.set(chatId, {
          ...pending,
          text: messagePreview(pending, mediaUploads.expand([pending])),
        });
      }
    }
    if (
      transfer &&
      (!transfer.parent ||
        snapshot.chats.find((c) => c.id === transfer!.chatId)?.source === "Telegram")
    ) {
      pendingPreviews.set(transfer.chatId, {
        id: "upload:" + transfer.uploadId,
        chatId: transfer.chatId,
        author: "You",
        kind: "file",
        text: transfer.preview,
        timestamp: transfer.startedAt,
        mine: true,
        delivery: "sending",
      });
    }
    // Guarantee the active chat's sidebar row can NEVER disagree with the live timeline head:
    // both read the exact same last confirmed message and readOutboxMaxId.
    const activeMainHead =
      history.id && !history.anchor && !topics.active && history.messages.length > 0
        ? (() => {
            const activeChat = snapshot.chats.find((c) => c.id === history.id);
            for (let i = history.messages.length - 1; i >= 0; i--) {
              const m = history.messages[i]!;
              if (m.delivery || isSyntheticMessageId(m.id)) continue;
              if (isRocketThreadOnly(activeChat, m)) continue;
              return m;
            }
            return undefined;
          })()
        : undefined;
    const sidebarChats = activeMainHead
      ? snapshot.chats.map((c) =>
          c.id === history.id ? reconcileChatWithTimelineHead(c, activeMainHead) : c,
        )
      : snapshot.chats;
    const availableFolders = railFolders();
    const selectedFolder = availableFolders.find((f) => f.id === folder);
    const needle = query.trim().toLowerCase();
    const visibleCount = sidebarChats.filter(
      (c) =>
        (!account || c.accountId === account) &&
        (selectedFolder ? contains(selectedFolder, c) : !!c.archived === archive) &&
        (!unreadOnly || isChatUnread(c) || c.id === history.id) &&
        c.name.toLowerCase().includes(needle),
    ).length;
    const tgVisibleCount = sidebarChats.filter(
      (c) =>
        c.source === "Telegram" &&
        Boolean(c.archived) === tgArchive &&
        (!unreadOnly || isChatUnread(c) || c.id === history.id) &&
        (!needle ||
          c.name.toLowerCase().includes(needle) ||
          (c.summary ?? "").toLowerCase().includes(needle)),
    ).length;
    const rcVisibleCount = sidebarChats.filter(
      (c) =>
        c.source === "Rocket.Chat" &&
        Boolean(c.archived) === rcArchive &&
        (!unreadOnly || isChatUnread(c) || c.id === history.id) &&
        (!needle ||
          c.name.toLowerCase().includes(needle) ||
          (c.summary ?? "").toLowerCase().includes(needle)),
    ).length;
    const senders = Array.from(
      new Map(history.messages.filter((m) => m.senderId).map((m) => [m.senderId!, m.author])),
      ([id, author]) => ({ id, author }),
    );
    return renderSidebar({
      chats: sidebarChats,
      accounts: snapshot.accounts,
      availableFolders,
      selectedChat: selected(),
      activeChatId: history.id,
      accountFilter: account,
      folderFilter: folder,
      archiveView: archive,
      unreadOnly,
      query,
      initialized,
      pendingPreviews,
      splitRatio,
      splitDragging,
      splitSnapped,
      tgCollapsed,
      rcCollapsed,
      tgArchive,
      rcArchive,
      windowRange: inboxWindow.range(
        visibleCount,
        JSON.stringify([account, folder, archive, query, unreadOnly]),
      ),
      tgWindowRange: tgWindow.range(
        tgVisibleCount,
        JSON.stringify(["tg", tgArchive, query, unreadOnly]),
      ),
      rcWindowRange: rcWindow.range(
        rcVisibleCount,
        JSON.stringify(["rc", rcArchive, query, unreadOnly]),
      ),
      topicsEnabled: topics.enabled,
      topicsView: topics.enabled ? topics.view(selected()?.name || "Topics") : false,
      searchOpen,
      searchPanelView: searchOpen && (
        <WorkspaceSearchPanel
          data={{
            term: searchTerm,
            global: searchGlobal,
            filtersOpen,
            chatName: selected()?.name || "This chat",
            isTelegram: selected()?.source === "Telegram",
            accounts: snapshot.accounts.map((a) => ({ id: a.id, name: a.name })),
            senders,
            filters: {
              accountId: searchFilters.accountId,
              kind: searchFilters.kind,
              minDate: searchFilters.minDate,
              maxDate: searchFilters.maxDate,
              fromPeerId: searchFilters.fromPeerId,
            },
            busy: searchBusy,
            warnings: searchWarnings,
            hasCursor: Boolean(searchCursor),
            hits: buildSearchHits(searchHits, snapshot.chats, history.id, searchGlobal),
          }}
          actions={{
            Close: () => {
              closeSearch();
              draw();
            },
            ToggleFilters: () => {
              filtersOpen = !filtersOpen;
              dispatch(WorkspaceMessage.create.SetFiltersOpen({ open: filtersOpen }));
            },
            ToggleScope: () => {
              searchGlobal = !searchGlobal;
              void find();
              dispatch(WorkspaceMessage.create.SetSearchScope({ global: searchGlobal }));
            },
            UpdateTerm: ({ term }) => {
              searchTerm = term;
              cancelSearch();
              if (!term.trim()) {
                const hasFilter = Object.values(searchFilters).some(Boolean);
                if (hasFilter) {
                  void find();
                } else {
                  searchHits = [];
                  searchCursor = "";
                  searchWarnings = "";
                  searchBusy = false;
                }
                focus(".workspace-search input[name='term']");
              } else {
                searchTimer = window.setTimeout(() => void find(), 220);
              }
              dispatch(WorkspaceMessage.create.SetSearchTerm({ term }));
            },
            UpdateFilter: ({ key, value }) => {
              searchFilters[key] = value;
              void find();
              dispatch(WorkspaceMessage.create.SetSearchFilter({ key, value }));
            },
            Submit: () => {
              clearTimeout(searchTimer);
              void find();
              dispatch(WorkspaceMessage.create.Sync());
            },
            LoadMore: () => {
              void find(true);
              dispatch(WorkspaceMessage.create.Sync());
            },
            SelectResult: ({ chatId, messageId }) => {
              void doAction("search-result", JSON.stringify([chatId, messageId]), root).catch(
                report,
              );
              dispatch(WorkspaceMessage.create.Sync());
            },
          }}
        />
      ),
    });
  };
  let memberNames: string[] = [];
  let collection: Message[] = [];
  let loadingCollection = false;
  let collectionError = "";
  let collectionRevision = 0;
  let notificationLogEntries: NotificationLogEntry[] = [];
  let chatNotificationExplain: { chatId: string; summary: string } | undefined;
  async function loadNotificationLog() {
    try {
      const res = await api<{ entries?: NotificationLogEntry[] }>("notifications/log?limit=20");
      notificationLogEntries = Array.isArray(res.entries) ? res.entries : [];
      draw();
    } catch {}
  }
  async function loadChatNotificationExplain(chatId: string) {
    if (!chatId) return;
    try {
      const res = await api<{
        effective?: {
          mode?: string;
          muted?: boolean;
          exceptions?: NotificationExceptions;
          schedule?: { enabled?: boolean; kind?: string } | null;
          scheduleState?: { suppressed?: boolean; kind?: string };
          aiTriage?: string;
        };
        sources?: Record<string, string>;
      }>("notifications/explain?chatId=" + encodeURIComponent(chatId));
      if (!res.effective) return;
      const eff = res.effective;
      const parts: string[] = [];
      parts.push(
        eff.muted
          ? "Muted"
          : eff.mode === "none"
            ? "Off"
            : eff.mode === "mentions"
              ? "Mentions"
              : "All",
      );
      const ex: string[] = [];
      if (eff.exceptions?.directMentions) ex.push("@me");
      if (eff.exceptions?.threadRepliesParticipating) ex.push("my threads");
      if (eff.exceptions?.repliesToMe) ex.push("replies");
      if (eff.exceptions?.broadcastMentions) ex.push("@all/@here");
      if (ex.length) parts.push("allows " + ex.join(", "));
      if (eff.scheduleState?.suppressed) {
        parts.push(
          eff.scheduleState.kind === "active_hours" ? "outside work hours" : "quiet hours now",
        );
      } else if (eff.schedule?.enabled) {
        parts.push(eff.schedule.kind === "active_hours" ? "work hours" : "quiet hours");
      }
      if (eff.aiTriage && eff.aiTriage !== "off") parts.push("AI: " + eff.aiTriage);
      const srcSet = new Set(Object.values(res.sources || {}).filter((s) => s && s !== "default"));
      const folderSrc = [...srcSet].find((s) => s.startsWith("folder:"));
      if (folderSrc) parts.push("from " + folderSrc.replace(/^folder:/, "folder "));
      chatNotificationExplain = { chatId, summary: "Effective: " + parts.join(" · ") };
      if (!signal.aborted) draw();
    } catch {}
  }
  function renderNotifModal() {
    const modal = notifModal;
    if (!modal) return false;
    if (modal.scope === "global") {
      return (
        <dialog
          class="pref-dialog notif-modal-dialog notif-modal-fullscreen"
          aria-label="Notification settings"
        >
          <header class="notif-modal-header">
            <div class="notif-modal-titles">
              <h2>Notifications</h2>
              <p>{"Global defaults, schedule, AI triage & activity log"}</p>
            </div>
            {tool("x", "Close notifications", "notif-modal-close")}
          </header>
          <div class="notif-modal-body">
            {renderNotificationEditor({
              scope: "global",
              prefix: "global-notif",
              layout: "columns",
              showBaseControls: true,
              mode: snapshot.settings.notifications ?? "all",
              sound: snapshot.settings.sound ?? true,
              showPreviews: snapshot.settings.showPreviews ?? true,
              exceptions: snapshot.settings.notificationExceptions ?? null,
              schedule: snapshot.settings.notificationSchedule ?? null,
              aiConfig: snapshot.settings.aiTriage ?? null,
              logEntries: notificationLogEntries,
            })}
          </div>
        </dialog>
      );
    }
    if (modal.scope === "folder") {
      const folderObj = snapshot.folders.find((f) => f.id === modal.id);
      if (!folderObj) return false;
      const p = folderObj.notifications ?? null;
      return keyedContent(
        "notif-modal:folder:" + folderObj.id,
        <dialog
          class="pref-dialog notif-modal-dialog notif-modal-scoped"
          aria-label="Folder notification settings"
        >
          <header class="notif-modal-header">
            <div class="notif-modal-titles">
              <h2>{"Notifications · " + folderObj.name}</h2>
              <p>Applies to chats in this folder unless overridden per chat</p>
            </div>
            <div class="notif-modal-header-actions">
              {p && button("Reset to inherit", "notif-modal-clear", "", "notif-chip")}
              {tool("x", "Close notifications", "notif-modal-close")}
            </div>
          </header>
          <div class="notif-modal-body">
            {renderNotificationEditor({
              scope: "folder",
              prefix: "fmodal-notif",
              layout: "columns",
              showBaseControls: true,
              mode: p?.mode ?? null,
              muted: p?.muted ?? null,
              muteUntil: p?.muteUntil ?? null,
              sound: p?.sound ?? null,
              showPreviews: p?.showPreviews ?? null,
              exceptions: p?.exceptions ?? null,
              schedule: p?.schedule ?? null,
              aiTriageMode: p?.aiTriage ?? null,
              aiPrompt: p?.aiPrompt ?? null,
            })}
          </div>
        </dialog>,
      );
    }
    const chatObj = snapshot.chats.find((chat) => chat.id === modal.id);
    if (!chatObj) return false;
    return keyedContent(
      "notif-modal:chat:" + chatObj.id,
      <dialog
        class="pref-dialog notif-modal-dialog notif-modal-scoped"
        aria-label="Chat notification settings"
      >
        <header class="notif-modal-header">
          <div class="notif-modal-titles">
            <h2>{"Notifications · " + chatObj.name}</h2>
            <p>{chatObj.source + " · " + providerName(chatObj)}</p>
          </div>
          <div class="notif-modal-header-actions">
            {button("Reset overrides", "notif-modal-clear", "", "notif-chip")}
            {tool("x", "Close notifications", "notif-modal-close")}
          </div>
        </header>
        <div class="notif-modal-body">
          {renderNotificationEditor({
            scope: "chat",
            prefix: "chat-notif",
            layout: "columns",
            showBaseControls: true,
            summaryText:
              chatNotificationExplain?.chatId === chatObj.id
                ? chatNotificationExplain.summary
                : undefined,
            mode: chatObj.notifications ?? null,
            muted: chatObj.muted ?? null,
            muteUntil: chatObj.muteUntil ?? null,
            sound: chatObj.sound ?? null,
            showPreviews: chatObj.showPreviews ?? null,
            exceptions: chatObj.notificationExceptions ?? null,
            schedule: chatObj.notificationSchedule ?? null,
            aiTriageMode: chatObj.aiTriage ?? null,
            aiPrompt: chatObj.aiPrompt ?? null,
          })}
        </div>
      </dialog>,
    );
  }
  function renderPanel(c?: Chat) {
    if (panel === "settings") {
      if (folders.active() || creatingRoom) return false;
      const rocketRoomAccount = snapshot.accounts.find(
        (a) => a.source === "Rocket.Chat" && (!account || a.id === account),
      );
      return (
        <SettingsDialog
          data={{
            darkTheme: snapshot.settings.theme === "dark",
            compactDensity: snapshot.settings.density === "compact",
            notifications: snapshot.settings.notifications ?? "all",
            sound: snapshot.settings.sound ?? true,
            showPreviews: snapshot.settings.showPreviews ?? true,
            rocketRoomAccountId: rocketRoomAccount?.id || "",
          }}
          actions={{
            Close: () => {
              closePanel();
              dispatch(WorkspaceMessage.create.SetPanel({ panel: "" }));
            },
            ToggleTheme: () => {
              void doAction("setting", "theme", root).catch(report);
              dispatch(WorkspaceMessage.create.Sync());
            },
            ToggleDensity: () => {
              void doAction("setting", "density", root).catch(report);
              dispatch(WorkspaceMessage.create.Sync());
            },
            SetNotifications: ({ mode }) => {
              void run(async () => {
                snapshot.settings = await api<Settings>("settings", "PATCH", {
                  notifications: mode,
                });
                draw();
              });
              dispatch(WorkspaceMessage.create.Sync());
            },
            ToggleSound: () => {
              void run(async () => {
                snapshot.settings = await api<Settings>("settings", "PATCH", {
                  sound: !(snapshot.settings.sound ?? true),
                });
                draw();
              });
              dispatch(WorkspaceMessage.create.Sync());
            },
            ToggleShowPreviews: () => {
              void run(async () => {
                snapshot.settings = await api<Settings>("settings", "PATCH", {
                  showPreviews: !(snapshot.settings.showPreviews ?? true),
                });
                draw();
              });
              dispatch(WorkspaceMessage.create.Sync());
            },
            OpenAccounts: () => {
              openPanel("accounts");
              dispatch(WorkspaceMessage.create.SetPanel({ panel: "accounts" }));
            },
            CreateRoom: ({ accountId }) => {
              panel = "";
              error = "";
              creatingRoom = accountId;
              draw();
              dispatch(WorkspaceMessage.create.SetCreatingRoom({ accountId }));
            },
            OpenFolders: () => {
              void doAction("folder-manager", "", root).catch(report);
              dispatch(WorkspaceMessage.create.Sync());
            },
          }}
        />
      );
    }
    const chatNotifSummary = c
      ? summarizePolicy({
          exceptions: c.notificationExceptions ?? null,
          schedule: c.notificationSchedule ?? null,
          aiTriage: c.aiTriage ?? null,
          aiPrompt: c.aiPrompt ?? null,
        })
      : undefined;
    const chatAccountUrl = accountUrlFor(c);
    return renderInspectorPanel({
      panel,
      chat: c,
      accountUrl: chatAccountUrl,
      copiedChatLinkId,
      threadId: panel === "thread" ? thread : "",
      threadShareUrl:
        panel === "thread" && c && thread
          ? buildRocketLink(chatAccountUrl, c, { threadId: thread })
          : undefined,
      threadLinkCopied: Boolean(thread && copiedThreadLinkId === thread),
      globalNotificationsView:
        panel === "notifications" &&
        renderNotificationEditor({
          scope: "global",
          prefix: "global-notif",
          exceptions: snapshot.settings.notificationExceptions ?? null,
          schedule: snapshot.settings.notificationSchedule ?? null,
          aiConfig: snapshot.settings.aiTriage ?? null,
          logEntries: notificationLogEntries,
        }),
      chatNotificationsSummary: chatNotifSummary,
      chatAdvancedNotificationsView:
        panel === "chat-notifications" &&
        c &&
        renderNotificationEditor({
          scope: "chat",
          prefix: "chat-notif",
          summaryText:
            chatNotificationExplain?.chatId === c.id ? chatNotificationExplain.summary : undefined,
          exceptions: c.notificationExceptions ?? null,
          schedule: c.notificationSchedule ?? null,
          aiTriageMode: c.aiTriage ?? null,
          aiPrompt: c.aiPrompt ?? null,
        }),
      chatNotificationsView: panel === "details" && c && (
        <ChatNotificationsCard
          data={{
            muted: Boolean(c.muted),
            muteUntil: c.muteUntil ?? null,
            untilLabel: formatMuteUntil(c.muteUntil ?? null),
            mode: c.notifications ?? "",
            previews: c.showPreviews === undefined ? "" : c.showPreviews ? "on" : "off",
            advancedChatId: c.id,
            ...(chatNotifSummary ? { advancedSummary: chatNotifSummary } : {}),
          }}
          actions={{
            SetMode: ({ mode }) => {
              void run(async () => {
                await api(chatPath(c.id), "PATCH", { notifications: mode || null });
                await refresh();
              });
              dispatch(WorkspaceMessage.create.Sync());
            },
            Snooze: ({ durationMs }) => {
              void run(async () => {
                const body =
                  durationMs === null
                    ? { muted: false, muteUntil: null }
                    : durationMs < 0
                      ? { muted: true, muteUntil: null }
                      : { muteUntil: Date.now() + durationMs };
                await api(chatPath(c.id), "PATCH", body);
                await refresh();
              });
              dispatch(WorkspaceMessage.create.Sync());
            },
            SetPreviews: ({ value }) => {
              void run(async () => {
                await api(chatPath(c.id), "PATCH", {
                  showPreviews: value === "" ? null : value === "on",
                });
                await refresh();
              });
              dispatch(WorkspaceMessage.create.Sync());
            },
          }}
        />
      ),
      telegramDetailsTitle: telegramDetails.title,
      telegramDetailsView: panel === "telegram-details" ? telegramDetails.view() : false,
      threadTypingStatus: panel === "thread" ? typingText(thread) : "",
      historyMessages: history.messages,
      memberNames,
      collection,
      loadingCollection,
      collectionError,
      threadCursor,
      threadLoading,
      threadError,
      threadBackToList,
      threadsList,
      threadsFilter,
      threadsQuery,
      threadsLoading,
      threadsError,
      threadsCursor,
      collectionTimeline:
        panel === "pinned" || panel === "starred" ? timeline(collection, "thread") : [],
      threadTimeline:
        panel === "thread"
          ? timeline(
              sends.composeTimeline(
                history.id,
                threadRows,
                (m) => m.parent === thread || m.id === thread,
              ),
              "thread",
            )
          : [],
      threadComposer: panel === "thread" ? composer("thread") : false,
    });
  }
  function pinnedBar(rows: Message[]) {
    const pins = topics.active
      ? rows.filter((message) => message.pinned)
      : (pinReads.peek(history.id)?.value ??
        pinCache.peek(history.id)?.messages ??
        rows.filter((message) => message.pinned));
    if (!pins.length) return;
    return (
      <PinnedBar
        data={{
          pins: pins.map((m) => ({ id: m.id, summary: messagePreview(m) || m.fileName || m.kind })),
          activeId: activePin,
        }}
        actions={{
          Jump: ({ messageId }) => {
            void doAction("jump-quote", messageId, root).catch(report);
            dispatch(WorkspaceMessage.create.Sync());
          },
          Select: ({ messageId }) => {
            activePin = messageId;
            dispatch(WorkspaceMessage.create.SetActivePin({ messageId }));
          },
        }}
      />
    );
  }

  // Project the independent chat, media and overlay controllers once per publication.
  const projectLayout = () => {
    const theme = snapshot.settings.theme;
    const deletion =
      confirmDelete && selected()?.deletion?.[getMessage(confirmDelete)?.mine ? "own" : "incoming"];
    if (initialized && !snapshot.accounts.length) {
      return {
        theme,
        className: "preferences-theme workspace live-app onboarding",
        onboarding: (
          <section class="sign-in">
            {initialized && !login && <h1>Sign in</h1>}
            {initialized &&
              loginView(login, [], busy, {
                state: authState,
                qrImage,
                error: authError,
                ...config,
              })}
            {error && <p role="alert">{error}</p>}
          </section>
        ),
      };
    }
    const menuChat = roomMenu && snapshot.chats.find((chat) => chat.id === roomMenu);
    const c = selected(),
      img = image ? getMessage(image) : undefined;
    return {
      theme,
      density: snapshot.settings.density,
      className:
        "preferences-theme workspace live-app" +
        (list || searchOpen ? " list-open" : "") +
        (panel && panel !== "accounts" && panel !== "settings" ? " inspector-open" : "") +
        (searchOpen ? " searching" : ""),
      sidebar: sidebar(),
      player: telegramMedia.player,
      header: {
        data: {
          hasChat: Boolean(c),
          chatName: c?.name || "",
          chatAvatar: c?.avatar || "",
          source: c ? c.source : "",
          subtitle: c ? providerName(c) : "",
          typingStatus: c ? typingText(topics.active) : "",
          isForum: c?.type === "Forum",
          topicsEnabled: topics.enabled,
          topicTitle: topics.items.find((t) => String(t.id) === topics.active)?.title || "",
          threadsOpen: panel === "threads",
          unreadThreadsCount: c?.unreadThreads?.length ?? 0,
          searchOpen,
          detailsOpen: panel === "details",
        } as const,
        actions: {
          OpenList: () => {
            showDialogs();
            dispatch(WorkspaceMessage.create.SetListOpen({ open: list }));
          },
          OpenTopics: () => {
            void doAction("topics-open", "", root).catch(report);
            dispatch(WorkspaceMessage.create.Sync());
          },
          OpenThreads: () => {
            if (panel === "threads") closePanel(true);
            else openPanel("threads");
            dispatch(WorkspaceMessage.create.SetPanel({ panel }));
          },
          ToggleSearch: () => {
            void doAction("search", "", root).catch(report);
            dispatch(WorkspaceMessage.create.Sync());
          },
          OpenDetails: () => {
            if (panel === "details") closePanel(true);
            else openPanel("details");
            dispatch(WorkspaceMessage.create.SetPanel({ panel }));
          },
        },
      },
      conversation: (
        <>
          {c?.source === "Telegram" && pinnedBar(topics.active ? topics.rows : history.messages)}
          <ConnectionBanner data={{ live, initialized }} />
          {c ? (
            keyedContent(
              c.id,
              <div
                class="timeline"
                style={c.source === "Telegram" ? telegramDetails.appearance.style(snapshot.settings.theme === "dark") : ""}
                aria-busy={String(history.showLoading)}
                data-read-chat={history.hasConfirmedHead && !topics.active ? c.id : ""}
                data-read-head={history.hasConfirmedHead ? history.messages.at(-1)?.id || "" : ""}
                tabindex={-1}
              >
                {(topics.active ? topics.cursor : history.cursor) && (
                  <button
                    type="button"
                    data-action={topics.active ? "topic-older" : "older"}
                    data-value=""
                    class="load-earlier"
                  >
                    {history.loading ? "Loading…" : "Earlier messages"}
                  </button>
                )}
                {history.error && (
                  <p class="empty" role="alert">
                    {history.error}
                    {!history.messages.length && " "}
                    {!history.messages.length && button("Retry", "retry-history")}
                  </p>
                )}
                {!history.messages.length &&
                  !history.error &&
                  history.showLoading &&
                  !displayedQueue().length && <p class="empty">{"Loading messages…"}</p>}
                {!history.messages.length &&
                  !history.error &&
                  !history.loading &&
                  !displayedQueue().length && (
                    <p class="empty">
                      {c.type === "Bot" ? button("Start bot", "bot-start") : "No messages yet"}
                    </p>
                  )}
                {timeline(
                  topics.active
                    ? sends.composeTimeline(
                        history.id,
                        topics.rows,
                        (m) => m.parent === topics.active,
                      )
                    : sends.composeTimeline(
                        history.id,
                        history.messages,
                        (m) => c.source === "Telegram" || !m.parent || Boolean(m.raw?.tshow),
                      ),
                  "chat",
                )}
                {history.anchor && history.newerError && (
                  <p class="empty" role="alert">
                    {history.newerError} {button("Retry", "retry-newer")}
                  </p>
                )}
              </div>,
            )
          ) : (
            <div class="workspace-empty">{initialized && <p>Select a chat</p>}</div>
          )}
          {c && (
            <div class="history-controls">
              {c.source === "Telegram" && notifications.view(c, live)}
              {tool(
                "arrow-up",
                "Jump to present",
                "latest",
                "",
                history.anchor ? "jump-latest anchored" : "jump-latest",
              )}
            </div>
          )}
          {c && composer("main")}
        </>
      ),
      overlays: (
        <>
          {menuChat && (
            <RoomContextMenu
              data={{
                chatId: menuChat.id,
                name: menuChat.name,
                unread: Boolean(
                  menuChat.unread || menuChat.unreadMark || menuChat.unreadThreads?.length,
                ),
                canCopyLink: Boolean(chatShareLink(menuChat, accountUrlFor(menuChat))),
                canPin: menuChat.source === "Telegram",
                pinned: Boolean(menuChat.pinned),
                muted: Boolean(menuChat.muted),
                archived: Boolean(menuChat.archived),
              }}
              actions={{
                MarkRead: ({ chatId }) => {
                  void doAction("read", chatId, root).catch(report);
                  dispatch(WorkspaceMessage.create.SetRoomMenu({ chatId: "" }));
                },
                MarkUnread: ({ chatId }) => {
                  void doAction("unread", chatId, root).catch(report);
                  dispatch(WorkspaceMessage.create.SetRoomMenu({ chatId: "" }));
                },
                CopyLink: ({ chatId }) => {
                  void doAction("copy-chat-link", chatId, root).catch(report);
                  dispatch(WorkspaceMessage.create.SetRoomMenu({ chatId: "" }));
                },
                TogglePinned: () => {
                  void doAction("chat-setting", "pinned", root).catch(report);
                  dispatch(WorkspaceMessage.create.SetRoomMenu({ chatId: "" }));
                },
                ToggleMuted: () => {
                  void doAction("chat-setting", "muted", root).catch(report);
                  dispatch(WorkspaceMessage.create.SetRoomMenu({ chatId: "" }));
                },
                ToggleArchived: () => {
                  void doAction("chat-setting", "archived", root).catch(report);
                  dispatch(WorkspaceMessage.create.SetRoomMenu({ chatId: "" }));
                },
              }}
            />
          )}
          {folderMenu !== null &&
            (() => {
              const wsFolder = folderMenu
                ? snapshot.folders.find((f) => f.id === folderMenu)
                : undefined;
              const anyFolder = folderMenu
                ? railFolders().find((f) => f.id === folderMenu)
                : undefined;
              return keyedContent(
                "folder-menu:" + folderMenu,
                <div
                  class="actions menu live-message-menu"
                  role="menu"
                  aria-label={anyFolder?.name || "All chats"}
                >
                  {wsFolder ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-action="open-folder-notifications"
                      data-value={wsFolder.id}
                    >
                      {"Notifications…"}
                    </button>
                  ) : (
                    <button type="button" role="menuitem" data-action="open-global-notifications">
                      {"Global notifications…"}
                    </button>
                  )}
                  {wsFolder ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-action="folder-edit"
                      data-value={wsFolder.id}
                    >
                      {"Edit folder…"}
                    </button>
                  ) : folderMenu && account ? (
                    <button
                      type="button"
                      role="menuitem"
                      data-action="folder-native"
                      data-value={account}
                    >
                      {"Manage Telegram folders…"}
                    </button>
                  ) : (
                    <button type="button" role="menuitem" data-action="folder-manager">
                      {"Manage folders…"}
                    </button>
                  )}
                </div>,
              );
            })()}
          {renderNotifModal()}
          {sharedMedia.isOpen && sharedMedia.view()}
          {renderPanel(c)}
          {panel === "accounts" &&
            !accountTools.account &&
            !telegramManagement.active &&
            !confirmDisconnect && (
              <dialog class="pref-dialog accounts-dialog" aria-label="Accounts">
                <header>
                  <h2>
                    {login === "telegram"
                      ? "Telegram"
                      : login === "rocket"
                        ? "Rocket.Chat"
                        : "Accounts"}
                  </h2>
                  {tool("x", "Close accounts", "close-panel")}
                </header>
                {loginView(login, snapshot.accounts, busy, {
                  state: authState,
                  qrImage,
                  error: authError,
                  ...config,
                })}
                {error && <p role="alert">{error}</p>}
              </dialog>
            )}
          {folders.view()}
          {botDialogs.view()}
          {miniApp.view()}
          {moreReactions && (
            <ReactionPickerDialog
              identity={moreReactions}
              data={{
                messageId: moreReactions,
                accountId: selected()?.source === "Rocket.Chat" ? selected()?.accountId : undefined,
                emojis: [
                  ...new Set([
                    ...quickEmoji,
                    "😊",
                    "👋",
                    "✨",
                    "🚀",
                    "🙏",
                    "🤔",
                    "✅",
                    "💯",
                    "🥳",
                    "💡",
                    ...expressions.custom,
                  ]),
                ],
              }}
              actions={{
                Select: ({ messageId, emoji: picked }) => {
                  void doAction("reaction", JSON.stringify([messageId, picked]), root).catch(
                    report,
                  );
                  dispatch(WorkspaceMessage.create.SetMoreReactions({ messageId: "" }));
                },
                Close: () => {
                  moreReactions = "";
                  dispatch(WorkspaceMessage.create.SetMoreReactions({ messageId: "" }));
                },
              }}
            />
          )}
          {widgetMessage &&
            (() => {
              const message = getMessage(widgetMessage),
                w = message?.widget;
              if (!w) return false;
              return (
                <dialog class="pref-dialog widget-dialog" aria-label="Bot widget">
                  <header>
                    <h2>{message.author}</h2>
                    {tool("x", "Close widget", "close-widget")}
                  </header>
                  <InteractiveWidget
                    data={{
                      chatId: history.id,
                      messageId: message.id,
                      html: w.html,
                      chatData: w.chatData,
                      publicData: w.publicData,
                      canQuery: w.canQuery,
                      isCopy: w.isCopy,
                      backgroundQuery: w.backgroundQuery,
                      theme: snapshot.settings.theme,
                    }}
                  />
                </dialog>
              );
            })()}
          {topics.manageView()}
          {accountTools.view()}
          {telegramManagement.view()}
          {chatAdmin.view()}
          {rocketInteractions.view()}
          {(forwarding || inlineSwitch !== undefined) &&
            c &&
            (() => {
              const activeFolder = railFolders().find((f) => f.id === folder);
              const eligible = snapshot.chats.filter(
                (chat) =>
                  chat.accountId === c.accountId && chat.permissions?.canSendMessages !== false,
              );
              const primary = eligible.filter((chat) => Boolean(chat.archived) === archive);
              const secondary = eligible.filter((chat) => Boolean(chat.archived) !== archive);
              const ordered = [...primary, ...secondary];
              return (
                <ForwardDialog
                  identity={inlineSwitch !== undefined ? "inline-switch" : "forward:" + forwarding}
                  data={{
                    mode: inlineSwitch !== undefined ? "choose-chat" : "forward",
                    ...(activeFolder ? { folderName: activeFolder.name } : {}),
                    activeChatId: c.id,
                    chats: ordered.map((chat) => ({
                      id: chat.id,
                      name: chat.name,
                      ...(chat.avatar ? { avatar: chat.avatar } : {}),
                      source: chat.source,
                      type: chat.type,
                      ...(chat.username ? { username: chat.username } : {}),
                      ...(chat.summary ? { summary: chat.summary } : {}),
                      ...(chat.pinned ? { pinned: true } : {}),
                      ...(chat.archived ? { archived: true } : {}),
                      ...(activeFolder && contains(activeFolder, chat) ? { inFolder: true } : {}),
                    })),
                  }}
                  actions={{
                    Submit: ({ targetChatId }) => {
                      if (inlineSwitch !== undefined) {
                        const text = inlineSwitch;
                        inlineSwitch = undefined;
                        choose(targetChatId);
                        drafts.set(draftKey("main"), text);
                        draw();
                        focus(composerSelector("main"));
                      } else if (forwarding) {
                        const mid = forwarding;
                        void run(async () => {
                          const forwarded = await api<Message>(
                            messageRoute(mid) + "/forward",
                            "POST",
                            {
                              toChatId: targetChatId,
                            },
                          );
                          forwarding = "";
                          history.invalidate(targetChatId);
                          if (forwarded?.id) {
                            promoteChatToTop(
                              targetChatId,
                              messagePreview(forwarded) || undefined,
                              {
                                id: forwarded.id,
                                mine: true,
                                timestamp: forwarded.timestamp,
                              },
                              forwarded.timestamp,
                            );
                            draw();
                          }
                        });
                      }
                      dispatch(WorkspaceMessage.create.SetForwarding({ messageId: "" }));
                    },
                    Cancel: () => {
                      forwarding = "";
                      inlineSwitch = undefined;
                      dispatch(WorkspaceMessage.create.SetForwarding({ messageId: "" }));
                    },
                  }}
                />
              );
            })()}
          {creatingRoom && (
            <CreateRoomDialog
              identity={"create-room:" + creatingRoom}
              data={{
                accounts: snapshot.accounts
                  .filter((a) => a.source === "Rocket.Chat")
                  .map((a) => ({ id: a.id, name: a.name, url: a.url || "" })),
                initialAccountId: creatingRoom,
                busy,
                error,
              }}
              actions={{
                Create: ({ accountId, name, type, members }) => {
                  void run(async () => {
                    const room = await api<{ _id: string }>(
                      "accounts/" + encodeURIComponent(accountId) + "/rooms",
                      "POST",
                      { type, name, members },
                    );
                    creatingRoom = "";
                    await refresh();
                    choose(accountId + ":" + room._id);
                  });
                  dispatch(WorkspaceMessage.create.Sync());
                },
                Cancel: () => {
                  creatingRoom = "";
                  error = "";
                  dispatch(WorkspaceMessage.create.SetCreatingRoom({ accountId: "" }));
                },
              }}
            />
          )}
          {botNotice && (
            <NoticeBanner
              data={{
                role: "status",
                text: botNotice,
                linkUrl: botUrl,
                dismissAction: "clear-bot",
                dismissLabel: "Dismiss",
              }}
              actions={{
                Dismiss: () => {
                  botNotice = "";
                  botUrl = "";
                  dispatch(WorkspaceMessage.create.Sync());
                },
              }}
            />
          )}
          {error &&
            !creatingRoom &&
            panel !== "accounts" &&
            !confirmDelete &&
            !confirmDisconnect && (
              <NoticeBanner
                data={{
                  role: "alert",
                  text: error,
                  linkUrl: "",
                  dismissAction: "clear-error",
                  dismissLabel: "Dismiss error",
                }}
                actions={{
                  Dismiss: () => {
                    error = "";
                    dispatch(WorkspaceMessage.create.SetError({ error: "" }));
                  },
                }}
              />
            )}
          {img && mediaViewer(img, galleryItems(img, messages()))}
          {!img &&
            imagePreview &&
            (() => {
              const previewMsg: Message = {
                id: "preview-image",
                chatId: history.id || "",
                author: "",
                mine: false,
                timestamp: Date.now(),
                kind: "photo",
                text: "",
                fileName: imagePreview.name,
                attachment: imagePreview.url,
              };
              return mediaViewer(previewMsg, [previewMsg]);
            })()}
          {imageEditKey && files.has(imageEditKey) && (
            <ImageEditor
              identity={imageEditKey}
              data={{ file: files.get(imageEditKey)![imageIndex] }}
              actions={{
                Apply: ({ file }) => {
                  const list = files.get(imageEditKey) ?? [];
                  const prevFile = list[imageIndex];
                  const prevKind = prevFile ? mediaKinds.get(prevFile) : undefined;
                  if (prevKind) mediaKinds.set(file, prevKind);
                  if (prevFile && prevFile !== file) revokeFilePreviewUrl(prevFile);
                  files.set(
                    imageEditKey,
                    list.map((item, index) => (index === imageIndex ? file : item)),
                  );
                  void probeFileMediaDims(file);
                  imageEditKey = "";
                  focus("[data-action=edit-image]");
                  dispatch(WorkspaceMessage.create.Sync());
                },
                Close: () => {
                  imageEditKey = "";
                  focus("[data-action=edit-image]");
                  dispatch(WorkspaceMessage.create.Sync());
                },
              }}
            />
          )}
          {(confirmDelete || confirmDisconnect) &&
            (() => {
              const deletionPolicy =
                typeof deletion === "object" && deletion ? deletion : undefined;
              return (
                <ConfirmDialog
                  data={{
                    mode: confirmDelete ? "delete" : "disconnect",
                    confirming,
                    error,
                    hasScopedDeletion: Boolean(deletionPolicy),
                    allowSelf: Boolean(deletionPolicy?.self),
                    allowEveryone: !deletionPolicy || Boolean(deletionPolicy.everyone),
                  }}
                  actions={{
                    Cancel: () => {
                      if (!confirming) {
                        confirmDelete = "";
                        confirmDisconnect = "";
                        error = "";
                      }
                      dispatch(WorkspaceMessage.create.SetConfirmDelete({ messageId: "" }));
                    },
                    Confirm: ({ scope }) => {
                      void doAction("confirm", scope === "self" ? "self" : "", root).catch(report);
                      dispatch(WorkspaceMessage.create.Sync());
                    },
                  }}
                />
              );
            })()}
        </>
      ),
    };
  };
  const Workspace = view<ReturnType<typeof projectLayout>>((model) => (
    <main class={model.className} data-theme={model.theme} data-density={model.density}>
      {model.onboarding ?? (
        <>
          {model.sidebar}
          <section class="conversation">
            {model.player}
            {model.header && (
              <ConversationHeader data={model.header.data} actions={model.header.actions} />
            )}
            {model.conversation}
          </section>
          {model.overlays}
        </>
      )}
    </main>
  ));
  function handleEvent(message: WorkspaceMessageType) {
    if (message._tag === "StreamReady") handleStreamReady();
    else if (message._tag === "ClientUpdateAvailable") {
      pendingUpdateReload = true;
      maybeReloadForUpdate();
    } else if (message._tag === "StreamDisconnected") handleStreamDisconnected();
    else if (message._tag === "StreamChange") handleStreamChange(message.change);
    else if (message._tag === "StreamMalformed") handleStreamMalformed();
  }
  function mountWorkspace() {
    return program({
      initial: initialWorkspaceModel(host.isNarrowViewport()),
      subscriptions: () =>
        byKey([
          {
            ...workspaceEventsSubscription,
            stream: Stream.provide(
              workspaceEventsSubscription.stream,
              WorkspaceEventSource.browser("/api/events"),
            ).pipe(Stream.tap((message) => Effect.sync(() => handleEvent(message)))),
          },
        ]),
      update: (model, message: WorkspaceMessageType) => ({
        model: reduceWorkspaceModel(model, message),
      }),
    });
  }
  async function run(fn: () => Promise<void>) {
    if (busy) return;
    busy = true;
    error = "";
    draw();
    try {
      await fn();
    } catch (e) {
      report(e);
    } finally {
      busy = false;
      draw();
    }
  }
  const messages = () => [...history.messages, ...threadRows, ...collection, ...topics.rows];
  const getMessage = (id: string) => messages().find((m) => m.id === id);
  function stepImage(direction: number) {
    const selected = getMessage(image);
    if (!selected) return;
    const items = galleryItems(selected, messages()),
      next = items[items.findIndex((m) => m.id === image) + direction];
    if (next) {
      image = next.id;
      draw();
    }
  }
  const messageRoute = (id: string) => chatPath(history.id, "/messages/" + encodeURIComponent(id));
  function closeSearch() {
    searchOpen = false;
    cancelSearch();
    list = false;
    focus('[data-action="search"]');
  }
  function closePanel(toggle = false) {
    if (
      panel &&
      panel !== "settings" &&
      !["telegram-details", "media", "members", "starred", "pinned"].includes(panel) &&
      !(panel === "accounts" && snapshot.accounts.length)
    ) {
      const closing = panel;
      dismissDrawer(root, () => {
        if (panel === closing) finishClosePanel();
      }, toggle);
      return;
    }
    finishClosePanel();
  }
  function finishClosePanel() {
    saveThreadPosition();
    cancelQr();
    const wasThread = panel === "thread";
    const restoreDetailsFocus = panel === "details";
    const restoreSettingsFocus = panel === "settings";
    const restoreAccountsFocus = panel === "accounts";
    panel =
      (panel === "accounts" && snapshot.accounts.length) || panel === "notifications"
        ? "settings"
        : [
              "telegram-details",
              "media",
              "members",
              "starred",
              "pinned",
              "chat-notifications",
            ].includes(panel)
          ? "details"
          : "";
    menu = "";
    if (!wasThread || emojiScope === "thread") {
      emoji = false;
      emojiScope = "main";
    }
    if (wasThread) {
      activeComposerScope = "main";
      threadNearEnd = true;
    }
    thread = "";
    threadRows = [];
    loadedThread = "";
    threadCursor = null;
    threadLoading = false;
    threadError = "";
    clearTimeout(threadRetryTimer);
    threadRetryTimer = undefined;
    threadRevision++;
    login = "";
    draw();
    if (wasThread && !host.isNarrowViewport()) focus(composerSelector("main"));
    if (restoreSettingsFocus) focus('[data-action="panel"][data-value="settings"]');
    if (restoreAccountsFocus) focus('[data-action="panel"][data-value="accounts"]');
    if (restoreDetailsFocus) focus('[data-action="panel"][data-value="details"]');
  }
  function openPanel(next: Panel) {
    if (panel === "thread" && next !== "thread") {
      saveThreadPosition();
      if (emojiScope === "thread") {
        emoji = false;
        emojiScope = "main";
      }
      activeComposerScope = "main";
    } else if (next === "thread") {
      activeComposerScope = "thread";
    }
    panel = next;
    const generation = ++collectionRevision;
    if (next === "notifications") {
      void loadNotificationLog();
      return;
    }
    if (next === "details" || next === "chat-notifications") {
      if (history.id) {
        void loadChatNotificationExplain(history.id);
        if (next === "details") void ensureTelegramUsername(selected());
      }
      return;
    }
    if (next === "threads") {
      cancelSearch();
      menu = "";
      emoji = false;
      searchOpen = false;
      void loadThreads(false);
      return;
    }
    if (next === "members" || next === "starred" || next === "pinned") {
      memberNames = [];
      collection = [];
      collectionError = "";
      loadingCollection = true;
      const id = history.id;
      void api<{ members?: { name?: string; username: string }[]; messages?: Message[] }>(
        chatPath(id, "/" + next),
      )
        .then((result) => {
          if (generation !== collectionRevision || panel !== next || id !== history.id) return;
          memberNames = (result.members || []).map((entry) => entry.name || entry.username);
          collection = result.messages || [];
          collectionError = "";
        })
        .catch((reason) => {
          if (generation === collectionRevision && panel === next && id === history.id) {
            collectionError = reason instanceof Error ? reason.message : String(reason);
            report(reason);
          }
        })
        .finally(() => {
          if (generation === collectionRevision) {
            loadingCollection = false;
            draw();
          }
        });
    }
    menu = "";
    emoji = false;
    cancelSearch();
    searchOpen = false;
    draw();
  }
  function scrollEnd(expectedChatId = history.id, expectedThread = "") {
    const isThread = Boolean(expectedThread);
    if (isThread) {
      threadNearEnd = true;
      threadPin.pinNow();
    } else {
      nearEnd = true;
      timelinePin.pinNow();
    }
    requestAnimationFrame(() => {
      if (signal.aborted || history.id !== expectedChatId) return;
      if (isThread) {
        if (panel !== "thread" || thread !== expectedThread || !threadNearEnd) return;
        const list = root.querySelector<HTMLElement>(".thread-body");
        if (list) {
          threadPin.sync(list, {
            chatId: `${expectedChatId}:${expectedThread}`,
            anchored: false,
            nearEnd: true,
          });
          threadPin.pinNow();
        }
      } else {
        timelinePin.pinNow();
      }
    });
  }
  function focus(selector: string, caretToEnd = false) {
    const origin = document.activeElement;
    requestAnimationFrame(() => {
      // A context menu can open before the chat's deferred composer focus runs.
      if (roomMenu || folderMenu !== null) return;
      const active = document.activeElement;
      const originWasRemoved = origin && !origin.isConnected && active === document.body;
      if (!signal.aborted && (active === origin || originWasRemoved)) {
        const el = root.querySelector<HTMLElement>(selector);
        el?.focus({ preventScroll: true });
        if (caretToEnd && (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)) {
          const end = el.value.length;
          el.setSelectionRange(end, end);
          el.scrollTop = el.scrollHeight;
        }
      }
    });
  }
  const updateLists = async () => {
    await history.reload();
    if (topics.active) await topics.select(topics.active);
    if (thread) await loadThread();
    if (panel === "threads") await loadThreads(false);
    await refresh();
  };
  function generateRequestId(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return crypto.randomUUID();
    }
    const bytes = new Uint8Array(16);
    if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
      crypto.getRandomValues(bytes);
    } else {
      for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    }
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  const resizeComposer = (field: HTMLTextAreaElement) => host.resizeComposer(field);
  function setComposerDraft(value: string, scope: ComposerScope = currentComposerScope()) {
    const key = draftKey(scope);
    drafts.set(key, value);
    const textarea = composerTextarea(scope);
    if (textarea) {
      textarea.value = value;
      resizeComposer(textarea);
    }
  }
  async function submitMessage(submittedForm?: HTMLFormElement, explicitText?: string) {
    if (isSelectedReadOnly()) return;
    activity.stop();
    const isExplicitSend = explicitText !== undefined;
    const scope: ComposerScope =
      submittedForm?.dataset.composerScope === "thread"
        ? "thread"
        : submittedForm?.dataset.composerScope === "main"
          ? "main"
          : isExplicitSend
            ? "main"
            : currentComposerScope();
    activeComposerScope = scope;
    const key = draftKey(scope);
    if (!isExplicitSend && (capture?.key === key || dictation?.key === key)) return;
    const activeField =
      submittedForm?.querySelector<HTMLTextAreaElement>("textarea[name=message]") ??
      composerTextarea(scope);
    if (!isExplicitSend && activeField && activeField.value !== (drafts.get(key) || "")) {
      drafts.set(key, activeField.value);
    }
    const scopedReplying = composerState(scope).replying;
    const scopedEditing = composerState(scope).editing;
    const attachments = isExplicitSend ? undefined : files.get(key),
      draftText = isExplicitSend ? explicitText : drafts.get(key) || "",
      isRocket = selected()?.source === "Rocket.Chat",
      entities = !isExplicitSend && selected()?.source === "Telegram" ? drafts.mentions(key) : [],
      text = entities.length ? draftText : draftText.trim(),
      cid = history.id,
      parent = scope === "thread" ? thread : isRocket ? "" : scopedReplying || topics.active,
      quoteMessageId = !isExplicitSend && isRocket && scopedReplying ? scopedReplying : undefined,
      quotedMessage = quoteMessageId ? getMessage(quoteMessageId) : undefined,
      id = isExplicitSend ? "" : scopedEditing,
      editingMedia = id ? editingMediaFor(getMessage(id), selected()) : undefined,
      editingHasMedia = Boolean(editingMedia);
    if (!cid || (!text && !attachments && !editingHasMedia)) return;
    const clearActiveComposer = () => {
      if (isExplicitSend) return;
      drafts.delete(key);
      void drafts.flush(key);
      mentions.clear();
      if (activeField) {
        activeField.value = "";
        resizeComposer(activeField);
      }
    };
    const syncComposerField = (targetKey: string) => {
      if (history.id !== cid || draftKey(scope) !== targetKey) return;
      const textarea = submittedForm?.isConnected
        ? submittedForm.querySelector<HTMLTextAreaElement>("textarea[name=message]")
        : composerTextarea(scope);
      if (textarea) {
        textarea.value = drafts.get(targetKey) || "";
        resizeComposer(textarea);
      }
    };
    const rich = entities.length ? { mentions: entities } : {};
    if (!attachments && !id) {
      const requestId = generateRequestId();
      const existingConfirmed = currentConfirmedMessages(cid);
      const lastKnownTs = existingConfirmed.reduce(
        (max, m) => (m.timestamp > max ? m.timestamp : max),
        0,
      );
      const timestamp = Math.max(Date.now(), lastKnownTs);
      const replyParent =
        !isRocket && parent && parent !== topics.active ? getMessage(parent) : undefined;
      const replyQuote = replyParent ? messagePreview(replyParent) : undefined;
      const body = {
        id: requestId,
        text,
        ...rich,
        ...(parent ? { threadId: parent } : {}),
        ...(quoteMessageId ? { quoteMessageId } : {}),
      };
      const message: Message = {
        id: "outbox:" + requestId,
        requestId,
        chatId: cid,
        text,
        author: "You",
        mine: true,
        timestamp,
        kind: "text",
        delivery: "queued",
        topicId: topics.active || undefined,
        parent,
        ...(replyQuote ? { replyQuote } : {}),
        ...(entities.length
          ? {
              formats: entities.map((e) => ({
                kind: "mentionName" as const,
                offset: e.offset,
                length: e.length,
                userId: String(e.peerId),
              })),
            }
          : {}),
        ...(quotedMessage
          ? {
              raw: {
                attachments: [
                  {
                    author_name: quotedMessage.author,
                    text: messagePreview(quotedMessage),
                    ts: new Date(quotedMessage.timestamp).toISOString(),
                  },
                ],
              },
            }
          : {}),
      };
      persistPendingSend({ requestId, chatId: cid, body, timestamp, parent, text });
      sends.enqueueLocal(
        requestId,
        message,
        body,
        existingConfirmed.map((m) => m.id),
      );
      clearActiveComposer();
      composerState(scope).replying = "";
      if (scope === "thread") threadNearEnd = true;
      else nearEnd = true;
      const isRocketThreadSend = Boolean(parent && selected()?.source !== "Telegram");
      promoteChatToTop(
        cid,
        isRocketThreadSend ? undefined : text,
        isRocketThreadSend
          ? undefined
          : {
              id: "outbox:" + requestId,
              mine: true,
              timestamp,
              delivery: "sending",
            },
        timestamp,
        { follow: true },
      );
      draw();
      scrollEnd(cid, scope === "thread" ? thread : "");
      manuallyUnreadChats.delete(cid);
      if (selected()?.unread || selected()?.unreadMark) markVisibleHistoryRead(true);
      deliverLocal(requestId);
      return;
    }

    const targetAccountId = snapshot.chats.find((chat) => chat.id === cid)?.accountId;
    const expectedThread = scope === "thread" ? thread : "";
    const savedAttachments = attachments ? [...attachments] : undefined;
    const savedKinds = new Map<File, RecordingKind | StagedSendMode>();
    if (savedAttachments) {
      for (const file of savedAttachments) {
        const kind = mediaKinds.get(file);
        if (kind) savedKinds.set(file, kind);
      }
    }
    const restoreFileMeta = (restored: readonly File[]) => {
      for (const file of restored) {
        const kind = savedKinds.get(file);
        if (kind) mediaKinds.set(file, kind);
      }
    };

    if (savedAttachments && !id) {
      // Clear composer synchronously so user can immediately type/send the next message.
      files.delete(key);
      clearActiveComposer();
      composerState(scope).replying = "";
      if (typeof createImageBitmap === "function") {
        const pendingProbes: Promise<unknown>[] = [];
        for (const file of savedAttachments) {
          if (!isImageFile(file) && !isVideoFile(file)) continue;
          const preview = previewUrlFor(file);
          if (preview && !observedImageSize(preview)) {
            pendingProbes.push(probeFileMediaDims(file));
          }
        }
        if (pendingProbes.length) {
          await Promise.race([
            Promise.all(pendingProbes),
            new Promise((resolve) => setTimeout(resolve, 200)),
          ]);
          if (signal.aborted) return;
        }
      }
      const isTelegram = selected()?.source === "Telegram";
      const isRocketThreadUpload = Boolean(parent && selected()?.source === "Rocket.Chat");
      const uploadPreview = text || savedAttachments[0]?.name || "Attachment";
      const confirmedBeforeUpload = currentConfirmedMessages(cid);
      const baselineIds = new Set(confirmedBeforeUpload.map((m) => m.id));
      const lastKnownTs = confirmedBeforeUpload.reduce(
        (max, m) => (m.timestamp > max ? m.timestamp : max),
        0,
      );
      const uploadStartedAt = Math.max(Date.now(), lastKnownTs);
      const replyParent =
        !isRocket && parent && parent !== topics.active ? getMessage(parent) : undefined;
      const replyQuote = replyParent ? messagePreview(replyParent) : undefined;
      const rawBatches: Array<{ items: File[]; kind?: RecordingKind | StagedSendMode }> = [];
      if (isTelegram) {
        for (const file of savedAttachments) {
          const rawKind = mediaKinds.get(file);
          if (rawKind === "voice" || rawKind === "round-video") {
            rawBatches.push({ items: [file], kind: rawKind });
            continue;
          }
          const mode = effectiveFileMode(file);
          const prev = rawBatches.at(-1);
          if (prev && prev.kind === mode && prev.items.length < 10) {
            prev.items.push(file);
          } else {
            rawBatches.push({ items: [file], kind: mode });
          }
        }
      } else {
        for (const file of savedAttachments) {
          rawBatches.push({ items: [file], kind: mediaKinds.get(file) });
        }
      }
      rawBatches.forEach((entry, index) => {
        const requestId = generateRequestId();
        const parts = entry.items.map((file, partIndex): Message => {
          const kind =
            entry.kind === "voice"
              ? "voice"
              : entry.kind === "round-video"
                ? "round-video"
                : entry.kind === "file"
                  ? "file"
                  : isImageFile(file)
                    ? "image"
                    : isVideoFile(file)
                      ? "video"
                      : file.type.startsWith("audio/")
                        ? "audio"
                        : "file";
          const attachment =
            kind !== "file" ||
            entry.items.length > 1 ||
            isImageFile(file) ||
            isVideoFile(file) ||
            file.type.startsWith("audio/")
              ? previewUrlFor(file)
              : undefined;
          const dims = attachment ? observedImageSize(attachment) : undefined;
          return {
            id: "upload:" + requestId + (partIndex ? ":" + partIndex : ""),
            requestId,
            groupedId: entry.items.length > 1 ? requestId : undefined,
            chatId: cid,
            text: "",
            author: "You",
            mine: true,
            timestamp: uploadStartedAt + index,
            kind,
            fileName: file.name,
            attachment,
            topicId: topics.active || undefined,
            media: {
              kind,
              name: file.name,
              mimeType: file.type || undefined,
              size: file.size,
              ...dims,
            },
            delivery: "sending",
            parent,
          };
        });
        const optMessage: Message = {
          ...parts[0]!,
          text: index === 0 ? text : "",
          ...(index === 0 && replyQuote ? { replyQuote } : {}),
          ...(index === 0 && entities.length
            ? {
                formats: entities.map((e) => ({
                  kind: "mentionName" as const,
                  offset: e.offset,
                  length: e.length,
                  userId: String(e.peerId),
                })),
              }
            : {}),
          ...(index === 0 && quotedMessage
            ? {
                raw: {
                  attachments: [
                    {
                      author_name: quotedMessage.author,
                      text: messagePreview(quotedMessage),
                      ts: new Date(quotedMessage.timestamp).toISOString(),
                    },
                  ],
                },
              }
            : {}),
        };
        const data = new FormData();
        for (const file of entry.items) data.append("file", file, file.name);
        if (index === 0 && text) data.set("text", text);
        if (index === 0 && entities.length) data.set("mentions", JSON.stringify(entities));
        if (parent) data.set("threadId", parent);
        if (index === 0 && quoteMessageId) data.set("quoteMessageId", quoteMessageId);
        if (entry.kind) data.set("mediaKind", entry.kind);
        data.set("uploadId", requestId);
        mediaUploads.enqueue(requestId, {
          baselineIds,
          form: data,
          parts: [optMessage, ...parts.slice(1)],
          release(confirmed) {
            for (const [i, file] of entry.items.entries()) {
              const row = confirmed?.[i];
              const part = parts[i]!;
              const localDims =
                (part.media?.width && part.media?.height
                  ? { width: part.media.width, height: part.media.height }
                  : undefined) ??
                (part.attachment ? observedImageSize(part.attachment) : undefined);
              if (row?.attachment && localDims) {
                rememberMediaDims(
                  safeLink(row.attachment) || row.attachment,
                  localDims.width,
                  localDims.height,
                );
              }
              const retainedPart =
                localDims && (!part.media?.width || !part.media?.height)
                  ? {
                      ...part,
                      media: {
                        kind: part.media?.kind ?? part.kind,
                        ...part.media,
                        width: localDims.width,
                        height: localDims.height,
                      },
                    }
                  : part;
              if (
                row?.attachment &&
                history.id === cid &&
                part.kind !== "voice" &&
                part.attachment?.startsWith("blob:")
              ) {
                mediaUploads.retainPreview(row.attachment, retainedPart, () =>
                  revokeFilePreviewUrl(file),
                );
              } else revokeFilePreviewUrl(file);
              mediaKinds.delete(file);
            }
          },
          delivered(rows) {
            requestAnimationFrame(() => mediaUploads.releaseDetachedPreviews(root));
            const chat = snapshot.chats.find((c) => c.id === cid);
            for (const message of rows) {
              if (!isRocketThreadOnly(chat, message)) history.applyDelivered(cid, message);
              applyThreadMessage(cid, message);
            }
            const tail = rows.at(-1)!;
            if (!isRocketThreadUpload) {
              promoteChatToTop(
                cid,
                messagePreview(tail, rows) || uploadPreview,
                {
                  id: tail.id,
                  mine: tail.mine ?? true,
                  timestamp: tail.timestamp,
                  raw:
                    typeof tail.raw?.unread === "boolean" ? { unread: tail.raw.unread } : undefined,
                },
                tail.timestamp,
              );
            }
            if (!live) scheduleSync(true, cid, targetAccountId);
          },
        });
      });

      if (scope === "thread") threadNearEnd = true;
      else nearEnd = true;
      // Pending previews come from the send queue and disappear on cancellation.
      promoteChatToTop(cid, undefined, undefined, uploadStartedAt, { follow: true });
      draw();
      scrollEnd(cid, expectedThread);
      manuallyUnreadChats.delete(cid);
      if (selected()?.unread || selected()?.unreadMark) markVisibleHistoryRead(true);

      return;
    }

    if (id) {
      const editState = composerState(scope);
      const editMediaId = editState.mediaId;
      const originalMessage = getMessage(id);
      const replacement =
        savedAttachments?.length && originalMessage?.groupedId && editMediaId !== id
          ? albumForEdit(originalMessage, scope).find((part) => part.id === editMediaId)
          : undefined;
      if (savedAttachments?.length && editMediaId !== id && !replacement) {
        report(new Error("The selected attachment is no longer available"));
        return;
      }
      const isTelegram = selected()?.source === "Telegram";
      const optimisticEdited: Message | undefined = originalMessage
        ? {
            ...originalMessage,
            text,
            editedAt: Date.now(),
            formats: entities.length
              ? entities.map((e) => ({
                  kind: "mentionName" as const,
                  offset: e.offset,
                  length: e.length,
                  userId: String(e.peerId),
                }))
              : undefined,
          }
        : undefined;
      const editChat = snapshot.chats.find((c) => c.id === cid);
      if (optimisticEdited) {
        if (!isRocketThreadOnly(editChat, optimisticEdited)) {
          history.applyDelivered(cid, optimisticEdited);
        }
        applyThreadMessage(cid, optimisticEdited);
        updateChatLastMessageSummary(cid, optimisticEdited);
      }
      // Clear edit mode and composer synchronously; roll back if PATCH fails.
      editState.edit("");
      if (savedAttachments) files.delete(key);
      clearActiveComposer();
      draw();

      const job = (sendingChats.get(cid) ?? Promise.resolve()).then(async () => {
        let edited: Message | undefined;
        let savedCaption: Message | undefined;
        const patchCaption = () =>
          api<Message>(chatPath(cid, "/messages/" + encodeURIComponent(id)), "PATCH", {
            text,
            ...rich,
          });
        let abortedByUser = false;
        try {
          if (savedAttachments && savedAttachments.length > 0) {
            const file = savedAttachments[0]!;
            const data = new FormData();
            data.append("file", file, file.name);
            // Telegram edits one album item per request. Keep the caption on its owner.
            if (replacement && originalMessage?.text !== text) {
              savedCaption = await patchCaption();
            }
            data.set("text", replacement?.text ?? text);
            const mentions = replacement ? messageMentions(replacement) : entities;
            if (mentions.length) data.set("mentions", JSON.stringify(mentions));
            if (isTelegram) {
              data.set("mediaKind", effectiveFileMode(file));
            }
            const uploadId = generateRequestId();
            data.set("uploadId", uploadId);
            const current = {
              key,
              chatId: cid,
              parent: parent || undefined,
              preview: text || file.name || "Attachment",
              startedAt: Date.now(),
              uploadId,
              controller: new AbortController(),
              percent: 0,
              label: "Preparing…",
              indeterminate: false,
              remoteStarted: false,
              files: new Set([file]),
            };
            transfer = current;
            draw();
            try {
              edited = (await uploadForm(
                "/api/" + chatPath(cid, "/messages/" + encodeURIComponent(replacement?.id ?? id)),
                data,
                current.controller.signal,
                (localPercent) => {
                  if (current.remoteStarted) return;
                  const stagedPercent = Math.min(5, Math.max(0, Math.floor(localPercent * 0.05)));
                  const nextLabel = localPercent >= 100 ? "Uploading…" : "Preparing…";
                  if (current.percent !== stagedPercent || current.label !== nextLabel) {
                    current.percent = stagedPercent;
                    current.label = nextLabel;
                    draw();
                  }
                },
                "PATCH",
              )) as Message | undefined;
            } catch (err) {
              abortedByUser = current.controller.signal.aborted;
              throw err;
            } finally {
              if (transfer === current) transfer = undefined;
            }
          } else {
            edited = await patchCaption();
          }
          if (savedAttachments) {
            for (const file of savedAttachments) {
              const preview = previewUrlFor(file);
              const localDims = preview ? observedImageSize(preview) : undefined;
              if (edited?.attachment && localDims) {
                rememberMediaDims(
                  safeLink(edited.attachment) || edited.attachment,
                  localDims.width,
                  localDims.height,
                );
              }
              revokeFilePreviewUrl(file);
              mediaKinds.delete(file);
            }
          }
          for (const result of [savedCaption, edited]) {
            if (!result?.id) continue;
            const normalized: Message = result.chatId ? result : { ...result, chatId: cid };
            if (!isRocketThreadOnly(editChat, normalized)) {
              history.applyDelivered(cid, normalized);
            }
            applyThreadMessage(cid, normalized);
            updateChatLastMessageSummary(cid, normalized);
          }
          draw();
          if (!signal.aborted && !live) scheduleSync(true, cid, targetAccountId);
        } catch (err) {
          if (originalMessage && !savedCaption) {
            if (!isRocketThreadOnly(editChat, originalMessage)) {
              history.revertMessage(cid, originalMessage);
            }
            applyThreadMessage(cid, originalMessage);
            updateChatLastMessageSummary(cid, originalMessage);
          }
          if (!signal.aborted) {
            const activeEmpty = !(drafts.get(key) || "").trim() && !files.get(key)?.length;
            if (savedAttachments?.length) {
              restoreFileMeta(savedAttachments);
              files.set(key, savedAttachments);
            }
            if (draftText) drafts.set(key, draftText, entities);
            if (!editState.editing && !editState.replying && activeEmpty) {
              editState.edit(id, replacement?.id ?? id);
              if (composerState(scope) === editState) syncComposerField(key);
            }
            if (!abortedByUser) report(err);
            draw();
          }
        }
      });
      sendingChats.set(cid, job);
      void job.finally(() => {
        if (sendingChats.get(cid) === job) sendingChats.delete(cid);
        maybeReloadForUpdate();
      });
    }
  }
  function messageMentions(message: Message) {
    return (message.formats ?? []).flatMap((format) =>
      format.userId && (format.kind === "mentionName" || format.kind === "mention")
        ? [{ peerId: format.userId, offset: format.offset, length: format.length }]
        : [],
    );
  }
  function albumForEdit(message: Message, scope: ComposerScope) {
    const rows = scope === "thread" ? threadRows : topics.active ? topics.rows : history.messages;
    return rows.filter(
      (part) =>
        part.chatId === message.chatId &&
        part.groupedId === message.groupedId &&
        (part.attachment || part.media) &&
        canEditMessage(part, selected()),
    );
  }
  function beginEdit(message: Message, scope: ComposerScope = currentComposerScope()) {
    composerState(scope).edit(message.id);
    activeComposerScope = scope;
    drafts.set(draftKey(scope), message.text, messageMentions(message));
    focus(composerSelector(scope), true);
  }
  function loadNewerIfNeeded(el: HTMLElement) {
    if (
      history.anchor && !topics.active && !history.loading && !history.newerError && !history.error &&
      el.clientHeight > 0 && el.scrollHeight - el.clientHeight - el.scrollTop <= AUTO_OLDER_THRESHOLD_PX
    ) {
      void history.newer();
    }
  }
  let loadingOlder = false;
  let lastAutoOlderCursor = "";
  async function loadOlderTimeline(automatic = false) {
    if (loadingOlder) return;
    const chatId = history.id;
    const cursor = topics.active ? topics.cursor : history.cursor;
    if (!chatId || !cursor) return;
    if (!topics.active && history.loading) return;
    if (automatic && lastAutoOlderCursor === chatId + ":" + cursor) return;
    const timeline = root.querySelector<HTMLElement>(".timeline");
    if (!timeline) return;
    loadingOlder = true;
    if (automatic) lastAutoOlderCursor = chatId + ":" + cursor;
    nearEnd = false;
    try {
      if (topics.active) {
        await topics.select(topics.active, true);
      } else {
        await history.older();
      }
      if (history.id === chatId && !history.error) {
        lastAutoOlderCursor = "";
      }
    } finally {
      loadingOlder = false;
    }
  }
  async function loadOlderThread() {
    if (!threadCursor || threadLoading) return;
    await loadThread(true);
  }
  async function dictate(scope: ComposerScope, file: File) {
    if (!desktopDictation || dictation || mediaKinds.get(file) !== "voice") return;
    const key = draftKey(scope);
    const controller = new AbortController();
    const target = { key, scope, file, controller };
    dictationErrors.delete(file);
    dictation = target;
    draw();
    try {
      const data = new FormData();
      data.set("file", file);
      const result = await uploadForm("/api/voice/transcribe", data, controller.signal, () => {});
      if (dictation !== target || !currentTarget(target) || !files.get(key)?.includes(file)) return;
      const text = (result as { text?: string })?.text?.trim();
      if (!text)
        throw new Error("No speech detected. You can listen to the recording or try again.");
      const input = root.querySelector<HTMLTextAreaElement>(composerSelector(scope));
      if (!input) return;
      const { selectionStart: start, selectionEnd: end, value } = input;
      const before = start && /\S/.test(value[start - 1]!) ? " " : "";
      const after = end < value.length && /\S/.test(value[end]!) ? " " : "";
      input.setRangeText(before + text + after, start, end, "end");
      drafts.set(key, input.value);
      const remaining = files.get(key)!.filter((f) => f !== file);
      if (remaining.length) files.set(key, remaining);
      else files.delete(key);
      revokeFilePreviewUrl(file);
      if (currentComposerScope() === scope) focus(composerSelector(scope));
    } catch (reason) {
      if (!controller.signal.aborted) {
        dictationErrors.set(
          file,
          reason instanceof Error && reason.message !== "Upload connection lost"
            ? reason.message
            : "Transcription failed. Check the connection and try again.",
        );
      }
    } finally {
      if (dictation === target) dictation = undefined;
      draw();
    }
  }

  function stopCapture(intent: string) {
    if (!capture || !recording.active || !currentTarget(capture)) return;
    capture.intent = intent === "text" ? "text" : intent === "send" ? "send" : "preview";
    clearInterval(capture.timer);
    recording.stop();
    draw();
  }

  async function startCapture(scope: ComposerScope, kind: RecordingKind) {
    const key = draftKey(scope);
    if (capture || !currentTarget({ scope, key }) || files.has(key) || composerState(scope).editing)
      return;
    activeComposerScope = scope;
    if (systemRecorder && kind === "voice") {
      const picker = document.createElement("input");
      picker.type = "file";
      picker.accept = "audio/*";
      picker.setAttribute("capture", "user");
      picker.onchange = () => {
        const file = picker.files?.[0];
        if (!file || !currentTarget({ scope, key })) return;
        if (!file.type.startsWith("audio/") && file.type !== "video/3gpp") {
          report(new Error("Choose an audio recording"));
          return;
        }
        mediaKinds.set(file, kind);
        stage(key, [file]);
      };
      picker.click();
      return;
    }
    const target: Capture = { scope, key, kind };
    capture = target;
    draw();
    const failed = (reason: unknown) => {
      if (capture !== target) return;
      cancelCapture();
      report(
        reason instanceof DOMException && reason.name === "NotAllowedError"
          ? new Error("Allow microphone access in your browser to record a message.")
          : reason,
      );
      draw();
    };
    try {
      await recording.start(
        kind,
        (file) => {
          if (capture !== target) return;
          cancelCapture();
          if (!currentTarget(target)) return;
          mediaKinds.set(file, kind);
          stage(key, [file]);
          if (target.intent === "text") void dictate(scope, file);
          if (
            target.intent === "send" &&
            files.get(key)?.[0] === file &&
            files.get(key)?.length === 1
          ) {
            const form = root.querySelector<HTMLTextAreaElement>(composerSelector(scope))?.form;
            if (form) void submitMessage(form).catch(report);
          }
        },
        failed,
      );
      if (capture !== target || !recording.active) return;
      const started = Date.now();
      target.started = started;
      target.timer = setInterval(() => {
        if (Date.now() - started >= 10 * 60_000) {
          stopCapture("preview");
          return;
        }
        const clock = root.querySelector(".record-clock");
        if (clock) clock.textContent = recordingTime(started);
      }, 1000);
      draw();
    } catch (reason) {
      failed(reason);
    }
  }

  async function doAction(action: string, v: string, b: HTMLElement) {
    const contextRoom = roomMenu;
    roomMenu = "";
    if (action === "mention-member") {
      const form = b.closest("form");
      const field = form?.querySelector("textarea");
      const scope = scopeFromElement(form ?? b);
      activeComposerScope = scope;
      if (field) mentions.choose(field, draftKey(scope), Number(v));
      return;
    }
    if (action.startsWith("mini-")) {
      miniApp.act(action, v);
      return;
    }
    if (action === "tg-notification" || action === "tg-notification-all") {
      const chat = selected();
      if (chat?.source === "Telegram")
        await notifications.act(
          chat,
          action === "tg-notification-all" ? "all" : v === "reaction" ? "reaction" : "mention",
        );
      return;
    }
    if (action === "open-shared-media") {
      const c = selected();
      if (!c) return;
      menu = "";
      if (panel === "telegram-details" || panel === "media") panel = "";
      await sharedMedia.open(c);
      return;
    }
    if (action === "shared-media-preview-zoom") {
      const lbImg = root.querySelector<HTMLImageElement>(
        ".sm-lightbox-canvas > img.sm-lightbox-media",
      );
      if (lbImg) {
        const scale = imageZoom.toggleZoom(lbImg);
        sharedMedia.setZoomed(scale > 1.01);
      } else {
        sharedMedia.toggleZoom();
      }
      return;
    }
    if (action.startsWith("shared-media-")) {
      await sharedMedia.act(action, v);
      return;
    }
    if (action === "tg-detail-media-kind" && sharedMedia.isOpen) {
      await sharedMedia.selectKind(v as Parameters<SharedMediaExplorer["selectKind"]>[0]);
      return;
    }
    if (action.startsWith("tg-detail-")) {
      const c = selected();
      if (!c || c.source !== "Telegram") return;
      menu = "";
      if (action === "tg-detail-open" && v === "shared") {
        if (panel === "telegram-details") panel = "";
        await sharedMedia.open(c);
        return;
      }
      if (
        action === "tg-detail-open" ||
        ["tg-detail-receipts", "tg-detail-reactors", "tg-detail-tags", "tg-detail-voters"].includes(
          action,
        )
      ) {
        const page = (action === "tg-detail-open" ? v : action.slice(10)) as Parameters<
          TelegramDetails["open"]
        >[0];
        const msg = action === "tg-detail-open" ? undefined : getMessage(v);
        openPanel("telegram-details");
        await telegramDetails.open(page, c, msg);
      } else await telegramDetails.act(action.slice(10), v);
      return;
    }
    if (action === "open-global-notifications") {
      roomMenu = "";
      folderMenu = null;
      if (panel === "settings") panel = "";
      notifModal = { scope: "global" };
      void loadNotificationLog();
      draw();
      return;
    }
    if (action === "open-folder-notifications") {
      roomMenu = "";
      folderMenu = null;
      if (!v) return;
      notifModal = { scope: "folder", id: v };
      draw();
      return;
    }
    if (action === "copy-chat-link") {
      const targetId = v || contextRoom || history.id;
      const targetChat = snapshot.chats.find((item) => item.id === targetId) ?? selected();
      if (!targetChat) return;
      if (targetChat.source === "Telegram" && !targetChat.username) {
        await ensureTelegramUsername(targetChat);
      }
      const share = chatShareLink(targetChat, accountUrlFor(targetChat));
      if (!share) return;
      try {
        await host.copyText(share.url);
        copiedChatLinkId = targetChat.id;
        clearTimeout(copiedChatLinkTimer);
        copiedChatLinkTimer = setTimeout(() => {
          if (copiedChatLinkId === targetChat.id) {
            copiedChatLinkId = "";
            if (!signal.aborted) draw();
          }
        }, 1800);
        draw();
      } catch (err) {
        report(err);
      }
      return;
    }
    if (action === "copy-thread-link") {
      const targetChat = selected();
      const targetThreadId = v || thread;
      const url =
        targetChat && targetThreadId
          ? buildRocketLink(accountUrlFor(targetChat), targetChat, { threadId: targetThreadId })
          : undefined;
      if (!url) return;
      try {
        await host.copyText(url);
        copiedThreadLinkId = targetThreadId;
        clearTimeout(copiedThreadLinkTimer);
        copiedThreadLinkTimer = setTimeout(() => {
          if (copiedThreadLinkId === targetThreadId) {
            copiedThreadLinkId = "";
            if (!signal.aborted) draw();
          }
        }, 1800);
        draw();
      } catch (err) {
        report(err);
      }
      return;
    }
    if (action === "open-chat-notifications") {
      const targetId = v || history.id;
      roomMenu = "";
      folderMenu = null;
      if (!targetId) return;
      notifModal = { scope: "chat", id: targetId };
      void loadChatNotificationExplain(targetId);
      draw();
      return;
    }
    if (action === "notif-modal-close") {
      notifModal = null;
      draw();
      return;
    }
    if (action === "notif-modal-clear") {
      if (!notifModal) return;
      if (notifModal.scope === "folder") {
        const fid = notifModal.id;
        await run(async () => {
          await api("folders/" + encodeURIComponent(fid), "PATCH", { notifications: null });
          await refresh();
        });
      } else if (notifModal.scope === "chat") {
        const cid = notifModal.id;
        const c = snapshot.chats.find((chat) => chat.id === cid);
        await run(async () => {
          await api(chatPath(cid), "PATCH", {
            muteUntil: null,
            notifications: null,
            showPreviews: null,
            sound: null,
            urgency: null,
            notificationExceptions: null,
            notificationSchedule: null,
            aiTriage: null,
            aiPrompt: null,
          });
          await refresh(c?.accountId);
          void loadChatNotificationExplain(cid);
        });
      }
      return;
    }
    if (action.startsWith("folder-")) {
      folderMenu = null;
      if (action === "folder-native") {
        accountTools.close();
        telegramManagement.openFolders(v);
        return;
      }
      await folders.act(action, v, selected());
      return;
    }
    if (action.startsWith("fmodal-notif-")) {
      const modal = notifModal;
      if (modal?.scope !== "folder") return;
      const folderObj = snapshot.folders.find((f) => f.id === modal.id);
      if (!folderObj) return;
      const sub = action.slice("fmodal-notif-".length);
      const nextPolicy: NotificationPolicy = structuredClone(folderObj.notifications ?? {});
      if (sub === "mode") nextPolicy.mode = v ? (v as NotificationMode) : null;
      else if (sub === "mute") {
        if (v === "inherit") {
          nextPolicy.muted = null;
          nextPolicy.muteUntil = null;
        } else if (v === "unmute") {
          nextPolicy.muted = false;
          nextPolicy.muteUntil = null;
        } else if (v === "always") {
          nextPolicy.muted = true;
          nextPolicy.muteUntil = null;
        } else if (v === "1h") {
          nextPolicy.muted = true;
          nextPolicy.muteUntil = Date.now() + 3600_000;
        } else if (v === "8h") {
          nextPolicy.muted = true;
          nextPolicy.muteUntil = Date.now() + 8 * 3600_000;
        }
      } else if (sub === "sound") {
        nextPolicy.sound = v === "on" ? true : v === "off" ? false : null;
      } else if (sub === "previews") {
        nextPolicy.showPreviews = v === "on" ? true : v === "off" ? false : null;
      } else if (sub === "ex-toggle") {
        nextPolicy.exceptions = toggleExceptionField(
          nextPolicy.exceptions,
          v as keyof NotificationExceptions,
        );
      } else if (sub === "sched-mode") {
        nextPolicy.schedule = updateScheduleMode(nextPolicy.schedule, v);
      } else if (sub === "sched-preset") {
        nextPolicy.schedule = applySchedulePreset(nextPolicy.schedule, v);
      } else if (sub === "sched-day") {
        nextPolicy.schedule = toggleScheduleDay(nextPolicy.schedule, Number(v));
      } else if (sub === "sched-allow-ex" && nextPolicy.schedule) {
        nextPolicy.schedule = {
          ...nextPolicy.schedule,
          allowExceptionsDuringQuiet: !nextPolicy.schedule.allowExceptionsDuringQuiet,
        };
      } else if (sub === "ai-mode") {
        nextPolicy.aiTriage = v === "inherit" ? null : (v as AiTriageMode);
      }
      const hasAny = Object.values(nextPolicy).some((val) => val !== undefined && val !== null);
      await run(async () => {
        await api("folders/" + encodeURIComponent(folderObj.id), "PATCH", {
          notifications: hasAny ? nextPolicy : null,
        });
        await refresh();
      });
      return;
    }
    if (action.startsWith("global-notif-")) {
      const sub = action.slice("global-notif-".length);
      if (sub === "log-refresh") {
        await loadNotificationLog();
        return;
      }
      if (sub === "test-send") {
        await run(async () => {
          await api("notifications/send", "POST", {
            title: "DerpMessenger",
            body: "Test desktop notification",
            urgency: "normal",
            sound: snapshot.settings.sound ?? true,
          });
          await loadNotificationLog();
        });
        return;
      }
      await run(async () => {
        const cur = snapshot.settings;
        let patch: Record<string, unknown> | undefined;
        if (sub === "mode") {
          patch = { notifications: v as NotificationMode };
        } else if (sub === "sound") {
          patch = { sound: v === "on" };
        } else if (sub === "previews") {
          patch = { showPreviews: v === "on" };
        } else if (sub === "ex-toggle") {
          patch = {
            notificationExceptions: toggleExceptionField(
              cur.notificationExceptions,
              v as keyof NotificationExceptions,
            ),
          };
        } else if (sub === "sched-mode") {
          patch = { notificationSchedule: updateScheduleMode(cur.notificationSchedule, v) };
        } else if (sub === "sched-preset") {
          patch = { notificationSchedule: applySchedulePreset(cur.notificationSchedule, v) };
        } else if (sub === "sched-day") {
          patch = { notificationSchedule: toggleScheduleDay(cur.notificationSchedule, Number(v)) };
        } else if (sub === "sched-allow-ex" && cur.notificationSchedule) {
          patch = {
            notificationSchedule: {
              ...cur.notificationSchedule,
              allowExceptionsDuringQuiet: !cur.notificationSchedule.allowExceptionsDuringQuiet,
            },
          };
        } else if (sub === "ai-mode") {
          patch = {
            aiTriage: {
              ...(cur.aiTriage ?? {}),
              enabled: v !== "off",
              mode: v as AiTriageMode,
            },
          };
        } else if (sub === "ai-backend") {
          patch = {
            aiTriage: {
              ...(cur.aiTriage ?? {}),
              enabled: true,
              backend: v as AiTriageBackend,
            },
          };
        }
        if (patch) {
          if (patch.aiTriage && typeof patch.aiTriage === "object") {
            const { apiKeySet: _ignored, ...rest } = patch.aiTriage as Record<string, unknown>;
            patch.aiTriage = rest;
          }
          snapshot.settings = await api<Settings>("settings", "PATCH", patch);
          draw();
        }
      });
      return;
    }
    if (action.startsWith("chat-notif-")) {
      const modal = notifModal;
      const c =
        modal?.scope === "chat" ? snapshot.chats.find((chat) => chat.id === modal.id) : selected();
      if (!c) return;
      const sub = action.slice("chat-notif-".length);
      await run(async () => {
        let patch: Record<string, unknown> | undefined;
        if (sub === "mode") {
          patch = { notifications: v || null };
        } else if (sub === "mute") {
          if (v === "inherit" || v === "unmute") {
            patch = { muted: false, muteUntil: null };
          } else if (v === "always") {
            patch = { muted: true, muteUntil: null };
          } else if (v === "1h") {
            patch = { muteUntil: Date.now() + 3600_000 };
          } else if (v === "8h") {
            patch = { muteUntil: Date.now() + 8 * 3600_000 };
          }
        } else if (sub === "sound") {
          patch = { sound: v === "on" ? true : v === "off" ? false : null };
        } else if (sub === "previews") {
          patch = { showPreviews: v === "on" ? true : v === "off" ? false : null };
        } else if (sub === "ex-toggle") {
          patch = {
            notificationExceptions: toggleExceptionField(
              c.notificationExceptions,
              v as keyof NotificationExceptions,
            ),
          };
        } else if (sub === "sched-mode") {
          patch = { notificationSchedule: updateScheduleMode(c.notificationSchedule, v) };
        } else if (sub === "sched-preset") {
          patch = { notificationSchedule: applySchedulePreset(c.notificationSchedule, v) };
        } else if (sub === "sched-day") {
          patch = { notificationSchedule: toggleScheduleDay(c.notificationSchedule, Number(v)) };
        } else if (sub === "sched-allow-ex" && c.notificationSchedule) {
          patch = {
            notificationSchedule: {
              ...c.notificationSchedule,
              allowExceptionsDuringQuiet: !c.notificationSchedule.allowExceptionsDuringQuiet,
            },
          };
        } else if (sub === "ai-mode") {
          patch = { aiTriage: v === "inherit" ? null : (v as AiTriageMode) };
        }
        if (patch) {
          await api(chatPath(c.id), "PATCH", patch);
          await refresh(c.accountId);
          void loadChatNotificationExplain(c.id);
        }
      });
      return;
    }
    if (action !== "message-menu" && action !== "reaction") menu = "";
    switch (action) {
      case "rocket-block":
        await rocketInteractions.activate(v, b.dataset.kitValue ?? "");
        return;
      case "rocket-open-dm": {
        let targetAccountId = "",
          targetUsername = "",
          targetName = "";
        try {
          [targetAccountId, targetUsername, targetName] = JSON.parse(v) as [string, string, string];
        } catch {
          return;
        }
        if (!targetAccountId || !targetUsername) return;
        const lowerUser = targetUsername.toLowerCase();
        const existing = snapshot.chats.find((chat) => {
          if (chat.accountId !== targetAccountId || chat.type !== "Direct message") return false;
          if (chat.avatar) {
            const match = /[?&]u=([^&]+)/.exec(chat.avatar);
            if (match) {
              try {
                if (decodeURIComponent(match[1]).toLowerCase() === lowerUser) return true;
              } catch {}
            }
          }
          return Boolean(targetName && chat.name === targetName);
        });
        if (existing) {
          choose(existing.id);
          return;
        }
        const res = await api<{ chatId?: string }>(
          "accounts/" + encodeURIComponent(targetAccountId) + "/rocket-dm",
          "POST",
          { username: targetUsername },
        );
        await refresh(targetAccountId);
        if (res?.chatId) choose(res.chatId);
        return;
      }
      case "rocket-videoconf-join": {
        const cid = history.id;
        if (!cid || !v) return;
        const fallbackUrl = safeLink(b.dataset.url || "");
        const popup = window.open("about:blank", "_blank");
        if (popup) popup.opener = null;
        try {
          const joined = await api<{ url?: string }>(
            chatPath(cid, "/video-conference/" + encodeURIComponent(v) + "/join"),
            "POST",
            {},
          );
          const url = safeLink(joined?.url) || fallbackUrl;
          if (!url) throw new Error("Video conference link unavailable");
          if (popup && !popup.closed) popup.location.replace(url);
          else window.open(url, "_blank", "noopener,noreferrer");
        } catch (err) {
          let url = fallbackUrl;
          if (!url) {
            const info = await api<{ url?: string }>(
              chatPath(cid, "/video-conference/" + encodeURIComponent(v)),
            ).catch(() => undefined);
            url = safeLink(info?.url);
          }
          if (url) {
            if (popup && !popup.closed) popup.location.replace(url);
            else window.open(url, "_blank", "noopener,noreferrer");
          } else {
            popup?.close();
            report(err);
          }
        }
        return;
      }
      case "rocket-dismiss":
        await rocketInteractions.dismiss();
        return;
      case "rocket-picker":
        await rocketInteractions.openPicker(v);
        return;
      case "rocket-pick":
        await rocketInteractions.pick(v);
        return;
      case "rocket-picked":
        await rocketInteractions.pick();
        return;
      case "rocket-submit":
        await rocketInteractions.finish("submit");
        return;
      case "rocket-confirm":
        await rocketInteractions.confirm();
        return;
      case "room":
        choose(v);
        return;
      case "list":
        showDialogs();
        panel = "";
        cancelSearch();
        searchOpen = false;
        break;
      case "folder":
        topics.reset();
        folder = v;
        archive = false;
        showDialogs();
        persistViewState();
        break;
      case "archive-list":
        archive = !archive;
        folder = "";
        persistViewState();
        break;
      case "unread-filter":
        unreadOnly = !unreadOnly;
        persistViewState();
        break;
      case "toggle-tg":
        if (!tgCollapsed && !rcCollapsed && splitRatio <= 0.001) {
          splitRatio = 0.5;
        } else {
          tgCollapsed = !tgCollapsed;
        }
        persistSidebarSplit();
        break;
      case "toggle-rc":
        if (!tgCollapsed && !rcCollapsed && splitRatio >= 0.999) {
          splitRatio = 0.5;
        } else {
          rcCollapsed = !rcCollapsed;
        }
        persistSidebarSplit();
        break;
      case "archive-tg":
        tgArchive = !tgArchive;
        if (tgCollapsed) {
          tgCollapsed = false;
          persistSidebarSplit();
        }
        break;
      case "archive-rc":
        rcArchive = !rcArchive;
        if (rcCollapsed) {
          rcCollapsed = false;
          persistSidebarSplit();
        }
        break;
      case "account-filter":
        nativeRail.close();
        topics.reset();
        account = v;
        void loadNativeRail();
        folder = "";
        persistViewState();
        break;
      case "topics-open":
        await topics.list();
        return;
      case "topics-close":
        topics.reset();
        break;
      case "topic-more":
        await topics.list(true);
        return;
      case "latest":
        if (history.anchor) {
          const cid = history.id;
          await history.latest();
          if (history.id === cid) scrollEnd(cid, "");
        } else {
          nearEnd = true;
          const el = root.querySelector<HTMLElement>(".timeline");
          if (el) {
            const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
            el.scrollTo({ top: el.scrollHeight, behavior: reduced ? "auto" : "smooth" });
          }
          markVisibleHistoryRead();
        }
        return;
      case "topic-older":
        await loadOlderTimeline(false);
        return;
      case "topic":
        list = false;
        await topics.select(v);
        return;
      case "topic-manage":
        topics.managing = true;
        break;
      case "topic-dismiss":
        topics.managing = topics.deleting = false;
        break;
      case "topic-delete":
        topics.deleting = true;
        break;
      case "topic-change":
        await run(() => topics.change(v));
        return;
      case "topic-create":
        topics.creating = true;
        draw();
        focus("[data-form=topic-create] input");
        return;
      case "forward":
        forwarding = v;
        menu = "";
        draw();
        focus(".forward-dialog input[type='search']");
        return;
      case "create-room":
        error = "";
        creatingRoom = v;
        break;
      case "action-dismiss":
        inlineSwitch = undefined;
        forwarding = creatingRoom = "";
        break;
      case "panel":
        if (v === "media") {
          const c = selected();
          if (c) {
            void sharedMedia.open(c).catch(report);
            return;
          }
        }
        if (panel === v) closePanel(true);
        else openPanel(v as Panel);
        return;
      case "close-panel":
        closePanel();
        return;
      case "telegram-qr":
        if (authState === "qr") return;
        await beginQr();
        return;
      case "reconnect-account": {
        const entry = snapshot.accounts.find((a) => a.id === v);
        if (!entry) return;
        cancelQr();
        error = "";
        login = entry.source === "Telegram" ? "telegram" : "rocket";
        authFlow = "";
        authState = "phone";
        authError = "";
        openPanel("accounts");
        break;
      }
      case "login-provider":
        cancelQr();
        error = "";
        login = v as Login;
        authFlow = "";
        authState = "phone";
        authError = "";
        break;
      case "chat-admin":
        if (v === "management" && selected()?.source === "Telegram") {
          telegramManagement.openChat(selected()!);
          return;
        }
        await chatAdmin.open(v as Exclude<typeof chatAdmin.page, "">);
        return;
      case "admin-close":
        chatAdmin.close();
        break;
      case "admin-more":
        if (chatAdmin.page) await chatAdmin.open(chatAdmin.page, true);
        return;
      case "join-approve":
      case "join-decline":
        await run(() => chatAdmin.resolve(v, action === "join-approve"));
        return;
      case "copy-code":
        await host.copyText(v);
        {
          const label = b.querySelector("span:last-child");
          if (label) {
            const prev = label.textContent;
            label.textContent = "Copied";
            window.setTimeout(() => {
              if (label.isConnected) label.textContent = prev;
            }, 1400);
          }
        }
        return;
      case "toggle-deleted-content": {
        if (history.id && v) {
          const key = `${history.id}:${v}`;
          if (expandedDeleted.has(key)) expandedDeleted.delete(key);
          else expandedDeleted.add(key);
          menu = "";
          draw();
        }
        return;
      }
      case "copy-message": {
        const message = getMessage(v);
        const source =
          message &&
          (message.kind === "removed" || message.raw?.t === "rm") &&
          message.deletedContent
            ? message.deletedContent
            : message;
        draw();
        if (source)
          await host.copyText(
            messageTextForClipboard({
              body: source.text,
              richMessage: source.richMessage,
            }),
          );
        return;
      }
      case "copy-message-link": {
        const targetChat = selected();
        const message = getMessage(v);
        menu = "";
        draw();
        if (!targetChat || !message) return;
        const isThreadRoot =
          (panel === "thread" && thread === message.id) ||
          Boolean(!message.parent && (message.comments?.count || message.raw?.tcount));
        const url = buildRocketLink(
          accountUrlFor(targetChat),
          targetChat,
          message.parent
            ? { threadId: message.parent, messageId: message.id }
            : isThreadRoot
              ? { threadId: message.id }
              : { messageId: message.id },
        );
        if (!url) return;
        try {
          await host.copyText(url);
          const noticeText = isThreadRoot ? "Thread link copied" : "Message link copied";
          botNotice = noticeText;
          botUrl = "";
          clearTimeout(copyNoticeTimer);
          copyNoticeTimer = setTimeout(() => {
            if (botNotice === noticeText && !botUrl) {
              botNotice = "";
              if (!signal.aborted) draw();
            }
          }, 2000);
          draw();
        } catch (err) {
          report(err);
        }
        return;
      }
      case "copy-invite":
        await host.copyText(v);
        botNotice = "Copied";
        break;
      case "account-tools":
        await accountTools.open(v);
        return;
      case "account-page":
        await accountTools.open(accountTools.account, v as "profile" | "devices" | "privacy");
        return;
      case "account-terminate":
        accountTools.terminate = v;
        break;
      case "account-tools-close":
        accountTools.close();
        break;
      case "open-widget":
        widgetMessage = v;
        break;
      case "close-widget":
        widgetMessage = "";
        break;
      case "poll-create":
        botDialogs.clear();
        botDialogs.poll = true;
        break;
      case "bot-dialog-close":
        botDialogs.clear();
        break;
      case "bot-commands":
        await run(async () => {
          const r = await api<{
            commands: import("../telegram/src/telegram/types").TelegramBotCommand[];
          }>(chatPath(history.id, "/bot"), "POST", { action: "commands" });
          botDialogs.clear();
          botDialogs.commands = r.commands;
        });
        return;
      case "choose-command":
        botDialogs.clear();
        setComposerDraft("/" + v, "main");
        panel = "";
        activeComposerScope = "main";
        focus(composerSelector("main"), true);
        break;
      case "clear-bot":
        botNotice = botUrl = "";
        break;
      case "bot-toggle":
        hiddenKeyboard = hiddenKeyboard === v ? "" : v;
        break;
      case "insert-command":
        setComposerDraft(v, "main");
        focus(composerSelector("main"), true);
        break;
      case "bot-start":
        await run(async () => {
          await api(chatPath(history.id, "/bot"), "POST", { action: "start" });
          await updateLists();
        });
        return;
      case "rich-bot":
      case "bot": {
        const rich = action === "rich-bot" ? JSON.parse(v) : undefined;
        const [mid, r, col] = rich
          ? [b.closest<HTMLElement>("[data-message]")?.dataset.message, rich.row, rich.column]
          : JSON.parse(v);
        if (!mid) return;
        const m = getMessage(mid);
        const command = rich || selectedButton(m, r, col);
        if (!command) return;
        if (["url-auth", "web-app", "simple-web-app"].includes(command.kind)) {
          await run(async () => {
            const answer = await api<
              { url?: string; message?: string; kind?: string; sessionId?: string } & Partial<
                Omit<NonNullable<BotDialogs["consent"]>, "kind">
              >
            >(chatPath(history.id, "/bot"), "POST", {
              action: command.kind === "simple-web-app" ? "web-app" : command.kind,
              messageId: Number(mid),
              row: r,
              column: col,
            });
            if (answer.kind === "request" && answer.domain) {
              botDialogs.consent = answer as NonNullable<BotDialogs["consent"]>;
              botDialogs.pointer = { messageId: Number(mid), row: r, column: col };
              return;
            }
            const url = safeLink(
              answer.url || (answer.kind === "default" ? command.url : undefined),
            );
            if (url) {
              if (command.kind !== "url-auth" && answer.sessionId) {
                miniApp.open({
                  id: answer.sessionId,
                  url,
                  chat: history.id,
                  title: command.text,
                  simple: command.kind === "simple-web-app",
                });
              } else {
                botNotice = new URL(url).hostname;
                botUrl = url;
              }
            } else if (answer.message) botNotice = answer.message;
          });
          return;
        }
        if (command.kind === "callback") {
          await run(async () => {
            const answer = await api<{ message?: string; url?: string }>(
              chatPath(history.id, "/bot"),
              "POST",
              { action: "callback", messageId: Number(mid), row: r, column: col },
            );
            botNotice = answer.message || (answer.url ? "Open link" : "");
            botUrl = safeLink(answer.url) || "";
          });
          return;
        }
        if (command.kind === "text") {
          await submitMessage(undefined, command.text);
          if (m?.botKeyboard?.singleUse) hiddenKeyboard = mid;
        }
        if (command.kind === "copy") {
          await host.copyText(command.copyText || command.text);
          botNotice = "Copied";
        }
        if (command.kind === "switch-inline") {
          if (!command.samePeer) {
            inlineSwitch =
              (command.botUsername ? "@" + command.botUsername + " " : "") + (command.query || "");
            break;
          }
          setComposerDraft(
            (command.botUsername ? "@" + command.botUsername + " " : "") + (command.query || ""),
            "main",
          );
          focus(composerSelector("main"), true);
        }
        if (command.kind === "url") {
          const url = safeLink(command.url);
          if (url) {
            botNotice = new URL(url).hostname;
            botUrl = url;
          }
        }
        break;
      }
      case "clear-error":
        error = "";
        break;
      case "setting":
        await run(async () => {
          const patch: Partial<Settings> =
            v === "density"
              ? { density: snapshot.settings.density === "compact" ? "comfortable" : "compact" }
              : { theme: snapshot.settings.theme === "dark" ? "light" : "dark" };
          await api("settings", "PATCH", patch);
          await refresh();
        });
        return;
      case "chat-setting": {
        const c = contextRoom ? snapshot.chats.find((chat) => chat.id === contextRoom) : selected();
        if (!c || !["archived", "muted", "pinned"].includes(v)) return;
        const field = v as "archived" | "muted" | "pinned";
        if (field === "pinned" && c.source !== "Telegram") return;
        const actionKey = `chat-setting:${c.id}:${field}`;
        if (pendingActions.has(actionKey)) return;
        pendingActions.add(actionKey);
        const prev = Boolean(c[field]);
        const next = !prev;
        c[field] = next;
        draw();
        try {
          if (field === "pinned") {
            await api(chatPath(c.id, "/telegram"), "POST", {
              action: "pin-dialog",
              selected: next,
            });
          } else {
            await api(chatPath(c.id), "PATCH", { [field]: next });
          }
          void refresh(c.accountId);
        } catch (err) {
          c[field] = prev;
          const live = snapshot.chats.find((chat) => chat.id === c.id);
          if (live) live[field] = prev;
          draw();
          report(err);
        } finally {
          pendingActions.delete(actionKey);
        }
        return;
      }
      case "attach":
      case "replace-edit-media": {
        const form = b.closest("form");
        const scope = scopeFromElement(form ?? b);
        activeComposerScope = scope;
        (
          form?.querySelector<HTMLInputElement>("[name=attachment]") ??
          root.querySelector<HTMLInputElement>(
            `.composer[data-composer-scope="${scope}"] [name=attachment]`,
          ) ??
          root.querySelector<HTMLInputElement>("[name=attachment]")
        )?.click();
        return;
      }
      case "cancel-upload":
        if (v) await mediaUploads.cancel(v);
        else transfer?.controller.abort();
        break;
      case "start-recording":
        await startCapture(scopeFromElement(b), v === "round-video" ? "round-video" : "voice");
        break;
      case "stop-recording":
        stopCapture(v);
        break;
      case "cancel-recording":
        cancelCapture();
        break;
      case "voice-to-text": {
        const scope = scopeFromElement(b);
        const file = files.get(draftKey(scope))?.[0];
        if (file) await dictate(scope, file);
        break;
      }
      case "cancel-dictation":
        cancelDictation();
        break;
      case "edit-image": {
        const scope = scopeFromElement(b);
        activeComposerScope = scope;
        imageIndex = Number(v);
        imageEditKey = draftKey(scope);
        break;
      }
      case "set-attach-mode": {
        const mode: StagedSendMode = v === "file" ? "file" : "media";
        const scope = scopeFromElement(b);
        activeComposerScope = scope;
        const key = draftKey(scope);
        for (const f of files.get(key) ?? []) {
          const existing = mediaKinds.get(f);
          if (existing === "voice" || existing === "round-video") continue;
          if (isMediaCapableFile(f)) mediaKinds.set(f, mode);
        }
        break;
      }
      case "toggle-file-mode": {
        const scope = scopeFromElement(b);
        activeComposerScope = scope;
        const key = draftKey(scope);
        const f = (files.get(key) ?? [])[Number(v)];
        if (f && isMediaCapableFile(f)) {
          mediaKinds.set(f, effectiveFileMode(f) === "file" ? "media" : "file");
        }
        break;
      }
      case "clear-files": {
        const scope = scopeFromElement(b);
        activeComposerScope = scope;
        const key = draftKey(scope);
        for (const file of files.get(key) ?? []) revokeFilePreviewUrl(file);
        files.delete(key);
        break;
      }
      case "unstage": {
        const scope = scopeFromElement(b);
        activeComposerScope = scope;
        const key = draftKey(scope);
        const indexToRemove = Number(v);
        const current = files.get(key) ?? [];
        const removed = current[indexToRemove];
        if (removed) revokeFilePreviewUrl(removed);
        const next = current.filter((_, index) => index !== indexToRemove);
        if (next.length) files.set(key, next);
        else files.delete(key);
        break;
      }
      case "pin":
      case "star": {
        const m = getMessage(v);
        if (!m) return;
        const cid = history.id;
        const actionKey = `${action}:${v}`;
        if (!cid || pendingActions.has(actionKey)) return;
        const pins = pinReads.peek(cid)?.value;
        const pinned = pins ? pins.some((pin) => pin.id === v) : Boolean(m.pinned || m.raw?.pinned);
        const nextSelected = action === "pin" ? !pinned : !m.starred;
        pendingActions.add(actionKey);
        const prevPinned = m.pinned;
        const prevStarred = m.starred;
        if (action === "pin") m.pinned = nextSelected;
        else m.starred = nextSelected;
        draw();
        try {
          await api(chatPath(cid, "/messages/" + encodeURIComponent(v)) + "/" + action, "PUT", {
            selected: nextSelected,
          });
          if (action === "pin") {
            pinReads.invalidate(cid);
            if (history.id === cid) loadPins(cid);
          }
          history.invalidate(cid);
          if (history.id === cid) {
            void (async () => {
              await history.reload();
              if (history.id !== cid) return;
              if (topics.active) await topics.select(topics.active);
              if (panel === "thread" && thread) await loadThread();
              if (panel === "pinned" || panel === "starred") openPanel(panel);
            })().catch(() => {});
          }
        } catch (err) {
          if (action === "pin") m.pinned = prevPinned;
          else m.starred = prevStarred;
          draw();
          report(err);
        } finally {
          pendingActions.delete(actionKey);
        }
        return;
      }
      case "retry-queued":
      case "cancel-queued":
        if (v && sends.localSends.get(v)?.message.id.startsWith("upload:")) {
          if (action === "retry-queued") mediaUploads.retry(v);
          else await mediaUploads.cancel(v);
          draw();
          return;
        }
        if (sends.localSends.has(v)) {
          if (sends.localSends.get(v)?.message.delivery !== "sending") {
            if (action === "retry-queued") deliverLocal(v);
            else {
              retryOnReconnect.delete(v);
              clearLocalRetryTimer(v);
              sends.cancelLocal(v);
              removePendingSend(v);
            }
            draw();
          }
          return;
        }
        await run(async () => {
          const cid = history.id;
          await api(
            chatPath(cid, "/outbox/" + encodeURIComponent(v)),
            action === "retry-queued" ? "POST" : "DELETE",
          );
          queueReads.invalidate(cid);
          if (history.id === cid) await loadQueue();
        });
        return;
      case "read":
      case "unread": {
        const targetId = v || history.id;
        if (!targetId) return;
        const actionKey = `read-state:${targetId}`;
        if (pendingActions.has(actionKey)) return;
        pendingActions.add(actionKey);
        const liveChat = snapshot.chats.find((c) => c.id === targetId);
        const wasManuallyUnread = manuallyUnreadChats.has(targetId);
        const prevState = liveChat
          ? {
              unread: liveChat.unread,
              unreadMark: liveChat.unreadMark,
              unreadThreads: liveChat.unreadThreads ? [...liveChat.unreadThreads] : undefined,
              unreadReactions: liveChat.unreadReactions,
              unreadMentions: liveChat.unreadMentions,
              userMentions: liveChat.userMentions,
              groupMentions: liveChat.groupMentions,
            }
          : undefined;
        const prevThreadsList = targetId === history.id ? threadsList : undefined;
        if (action === "read" && liveChat) {
          manuallyUnreadChats.delete(targetId);
          if (liveChat.lastMessage?.id) {
            lastReadHead.set(targetId, { headId: String(liveChat.lastMessage.id), at: Date.now() });
          }
          const now = Date.now();
          for (const tid of liveChat.unreadThreads ?? []) {
            lastReadThreads.set(`${targetId}:${tid}`, now);
          }
          liveChat.unread = 0;
          liveChat.unreadMark = false;
          liveChat.unreadThreads = [];
          liveChat.unreadReactions = 0;
          liveChat.unreadMentions = 0;
          liveChat.userMentions = 0;
          liveChat.groupMentions = 0;
          if (targetId === history.id) {
            threadsList = threadsList.map((m) => ({ ...m, threadUnread: false }));
          }
          updateTab(snapshot.chats);
          draw();
        } else if (action === "unread") {
          lastReadHead.delete(targetId);
          manuallyUnreadChats.add(targetId);
          bumpChatUnreadRevision(targetId);
          if (liveChat) {
            liveChat.unreadMark = true;
            updateTab(snapshot.chats);
            draw();
          }
        }
        try {
          const readMaxId =
            action === "read" &&
            liveChat?.source === "Telegram" &&
            liveChat.lastMessage?.id &&
            /^[1-9]\d*$/.test(String(liveChat.lastMessage.id))
              ? { maxMessageId: String(liveChat.lastMessage.id) }
              : {};
          const payload = action === "read" ? { readThreads: true, ...readMaxId } : {};
          await api(chatPath(targetId, "/" + action), "POST", payload);
          void refresh(liveChat?.accountId);
          if (action === "read" && panel === "threads" && targetId === history.id) {
            void loadThreads(false);
          }
        } catch (err) {
          if (action === "read") {
            lastReadHead.delete(targetId);
            for (const tid of prevState?.unreadThreads ?? []) {
              lastReadThreads.delete(`${targetId}:${tid}`);
            }
            if (wasManuallyUnread) manuallyUnreadChats.add(targetId);
          } else if (action === "unread" && !wasManuallyUnread) {
            manuallyUnreadChats.delete(targetId);
          }
          if (liveChat && prevState) {
            liveChat.unread = prevState.unread;
            liveChat.unreadMark = prevState.unreadMark;
            liveChat.unreadThreads = prevState.unreadThreads;
            liveChat.unreadReactions = prevState.unreadReactions;
            liveChat.unreadMentions = prevState.unreadMentions;
            liveChat.userMentions = prevState.userMentions;
            liveChat.groupMentions = prevState.groupMentions;
          }
          if (prevThreadsList && targetId === history.id) {
            threadsList = prevThreadsList;
          }
          updateTab(snapshot.chats);
          draw();
          report(err);
        } finally {
          pendingActions.delete(actionKey);
        }
        return;
      }
      case "disconnect":
        error = "";
        confirmDisconnect = v;
        break;
      case "delete-confirm":
        error = "";
        confirmDelete = v;
        break;
      case "cancel-confirm":
        confirmDelete = confirmDisconnect = "";
        break;
      case "confirm":
        await run(async () => {
          confirming = true;
          draw();
          try {
            if (confirmDelete) {
              const deletedId = confirmDelete;
              const cid = history.id;
              await api(messageRoute(deletedId) + (v === "self" ? "?scope=self" : ""), "DELETE");
              confirmDelete = "";
              if (cid) {
                history.markMessagesDeleted(cid, [deletedId]);
                markThreadRowsDeleted(cid, [deletedId]);
                liveChatUpdates.delete(cid);
              }
              await updateLists();
            } else if (confirmDisconnect) {
              await api("accounts/" + encodeURIComponent(confirmDisconnect), "DELETE");
              confirmDisconnect = "";
              await refresh();
            }
          } finally {
            confirming = false;
          }
        });
        return;
      case "reply": {
        const inThread = Boolean(b.closest(".thread-body, .inspector") && panel === "thread");
        const scope: ComposerScope = inThread ? "thread" : "main";
        composerState(scope).reply(v);
        activeComposerScope = scope;
        menu = "";
        if (panel !== "thread") panel = "";
        focus(composerSelector(scope));
        break;
      }
      case "cancel-reply": {
        const scope = scopeFromElement(b);
        composerState(scope).replying = "";
        activeComposerScope = scope;
        focus(composerSelector(scope));
        break;
      }
      case "show-pin":
        activePin = v;
        break;
      case "jump-quote": {
        const target = findMessageElement(root, v, true);
        if (target) {
          highlightMessageElement(target, { highlight: true, smooth: true });
        } else {
          const activeId = history.id;
          const activeTopic = topics.active;
          await history.around(v);
          if (history.id !== activeId) return;
          if (activeTopic && topics.active === activeTopic) {
            reconcileAroundWithActiveTopic(v, activeTopic);
          }
          draw();
          requestAnimationFrame(() =>
            highlightMessageElement(findMessageElement(root, v, true), {
              highlight: true,
              smooth: false,
            }),
          );
        }
        return;
      }
      case "jump-forwarded": {
        const msg = getMessage(v);
        if (msg) await openForwardedSource(msg);
        return;
      }
      case "threads-filter":
        threadsFilter = (
          ["all", "following", "unread", "mentions"].includes(v) ? v : "all"
        ) as ThreadsFilter;
        void loadThreads(false);
        return;
      case "threads-more":
        await loadThreads(true);
        return;
      case "retry-threads":
        void loadThreads(false);
        return;
      case "retry-collection":
        if (panel === "members" || panel === "starred" || panel === "pinned") {
          openPanel(panel);
        }
        return;
      case "thread-more":
        await loadOlderThread();
        return;
      case "thread-retry":
        await loadThread(false, 0);
        return;
      case "thread": {
        const cid = history.id;
        saveThreadPosition();
        threadBackToList = panel === "threads";
        thread = v;
        activeComposerScope = "thread";
        const key = JSON.stringify([cid, v]);
        const cached = threadCache.get(key);
        threadNearEnd = !cached || !threadPositions.has(key);
        threadRows = cached ? cached.rows : [];
        threadCursor = cached ? cached.cursor : null;
        if (cached?.rows.length) prewarmMessagesMedia(cached.rows, true);
        openPanel("thread");
        if (cached?.rows.length && threadNearEnd) scrollEnd(cid, v);
        if (!threadNearEnd) {
          requestAnimationFrame(() => {
            const body = root.querySelector<HTMLElement>(".thread-body");
            if (body?.dataset.thread !== v || history.id !== cid || thread !== v || threadNearEnd)
              return;
            threadPositions.restore(key, body);
            threadPin.markProgrammaticScroll(body, true);
          });
        }
        if (!host.isNarrowViewport()) focus(composerSelector("thread"));
        await loadThread();
        if (history.id === cid && panel === "thread" && thread === v && threadNearEnd) {
          scrollEnd(cid, v);
        }
        return;
      }
      case "older":
        await loadOlderTimeline(false);
        return;
      case "retry-newer":
        await history.newer();
        return;
      case "retry-history":
        if (history.id) {
          history.invalidate(history.id);
          await history.reload();
        }
        return;
      case "message-menu":
        menu = menu === v ? "" : v;
        if (menu) menuAnchor = b.getBoundingClientRect();
        break;
      case "edit": {
        const m = getMessage(v);
        if (m && canEditMessage(m, selected())) {
          const inThread = Boolean(
            panel === "thread" &&
            (b.closest(".thread-body, .inspector") ||
              (thread &&
                (m.parent === thread ||
                  (threadRows.some((r) => r.id === m.id) &&
                    !history.messages.some((r) => r.id === m.id))))),
          );
          beginEdit(m, inThread ? "thread" : "main");
        }
        break;
      }
      case "select-edit-media": {
        const scope = scopeFromElement(b);
        const state = composerState(scope);
        const message = getMessage(state.editing);
        if (
          message?.groupedId &&
          !files.get(draftKey(scope))?.length &&
          albumForEdit(message, scope).some((part) => part.id === v)
        ) {
          state.mediaId = v;
          focus(composerSelector(scope));
        }
        break;
      }
      case "cancel-edit": {
        const scope = scopeFromElement(b);
        clearStagedFiles(draftKey(scope));
        drafts.delete(draftKey(scope));
        composerState(scope).edit("");
        activeComposerScope = scope;
        focus(composerSelector(scope));
        break;
      }
      case "poll-vote": {
        const form = root.querySelector<HTMLFormElement>('form[data-poll="' + CSS.escape(v) + '"]');
        if (!form) return;
        const options = new FormData(form).getAll("choice").map(String);
        if (!options.length) return;
        await run(async () => {
          await api(messageRoute(v) + "/poll", "POST", { action: "vote", options });
          await updateLists();
        });
        return;
      }
      case "open-reactions":
        moreReactions = v;
        menu = "";
        expressions.reset();
        break;
      case "close-reactions":
        moreReactions = "";
        break;
      case "reaction": {
        const [id, symbol] = JSON.parse(v);
        const c = selected();
        if (!c) return;
        const e = c.source === "Rocket.Chat" ? rocketReaction(symbol) : symbol;
        const actionKey = `reaction:${c.id}:${id}:${e}`;
        if (pendingActions.has(actionKey)) return;
        pendingActions.add(actionKey);
        const k = JSON.stringify([c.id, id, e]);
        const hadReactionKey = reactions.has(k);
        const prevReactionVal = reactions.get(k);
        const already =
          prevReactionVal ??
          (getMessage(id)?.myEmoji?.includes(e) ||
            !!getMessage(id)?.raw?.reactions?.[e]?.usernames?.includes(
              snapshot.accounts.find((a) => a.id === c.accountId)?.name,
            ));
        const nextReact = !already;
        moreReactions = "";
        menu = "";
        reactions.set(k, nextReact);
        const seen = new Set<Message>();
        const snapshots: Array<{
          msg: Message;
          myEmoji: string[] | undefined;
          emojiCounts: Record<string, number> | undefined;
        }> = [];
        for (const m of messages()) {
          if (m.id !== id || (m.chatId && m.chatId !== c.id) || seen.has(m)) continue;
          seen.add(m);
          snapshots.push({
            msg: m,
            myEmoji: m.myEmoji ? [...m.myEmoji] : undefined,
            emojiCounts: m.emojiCounts ? { ...m.emojiCounts } : undefined,
          });
          const prevMy = m.myEmoji ?? [];
          const hasMine = prevMy.includes(e);
          if (nextReact) {
            if (!hasMine) m.myEmoji = [...prevMy, e];
            const nextCounts = { ...(m.emojiCounts ?? {}) };
            nextCounts[e] = (nextCounts[e] ?? 0) + (hasMine ? 0 : 1);
            m.emojiCounts = nextCounts;
          } else {
            if (hasMine) m.myEmoji = prevMy.filter((item) => item !== e);
            if (m.emojiCounts && e in m.emojiCounts) {
              const nextCounts = { ...m.emojiCounts };
              const nextVal = (nextCounts[e] ?? 1) - 1;
              if (nextVal <= 0) delete nextCounts[e];
              else nextCounts[e] = nextVal;
              m.emojiCounts = nextCounts;
            }
          }
        }
        draw();
        try {
          await api(chatPath(c.id, "/messages/" + encodeURIComponent(id)) + "/reactions", "POST", {
            emoji: e,
            react: nextReact,
          });
          history.invalidate(c.id);
          if (history.id === c.id) {
            void history.reload();
            if (panel === "thread" && thread && threadRows.some((m) => m.id === id)) {
              void loadThread();
            }
          }
        } catch (err) {
          if (hadReactionKey) reactions.set(k, prevReactionVal!);
          else reactions.delete(k);
          for (const snap of snapshots) {
            snap.msg.myEmoji = snap.myEmoji;
            snap.msg.emojiCounts = snap.emojiCounts;
          }
          draw();
          report(err);
        } finally {
          pendingActions.delete(actionKey);
        }
        return;
      }
      case "expression-category":
        expressions.selectCategory(Number(v));
        break;
      case "expression-clear":
        expressions.search("");
        focus('[name="expression-search"]');
        break;
      case "expression-jump": {
        const feed = b.closest(".expression-picker")?.querySelector<HTMLElement>(".sticker-feed");
        if (feed) expressions.jump(feed, Number(v));
        return;
      }
      case "expression-search-mode":
        await expressions.searchIn(v);
        return;
      case "expression-pack":
        expressions.pack = v;
        await expressions.load("stickers");
        return;
      case "expression-tab":
        if (expressions.tab === v) return;
        await expressions.selectTab(v);
        return;
      case "expression-more":
        await expressions.load(expressions.tab, true);
        return;
      case "expression-send": {
        if (!emoji || !expressions.assets.some((item) => item.id === v)) return;
        const loading = b.querySelector<HTMLVideoElement | HTMLImageElement>(
          "[data-preview]:not([src]):not([poster])",
        );
        if (loading) {
          if (loading.dataset.failed)
            showPreview(loading, () => {
              if (loading instanceof HTMLVideoElement) syncGifPlayback();
            });
          return;
        }
        const scope = emojiScope;
        const id = history.id;
        const topic = topics.active;
        const scopedReplying = composerState(scope).replying;
        const parent = scope === "thread" && panel === "thread" ? thread : scopedReplying || topic;
        const reply = scopedReplying;
        emoji = false;
        composerState(scope).replying = "";
        activeComposerScope = scope;
        focus(composerSelector(scope));
        draw();
        try {
          const { message } = await api<{ message?: Message }>(chatPath(id, "/telegram"), "POST", {
            action: "send-sticker",
            stickerId: v,
            ...(parent ? { messageId: Number(parent) } : {}),
            ...(topic ? { topMessageId: Number(topic) } : {}),
          });
          if (message?.id) {
            const row = { ...message, chatId: id };
            history.applyDelivered(id, row);
            applyThreadMessage(id, row);
            draw();
          } else {
            history.invalidate(id);
          }
          // The live stream already schedules history and sidebar refreshes.
          if (!live && history.id === id) await updateLists();
        } catch (reason) {
          expressions.invalidate();
          const state = composerState(scope);
          if (
            history.id === id &&
            !state.replying &&
            !state.editing &&
            topics.active === topic &&
            (scope !== "thread" || thread === parent)
          ) {
            state.replying = reply;
          }
          report(reason);
        }
        return;
      }
      case "emoji": {
        const scope = scopeFromElement(b);
        activeComposerScope = scope;
        if (emoji && emojiScope === scope) {
          emoji = false;
        } else {
          emoji = true;
          emojiScope = scope;
          if (!window.matchMedia("(max-width: 640px), (pointer: coarse)").matches)
            focus(`.composer[data-composer-scope="${scope}"] [name=expression-search]`);
          void expressions.open();
          const c = selected();
          if (c?.source === "Rocket.Chat") loadRocketCustomEmojis(c.accountId);
        }
        break;
      }
      case "insert-emoji": {
        const scope = scopeFromElement(b);
        activeComposerScope = scope;
        const input = composerTextarea(scope);
        if (input) {
          expressions.remember(v);
          input.setRangeText(v, input.selectionStart, input.selectionEnd, "end");
          drafts.set(draftKey(scope), input.value);
          emoji = false;
          focus(composerSelector(scope));
        }
        break;
      }
      case "image":
        image = v;
        imagePreview = null;
        break;
      case "image-url": {
        try {
          const parsed = JSON.parse(v) as { url?: string; name?: string };
          const safe = safeLink(parsed?.url);
          if (safe) {
            image = "";
            imagePreview = { url: safe, name: parsed?.name || "Image" };
          }
        } catch {}
        break;
      }
      case "step-image":
        stepImage(Number(v));
        return;
      case "close-image":
        image = "";
        imagePreview = null;
        break;
      case "attachment": {
        const m = getMessage(v);
        const url = safeLink(m?.attachment);
        if (!m || !url) return;
        if (["image", "photo", "sticker"].includes(m.kind)) image = v;
        else {
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.target = "_blank";
          anchor.rel = "noopener noreferrer";
          anchor.click();
        }
        break;
      }
      case "search-filters":
        filtersOpen = !filtersOpen;
        break;
      case "search-scope":
        searchGlobal = !searchGlobal;
        searchFilters.fromPeerId = "";
        searchCursor = "";
        await find();
        return;
      case "search-more":
        await find(true);
        return;
      case "details-search":
      case "search":
        if (action === "search" && searchOpen) {
          closeSearch();
          break;
        }
        root.querySelector(".inspector.drawer-closing")?.classList.remove("drawer-closing");
        searchGlobal = filtersOpen = false;
        searchCursor = searchWarnings = "";
        for (const key in searchFilters) searchFilters[key] = "";
        searchOpen = true;
        panel = "";
        searchTerm = "";
        searchHits = [];
        focus("[name=term]");
        break;
      case "close-search":
        closeSearch();
        break;
      case "clear-inbox-search":
        query = "";
        focus('.list-controls input[name="search"]');
        break;
      case "search-result": {
        const [id, mid] = JSON.parse(v) as [string, string];
        const result = searchHits.find((m) => m.id === mid && (m.chatId || history.id) === id);
        if (result && !snapshot.chats.some((c) => c.id === id)) {
          report("This chat is not in the workspace.");
          return;
        }
        if (result && id !== history.id) choose(id);
        if (!result) return;
        if (topics.active) await topics.select("");
        if (result.parent && selected()?.source === "Rocket.Chat") {
          thread = result.parent;
          cancelSearch();
          searchOpen = false;
          list = false;
          openPanel("thread");
          await loadThread();
        } else {
          await run(async () => {
            if (!history.messages.some((m) => m.id === mid)) await history.around(mid);
          });
          if (history.id !== id) return;
          if (!getMessage(mid)) {
            error = "This message is no longer available.";
            break;
          }
          searchOpen = !matchMedia("(max-width:640px)").matches;
          list = false;
        }
        draw();
        requestAnimationFrame(() => {
          highlightMessageElement(findMessageElement(root, mid, false), { highlight: true });
        });
        return;
      }
    }
    draw();
  }
  const tryVideoCompatFallback = (video: HTMLVideoElement, forceOnError = false) => {
    if (video.dataset.compatTried === "1") return;
    const rawSrc = video.getAttribute("src") || video.currentSrc || "";
    if (!rawSrc || rawSrc.startsWith("blob:")) return;
    if (!/\/api\/chats\/[^?]+\/messages\/[^?]+\/attachment\b/.test(rawSrc)) return;
    const alreadyCompat = /[?&]compat=h264\b/.test(rawSrc);
    const nonSeekableLiveCompat =
      alreadyCompat && video.readyState >= 1 && video.seekable.length === 0;
    if (alreadyCompat && !nonSeekableLiveCompat) return;
    if (!forceOnError && !nonSeekableLiveCompat && (video.videoWidth > 0 || video.videoHeight > 0))
      return;
    const wasPlaying = !video.paused && !video.ended;
    const resumeAt =
      Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : 0;
    const elDuration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
    const attrDuration = Number(video.dataset.duration);
    const knownDuration =
      elDuration > 0
        ? elDuration
        : Number.isFinite(attrDuration) && attrDuration > 0
          ? attrDuration
          : 0;
    video.dataset.compatTried = "1";
    const nextSrc = buildCompatVideoUrl(rawSrc, knownDuration);
    if (!nextSrc) return;
    const assignDirect = () => {
      markCompatVideoUrl(rawSrc, knownDuration);
      if (wasPlaying || resumeAt > 0 || forceOnError) {
        video.addEventListener(
          "loadedmetadata",
          () => {
            if (resumeAt > 0 && Number.isFinite(video.duration) && resumeAt < video.duration) {
              try {
                video.currentTime = resumeAt;
              } catch {}
            }
            if (wasPlaying || forceOnError) void video.play().catch(() => {});
          },
          { once: true },
        );
      }
      // Let the vDOM update `src` once so subsequent draw() calls see no diff and never reload the video.
      draw();
    };
    void attachMseCompatVideo(video, nextSrc, {
      knownDuration,
      resumeAt,
      autoplay: wasPlaying || forceOnError,
      // Do NOT change resolveVideoUrl while MSE owns `video.src = blob:...`, otherwise the next
      // draw() sees a vNode src diff and calls setAttribute("src", blobUrl), reloading MediaSource
      // and triggering MEDIA_ELEMENT_ERROR: Format error!
      onObjectUrl: (objectUrl) => {
        if (!objectUrl && !video.isConnected) {
          markCompatVideoUrl(rawSrc, knownDuration);
        }
      },
      onFallbackDirect: assignDirect,
    });
  };
  root.addEventListener(
    "play",
    (event) => {
      const target = event.target;
      if (!(target instanceof HTMLVideoElement)) return;
      if (target.readyState >= 1) {
        if (
          (target.videoWidth === 0 && target.videoHeight === 0) ||
          (/[?&]compat=h264\b/.test(target.getAttribute("src") || "") &&
            target.seekable.length === 0)
        ) {
          tryVideoCompatFallback(target, false);
        }
      } else if (target.dataset.compatPlayBound !== "1") {
        target.dataset.compatPlayBound = "1";
        target.addEventListener(
          "loadedmetadata",
          () => {
            delete target.dataset.compatPlayBound;
            if (
              !target.paused &&
              ((target.videoWidth === 0 && target.videoHeight === 0) ||
                (/[?&]compat=h264\b/.test(target.getAttribute("src") || "") &&
                  target.seekable.length === 0))
            ) {
              tryVideoCompatFallback(target, false);
            }
          },
          { once: true },
        );
      }
    },
    { capture: true, signal },
  );
  root.addEventListener(
    "loadedmetadata",
    (event) => {
      const target = event.target;
      if (!(target instanceof HTMLVideoElement)) return;
      if (target.videoWidth > 0 && target.videoHeight > 0) {
        rememberMediaDims(
          target.getAttribute("src") || target.currentSrc || target.src,
          target.videoWidth,
          target.videoHeight,
        );
        if (target.dataset.videoPending === "true") {
          const threadBody = target.closest<HTMLElement>(".thread-body");
          const threadAnchor =
            threadBody &&
            thread &&
            !threadNearEnd &&
            threadBody.scrollHeight - threadBody.scrollTop - threadBody.clientHeight > 40
              ? captureScrollAnchor(threadBody, thread)
              : undefined;
          const box = fitMediaBox(target.videoWidth, target.videoHeight, 400, 360, 240);
          if (box) {
            target.style.width = box.width + "px";
            target.style.aspectRatio = `${box.width}/${box.height}`;
          }
          delete target.dataset.videoPending;
          if (threadAnchor) {
            const shift = restoreScrollAnchor(threadAnchor, thread);
            if (threadBody) threadPin.markProgrammaticScroll(threadBody, Math.abs(shift) >= 0.5);
          }
        }
      }
      if (target.dataset.autoMuted === "1") {
        target.muted = true;
        target.defaultMuted = true;
        target.loop = true;
      }
      if (
        target.videoWidth === 0 &&
        target.videoHeight === 0 &&
        (target.autoplay || target.dataset.autoMuted === "1" || !target.paused)
      ) {
        tryVideoCompatFallback(target, false);
        return;
      }
      if (
        target.dataset.autoMuted === "1" &&
        target.videoWidth > 0 &&
        target.paused &&
        (!Number.isFinite(target.duration) || target.duration > 0.1)
      ) {
        void target.play().catch(() => {});
      }
    },
    { capture: true, signal },
  );
  root.addEventListener(
    "loadeddata",
    (event) => {
      const target = event.target;
      if (!(target instanceof HTMLVideoElement)) return;
      if (target.dataset.autoMuted === "1") {
        target.muted = true;
        target.defaultMuted = true;
        if (
          target.videoWidth > 0 &&
          target.paused &&
          (!Number.isFinite(target.duration) || target.duration > 0.1)
        ) {
          void target.play().catch(() => {});
        }
      }
      if (
        (!target.paused || target.autoplay || target.dataset.autoMuted === "1") &&
        target.videoWidth === 0 &&
        target.videoHeight === 0
      ) {
        tryVideoCompatFallback(target, false);
      }
    },
    { capture: true, signal },
  );
  root.addEventListener(
    "error",
    (event) => {
      const target = event.target;
      if (
        target instanceof HTMLImageElement &&
        target.classList.contains("telegram-avatar-image")
      ) {
        target.hidden = true;
        return;
      }
      if (
        target instanceof HTMLVideoElement &&
        (target.error?.code === 3 || target.error?.code === 4)
      ) {
        tryVideoCompatFallback(target, true);
      }
    },
    { capture: true, signal },
  );
  function openRoomMenu(id: string, anchor: DOMRect) {
    menu = "";
    folderMenu = null;
    roomMenu = id;
    menuAnchor = anchor;
    draw();
  }
  function openFolderMenu(id: string, anchor: DOMRect) {
    menu = "";
    roomMenu = "";
    folderMenu = id;
    menuAnchor = anchor;
    draw();
  }
  root.addEventListener(
    "toggle",
    (event) => {
      if (event.target instanceof HTMLElement && event.target.matches(".message-extra")) draw();
    },
    { capture: true, signal },
  );
  root.addEventListener(
    "contextmenu",
    (event) => {
      const target = event.target;
      const folderBtn =
        target instanceof Element
          ? target.closest<HTMLElement>(".folder-rail button[data-action=folder]")
          : null;
      if (folderBtn) {
        event.preventDefault();
        openFolderMenu(
          folderBtn.dataset.value || "",
          new DOMRect(event.clientX, event.clientY, 0, 0),
        );
        return;
      }
      const room =
        target instanceof Element ? target.closest<HTMLElement>(".room[data-action=room]") : null;
      if (room?.dataset.value) {
        event.preventDefault();
        openRoomMenu(room.dataset.value, new DOMRect(event.clientX, event.clientY, 0, 0));
        return;
      }
      roomMenu = "";
      folderMenu = null;
      if (
        !(target instanceof Element) ||
        target.closest("a, button, input, textarea, img, video, audio, [contenteditable=true]")
      )
        return;
      const row = target.closest<HTMLElement>("article[data-message]");
      const id = row?.dataset.message;
      if (!id || !row?.querySelector("[data-action=message-menu]")) return;
      event.preventDefault();
      menu = id;
      menuAnchor = new DOMRect(event.clientX, event.clientY, 0, 0);
      draw();
    },
    { signal },
  );
  root.addEventListener(
    "click",
    (e) => {
      if (
        sharedMedia.isOpen &&
        e.target instanceof HTMLDialogElement &&
        e.target.classList.contains("shared-media-dialog")
      ) {
        sharedMedia.close();
        return;
      }
      if (
        sharedMedia.previewId &&
        e.target instanceof HTMLElement &&
        (e.target.classList.contains("sm-lightbox-stage") ||
          e.target.classList.contains("sm-lightbox-canvas"))
      ) {
        sharedMedia.closePreview();
        return;
      }
      if (
        notifModal &&
        e.target instanceof HTMLDialogElement &&
        e.target.classList.contains("notif-modal-dialog")
      ) {
        notifModal = null;
        draw();
        return;
      }
      if ((e.target as Element).closest(".message-extra summary")) return;
      const b = (e.target as Element).closest<HTMLElement>("[data-action]");
      if (b?.dataset.localAction) return;
      if (b) {
        void doAction(b.dataset.action!, b.dataset.value || "", b).catch(report);
        return;
      }
      if (
        e.button === 0 &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        !e.altKey &&
        e.target instanceof Element
      ) {
        const anchor = e.target.closest<HTMLAnchorElement>("a[href]");
        if (anchor && !anchor.hasAttribute("download") && !anchor.closest(".workspace-notice")) {
          const parsedTg = parseTelegramLink(anchor.href);
          if (parsedTg && (parsedTg.peerId || parsedTg.username || parsedTg.chatInvite)) {
            e.preventDefault();
            void openTelegramLink(anchor.href).catch(report);
            return;
          }
          if (parseRocketLink(anchor.href, snapshot.accounts)) {
            e.preventDefault();
            void openRocketLink(anchor.href).catch(report);
            return;
          }
        }
      }
      if (
        roomMenu ||
        folderMenu !== null ||
        menu ||
        (emoji && !(e.target as Element).closest(".expression-picker"))
      ) {
        roomMenu = menu = "";
        folderMenu = null;
        emoji = false;
        draw();
      }
    },
    { signal },
  );
  const wheelBoundTabBars = new WeakSet<HTMLElement>();
  const bindSharedMediaTabWheel = () => {
    for (const tabs of root.querySelectorAll<HTMLElement>(".sm-tabs")) {
      if (wheelBoundTabBars.has(tabs)) continue;
      wheelBoundTabBars.add(tabs);
      tabs.addEventListener(
        "wheel",
        (e) => {
          if (tabs.scrollWidth <= tabs.clientWidth + 1) return;
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            e.preventDefault();
            tabs.scrollLeft += e.deltaY;
          }
        },
        { passive: false, signal },
      );
    }
  };
  let searchTimer = 0;
  root.addEventListener(
    "input",
    (e) => {
      const el = e.target as HTMLInputElement;
      if (el.closest("[data-local-form]")) return;
      if (
        el.name === "folder-name" ||
        el.name === "folder-search" ||
        el.name?.startsWith("folder-notif-")
      ) {
        folders.input(el);
        return;
      }
      if (el.name === "search") {
        query = el.value;
        draw();
      }
      if (el.name === "shared-media-query") {
        sharedMedia.setQuery(el.value);
        return;
      }
      if (el.name === "threads-query") {
        threadsQuery = el.value;
        clearTimeout(threadsTimer);
        draw();
        threadsTimer = window.setTimeout(() => void loadThreads(false), 240);
        return;
      }
      if (el.name === "expression-search") {
        expressions.search(el.value);
        return;
      }
      if (el.dataset.rocketInput)
        rocketInteractions.characterInput(el.dataset.rocketInput, el.value, report);
      if (el.name === "rocket-directory") {
        rocketInteractions.scheduleFilter(el.value, report);
        return;
      }
      if (el.name === "message") {
        const scope = scopeFromElement(el.form ?? el);
        activeComposerScope = scope;
        const key = draftKey(scope);
        if (!el.value.trim()) activity.stop();
        else if (selected())
          activity.input(history.id, (scope === "thread" ? thread : topics.active) || undefined);
        const changedMode = Boolean((drafts.get(key) || "").trim()) !== Boolean(el.value.trim());
        drafts.set(key, el.value);
        if (el instanceof HTMLTextAreaElement) mentions.update(el, key, selected());
        if (changedMode) draw();
        const send = el.form?.querySelector<HTMLButtonElement>("[type=submit]");
        const scopedEditing = composerState(scope).editing;
        const editingHasMedia = Boolean(
          scopedEditing && editingMediaFor(getMessage(scopedEditing), selected()),
        );
        if (send) {
          send.disabled = !el.value.trim() && !files.has(key) && !editingHasMedia;
        }
        if (el instanceof HTMLTextAreaElement) resizeComposer(el);
      }
    },
    { signal },
  );
  root.addEventListener(
    "change",
    (e) => {
      const el = e.target as HTMLInputElement;
      if (el.closest("[data-local-form]")) return;
      if (el.dataset.rocketInput) {
        const value =
          el instanceof HTMLSelectElement && el.multiple
            ? Array.from(el.selectedOptions, (o) => o.value)
            : el.value;
        void rocketInteractions.activate(el.dataset.rocketInput, value).catch(report);
        return;
      }
      if (el.name?.startsWith("folder-notif-")) {
        folders.input(el);
        return;
      }
      if (el.name?.startsWith("global-notif-")) {
        const sub = el.name.slice("global-notif-".length);
        const cur = snapshot.settings;
        const cleanAi = () => {
          const { apiKeySet: _ignored, ...rest } = (cur.aiTriage ?? {}) as Record<string, unknown>;
          return rest;
        };
        let patch: Record<string, unknown> | undefined;
        if (sub === "keywords") {
          patch = {
            notificationExceptions: {
              ...(cur.notificationExceptions ?? {}),
              keywords: parseKeywordsList(el.value),
            },
          };
        } else if (sub === "sched-start" || sub === "sched-end") {
          const next = updateScheduleTime(
            cur.notificationSchedule,
            sub === "sched-start" ? "start" : "end",
            el.value,
          );
          if (next) patch = { notificationSchedule: next };
        } else if (sub === "ai-endpoint") {
          patch = { aiTriage: { ...cleanAi(), endpoint: el.value.trim() } };
        } else if (sub === "ai-model") {
          patch = { aiTriage: { ...cleanAi(), model: el.value.trim() } };
        } else if (sub === "ai-key") {
          if (el.value.trim()) patch = { aiTriage: { ...cleanAi(), apiKey: el.value.trim() } };
        } else if (sub === "ai-timeout") {
          const ms = Math.max(500, Math.min(30_000, Math.round(Number(el.value) || 5000)));
          patch = { aiTriage: { ...cleanAi(), timeoutMs: ms } };
        } else if (sub === "ai-prompt") {
          patch = { aiTriage: { ...cleanAi(), prompt: el.value } };
        }
        if (patch) {
          void run(async () => {
            snapshot.settings = await api<Settings>("settings", "PATCH", patch);
            draw();
          });
        }
        return;
      }
      if (el.name?.startsWith("fmodal-notif-")) {
        const modal = notifModal;
        if (modal?.scope !== "folder") return;
        const folderObj = snapshot.folders.find((f) => f.id === modal.id);
        if (!folderObj) return;
        const sub = el.name.slice("fmodal-notif-".length);
        const nextPolicy: NotificationPolicy = structuredClone(folderObj.notifications ?? {});
        let changed = false;
        if (sub === "keywords") {
          nextPolicy.exceptions = {
            ...(nextPolicy.exceptions ?? {}),
            keywords: parseKeywordsList(el.value),
          };
          changed = true;
        } else if (sub === "sched-start" || sub === "sched-end") {
          const next = updateScheduleTime(
            nextPolicy.schedule,
            sub === "sched-start" ? "start" : "end",
            el.value,
          );
          if (next) {
            nextPolicy.schedule = next;
            changed = true;
          }
        } else if (sub === "ai-prompt") {
          nextPolicy.aiPrompt = el.value.trim() ? el.value : null;
          changed = true;
        }
        if (changed) {
          const hasAny = Object.values(nextPolicy).some((val) => val !== undefined && val !== null);
          void run(async () => {
            await api("folders/" + encodeURIComponent(folderObj.id), "PATCH", {
              notifications: hasAny ? nextPolicy : null,
            });
            await refresh();
          });
        }
        return;
      }
      if (el.name?.startsWith("chat-notif-")) {
        const modal = notifModal;
        const c =
          modal?.scope === "chat"
            ? snapshot.chats.find((chat) => chat.id === modal.id)
            : selected();
        if (!c) return;
        const sub = el.name.slice("chat-notif-".length);
        let patch: Record<string, unknown> | undefined;
        if (sub === "keywords") {
          patch = {
            notificationExceptions: {
              ...(c.notificationExceptions ?? {}),
              keywords: parseKeywordsList(el.value),
            },
          };
        } else if (sub === "sched-start" || sub === "sched-end") {
          const next = updateScheduleTime(
            c.notificationSchedule,
            sub === "sched-start" ? "start" : "end",
            el.value,
          );
          if (next) patch = { notificationSchedule: next };
        } else if (sub === "ai-prompt") {
          patch = { aiPrompt: el.value.trim() ? el.value : null };
        }
        if (patch) {
          void run(async () => {
            await api(chatPath(c.id), "PATCH", patch);
            await refresh(c.accountId);
            void loadChatNotificationExplain(c.id);
          });
        }
        return;
      }
      if (el.name === "privacy-key") {
        accountTools.privacyKey = el.value;
        void accountTools.open(accountTools.account, "privacy");
        return;
      }
      if (el.name === "attachment" && el.files?.[0]) {
        if (isSelectedReadOnly()) {
          el.value = "";
          return;
        }
        const scope = scopeFromElement(el.form ?? el);
        activeComposerScope = scope;
        stage(draftKey(scope), Array.from(el.files));
        el.value = "";
        draw();
        focus(composerSelector(scope));
      }
    },
    { signal },
  );
  root.addEventListener(
    "submit",
    (e) => {
      const form = e.target as HTMLFormElement;
      if (form.dataset.localForm) return;
      e.preventDefault();
      const data = new FormData(form);
      if (form.dataset.form === "topic-edit") {
        const title = String(data.get("title") || "").trim();
        if (title) void run(() => topics.change("rename", title));
        return;
      }
      if (form.dataset.form === "tg-detail") {
        void telegramDetails.submit(data).catch(report);
        return;
      }
      if (form.dataset.form === "topic-create") {
        const title = String(data.get("title") || "").trim();
        if (title) void run(() => topics.create(title));
        return;
      }
      if (form.dataset.form === "chat-admin") {
        void run(() => chatAdmin.save(data));
        return;
      }
      if (form.dataset.form === "account-tools") {
        void accountTools.submit(data);
        return;
      }
      if (form.dataset.form === "message") {
        void submitMessage(form).catch(report);
        return;
      }
      if (form.dataset.form === "bot-consent" && botDialogs.pointer) {
        const consent = botDialogs.consent;
        if (!consent) return;
        const args = {
          action: "url-auth-accept",
          ...botDialogs.pointer,
          writeAllowed: !!consent.requestWriteAccess && data.has("writeAllowed"),
          sharePhoneNumber: !!consent.requestPhoneNumber && data.has("sharePhoneNumber"),
          ...(data.get("matchCode") ? { matchCode: String(data.get("matchCode")) } : {}),
        };
        void run(async () => {
          const result = await api<{ url?: string }>(chatPath(history.id, "/bot"), "POST", args);
          botDialogs.clear();
          const url = safeLink(result.url);
          if (url) {
            botUrl = url;
            botNotice = new URL(url).hostname;
          }
        });
        return;
      }
      if (form.dataset.form === "create-poll") {
        const answers = String(data.get("answers") || "")
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean),
          correct = Number(data.get("correct") || 0);
        if (answers.length < 2 || answers.length > 12 || correct > answers.length) {
          report("Enter 2–12 answers and choose a valid answer number.");
          return;
        }
        const args = {
          action: "create-poll",
          question: String(data.get("question") || "").trim(),
          answers,
          quiz: !!correct,
          ...(correct ? { correctAnswer: correct - 1 } : {}),
          multipleChoice: !correct && data.has("multipleChoice"),
          publicVoters: data.has("publicVoters"),
          ...(thread || topics.active ? { messageId: Number(thread || topics.active) } : {}),
        };
        void run(async () => {
          await api(chatPath(history.id, "/telegram"), "POST", args);
          botDialogs.clear();
          await updateLists();
        });
        return;
      }
      if (form.dataset.form === "rocket-login") {
        const url = String(data.get("url") || "").trim(),
          username = String(data.get("username") || "").trim(),
          password = String(data.get("password") || "");
        void run(async () => {
          await api("accounts/rocket/login", "POST", {
            ...(url ? { url } : {}),
            username,
            password,
          });
          login = "";
          panel = "";
          showDialogs();
          await refresh();
        });
        return;
      }
      if (form.dataset.form === "telegram-login") void submitTelegram(data);
    },
    { signal },
  );
  root.addEventListener(
    "cancel",
    (e) => {
      e.preventDefault();
      if (confirming && e.target instanceof HTMLElement && e.target.matches(".confirm-dialog"))
        return;
      if (e.target instanceof HTMLElement && e.target.matches(".shared-media-dialog")) {
        if (sharedMedia.previewId) sharedMedia.closePreview();
        else sharedMedia.close();
        return;
      }
      if (e.target instanceof HTMLElement && e.target.matches(".notif-modal-dialog")) {
        notifModal = null;
        draw();
        return;
      }
      if (
        e.target instanceof HTMLElement &&
        e.target.matches(".accounts-dialog, .settings-dialog")
      ) {
        closePanel();
        return;
      }
      if (rocketInteractions.pending || rocketInteractions.surface || rocketInteractions.picker) {
        void rocketInteractions.dismiss().catch(report);
        return;
      }
      if (miniApp.session) {
        miniApp.close();
        draw();
      } else if (chatAdmin.page) {
        chatAdmin.close();
        draw();
      } else if (accountTools.account) {
        accountTools.close();
        draw();
      } else if (folders.active()) folders.back();
      else {
        botDialogs.clear();
        topics.managing = topics.deleting = false;
        moreReactions = widgetMessage = image = "";
        imagePreview = null;
        inlineSwitch = undefined;
        confirmDelete = confirmDisconnect = forwarding = creatingRoom = "";
        draw();
      }
    },
    { signal, capture: true },
  );
  root.addEventListener(
    "focusin",
    (e) => {
      const target = e.target;
      if (target instanceof Element && target.closest(".composer")) {
        activeComposerScope = scopeFromElement(target);
      }
    },
    { signal },
  );
  for (const name of ["click", "select", "keyup"])
    root.addEventListener(
      name,
      (e) => {
        const f = e.target;
        if (
          f instanceof HTMLTextAreaElement &&
          f.name === "message" &&
          (!(e instanceof KeyboardEvent) ||
            ["ArrowLeft", "ArrowRight", "End", "Home"].includes(e.key))
        ) {
          const scope = scopeFromElement(f.form ?? f);
          activeComposerScope = scope;
          mentions.update(f, draftKey(scope), selected());
        }
      },
      { signal },
    );
  root.addEventListener(
    "scroll",
    (e) => {
      if (e.target instanceof HTMLElement && e.target.classList.contains("sm-body")) {
        sharedMedia.handleScroll(e.target);
      }
    },
    { signal, capture: true, passive: true },
  );
  root.addEventListener(
    "error",
    (e) => {
      if (e.target instanceof HTMLImageElement && e.target.dataset.smThumbId) {
        sharedMedia.markThumbFailed(e.target.dataset.smThumbId);
      }
    },
    { signal, capture: true },
  );
  root.addEventListener(
    "keydown",
    (e) => {
      if (sharedMedia.handleKeydown(e, root)) return;
      if (
        image &&
        (e.key === "ArrowRight" || e.key === "ArrowLeft") &&
        !(e.target instanceof HTMLVideoElement)
      ) {
        e.preventDefault();
        stepImage(e.key === "ArrowRight" ? 1 : -1);
        return;
      }
      if (
        e.key === "Enter" &&
        e.target instanceof HTMLInputElement &&
        e.target.name === "expression-search"
      ) {
        if (!e.isComposing && e.keyCode !== 229) e.preventDefault();
        return;
      }
      if (e.target instanceof HTMLTextAreaElement && e.target.name === "message") {
        const scope = scopeFromElement(e.target.form ?? e.target);
        activeComposerScope = scope;
        const key = draftKey(scope);
        const scopedEditing = composerState(scope).editing;
        const scopedReplying = composerState(scope).replying;
        if (e.isComposing || e.keyCode === 229 || mentions.key(e, e.target, key)) return;
        if (
          e.key === "ArrowUp" &&
          !e.altKey &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.shiftKey &&
          !e.target.value &&
          !scopedEditing &&
          !scopedReplying &&
          !files.get(key)?.length
        ) {
          const rows =
            scope === "thread" ? threadRows : topics.active ? topics.rows : history.messages;
          const chat = selected();
          const last = rows.findLast(
            (message) =>
              message.mine &&
              (message.text || message.media || message.attachment) &&
              canEditMessage(message, chat) &&
              (scope === "thread" || chat?.source === "Telegram" || !message.parent),
          );
          if (last) {
            e.preventDefault();
            const album = last.groupedId ? albumForEdit(last, scope) : [];
            beginEdit(album.find((part) => part.text.trim()) ?? album[0] ?? last, scope);
            draw();
            return;
          }
        }
      }
      const row =
        e.target instanceof Element ? e.target.closest<HTMLElement>("[data-room-index]") : null;
      if (row?.dataset.value && (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10"))) {
        e.preventDefault();
        openRoomMenu(row.dataset.value, row.getBoundingClientRect());
        return;
      }
      if (roomMenu && e.target instanceof HTMLElement && e.target.matches("[role=menuitem]")) {
        const items = Array.from(
          e.target.parentElement!.querySelectorAll<HTMLElement>("[role=menuitem]"),
        );
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
          e.preventDefault();
          const index = items.indexOf(e.target);
          items[
            e.key === "Home"
              ? 0
              : e.key === "End"
                ? items.length - 1
                : (index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length
          ].focus();
          return;
        }
      }
      const nav = row?.closest<HTMLElement>("nav");
      if (row && nav && inboxWindow.move(nav, Number(row.dataset.roomIndex), e.key)) {
        e.preventDefault();
        return;
      }
      if (
        e.key === "Enter" &&
        !e.shiftKey &&
        !e.isComposing &&
        e.target instanceof HTMLTextAreaElement &&
        e.target.name === "message"
      ) {
        e.preventDefault();
        const scope = scopeFromElement(e.target.form ?? e.target);
        activeComposerScope = scope;
        const scopedEditing = composerState(scope).editing;
        const editingHasMedia = Boolean(
          scopedEditing && editingMediaFor(getMessage(scopedEditing), selected()),
        );
        if (e.target.value.trim() || files.get(draftKey(scope))?.length || editingHasMedia) {
          e.target.form?.requestSubmit();
        }
        return;
      }
      if (e.key === "Escape" && !root.querySelector("dialog[open]")) {
        if (capture) {
          e.preventDefault();
          cancelCapture();
          draw();
          return;
        }
        if (
          emoji &&
          expressions.query &&
          e.target instanceof HTMLInputElement &&
          e.target.name === "expression-search"
        ) {
          e.preventDefault();
          e.target.value = "";
          expressions.search("");
        } else if (emoji) {
          const scope = emojiScope;
          emoji = false;
          focus(`.composer[data-composer-scope="${scope}"] [data-action=emoji]`);
        } else if (folderMenu !== null) {
          folderMenu = null;
        } else if (menu && root.querySelector(".message-extra[open]")) {
          root.querySelector(".message-extra[open]")?.removeAttribute("open");
          focus(".message-extra summary");
        } else if (roomMenu || menu) {
          if (roomMenu) focus('.room[data-value="' + CSS.escape(roomMenu) + '"]');
          roomMenu = menu = "";
        } else if (composerState().editing) {
          const scope = currentComposerScope();
          clearStagedFiles(draftKey(scope));
          drafts.delete(draftKey(scope));
          composerState(scope).edit("");
          focus(composerSelector(scope));
        } else if (composerState().replying) {
          const scope = currentComposerScope();
          composerState(scope).replying = "";
          focus(composerSelector(scope));
        } else if (searchOpen) closeSearch();
        else if (panel) closePanel();
        else showDialogs();
        draw();
      }
    },
    { signal },
  );
  const timelinePin = createTimelinePinController(
    (atBottom) => {
      nearEnd = atBottom;
      if (atBottom) markVisibleHistoryRead();
    },
    () => markVisibleHistoryRead(),
  );
  const threadPin = createTimelinePinController((atBottom) => {
    threadNearEnd = atBottom;
  });
  signal.addEventListener("abort", () => threadPin.disconnect(), { once: true });
  const readRequests = new ReadRequests(signal);
  function markVisibleHistoryRead(force = false) {
    if (!isUserActivelyViewing() || !history.id || topics.active) return;
    if (manuallyUnreadChats.has(history.id)) return;
    readRequests.select(history.id);
    if (panel === "thread" && thread) {
      markThreadReadIfFocused(history.id, thread);
    }
    const chat = selected();
    if (!chat) return;
    const openingUnread = unreadOnOpen?.id === history.id ? unreadOnOpen : undefined;
    if (!openingUnread && !hasUnread(chat) && !force) return;
    const timeline = root.querySelector<HTMLElement>(".timeline");
    const headId = history.messages.at(-1)?.id || "";
    const hasRenderedHead = renderedHead(timeline, history.hasConfirmedHead, history.id, headId);
    if (!hasRenderedHead && !force) return;
    if (openingUnread && timeline && hasRenderedHead) {
      unreadOnOpen = undefined;
      if (openingUnread.readInboxMaxId !== undefined) {
        nearEnd =
          revealFirstUnread(timeline, history.messages, openingUnread.readInboxMaxId) ?? nearEnd;
      }
    }
    if (!force && !nearEnd) return;
    const unreadRev = chatUnreadRevision.get(chat.id) ?? 0;
    const key = readRequests.begin(chat, headId, force, unreadRev);
    if (!key) return;
    const targetId = chat.id;
    const readPayload =
      chat.source === "Rocket.Chat"
        ? { readThreads: false }
        : headId && /^[1-9]\d*$/.test(headId)
          ? { maxMessageId: headId }
          : {};
    let readFailed = false;
    void api(chatPath(targetId, "/read"), "POST", readPayload)
      .then(() => {
        readRequests.success(targetId);
        if ((chatUnreadRevision.get(targetId) ?? 0) === unreadRev) {
          if (headId) lastReadHead.set(targetId, { headId, at: Date.now() });
          const liveChat = snapshot.chats.find((c) => c.id === targetId);
          if (liveChat && hasUnread(liveChat)) {
            liveChat.unread = 0;
            liveChat.unreadMark = false;
            liveChat.unreadReactions = 0;
            liveChat.unreadMentions = 0;
            liveChat.userMentions = 0;
            liveChat.groupMentions = 0;
            updateTab(snapshot.chats);
            draw();
          }
        }
        if (!live) return refresh();
      })
      .catch((reason) => {
        readFailed = true;
        lastReadHead.delete(targetId);
        const retry =
          !signal.aborted && history.id === targetId && isUserActivelyViewing() && nearEnd;
        readRequests.failed(
          targetId,
          key,
          retry
            ? () => {
                if (!signal.aborted && history.id === targetId) markVisibleHistoryRead();
              }
            : undefined,
        );
        if (force || !isTransientError(reason)) report(reason);
      })
      .finally(() => {
        const needsForcedFollowUp = readRequests.finish(targetId);
        if (!signal.aborted && history.id === targetId && !readFailed) {
          const currentHead = history.messages.at(-1)?.id || "";
          const liveChat = snapshot.chats.find((c) => c.id === targetId);
          const stillUnread = hasUnread(liveChat);
          if (needsForcedFollowUp || stillUnread || (currentHead && currentHead !== headId)) {
            queueMicrotask(() => {
              if (!signal.aborted) markVisibleHistoryRead(needsForcedFollowUp);
            });
          }
        }
      });
  }
  const threadReadInFlight = new Set<string>();
  function markThreadReadIfFocused(chatId: string, threadId: string, force = false) {
    if (
      signal.aborted ||
      !isUserActivelyViewing() ||
      !chatId ||
      !threadId ||
      panel !== "thread" ||
      history.id !== chatId ||
      thread !== threadId ||
      !threadNearEnd ||
      threadLoading ||
      threadError ||
      loadedThread !== JSON.stringify([chatId, threadId])
    )
      return;
    const liveChat = snapshot.chats.find((c) => c.id === chatId);
    if (!liveChat || liveChat.source !== "Rocket.Chat") return;
    const wasInChatUnread = Boolean(liveChat.unreadThreads?.includes(threadId));
    const wasInThreadsList = threadsList.some((m) => m.id === threadId && m.threadUnread);
    const wasUnread = wasInChatUnread || wasInThreadsList;
    const key = `${chatId}:${threadId}`;
    if ((!wasUnread && !force) || threadReadInFlight.has(key)) return;
    if (!visibleThreadTail(root.querySelector(".thread-body"), threadId, threadRows.at(-1)?.id))
      return;
    threadReadInFlight.add(key);
    lastReadThreads.set(key, Date.now());
    if (wasInChatUnread) {
      liveChat.unreadThreads = (liveChat.unreadThreads ?? []).filter((tid) => tid !== threadId);
    }
    if (wasInThreadsList) {
      threadsList = threadsList.map((m) => (m.id === threadId ? { ...m, threadUnread: false } : m));
    }
    updateTab(snapshot.chats);
    draw();
    void api(chatPath(chatId, "/read"), "POST", { threadId })
      .catch(() => {
        lastReadThreads.delete(key);
        const currentChat = snapshot.chats.find((c) => c.id === chatId);
        if (currentChat && wasInChatUnread) {
          const existing = currentChat.unreadThreads ?? [];
          if (!existing.includes(threadId)) {
            currentChat.unreadThreads = [...existing, threadId];
          }
        }
        if (wasInThreadsList && history.id === chatId) {
          threadsList = threadsList.map((m) =>
            m.id === threadId ? { ...m, threadUnread: true } : m,
          );
        }
        updateTab(snapshot.chats);
        if (!signal.aborted) draw();
      })
      .finally(() => {
        threadReadInFlight.delete(key);
      });
  }
  const reactionPeopleInFlight = new Set<string>();
  const rocketUsersInFlight = new Set<string>();
  const rocketEmojisInFlight = new Set<string>();
  const rocketEmojisRetryAfter = new Map<string, number>();
  function loadRocketCustomEmojis(accountId: string) {
    if (!accountId || signal.aborted) return;
    if (hasFreshRocketCustomEmojis(accountId) || rocketEmojisInFlight.has(accountId)) return;
    const retryAfter = rocketEmojisRetryAfter.get(accountId) ?? 0;
    if (Date.now() < retryAfter) return;
    rocketEmojisInFlight.add(accountId);
    void api<{ emojis?: RocketCustomEmoji[] }>(
      "accounts/" + encodeURIComponent(accountId) + "/emojis",
      "GET",
      undefined,
      signal,
    )
      .then((res) => {
        if (signal.aborted) return;
        rocketEmojisRetryAfter.delete(accountId);
        rememberRocketCustomEmojis(accountId, res.emojis || []);
        draw();
      })
      .catch(() => {
        rocketEmojisRetryAfter.set(accountId, Date.now() + 60_000);
      })
      .finally(() => {
        rocketEmojisInFlight.delete(accountId);
      });
  }
  function loadRocketUserProfile(accountId: string, username: string) {
    const clean = username.trim();
    if (!accountId || !clean) return;
    const key = `${accountId}:${clean.toLowerCase()}`;
    if (hasFreshRocketUserProfile(accountId, clean) || rocketUsersInFlight.has(key)) return;
    rocketUsersInFlight.add(key);
    void api<RocketUserProfile>(
      "accounts/" + encodeURIComponent(accountId) + "/rocket-user?u=" + encodeURIComponent(clean),
    )
      .then((profile) => {
        if (profile && profile.username) {
          rememberRocketUserProfile(accountId, profile);
          if (!signal.aborted) draw();
        }
      })
      .catch(() => {})
      .finally(() => {
        rocketUsersInFlight.delete(key);
      });
  }
  function loadTelegramReactionPeople(rawKey: string) {
    let chatId = "",
      mid = "",
      emoji = "";
    try {
      [chatId, mid, emoji] = JSON.parse(rawKey) as [string, string, string];
    } catch {
      return;
    }
    const cacheKey = `${chatId}:${mid}:${emoji}`;
    if (
      !chatId ||
      !mid ||
      !emoji ||
      hasFreshReactionPeople(cacheKey) ||
      reactionPeopleInFlight.has(cacheKey)
    ) {
      return;
    }
    const numId = Number(mid);
    if (!Number.isInteger(numId) || numId <= 0) return;
    reactionPeopleInFlight.add(cacheKey);
    const chat = snapshot.chats.find((c) => c.id === chatId);
    const avatarByPeer = new Map<string, string>();
    if (chat) {
      for (const c of snapshot.chats) {
        if (c.accountId === chat.accountId && c.avatar) {
          const peer = c.id.slice(c.accountId.length + 1);
          if (peer) avatarByPeer.set(peer, c.avatar);
        }
      }
      for (const m of history.messages) {
        if (m.senderId && m.avatar) avatarByPeer.set(m.senderId, m.avatar);
      }
    }
    void api<{ people?: { peer?: { id?: string }; name?: string }[] }>(
      chatPath(chatId, "/telegram"),
      "POST",
      { action: "reaction-people", messageId: numId, emoji },
    )
      .then((res) => {
        const people = (res.people ?? []).map((p) => {
          const peerId = p.peer?.id || "";
          return {
            id: peerId || p.name,
            name: p.name || peerId || "User",
            avatar: peerId ? avatarByPeer.get(peerId) : undefined,
          };
        });
        rememberReactionPeople(cacheKey, people);
        if (!signal.aborted) draw();
      })
      .catch(() => {
        rememberReactionPeople(cacheKey, []);
      })
      .finally(() => {
        reactionPeopleInFlight.delete(cacheKey);
      });
  }
  root.addEventListener(
    "pointerover",
    (e) => {
      const target = e.target as Element | null;
      const mentionEl = target?.closest<HTMLElement>(".md-mention-user[data-rocket-user]");
      if (mentionEl?.dataset.rocketUser && mentionEl.dataset.accountId) {
        loadRocketUserProfile(mentionEl.dataset.accountId, mentionEl.dataset.rocketUser);
      }
      const reactionBtn = target?.closest<HTMLElement>(".reaction-pill[data-reactors-key]");
      if (reactionBtn?.dataset.reactorsKey) {
        loadTelegramReactionPeople(reactionBtn.dataset.reactorsKey);
      }
      const room = target?.closest<HTMLElement>('.room[data-action="room"]');
      const id = room?.dataset.value || "";
      if (!id || id === hoveredRoomId) return;
      hoveredRoomId = id;
      clearTimeout(hoverPrefetchTimer);
      hoverPrefetchTimer = window.setTimeout(() => {
        if (hoveredRoomId === id) prefetchChat(id);
      }, 75);
    },
    { signal },
  );
  root.addEventListener(
    "focusin",
    (e) => {
      const mentionEl = (e.target as Element | null)?.closest<HTMLElement>(
        ".md-mention-user[data-rocket-user]",
      );
      if (mentionEl?.dataset.rocketUser && mentionEl.dataset.accountId) {
        loadRocketUserProfile(mentionEl.dataset.accountId, mentionEl.dataset.rocketUser);
      }
    },
    { signal },
  );
  root.addEventListener(
    "pointerout",
    (e) => {
      const room = (e.target as Element | null)?.closest<HTMLElement>('.room[data-action="room"]');
      if (!room) return;
      const related = e.relatedTarget as Element | null;
      if (related && room.contains(related)) return;
      if (room.dataset.value === hoveredRoomId) {
        hoveredRoomId = "";
        clearTimeout(hoverPrefetchTimer);
      }
    },
    { signal },
  );
  root.addEventListener(
    "pointerdown",
    (e) => {
      const room = (e.target as Element | null)?.closest<HTMLElement>('.room[data-action="room"]');
      if (room?.dataset.value) {
        clearTimeout(hoverPrefetchTimer);
        prefetchChat(room.dataset.value);
      }
      const splitter = (e.target as Element | null)?.closest<HTMLElement>(
        '[data-action="resize-split"]',
      );
      if (!splitter || splitDragging || !e.isPrimary || e.button !== 0) return;
      const container = splitter.closest<HTMLElement>(".stacked-sections");
      if (!container) return;
      e.preventDefault();
      splitter.setPointerCapture(e.pointerId);
      const rect = container.getBoundingClientRect();
      const headH = 32;
      const splitterH = 7;
      const available = Math.max(1, rect.height - headH * 2 - splitterH);
      const sampleRoom = container.querySelector<HTMLElement>(".stacked-room");
      const rowPitch = (sampleRoom?.getBoundingClientRect().height || 50) + 2;
      const intervals = computeSplitIntervals(available, rowPitch);
      const step = 1 / intervals;
      const snapToStep = (r: number) => snapSplitRatio(r, intervals);

      const initialRatio = splitRatio;
      let currentDetent = initialRatio;
      let displayRatio = initialRatio;
      let isDragging = true;
      let isSnapped = true;
      let rafId = 0;
      let lastZeroKey = `${displayRatio <= 0.001}:${displayRatio >= 0.999}`;

      const applyDragFrame = () => {
        splitRatio = displayRatio;
        splitDragging = isDragging;
        splitSnapped = isDragging && isSnapped;
        const nextZeroKey = `${displayRatio <= 0.001}:${displayRatio >= 0.999}`;
        const tgSec = container.querySelector<HTMLElement>(".stacked-tg");
        const rcSec = container.querySelector<HTMLElement>(".stacked-rc");
        if (tgSec && rcSec) {
          tgSec.style.flex = `${displayRatio.toFixed(4)} 1 32px`;
          rcSec.style.flex = `${(1 - displayRatio).toFixed(4)} 1 32px`;
          splitter.classList.toggle("is-dragging", isDragging);
          splitter.dataset.snapped = isDragging && isSnapped ? "true" : "false";
        }
        if (nextZeroKey !== lastZeroKey || !isDragging) {
          lastZeroKey = nextZeroKey;
          draw();
        }
      };

      applyDragFrame();

      const onMove = (ev: PointerEvent) => {
        if (ev.pointerId !== e.pointerId) return;
        if (!rafId) rafId = requestAnimationFrame(() => {
          rafId = 0;
          if (!signal.aborted) applyDragFrame();
        });
        const raw = (ev.clientY - rect.top - headH - splitterH / 2) / available;
        const clamped = Math.max(0, Math.min(1, raw));

        if (ev.altKey) {
          currentDetent = clamped;
          displayRatio = clamped;
          isSnapped = false;
          return;
        }

        const delta = clamped - currentDetent;
        const switchThreshold = step * 0.58;

        if (Math.abs(delta) >= switchThreshold) {
          currentDetent = snapToStep(clamped);
          displayRatio = currentDetent;
          isSnapped = true;
        } else {
          const progress = delta / switchThreshold;
          const maxElastic = Math.min(step * 0.14, 10 / available);
          const elastic = Math.sign(delta) * Math.pow(Math.abs(progress), 1.5) * maxElastic;
          displayRatio = Math.max(0, Math.min(1, currentDetent + elastic));
          isSnapped = true;
        }
      };

      const finish = (commit: boolean) => {
        cancelAnimationFrame(rafId);
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", release);
        window.removeEventListener("pointercancel", release);
        splitter.removeEventListener("lostpointercapture", release);
        window.removeEventListener("blur", cancel);
        window.removeEventListener("keydown", onKey, true);
        isDragging = false;
        displayRatio = commit ? currentDetent : initialRatio;
        applyDragFrame();
        if (commit) persistSidebarSplit();
      };
      const release = (ev: PointerEvent) => {
        if (ev.pointerId === e.pointerId) finish(ev.type === "pointerup");
      };
      const cancel = () => finish(false);
      const onKey = (ev: KeyboardEvent) => {
        if (ev.key !== "Escape") return;
        ev.preventDefault();
        ev.stopPropagation();
        cancel();
      };
      window.addEventListener("pointermove", onMove, { signal });
      window.addEventListener("pointerup", release, { signal });
      window.addEventListener("pointercancel", release, { signal });
      splitter.addEventListener("lostpointercapture", release, { signal });
      window.addEventListener("blur", cancel, { signal });
      window.addEventListener("keydown", onKey, { capture: true, signal });
    },
    { signal },
  );
  root.addEventListener(
    "dblclick",
    (e) => {
      const splitter = (e.target as Element | null)?.closest<HTMLElement>(
        '[data-action="resize-split"]',
      );
      if (!splitter) return;
      splitRatio = 0.5;
      splitDragging = false;
      splitSnapped = false;
      persistSidebarSplit();
      draw();
    },
    { signal },
  );
  root.addEventListener(
    "focusin",
    (e) => {
      const room = (e.target as Element | null)?.closest<HTMLElement>('.room[data-action="room"]');
      if (room?.dataset.value) prefetchChat(room.dataset.value);
    },
    { signal },
  );
  root.addEventListener(
    "scroll",
    (event) => {
      const target = event.target;
      if (
        emoji &&
        target instanceof HTMLElement &&
        target.matches(".expression-scroll, .sticker-rail")
      )
        expressions.trackScroll(target);
    },
    { capture: true, passive: true, signal },
  );
  root.addEventListener(
    "wheel",
    (event) => {
      const rail = (event.target as Element).closest<HTMLElement>(".sticker-rail");
      if (
        !rail ||
        !event.deltaY ||
        event.deltaX ||
        event.ctrlKey ||
        rail.scrollWidth <= rail.clientWidth
      )
        return;
      event.preventDefault();
      rail.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1);
    },
    { passive: false, signal },
  );
  const observedMediaNodes = new Set<Element>();
  const visibleGifVideos = new Set<HTMLVideoElement>();
  const reducedMotionQuery =
    typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : undefined;
  const mediaVisibilityObserver =
    typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver(
          (entries) => {
            const allowGifPlay = !document.hidden && !reducedMotionQuery?.matches;
            for (const entry of entries) {
              const target = entry.target;
              if (!observedMediaNodes.has(target) || !target.isConnected) continue;
              if (target instanceof HTMLImageElement && target.dataset.preview) {
                if (entry.isIntersecting) showPreview(target, () => {});
                else hidePreview(target);
              } else if (target instanceof HTMLVideoElement) {
                if (entry.isIntersecting) {
                  visibleGifVideos.add(target);
                  if (target.dataset.preview) {
                    target.muted = true;
                    target.preload = "auto";
                    showPreview(target, () => {
                      if (
                        !document.hidden &&
                        !reducedMotionQuery?.matches &&
                        visibleGifVideos.has(target)
                      )
                        void target.play().catch(() => {});
                    });
                  } else if (allowGifPlay) void target.play().catch(() => {});
                } else {
                  visibleGifVideos.delete(target);
                  if (target.dataset.preview) hidePreview(target);
                  if (!target.paused) target.pause();
                }
              } else if (target instanceof HTMLElement) {
                if (target.dataset.loaded === "true") {
                  delete target.dataset.mediaVisible;
                  mediaVisibilityObserver?.unobserve(target);
                  observedMediaNodes.delete(target);
                } else if (entry.isIntersecting) {
                  target.dataset.mediaVisible = "true";
                } else {
                  delete target.dataset.mediaVisible;
                }
              }
            }
          },
          { rootMargin: "120px" },
        )
      : undefined;
  const syncGifPlayback = () => {
    const allowGifPlay = !document.hidden && !reducedMotionQuery?.matches;
    for (const vid of [...visibleGifVideos]) {
      if (!vid.isConnected) {
        visibleGifVideos.delete(vid);
        continue;
      }
      if (allowGifPlay) {
        if (vid.paused) void vid.play().catch(() => {});
      } else if (!vid.paused) {
        vid.pause();
      }
    }
  };
  const syncMediaVisibility = () => {
    if (!mediaVisibilityObserver) return;
    for (const node of [...observedMediaNodes]) {
      if (
        !node.isConnected ||
        (node instanceof HTMLElement &&
          !(node instanceof HTMLVideoElement) &&
          node.dataset.loaded === "true")
      ) {
        mediaVisibilityObserver.unobserve(node);
        observedMediaNodes.delete(node);
        if (
          (node instanceof HTMLVideoElement || node instanceof HTMLImageElement) &&
          node.dataset.preview
        )
          hidePreview(node, true);
        if (node instanceof HTMLVideoElement) visibleGifVideos.delete(node);
        else if (node instanceof HTMLElement) delete node.dataset.mediaVisible;
      }
    }
    const candidates = root.querySelectorAll(
      ".timeline .picture:not([data-loaded='true']):not(.gif-picture), .thread-body .picture:not([data-loaded='true']):not(.gif-picture), .timeline video.animation-video, .thread-body video.animation-video, .expression-assets [data-preview]",
    );
    for (const node of candidates) {
      if (observedMediaNodes.has(node)) continue;
      if (
        (node instanceof HTMLImageElement || node instanceof HTMLVideoElement) &&
        node.dataset.preview
      )
        warmPreview(node);
      observedMediaNodes.add(node);
      mediaVisibilityObserver.observe(node);
    }
  };
  reducedMotionQuery?.addEventListener("change", syncGifPlayback, { signal });
  document.addEventListener("visibilitychange", syncGifPlayback, { signal });
  signal.addEventListener(
    "abort",
    () => {
      mediaVisibilityObserver?.disconnect();
      for (const node of observedMediaNodes)
        if (
          (node instanceof HTMLVideoElement || node instanceof HTMLImageElement) &&
          node.dataset.preview
        )
          hidePreview(node, true);
      clearPreviewCache();
      observedMediaNodes.clear();
      visibleGifVideos.clear();
    },
    { once: true },
  );

  root.addEventListener(
    "error",
    (e) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement)) return;
      const pic = img.closest<HTMLElement>(".picture, .album-item-trigger");
      if (pic) {
        pic.dataset.loaded = "true";
        delete pic.dataset.mediaVisible;
        mediaVisibilityObserver?.unobserve(pic);
        observedMediaNodes.delete(pic);
        const savedBox = img.closest<HTMLElement>(".deleted-saved-box");
        if (savedBox) {
          pic.dataset.deletedMediaUnavailable = "true";
          pic.dataset.fallbackLabel = `Saved media unavailable (${img.alt || "attachment"})`;
          pic.classList.remove("picture-pending");
        }
      }
    },
    { signal, capture: true },
  );
  root.addEventListener(
    "load",
    (e) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement)) return;
      if (img.classList.contains("telegram-avatar-image")) img.hidden = false;
      if (img.closest(".composer-thumb")) rememberMediaDims(img.src, img.naturalWidth, img.naturalHeight);
      const pic = img.closest<HTMLElement>(".picture, .album-item-trigger");
      if (pic) {
        pic.dataset.loaded = "true";
        delete pic.dataset.mediaVisible;
        mediaVisibilityObserver?.unobserve(pic);
        observedMediaNodes.delete(pic);
        const threadBody = pic.closest<HTMLElement>(".thread-body");
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          rememberMediaDims(
            img.getAttribute("src") || img.currentSrc,
            img.naturalWidth,
            img.naturalHeight,
          );
          if (pic.classList.contains("picture-pending")) {
            const threadAnchor =
              threadBody &&
              thread &&
              !threadNearEnd &&
              threadBody.scrollHeight - threadBody.scrollTop - threadBody.clientHeight > 40
                ? captureScrollAnchor(threadBody, thread)
                : undefined;
            const isRcAttach = pic.classList.contains("rc-attachment-picture");
            const box = isRcAttach
              ? fitMediaBox(img.naturalWidth, img.naturalHeight, 360, 320, 140)
              : fitMediaBox(img.naturalWidth, img.naturalHeight, 400, 380, 212);
            if (box) {
              pic.style.width = box.width + "px";
              pic.style.aspectRatio = mediaAspectRatio(
                { width: img.naturalWidth, height: img.naturalHeight },
                box,
                isRcAttach ? 320 : 380,
              );
            }
            pic.classList.remove("picture-pending");
            if (threadAnchor) {
              const shift = restoreScrollAnchor(threadAnchor, thread);
              if (threadBody) threadPin.markProgrammaticScroll(threadBody, Math.abs(shift) >= 0.5);
            }
          }
        }
        if (threadBody && panel === "thread" && threadNearEnd) {
          threadPin.pinNow();
        }
      }
    },
    { signal, capture: true },
  );
  document.addEventListener(
    "keydown",
    (e) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        !e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.shiftKey ||
        e.code !== "KeyM" ||
        !history.id ||
        root.querySelector("dialog[open]") ||
        searchOpen ||
        image ||
        creatingRoom ||
        forwarding ||
        panel === "accounts" ||
        panel === "settings"
      )
        return;
      const active = document.activeElement;
      if (
        active?.matches("input, select, textarea, [contenteditable=true]") &&
        !active.closest("form.composer")
      )
        return;
      const scope = capture?.scope ?? scopeFromElement(active);
      if (
        !capture &&
        (!canRecordVoice() ||
          isSelectedReadOnly() ||
          composerState(scope).editing ||
          files.has(draftKey(scope)) ||
          !root.querySelector(composerSelector(scope)))
      )
        return;
      e.preventDefault();
      if (e.repeat) return;
      if (capture) stopCapture("preview");
      else void startCapture(scope, "voice");
    },
    { signal },
  );
  document.addEventListener(
    "keydown",
    (e) => {
      if (
        !history.id ||
        e.ctrlKey ||
        e.metaKey ||
        e.altKey ||
        e.key.length !== 1 ||
        e.key === " " ||
        e.isComposing
      )
        return;
      if (
        panel === "accounts" ||
        panel === "settings" ||
        searchOpen ||
        image ||
        creatingRoom ||
        forwarding ||
        confirmDelete ||
        confirmDisconnect
      )
        return;
      const active = document.activeElement;
      if (
        active instanceof HTMLInputElement ||
        active instanceof HTMLTextAreaElement ||
        active instanceof HTMLSelectElement ||
        (active instanceof HTMLElement && active.isContentEditable) ||
        active?.matches(
          "button, a, video, audio, summary, [role=button], [role=menuitem], [role=switch], [role=checkbox], [role=option]",
        ) ||
        active?.closest("dialog")
      )
        return;
      const composer = composerTextarea();
      if (composer) composer.focus({ preventScroll: true });
    },
    { signal },
  );
  root.addEventListener(
    "paste",
    (e) => {
      if (!history.id || isSelectedReadOnly()) return;
      const scope = scopeFromElement(e.target);
      const scopedEditing = composerState(scope).editing;
      if (scopedEditing && !editingMediaFor(getMessage(scopedEditing), selected())?.replaceable)
        return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("dialog, .workspace-search, .inbox-search")) return;
      const data = e.clipboardData;
      if (!data) return;
      const pasted: File[] = [];
      for (const item of Array.from(data.items ?? [])) {
        if (item.kind !== "file") continue;
        const file = item.getAsFile();
        if (!file) continue;
        if (file.name) pasted.push(file);
        else {
          const ext = file.type.split("/")[1]?.replace(/[^a-z0-9]+/gi, "") || "bin";
          pasted.push(new File([file], `pasted-${Date.now()}.${ext}`, { type: file.type }));
        }
      }
      if (!pasted.length && data.files?.length) pasted.push(...Array.from(data.files));
      if (!pasted.length) return;
      if (!data.getData("text/plain")) e.preventDefault();
      activeComposerScope = scope;
      stage(draftKey(scope), pasted);
      focus(composerSelector(scope));
    },
    { signal },
  );
  let dragDepth = 0;
  let draggingAttachIndex = -1;
  let draggingAttachEl: HTMLElement | null = null;
  let dropTargetEl: HTMLElement | null = null;
  let dropTargetSide: "before" | "after" = "before";
  const clearAttachDrag = () => {
    if (draggingAttachEl) draggingAttachEl.classList.remove("dragging");
    if (dropTargetEl) delete dropTargetEl.dataset.dropSide;
    draggingAttachIndex = -1;
    draggingAttachEl = null;
    dropTargetEl = null;
  };
  const setDropping = (active: boolean) => {
    const conv = root.querySelector<HTMLElement>(".conversation");
    if (conv) conv.dataset.dropping = active ? "true" : "";
  };
  const canAcceptExternalFileDrop = (target: EventTarget | null): boolean => {
    if (!history.id || isSelectedReadOnly()) return false;
    const scope =
      target instanceof Element && target.closest(".inspector") && panel === "thread"
        ? "thread"
        : "main";
    const editing = composerState(scope).editing;
    if (editing && !editingMediaFor(getMessage(editing), selected())?.replaceable) return false;
    if (host.isNarrowViewport() && list) return false;
    const el =
      target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
    if (!el || el.closest(".inbox, .sidebar")) return false;
    return Boolean(el.closest(".conversation, .drawer, .inspector"));
  };
  root.addEventListener(
    "dragstart",
    (e) => {
      const item = (e.target as HTMLElement | null)?.closest<HTMLElement>(".composer-attach-item");
      if (!item || transfer) return;
      const idx = Number(item.dataset.attachIndex);
      if (!Number.isInteger(idx) || idx < 0) return;
      draggingAttachIndex = idx;
      draggingAttachEl = item;
      item.classList.add("dragging");
      if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        try {
          e.dataTransfer.setData("application/x-derp-attach", String(idx));
        } catch {}
      }
    },
    { signal },
  );
  root.addEventListener(
    "dragend",
    () => {
      if (draggingAttachIndex >= 0) clearAttachDrag();
    },
    { signal },
  );
  root.addEventListener(
    "dragenter",
    (e) => {
      if (draggingAttachIndex >= 0) return;
      if (!e.dataTransfer?.types?.includes("Files") || !canAcceptExternalFileDrop(e.target)) return;
      dragDepth++;
      setDropping(true);
    },
    { signal },
  );
  root.addEventListener(
    "dragover",
    (e) => {
      if (draggingAttachIndex >= 0) {
        const item = (e.target as HTMLElement | null)?.closest<HTMLElement>(
          ".composer-attach-item",
        );
        if (!item) {
          if (dropTargetEl) {
            delete dropTargetEl.dataset.dropSide;
            dropTargetEl = null;
          }
          return;
        }
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        const idx = Number(item.dataset.attachIndex);
        if (idx === draggingAttachIndex) {
          if (dropTargetEl) {
            delete dropTargetEl.dataset.dropSide;
            dropTargetEl = null;
          }
          return;
        }
        const rect = item.getBoundingClientRect();
        const side: "before" | "after" =
          e.clientX < rect.left + rect.width / 2 ? "before" : "after";
        if (dropTargetEl && dropTargetEl !== item) delete dropTargetEl.dataset.dropSide;
        dropTargetEl = item;
        dropTargetSide = side;
        item.dataset.dropSide = side;
        return;
      }
      if (!e.dataTransfer?.types?.includes("Files") || !canAcceptExternalFileDrop(e.target)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    { signal },
  );
  root.addEventListener(
    "dragleave",
    (e) => {
      if (draggingAttachIndex >= 0) return;
      if (!dragDepth || !canAcceptExternalFileDrop(e.target)) return;
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) setDropping(false);
    },
    { signal },
  );
  root.addEventListener(
    "drop",
    (e) => {
      if (draggingAttachIndex >= 0) {
        e.preventDefault();
        const from = draggingAttachIndex;
        const target =
          dropTargetEl ??
          (e.target as HTMLElement | null)?.closest<HTMLElement>(".composer-attach-item");
        const side = dropTargetSide;
        const originScope = scopeFromElement(draggingAttachEl);
        clearAttachDrag();
        if (target && scopeFromElement(target) === originScope) {
          const to = Number(target.dataset.attachIndex);
          const scope = scopeFromElement(target);
          const key = draftKey(scope);
          const list = files.get(key);
          if (list && Number.isInteger(to) && to !== from) {
            files.set(key, reorderStagedFiles(list, from, to, side));
            draw();
          }
        }
        return;
      }
      dragDepth = 0;
      setDropping(false);
      if (!canAcceptExternalFileDrop(e.target) || !e.dataTransfer?.files?.length) return;
      e.preventDefault();
      const dropScope: ComposerScope =
        e.target instanceof Element && e.target.closest(".inspector") && panel === "thread"
          ? "thread"
          : "main";
      activeComposerScope = dropScope;
      stage(draftKey(dropScope), Array.from(e.dataTransfer.files));
      focus(composerSelector(dropScope));
    },
    { signal },
  );
  root.addEventListener(
    "scroll",
    (e) => {
      const el = e.target as HTMLElement;
      if (el.matches?.('nav[aria-label="Chat list"]')) inboxWindow.measure(el);
      else if (el.matches?.('.stacked-list[data-stacked-section="tg"]')) tgWindow.measure(el);
      else if (el.matches?.('.stacked-list[data-stacked-section="rc"]')) rcWindow.measure(el);
      if (el.matches?.(".timeline")) {
        const isProgrammatic = timelinePin.isProgrammaticScroll(el);
        if (pendingTimelineAnchor && pendingTimelineAnchor.container === el && !isProgrammatic) {
          if (el.scrollHeight !== pendingTimelineAnchor.prevScrollHeight && !nearEnd) {
            flushPendingScrollAnchors(el, { timeline: true, thread: false });
          } else {
            pendingTimelineAnchor = adjustScrollAnchorForUserScroll(
              pendingTimelineAnchor,
              el.scrollTop,
            );
          }
        }
        const atBottom = timelinePin.noteScroll(el, {
          anchored: Boolean(history.anchor),
          nearEnd,
          anchor: pendingTimelineAnchor,
        });
        loadNewerIfNeeded(el);
        if (el.scrollTop > AUTO_OLDER_RESET_PX) lastAutoOlderCursor = "";
        const activeCursor = topics.active ? topics.cursor : history.cursor;
        if (
          shouldLoadOlderTimeline({
            scrollTop: el.scrollTop,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
            atBottom,
            hasCursor: Boolean(activeCursor),
            loading: loadingOlder || (!topics.active && history.loading),
            suppressedCursor: lastAutoOlderCursor,
            activeCursorKey: history.id + ":" + (activeCursor || ""),
          })
        ) {
          void loadOlderTimeline(true);
        }
      }
      if (el.matches?.(".thread-body")) {
        const isProgrammatic = threadPin.isProgrammaticScroll(el);
        if (pendingThreadAnchor && pendingThreadAnchor.container === el) {
          if (el.scrollHeight !== pendingThreadAnchor.prevScrollHeight) {
            flushPendingScrollAnchors(undefined, { timeline: false, thread: true });
          } else {
            pendingThreadAnchor = adjustScrollAnchorForUserScroll(
              pendingThreadAnchor,
              el.scrollTop,
            );
          }
        }
        threadNearEnd = threadPin.noteScroll(el, {
          anchored: false,
          nearEnd: threadNearEnd,
          anchor: pendingThreadAnchor,
        });
        if (threadNearEnd && panel === "thread") markThreadReadIfFocused(history.id, thread);
        if (
          !isProgrammatic &&
          !threadNearEnd &&
          panel === "thread" &&
          threadCursor &&
          !threadLoading &&
          el.scrollHeight > el.clientHeight + 80 &&
          el.scrollTop <= 180
        ) {
          void loadOlderThread();
        }
      }
    },
    { signal, capture: true },
  );
  let lastReportedActiveChat: string | null | undefined = undefined;
  let lastReportedActiveAt = 0;
  function syncActiveChatPresence(force = false) {
    if (signal.aborted) return;
    const focused = isUserActivelyViewing();
    const next = focused && history.id ? history.id : null;
    const now = Date.now();
    if (
      !force &&
      next === lastReportedActiveChat &&
      (!next || now - lastReportedActiveAt < 40_000)
    ) {
      return;
    }
    lastReportedActiveChat = next;
    lastReportedActiveAt = now;
    void api("active-chat", "POST", { chatId: next }).catch(() => {});
  }
  const activeChatHeartbeat = setInterval(() => {
    if (isUserActivelyViewing() && history.id) {
      syncActiveChatPresence(false);
    }
  }, 45_000);
  signal.addEventListener("abort", () => clearInterval(activeChatHeartbeat), { once: true });
  const noteDirectInteraction = () => {
    if (document.hidden) return;
    lastUserInteractionAt = Date.now();
    syncActiveChatPresence();
    markVisibleHistoryRead();
  };
  root.addEventListener("pointerdown", noteDirectInteraction, { signal, capture: true });
  root.addEventListener("keydown", noteDirectInteraction, { signal, capture: true });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.hidden) lastUserInteractionAt = 0;
      syncActiveChatPresence();
      markVisibleHistoryRead();
    },
    { signal },
  );
  window.addEventListener(
    "focus",
    () => {
      syncActiveChatPresence();
      markVisibleHistoryRead();
    },
    { signal },
  );
  // Smoothly adapt when folding/unfolding foldable phones (e.g. Samsung Galaxy Z Fold).
  if (typeof window.matchMedia === "function") {
    const narrowQuery = window.matchMedia("(max-width: 640px)");
    const onViewportFoldChange = (ev: MediaQueryListEvent) => {
      if (signal.aborted) return;
      if (!ev.matches) {
        if (list) {
          list = false;
          const lastChat = host.readSavedChatId();
          if (!history.id && lastChat && snapshot.chats.some((chat) => chat.id === lastChat)) {
            choose(lastChat);
          }
        }
      } else if (!history.id) {
        list = true;
      }
      const nav = root.querySelector<HTMLElement>('nav[aria-label="Chat list"]');
      if (nav) inboxWindow.measure(nav);
      draw();
    };
    narrowQuery.addEventListener("change", onViewportFoldChange, { signal });
  }
  if (window.visualViewport) {
    const onVisualViewportResize = () => {
      if (signal.aborted) return;
      if (nearEnd && !history.anchor) timelinePin.pinNow();
    };
    window.visualViewport.addEventListener("resize", onVisualViewportResize, { signal });
  }
  window.addEventListener(
    "blur",
    () => {
      lastUserInteractionAt = 0;
      syncActiveChatPresence();
    },
    { signal },
  );
  window.addEventListener(
    "pagehide",
    () => {
      lastReportedActiveChat = null;
      void api("active-chat", "POST", { chatId: null }).catch(() => {});
    },
    { signal },
  );
  window.addEventListener(
    "resize",
    () => {
      if (emoji) expressions.restorePosition(root);
      markVisibleHistoryRead();
    },
    { signal },
  );
  window.addEventListener(
    "online",
    () => {
      refreshBackoff = 1000;
      clearTransientError();
      for (const id of [...retryOnReconnect]) deliverLocal(id);
      history.invalidate();
      resyncAuxiliary();
      scheduleSync(true, history.id);
    },
    { signal },
  );
  const lastObservedComposerValues = new WeakMap<HTMLTextAreaElement, string>();
  const observer = new MutationObserver((records) => {
    const fields = Array.from(root.querySelectorAll<HTMLTextAreaElement>("textarea[name=message]"));
    const expectedComposerKey =
      draftKey("main") + "|" + (panel === "thread" ? draftKey("thread") : "");
    if (fields.length && loadedComposerKey !== expectedComposerKey && !composerDraftsReady) {
      composerDraftsReady = false;
      loadDrafts(history.id);
    }
    for (const field of fields) {
      if (lastObservedComposerValues.get(field) !== field.value) {
        lastObservedComposerValues.set(field, field.value);
        host.syncComposerSize(field);
      }
    }
    const el = root.querySelector<HTMLElement>(".timeline");
    const threadBody = root.querySelector<HTMLElement>(".thread-body");
    const recordTouches = (container: HTMLElement | null) =>
      Boolean(
        container &&
        records.some(
          (r) =>
            r.target === container ||
            (r.target instanceof Node && container.contains(r.target)) ||
            Array.from(r.addedNodes).some(
              (n) => n === container || (n instanceof Element && n.contains(container)),
            ),
        ),
      );
    const touchedTimeline = recordTouches(el);
    const touchedThread = recordTouches(threadBody);
    const hasAddedElements = records.some((r) => r.addedNodes.length > 0);
    const hasRemovedElements = records.some((r) => r.removedNodes.length > 0);
    if (hasRemovedElements || records.some(r => r.attributeName === "src"))
      mediaUploads.releaseDetachedPreviews(root);
    // Resize any already-complete cached images BEFORE restoring scroll anchors so both the
    // DOM prepend and cached media aspect-ratio locks settle in one atomic scroll adjustment.
    if (hasAddedElements && (touchedTimeline || touchedThread)) {
      root
        .querySelectorAll<HTMLImageElement>(
          ".timeline .picture:not([data-loaded='true']) img, .timeline .album-item-trigger:not([data-loaded='true']) img, .thread-body .picture:not([data-loaded='true']) img, .thread-body .album-item-trigger:not([data-loaded='true']) img",
        )
        .forEach((img) => {
          if (img.complete && img.naturalWidth > 0) {
            const pic = img.closest<HTMLElement>(".picture, .album-item-trigger");
            if (pic) {
              pic.dataset.loaded = "true";
              delete pic.dataset.mediaVisible;
              if (pic.classList.contains("picture-pending")) {
                const isRcAttach = pic.classList.contains("rc-attachment-picture");
                const box = isRcAttach
                  ? fitMediaBox(img.naturalWidth, img.naturalHeight, 360, 320, 140)
                  : fitMediaBox(img.naturalWidth, img.naturalHeight, 400, 380, 212);
                if (box) {
                  pic.style.width = box.width + "px";
                  pic.style.aspectRatio = mediaAspectRatio(
                    { width: img.naturalWidth, height: img.naturalHeight },
                    box,
                    isRcAttach ? 320 : 380,
                  );
                }
                pic.classList.remove("picture-pending");
              }
            }
            rememberMediaDims(
              img.getAttribute("src") || img.currentSrc,
              img.naturalWidth,
              img.naturalHeight,
            );
          }
        });
    }
    if (
      (hasAddedElements || hasRemovedElements) &&
      (touchedTimeline ||
        touchedThread ||
        recordTouches(root.querySelector(".expression-picker")) ||
        (hasRemovedElements && [...observedMediaNodes].some((node) => !node.isConnected)))
    ) {
      syncMediaVisibility();
    }
    const shouldFlushTimeline = Boolean(
      pendingTimelineAnchor &&
      el &&
      (touchedTimeline || el.scrollHeight !== pendingTimelineAnchor.prevScrollHeight),
    );
    const shouldFlushThread = Boolean(
      pendingThreadAnchor &&
      threadBody &&
      (touchedThread || threadBody.scrollHeight !== pendingThreadAnchor.prevScrollHeight),
    );
    if (shouldFlushTimeline || shouldFlushThread) {
      flushPendingScrollAnchors(el, {
        timeline: shouldFlushTimeline,
        thread: shouldFlushThread,
      });
    }
    if (touchedTimeline || !el) {
      timelinePin.sync(el, {
        chatId: history.id,
        anchored: Boolean(history.anchor),
        nearEnd,
      });
    } else if (el) {
      // Keep main timeline pinned/anchored synchronously if sibling layout (e.g., opening/closing
      // the thread inspector on wide screens) resized the conversation column.
      timelinePin.compensateLayoutShift(el);
    }
    const activeThreadBody = panel === "thread" ? threadBody : null;
    if (touchedThread || !activeThreadBody || (panel === "thread" && thread)) {
      threadPin.sync(activeThreadBody, {
        chatId: panel === "thread" && thread ? `${history.id}:${thread}` : "",
        anchored: false,
        nearEnd: threadNearEnd,
      });
    }
    if (hasAddedElements) {
      root.querySelectorAll<HTMLDialogElement>("dialog:not([open])").forEach((d) => {
        if (d.isConnected) d.showModal();
      });
      if (sharedMedia.isOpen) bindSharedMediaTabWheel();
    }
    if (touchedTimeline) {
      markVisibleHistoryRead();
    }
  });
  observer.observe(root, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "src", "data-read-chat", "data-read-head"],
  });
  signal.addEventListener(
    "abort",
    () => {
      observer.disconnect();
      timelinePin.disconnect();
      cancelSearch();
      clearTimeout(threadsTimer);
      clearTimeout(hoverPrefetchTimer);
    },
    { once: true },
  );
  let authFlow = "",
    authState = "phone",
    authError = "",
    config: { rocketUrl?: string; rocketOAuth?: boolean; telegramConfigured?: boolean } = {};
  let qrImage = "",
    qrTimer = 0,
    qrVersion = 0;
  function cancelQr() {
    clearTimeout(qrTimer);
    qrImage = "";
    qrVersion++;
  }
  signal.addEventListener("abort", cancelQr, { once: true });
  async function beginQr() {
    cancelQr();
    const version = qrVersion;
    authFlow = "";
    authState = "qr";
    authError = "";
    draw();
    let previousUrl = "";
    async function step() {
      if (
        version !== qrVersion ||
        login !== "telegram" ||
        (snapshot.accounts.length > 0 && panel !== "accounts")
      )
        return;
      try {
        const reply = await api<{ flowId?: string; state: string; url?: string }>(
          "accounts/telegram/auth" + (authFlow ? "/" + encodeURIComponent(authFlow) : ""),
          "POST",
          authFlow ? { qr: true } : { method: "qr" },
        );
        if (version !== qrVersion) return;
        authFlow = reply.flowId || authFlow;
        authState = reply.state;
        if (reply.state === "qr") {
          if (reply.url && previousUrl !== reply.url) {
            const qr = await import("qrcode");
            const image = await qr.toDataURL(reply.url, { width: 240, margin: 3 });
            if (version !== qrVersion) return;
            qrImage = image;
            previousUrl = reply.url;
          }
          qrTimer = window.setTimeout(() => void step(), 2000);
        } else if (reply.state === "authorized") {
          cancelQr();
          authFlow = "";
          authState = "phone";
          login = "";
          panel = "";
          showDialogs();
          await refresh();
        } else cancelQr();
        draw();
      } catch (e) {
        if (version === qrVersion) {
          authError = (e as Error).message;
          authState = "phone";
          authFlow = "";
          cancelQr();
          draw();
        }
      }
    }
    await step();
  }
  async function submitTelegram(data: FormData) {
    const field = authFlow ? authState : "phone";
    const path = "accounts/telegram/auth" + (authFlow ? "/" + encodeURIComponent(authFlow) : "");
    const value = String(data.get(field) || "");
    if (!value || !["phone", "code", "password"].includes(field)) return;
    await run(async () => {
      authError = "";
      try {
        const r = await api<{ flowId: string; state: string }>(path, "POST", { [field]: value });
        authFlow = r.flowId || authFlow;
        authState = r.state;
        if (authState === "authorized") {
          authFlow = "";
          authState = "phone";
          login = "";
          panel = "";
          showDialogs();
          await refresh();
        }
      } catch (e) {
        authError = (e as Error).message;
      }
    });
  }
  return Effect.gen(function* () {
    const app = yield* Effect.acquireRelease(Effect.sync(mountWorkspace), (app) => app.close());
    dispatch = app.send;
    yield* makeMount(root, Workspace, mapSource(app, projectLayout));
    void loadConfig();
    void restoreInbox();
    void refresh();
    return yield* Effect.never;
  });
}
