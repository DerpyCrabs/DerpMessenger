import type { Message } from "../types";

const MAX_TRACKED = 200;
const SETTLING_TTL_MS = 15_000;
const ROCKET_QUOTE_PREFIX_RE = /^(?:\[\s*\]\([^)]+\)\s*)+/;

export interface LocalSendEntry {
  readonly requestId: string;
  message: Message;
  readonly body: Record<string, unknown>;
  readonly enqueuedOrder: number;
  readonly baselineIds: ReadonlySet<string>;
}

export interface SettlingSendEntry {
  readonly requestId: string;
  readonly message: Message;
  readonly enqueuedOrder: number;
  readonly baselineIds: ReadonlySet<string>;
  readonly settledAt: number;
}

interface VisualSnapshot {
  readonly message: Message;
  readonly enqueuedOrder: number;
  readonly baselineIds: ReadonlySet<string>;
}

export type PostOutboxOutcome =
  | { readonly kind: "confirmed"; readonly message: Message; readonly requestId: string }
  | { readonly kind: "already-confirmed"; readonly requestId: string }
  | { readonly kind: "settling-needs-reload"; readonly requestId: string }
  | { readonly kind: "queued"; readonly message: Message; readonly requestId: string };

export interface QueueLoadedResult {
  readonly clearedRequestIds: string[];
  readonly needsReload: boolean;
}

export function isPendingMessage(m: Pick<Message, "id" | "delivery">): boolean {
  return Boolean(m.delivery) || m.id.startsWith("outbox:") || m.id.startsWith("upload:");
}

export function stripRocketQuotePrefix(text: string): string {
  return text.replace(ROCKET_QUOTE_PREFIX_RE, "");
}

// Some providers echo the filename as the caption of an uncaptioned upload, or place
// an uploaded caption only in raw.attachments[0].description.
export function uploadCaption(row: Message, local: Message) {
  if (!local.text && (row.text === local.fileName || row.text === row.fileName)) return "";
  if (
    !row.text &&
    local.text &&
    Array.isArray(row.raw?.attachments) &&
    row.raw.attachments[0]?.description === local.text
  ) {
    return local.text;
  }
  return row.text;
}

export function normalizedComparableText(text?: string): string {
  return stripRocketQuotePrefix(text || "").trim();
}

export function extractRequestId(m: Pick<Message, "id" | "requestId">): string {
  if (m.requestId) return m.requestId;
  if (m.id.startsWith("outbox:")) return m.id.slice(7);
  return "";
}

function parsePositiveIntId(id: string): number | null {
  if (!/^\d+$/.test(id)) return null;
  const num = Number(id);
  return Number.isSafeInteger(num) && num > 0 ? num : null;
}

export function preserveVisualFields(incoming: Message, reference?: Message): Message {
  if (!reference || incoming.kind === "removed" || incoming.raw?.t === "rm" || incoming.editedAt)
    return incoming;
  let next = incoming;
  const copy = () => {
    if (next === incoming) next = { ...incoming };
    return next;
  };
  if (isPendingMessage(incoming) && Number.isFinite(reference.timestamp)) {
    copy().timestamp = reference.timestamp;
  }
  if (!incoming.topicId && reference.topicId) copy().topicId = reference.topicId;
  if (!incoming.parent && reference.parent) {
    copy().parent = reference.parent;
  }
  if (!incoming.replyQuote && reference.replyQuote) {
    copy().replyQuote = reference.replyQuote;
  }
  if ((!incoming.formats || !incoming.formats.length) && reference.formats?.length) {
    copy().formats = reference.formats;
  }
  const refAttachments = reference.raw?.attachments;
  if (
    Array.isArray(refAttachments) &&
    refAttachments.length > 0 &&
    (!Array.isArray(incoming.raw?.attachments) || incoming.raw.attachments.length === 0)
  ) {
    copy().raw = {
      ...(incoming.raw ?? {}),
      attachments: refAttachments,
    };
  }
  return next;
}

export interface CompareContext {
  readonly orderFor?: (m: Message) => number | undefined;
  readonly baselineIdsFor?: (m: Message) => ReadonlySet<string> | undefined;
  readonly indexFor?: (m: Message) => number | undefined;
}

