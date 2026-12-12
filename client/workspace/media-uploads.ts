import { ApiRequestError, api, chatPath } from "../api";
import { uploadForm } from "../transfer";
import type { Message } from "../types";
import type { SendLifecycle } from "./send-lifecycle";

interface Upload {
  parts: Message[];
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
    }, { once: true });
  }

  expand(rows: Message[]) {
    return this.entries.size
      ? rows.flatMap((row) => row.id.startsWith("upload:") && row.requestId
          ? this.entries.get(row.requestId)?.parts ?? row : row)
      : rows;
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
    this.sends.enqueueLocal(id, entry.parts[0]!, {});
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
