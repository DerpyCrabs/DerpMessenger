import { galleryItems, mediaViewer } from "./telegram-media/albums";
import { messageTextForClipboard } from "../telegram/src/domain/messageText";
import { firstUnreadRow } from "../telegram/src/ui/conversation/messageGroups";
import { MentionPicker } from "./mention-picker";
import { createTelegramMedia } from "./telegram-media";
import { createTelegramManagement } from "./telegram-management";
import { dismissDrawer } from "./ui/drawer-motion";
import { TelegramNotifications } from "./telegram-details-notifications";
import { TelegramDetails } from "./telegram-details";
import "./telegram-details.css";
import { RoomWindow } from "./room-window";
import { TypingActivity } from "./activity";
import { uploadForm } from "./transfer";
import { Recording, type RecordingKind } from "./recording";
import { RocketInteractions } from "./rocket-interactions";
import { ImageEditor } from "./image-editor/ImageEditor";
import "./image-editor/editor.css";
import { ChatAdmin } from "./chat-admin";
import { MiniApp } from "./mini-app";
import { InteractiveWidget } from "./widget";
import { AccountTools } from "./account-tools";
import { BotDialogs } from "./bot-dialog";
import { Expressions } from "./expressions";
import { Topics } from "./topics";
import { HistoryCache } from "./history-cache";
import { ChatResource } from "./chat-resource";
import { Drafts } from "./drafts";
import { Html, BrowserHost } from "@effect/ui/html";
import { Component, type View } from "@effect/ui";
import { Effect } from "effect";
import { api, ApiRequestError, chatPath } from "./api";
import {
  initialWorkspaceModel,
  reduceWorkspaceModel,
  WorkspaceMessage,
  WorkspaceModelSchema,
  type Panel,
  type StreamChange,
  type WorkspaceMessageType,
} from "./workspace/model";
import { WorkspaceEventSource, workspaceEventsSubscription } from "./workspace/events";
import {
  createBrowserHostAdapter,
  createTimelinePinController,
  findMessageElement,
  highlightMessageElement,
} from "./workspace/browser-host";
import {
  ConfirmDialog,
  ConnectionBanner,
  NoticeBanner,
  PinnedBar,
} from "./workspace/components";
import {
  CreateRoomDialog,
  ForwardDialog,
  ReactionPickerDialog,
  RoomContextMenu,
} from "./workspace/modals";
import {
  ConversationHeader,
  isMediaCapableFile,
  renderComposer,
  renderTimeline,
  reorderStagedFiles,
  type StagedSendMode,
} from "./workspace/conversation";
import {
  buildSearchHits,
  isChatUnread,
  renderSidebar,
  WorkspaceSearchPanel,
} from "./workspace/sidebar";
import {
  ChatNotificationsCard,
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
  hasFreshReactionPeople,
  hasFreshRocketUserProfile,
  messagePreview,
  rememberMediaDims,
  rememberReactionPeople,
  rememberRocketUserProfile,
  rocketReaction,
  quickEmoji,
  safeLink,
  type RocketUserProfile,
} from "./messages";
import { button, tool, type ViewHelper } from "./ui/controls";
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
  Source,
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
    host.saveViewState({ chatId, account, folder, archive, unreadOnly });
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
    editing = "",
    thread = "",
    image = "";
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
  let threadRows: Message[] = [],
    threadRevision = 0;
  let threadsList: Message[] = [],
    threadsFilter: ThreadsFilter = "all",
    threadsQuery = "",
    threadsCursor: string | null = null,
    threadsLoading = false,
    threadsRevision = 0,
    threadsTimer = 0,
    threadBackToList = false;
  let confirmDelete = "",
    confirmDisconnect = "",
    confirming = false,
    nearEnd = true;
  let unreadOnOpen: Chat | undefined;
  let imageEditKey = "";
  let imageIndex = 0,
    recordMenu = false;
  const recording = new Recording();
  let transfer:
    | { key: string; controller: AbortController; percent: number; files: ReadonlySet<File> }
    | undefined;
  signal.addEventListener("abort", () => transfer?.controller.abort(), { once: true });
  signal.addEventListener("abort", () => recording.cancel(), { once: true });
  const files = new Map<string, File[]>();
  const mediaKinds = new WeakMap<File, RecordingKind | StagedSendMode>();
  function effectiveFileMode(file: File): StagedSendMode {
    const kind = mediaKinds.get(file);
    if (kind === "file") return "file";
    if (kind === "media" || kind === "voice" || kind === "round-video") return "media";
    return isMediaCapableFile(file) ? "media" : "file";
  }
  function stage(key: string, added: File[]) {
    const current = files.get(key) ?? [];
    if (current.length + added.length > 10) {
      report(new Error("Choose up to 10 attachments"));
      return;
    }
    files.set(key, [...current, ...added]);
    draw();
  }
  const drafts = new Drafts(api, report);
  window.addEventListener("pagehide", () => void drafts.flushAll(), { signal });
  const reactions = new Map<string, boolean>();
  let update = () => {};
  const layout = installPaneSizing(root, signal);
  watchHistoryEdges(root, signal);
  const inboxWindow = new RoomWindow(() => draw());
  signal.addEventListener("abort", () => inboxWindow.close(), { once: true });
  let roomMenu = "";
  let folderMenu: string | null = null;
  let notifModal:
    | null
    | { scope: "global" }
    | { scope: "folder"; id: string }
    | { scope: "chat"; id: string } = null;
  let moreReactions = "",
    menuAnchor: DOMRect | undefined;
  let pendingRoomFlip: {
    viewKey: string;
    scrollTop: number;
    positions: Map<string, number>;
    visibleOrder: string[];
    promotedId?: string;
  } | null = null;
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
  const sidebarViewKey = () => JSON.stringify([account, folder, archive, query, unreadOnly]);
  function captureSidebarFlip(promotedId?: string) {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const nav = root.querySelector<HTMLElement>(".sidebar nav");
    if (!nav) return;
    const positions = new Map<string, number>();
    const visibleOrder: string[] = [];
    for (const el of nav.querySelectorAll<HTMLElement>('.room[data-action="room"]')) {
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
      scrollTop: nav.scrollTop,
      positions,
      visibleOrder,
      promotedId,
    };
  }
  function playSidebarFlip(nav: HTMLElement) {
    const flip = pendingRoomFlip;
    pendingRoomFlip = null;
    if (!flip || flip.viewKey !== sidebarViewKey()) return;
    if (Math.abs(nav.scrollTop - flip.scrollTop) > 4) return;
    const nextOrder: string[] = [];
    const moving: { el: HTMLElement; delta: number }[] = [];
    for (const el of nav.querySelectorAll<HTMLElement>('.room[data-action="room"]')) {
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
    void nav.offsetHeight;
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
    { timestamp: number; summary?: string; lastMessage?: Chat["lastMessage"]; recordedAt: number }
  >();
  function sortChatsInPlace(chats: Chat[], accounts: Workspace["accounts"]) {
    const accountRank = new Map(accounts.map((a, i) => [a.id, i]));
    chats.sort((a, b) => {
      if (a.pinned && b.pinned) {
        if (a.accountId !== b.accountId) {
          return (accountRank.get(a.accountId) ?? 0) - (accountRank.get(b.accountId) ?? 0);
        }
        return (a.pinnedOrder ?? Number.MAX_SAFE_INTEGER) - (b.pinnedOrder ?? Number.MAX_SAFE_INTEGER);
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
  ) {
    const chat = snapshot.chats.find((c) => c.id === chatId);
    if (!chat) return;
    const ts = Math.max(
      chatOrderTime(chat),
      Number(lastMessage?.timestamp) || 0,
      Number(activityTimestamp) || 0,
    );
    if (preview) chat.summary = preview;
    if (lastMessage) chat.lastMessage = lastMessage;
    if (ts > 0) chat.timestamp = ts;
    liveChatUpdates.set(chatId, {
      timestamp: ts,
      summary: preview ?? liveChatUpdates.get(chatId)?.summary,
      lastMessage: lastMessage ?? liveChatUpdates.get(chatId)?.lastMessage,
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
    }
  }
  const draw = () => {
    const composer = host.captureComposerSelection(draftKey());
    update();
    host.scheduleAfterRender({
      composer,
      currentDraftKey: draftKey,
      layout,
      markVisibleRead: markVisibleHistoryRead,
      popupOpen: Boolean(menu || roomMenu || folderMenu !== null),
      menuAnchor,
      measureInbox: (nav) => {
        inboxWindow.measure(nav);
        if (nav) playSidebarFlip(nav);
      },
    });
  };
  const activity = new TypingActivity(draw);
  signal.addEventListener("abort", () => activity.close(), { once: true });
  let replying = "",
    widgetMessage = "";
  const history = new Conversation(draw);
  function restoreChat() {
    if (history.id) return;
    const id = savedView.chatId || host.readSavedChatId();
    if (id && snapshot.chats.some(chat => chat.id === id)) choose(id);
  }
  async function restoreInbox() {
    try {
      const cached = await api<Workspace>("workspace?cached=1");
      if (initialized || signal.aborted) return;
      if (!Array.isArray(cached.accounts) || !Array.isArray(cached.chats) || !Array.isArray(cached.folders) || !cached.settings) return;
      snapshot = cached;
      initialized = true;
      restoreChat();
      updateTab(cached.chats);
      draw();
    } catch { /* The live workspace snapshot can still initialize the app. */ }
  }
  signal.addEventListener("abort", () => void history.close(), { once: true });
  const telegramMedia = createTelegramMedia({
    messages: () => history.messages,
    title: (id) => snapshot.chats.find((c) => c.id === id)?.name || "Voice message",
    signal,
  });
  let queued: Message[] = [],
    queueRevision = 0;
  const queueReads = new ChatResource<Message[]>();
  const localSends = new Map<string, { message: Message; body: Record<string, unknown> }>();
  const retryOnReconnect = new Set<string>();
  const sendingChats = new Map<string, Promise<void>>();
  const deliveredRequests = new Set<string>();
  function rememberDelivered(requestId?: string) {
    if (!requestId) return;
    deliveredRequests.add(requestId);
    if (deliveredRequests.size > 200) {
      deliveredRequests.delete(deliveredRequests.values().next().value!);
    }
  }
  function filterActiveQueue(items: Message[]) {
    return items.filter((m) => !m.requestId || !deliveredRequests.has(m.requestId));
  }
  function displayedQueue() {
    return mergeMessages([...Array.from(localSends.values(), item => item.message)
      .filter(message => message.chatId === history.id), ...filterActiveQueue(queued)]);
  }
  let queueReconcileTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingUpdateReload = false;
  function maybeReloadForUpdate() {
    if (!pendingUpdateReload || signal.aborted) return;
    if (localSends.size > 0 || transfer || queued.some((m) => m.delivery !== "failed")) return;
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
    if (!queued.some((m) => m.delivery !== "failed")) {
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
  signal.addEventListener("abort", () => clearTimeout(queueReconcileTimer), { once: true });
  root.addEventListener("focusout", () => {
    if (pendingUpdateReload) setTimeout(maybeReloadForUpdate, 50);
  }, { signal });
  function deliverLocal(id: string) {
    const item = localSends.get(id);
    if (!item) return;
    const cid = item.message.chatId;
    retryOnReconnect.delete(id);
    item.message.delivery = "queued";
    const job = (sendingChats.get(cid) ?? Promise.resolve()).then(async () => {
      try {
        if (!localSends.has(id)) return;
        item.message.delivery = "sending";
        draw();
        const timeout =
          typeof AbortSignal !== "undefined" && "timeout" in AbortSignal
            ? AbortSignal.timeout(15_000)
            : undefined;
        const accepted = await api<Message>(chatPath(cid, "/outbox"), "POST", item.body, timeout);
        localSends.delete(id);
        queueReads.invalidate(cid);
        if (deliveredRequests.has(id) || (accepted.delivery as string) === "sent") {
          rememberDelivered(id);
          queued = queued.filter((m) => m.requestId !== id && m.id !== "outbox:" + id);
          if ((accepted.delivery as string) === "sent" && history.id === cid) {
            history.invalidate(cid);
            void history.reload();
          }
          scheduleQueueReconcile();
          draw();
          return;
        }
        if (accepted.id && !accepted.id.startsWith("outbox:")) {
          rememberDelivered(id);
          queued = queued.filter((m) => m.requestId !== id && m.id !== "outbox:" + id);
          const liveChat = snapshot.chats.find((c) => c.id === cid);
          if (liveChat && (!accepted.parent || liveChat.source === "Telegram")) {
            liveChat.lastMessage = {
              id: accepted.id,
              mine: accepted.mine,
              timestamp: accepted.timestamp,
              raw:
                typeof accepted.raw?.unread === "boolean"
                  ? { unread: accepted.raw.unread }
                  : undefined,
            };
          }
          history.applyDelivered(cid, accepted, id);
          applyThreadMessage(cid, accepted);
          scheduleQueueReconcile();
          draw();
          return;
        }
        if (history.id === cid) {
          queued = filterActiveQueue(mergeMessages([...queued, accepted]));
          scheduleQueueReconcile();
          draw();
          void loadQueue();
        }
      } catch (reason) {
        if (isTransientError(reason)) {
          retryOnReconnect.add(id);
          item.message.delivery = "queued";
          item.message.error = undefined;
          draw();
          const retryTimer = setTimeout(() => {
            if (!signal.aborted && retryOnReconnect.has(id)) deliverLocal(id);
          }, 2500);
          signal.addEventListener("abort", () => clearTimeout(retryTimer), { once: true });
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
    const prevPending = queued
      .filter((m) => m.delivery !== "failed")
      .map((m) => m.requestId || m.id);
    try {
      const items = filterActiveQueue(
        await queueReads.read(cid, () => api<Message[]>(chatPath(cid, "/outbox"))),
      );
      if (history.id === cid && seq === queueRevision) {
        const nextIds = new Set(items.map((m) => m.requestId || m.id));
        const clearedPending = prevPending.filter((pid) => !nextIds.has(pid));
        queued = items;
        scheduleQueueReconcile();
        draw();
        if (clearedPending.length > 0) {
          for (const pid of clearedPending) {
            rememberDelivered(pid.startsWith("outbox:") ? pid.slice(7) : pid);
          }
          history.invalidate(cid);
          void history.reload();
          void refresh(selected()?.accountId);
        }
      }
    } catch (e) {
      if (history.id === cid && seq === queueRevision) {
        if (queued.some((m) => m.delivery !== "failed")) scheduleQueueReconcile();
        report(e);
      }
    }
  }
  const topics = new Topics(() => history.id, draw, report);
  const mentions = new MentionPicker(drafts,draw);
  const selected = () => snapshot.chats.find((c) => c.id === history.id);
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
  const telegramDetails = new TelegramDetails(draw, async (id, mid) => {
    const chat = snapshot.chats.find((c) => c.id === id);
    if (!chat) throw Error("This conversation is not available in your chat list.");
    if (id !== history.id) choose(id);
    panel = "";
    list = false;
    if (mid) {
      if (history.anchor || !history.messages.some((m) => m.id === mid)) {
        await history.around(mid);
      }
      if (history.id !== id) return;
      draw();
      requestAnimationFrame(() =>
        highlightMessageElement(findMessageElement(root, mid, true), { highlight: true }),
      );
    } else draw();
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
  let expressionTimer = 0;
  const nativeRail = new NativeFolders();
  const telegramManagement = createTelegramManagement(
    () => snapshot.chats,
    () => navigator.onLine,
    draw,
    () => void loadNativeRail(),
    async (id) => {
      await refresh();
      choose(id);
    },
    (page) => void chatAdmin.open(page),
  );
  const railFolders = () => [
    ...snapshot.folders,
    ...(account && account === nativeRail.account ? nativeRail.rail() : []),
  ];
  async function loadNativeRail() {
    const id = account;
    if (!snapshot.accounts.some((a) => a.id === id && a.source === "Telegram")) {
      nativeRail.close();
      return;
    }
    try {
      await nativeRail.load(id);
      if (account === id) {
        if (folder && !railFolders().some((f) => f.id === folder)) folder = "";
        draw();
      }
    } catch (e) {
      if (account === id) report(e);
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
  const draftKey = () =>
    JSON.stringify([history.id, panel === "thread" ? thread : topics.active, editing]);
  let composerDraftsReady = false;
  let loadedComposerKey = "";
  function loadDrafts(id: string) {
    if (!id) return;
    loadedComposerKey = draftKey();
    if (drafts.reads.peek(id)) {
      composerDraftsReady = true;
      return;
    }
    void drafts.load(id).then(() => {
      if (history.id === id && drafts.reads.peek(id)) {
        composerDraftsReady = true;
        draw();
      }
    }).catch((e) => { if (history.id === id) report(e); });
  }
  const pinReads = new ChatResource<Message[]>();
  const pinCache = new HistoryCache("derp-messenger-pins");
  signal.addEventListener("abort", () => void pinCache.close(), { once: true });
  let openController: AbortController | undefined;
  signal.addEventListener("abort", () => {
    openController?.abort();
    clearTimeout(expressionTimer);
  }, { once: true });
  function loadPins(id: string) {
    if (selected()?.source !== "Telegram" || pinReads.peek(id)) return;
    const request = pinReads.read(id, async () => {
      const pins: Message[] = [];
      let total: number;
      do {
        const page = await api<{messages: Message[]; total: number}>(chatPath(id, "/pinned?count=100&offset=" + pins.length));
        if (!page.messages.length) break;
        pins.push(...page.messages);
        total = page.total;
      } while (pins.length < total);
      return pins;
    });
    void request.then(pins => {
      if (!pinReads.current(id, request)) return;
      void pinCache.write(id, {messages: pins, cursor: null});
      if (history.id === id) draw();
    }).catch(() => {});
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
    img.src = safe;
  }
  function prewarmMessagesMedia(msgs: readonly Message[]) {
    let mediaCount = 0;
    for (let i = msgs.length - 1; i >= 0 && i >= msgs.length - 8; i--) {
      const m = msgs[i]!;
      if (m.avatar) prewarmImage(m.avatar);
      if (
        mediaCount < 4 &&
        m.attachment &&
        ["photo", "image", "sticker"].includes(m.kind.toLowerCase())
      ) {
        prewarmImage(m.attachment);
        mediaCount++;
      }
    }
  }
  function prefetchChat(id: string) {
    if (!id || id === history.id || signal.aborted) return;
    const chat = snapshot.chats.find((c) => c.id === id);
    if (chat?.avatar) prewarmImage(chat.avatar);
    if (chat?.source === "Telegram" && !pinReads.peek(id)) {
      loadPins(id);
    }
    const freshEnough = history.hasCached(id) && Date.now() - (prefetchedAt.get(id) ?? 0) < 20_000;
    if (freshEnough || prefetching.has(id) || prefetching.size >= 2) return;
    prefetching.add(id);
    void api<{
      history: History | null;
      outbox: Message[];
      drafts: { thread: string; editing: string; text: string; mentions?: { peerId: string; offset: number; length: number }[] }[];
    }>(chatPath(id, "/open"), "GET", undefined, signal)
      .then((bundle) => {
        if (signal.aborted) return;
        prefetchedAt.set(id, Date.now());
        if (bundle.history) {
          history.hydrate(id, bundle.history);
          prewarmMessagesMedia(bundle.history.messages);
        }
        if (!queueReads.peek(id)) {
          void queueReads.read(id, () => Promise.resolve(filterActiveQueue(bundle.outbox)));
        }
        if (!drafts.reads.peek(id)) {
          drafts.hydrate(id, bundle.drafts);
        }
      })
      .catch(() => {})
      .finally(() => {
        prefetching.delete(id);
      });
  }
  function choose(id: string) {
    if (history.id && history.id !== id) {
      const prevTimeline = root.querySelector<HTMLElement>(".timeline");
      if (prevTimeline) {
        savedScrolls.set(history.id, { nearEnd, scrollTop: prevTimeline.scrollTop });
        if (savedScrolls.size > 100) {
          savedScrolls.delete(savedScrolls.keys().next().value!);
        }
      }
    }
    openController?.abort();
    openController = undefined;
    composerDraftsReady = false;
    activePin = "";
    persistViewState(id);
    mentions.clear();
    replying = widgetMessage = moreReactions = "";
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
    recordMenu = false;
    recording.cancel();
    menu = editing = thread = image = botNotice = botUrl = "";
    threadLoading = false;
    threadError = "";
    clearTimeout(threadRetryTimer);
    threadRetryTimer = undefined;
    threadRevision++;
    hiddenKeyboard = "";
    emoji = false;
    searchOpen = false;
    panel = "";
    list = false;
    error = "";
    const restoredScroll = id ? savedScrolls.get(id) : undefined;
    nearEnd = restoredScroll ? restoredScroll.nearEnd : true;
    threadsList = [];
    threadsCursor = null;
    threadsQuery = "";
    threadsFilter = "all";
    threadsLoading = false;
    threadsRevision++;
    clearTimeout(threadsTimer);
    threadBackToList = false;
    pendingPrepend = undefined;
    lastAutoOlderCursor = "";
    const cachedQueue = queueReads.peek(id);
    queued = cachedQueue?.value ?? [];
    history.select(id);
    syncActiveChatPresence();
    const needOpenBundle = !!id && (!cachedQueue || !drafts.reads.peek(id) || !history.messages.length);
    if (needOpenBundle) {
      loadedComposerKey = draftKey();
      const controller = new AbortController();
      openController = controller;
      const seq = ++queueRevision;
      void api<{
        history: History | null;
        outbox: Message[];
        drafts: { thread: string; editing: string; text: string; mentions?: { peerId: string; offset: number; length: number }[] }[];
      }>(chatPath(id, "/open"), "GET", undefined, controller.signal)
        .then((bundle) => {
          if (controller.signal.aborted || history.id !== id) return;
          if (bundle.history) {
            history.hydrate(id, bundle.history);
            prewarmMessagesMedia(bundle.history.messages);
          }
          if (seq === queueRevision) {
            queued = filterActiveQueue(bundle.outbox);
            void queueReads.read(id, () => Promise.resolve(bundle.outbox));
            scheduleQueueReconcile();
          }
          drafts.hydrate(id, bundle.drafts);
          composerDraftsReady = true;
          draw();
        })
        .catch(() => {
          if (controller.signal.aborted || history.id !== id) return;
          if (!cachedQueue) void loadQueue();
          loadDrafts(id);
        });
    } else {
      loadDrafts(id);
    }
    const chat = selected();
    loadPins(id);
    draw();
    if (restoredScroll && !restoredScroll.nearEnd) {
      const targetTop = restoredScroll.scrollTop;
      requestAnimationFrame(() => {
        if (history.id !== id) return;
        const el = root.querySelector<HTMLElement>(".timeline");
        if (el) el.scrollTop = targetTop;
      });
    }
    if (id && !host.isNarrowViewport()) focus(".composer textarea");
    if (chat?.type === "Forum") void topics.list();
    unreadOnOpen = chat?.unread || chat?.unreadMark ? chat : undefined;
  }
  function isTransientError(reason: unknown) {
    if (reason instanceof TypeError) return true;
    if (reason instanceof Error && (reason.name === "TimeoutError" || reason.name === "AbortError")) {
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
  let refreshController: AbortController | undefined;
  let refreshBackoff = 1000;
  signal.addEventListener(
    "abort",
    () => {
      refreshController?.abort();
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
  async function refresh(accountId?: string) {
    const version = ++revision;
    refreshController?.abort();
    const controller = new AbortController();
    refreshController = controller;
    try {
      const path = accountId
        ? "workspace?accountId=" + encodeURIComponent(accountId)
        : "workspace";
      const next = await api<Workspace>(path, "GET", undefined, controller.signal);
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
        const delays = next.accounts.filter(entry => unavailable.has(entry.id))
          .map(entry => entry.retryAt ? Math.max(1000, entry.retryAt - now) : 30000);
        retrySnapshot = setTimeout(() => void refresh(), Math.min(2147483647, ...delays));
      }
      const selectableIds = new Set(next.chats.map(chat => chat.id));
      for (const chat of snapshot.chats) {
        if (selectableIds.has(chat.id)) continue;
        pinReads.invalidate(chat.id);
        drafts.discard(chat.id);
        queueReads.invalidate(chat.id);
        topics.firstPage.invalidate(chat.id);
        telegramDetails.appearance.reads.invalidate(chat.id);
        for (const key of [...files.keys()]) {
          try { if (JSON.parse(key)[0] === chat.id) files.delete(key); } catch {}
        }
        for (const key of [...reactions.keys()]) {
          if (key.startsWith(chat.id + "\0") || key.startsWith(chat.id + ":")) reactions.delete(key);
        }
      }
      const lostSelection = !!history.id && !selectableIds.has(history.id);
      void history.retain(selectableIds);
      void pinCache.retain(selectableIds);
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
          if (nextTime >= livePatch.timestamp) {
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
      if (initialized) captureSidebarFlip();
      snapshot = next;
      if (!initialized) restoreChat();
      updateTab(next.chats);
      telegramManagement.notify();
      initialized = true;
      if (account && next.accounts.length > 0 && !next.accounts.some((a) => a.id === account)) {
        account = "";
        persistViewState();
      }
      const awaitingNativeRail =
        Boolean(account) &&
        account !== nativeRail.account &&
        next.accounts.some((a) => a.id === account && a.source === "Telegram");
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
        queued = [];
        queueRevision++;
        topics.reset();
        void telegramDetails.appearance.select(undefined, draw);
        thread = "";
        panel = "";
      }
      draw();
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
  let threadCursor: string | null = null,
    threadDepth = 1,
    loadedThread = "",
    threadLoading = false,
    threadError = "",
    threadRetryTimer: number | undefined;
  function applyThreadMessage(chatId: string, msg: Message) {
    if (chatId !== history.id || !thread) return;
    if (msg.parent !== thread && msg.id !== thread) return;
    threadRows = mergeMessages([...threadRows, msg]);
    if (panel === "thread" && msg.mine) scrollEnd();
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
    if (!sameThread) {
      loadedThread = key;
      threadRows = [];
      threadDepth = 1;
      threadCursor = null;
    }
    const pages = more ? 1 : threadDepth;
    let cursor = more ? threadCursor : null;
    if (more && !cursor) return;
    const original =
      history.messages.find((m) => m.id === mid) ?? threadsList.find((m) => m.id === mid);
    const rows = more ? [...threadRows] : original ? [original] : [];
    const hadLoadedReplies = sameThread && threadRows.length > 0 && !threadError;
    const silentRefresh = !more && hadLoadedReplies;
    if (!more && !threadRows.length && original) threadRows = [original];
    threadError = "";
    if (!silentRefresh) {
      threadLoading = true;
      draw();
    }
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
      const recentMine =
        !more && sameThread
          ? threadRows.filter((m) => m.mine && Date.now() - m.timestamp < 15_000)
          : [];
      threadRows = mergeMessages([...rows, ...recentMine]);
      threadCursor = cursor;
      threadError = "";
      if (more) threadDepth++;
      markThreadReadIfFocused(id, mid);
    } catch (e) {
      if (version === threadRevision && mid === thread && id === history.id) {
        if (isTransientError(e) && retryAttempt < 2) {
          scheduledRetry = true;
          threadRetryTimer = window.setTimeout(() => {
            if (!signal.aborted && version === threadRevision && mid === thread && id === history.id) {
              void loadThread(more, retryAttempt + 1);
            }
          }, 1000 * (retryAttempt + 1));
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
  async function loadThreads(more = false) {
    const id = history.id;
    if (!id) return;
    const cursor = more ? threadsCursor : null;
    if (more && !cursor) return;
    const version = ++threadsRevision;
    threadsLoading = true;
    if (!more) {
      threadsList = [];
      threadsCursor = null;
    }
    draw();
    try {
      const apiType = threadsFilter === "mentions" ? "all" : threadsFilter;
      const query = new URLSearchParams({ count: "50", type: apiType });
      if (threadsQuery.trim()) query.set("q", threadsQuery.trim());
      if (cursor) query.set("cursor", cursor);
      const result = await api<{ messages: Message[]; cursor?: string | null }>(
        chatPath(id, "/threads?" + query),
      );
      if (version !== threadsRevision || id !== history.id) return;
      const incoming = result.messages || [];
      threadsList = more
        ? [...new Map([...threadsList, ...incoming].map((m) => [m.id, m])).values()]
        : incoming;
      threadsCursor = result.cursor ?? null;
    } catch (e) {
      if (version === threadsRevision && id === history.id) report(e);
    } finally {
      if (version === threadsRevision) {
        threadsLoading = false;
        draw();
      }
    }
  }
  let syncTimer = 0;
  const dirty = new Set<string>();
  let workspaceChanged = false;
  let workspaceAllAccounts = false;
  const workspaceAccountIds = new Set<string>();
  function scheduleSync(workspace: boolean, chatId?: string, accountId?: string) {
    if (workspace) {
      workspaceChanged = true;
      if (accountId) workspaceAccountIds.add(accountId);
      else workspaceAllAccounts = true;
    }
    if (chatId) dirty.add(chatId);
    if (syncTimer) return;
    syncTimer = window.setTimeout(() => {
      syncTimer = 0;
      if (workspaceChanged) {
        const scopedAccount =
          !workspaceAllAccounts && workspaceAccountIds.size === 1
            ? workspaceAccountIds.values().next().value
            : undefined;
        workspaceChanged = false;
        workspaceAllAccounts = false;
        workspaceAccountIds.clear();
        void refresh(scopedAccount).then(loadNativeRail);
      }
      if (dirty.has(history.id)) {
        void history.reload();
        if (topics.active) void topics.select(topics.active);
        if (panel === "thread") void loadThread();
      }
      dirty.clear();
    }, 80);
  }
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
    draw();
  }
  function handleStreamDisconnected() {
    live = false;
    clearTransientError();
    draw();
  }
  function handleStreamMalformed() {
    history.invalidate();
    scheduleSync(true, history.id);
  }
  function handleStreamChange(change: StreamChange) {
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
      const incoming = change.message as Message;
      let matchedRequestId: string | undefined;
      if (incoming.mine) {
        const needle = (incoming.text || "").trim();
        const incomingParent = incoming.parent || "";
        for (const [reqId, item] of localSends) {
          if (
            item.message.chatId === change.chatId &&
            (item.message.text || "").trim() === needle &&
            (item.message.parent || "") === incomingParent
          ) {
            matchedRequestId = reqId;
            break;
          }
        }
        if (!matchedRequestId) {
          const match = queued.find(
            (m) =>
              m.delivery !== "failed" &&
              m.chatId === change.chatId &&
              (m.text || "").trim() === needle &&
              (m.parent || "") === incomingParent,
          );
          if (match?.requestId) matchedRequestId = match.requestId;
        }
        if (matchedRequestId) {
          rememberDelivered(matchedRequestId);
          localSends.delete(matchedRequestId);
          retryOnReconnect.delete(matchedRequestId);
          queued = queued.filter(
            (m) => m.requestId !== matchedRequestId && m.id !== "outbox:" + matchedRequestId,
          );
          queueReads.invalidate(change.chatId);
          scheduleQueueReconcile();
        }
      }
      const isExisting =
        Boolean(change.isUpdate) ||
        history.messages.some((m) => m.id === incoming.id) ||
        threadRows.some((m) => m.id === incoming.id);
      history.applyDelivered(change.chatId, incoming, matchedRequestId);
      applyThreadMessage(change.chatId, incoming);
      const isWindowFocused = () =>
        !document.hidden && (typeof document.hasFocus !== "function" || document.hasFocus());
      const chat = snapshot.chats.find((c) => c.id === change.chatId);
      if (chat && !isExisting) {
        const preview = messagePreview(incoming) || incoming.text || incoming.fileName || incoming.kind || "";
        const activelyViewing =
          history.id === change.chatId && isWindowFocused() && nearEnd && !topics.active;
        const viewingThread =
          Boolean(incoming.parent) &&
          panel === "thread" &&
          thread === incoming.parent &&
          history.id === change.chatId &&
          isWindowFocused();
        if (!incoming.mine) {
          if (chat.source === "Rocket.Chat" && incoming.parent) {
            if (!viewingThread && change.threadRelevant !== false) {
              const existing = chat.unreadThreads ?? [];
              if (!existing.includes(incoming.parent)) {
                chat.unreadThreads = [...existing, incoming.parent];
              }
            }
          } else if (!activelyViewing) {
            if (chat.source === "Rocket.Chat" && chat.type !== "Direct message") {
              chat.unreadMark = true;
            } else {
              chat.unread = (chat.unread || 0) + 1;
            }
          }
        }
        if (!(chat.source === "Rocket.Chat" && incoming.parent && change.threadRelevant === false)) {
          promoteChatToTop(
            change.chatId,
            chat.source === "Rocket.Chat" && incoming.parent ? undefined : preview || undefined,
            chat.source === "Rocket.Chat" && incoming.parent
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
      } else if (isExisting) {
        draw();
      }
      if (!isExisting && history.id === change.chatId && !incoming.mine && isWindowFocused() && nearEnd && !topics.active) {
        markVisibleHistoryRead(true);
      }
      return;
    }
      if (change.kind === "message-delivered" && change.chatId && change.message) {
        const delivered = change.message as Message;
        if (change.requestId) {
          rememberDelivered(change.requestId);
          localSends.delete(change.requestId);
          retryOnReconnect.delete(change.requestId);
          queued = queued.filter(
            (m) => m.requestId !== change.requestId && m.id !== "outbox:" + change.requestId,
          );
        }
        const liveChat = snapshot.chats.find((c) => c.id === change.chatId);
        if (liveChat) {
          const isRocketThread = liveChat.source === "Rocket.Chat" && Boolean(delivered.parent);
          const deliveredPreview = messagePreview(delivered) || delivered.text || delivered.fileName || delivered.kind || "";
          promoteChatToTop(
            change.chatId,
            isRocketThread ? undefined : deliveredPreview || undefined,
            isRocketThread
              ? undefined
              : {
                  id: delivered.id,
                  mine: delivered.mine,
                  timestamp: delivered.timestamp,
                  raw: typeof delivered.raw?.unread === "boolean" ? { unread: delivered.raw.unread } : undefined,
                },
            delivered.timestamp,
          );
        }
        queueReads.invalidate(change.chatId);
        history.applyDelivered(change.chatId, delivered, change.requestId);
        applyThreadMessage(change.chatId, delivered);
        scheduleQueueReconcile();
        return;
      }
    if (change.kind === "outbox" || change.kind === "drafts") {
      if (change.kind === "outbox") {
        queueReads.invalidate(change.chatId);
        if (change.chatId === history.id) void loadQueue();
      } else {
        drafts.reads.invalidate(change.chatId);
        if (change.chatId === history.id && !composerDraftsReady) loadDrafts(history.id);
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
      if (selected()?.accountId === change.accountId) loadPins(history.id);
      scheduleSync(true, selected()?.accountId === change.accountId ? history.id : undefined, change.accountId);
    } else scheduleSync(change.kind === "workspace", change.chatId, change.accountId);
  }
  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(syncTimer);
    },
    { once: true },
  );
  async function find(more = false) {
    const term = searchTerm.trim(),
      id = history.id,
      version = ++searchRevision;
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
      }>(searchGlobal ? "search?" + params : chatPath(id, "/search?" + params));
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
  const timeline = (h: ViewHelper<WorkspaceMessageType>, rows: Message[], scope: string) =>
    renderTimeline(h, {
      rows,
      scope,
      chat: selected(),
      allChats: snapshot.chats,
      pinnedMessages: selected()?.source === "Telegram" ? pinReads.peek(history.id)?.value : undefined,
      activeMenuId: menu,
      telegramMedia,
      renderKeyFor: (id) => history.renderKeyFor(id),
    });
  const typingText = (topic?: string) =>
    activity.status(history.id, topic || undefined, selected()?.type === "Direct message") || "";
  const composer = (h: ViewHelper<WorkspaceMessageType>) => {
    const key = draftKey();
    const stagedFiles = files.get(key) ?? [];
    const stagedFileModes = new Map<File, StagedSendMode>(
      stagedFiles.map((f) => [f, effectiveFileMode(f)]),
    );
    return renderComposer(h, {
      draftKey: key,
      text: drafts.get(key) || "",
      panel,
      historyMessages: history.messages,
      hiddenKeyboard,
      replying,
      replyPreview: replying ? messagePreview(getMessage(replying)) || "Reply" : "",
      editing,
      emojiOpen: emoji,
      emojiView: emoji ? expressions.view(h) : false,
      stagedFiles,
      stagedFileModes,
      supportsMediaToggle: selected()?.source === "Telegram",
      uploadPercent: transfer?.key === key ? transfer.percent : undefined,
      uploadingFiles: transfer?.key === key ? transfer.files : undefined,
      recordMenu,
      recordingActive: recording.active,
      mentionsView: mentions.view(h, key),
      mentionsListId: mentions.listId(key),
      mentionsSelectedId: mentions.selectedId(key),
      busy,
      canRecord: typeof MediaRecorder !== "undefined" && Boolean(navigator.mediaDevices),
    });
  };
  const sidebar = (h: ViewHelper<WorkspaceMessageType>) => {
    const pendingPreviews = new Map<string, Message>();
    for (const { message } of localSends.values()) {
      if (
        !message.parent ||
        snapshot.chats.find((c) => c.id === message.chatId)?.source === "Telegram"
      ) {
        pendingPreviews.set(message.chatId, message);
      }
    }
    const availableFolders = railFolders();
    const selectedFolder = availableFolders.find((f) => f.id === folder);
    const visibleCount = snapshot.chats.filter(
      (c) =>
        (!account || c.accountId === account) &&
        (selectedFolder ? contains(selectedFolder, c) : !!c.archived === archive) &&
        (!unreadOnly || isChatUnread(c) || c.id === history.id) &&
        c.name.toLowerCase().includes(query.trim().toLowerCase()),
    ).length;
    const senders = Array.from(
      new Map(history.messages.filter((m) => m.senderId).map((m) => [m.senderId!, m.author])),
      ([id, author]) => ({ id, author }),
    );
    return renderSidebar(h, {
      chats: snapshot.chats,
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
      windowRange: inboxWindow.range(
        visibleCount,
        JSON.stringify([account, folder, archive, query, unreadOnly]),
      ),
      topicsEnabled: topics.enabled,
      topicsView: topics.enabled ? topics.view(h, selected()?.name || "Topics") : false,
      searchOpen,
      searchPanelView:
        searchOpen &&
        WorkspaceSearchPanel(h, {
          key: "search",
          props: {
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
          },
          onEmit: {
            Close: () => {
              closeSearch();
              return WorkspaceMessage.SetSearchOpen({ open: false });
            },
            ToggleFilters: () => {
              filtersOpen = !filtersOpen;
              return WorkspaceMessage.SetFiltersOpen({ open: filtersOpen });
            },
            ToggleScope: () => {
              searchGlobal = !searchGlobal;
              void find();
              return WorkspaceMessage.SetSearchScope({ global: searchGlobal });
            },
            UpdateTerm: ({ term }) => {
              searchTerm = term;
              searchRevision++;
              clearTimeout(searchTimer);
              searchTimer = window.setTimeout(() => void find(), 220);
              return WorkspaceMessage.SetSearchTerm({ term });
            },
            UpdateFilter: ({ key, value }) => {
              searchFilters[key] = value;
              void find();
              return WorkspaceMessage.SetSearchFilter({ key, value });
            },
            Submit: () => {
              clearTimeout(searchTimer);
              void find();
              return WorkspaceMessage.Sync();
            },
            LoadMore: () => {
              void find(true);
              return WorkspaceMessage.Sync();
            },
            SelectResult: ({ chatId, messageId }) => {
              void doAction("search-result", JSON.stringify([chatId, messageId]), root).catch(report);
              return WorkspaceMessage.Sync();
            },
          },
        }),
    });
  };
  let memberNames: string[] = [];
  let collection: Message[] = [];
  let loadingCollection = false;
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
      parts.push(eff.muted ? "Muted" : eff.mode === "none" ? "Off" : eff.mode === "mentions" ? "Mentions" : "All");
      const ex: string[] = [];
      if (eff.exceptions?.directMentions) ex.push("@me");
      if (eff.exceptions?.threadRepliesParticipating) ex.push("my threads");
      if (eff.exceptions?.repliesToMe) ex.push("replies");
      if (eff.exceptions?.broadcastMentions) ex.push("@all/@here");
      if (ex.length) parts.push("allows " + ex.join(", "));
      if (eff.scheduleState?.suppressed) {
        parts.push(eff.scheduleState.kind === "active_hours" ? "outside work hours" : "quiet hours now");
      } else if (eff.schedule?.enabled) {
        parts.push(eff.schedule.kind === "active_hours" ? "work hours" : "quiet hours");
      }
      if (eff.aiTriage && eff.aiTriage !== "off") parts.push("AI: " + eff.aiTriage);
      const srcSet = new Set(
        Object.values(res.sources || {}).filter((s) => s && s !== "default"),
      );
      const folderSrc = [...srcSet].find((s) => s.startsWith("folder:"));
      if (folderSrc) parts.push("from " + folderSrc.replace(/^folder:/, "folder "));
      chatNotificationExplain = { chatId, summary: "Effective: " + parts.join(" · ") };
      if (!signal.aborted) draw();
    } catch {}
  }
  function renderNotifModal(h: ViewHelper<WorkspaceMessageType>) {
    const modal = notifModal;
    if (!modal) return false;
    if (modal.scope === "global") {
      return h.dialog
        .key("notif-modal:global")
        .class("pref-dialog notif-modal-dialog notif-modal-fullscreen")
        .attr("aria-label", "Notification settings")
        .children(
          h.header.class("notif-modal-header").children(
            h.div.class("notif-modal-titles").children(
              h.h2.children("Notifications"),
              h.p.children("Global defaults, schedule, AI triage & activity log"),
            ),
            tool(h, "x", "Close notifications", "notif-modal-close"),
          ),
          h.div.class("notif-modal-body").children(
            renderNotificationEditor(h, {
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
            }),
          ),
        );
    }
    if (modal.scope === "folder") {
      const folderObj = snapshot.folders.find((f) => f.id === modal.id);
      if (!folderObj) return false;
      const p = folderObj.notifications ?? null;
      return h.dialog
        .key("notif-modal:folder:" + folderObj.id)
        .class("pref-dialog notif-modal-dialog notif-modal-scoped")
        .attr("aria-label", "Folder notification settings")
        .children(
          h.header.class("notif-modal-header").children(
            h.div.class("notif-modal-titles").children(
              h.h2.children("Notifications · " + folderObj.name),
              h.p.children("Applies to chats in this folder unless overridden per chat"),
            ),
            h.div.class("notif-modal-header-actions").children(
              p && button(h, "Reset to inherit", "notif-modal-clear", "", "notif-chip"),
              tool(h, "x", "Close notifications", "notif-modal-close"),
            ),
          ),
          h.div.class("notif-modal-body").children(
            renderNotificationEditor(h, {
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
            }),
          ),
        );
    }
    const chatObj = snapshot.chats.find((chat) => chat.id === modal.id);
    if (!chatObj) return false;
    return h.dialog
      .key("notif-modal:chat:" + chatObj.id)
      .class("pref-dialog notif-modal-dialog notif-modal-scoped")
      .attr("aria-label", "Chat notification settings")
      .children(
        h.header.class("notif-modal-header").children(
          h.div.class("notif-modal-titles").children(
            h.h2.children("Notifications · " + chatObj.name),
            h.p.children(chatObj.source + " · " + providerName(chatObj)),
          ),
          h.div.class("notif-modal-header-actions").children(
            button(h, "Reset overrides", "notif-modal-clear", "", "notif-chip"),
            tool(h, "x", "Close notifications", "notif-modal-close"),
          ),
        ),
        h.div.class("notif-modal-body").children(
          renderNotificationEditor(h, {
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
          }),
        ),
      );
  }
  function renderPanel(h: ViewHelper<WorkspaceMessageType>, c?: Chat) {
    if (panel === "settings") {
      if (folders.active() || creatingRoom) return false;
      const rocketRoomAccount = snapshot.accounts.find(
        (a) => a.source === "Rocket.Chat" && (!account || a.id === account),
      );
      return SettingsDialog(h, {
        key: "settings",
        props: {
          darkTheme: snapshot.settings.theme === "dark",
          compactDensity: snapshot.settings.density === "compact",
          notifications: snapshot.settings.notifications ?? "all",
          sound: snapshot.settings.sound ?? true,
          showPreviews: snapshot.settings.showPreviews ?? true,
          rocketRoomAccountId: rocketRoomAccount?.id || "",
        },
        onEmit: {
          Close: () => {
            closePanel();
            return WorkspaceMessage.SetPanel({ panel: "" });
          },
          ToggleTheme: () => {
            void doAction("setting", "theme", root).catch(report);
            return WorkspaceMessage.Sync();
          },
          ToggleDensity: () => {
            void doAction("setting", "density", root).catch(report);
            return WorkspaceMessage.Sync();
          },
          SetNotifications: ({ mode }) => {
            void run(async () => {
              snapshot.settings = await api<Settings>("settings", "PATCH", { notifications: mode });
              draw();
            });
            return WorkspaceMessage.Sync();
          },
          ToggleSound: () => {
            void run(async () => {
              snapshot.settings = await api<Settings>("settings", "PATCH", {
                sound: !(snapshot.settings.sound ?? true),
              });
              draw();
            });
            return WorkspaceMessage.Sync();
          },
          ToggleShowPreviews: () => {
            void run(async () => {
              snapshot.settings = await api<Settings>("settings", "PATCH", {
                showPreviews: !(snapshot.settings.showPreviews ?? true),
              });
              draw();
            });
            return WorkspaceMessage.Sync();
          },
          OpenAccounts: () => {
            openPanel("accounts");
            return WorkspaceMessage.SetPanel({ panel: "accounts" });
          },
          CreateRoom: ({ accountId }) => {
            error = "";
            creatingRoom = accountId;
            return WorkspaceMessage.SetCreatingRoom({ accountId });
          },
          OpenFolders: () => {
            void doAction("folder-manager", "", root).catch(report);
            return WorkspaceMessage.Sync();
          },
        },
      });
    }
    return renderInspectorPanel(h, {
      panel,
      chat: c,
      globalNotificationsView:
        panel === "notifications" &&
        renderNotificationEditor(h, {
          scope: "global",
          prefix: "global-notif",
          exceptions: snapshot.settings.notificationExceptions ?? null,
          schedule: snapshot.settings.notificationSchedule ?? null,
          aiConfig: snapshot.settings.aiTriage ?? null,
          logEntries: notificationLogEntries,
        }),
      chatNotificationsSummary:
        c &&
        summarizePolicy({
          exceptions: c.notificationExceptions ?? null,
          schedule: c.notificationSchedule ?? null,
          aiTriage: c.aiTriage ?? null,
          aiPrompt: c.aiPrompt ?? null,
        }),
      chatAdvancedNotificationsView:
        panel === "chat-notifications" &&
        c &&
        renderNotificationEditor(h, {
          scope: "chat",
          prefix: "chat-notif",
          summaryText:
            chatNotificationExplain?.chatId === c.id ? chatNotificationExplain.summary : undefined,
          exceptions: c.notificationExceptions ?? null,
          schedule: c.notificationSchedule ?? null,
          aiTriageMode: c.aiTriage ?? null,
          aiPrompt: c.aiPrompt ?? null,
        }),
      chatNotificationsView:
        panel === "details" &&
        c &&
        ChatNotificationsCard(h, {
          key: "notif:" + c.id,
          props: {
            muted: Boolean(c.muted),
            muteUntil: c.muteUntil ?? null,
            mode: c.notifications ?? "",
            previews:
              c.showPreviews === undefined ? "" : c.showPreviews ? "on" : "off",
          },
          onEmit: {
            SetMode: ({ mode }) => {
              void run(async () => {
                await api(chatPath(c.id), "PATCH", { notifications: mode || null });
                await refresh();
              });
              return WorkspaceMessage.Sync();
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
              return WorkspaceMessage.Sync();
            },
            SetPreviews: ({ value }) => {
              void run(async () => {
                await api(chatPath(c.id), "PATCH", {
                  showPreviews: value === "" ? null : value === "on",
                });
                await refresh();
              });
              return WorkspaceMessage.Sync();
            },
          },
        }),
      telegramDetailsTitle: telegramDetails.title,
      telegramDetailsView: panel === "telegram-details" ? telegramDetails.view(h) : false,
      threadTypingStatus: panel === "thread" ? typingText(thread) : "",
      historyMessages: history.messages,
      memberNames,
      collection,
      loadingCollection,
      threadCursor,
      threadLoading,
      threadError,
      threadBackToList,
      threadsList,
      threadsFilter,
      threadsQuery,
      threadsLoading,
      threadsCursor,
      collectionTimeline:
        panel === "pinned" || panel === "starred" ? timeline(h, collection, "thread") : [],
      threadTimeline:
        panel === "thread"
          ? timeline(
              h,
              mergeMessages([
                ...threadRows,
                ...displayedQueue().filter((m) => m.parent === thread),
              ]),
              "thread",
            )
          : [],
      threadComposer: panel === "thread" ? composer(h) : false,
    });
  }
  function pinnedBar(h: ViewHelper<WorkspaceMessageType>, rows: Message[]) {
    const pins = topics.active
      ? rows.filter((message) => message.pinned)
      : pinReads.peek(history.id)?.value ??
        pinCache.peek(history.id)?.messages ??
        rows.filter((message) => message.pinned);
    if (!pins.length) return;
    return PinnedBar(h, {
      key: history.id + ":" + topics.active,
      props: {
        pins: pins.map((m) => ({ id: m.id, summary: messagePreview(m) || m.fileName || m.kind })),
        activeId: activePin,
      },
      onEmit: {
        Jump: ({ messageId }) => {
          void doAction("jump-quote", messageId, root).catch(report);
          return WorkspaceMessage.Sync();
        },
        Select: ({ messageId }) => {
          activePin = messageId;
          return WorkspaceMessage.SetActivePin({ messageId });
        },
      },
    });
  }
  const legacyNode = (node: unknown) => node as View.Content<WorkspaceMessageType, never>;
  const view = (h: ViewHelper<WorkspaceMessageType>): View.Content<WorkspaceMessageType, never> => {
    const deletion = confirmDelete && selected()?.deletion?.[getMessage(confirmDelete)?.mine ? "own" : "incoming"];
    if (initialized && !snapshot.accounts.length) {
      return h.main
        .class("preferences-theme workspace live-app onboarding")
        .attr("data-theme", snapshot.settings.theme)
        .children(
          h.section
            .class("sign-in")
            .children(
              initialized && !login && h.h1.children("Sign in"),
              initialized &&
                loginView(h, login, [], busy, {
                  state: authState,
                  qrImage,
                  error: authError,
                  ...config,
                }),
              error && h.p.attr("role", "alert").children(error),
            ),
        );
    }
    const menuChat = roomMenu && snapshot.chats.find(chat => chat.id === roomMenu);
    const c = selected(),
      img = image ? getMessage(image):undefined;
    return h.main
      .attr("data-theme", snapshot.settings.theme)
      .attr("data-density", snapshot.settings.density)
      .class(
        "preferences-theme workspace live-app" +
          (list || searchOpen ? " list-open" : "") +
          (panel && panel !== "accounts" && panel !== "settings" ? " inspector-open" : "") +
          (searchOpen ? " searching" : ""),
      )
      .children(
        sidebar(h),
        h.section.class("conversation").children(
          telegramMedia.global(h, history.id) as never,
          ConversationHeader(h, {
            key: "header",
            props: {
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
            },
            onEmit: {
              OpenList: () => {
                list = !list;
                return WorkspaceMessage.SetListOpen({ open: list });
              },
              OpenTopics: () => {
                void doAction("topics-open", "", root).catch(report);
                return WorkspaceMessage.Sync();
              },
              OpenThreads: () => {
                if (panel === "threads") closePanel();
                else openPanel("threads");
                return WorkspaceMessage.SetPanel({ panel });
              },
              ToggleSearch: () => {
                void doAction("search", "", root).catch(report);
                return WorkspaceMessage.Sync();
              },
              OpenDetails: () => {
                if (panel === "details") closePanel();
                else openPanel("details");
                return WorkspaceMessage.SetPanel({ panel });
              },
            },
          }),
          c?.source === "Telegram" && pinnedBar(h, topics.active ? topics.rows : history.messages),
          ConnectionBanner(h, { key: "connection", props: { live, initialized } }),
          c
            ? h.div
                .key(c.id)
                .class("timeline")
                .attr("aria-busy", String(history.showLoading))
                .attr("data-read-chat", history.hasConfirmedHead && !topics.active ? c.id : "")
                .attr("data-read-head", history.hasConfirmedHead ? history.messages.at(-1)?.id || "" : "")
                .attr("tabindex", "-1")
                .children(
                  (topics.active ? topics.cursor : history.cursor) &&
                    button(
                      h,
                      history.loading ? "Loading…" : "Earlier messages",
                      topics.active ? "topic-older" : "older",
                      "",
                      "load-earlier",
                    ),
                  history.error &&
                    h.p
                      .class("empty")
                      .attr("role", "alert")
                      .children(
                        history.error,
                        !history.messages.length && " ",
                        !history.messages.length && button(h, "Retry", "retry-history"),
                      ),
                  !history.messages.length &&
                    !history.error &&
                    history.showLoading &&
                    !displayedQueue().length &&
                    h.p.class("empty").children("Loading messages…"),
                  !history.messages.length &&
                    !history.error && !history.loading &&
                    !displayedQueue().length &&
                    h.p
                      .class("empty")
                      .children(
                        c.type === "Bot"
                              ? button(h, "Start bot", "bot-start")
                              : "No messages yet",
                      ),
                  ...timeline(
                    h,
                    topics.active
                      ? mergeMessages([
                          ...topics.rows,
                          ...displayedQueue().filter((m) => m.parent === topics.active),
                        ])
                      : mergeMessages([...history.messages, ...displayedQueue()]).filter(
                          (m) => c.source === "Telegram" || !m.parent,
                        ),
                    "chat",
                  ),
                )
            : h.div.class("workspace-empty").children(initialized && h.p.children("Select a chat")),
          c && panel !== "thread" && h.div.class("history-controls").children(
            c.source === "Telegram" && legacyNode(notifications.view(h, c, live)),
            tool(h, "arrow-up", "Jump to present", "latest", "",
              history.anchor ? "jump-latest anchored" : "jump-latest"),
          ),
          c && panel !== "thread" && composer(h),
        ),
        menuChat &&
          RoomContextMenu(h, {
            key: menuChat.id,
            props: {
              chatId: menuChat.id,
              name: menuChat.name,
              unread: Boolean(
                menuChat.unread || menuChat.unreadMark || menuChat.unreadThreads?.length,
              ),
              canPin: menuChat.source === "Telegram",
              pinned: Boolean(menuChat.pinned),
              muted: Boolean(menuChat.muted),
              archived: Boolean(menuChat.archived),
            },
            onEmit: {
              MarkRead: ({ chatId }) => {
                void doAction("read", chatId, root).catch(report);
                return WorkspaceMessage.SetRoomMenu({ chatId: "" });
              },
              MarkUnread: ({ chatId }) => {
                void doAction("unread", chatId, root).catch(report);
                return WorkspaceMessage.SetRoomMenu({ chatId: "" });
              },
              TogglePinned: () => {
                void doAction("chat-setting", "pinned", root).catch(report);
                return WorkspaceMessage.SetRoomMenu({ chatId: "" });
              },
              ToggleMuted: () => {
                void doAction("chat-setting", "muted", root).catch(report);
                return WorkspaceMessage.SetRoomMenu({ chatId: "" });
              },
              ToggleArchived: () => {
                void doAction("chat-setting", "archived", root).catch(report);
                return WorkspaceMessage.SetRoomMenu({ chatId: "" });
              },
            },
          }),
        folderMenu !== null &&
          (() => {
            const wsFolder = folderMenu
              ? snapshot.folders.find((f) => f.id === folderMenu)
              : undefined;
            const anyFolder = folderMenu
              ? railFolders().find((f) => f.id === folderMenu)
              : undefined;
            return h.div
              .key("folder-menu:" + folderMenu)
              .class("actions menu live-message-menu")
              .attr("role", "menu")
              .attr("aria-label", anyFolder?.name || "All chats")
              .children(
                wsFolder
                  ? h.button
                      .attr("type", "button")
                      .attr("role", "menuitem")
                      .attr("data-action", "open-folder-notifications")
                      .attr("data-value", wsFolder.id)
                      .children("Notifications…")
                  : h.button
                      .attr("type", "button")
                      .attr("role", "menuitem")
                      .attr("data-action", "open-global-notifications")
                      .children("Global notifications…"),
                wsFolder
                  ? h.button
                      .attr("type", "button")
                      .attr("role", "menuitem")
                      .attr("data-action", "folder-edit")
                      .attr("data-value", wsFolder.id)
                      .children("Edit folder…")
                  : folderMenu && account
                    ? h.button
                        .attr("type", "button")
                        .attr("role", "menuitem")
                        .attr("data-action", "folder-native")
                        .attr("data-value", account)
                        .children("Manage Telegram folders…")
                    : h.button
                        .attr("type", "button")
                        .attr("role", "menuitem")
                        .attr("data-action", "folder-manager")
                        .children("Manage folders…"),
              );
          })(),
        renderNotifModal(h),
        renderPanel(h, c),
        panel === "accounts" && !accountTools.account && !telegramManagement.active && !confirmDisconnect &&
          h.dialog.class("pref-dialog accounts-dialog").attr("aria-label", "Accounts").children(
            h.header.children(h.h2.children(login === "telegram" ? "Telegram" : login === "rocket" ? "Rocket.Chat" : "Accounts"), tool(h, "x", "Close accounts", "close-panel")),
            loginView(h, login, snapshot.accounts, busy, {
              state: authState, qrImage, error: authError, ...config,
            }),
            error && h.p.attr("role", "alert").children(error),
          ),
        legacyNode(folders.view(h)),
        legacyNode(botDialogs.view(h)),
        legacyNode(miniApp.view(h)),
        moreReactions &&
          ReactionPickerDialog(h, {
            key: moreReactions,
            props: {
              messageId: moreReactions,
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
                  "📌",
                  ...expressions.custom,
                ]),
              ],
            },
            onEmit: {
              Select: ({ messageId, emoji: picked }) => {
                void doAction("reaction", JSON.stringify([messageId, picked]), root).catch(report);
                return WorkspaceMessage.SetMoreReactions({ messageId: "" });
              },
              Close: () => {
                moreReactions = "";
                return WorkspaceMessage.SetMoreReactions({ messageId: "" });
              },
            },
          }),
        widgetMessage &&
          (() => {
            const message = getMessage(widgetMessage),
              w = message?.widget;
            if (!w) return false;
            return h.dialog
              .class("pref-dialog widget-dialog")
              .attr("aria-label", "Bot widget")
              .children(
                h.header.children(
                  h.h2.children(message.author),
                  tool(h, "x", "Close widget", "close-widget"),
                ),
                InteractiveWidget(h, {
                  key: message.id,
                  props: {
                    chatId: history.id,
                    messageId: message.id,
                    html: w.html,
                    chatData: w.chatData,
                    publicData: w.publicData,
                    canQuery: w.canQuery,
                    isCopy: w.isCopy,
                    backgroundQuery: w.backgroundQuery,
                    theme: snapshot.settings.theme,
                  },
                }),
              );
          })(),
        legacyNode(topics.manageView(h)),
        legacyNode(accountTools.view(h)),
        legacyNode(telegramManagement.view(h)),
        legacyNode(chatAdmin.view(h)),
        legacyNode(rocketInteractions.view(h)),
        (forwarding || inlineSwitch !== undefined) &&
          c &&
          ForwardDialog(h, {
            key: inlineSwitch !== undefined ? "inline-switch" : "forward:" + forwarding,
            props: {
              mode: inlineSwitch !== undefined ? "choose-chat" : "forward",
              chats: snapshot.chats
                .filter((chat) => chat.accountId === c.accountId)
                .map((chat) => ({ id: chat.id, name: chat.name })),
            },
            onEmit: {
              Submit: ({ targetChatId }) => {
                if (inlineSwitch !== undefined) {
                  const text = inlineSwitch;
                  inlineSwitch = undefined;
                  choose(targetChatId);
                  drafts.set(draftKey(), text);
                  draw();
                  focus(".composer textarea");
                } else if (forwarding) {
                  const mid = forwarding;
                  void run(async () => {
                    await api(messageRoute(mid) + "/forward", "POST", { toChatId: targetChatId });
                    forwarding = "";
                  });
                }
                return WorkspaceMessage.SetForwarding({ messageId: "" });
              },
              Cancel: () => {
                forwarding = "";
                inlineSwitch = undefined;
                return WorkspaceMessage.SetForwarding({ messageId: "" });
              },
            },
          }),
        creatingRoom &&
          CreateRoomDialog(h, {
            key: "create-room:" + creatingRoom,
            props: {
              accounts: snapshot.accounts
                .filter((a) => a.source === "Rocket.Chat")
                .map((a) => ({ id: a.id, name: a.name, url: a.url || "" })),
              initialAccountId: creatingRoom,
              busy,
              error,
            },
            onEmit: {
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
                return WorkspaceMessage.Sync();
              },
              Cancel: () => {
                creatingRoom = "";
                error = "";
                return WorkspaceMessage.SetCreatingRoom({ accountId: "" });
              },
            },
          }),

        botNotice &&
          NoticeBanner(h, {
            key: "bot-notice",
            props: {
              role: "status",
              text: botNotice,
              linkUrl: botUrl,
              dismissAction: "clear-bot",
              dismissLabel: "Dismiss",
            },
            onEmit: {
              Dismiss: () => {
                botNotice = "";
                botUrl = "";
                return WorkspaceMessage.Sync();
              },
            },
          }),
        error && !creatingRoom && panel !== "accounts" && !confirmDelete && !confirmDisconnect &&
          NoticeBanner(h, {
            key: "error-notice",
            props: {
              role: "alert",
              text: error,
              linkUrl: "",
              dismissAction: "clear-error",
              dismissLabel: "Dismiss error",
            },
            onEmit: {
              Dismiss: () => {
                error = "";
                return WorkspaceMessage.SetError({ error: "" });
              },
            },
          }),
        img && legacyNode(mediaViewer(h, img, galleryItems(img, messages()))),
        imageEditKey &&
          files.has(imageEditKey) &&
          ImageEditor(h, {
            key: imageEditKey,
            props: { file: files.get(imageEditKey)![imageIndex] },
            onEmit: {
              Apply: ({ file }) => {
                const list = files.get(imageEditKey) ?? [];
                const prevFile = list[imageIndex];
                const prevKind = prevFile ? mediaKinds.get(prevFile) : undefined;
                if (prevKind) mediaKinds.set(file, prevKind);
                files.set(
                  imageEditKey,
                  list.map((item, index) => (index === imageIndex ? file : item)),
                );
                imageEditKey = "";
                focus("[data-action=edit-image]");
                return WorkspaceMessage.Sync();
              },
              Close: () => {
                imageEditKey = "";
                focus("[data-action=edit-image]");
                return WorkspaceMessage.Sync();
              },
            },
          }),
        (confirmDelete || confirmDisconnect) &&
          (() => {
            const deletionPolicy = typeof deletion === "object" && deletion ? deletion : undefined;
            return ConfirmDialog(h, {
              key: confirmDelete ? "delete:" + confirmDelete : "disconnect:" + confirmDisconnect,
              props: {
                mode: confirmDelete ? "delete" : "disconnect",
                confirming,
                error,
                hasScopedDeletion: Boolean(deletionPolicy),
                allowSelf: Boolean(deletionPolicy?.self),
                allowEveryone: !deletionPolicy || Boolean(deletionPolicy.everyone),
              },
              onEmit: {
                Cancel: () => {
                  if (!confirming) {
                    confirmDelete = "";
                    confirmDisconnect = "";
                    error = "";
                  }
                  return WorkspaceMessage.SetConfirmDelete({ messageId: "" });
                },
                Confirm: ({ scope }) => {
                  void doAction("confirm", scope === "self" ? "self" : "", root).catch(report);
                  return WorkspaceMessage.Sync();
                },
              },
            });
          })(),
      );
  };
  const App = Html.component({
    name: "DerpMessenger",
    model: WorkspaceModelSchema,
    message: WorkspaceMessage,
  })
    .make({
      init: () => initialWorkspaceModel(host.isNarrowViewport()),
      subscriptions: () => [workspaceEventsSubscription],
      update: ($, message) => {
        if (message._tag === "StreamReady") handleStreamReady();
        else if (message._tag === "ClientUpdateAvailable") {
          pendingUpdateReload = true;
          maybeReloadForUpdate();
        } else if (message._tag === "StreamDisconnected") handleStreamDisconnected();
        else if (message._tag === "StreamChange") handleStreamChange(message.change);
        else if (message._tag === "StreamMalformed") handleStreamMalformed();
        return reduceWorkspaceModel($.model, message);
      },
      view,
    })
    .pipe(Component.provide(WorkspaceEventSource.browser("/api/events")));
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
  function stepImage(direction:number){
    const selected=getMessage(image);if(!selected)return;
    const items=galleryItems(selected,messages()),next=items[items.findIndex(m=>m.id===image)+direction];
    if(next){image=next.id;draw();}
  }
  const messageRoute = (id: string) => chatPath(history.id, "/messages/" + encodeURIComponent(id));
  function closeSearch() {
    searchOpen = false;
    searchRevision++;
    searchBusy = false;
    list = false;
    focus('[data-action="search"]');
  }
  function closePanel() {
    if (
      panel && panel !== "settings" &&
      !["telegram-details", "media", "members", "starred", "pinned"].includes(panel) &&
      !(panel === "accounts" && snapshot.accounts.length)
    ) {
      const closing = panel;
      dismissDrawer(root, () => {
        if (panel === closing) finishClosePanel();
      });
      return;
    }
    finishClosePanel();
  }
  function finishClosePanel() {
    cancelQr();
    const restoreDetailsFocus = panel === "details";
    const restoreSettingsFocus = panel === "settings";
    const restoreAccountsFocus = panel === "accounts";
    panel =
      (panel === "accounts" && snapshot.accounts.length) || panel === "notifications"
        ? "settings"
        : ["telegram-details", "media", "members", "starred", "pinned", "chat-notifications"].includes(panel)
          ? "details"
          : "";
    menu = "";
    editing = "";
    emoji = false;
    thread = "";
    threadLoading = false;
    threadError = "";
    clearTimeout(threadRetryTimer);
    threadRetryTimer = undefined;
    threadRevision++;
    login = "";
    draw();
    if (restoreSettingsFocus) focus('[data-action="panel"][data-value="settings"]');
    if (restoreAccountsFocus) focus('[data-action="panel"][data-value="accounts"]');
    if (restoreDetailsFocus) focus('[data-action="panel"][data-value="details"]');
  }
  function openPanel(next: Panel) {
    panel = next;
    const generation = ++collectionRevision;
    if (next === "notifications") {
      void loadNotificationLog();
      return;
    }
    if (next === "details" || next === "chat-notifications") {
      if (history.id) void loadChatNotificationExplain(history.id);
      return;
    }
    if (next === "threads") {
      menu = "";
      emoji = false;
      searchOpen = false;
      void loadThreads(false);
      return;
    }
    if (next === "members" || next === "starred" || next === "pinned") {
      memberNames = [];
      collection = [];
      loadingCollection = true;
      const id = history.id;
      void api<{ members?: { name?: string; username: string }[]; messages?: Message[] }>(
        chatPath(id, "/" + next),
      )
        .then((result) => {
          if (generation !== collectionRevision || panel !== next || id !== history.id) return;
          memberNames = (result.members || []).map((entry) => entry.name || entry.username);
          collection = result.messages || [];
          loadingCollection = false;
          draw();
        })
        .catch((reason) => {
          if (generation === collectionRevision && panel === next && id === history.id)
            report(reason);
        });
    }
    menu = "";
    emoji = false;
    searchOpen = false;
    draw();
  }
  function scrollEnd() {
    if (panel !== "thread") {
      nearEnd = true;
      timelinePin.pinNow();
    }
    requestAnimationFrame(() => {
      if (panel === "thread") {
        const list = root.querySelector<HTMLElement>(".thread-body");
        if (list) list.scrollTop = list.scrollHeight;
      } else {
        timelinePin.pinNow();
      }
    });
  }
  function focus(selector: string, caretToEnd = false) {
    const origin = document.activeElement;
    requestAnimationFrame(() => {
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
    await refresh();
  };
  const resizeComposer = (field: HTMLTextAreaElement) => host.resizeComposer(field);
  async function submitMessage() {
    activity.stop();
    const key = draftKey(),
      attachments = files.get(key),
      draftText = drafts.get(key) || "",
      entities = selected()?.source === "Telegram" ? drafts.mentions(key) : [],
      text = entities.length ? draftText : draftText.trim(),
      cid = history.id,
      parent = panel === "thread" ? thread : replying || topics.active,
      id = editing;
    if (!cid || (!text && !attachments)) return;
    const rich = entities.length ? { mentions: entities } : {};
    if (!attachments && !id) {
      const requestId = crypto.randomUUID();
      const message: Message = { id: "outbox:" + requestId, requestId, chatId: cid, text,
        author: "You", mine: true, timestamp: Date.now(), kind: "text", delivery: "queued", parent };
      localSends.set(requestId, { message, body: { id: requestId, text, ...rich, ...(parent ? {threadId: parent} : {}) } });
      drafts.delete(key);
      void drafts.flush(key);
      mentions.clear();
      replying = "";
      nearEnd = true;
      const field = root.querySelector<HTMLTextAreaElement>("textarea[name=message]");
      if (field) {
        field.value = "";
        resizeComposer(field);
      }
      promoteChatToTop(cid, parent && selected()?.source !== "Telegram" ? undefined : text);
      draw();
      scrollEnd();
      if (selected()?.unread || selected()?.unreadMark) markVisibleHistoryRead(true);
      deliverLocal(requestId);
      return;
    }
    await run(async () => {
      if (attachments && !id) {
        promoteChatToTop(cid, parent ? undefined : text || attachments[0]?.name || "Attachment");
        const batches: Array<{ items: File[]; kind?: RecordingKind | StagedSendMode }> = [];
        if (selected()?.source === "Telegram") {
          for (const file of attachments) {
            const rawKind = mediaKinds.get(file);
            if (rawKind === "voice" || rawKind === "round-video") {
              batches.push({ items: [file], kind: rawKind });
              continue;
            }
            const mode = effectiveFileMode(file);
            const prev = batches.at(-1);
            if (prev && prev.kind === mode && prev.items.length < 10) {
              prev.items.push(file);
            } else {
              batches.push({ items: [file], kind: mode });
            }
          }
        } else {
          for (const file of attachments) {
            batches.push({ items: [file], kind: mediaKinds.get(file) });
          }
        }
        for (const [index, entry] of batches.entries()) {
          const batch = entry.items;
          const data = new FormData();
          for (const file of batch) data.append("file", file, file.name);
          if (index === 0 && text) data.set("text", text);
          if (index === 0 && entities.length) data.set("mentions", JSON.stringify(entities));
          if (parent) data.set("threadId", parent);
          if (entry.kind) data.set("mediaKind", entry.kind);
          const current = {
            key,
            controller: new AbortController(),
            percent: 0,
            files: new Set(batch),
          };
          transfer = current;
          draw();
          try {
            await uploadForm(
              "/api/" + chatPath(cid, "/attachments"),
              data,
              current.controller.signal,
              (percent) => {
                if (current.percent !== percent) {
                  current.percent = percent;
                  draw();
                }
              },
            );
          } catch (error) {
            if (current.controller.signal.aborted) return;
            throw error;
          } finally {
            if (transfer === current) transfer = undefined;
            draw();
          }
          const remaining = (files.get(key) ?? []).filter((file) => !batch.includes(file));
          if (remaining.length) files.set(key, remaining);
          else files.delete(key);
          if (index === 0 && text && (drafts.get(key) || "") === draftText) drafts.delete(key);
        }
      } else if (id)
        await api(chatPath(cid, "/messages/" + encodeURIComponent(id)), "PATCH", { text, ...rich });
      if ((drafts.get(key) || "") === draftText) drafts.delete(key);
      if (!drafts.get(key)) mentions.clear();
      if (history.id === cid) {
        if (editing === id) editing = "";
        if (replying === parent) replying = "";
        const textarea = root.querySelector<HTMLTextAreaElement>("textarea[name=message]");
        if (textarea && draftKey() === key) {
          textarea.value = drafts.get(key) || "";
          resizeComposer(textarea);
        }
        queueReads.invalidate(cid);
        await Promise.all([updateLists(), loadQueue()]);
        scrollEnd();
        if (selected()?.unread || selected()?.unreadMark) markVisibleHistoryRead(true);
        focus(".composer textarea");
      } else await refresh();
    });
  }
  function beginEdit(message: Message) {
    editing = message.id;
    drafts.set(draftKey(), message.text, (message.formats ?? []).flatMap(format =>
      format.userId && (format.kind === "mentionName" || format.kind === "mention")
        ? [{peerId: format.userId, offset: format.offset, length: format.length}] : []));
    focus(".composer textarea", true);
  }
  let loadingOlder = false;
  let pendingPrepend:
    | { chatId: string; el: HTMLElement; prevHeight: number; prevTop: number }
    | undefined;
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
    const anchor = {
      chatId,
      el: timeline,
      prevHeight: timeline.scrollHeight,
      prevTop: timeline.scrollTop,
    };
    try {
      if (topics.active) {
        pendingPrepend = anchor;
        await topics.select(topics.active, true);
      } else {
        pendingPrepend = anchor;
        await history.older();
      }
      if (history.id === chatId && !history.error) {
        lastAutoOlderCursor = "";
      }
      requestAnimationFrame(() => {
        if (pendingPrepend === anchor) {
          pendingPrepend = undefined;
          if (anchor.el.isConnected && history.id === chatId) {
            const delta = anchor.el.scrollHeight - anchor.prevHeight;
            if (delta > 0) anchor.el.scrollTop = anchor.prevTop + delta;
          }
        }
      });
    } finally {
      loadingOlder = false;
    }
  }
  async function loadOlderThread() {
    if (!threadCursor || threadLoading) return;
    const body = root.querySelector<HTMLElement>(".thread-body");
    const prevHeight = body?.scrollHeight ?? 0;
    const prevTop = body?.scrollTop ?? 0;
    await loadThread(true);
    requestAnimationFrame(() => {
      if (body?.isConnected) {
        const delta = body.scrollHeight - prevHeight;
        if (delta > 0) body.scrollTop = prevTop + delta;
      }
    });
  }
  async function doAction(action: string, v: string, b: HTMLElement) {
    const contextRoom = roomMenu;
    roomMenu = "";
    if (action === "mention-member") {
      const field = b.closest("form")?.querySelector("textarea");
      if (field) mentions.choose(field, draftKey(), Number(v));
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
    if (action.startsWith("tg-detail-")) {
      const c = selected();
      if (!c || c.source !== "Telegram") return;
      menu = "";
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
        modal?.scope === "chat"
          ? snapshot.chats.find((chat) => chat.id === modal.id)
          : selected();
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
        list = true;
        panel = "";
        searchOpen = false;
        break;
      case "folder":
        topics.reset();
        folder = v;
        archive = false;
        list = true;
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
          await history.latest();
          scrollEnd();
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
        break;
      case "create-room":
        error = "";
        creatingRoom = v;
        break;
      case "action-dismiss":
        inlineSwitch = undefined;
        forwarding = creatingRoom = "";
        break;
      case "panel":
        if (panel === v) closePanel();
        else openPanel(v as Panel);
        return;
      case "close-panel":
        closePanel();
        return;
      case "telegram-qr":
        if (authState === "qr") return;
        await beginQr();
        return;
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
      case "copy-message": {
        const message = getMessage(v);
        draw();
        if (message) await navigator.clipboard.writeText(messageTextForClipboard({
          body: message.text, richMessage: message.richMessage,
        }));
        return;
      }
      case "copy-invite":
        await navigator.clipboard.writeText(v);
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
        drafts.set(draftKey(), "/" + v);
        panel = "";
        focus(".composer textarea");
        break;
      case "clear-bot":
        botNotice = botUrl = "";
        break;
      case "bot-toggle":
        hiddenKeyboard = hiddenKeyboard === v ? "" : v;
        break;
      case "insert-command":
        drafts.set(draftKey(), v);
        focus(".composer textarea");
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
          drafts.set(draftKey(), command.text);
          await submitMessage();
          if (m?.botKeyboard?.singleUse) hiddenKeyboard = mid;
        }
        if (command.kind === "copy") {
          await navigator.clipboard.writeText(command.copyText || command.text);
          botNotice = "Copied";
        }
        if (command.kind === "switch-inline") {
          if (!command.samePeer) {
            inlineSwitch =
              (command.botUsername ? "@" + command.botUsername + " " : "") + (command.query || "");
            break;
          }
          drafts.set(
            draftKey(),
            (command.botUsername ? "@" + command.botUsername + " " : "") + (command.query || ""),
          );
          focus(".composer textarea");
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
        const c = contextRoom ? snapshot.chats.find(chat => chat.id === contextRoom) : selected();
        if (!c || !["archived", "muted", "pinned"].includes(v)) return;
        if (v === "pinned") {
          if (c.source !== "Telegram") return;
          await run(async () => {
            await api(chatPath(c.id, "/telegram"), "POST", {
              action: "pin-dialog",
              selected: !c.pinned,
            });
            await refresh(c.accountId);
          });
          return;
        }
        await run(async () => {
          await api(chatPath(c.id), "PATCH", { [v]: !c[v as "archived" | "muted"] });
          await refresh(c.accountId);
        });
        return;
      }
      case "attach":
        root.querySelector<HTMLInputElement>("[name=attachment]")?.click();
        return;
      case "cancel-upload":
        transfer?.controller.abort();
        break;
      case "record-menu":
        recordMenu = !recordMenu;
        break;
      case "start-recording": {
        const key = draftKey();
        const kind: RecordingKind = v === "round-video" ? "round-video" : "voice";
        recordMenu = false;
        draw();
        await recording.start(
          kind,
          (file) => {
            mediaKinds.set(file, kind);
            stage(key, [file]);
          },
          report,
        );
        break;
      }
      case "stop-recording":
        recording.stop();
        break;
      case "cancel-recording":
        recordMenu = false;
        recording.cancel();
        break;
      case "edit-image":
        imageIndex = Number(v);
        imageEditKey = draftKey();
        break;
      case "set-attach-mode": {
        const mode: StagedSendMode = v === "file" ? "file" : "media";
        const key = draftKey();
        for (const f of files.get(key) ?? []) {
          const existing = mediaKinds.get(f);
          if (existing === "voice" || existing === "round-video") continue;
          if (isMediaCapableFile(f)) mediaKinds.set(f, mode);
        }
        break;
      }
      case "toggle-file-mode": {
        const key = draftKey();
        const f = (files.get(key) ?? [])[Number(v)];
        if (f && isMediaCapableFile(f)) {
          mediaKinds.set(f, effectiveFileMode(f) === "file" ? "media" : "file");
        }
        break;
      }
      case "clear-files":
        files.delete(draftKey());
        break;
      case "unstage": {
        const next = (files.get(draftKey()) ?? []).filter((_, index) => index !== Number(v));
        if (next.length) files.set(draftKey(), next);
        else files.delete(draftKey());
        break;
      }
      case "pin":
      case "star": {
        const m = getMessage(v);
        if (!m) return;
        const pins = pinReads.peek(history.id)?.value;
        const pinned = pins ? pins.some(pin => pin.id === v) : m.pinned || m.raw?.pinned;
        const selected = action === "pin" ? !pinned : !m.starred;
        await run(async () => {
          const id = history.id;
          await api(messageRoute(v) + "/" + action, "PUT", { selected });
          if (action === "pin") {
            pinReads.invalidate(id);
            if (history.id === id) loadPins(id);
          }
          await updateLists();
        });
        return;
      }
      case "retry-queued":
      case "cancel-queued":
        if (localSends.has(v)) {
          if (localSends.get(v)?.message.delivery !== "sending") {
            if (action === "retry-queued") deliverLocal(v);
            else { retryOnReconnect.delete(v); localSends.delete(v); }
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
      case "unread":
        await run(async () => {
          const targetId = v || history.id;
          const liveChat = snapshot.chats.find((c) => c.id === targetId);
          const payload = action === "read" ? { readThreads: true } : {};
          await api(chatPath(targetId, "/" + action), "POST", payload);
          if (action === "read" && liveChat) {
            liveChat.unread = 0;
            liveChat.unreadMark = false;
            liveChat.unreadThreads = [];
            liveChat.unreadReactions = 0;
            liveChat.unreadMentions = 0;
            if (targetId === history.id) {
              threadsList = threadsList.map((m) => ({ ...m, threadUnread: false }));
            }
            updateTab(snapshot.chats);
            draw();
          }
          await refresh(liveChat?.accountId);
          if (action === "read" && panel === "threads" && targetId === history.id) {
            void loadThreads(false);
          }
        });
        return;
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
              await api(messageRoute(confirmDelete) + (v === "self" ? "?scope=self" : ""), "DELETE");
              confirmDelete = "";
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
      case "reply":
        replying = v;
        editing = "";
        menu = "";
        panel = "";
        focus(".composer textarea");
        break;
      case "cancel-reply":
        replying = "";
        focus(".composer textarea");
        break;
      case "show-pin":
        activePin = v;
        break;
      case "jump-quote": {
        const target = findMessageElement(root, v, true);
        if (target) {
          highlightMessageElement(target, { highlight: true, smooth: true });
        } else {
          const activeId = history.id;
          await history.around(v);
          if (history.id !== activeId) return;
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
      case "threads-filter":
        threadsFilter = (["all", "following", "unread", "mentions"].includes(v) ? v : "all") as ThreadsFilter;
        void loadThreads(false);
        return;
      case "threads-more":
        await loadThreads(true);
        return;
      case "thread-more":
        await loadOlderThread();
        return;
      case "thread-retry":
        await loadThread(false, 0);
        return;
      case "thread":
        threadBackToList = panel === "threads";
        thread = v;
        editing = "";
        threadRows = [];
        openPanel("thread");
        await loadThread();
        scrollEnd();
        return;
      case "older":
        await loadOlderTimeline(false);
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
        if (m && canEditMessage(m, selected())) beginEdit(m);
        break;
      }
      case "cancel-edit":
        drafts.delete(draftKey());
        editing = "";
        focus(".composer textarea");
        break;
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
        void expressions.load("emoji");
        break;
      case "close-reactions":
        moreReactions = "";
        break;
      case "reaction": {
        const [id, symbol] = JSON.parse(v);
        const c = selected();
        if (!c) return;
        const e = c.source === "Rocket.Chat" ? rocketReaction(symbol) : symbol;
        const k = JSON.stringify([c.id, id, e]);
        const already =
          reactions.get(k) ??
          (getMessage(id)?.myEmoji?.includes(e) ||
            !!getMessage(id)?.raw?.reactions?.[e]?.usernames?.includes(
              snapshot.accounts.find((a) => a.id === c.accountId)?.name,
            ));
        await run(async () => {
          await api(messageRoute(id) + "/reactions", "POST", { emoji: e, react: !already });
          reactions.set(k, !already);
          moreReactions = "";
          menu = "";
          await updateLists();
        });
        return;
      }
      case "expression-source":
        expressions.source = v;
        expressions.query = expressions.pack = "";
        await expressions.load("stickers");
        return;
      case "expression-pack":
        expressions.pack = v;
        await expressions.load("stickers");
        return;
      case "expression-tab":
        expressions.query = "";
        await expressions.load(v);
        return;
      case "expression-more":
        await expressions.load(expressions.tab, true);
        return;
      case "expression-send": {
        const id = history.id;
        const topic = topics.active;
        const parent = panel === "thread" ? thread : replying || topic;
        const reply = replying;
        emoji = false;
        replying = "";
        focus("textarea[name=message]");
        draw();
        try {
          await api(chatPath(id, "/telegram"), "POST", {
            action: "send-sticker", stickerId: v,
            ...(parent ? { messageId: Number(parent) } : {}),
            ...(topic ? { topMessageId: Number(topic) } : {}),
          });
          history.invalidate(id);
          if (history.id === id) await updateLists();
        } catch (reason) {
          if (history.id === id && !replying && !editing && topics.active === topic)
            replying = reply;
          report(reason);
        }
        return;
      }
      case "emoji":
        emoji = !emoji;
        if (emoji) {
          focus("[name=expression-search]");
          expressions.reset();
          void expressions.load("emoji");
        }
        break;
      case "insert-emoji": {
        const input = root.querySelector<HTMLTextAreaElement>("textarea[name=message]");
        if (input) {
          input.setRangeText(v, input.selectionStart, input.selectionEnd, "end");
          drafts.set(draftKey(), input.value);
          emoji = false;
          focus("textarea[name=message]");
        }
        break;
      }
      case "image":
        image = v;
        break;
      case "step-image":
        stepImage(Number(v));
        return;
      case "close-image":
        image = "";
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
  root.addEventListener(
    "error",
    (event) => {
      const image = event.target;
      if (image instanceof HTMLImageElement && image.classList.contains("telegram-avatar-image"))
        image.hidden = true;
    },
    { capture: true, signal },
  );
  function openRoomMenu(id: string, anchor: DOMRect) {
    menu = "";
    folderMenu = null;
    roomMenu = id;
    menuAnchor = anchor;
    draw();
    focus(".live-message-menu [role=menuitem]");
  }
  function openFolderMenu(id: string, anchor: DOMRect) {
    menu = "";
    roomMenu = "";
    folderMenu = id;
    menuAnchor = anchor;
    draw();
    focus(".live-message-menu [role=menuitem]");
  }
  root.addEventListener("contextmenu", (event) => {
    const target = event.target;
    const folderBtn =
      target instanceof Element
        ? target.closest<HTMLElement>(".folder-rail button[data-action=folder]")
        : null;
    if (folderBtn) {
      event.preventDefault();
      openFolderMenu(folderBtn.dataset.value || "", new DOMRect(event.clientX, event.clientY, 0, 0));
      return;
    }
    const room = target instanceof Element ? target.closest<HTMLElement>(".room[data-action=room]") : null;
    if (room?.dataset.value) {
      event.preventDefault();
      openRoomMenu(room.dataset.value, new DOMRect(event.clientX, event.clientY, 0, 0));
      return;
    }
    roomMenu = "";
    folderMenu = null;
    if (!(target instanceof Element) ||
        target.closest("a, button, input, textarea, img, video, audio, [contenteditable=true]")) return;
    const row = target.closest<HTMLElement>("article[data-message]");
    const id = row?.dataset.message;
    if (!id || !row?.querySelector("[data-action=message-menu]")) return;
    event.preventDefault();
    menu = id;
    menuAnchor = new DOMRect(event.clientX, event.clientY, 0, 0);
    draw();
  }, { signal });
  root.addEventListener(
    "click",
    (e) => {
      if (
        notifModal &&
        e.target instanceof HTMLDialogElement &&
        e.target.classList.contains("notif-modal-dialog")
      ) {
        notifModal = null;
        draw();
        return;
      }
      const b = (e.target as Element).closest<HTMLElement>("[data-action]");
      if (b?.dataset.euiAction) return;
      if (b) void doAction(b.dataset.action!, b.dataset.value || "", b).catch(report);
      else if (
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
  let searchTimer = 0;
  root.addEventListener(
    "input",
    (e) => {
      const el = e.target as HTMLInputElement;
      if (el.closest("[data-eui-form]")) return;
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
      if (el.name === "threads-query") {
        threadsQuery = el.value;
        clearTimeout(threadsTimer);
        draw();
        threadsTimer = window.setTimeout(() => void loadThreads(false), 240);
        return;
      }
      if (el.name === "expression-search") {
        expressions.query = el.value;
        clearTimeout(expressionTimer);
        if (expressions.tab === "emoji") { draw(); return; }
        expressionTimer = window.setTimeout(() => void expressions.load(expressions.tab), 250);
        return;
      }
      if (el.dataset.rocketInput)
        rocketInteractions.characterInput(el.dataset.rocketInput, el.value, report);
      if (el.name === "rocket-directory") {
        rocketInteractions.scheduleFilter(el.value, report);
        return;
      }
      if (el.name === "message") {
        if (!el.value.trim()) activity.stop();
        else if (selected())
          activity.input(history.id, (panel === "thread" ? thread : topics.active) || undefined);
        const changedMode =
          Boolean((drafts.get(draftKey()) || "").trim()) !== Boolean(el.value.trim());
        drafts.set(draftKey(), el.value);
        if (el instanceof HTMLTextAreaElement) mentions.update(el, draftKey(), selected());
        if (changedMode) draw();
        const send = el.form?.querySelector<HTMLButtonElement>("[type=submit]");
        if (send) send.disabled = ((files.has(draftKey()) || Boolean(editing)) && busy) || (!el.value.trim() && !files.has(draftKey()));
        if (el instanceof HTMLTextAreaElement) resizeComposer(el);
      }
    },
    { signal },
  );
  root.addEventListener(
    "change",
    (e) => {
      const el = e.target as HTMLInputElement;
      if (el.closest("[data-eui-form]")) return;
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
        stage(draftKey(), Array.from(el.files));
        el.value = "";
        draw();
        focus(".composer textarea");
      }
    },
    { signal },
  );
  root.addEventListener(
    "submit",
    (e) => {
      const form = e.target as HTMLFormElement;
      if (form.dataset.euiForm) return;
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
        void submitMessage();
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
          list = true;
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
      if (confirming && e.target instanceof HTMLElement && e.target.matches(".confirm-dialog")) return;
      if (e.target instanceof HTMLElement && e.target.matches(".notif-modal-dialog")) {
        notifModal = null;
        draw();
        return;
      }
      if (e.target instanceof HTMLElement && e.target.matches(".accounts-dialog, .settings-dialog")) {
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
        inlineSwitch = undefined;
        confirmDelete = confirmDisconnect = forwarding = creatingRoom = "";
        draw();
      }
    },
    { signal, capture: true },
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
        )
          mentions.update(f, draftKey(), selected());
      },
      { signal },
    );
  root.addEventListener(
    "keydown",
    (e) => {
      if(image && (e.key==="ArrowRight" || e.key==="ArrowLeft") && !(e.target instanceof HTMLVideoElement)){
        e.preventDefault();stepImage(e.key==="ArrowRight"?1:-1);return;
      }
      if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.name === "expression-search") {
        if (!e.isComposing && e.keyCode !== 229) e.preventDefault();
        return;
      }
      if (e.target instanceof HTMLTextAreaElement && e.target.name === "message") {
        if (e.isComposing || e.keyCode === 229 || mentions.key(e, e.target, draftKey())) return;
        if (e.key === "ArrowUp" && !e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey &&
            !e.target.value && !editing && !replying && !files.get(draftKey())?.length) {
          const rows = panel === "thread" ? threadRows : topics.active ? topics.rows : history.messages;
          const chat = selected();
          const last = rows.findLast(message => message.mine && (message.text || message.media) &&
            canEditMessage(message, chat) && (panel === "thread" || chat?.source === "Telegram" || !message.parent));
          if (last) {
            e.preventDefault();
            beginEdit(last);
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
        const items = Array.from(e.target.parentElement!.querySelectorAll<HTMLElement>("[role=menuitem]"));
        if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
          e.preventDefault();
          const index = items.indexOf(e.target);
          items[e.key === "Home" ? 0 : e.key === "End" ? items.length - 1 :
            (index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length].focus();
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
        if (e.target.value.trim() || files.get(draftKey())?.length) e.target.form?.requestSubmit();
        return;
      }
      if (e.key === "Escape" && !root.querySelector("dialog[open]")) {
        if (emoji && expressions.query && e.target instanceof HTMLInputElement && e.target.name === "expression-search") {
          e.preventDefault();
          e.target.value = expressions.query = "";
          if (expressions.tab !== "emoji") void expressions.load(expressions.tab);
        } else if (emoji) {
          emoji = false;
          focus("[data-action=emoji]");
        } else if (roomMenu || menu) {
          if (roomMenu) focus('.room[data-value="' + CSS.escape(roomMenu) + '"]');
          roomMenu = menu = "";
        } else if (editing) {
          drafts.delete(draftKey());
          editing = "";
          focus(".composer textarea");
        } else if (replying) {
          replying = "";
          focus(".composer textarea");
        } else if (searchOpen) closeSearch();
        else if (panel) closePanel();
        else list = true;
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
  let markedReadKey = "";
  const markReadInFlight = new Set<string>();
  function markVisibleHistoryRead(force = false) {
    const focused =
      !document.hidden && (typeof document.hasFocus !== "function" || document.hasFocus());
    if (!focused || !history.id || topics.active) return;
    if (panel === "thread" && thread) {
      markThreadReadIfFocused(history.id, thread);
    }
    const chat = selected();
    if (!chat) return;
    const openingUnread = unreadOnOpen?.id === history.id ? unreadOnOpen : undefined;
    const hasUnread = Boolean(
      openingUnread || chat.unread || chat.unreadMark || chat.unreadReactions || chat.unreadMentions,
    );
    if (!hasUnread && !force) return;
    const timeline = root.querySelector<HTMLElement>(".timeline");
    const headId = history.messages.at(-1)?.id || "";
    const hasRenderedHead = Boolean(
      history.hasConfirmedHead &&
        timeline?.clientHeight &&
        timeline.dataset.readChat === history.id &&
        headId &&
        timeline.dataset.readHead === headId &&
        timeline.querySelector("[data-message]"),
    );
    if (!hasRenderedHead && !force) return;
    if (openingUnread && timeline && hasRenderedHead) {
      unreadOnOpen = undefined;
      if (openingUnread.readInboxMaxId !== undefined) {
        const first = firstUnreadRow(
          history.messages.map((m) => ({
            id: m.id,
            outgoing: Boolean(m.mine),
            groupedId: m.groupedId,
          })),
          openingUnread.readInboxMaxId,
        );
        const row =
          first && timeline.querySelector<HTMLElement>('[data-message="' + CSS.escape(first.id) + '"]');
        if (row) {
          const rowRect = row.getBoundingClientRect();
          const timelineRect = timeline.getBoundingClientRect();
          if (rowRect.top < timelineRect.top) {
            timeline.scrollTop += rowRect.top - timelineRect.top;
            nearEnd = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 40;
          }
        }
      }
    }
    if (!force && !openingUnread && !nearEnd) return;
    const key = `${chat.id}:${headId}:${chat.unread ?? 0}:${chat.unreadMark ? 1 : 0}:${chat.unreadReactions ?? 0}:${chat.unreadMentions ?? 0}`;
    if (markedReadKey === key || markReadInFlight.has(chat.id)) return;
    markedReadKey = key;
    markReadInFlight.add(chat.id);
    const targetId = chat.id;
    const readPayload = chat.source === "Rocket.Chat" ? { readThreads: false } : {};
    void api(chatPath(targetId, "/read"), "POST", readPayload)
      .then(() => {
        const liveChat = snapshot.chats.find((c) => c.id === targetId);
        if (
          liveChat &&
          (liveChat.unread || liveChat.unreadMark || liveChat.unreadReactions || liveChat.unreadMentions)
        ) {
          liveChat.unread = 0;
          liveChat.unreadMark = false;
          liveChat.unreadReactions = 0;
          liveChat.unreadMentions = 0;
          updateTab(snapshot.chats);
          draw();
        }
        if (!live) return refresh();
      })
      .catch((reason) => {
        if (markedReadKey === key) markedReadKey = "";
        report(reason);
      })
      .finally(() => {
        markReadInFlight.delete(targetId);
      });
  }
  const threadReadInFlight = new Set<string>();
  function markThreadReadIfFocused(chatId: string, threadId: string) {
    const focused =
      !document.hidden && (typeof document.hasFocus !== "function" || document.hasFocus());
    if (!focused || !chatId || !threadId) return;
    const liveChat = snapshot.chats.find((c) => c.id === chatId);
    if (!liveChat || liveChat.source !== "Rocket.Chat") return;
    const wasUnread = Boolean(
      liveChat.unreadThreads?.includes(threadId) ||
        threadsList.some((m) => m.id === threadId && m.threadUnread),
    );
    const key = `${chatId}:${threadId}`;
    if (!wasUnread || threadReadInFlight.has(key)) return;
    threadReadInFlight.add(key);
    liveChat.unreadThreads = (liveChat.unreadThreads ?? []).filter((tid) => tid !== threadId);
    threadsList = threadsList.map((m) => (m.id === threadId ? { ...m, threadUnread: false } : m));
    updateTab(snapshot.chats);
    void api(chatPath(chatId, "/read"), "POST", { threadId })
      .catch(() => {})
      .finally(() => {
        threadReadInFlight.delete(key);
      });
  }
  const reactionPeopleInFlight = new Set<string>();
  const rocketUsersInFlight = new Set<string>();
  function loadRocketUserProfile(accountId: string, username: string) {
    const clean = username.trim();
    if (!accountId || !clean) return;
    const key = `${accountId}:${clean.toLowerCase()}`;
    if (hasFreshRocketUserProfile(accountId, clean) || rocketUsersInFlight.has(key)) return;
    rocketUsersInFlight.add(key);
    void api<RocketUserProfile>(
      "accounts/" +
        encodeURIComponent(accountId) +
        "/rocket-user?u=" +
        encodeURIComponent(clean),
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
    if (!chatId || !mid || !emoji || hasFreshReactionPeople(cacheKey) || reactionPeopleInFlight.has(cacheKey)) {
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
    "load",
    (e) => {
      const img = e.target;
      if (!(img instanceof HTMLImageElement)) return;
      const pic = img.closest<HTMLElement>(".picture, .album-item-trigger");
      if (pic) {
        pic.dataset.loaded = "true";
        if (img.naturalWidth > 0 && img.naturalHeight > 0) {
          rememberMediaDims(img.getAttribute("src") || img.currentSrc, img.naturalWidth, img.naturalHeight);
          if (pic.classList.contains("picture-pending")) {
            const box = fitMediaBox(img.naturalWidth, img.naturalHeight, 400, 380, 212);
            if (box) {
              pic.style.width = box.width + "px";
              pic.style.aspectRatio = `${img.naturalWidth}/${img.naturalHeight}`;
            }
            pic.classList.remove("picture-pending");
          }
        }
      }
    },
    { signal, capture: true },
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
        active?.closest("dialog")
      )
        return;
      const composer = root.querySelector<HTMLTextAreaElement>("textarea[name=message]");
      if (composer) composer.focus({ preventScroll: true });
    },
    { signal },
  );
  root.addEventListener(
    "paste",
    (e) => {
      if (!history.id || editing) return;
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
      stage(draftKey(), pasted);
      focus(".composer textarea");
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
      if (!history.id || editing || !e.dataTransfer?.types?.includes("Files")) return;
      dragDepth++;
      setDropping(true);
    },
    { signal },
  );
  root.addEventListener(
    "dragover",
    (e) => {
      if (draggingAttachIndex >= 0) {
        const item = (e.target as HTMLElement | null)?.closest<HTMLElement>(".composer-attach-item");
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
        const side: "before" | "after" = e.clientX < rect.left + rect.width / 2 ? "before" : "after";
        if (dropTargetEl && dropTargetEl !== item) delete dropTargetEl.dataset.dropSide;
        dropTargetEl = item;
        dropTargetSide = side;
        item.dataset.dropSide = side;
        return;
      }
      if (!history.id || editing || !e.dataTransfer?.types?.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    { signal },
  );
  root.addEventListener(
    "dragleave",
    (e) => {
      if (draggingAttachIndex >= 0) return;
      if (!dragDepth) return;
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
        clearAttachDrag();
        if (target) {
          const to = Number(target.dataset.attachIndex);
          const key = draftKey();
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
      if (!history.id || editing || !e.dataTransfer?.files?.length) return;
      e.preventDefault();
      stage(draftKey(), Array.from(e.dataTransfer.files));
      focus(".composer textarea");
    },
    { signal },
  );
  root.addEventListener(
    "scroll",
    (e) => {
      const el = e.target as HTMLElement;
      if (el.matches?.('nav[aria-label="Chat list"]')) inboxWindow.measure(el);
      if (el.matches?.(".timeline")) {
        const atBottom = timelinePin.noteScroll(el, { anchored: Boolean(history.anchor), nearEnd });
        if (
          !atBottom &&
          el.scrollHeight > el.clientHeight + 80 &&
          el.scrollTop <= 240 &&
          (topics.active ? topics.cursor : history.cursor)
        ) {
          void loadOlderTimeline(true);
        }
      }
      if (
        el.matches?.(".thread-body") &&
        panel === "thread" &&
        threadCursor &&
        !threadLoading &&
        el.scrollHeight > el.clientHeight + 80 &&
        el.scrollTop <= 180
      ) {
        void loadOlderThread();
      }
    },
    { signal, capture: true },
  );
  let lastReportedActiveChat: string | null | undefined = undefined;
  let lastReportedActiveAt = 0;
  function syncActiveChatPresence(force = false) {
    if (signal.aborted) return;
    const focused =
      !document.hidden && (typeof document.hasFocus !== "function" || document.hasFocus());
    const next = focused && history.id ? history.id : null;
    const now = Date.now();
    if (!force && next === lastReportedActiveChat && (!next || now - lastReportedActiveAt < 40_000)) {
      return;
    }
    lastReportedActiveChat = next;
    lastReportedActiveAt = now;
    void api("active-chat", "POST", { chatId: next }).catch(() => {});
  }
  const activeChatHeartbeat = setInterval(() => {
    if (!document.hidden && (typeof document.hasFocus !== "function" || document.hasFocus()) && history.id) {
      syncActiveChatPresence(true);
    }
  }, 45_000);
  signal.addEventListener("abort", () => clearInterval(activeChatHeartbeat), { once: true });
  document.addEventListener(
    "visibilitychange",
    () => {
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
  window.addEventListener("blur", () => syncActiveChatPresence(), { signal });
  window.addEventListener("pagehide", () => {
    lastReportedActiveChat = null;
    void api("active-chat", "POST", { chatId: null }).catch(() => {});
  }, { signal });
  window.addEventListener("resize", () => markVisibleHistoryRead(), { signal });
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
  const observer = new MutationObserver(() => {
    const composer = root.querySelector<HTMLTextAreaElement>("textarea[name=message]");
    if (composer && loadedComposerKey !== draftKey()) {
      composerDraftsReady = false;
      loadDrafts(history.id);
    }
    if (composer) host.syncComposerSize(composer);
    const el = root.querySelector<HTMLElement>(".timeline");
    if (el && pendingPrepend && pendingPrepend.chatId === history.id && pendingPrepend.el === el) {
      const delta = el.scrollHeight - pendingPrepend.prevHeight;
      if (delta > 0) {
        el.scrollTop = pendingPrepend.prevTop + delta;
        pendingPrepend = undefined;
      }
    }
    root
      .querySelectorAll<HTMLImageElement>(
        ".timeline .picture:not([data-loaded='true']) img, .timeline .album-item-trigger:not([data-loaded='true']) img, .thread-body .picture:not([data-loaded='true']) img, .thread-body .album-item-trigger:not([data-loaded='true']) img",
      )
      .forEach((img) => {
        if (img.complete && img.naturalWidth > 0) {
          const pic = img.closest<HTMLElement>(".picture, .album-item-trigger");
          if (pic) {
            pic.dataset.loaded = "true";
            if (pic.classList.contains("picture-pending")) {
              const box = fitMediaBox(img.naturalWidth, img.naturalHeight, 400, 380, 212);
              if (box) {
                pic.style.width = box.width + "px";
                pic.style.aspectRatio = `${img.naturalWidth}/${img.naturalHeight}`;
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
    timelinePin.sync(el, {
      chatId: history.id,
      anchored: Boolean(history.anchor),
      nearEnd,
    });
    markVisibleHistoryRead();
  });
  observer.observe(root, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "data-read-chat", "data-read-head"],
  });
  signal.addEventListener(
    "abort",
    () => {
      observer.disconnect();
      timelinePin.disconnect();
      clearTimeout(searchTimer);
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
          list = true;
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
          list = true;
          await refresh();
        }
      } catch (e) {
        authError = (e as Error).message;
      }
    });
  }
  return Effect.gen(function* () {
    const app = yield* BrowserHost.mountEffect(App, {}, root);
    update = () => app.send(WorkspaceMessage.Sync());
    void loadConfig();
    void restoreInbox();
    void refresh();
    yield* Effect.never;
  });
}