export function compareMessages(a: Message, b: Message, ctx?: CompareContext): number {
  const aOrder = ctx?.orderFor?.(a);
  const bOrder = ctx?.orderFor?.(b);
  if (aOrder !== undefined && bOrder !== undefined && aOrder !== bOrder) {
    return aOrder - bOrder;
  }
  const aBaseline = ctx?.baselineIdsFor?.(a);
  if (aBaseline && !isPendingMessage(b) && aBaseline.has(b.id)) {
    return 1;
  }
  const bBaseline = ctx?.baselineIdsFor?.(b);
  if (bBaseline && !isPendingMessage(a) && bBaseline.has(a.id)) {
    return -1;
  }
  const aPending = isPendingMessage(a);
  const bPending = isPendingMessage(b);
  if (aPending !== bPending) {
    return aPending ? 1 : -1;
  }
  if (!aPending && !bPending) {
    const aNum = parsePositiveIntId(a.id);
    const bNum = parsePositiveIntId(b.id);
    if (aNum !== null && bNum !== null && aNum !== bNum) {
      return aNum - bNum;
    }
  }
  if (a.timestamp !== b.timestamp) {
    return a.timestamp - b.timestamp;
  }
  const aIdx = ctx?.indexFor?.(a);
  const bIdx = ctx?.indexFor?.(b);
  if (aIdx !== undefined && bIdx !== undefined && aIdx !== bIdx) {
    return aIdx - bIdx;
  }
  return a.id.localeCompare(b.id);
}

function trimMap<K, V>(map: Map<K, V>, max: number) {
  while (map.size > max) {
    const first = map.keys().next().value;
    if (first === undefined) break;
    map.delete(first);
  }
}

function trimSet<V>(set: Set<V>, max: number) {
  while (set.size > max) {
    const first = set.values().next().value;
    if (first === undefined) break;
    set.delete(first);
  }
}

function asSettlingMessage(message: Message): Message {
  return {
    ...message,
    delivery: "sending",
    error: undefined,
  };
}

export class SendLifecycle {
  readonly localSends = new Map<string, LocalSendEntry>();
  readonly settlingSends = new Map<string, SettlingSendEntry>();
  readonly deliveredRequests = new Set<string>();
  private readonly queuedByChat = new Map<string, Message[]>();
  private readonly visualSnapshots = new Map<string, VisualSnapshot>();
  private readonly confirmedIdByRequest = new Map<string, string>();
  private readonly requestByConfirmedId = new Map<string, string>();
  private readonly recentlyConfirmed = new Map<
    string,
    { readonly chatId: string; readonly message: Message; readonly confirmedAt: number }
  >();
  private nextOrder = 1;

  private rememberConfirmedMessage(chatId: string, message: Message, now = Date.now()) {
    if (!chatId || !message.id || isPendingMessage(message)) return;
    this.recentlyConfirmed.set(message.id, { chatId, message, confirmedAt: now });
    trimMap(this.recentlyConfirmed, MAX_TRACKED);
  }

  rememberDelivered(requestId?: string) {
    if (!requestId) return;
    this.deliveredRequests.add(requestId);
    trimSet(this.deliveredRequests, MAX_TRACKED);
  }

  hasDelivered(requestId?: string): boolean {
    return Boolean(requestId && this.deliveredRequests.has(requestId));
  }

  bindConfirmedId(messageId: string, requestId: string) {
    if (!messageId || !requestId || messageId.startsWith("outbox:")) return;
    this.confirmedIdByRequest.set(requestId, messageId);
    this.requestByConfirmedId.set(messageId, requestId);
    trimMap(this.confirmedIdByRequest, MAX_TRACKED);
    trimMap(this.requestByConfirmedId, MAX_TRACKED);
  }

  requestIdForConfirmed(messageId: string, chatId?: string): string | undefined {
    const key = this.requestByConfirmedId.get(messageId);
    if (key && chatId && this.visualSnapshots.get(key)?.message.chatId !== chatId) return undefined;
    return key;
  }

  confirmedIdForRequest(requestId: string): string | undefined {
    return this.confirmedIdByRequest.get(requestId);
  }

