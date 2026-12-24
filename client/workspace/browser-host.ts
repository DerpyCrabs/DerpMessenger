import {
  adjustScrollAnchorForUserScroll,
  captureScrollAnchor,
  compensateAboveViewportResize,
  restoreScrollAnchor,
  type ScrollAnchor,
} from "./scroll-anchor";

export interface ComposerSelectionSnapshot {
  readonly field: HTMLTextAreaElement;
  readonly key: string;
  readonly scope?: string;
  readonly start: number;
  readonly end: number;
  readonly direction: "forward" | "backward" | "none" | null;
}

export interface AfterRenderParams {
  readonly composer: ComposerSelectionSnapshot | undefined;
  readonly currentDraftKey: () => string;
  readonly layout: () => void;
  readonly markVisibleRead: () => void;
  readonly popupOpen: boolean;
  readonly focusMenu: boolean;
  readonly menuAnchor: DOMRect | undefined;
  readonly measureInbox: (nav: HTMLElement | null) => void;
}

export interface TimelinePinController {
  sync(timeline: HTMLElement | null, opts: { chatId: string; anchored: boolean; nearEnd: boolean }): void;
  pinNow(): void;
  noteScroll(
    timeline: HTMLElement,
    opts: { anchored: boolean; nearEnd: boolean; anchor?: ScrollAnchor },
  ): boolean;
  isProgrammaticScroll(timeline: HTMLElement): boolean;
  markProgrammaticScroll(timeline: HTMLElement, didScroll?: boolean): void;
  compensateLayoutShift(timeline?: HTMLElement | null): number;
  disconnect(): void;
}

