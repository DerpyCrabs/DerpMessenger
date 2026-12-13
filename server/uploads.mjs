import { Schema } from "effect";
import * as MultipartParser from "effect/http/MultipartParser";
import { openAsBlob } from "node:fs";
import { mkdtemp, open, rm } from "node:fs/promises";
import { win32, join } from "node:path";
import { tmpdir } from "node:os";
import { encodedMentions, validateMentionRanges } from "./message-body.mjs";
import { ApiError } from "./store.mjs";

const FALLBACK_MEDIA_TYPES = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".3gp": "video/3gpp",
  ".ogv": "video/ogg",
};

function normalizeUploadType(contentType, fileName) {
  const clean = typeof contentType === "string" ? contentType.trim() : "";
  if (clean && clean.toLowerCase() !== "application/octet-stream") return clean;
  const match = /\.[a-z0-9]+$/i.exec(fileName);
  return (match && FALLBACK_MEDIA_TYPES[match[0].toLowerCase()]) || clean;
}

const decodeOptions = Schema.decodeUnknownSync(Schema.Struct({
  text: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(65536))),
  threadId: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(1024))),
  quoteMessageId: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(256))),
  mediaKind: Schema.optionalKey(Schema.Literals(["voice", "round-video", "file", "media"])),
  mentions: encodedMentions,
  uploadId: Schema.optionalKey(Schema.NonEmptyString.check(Schema.isMaxLength(128))),
}).check(validateMentionRanges), { onExcessProperty: "error" });

export async function withUpload(req, send, maxBytes = 64 * 1024 * 1024) {
  if (Number(req.headers["content-length"]) > maxBytes)
    throw new ApiError(413, "Attachment too large");
  if (!req.headers["content-type"]?.startsWith("multipart/form-data;"))
    throw new ApiError(415, "Expected multipart form");

  const directory = await mkdtemp(join(tmpdir(), "derpmessenger-upload-"));
  const values = Object.create(null);
  const files = [];
  let fieldCount = 0;
  // Flush each parser input before requesting another network chunk.
  let writes = [];
  const parserOptions = {
    headers: req.headers,
    maxTotalSize: maxBytes,
    maxParts: 16,
    maxFieldSize: 262144,
    onField(info, bytes) {
      if (++fieldCount > 6) throw new ApiError(413, "Too many attachment parts");
      if (info.name in values) throw new ApiError(400, "Invalid attachment fields");
      values[info.name] = MultipartParser.decodeField(info, bytes);
    },
    onFile(info) {
      if (files.length === 10) throw new ApiError(413, "Too many attachment parts");
      if (info.name !== "file" || !info.filename) throw new ApiError(400, "Expected a named file");
      const path = join(directory, String(files.length));
      const name = win32.basename(info.filename);
      const file = { path, name, type: normalizeUploadType(info.contentType, name), handle: undefined };
      files.push(file);
      writes.push(async () => { file.handle = await open(path, "wx", 0o600); });
      return chunk => {
        if (chunk !== null) writes.push(() => file.handle.writeFile(chunk));
        else writes.push(() => file.handle.close());
      };
    },
    onDone() {},
    onError(error) {
      if (error.limit === "MaxTotalSize") throw new ApiError(413, "Attachment too large");
      if (error.limit === "MaxParts") throw new ApiError(413, "Too many attachment parts");
      throw new ApiError(400, "Invalid multipart form");
    },
  };
  async function flush() {
    for (const write of writes) await write();
    writes = [];
  }
  try {
    const parser = MultipartParser.make(parserOptions);
    try {
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        parser.write(chunk);
        await flush();
      }
      parser.end();
      await flush();
    } catch (error) {
      if (req.aborted) throw new ApiError(400, "Upload interrupted");
      throw error;
    }
    if (!files.length) throw new ApiError(400, "Missing file");
    const options = decodeOptions(values);
    const opened = await Promise.all(files.map(async ({ path, name, type }) =>
      new File([await openAsBlob(path, { type })], name, { type })));
    return await send(opened, options);
  } finally {
    req.resume();
    await Promise.allSettled(files.map(file => file.handle?.close()));
    await rm(directory, { recursive: true, force: true });
  }
}