  renderKeyFor(messageId: string, chatId?: string): string {
    const reqId = this.requestIdForConfirmed(messageId, chatId);
    return reqId ? this.visualSnapshots.get(reqId)?.message.id ?? "outbox:" + reqId : messageId;
  }

  getQueued(chatId: string): Message[] {
    return this.queuedByChat.get(chatId) ?? [];
  }

  setQueued(chatId: string, items: Message[]) {
    if (!chatId) return;
    const filtered = this.filterActiveQueue(items).map((item) => {
      const reqId = extractRequestId(item);
      const snap = reqId ? this.visualSnapshots.get(reqId) : undefined;
      return snap ? preserveVisualFields(item, snap.message) : item;
    });
    if (filtered.length) this.queuedByChat.set(chatId, filtered);
    else this.queuedByChat.delete(chatId);
  }

  clearChatQueue(chatId: string) {
    this.queuedByChat.delete(chatId);
  }

  filterActiveQueue(items: readonly Message[]): Message[] {
    return items.filter((m) => {
      const reqId = extractRequestId(m);
      return !reqId || !this.deliveredRequests.has(reqId);
    });
  }

  hasAnyPending(chatId?: string): boolean {
    for (const entry of this.localSends.values()) {
      if (chatId && entry.message.chatId !== chatId) continue;
      if (entry.message.delivery !== "failed") return true;
    }
    for (const entry of this.settlingSends.values()) {
      if (chatId && entry.message.chatId !== chatId) continue;
      return true;
    }
    if (chatId) {
      return this.getQueued(chatId).some((m) => m.delivery !== "failed");
    }
    for (const list of this.queuedByChat.values()) {
      if (list.some((m) => m.delivery !== "failed")) return true;
    }
    return false;
  }

  hasTrackedRequest(requestId: string): boolean {
    if (!requestId) return false;
    if (
      this.localSends.has(requestId) ||
      this.settlingSends.has(requestId) ||
      this.deliveredRequests.has(requestId)
    ) {
      return true;
    }
    for (const list of this.queuedByChat.values()) {
      if (list.some((m) => m.requestId === requestId || m.id === "outbox:" + requestId)) {
        return true;
      }
    }
    return false;
  }

  enqueueLocal(
    requestId: string,
    message: Message,
    body: Record<string, unknown>,
    existingConfirmedIds: Iterable<string> = [],
  ): LocalSendEntry {
    const enqueuedOrder = this.nextOrder++;
    const baselineIds = new Set<string>();
    for (const id of existingConfirmedIds) {
      if (id && !id.startsWith("outbox:") && !id.startsWith("upload:")) baselineIds.add(id);
    }
    const entry: LocalSendEntry = {
      requestId,
      message,
      body,
      enqueuedOrder,
      baselineIds,
    };
    this.localSends.set(requestId, entry);
    this.visualSnapshots.set(requestId, {
      message: { ...message },
      enqueuedOrder,
      baselineIds,
    });
    trimMap(this.visualSnapshots, MAX_TRACKED);
    return entry;
  }

  confirmUpload(requestId: string, parts: readonly Message[], rows: readonly Message[]) {
    const snapshot = this.visualSnapshots.get(requestId);
    if (!snapshot) return;
    // The receipt, not the caption, identifies each album part. Give all parts
    // the same enqueue order so an adjacent send cannot split the album.
    rows.forEach((row, index) => {
      const part = parts[index];
      if (!part) return;
      const key = index ? part.id : requestId;
      this.visualSnapshots.set(key, { ...snapshot, message: part });
      this.bindConfirmedId(row.id, key);
      this.rememberConfirmedMessage(row.chatId, preserveVisualFields(row, part));
    });
    trimMap(this.visualSnapshots, MAX_TRACKED);
  }

  cancelLocal(requestId: string) {
    this.localSends.delete(requestId);
    this.settlingSends.delete(requestId);
    for (const [cid, list] of this.queuedByChat) {
      const next = list.filter((m) => m.requestId !== requestId && m.id !== "outbox:" + requestId);
      if (next.length) this.queuedByChat.set(cid, next);
      else this.queuedByChat.delete(cid);
    }
  }