export function createTimelinePinController(
  onNearEndChange: (nearEnd: boolean) => void,
  onLayoutPinned?: () => void,
): TimelinePinController {
  let activeEl: HTMLElement | null = null;
  let activeChatId = "";
  let currentAnchored = false;
  let currentNearEnd = true;
  let prevScrollTop = 0;
  let prevScrollHeight = 0;
  let prevClientHeight = 0;
  let liveAnchor: ScrollAnchor | undefined;
  let lastProgrammaticScrollTop: number | null = null;
  let resizeObserver: ResizeObserver | undefined;

  const refreshLiveAnchor = (el: HTMLElement) => {
    if (!currentNearEnd && activeChatId) {
      liveAnchor = captureScrollAnchor(el, activeChatId);
    } else {
      liveAnchor = undefined;
    }
  };

  const pinElement = (el: HTMLElement) => {
    const before = el.scrollTop;
    el.scrollTop = el.scrollHeight;
    const actual = el.scrollTop;
    if (Math.abs(actual - before) >= 0.5) {
      lastProgrammaticScrollTop = actual;
    }
    prevScrollTop = actual;
    prevScrollHeight = el.scrollHeight;
    prevClientHeight = el.clientHeight;
    liveAnchor = undefined;
  };

  // Wheel input and scrollIntoView change scrollTop before the scroll event arrives.
  // A media load or observer running in that gap must not undo the movement.
  const adoptPendingScroll = (el: HTMLElement) => {
    const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const expected = Math.min(prevScrollTop, maxTop);
    if (Math.abs(el.scrollTop - expected) < 1) return;
    lastProgrammaticScrollTop = null;
    const atBottom = !currentAnchored && maxTop - el.scrollTop <= 40;
    if (atBottom !== currentNearEnd) {
      currentNearEnd = atBottom;
      onNearEndChange(atBottom);
    }
    if (liveAnchor && !atBottom) {
      liveAnchor = adjustScrollAnchorForUserScroll(liveAnchor, el.scrollTop);
    } else {
      refreshLiveAnchor(el);
    }
    prevScrollTop = el.scrollTop;
  };

  const compensateLayoutShift = (el?: HTMLElement | null): number => {
    const target = el ?? activeEl;
    if (!target || !target.isConnected) return 0;
    if (target === activeEl) adoptPendingScroll(target);
    if (currentNearEnd && !currentAnchored) {
      if (target.scrollHeight !== prevScrollHeight || target.clientHeight !== prevClientHeight) {
        pinElement(target);
        onLayoutPinned?.();
      }
      return 0;
    }
    let shift = 0;
    if (liveAnchor && liveAnchor.container === target && liveAnchor.chatId === activeChatId) {
      const before = target.scrollTop;
      shift = restoreScrollAnchor(liveAnchor, activeChatId);
      if (Math.abs(target.scrollTop - before) >= 0.5) {
        lastProgrammaticScrollTop = target.scrollTop;
      }
    }
    prevScrollTop = target.scrollTop;
    prevScrollHeight = target.scrollHeight;
    prevClientHeight = target.clientHeight;
    refreshLiveAnchor(target);
    return shift;
  };

  const handleMediaLoad = (event: Event) => {
    if (!activeEl || !activeEl.isConnected) return;
    const target = event.target as HTMLElement | null;
    if (!target || typeof target.tagName !== "string") return;
    if (target.tagName !== "IMG" && target.tagName !== "VIDEO") return;
    adoptPendingScroll(activeEl);
    if (currentNearEnd && !currentAnchored) {
      pinElement(activeEl);
      onLayoutPinned?.();
    } else {
      if (liveAnchor && liveAnchor.container === activeEl && liveAnchor.chatId === activeChatId) {
        compensateLayoutShift(activeEl);
      } else {
        const before = activeEl.scrollTop;
        compensateAboveViewportResize(activeEl, target, prevScrollHeight);
        if (Math.abs(activeEl.scrollTop - before) >= 0.5) {
          lastProgrammaticScrollTop = activeEl.scrollTop;
        }
        prevScrollTop = activeEl.scrollTop;
        prevScrollHeight = activeEl.scrollHeight;
        prevClientHeight = activeEl.clientHeight;
        refreshLiveAnchor(activeEl);
      }
    }
  };

  const detach = () => {
    resizeObserver?.disconnect();
    resizeObserver = undefined;
    activeEl?.removeEventListener("load", handleMediaLoad, true);
    activeEl?.removeEventListener("loadedmetadata", handleMediaLoad, true);
    activeEl = null;
    liveAnchor = undefined;
    lastProgrammaticScrollTop = null;
  };

  const attach = (el: HTMLElement) => {
    detach();
    activeEl = el;
    prevScrollTop = el.scrollTop;
    prevScrollHeight = el.scrollHeight;
    prevClientHeight = el.clientHeight;
    el.addEventListener("load", handleMediaLoad, true);
    el.addEventListener("loadedmetadata", handleMediaLoad, true);
    if (typeof ResizeObserver !== "undefined") {
      resizeObserver = new ResizeObserver(() => {
        if (!activeEl || !activeEl.isConnected) return;
        adoptPendingScroll(activeEl);
        if (currentNearEnd && !currentAnchored) {
          pinElement(activeEl);
          onLayoutPinned?.();
        } else {
          compensateLayoutShift(activeEl);
        }
      });
      resizeObserver.observe(el);
    }
  };

  const isProgrammaticScroll = (timeline: HTMLElement) =>
    lastProgrammaticScrollTop !== null &&
    Math.abs(timeline.scrollTop - lastProgrammaticScrollTop) < 1;

  return {
    sync(timeline, { chatId, anchored, nearEnd }) {
      const switchedChat = chatId !== activeChatId;
      activeChatId = chatId;
      currentAnchored = anchored;
      currentNearEnd = nearEnd && !anchored;
      if (switchedChat) {
        liveAnchor = undefined;
        lastProgrammaticScrollTop = null;
      }
      if (!timeline) {
        detach();
        return;
      }
      const mountedNew = timeline !== activeEl;
      if (mountedNew) attach(timeline);
      else if (!switchedChat) adoptPendingScroll(timeline);
      const geometryChanged =
        timeline.scrollHeight !== prevScrollHeight || timeline.clientHeight !== prevClientHeight;
      if ((switchedChat || mountedNew || geometryChanged) && currentNearEnd && !currentAnchored) {
        pinElement(timeline);
      } else if (!switchedChat && !mountedNew && geometryChanged && !currentNearEnd) {
        compensateLayoutShift(timeline);
      } else {
        prevScrollTop = timeline.scrollTop;
        prevScrollHeight = timeline.scrollHeight;
        prevClientHeight = timeline.clientHeight;
        refreshLiveAnchor(timeline);
      }
    },
    pinNow() {
      currentNearEnd = true;
      liveAnchor = undefined;
      if (activeEl?.isConnected && !currentAnchored) pinElement(activeEl);
    },
    noteScroll(timeline, { anchored, nearEnd, anchor }) {
      currentAnchored = anchored;
      currentNearEnd = nearEnd && !anchored;
      if (timeline !== activeEl) attach(timeline);

      if (isProgrammaticScroll(timeline)) {
        lastProgrammaticScrollTop = null;
        prevScrollTop = timeline.scrollTop;
        prevScrollHeight = timeline.scrollHeight;
        prevClientHeight = timeline.clientHeight;
        refreshLiveAnchor(timeline);
        return currentNearEnd;
      }
      lastProgrammaticScrollTop = null;

      const scrolledUp = timeline.scrollTop < prevScrollTop - 1;
      const geometryChanged =
        timeline.scrollHeight !== prevScrollHeight || timeline.clientHeight !== prevClientHeight;
      if (geometryChanged && currentNearEnd && !currentAnchored && !scrolledUp) {
        pinElement(timeline);
        return true;
      }
      prevScrollTop = timeline.scrollTop;
      prevScrollHeight = timeline.scrollHeight;
      prevClientHeight = timeline.clientHeight;
      const atBottom = !anchored && timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <= 40;
      if (atBottom !== currentNearEnd) {
        currentNearEnd = atBottom;
        onNearEndChange(atBottom);
      }
      if (
        !currentNearEnd &&
        anchor &&
        anchor.container === timeline &&
        anchor.chatId === activeChatId &&
        Math.abs(anchor.prevScrollTop - prevScrollTop) < 0.5 &&
        anchor.prevScrollHeight === prevScrollHeight
      ) {
        liveAnchor = anchor;
      } else {
        refreshLiveAnchor(timeline);
      }
      return atBottom;
    },
    isProgrammaticScroll,
    markProgrammaticScroll(timeline, didScroll) {
      if (timeline !== activeEl) attach(timeline);
      const changed = didScroll ?? Math.abs(timeline.scrollTop - prevScrollTop) >= 0.5;
      lastProgrammaticScrollTop = changed ? timeline.scrollTop : null;
      prevScrollTop = timeline.scrollTop;
      prevScrollHeight = timeline.scrollHeight;
      prevClientHeight = timeline.clientHeight;
      refreshLiveAnchor(timeline);
    },
    compensateLayoutShift,
    disconnect: detach,
  };
}

