import { ApiRequestError, api, chatPath } from "../api";
import { uploadForm } from "../transfer";
import type { Message } from "../types";
import { normalizedComparableText, uploadCaption, type SendLifecycle } from "./send-lifecycle";

interface Upload {
  parts: Message[];
  baselineIds?: ReadonlySet<string>;
  form: FormData;
  release: (confirmed?: Message[]) => void;
  delivered: (rows: Message[]) => void;
  controller?: AbortController;
  remote?: boolean;
  sending?: boolean;
  cancelling?: boolean;
}

function readReceipt(payload: unknown, chatId: string): Message[] {
  const value = payload as { messages?: Message[] } | null;
  const rows = Array.isArray(value?.messages) ? value.messages : [payload as Message];
  if (!rows.length || rows.some((row) => !row?.id)) throw new Error("Missing upload confirmation");
  return rows.map((row) => ({ ...row, chatId }));
}

export class MediaUploads {
  private entries = new Map<string, Upload>();
  private recent = new Map<string, string>();

  get hasUploads() { return this.entries.size > 0; }

  owns(chat: string, id: string) {
    return this.entries.get(id)?.parts[0]?.chatId === chat || this.recent.get(id) === chat;
  }

  constructor(
    private sends: SendLifecycle,
    private queue: Map<string, Promise<void>>,
    private draw: () => void,
    private settled: () => void,
    private report: (error: unknown) => void,
    signal: AbortSignal,
  ) {
    signal.addEventListener("abort", () => {
      for (const entry of this.entries.values()) entry.controller?.abort();
      this.entries.clear();
      for (const preview of this.previews.values()) preview.release();
      this.previews.clear();
    }, { once: true });
  }

  // The provider URL remains authoritative for downloads and the viewer. Keep the
  // decoded local source only in the rendered timeline, until its last node leaves.
  private previews = new Map<string, { part: Message; release: () => void }>();

  retainPreview(url: string, part: Message, release: () => void) {
    this.previews.get(url)?.release();
    this.previews.set(url, { part, release });
  }

  releaseDetachedPreviews(root: HTMLElement) {
    if (!this.previews.size) return;
    const mounted = new Set(
      Array.from(root.querySelectorAll(".message [src^='blob:']"), (node) =>
        node.getAttribute("src"),
      ),
    );
    for (const [url, preview] of this.previews) {
      if (mounted.has(preview.part.attachment!)) continue;
      this.previews.delete(url);
      preview.release();
    }
  }

  expand(rows: Message[]) {
    if (!this.entries.size && !this.previews.size) return rows;
    // A provider echo can arrive before the POST receipt. Keep it in history,
    // but defer showing a possible duplicate until we know the actual IDs.
    const active = rows.flatMap((row) => {
      if (!row.id.startsWith("upload:") || !row.requestId) return [];
      const entry = this.entries.get(row.requestId);
      return entry?.controller ? [entry] : [];
    });
    return rows.flatMap((row) => {
      if (row.id.startsWith("upload:") && row.requestId)
        return this.entries.get(row.requestId)?.parts ?? row;
      if (
        row.mine &&
        row.attachment &&
        !row.linkPreview &&
        !row.editedAt &&
        !row.uploadKey &&
        active.some(
          (entry) =>
            entry.baselineIds &&
            !entry.baselineIds.has(row.id) &&
            entry.parts.some(
              (part) =>
                part.chatId === row.chatId &&
                row.timestamp >= Math.floor(part.timestamp / 1000) * 1000 &&
                (part.parent || "") === (row.parent || "") &&
                (part.kind === row.kind || (part.kind === "image" && row.kind === "photo")) &&
                normalizedComparableText(part.text) === normalizedComparableText(uploadCaption(row, part)),
            ),
        )
      )
        return [];
      const part = row.attachment && this.previews.get(row.attachment)?.part;
      if (!part || part.chatId !== row.chatId || row.editedAt || row.kind === "removed") return row;
      return {
        ...row,
        // An uploaded GIF may come back as a transcoded video. Its original
        // blob still needs the image renderer while this preview is mounted.
        kind: part.kind === "image" ? part.kind : row.kind,
        uploadPreview: part.attachment,
        fileName: row.fileName || part.fileName,
        media: {
          ...part.media,
          ...row.media,
          kind: row.kind,
          width: part.media?.width ?? row.media?.width,
          height: part.media?.height ?? row.media?.height,
        },
      };
    });
  }