  private removeFromPendingLists(chatId: string, requestId: string) {
    this.localSends.delete(requestId);
    this.settlingSends.delete(requestId);
    const list = this.queuedByChat.get(chatId);
    if (list) {
      const next = list.filter((m) => m.requestId !== requestId && m.id !== "outbox:" + requestId);
      if (next.length) this.queuedByChat.set(chatId, next);
      else this.queuedByChat.delete(chatId);
    }
  }

  private moveToSettling(requestId: string, fallbackMessage: Message, now = Date.now()) {
    const snap = this.visualSnapshots.get(requestId);
    const local = this.localSends.get(requestId);
    const baseMsg = snap?.message ?? local?.message ?? fallbackMessage;
    const order = snap?.enqueuedOrder ?? local?.enqueuedOrder ?? this.nextOrder++;
    const baselineIds = snap?.baselineIds ?? local?.baselineIds ?? new Set<string>();
    this.settlingSends.set(requestId, {
      requestId,
      message: asSettlingMessage(baseMsg),
      enqueuedOrder: order,
      baselineIds,
      settledAt: now,
    });
  }

  onPostOutboxResponse(
    chatId: string,
    requestId: string,
    accepted: Message,
    confirmedMessages: readonly Message[],
    now = Date.now(),
  ): PostOutboxOutcome {
    const local = this.localSends.get(requestId);
    const snap = this.visualSnapshots.get(requestId);
    this.localSends.delete(requestId);

    // Fast-path: server returned the confirmed provider Message directly.
    if (accepted.id && !accepted.id.startsWith("outbox:") && !accepted.delivery) {
      const enriched = preserveVisualFields(accepted, snap?.message ?? local?.message);
      this.onMessageDelivered(chatId, enriched, requestId, now);
      // If `accepted.id` was already bound to an earlier identical-content send that raced
      // ahead via message-live, keep this request visibly settling until its sibling arrives.
      if (!this.confirmedIdByRequest.has(requestId)) {
        this.moveToSettling(requestId, snap?.message ?? local?.message ?? enriched, now);
        return { kind: "settling-needs-reload", requestId };
      }
      return { kind: "confirmed", message: enriched, requestId };
    }

    // Already delivered via SSE, or server reports replay ("sent") without Message body.
    if (this.deliveredRequests.has(requestId) || (accepted.delivery as string) === "sent") {
      this.rememberDelivered(requestId);
      const list = this.queuedByChat.get(chatId);
      if (list) {
        const next = list.filter((m) => m.requestId !== requestId && m.id !== "outbox:" + requestId);
        if (next.length) this.queuedByChat.set(chatId, next);
        else this.queuedByChat.delete(chatId);
      }
      const confirmedId = this.confirmedIdByRequest.get(requestId);
      const alreadyInHistory = Boolean(
        confirmedId &&
          (confirmedMessages.some((m) => m.id === confirmedId) ||
            this.recentlyConfirmed.has(confirmedId)),
      );
      if (alreadyInHistory) {
        this.settlingSends.delete(requestId);
        return { kind: "already-confirmed", requestId };
      }
      this.moveToSettling(requestId, accepted, now);
      return { kind: "settling-needs-reload", requestId };
    }

    // Standard 202 queued response: preserve client visual metadata and move into server queue.
    const merged = preserveVisualFields(accepted, snap?.message ?? local?.message);
    if (!this.visualSnapshots.has(requestId)) {
      this.visualSnapshots.set(requestId, {
        message: { ...merged },
        enqueuedOrder: local?.enqueuedOrder ?? this.nextOrder++,
        baselineIds: local?.baselineIds ?? new Set<string>(),
      });
      trimMap(this.visualSnapshots, MAX_TRACKED);
    }
    const existing = this.getQueued(chatId).filter(
      (m) => m.requestId !== requestId && m.id !== "outbox:" + requestId,
    );
    this.queuedByChat.set(chatId, this.filterActiveQueue([...existing, merged]));
    return { kind: "queued", message: merged, requestId };
  }

