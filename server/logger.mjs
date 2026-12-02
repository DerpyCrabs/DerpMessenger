import {
  closeSync,
  mkdirSync,
  openSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
};

const SENSITIVE_KEY_RE =
  /(?:pass(?:word)?|token|secret|api[-_]?key|authorization|cookie|session|(?:^|[-_])auth(?:[-_]|$)|base64|private[-_]?key|access[-_]?hash)/i;

const MAX_STRING_LEN = 500;
const MAX_DEPTH = 6;
const MAX_ARRAY_ITEMS = 25;

export function parseLogLevel(value, fallback = "debug") {
  const normalized = String(value ?? "").trim().toLowerCase();
  return normalized in LEVELS ? normalized : fallback;
}

export function serializeError(error) {
  if (!error) return undefined;
  if (typeof error === "string") return { message: truncate(error) };
  if (typeof error !== "object") return { message: String(error) };
  const out = {};
  if (typeof error.name === "string" && error.name) out.name = error.name;
  if (typeof error.message === "string" && error.message) out.message = truncate(error.message);
  if (error.code !== undefined) out.code = String(error.code);
  if (Number.isInteger(error.status)) out.status = error.status;
  if (Number.isFinite(error.retryAt)) out.retryAt = error.retryAt;
  if (error.cause && error.cause !== error) {
    const cause = serializeError(error.cause);
    if (cause && Object.keys(cause).length) out.cause = cause;
  }
  return out;
}

function truncate(str) {
  if (str.length <= MAX_STRING_LEN) return str;
  return str.slice(0, MAX_STRING_LEN) + `... [${str.length} chars]`;
}

export function sanitizeValue(value, depth = 0, seen = new WeakSet()) {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  if (type === "boolean" || type === "number") {
    return Number.isFinite(value) || type === "boolean" ? value : String(value);
  }
  if (type === "string") return truncate(value);
  if (type === "bigint") return value.toString();
  if (type !== "object") return String(value);
  if (value instanceof Error) return serializeError(value);
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return `[Binary ${value.byteLength} bytes]`;
  }
  if (depth >= MAX_DEPTH) return "[MaxDepth]";
  if (seen.has(value)) return "[Circular]";
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items = value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeValue(item, depth + 1, seen));
      if (value.length > MAX_ARRAY_ITEMS) items.push(`... [+${value.length - MAX_ARRAY_ITEMS} more]`);
      return items;
    }
    const result = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined) continue;
      if (SENSITIVE_KEY_RE.test(k)) {
        result[k] = "[REDACTED]";
      } else {
        result[k] = sanitizeValue(v, depth + 1, seen);
      }
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

export function noopLogger() {
  const noop = () => {};
  const logger = {
    level: "silent",
    filePath: null,
    log: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: noop,
    child: () => logger,
    close: noop,
  };
  return logger;
}

