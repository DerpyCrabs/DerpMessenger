import { createHash } from "node:crypto";

// A retry must identify the same ordered set of bytes, not just matching filenames.
async function fingerprint(action, args) {
  const files = action === "upload" ? [args[0]] : args[0];
  const parts = [];
  for (const file of files) {
    const hash = createHash("sha256");
    for await (const chunk of file.stream()) hash.update(chunk);
    parts.push([file.name, file.type, hash.digest("hex")]);
  }
  return JSON.stringify([action, parts, ...args.slice(1, -1)]);
}

export function createUploadDelivery(store) {
  const pending = new Map();
  const keyFor = (chat, id) => JSON.stringify([chat, id]);
  return {
    cancel(chat, id) {
      const current = pending.get(keyFor(chat, id));
      if (!current || current.sending) return false;
      current.controller.abort();
      return true;
    },
    async run(chat, action, args, uploadId, send) {
      const key = keyFor(chat, uploadId);
      // ':' cannot occur in a text send request ID.
      const id = "upload:" + uploadId;
      const previous = pending.get(key);
      if (previous) {
        const text = await fingerprint(action, args);
        await previous.reservation;
        store.reserveSend(chat, { id, text });
        return { replay: true, value: (await previous.result).value };
      }
      const controller = new AbortController();
      const reservation = fingerprint(action, args).then((text) => store.reserveSend(chat, { id, text }));
      const entry = { controller, sending: false, reservation };
      const files = action === "upload" ? [args[0]] : args[0];
      const randomIds = files.map((_, index) =>
        createHash("sha256").update(JSON.stringify([chat, id, index])).digest().readBigInt64LE().toString(),
      );
      entry.result = reservation.then(async (reserved) => {
        if (reserved.alreadyDelivered) return { replay: true, value: reserved.message };
        controller.signal.throwIfAborted();
        const value = await send({
          randomIds,
          signal: controller.signal,
          sending: () => { entry.sending = true; },
        });
        store.completeSend(chat, id, value);
        return { replay: false, value };
      });
      pending.set(key, entry);
      try {
        return await entry.result;
      } finally {
        pending.delete(key);
      }
    },
  };
}