  onMessageDelivered(chatId: string, delivered: Message, requestId?: string, now = Date.now()): Message {
    const existingReqForMsg = this.requestIdForConfirmed(delivered.id, delivered.chatId);
    let resolvedReqId: string | undefined;
    if (existingReqForMsg) {
      resolvedReqId = existingReqForMsg;
    } else if (requestId && !this.confirmedIdByRequest.has(requestId)) {
      resolvedReqId = requestId;
    } else {
      resolvedReqId = this.matchPendingRequest(chatId, delivered);
    }
    const snap = resolvedReqId ? this.visualSnapshots.get(resolvedReqId) : undefined;
    const enriched = snap ? preserveVisualFields(delivered, snap.message) : delivered;
    if (resolvedReqId) {
      this.rememberDelivered(resolvedReqId);
      this.bindConfirmedId(enriched.id, resolvedReqId);
      this.rememberConfirmedMessage(chatId, enriched, now);
      this.removeFromPendingLists(chatId, resolvedReqId);
    }
    return enriched;
  }

  onMessageLive(
    chatId: string,
    incoming: Message,
    now = Date.now(),
  ): { readonly matchedRequestId?: string; readonly message: Message } {
    if (!incoming.mine) return { message: incoming };
    const existingReqId = this.requestIdForConfirmed(incoming.id, incoming.chatId);
    if (existingReqId) {
      const snap = this.visualSnapshots.get(existingReqId);
      const enriched = snap ? preserveVisualFields(incoming, snap.message) : incoming;
      this.rememberDelivered(existingReqId);
      this.rememberConfirmedMessage(chatId, enriched, now);
      this.removeFromPendingLists(chatId, existingReqId);
      return {
        matchedRequestId: existingReqId,
        message: enriched,
      };
    }
    const matchedRequestId = this.matchPendingRequest(chatId, incoming);
    if (!matchedRequestId) return { message: incoming };
    const snap = this.visualSnapshots.get(matchedRequestId);
    const enriched = snap ? preserveVisualFields(incoming, snap.message) : incoming;
    this.rememberDelivered(matchedRequestId);
    this.bindConfirmedId(enriched.id, matchedRequestId);
    this.rememberConfirmedMessage(chatId, enriched, now);
    this.removeFromPendingLists(chatId, matchedRequestId);
    return { matchedRequestId, message: enriched };
  }

  onQueueLoaded(
    chatId: string,
    serverItems: readonly Message[],
    confirmedMessages: readonly Message[],
    now = Date.now(),
  ): QueueLoadedResult {
    const prevQueued = this.getQueued(chatId);
    const filteredServer = this.filterActiveQueue(serverItems).map((item) => {
      const reqId = extractRequestId(item);
      const snap = reqId ? this.visualSnapshots.get(reqId) : undefined;
      return snap ? preserveVisualFields(item, snap.message) : item;
    });

    const nextIds = new Set(filteredServer.map((m) => extractRequestId(m) || m.id));
    const clearedRequestIds: string[] = [];
    let needsReload = false;

    for (const prev of prevQueued) {
      if (prev.delivery === "failed") continue;
      const reqId = extractRequestId(prev);
      const key = reqId || prev.id;
      if (nextIds.has(key)) continue;
      if (reqId) {
        clearedRequestIds.push(reqId);
        this.rememberDelivered(reqId);
        const confirmedId = this.confirmedIdByRequest.get(reqId);
        const alreadyInHistory = Boolean(
          confirmedId && confirmedMessages.some((m) => m.id === confirmedId),
        );
        if (!alreadyInHistory) {
          this.moveToSettling(reqId, prev, now);
          needsReload = true;
        }
      } else {
        needsReload = true;
      }
    }

    if (filteredServer.length) this.queuedByChat.set(chatId, filteredServer);
    else this.queuedByChat.delete(chatId);

    // If any settling send was already present in confirmedMessages, reconcile immediately.
    if (this.settlingSends.size > 0) {
      this.reconcileWithHistory(chatId, confirmedMessages, now);
    }

    return { clearedRequestIds, needsReload };
  }