  progress(id: string, fraction: number, sending: boolean) {
    const entry = this.entries.get(id);
    if (!entry?.controller) return false;
    entry.remote = true;
    entry.sending = sending;
    // Telegram reports (file index + file progress) / album size.
    const position = fraction * entry.parts.length;
    entry.parts = entry.parts.map((part, index) => ({
      ...part,
      uploadPercent: position < index ? undefined : Math.min(100, Math.floor((position - index) * 100)),
      uploadFinalizing: sending || entry.cancelling,
    }));
    return true;
  }

  enqueue(id: string, entry: Upload) {
    this.entries.set(id, entry);
    this.schedule(id, entry);
  }

  retry(id: string) {
    const entry = this.entries.get(id);
    if (entry?.parts[0]?.delivery === "failed") this.schedule(id, entry);
  }

  async cancel(id: string) {
    const entry = this.entries.get(id);
    if (!entry || entry.sending || entry.cancelling) return;
    if (!entry.controller) {
      this.remove(id, entry);
      this.draw();
      return;
    }
    entry.cancelling = true;
    try {
      const chat = entry.parts[0]!.chatId;
      const result = await api<{ cancelled: boolean }>(
        chatPath(chat, "/attachments/" + encodeURIComponent(id)), "DELETE",
      );
      if (this.entries.get(id) !== entry) return;
      if (result.cancelled || !entry.remote) {
        entry.controller?.abort();
        this.remove(id, entry);
      } else {
        entry.cancelling = false;
      }
    } catch (error) {
      entry.cancelling = false;
      this.report(error);
    }
    this.draw();
  }

  private remove(id: string, entry: Upload, confirmed?: Message[]) {
    this.entries.delete(id);
    this.sends.cancelLocal(id);
    entry.release(confirmed);
  }

  private schedule(id: string, entry: Upload) {
    const chat = entry.parts[0]!.chatId;
    entry.remote = entry.sending = entry.cancelling = false;
    entry.parts = entry.parts.map((part) => ({
      ...part, delivery: "sending", error: undefined, uploadPercent: undefined, uploadFinalizing: false,
    }));
    this.sends.enqueueLocal(id, entry.parts[0]!, {}, entry.baselineIds);
    const job = (this.queue.get(chat) ?? Promise.resolve()).then(async () => {
      if (!this.entries.has(id)) return;
      const controller = new AbortController();
      entry.controller = controller;
      const path = chatPath(chat, "/attachments");
      let rows: Message[];
      try {
        try {
          const payload = await uploadForm("/api/" + path, entry.form, controller.signal, () => {});
          rows = readReceipt(payload, chat);
        } catch (error) {
          if (controller.signal.aborted) return;
          if (error instanceof ApiRequestError && error.status >= 400 && error.status < 500) throw error;
          // The server may have committed the message before the browser lost the response.
          const receipt = await api<{ result: unknown }>(path + "/" + encodeURIComponent(id),
            "GET", undefined, controller.signal).catch(() => undefined);
          if (!receipt?.result) throw error;
          rows = readReceipt(receipt.result, chat);
        }
      } catch (error) {
        if (this.entries.get(id) !== entry || controller.signal.aborted) return;
        const reason = error instanceof Error ? error.message : "Upload failed";
        entry.parts = entry.parts.map((part) => ({ ...part, delivery: "failed", error: reason }));
        const local = this.sends.localSends.get(id);
        if (local) local.message = entry.parts[0]!;
        entry.controller = undefined;
        entry.sending = entry.cancelling = false;
        this.draw();
        return;
      }
      if (!this.entries.has(id)) return;
      this.sends.confirmUpload(id, entry.parts, rows);
      this.remove(id, entry, rows);
      this.recent.set(id, chat);
      if (this.recent.size > 100) this.recent.delete(this.recent.keys().next().value!);
      entry.delivered(rows);
      this.draw();
    }).catch(this.report);
    this.queue.set(chat, job);
    void job.then(() => {
      if (this.queue.get(chat) === job) this.queue.delete(chat);
      this.settled();
    });
  }
}