export interface SavedViewState {
  readonly dialogs: boolean;
  readonly chatId: string;
  readonly account: string;
  readonly folder: string;
  readonly archive: boolean;
  readonly unreadOnly: boolean;
}

export interface WorkspaceHostAdapter {
  isNarrowViewport(): boolean;
  readSavedChatId(): string | null;
  saveChatId(id: string): void;
  readSavedViewState(): SavedViewState;
  saveViewState(state: SavedViewState): void;
  captureComposerSelection(draftKey: string): ComposerSelectionSnapshot | undefined;
  scheduleAfterRender(params: AfterRenderParams): void;
  focusSelector(selector: string, caretToEnd?: boolean): void;
  scrollTimelineToEnd(): void;
  scrollToMessage(messageId: string, highlight?: boolean): Promise<boolean>;
  resizeComposer(field: HTMLTextAreaElement): void;
  syncComposerSize(field: HTMLTextAreaElement): void;
  clearComposer(): void;
  copyText(text: string): Promise<void>;
}

export function createBrowserHostAdapter(root: HTMLElement): WorkspaceHostAdapter {
  const measuredDrafts = new WeakMap<HTMLTextAreaElement, string>();
  let afterRenderRaf = 0;
  let focusedMenuAnchor: DOMRect | undefined;

  function resizeComposer(field: HTMLTextAreaElement) {
    measuredDrafts.set(field, field.value);
    // A freshly mounted empty field already has its CSS height. Measuring the
    // adjacent scroller here would force layout of the entire new history.
    if (!field.value && !field.style.height) return;
    const scroller = field.form?.parentElement?.querySelector<HTMLElement>(".timeline, .thread-body");
    const atEnd = scroller && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1;
    field.style.height = "";
    if (field.value) field.style.height = field.scrollHeight + "px";
    if (atEnd) scroller.scrollTop = scroller.scrollHeight;
  }

  return {
    isNarrowViewport: () => matchMedia("(max-width:640px)").matches,
    readSavedChatId: () =>
      sessionStorage.getItem("derp-active-chat") ?? localStorage.getItem("derp-last-chat"),
    saveChatId(id: string) {
      sessionStorage.setItem("derp-active-chat", id);
      localStorage.setItem("derp-last-chat", id);
    },
    readSavedViewState(): SavedViewState {
      const params = new URLSearchParams(location.search);
      const hasUrlState = ["chat", "dialogs", "account", "folder", "archive", "unread"].some((k) =>
        params.has(k),
      );
      let stored: Partial<SavedViewState> = {};
      try {
        const raw =
          sessionStorage.getItem("derp-view-state") ?? localStorage.getItem("derp-view-state");
        if (raw) stored = JSON.parse(raw) as Partial<SavedViewState>;
      } catch {
        stored = {};
      }
      const fallbackChat =
        sessionStorage.getItem("derp-active-chat") ?? localStorage.getItem("derp-last-chat") ?? "";
      if (hasUrlState) {
        return {
          dialogs: !params.has("chat") && params.get("dialogs") === "1",
          chatId: params.get("chat") ?? stored.chatId ?? fallbackChat,
          account: params.get("account") ?? "",
          folder: params.get("folder") ?? "",
          archive: params.get("archive") === "1",
          unreadOnly: params.get("unread") === "1",
        };
      }
      return {
        dialogs: stored.dialogs === true,
        chatId: typeof stored.chatId === "string" ? stored.chatId : fallbackChat,
        account: typeof stored.account === "string" ? stored.account : "",
        folder: typeof stored.folder === "string" ? stored.folder : "",
        archive: Boolean(stored.archive),
        unreadOnly: Boolean(stored.unreadOnly),
      };
    },
    saveViewState(state: SavedViewState) {
      try {
        const serialized = JSON.stringify(state);
        sessionStorage.setItem("derp-view-state", serialized);
        localStorage.setItem("derp-view-state", serialized);
        if (state.chatId) {
          sessionStorage.setItem("derp-active-chat", state.chatId);
          localStorage.setItem("derp-last-chat", state.chatId);
        }
      } catch {
        /* Ignore storage quota errors. */
      }
      try {
        const url = new URL(location.href);
        const setOrDelete = (key: string, val: string) => {
          if (val) url.searchParams.set(key, val);
          else url.searchParams.delete(key);
        };
        setOrDelete("account", state.account);
        setOrDelete("folder", state.folder);
        setOrDelete("archive", state.archive ? "1" : "");
        setOrDelete("unread", state.unreadOnly ? "1" : "");
        setOrDelete("dialogs", state.dialogs ? "1" : "");
        setOrDelete("chat", state.chatId);
        const next = url.pathname + (url.searchParams.toString() ? "?" + url.searchParams.toString() : "") + url.hash;
        if (next !== location.pathname + location.search + location.hash) {
          window.history.replaceState(null, "", next);
        }
      } catch {
        /* Ignore history API restrictions in non-standard environments. */
      }
    },
    captureComposerSelection(key: string) {
      const active = document.activeElement;
      if (active instanceof HTMLTextAreaElement && active.name === "message" && root.contains(active)) {
        return {
          field: active,
          key,
          scope: active.form?.dataset.composerScope,
          start: active.selectionStart,
          end: active.selectionEnd,
          direction: active.selectionDirection,
        };
      }
      return undefined;
    },
    scheduleAfterRender(params) {
      if (afterRenderRaf) cancelAnimationFrame(afterRenderRaf);
      const origin = document.activeElement;
      afterRenderRaf = requestAnimationFrame(() => {
        afterRenderRaf = 0;
        const { composer } = params;
        if (
          composer &&
          !composer.field.isConnected &&
          document.activeElement === document.body &&
          composer.key === params.currentDraftKey()
        ) {
          const replacement =
            (composer.scope
              ? root.querySelector<HTMLTextAreaElement>(
                  `.composer[data-composer-scope="${composer.scope}"] textarea[name="message"]`,
                )
              : null) ?? root.querySelector<HTMLTextAreaElement>('textarea[name="message"]');
          replacement?.focus({ preventScroll: true });
          replacement?.setSelectionRange(composer.start, composer.end, composer.direction ?? undefined);
        }
        params.layout();
        params.markVisibleRead();
        const popup = params.popupOpen && root.querySelector<HTMLElement>(".live-message-menu");
        if (popup && params.menuAnchor) {
          const box = popup.getBoundingClientRect();
          const anchor = params.menuAnchor;
          const x = Math.max(8, Math.min(innerWidth - box.width - 8, anchor.right - box.width));
          const y =
            anchor.bottom + 4 + box.height <= innerHeight - 8
              ? anchor.bottom + 4
              : Math.max(8, anchor.top - 4 - box.height);
          root.style.setProperty("--menu-x", x + "px");
          root.style.setProperty("--menu-y", y + "px");
          popup.dataset.positioned = "true";
          // Hidden menus cannot take focus. Focus once per opening, never on a redraw.
          if (params.focusMenu && focusedMenuAnchor !== anchor) {
            focusedMenuAnchor = anchor;
            const active = document.activeElement;
            if (active === origin || (origin && !origin.isConnected && active === document.body)) {
              popup.querySelector<HTMLElement>("[role=menuitem]")?.focus({ preventScroll: true });
            }
          }
        }
        params.measureInbox(root.querySelector<HTMLElement>('nav[aria-label="Chat list"]'));
        root.querySelectorAll<HTMLDialogElement>("dialog:not([open])").forEach((d) => d.showModal());
      });
    },
    focusSelector(selector: string, caretToEnd = false) {
      requestAnimationFrame(() => {
        const el = root.querySelector<HTMLElement>(selector);
        if (!el) return;
        el.focus();
        if (caretToEnd && (el instanceof HTMLTextAreaElement || el instanceof HTMLInputElement)) {
          const end = el.value.length;
          el.setSelectionRange(end, end);
          el.scrollTop = el.scrollHeight;
        }
      });
    },
    scrollTimelineToEnd() {
      requestAnimationFrame(() => {
        const el = root.querySelector(".timeline");
        if (el) el.scrollTop = el.scrollHeight;
      });
    },
    scrollToMessage(messageId: string, highlight = false) {
      return new Promise<boolean>((resolve) =>
        requestAnimationFrame(() => {
          const target = findMessageElement(root, messageId, highlight);
          resolve(highlightMessageElement(target, { highlight }));
        }),
      );
    },
    resizeComposer,
    syncComposerSize(field: HTMLTextAreaElement) {
      if (measuredDrafts.get(field) !== field.value) resizeComposer(field);
    },
    clearComposer() {
      const field = root.querySelector<HTMLTextAreaElement>("textarea[name=message]");
      if (field) {
        field.value = "";
        resizeComposer(field);
      }
    },
    async copyText(text: string) {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return;
      }
      const area = document.createElement("textarea");
      area.value = text;
      area.setAttribute("readonly", "");
      area.style.position = "fixed";
      area.style.opacity = "0";
      document.body.appendChild(area);
      area.select();
      try {
        document.execCommand("copy");
      } finally {
        area.remove();
      }
    },
  };
}