  /**
   * Reconciles settling, queued, and local sends against confirmed history rows.
   * Ensures any confirmed row that matches a pending send inherits its renderKey
   * ("outbox:" + requestId) and removes the pending duplicate atomically.
   */
  reconcileWithHistory(
    chatId: string,
    historyMessages: readonly Message[],
    now = Date.now(),
  ): boolean {
    if (!chatId) return false;
    const confirmedById = new Map<string, Message>();
    for (const m of historyMessages) {
      if (!isPendingMessage(m)) confirmedById.set(m.id, m);
    }
    let changed = false;

    // 1. Reconcile settling sends first (by confirmedId, then by content match, then TTL expiry).
    for (const [reqId, entry] of [...this.settlingSends]) {
      if (entry.message.chatId !== chatId) continue;
      const knownId = this.confirmedIdByRequest.get(reqId);
      const knownMsg = knownId ? confirmedById.get(knownId) : undefined;
      if (knownMsg) {
        this.rememberConfirmedMessage(
          chatId,
          preserveVisualFields(knownMsg, entry.message),
          now,
        );
        this.settlingSends.delete(reqId);
        changed = true;
        continue;
      }
      const matched = this.findMatchingConfirmed(entry.message, entry.baselineIds, historyMessages);
      if (matched) {
        this.bindConfirmedId(matched.id, reqId);
        this.rememberDelivered(reqId);
        this.rememberConfirmedMessage(
          chatId,
          preserveVisualFields(matched, entry.message),
          now,
        );
        this.settlingSends.delete(reqId);
        changed = true;
        continue;
      }
      if (now - entry.settledAt > SETTLING_TTL_MS) {
        this.settlingSends.delete(reqId);
        changed = true;
      }
    }

    // 2. Also match any non-failed local/queued sends whose confirmed counterpart ALREADY
    // appeared in historyMessages (e.g. history.reload() beat POST /outbox or message-delivered).
    const activeCandidates = this.orderedPendingCandidates(chatId, /* includeSettling */ false);
    for (const candidate of activeCandidates) {
      const knownId = this.confirmedIdByRequest.get(candidate.requestId);
      const knownMsg = knownId ? confirmedById.get(knownId) : undefined;
      if (knownMsg) {
        this.rememberDelivered(candidate.requestId);
        this.rememberConfirmedMessage(
          chatId,
          preserveVisualFields(knownMsg, candidate.message),
          now,
        );
        this.removeFromPendingLists(chatId, candidate.requestId);
        changed = true;
        continue;
      }
      const matched = this.findMatchingConfirmed(
        candidate.message,
        candidate.baselineIds,
        historyMessages,
      );
      if (matched) {
        this.bindConfirmedId(matched.id, candidate.requestId);
        this.rememberDelivered(candidate.requestId);
        this.rememberConfirmedMessage(
          chatId,
          preserveVisualFields(matched, candidate.message),
          now,
        );
        this.removeFromPendingLists(chatId, candidate.requestId);
        changed = true;
      }
    }

    // Refresh any already-confirmed messages present in historyMessages (e.g. read-status updates).
    for (const [id, entry] of this.recentlyConfirmed) {
      if (entry.chatId !== chatId) continue;
      const fresh = confirmedById.get(id);
      if (fresh) {
        const reqId = this.requestByConfirmedId.get(id);
        const snap = reqId ? this.visualSnapshots.get(reqId) : undefined;
        this.recentlyConfirmed.set(id, {
          chatId,
          message: snap ? preserveVisualFields(fresh, snap.message) : fresh,
          confirmedAt: entry.confirmedAt,
        });
      }
    }

    return changed;
  }

  private findMatchingConfirmed(
    pending: Message,
    baselineIds: ReadonlySet<string>,
    confirmedMessages: readonly Message[],
  ): Message | undefined {
    const needle = normalizedComparableText(pending.text);
    const pendingParent = pending.parent || "";
    for (const m of confirmedMessages) {
      if (isPendingMessage(m) || (m.attachment && !m.linkPreview)) continue;
      if (!m.mine || m.chatId !== pending.chatId) continue;
      if (baselineIds.has(m.id)) continue;
      if (this.requestIdForConfirmed(m.id, m.chatId)) continue;
      if ((m.parent || "") !== pendingParent) continue;
      if (normalizedComparableText(m.text) !== needle) continue;
      return m;
    }
    return undefined;
  }