export function createLogger({
  directory,
  filename = "derpmessenger.log",
  level = parseLogLevel(process.env.DERP_LOG_LEVEL, "debug"),
  maxFileBytes = Number(process.env.DERP_LOG_MAX_BYTES ?? 10 * 1024 * 1024),
  maxFiles = Number(process.env.DERP_LOG_MAX_FILES ?? 10),
  mirrorStdout = false,
  now = () => new Date(),
} = {}) {
  const effectiveLevel = parseLogLevel(level, "debug");
  const minRank = LEVELS[effectiveLevel];
  const safeMaxBytes =
    Number.isSafeInteger(maxFileBytes) && maxFileBytes >= 1024 ? maxFileBytes : 10 * 1024 * 1024;
  const safeMaxFiles =
    Number.isSafeInteger(maxFiles) && maxFiles >= 0 ? Math.min(maxFiles, 100) : 10;

  let filePath = null;
  let fd = null;
  let currentBytes = 0;
  let fileDisabled = false;
  let closed = false;

  if (directory && effectiveLevel !== "silent") {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      filePath = join(directory, filename);
      openActiveFile();
    } catch {
      fileDisabled = true;
      filePath = null;
    }
  }

  function openActiveFile() {
    if (!filePath || closed) return;
    fd = openSync(filePath, "a", 0o600);
    try {
      currentBytes = statSync(filePath).size;
    } catch {
      currentBytes = 0;
    }
  }

  function rotateFiles() {
    if (!filePath || fileDisabled) return;
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
      fd = null;
    }
    try {
      if (safeMaxFiles === 0) {
        try {
          unlinkSync(filePath);
        } catch {}
      } else {
        const oldest = `${filePath}.${safeMaxFiles}`;
        try {
          unlinkSync(oldest);
        } catch {}
        for (let i = safeMaxFiles - 1; i >= 1; i--) {
          const from = `${filePath}.${i}`;
          const to = `${filePath}.${i + 1}`;
          try {
            renameSync(from, to);
          } catch {}
        }
        try {
          renameSync(filePath, `${filePath}.1`);
        } catch {}
      }
      currentBytes = 0;
      openActiveFile();
    } catch {
      fileDisabled = true;
      fd = null;
    }
  }

  function writeLine(lvl, line) {
    if (closed) return;
    if (mirrorStdout) {
      const stream = lvl === "error" || lvl === "warn" ? process.stderr : process.stdout;
      try {
        stream.write(line);
      } catch {}
    }
    if (filePath && !fileDisabled) {
      try {
        const byteLen = Buffer.byteLength(line, "utf8");
        if (fd === null) openActiveFile();
        if (currentBytes > 0 && currentBytes + byteLen > safeMaxBytes) {
          rotateFiles();
        }
        if (fd !== null && !fileDisabled) {
          writeSync(fd, line);
          currentBytes += byteLen;
        }
      } catch {
        // Attempt a single reopen on transient error, otherwise degrade silently.
        try {
          if (fd !== null) closeSync(fd);
        } catch {}
        fd = null;
        try {
          openActiveFile();
          if (fd !== null) {
            writeSync(fd, line);
            currentBytes += Buffer.byteLength(line, "utf8");
          }
        } catch {
          fileDisabled = true;
        }
      }
    }
  }

  function emit(lvl, area, event, fields) {
    if (closed) return;
    const rank = LEVELS[lvl] ?? LEVELS.info;
    if (rank < minRank) return;
    const record = {
      ts: now().toISOString(),
      level: lvl,
      area: area || "app",
      event: event || "log",
    };
    if (fields && typeof fields === "object") {
      const cleaned = sanitizeValue(fields);
      if (cleaned && typeof cleaned === "object") {
        for (const [k, v] of Object.entries(cleaned)) {
          if (v !== undefined && !(k in record)) record[k] = v;
        }
      }
    }
    let line;
    try {
      line = JSON.stringify(record) + "\n";
    } catch {
      line =
        JSON.stringify({
          ts: record.ts,
          level: lvl,
          area: record.area,
          event: record.event,
          serializationError: true,
        }) + "\n";
    }
    writeLine(lvl, line);
  }

  function makeScoped(defaultArea, baseFields) {
    const merge = (fields) =>
      baseFields ? (fields ? { ...baseFields, ...fields } : baseFields) : fields;
    return {
      level: effectiveLevel,
      filePath,
      maxFileBytes: safeMaxBytes,
      maxFiles: safeMaxFiles,
      log(lvl, area, event, fields) {
        if (defaultArea) {
          emit(lvl, defaultArea, area, merge(event));
        } else {
          emit(lvl, area, event, merge(fields));
        }
      },
      debug(a, b, c) {
        if (defaultArea) emit("debug", defaultArea, a, merge(b));
        else emit("debug", a, b, merge(c));
      },
      info(a, b, c) {
        if (defaultArea) emit("info", defaultArea, a, merge(b));
        else emit("info", a, b, merge(c));
      },
      warn(a, b, c) {
        if (defaultArea) emit("warn", defaultArea, a, merge(b));
        else emit("warn", a, b, merge(c));
      },
      error(a, b, c) {
        if (defaultArea) emit("error", defaultArea, a, merge(b));
        else emit("error", a, b, merge(c));
      },
      child(area, extraFields) {
        return makeScoped(
          area || defaultArea,
          extraFields ? { ...(baseFields ?? {}), ...extraFields } : baseFields,
        );
      },
      close() {
        if (closed) return;
        closed = true;
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {}
          fd = null;
        }
      },
    };
  }

  return makeScoped(null, null);
}