export function findMessageElement(
  root: ParentNode,
  messageId: string,
  timelineOnly = true,
): HTMLElement | null {
  const escaped = CSS.escape(messageId);
  const prefix = timelineOnly ? ".timeline " : "";
  return (
    root.querySelector<HTMLElement>(`${prefix}[data-message="${escaped}"]`) ||
    root.querySelector<HTMLElement>(`${prefix}[data-album-ids~="${escaped}"]`)
  );
}

export function highlightMessageElement(
  target: HTMLElement | null,
  { highlight = true, smooth = false, block = "center" }: {
    highlight?: boolean;
    smooth?: boolean;
    block?: "start" | "center";
  } = {},
): boolean {
  if (!target) return false;
  target.scrollIntoView({ block, behavior: smooth ? "smooth" : "auto" });
  if (highlight) {
    target.classList.remove("jump-highlight");
    void target.offsetWidth;
    target.classList.add("jump-highlight");
    const prevTimer = Number(target.dataset.jumpTimer || "0");
    if (prevTimer) window.clearTimeout(prevTimer);
    target.dataset.jumpTimer = String(
      window.setTimeout(() => {
        target.classList.remove("jump-highlight");
        delete target.dataset.jumpTimer;
      }, 1800),
    );
  }
  return true;
}