  private orderedPendingCandidates(
    chatId: string,
    includeSettling: boolean,
  ): Array<{
    readonly requestId: string;
    readonly message: Message;
    readonly enqueuedOrder: number;
    readonly baselineIds: ReadonlySet<string>;
  }> {
    const byReq = new Map<
      string,
      {
        readonly requestId: string;
        readonly message: Message;
        readonly enqueuedOrder: number;
        readonly baselineIds: ReadonlySet<string>;
      }
    >();
    const push = (
      requestId: string,
      message: Message,
      enqueuedOrder: number,
      baselineIds: ReadonlySet<string>,
    ) => {
      if (!requestId || byReq.has(requestId)) return;
      byReq.set(requestId, { requestId, message, enqueuedOrder, baselineIds });
    };
    for (const [reqId, entry] of this.localSends) {
      // Media is confirmed by its upload receipt. Different albums often have identical captions.
      if (entry.message.chatId !== chatId || entry.message.delivery === "failed" ||
          entry.message.id.startsWith("upload:")) continue;
      push(reqId, entry.message, entry.enqueuedOrder, entry.baselineIds);
    }
    for (const m of this.getQueued(chatId)) {
      if (m.delivery === "failed") continue;
      const reqId = extractRequestId(m);
      if (!reqId) continue;
      const snap = this.visualSnapshots.get(reqId);
      push(
        reqId,
        m,
        snap?.enqueuedOrder ?? Number.MAX_SAFE_INTEGER,
        snap?.baselineIds ?? new Set<string>(),
      );
    }
    if (includeSettling) {
      for (const [reqId, entry] of this.settlingSends) {
        if (entry.message.chatId !== chatId) continue;
        push(reqId, entry.message, entry.enqueuedOrder, entry.baselineIds);
      }
    }
    return [...byReq.values()].sort((a, b) => a.enqueuedOrder - b.enqueuedOrder);
  }

  private matchPendingRequest(chatId: string, incoming: Message): string | undefined {
    if (incoming.attachment && !incoming.linkPreview) return undefined;
    const needle = normalizedComparableText(incoming.text);
    const incomingParent = incoming.parent || "";
    const candidates = this.orderedPendingCandidates(chatId, /* includeSettling */ true);
    for (const candidate of candidates) {
      if (candidate.baselineIds.has(incoming.id)) continue;
      if ((candidate.message.parent || "") !== incomingParent) continue;
      if (normalizedComparableText(candidate.message.text) !== needle) continue;
      return candidate.requestId;
    }
    return undefined;
  }

  /**
   * Returns all pending messages to display for `chatId` (local + server queued + settling),
   * deduplicated by requestId and preserving enqueue order.
   */
  displayedQueue(chatId: string, confirmedMessages: readonly Message[] = []): Message[] {
    if (!chatId) return [];
    const confirmedIds = new Set<string>();
    for (const m of confirmedMessages) {
      if (!isPendingMessage(m)) confirmedIds.add(m.id);
    }
    const byKey = new Map<string, Message>();
    const add = (m: Message) => {
      const reqId = extractRequestId(m);
      if (reqId) {
        const confirmedId = this.confirmedIdByRequest.get(reqId);
        if (confirmedId && confirmedIds.has(confirmedId)) return;
      }
      const key = reqId ? "outbox:" + reqId : m.id;
      if (!byKey.has(key)) byKey.set(key, m);
    };
    for (const entry of this.localSends.values()) {
      if (entry.message.chatId === chatId) add(entry.message);
    }
    for (const m of this.filterActiveQueue(this.getQueued(chatId))) {
      add(m);
    }
    for (const entry of this.settlingSends.values()) {
      if (entry.message.chatId === chatId) add(entry.message);
    }
    const list = [...byKey.values()];
    return list.sort((a, b) => compareMessages(a, b, this.compareContext()));
  }

  /**
   * Pending previews for the sidebar across ALL chats (local + non-failed queued + settling).
   */
  sidebarPendingPreviews(
    isMainPreview: (chatId: string, message: Message) => boolean,
  ): Map<string, Message> {
    const previews = new Map<string, Message>();
    const consider = (m: Message) => {
      if (m.delivery === "failed") return;
      if (!isMainPreview(m.chatId, m)) return;
      const prev = previews.get(m.chatId);
      if (!prev || m.timestamp >= prev.timestamp) {
        previews.set(m.chatId, m);
      }
    };
    for (const list of this.queuedByChat.values()) {
      for (const m of this.filterActiveQueue(list)) consider(m);
    }
    for (const entry of this.settlingSends.values()) consider(entry.message);
    for (const entry of this.localSends.values()) consider(entry.message);
    return previews;
  }

  compareContext(): CompareContext {
    return {
      orderFor: (m: Message) => {
        const reqId = extractRequestId(m) || this.requestIdForConfirmed(m.id, m.chatId);
        if (!reqId) return undefined;
        return this.visualSnapshots.get(reqId)?.enqueuedOrder;
      },
      baselineIdsFor: (m: Message) => {
        const reqId = extractRequestId(m) || this.requestIdForConfirmed(m.id, m.chatId);
        if (!reqId) return undefined;
        return this.visualSnapshots.get(reqId)?.baselineIds;
      },
    };
  }

  private timelineMessage(row: Message): Message {
    const key = this.requestIdForConfirmed(row.id, row.chatId);
    const local = key && this.visualSnapshots.get(key)?.message;
    if (!local) return row;
    const message = { ...preserveVisualFields(row, local), timestamp: local.timestamp };
    if (local.id.startsWith("upload:") && !row.editedAt && row.kind !== "removed") {
      message.uploadKey = local.id;
      message.fileName ||= local.fileName;
      message.text = uploadCaption(row, local);
      const missingSize = Boolean(local.media?.size && !message.media?.size);
      const missingDims = Boolean(
        local.media?.width &&
          local.media?.height &&
          (!message.media?.width || !message.media?.height),
      );
      if (missingSize || missingDims) {
        message.media = {
          kind: row.kind,
          ...row.media,
          ...(missingSize ? { size: local.media!.size } : {}),
          ...(missingDims ? { width: local.media!.width, height: local.media!.height } : {}),
        };
      }
    }
    return message;
  }

  /**
   * Composes the final rendered timeline rows for a chat (or thread/topic subset),
   * guaranteeing zero duplicates, zero vanishing during transitions, stable ordering,
   * and preserved visual metadata.
   */
  composeTimeline(
    chatId: string,
    confirmedMessages: readonly Message[],
    filter?: (m: Message) => boolean,
    now = Date.now(),
  ): Message[] {
    const byId = new Map<string, Message>();
    const indexMap = new Map<Message, number>();
    let idx = 0;

    for (const raw of confirmedMessages) {
      const m = this.timelineMessage(raw);
      if (filter && !filter(m)) continue;
      const prev = byId.get(m.id);
      if (prev && prev.parent && !m.parent) {
        const merged: Message = {
          ...m,
          parent: prev.parent,
          ...(prev.replyQuote && !m.replyQuote ? { replyQuote: prev.replyQuote } : {}),
        };
        byId.set(m.id, merged);
        indexMap.set(merged, idx++);
      } else {
        byId.set(m.id, m);
        indexMap.set(m, idx++);
      }
    }

    // Protect recently confirmed outgoing messages from momentarily disappearing if a stale
    // history.reload() response arrives after confirmation.
    for (const [id, entry] of [...this.recentlyConfirmed]) {
      if (now - entry.confirmedAt > SETTLING_TTL_MS) {
        this.recentlyConfirmed.delete(id);
        continue;
      }
      if (entry.chatId !== chatId || byId.has(id)) continue;
      const m = this.timelineMessage(entry.message);
      if (filter && !filter(m)) continue;
      byId.set(id, m);
      indexMap.set(m, idx++);
    }

    const pending = this.displayedQueue(chatId, [...byId.values()]);
    for (const m of pending) {
      if (filter && !filter(m)) continue;
      if (!byId.has(m.id)) {
        byId.set(m.id, m);
        indexMap.set(m, idx++);
      }
    }

    const baseCtx = this.compareContext();
    return [...byId.values()].sort((a, b) =>
      compareMessages(a, b, {
        orderFor: baseCtx.orderFor,
        baselineIdsFor: baseCtx.baselineIdsFor,
        indexFor: (m) => indexMap.get(m),
      }),
    );
  }
}
