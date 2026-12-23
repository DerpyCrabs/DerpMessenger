import { mentions, validateMentionRanges } from "./message-body.mjs";
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { Effect, Schema } from "effect";

const strict = { onExcessProperty: "error" };
const ids = Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))).check(Schema.isMaxLength(2000));
const rules = (types) => Schema.Struct({ types: Schema.Array(Schema.Literals(types)), chats: ids });
export const notificationMode = Schema.Literals(["all", "mentions", "none"]);
export const aiTriageMode = Schema.Literals(["off", "on", "override"]);
export const aiTriageBackend = Schema.Literals(["llm", "mcp", "both"]);
export const notificationUrgency = Schema.Literals(["low", "normal", "critical"]);

const timeHHMM = Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/));
const dayOfWeek = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 6 }));

export const notificationWindowSchema = Schema.Struct({
  days: Schema.Array(dayOfWeek).check(Schema.isMinLength(1), Schema.isMaxLength(7)),
  start: timeHHMM,
  end: timeHHMM,
});

export const notificationScheduleSchema = Schema.Struct({
  enabled: Schema.Boolean,
  kind: Schema.Literals(["quiet_hours", "active_hours"]),
  timezone: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100))),
  windows: Schema.Array(notificationWindowSchema).check(Schema.isMaxLength(14)),
  allowExceptionsDuringQuiet: Schema.optionalKey(Schema.Boolean),
});

export const notificationExceptionsSchema = Schema.Struct({
  directMentions: Schema.optionalKey(Schema.Boolean),
  broadcastMentions: Schema.optionalKey(Schema.Boolean),
  threadRepliesParticipating: Schema.optionalKey(Schema.Boolean),
  repliesToMe: Schema.optionalKey(Schema.Boolean),
  keywords: Schema.optionalKey(
    Schema.Array(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(80))).check(
      Schema.isMaxLength(32),
    ),
  ),
});

export const notificationPolicySchema = Schema.Struct({
  mode: Schema.optionalKey(Schema.NullOr(notificationMode)),
  muted: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  muteUntil: Schema.optionalKey(Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))),
  sound: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  showPreviews: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  urgency: Schema.optionalKey(Schema.NullOr(notificationUrgency)),
  exceptions: Schema.optionalKey(Schema.NullOr(notificationExceptionsSchema)),
  schedule: Schema.optionalKey(Schema.NullOr(notificationScheduleSchema)),
  aiTriage: Schema.optionalKey(Schema.NullOr(aiTriageMode)),
  aiPrompt: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2000)))),
});

export const aiTriageConfigSchema = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  mode: Schema.optionalKey(aiTriageMode),
  backend: Schema.optionalKey(aiTriageBackend),
  endpoint: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  model: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(128))),
  apiKey: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  prompt: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4000))),
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 500, maximum: 30000 }))),
  contextMessages: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 30 }))),
});

export const folderInput = Schema.Struct({
  name: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120)),
  include: rules(["Contacts", "Non-contacts", "Groups", "Channels", "Bots"]),
  exclude: rules(["Muted", "Read", "Archived"]),
  notifications: Schema.optionalKey(Schema.NullOr(notificationPolicySchema)),
});
export const settingsPatch = Schema.Struct({
  density: Schema.optionalKey(Schema.Literals(["compact", "comfortable"])),
  theme: Schema.optionalKey(Schema.Literals(["light", "dark"])),
  notifications: Schema.optionalKey(notificationMode),
  sound: Schema.optionalKey(Schema.Boolean),
  showPreviews: Schema.optionalKey(Schema.Boolean),
  notificationExceptions: Schema.optionalKey(Schema.NullOr(notificationExceptionsSchema)),
  notificationSchedule: Schema.optionalKey(Schema.NullOr(notificationScheduleSchema)),
  aiTriage: Schema.optionalKey(Schema.NullOr(aiTriageConfigSchema)),
});
export const chatPatch = Schema.Struct({
  archived: Schema.optionalKey(Schema.Boolean),
  muted: Schema.optionalKey(Schema.Boolean),
  muteUntil: Schema.optionalKey(Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)))),
  notifications: Schema.optionalKey(Schema.NullOr(notificationMode)),
  showPreviews: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  sound: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
  urgency: Schema.optionalKey(Schema.NullOr(notificationUrgency)),
  notificationExceptions: Schema.optionalKey(Schema.NullOr(notificationExceptionsSchema)),
  notificationSchedule: Schema.optionalKey(Schema.NullOr(notificationScheduleSchema)),
  aiTriage: Schema.optionalKey(Schema.NullOr(aiTriageMode)),
  aiPrompt: Schema.optionalKey(Schema.NullOr(Schema.String.check(Schema.isMaxLength(2000)))),
});
export const folderMembershipPatch = Schema.Struct({
  addInclude: Schema.optionalKey(ids),
  removeInclude: Schema.optionalKey(ids),
  addExclude: Schema.optionalKey(ids),
  removeExclude: Schema.optionalKey(ids),
});
export const decodeChatPatch = Schema.decodeUnknownSync(chatPatch, strict);
export const decodeFolderMembershipPatch = Schema.decodeUnknownSync(folderMembershipPatch, strict);
const decodeSettings = Schema.decodeUnknownSync(settingsPatch, strict);
const decodeFolder = Schema.decodeUnknownSync(folderInput, strict);
export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const AUTH_ERROR_RE =
  /\b(AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|USER_DEACTIVATED_BAN|AUTH_KEY_INVALID)\b|Telegram login required/i;
export function isAuthError(error) {
  if (!error) return false;
  const msg = String(error.message || "");
  const detailsMsg = typeof error.details?.errorMessage === "string" ? error.details.errorMessage : "";
  if (msg.includes("SESSION_PASSWORD_NEEDED") || detailsMsg.includes("SESSION_PASSWORD_NEEDED"))
    return false;
  if (error.status === 401 || error.code === 401 || error.code === "401") return true;
  return AUTH_ERROR_RE.test(msg) || AUTH_ERROR_RE.test(detailsMsg);
}
export function accountKey(provider, instance, userId) {
  return (
    provider +
    "-" +
    createHash("sha256")
      .update(JSON.stringify([instance, userId]))
      .digest("hex")
      .slice(0, 32)
  );
}
export const publicChatId = (account, peer) => account + ":" + peer;
export function splitChatId(value) {
  const index = value.indexOf(":");
  if (index < 1 || index === value.length - 1) throw new ApiError(400, "Invalid chat ID");
  return [value.slice(0, index), value.slice(index + 1)];
}
export function createStore(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = join(directory, "workspace.sqlite");
  const db = new DatabaseSync(path);
  chmodSync(path, 0o600);
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS accounts (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, name TEXT NOT NULL, url TEXT, session TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS folders (id TEXT PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS settings (id INTEGER PRIMARY KEY CHECK (id=1), data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS provider_cache (
      account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, scope TEXT NOT NULL,
      page TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(account,scope,page));
    CREATE TABLE IF NOT EXISTS outbox (
      sequence INTEGER PRIMARY KEY, account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      chat TEXT NOT NULL, request TEXT NOT NULL, body TEXT NOT NULL, created INTEGER NOT NULL,
      error TEXT, UNIQUE(chat,request));
    CREATE TABLE IF NOT EXISTS send_requests (
      account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE, chat TEXT NOT NULL,
      request TEXT NOT NULL, fingerprint TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending', message TEXT, updated INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(chat,request));
    CREATE TABLE IF NOT EXISTS drafts (
      account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      chat TEXT NOT NULL, thread TEXT NOT NULL, editing TEXT NOT NULL, text TEXT NOT NULL,
      mentions TEXT NOT NULL DEFAULT '[]',
      PRIMARY KEY(chat,thread,editing));
    CREATE TABLE IF NOT EXISTS chat_preferences (id TEXT PRIMARY KEY, account TEXT REFERENCES accounts(id) ON DELETE CASCADE, data TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS participated_threads (
      account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      chat TEXT NOT NULL, thread TEXT NOT NULL, updated INTEGER NOT NULL,
      PRIMARY KEY(chat,thread));
    CREATE TABLE IF NOT EXISTS notification_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      chat_id TEXT NOT NULL,
      message_id TEXT,
      chat_name TEXT,
      author TEXT,
      preview TEXT,
      action TEXT NOT NULL,
      reason TEXT NOT NULL,
      source TEXT,
      ai_reason TEXT);
    CREATE TABLE IF NOT EXISTS asset_cache (
      account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      key TEXT NOT NULL,
      status INTEGER NOT NULL,
      content_type TEXT NOT NULL,
      data BLOB,
      expires_at INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY(account, key));
    CREATE TABLE IF NOT EXISTS kv_cache (
      account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      scope TEXT NOT NULL,
      key TEXT NOT NULL,
      data TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY(account, scope, key));
    CREATE TABLE IF NOT EXISTS rocket_dm_reads (
      account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      chat TEXT PRIMARY KEY, message_id TEXT NOT NULL, stamp INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS rocket_message_reads (
      account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      chat TEXT NOT NULL, message_id TEXT NOT NULL, PRIMARY KEY(chat, message_id)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS seen_messages (
      account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      chat TEXT NOT NULL,
      message_id TEXT NOT NULL,
      data TEXT NOT NULL,
      updated INTEGER NOT NULL,
      PRIMARY KEY(chat, message_id));
    CREATE INDEX IF NOT EXISTS idx_seen_messages_account_updated
      ON seen_messages(account, updated DESC);
    CREATE TABLE IF NOT EXISTS deleted_messages (
      account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      chat TEXT NOT NULL,
      message_id TEXT NOT NULL,
      parent TEXT,
      topic_id TEXT,
      timestamp INTEGER NOT NULL,
      deleted_at INTEGER NOT NULL,
      data TEXT NOT NULL,
      PRIMARY KEY(chat, message_id));
    CREATE INDEX IF NOT EXISTS idx_deleted_messages_chat_ts
      ON deleted_messages(chat, timestamp DESC);
    CREATE TABLE IF NOT EXISTS voice_transcriptions (
      account TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      chat TEXT NOT NULL,
      message_id TEXT NOT NULL,
      text TEXT NOT NULL,
      language TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      created INTEGER NOT NULL,
      PRIMARY KEY(chat, message_id));
  `);
  for (const suffix of ["-wal", "-shm"]) {
    try {
      chmodSync(path + suffix, 0o600);
    } catch {
      // File may not exist until the first write transaction.
    }
  }
  let txDepth = 0;
  function transaction(fn) {
    const nested = txDepth > 0;
    const savepoint = nested ? "sp_" + txDepth : "";
    db.exec(nested ? "SAVEPOINT " + savepoint : "BEGIN IMMEDIATE");
    txDepth++;
    try {
      const result = fn();
      txDepth--;
      db.exec(nested ? "RELEASE SAVEPOINT " + savepoint : "COMMIT");
      return result;
    } catch (error) {
      txDepth--;
      db.exec(nested ? "ROLLBACK TO SAVEPOINT " + savepoint + "; RELEASE SAVEPOINT " + savepoint : "ROLLBACK");
      throw error;
    }
  }
  transaction(() => {
    if (!db.prepare("PRAGMA table_info(drafts)").all().some(column => column.name === "mentions"))
      db.exec("ALTER TABLE drafts ADD COLUMN mentions TEXT NOT NULL DEFAULT '[]'");
    const sendCols = new Set(db.prepare("PRAGMA table_info(send_requests)").all().map(column => column.name));
    if (!sendCols.has("status"))
      db.exec("ALTER TABLE send_requests ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'");
    if (!sendCols.has("message"))
      db.exec("ALTER TABLE send_requests ADD COLUMN message TEXT");
    if (!sendCols.has("updated"))
      db.exec("ALTER TABLE send_requests ADD COLUMN updated INTEGER NOT NULL DEFAULT 0");
  });
  const find = (table, id) => db.prepare("SELECT data FROM " + table + " WHERE id=?").get(id);
  const parse = (row) => (row ? JSON.parse(row.data) : undefined);
  const rawSettings = () => ({ density: "comfortable", theme: "dark", ...parse(find("settings", 1)) });
  const sanitizeSettings = (value) => {
    if (!value?.aiTriage || typeof value.aiTriage !== "object") return value;
    const { apiKey, ...rest } = value.aiTriage;
    return {
      ...value,
      aiTriage: {
        ...rest,
        apiKeySet: Boolean(apiKey),
      },
    };
  };
  const settings = () => sanitizeSettings(rawSettings());
  // Keep receipts independent of the evictable history and deleted-message caches.
  const dmRead = db.prepare("SELECT message_id AS id, stamp AS timestamp FROM rocket_dm_reads WHERE chat=?");
  const advance = db.prepare(`INSERT INTO rocket_dm_reads VALUES (?,?,?,?)
    ON CONFLICT(chat) DO UPDATE SET message_id=excluded.message_id, stamp=excluded.stamp
    WHERE excluded.stamp > rocket_dm_reads.stamp`);
  const rememberRead = db.prepare("INSERT OR IGNORE INTO rocket_message_reads VALUES (?,?,?)");
  const wasRead = db.prepare("SELECT 1 FROM rocket_message_reads WHERE chat=? AND message_id=?");
  const confirmed = (m) => m?.id && !m.delivery && m.kind !== "removed" && m.raw?.t !== "rm" &&
    !/^(outbox|upload):/.test(m.id);
  const observeReceipt = (account, chat, m, direct) => {
    if (!confirmed(m)) return;
    const read = m.mine && m.raw?.unread !== true;
    if (read) rememberRead.run(account, chat, String(m.id));
    // Only a main-timeline receipt or a peer reply can advance the DM boundary.
    if (direct && (!m.parent || m.raw?.tshow) && (read || m.mine === false) && m.timestamp > 0)
      advance.run(account, chat, String(m.id), m.timestamp);
  };
  const applyRead = (chat, m, through) => {
    if (!m?.mine || m.raw?.unread !== true || !confirmed(m)) return m;
    const earlier = through && (through.id === m.id || (m.timestamp > 0 && m.timestamp < through.timestamp));
    if (!earlier && !wasRead.get(chat, String(m.id))) return m;
    return { ...m, raw: { ...m.raw, unread: false } };
  };
  return {
    rememberRocketRooms(account, rooms) {
      transaction(() => {
        for (const room of rooms)
          observeReceipt(account, publicChatId(account, room.id), room.lastMessage, room.type === "Direct message");
      });
    },
    rocketRooms(account, rooms) {
      return rooms.map((room) => {
        const chat = publicChatId(account, room.id);
        const through = room.type === "Direct message" && dmRead.get(chat);
        const resolved = applyRead(chat, room.lastMessage, through);
        if (!through && resolved === room.lastMessage) return room;
        return { ...room, lastMessage: resolved, ...(through ? { rocketReadThrough: { ...through } } : {}) };
      });
    },
    rocketMessages(account, chat, messages, direct = false) {
      return transaction(() => {
        for (const m of messages) observeReceipt(account, chat, m, direct);
        const through = dmRead.get(chat);
        return messages.map((m) => applyRead(chat, m, through));
      });
    },
    accounts: () =>
      db
        .prepare("SELECT id,source,name,url FROM accounts ORDER BY rowid")
        .all()
        .map((a) => ({ ...a })),
    account(id) {
      const row = db.prepare("SELECT * FROM accounts WHERE id=?").get(id);
      if (!row) throw new ApiError(404, "Account not found");
      return { ...row, session: JSON.parse(row.session) };
    },
    saveAccount(a) {
      db.prepare(`INSERT INTO accounts (id,source,name,url,session) VALUES (?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, url=excluded.url, session=excluded.session`).run(
        a.id,
        a.source,
        a.name,
        a.url ?? null,
        JSON.stringify(a.session),
      );
    },
    removeAccount(id) {
      transaction(() => {
        this.account(id);
        for (const folder of this.folders()) {
          for (const field of ["include", "exclude"])
            folder[field].chats = folder[field].chats.filter((chat) => !chat.startsWith(id + ":"));
          db.prepare("UPDATE folders SET data=? WHERE id=?").run(JSON.stringify(folder), folder.id);
        }
        db.prepare("DELETE FROM accounts WHERE id=?").run(id);
      });
    },
    folders: () => db.prepare("SELECT data FROM folders ORDER BY rowid").all().map(parse),
    saveFolder(input, id) {
      return transaction(() => {
        const previous = id ? parse(find("folders", id)) : undefined;
        if (id && !previous) throw new ApiError(404, "Folder not found");
        const { id: _ignored, ...prior } = previous ?? {};
        const data = decodeFolder({ ...prior, ...input });
        for (const rule of [data.include, data.exclude]) rule.chats = [...new Set(rule.chats)];
        const cleaned = { ...data };
        if (cleaned.notifications === null) delete cleaned.notifications;
        const folder = { id: id ?? randomUUID(), ...cleaned };
        db.prepare(
          "INSERT INTO folders VALUES (?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        ).run(folder.id, JSON.stringify(folder));
        return folder;
      });
    },
    removeFolder(id) {
      if (!db.prepare("DELETE FROM folders WHERE id=?").run(id).changes)
        throw new ApiError(404, "Folder not found");
    },
    modifyFolderMembership(id, input) {
      return transaction(() => {
        const current = parse(find("folders", id));
        if (!current) throw new ApiError(404, "Folder not found");
        const patch = decodeFolderMembershipPatch(input);
        const includeSet = new Set(current.include.chats);
        const excludeSet = new Set(current.exclude.chats);
        for (const chat of patch.addInclude ?? []) {
          includeSet.add(chat);
          excludeSet.delete(chat);
        }
        for (const chat of patch.removeInclude ?? []) includeSet.delete(chat);
        for (const chat of patch.addExclude ?? []) {
          excludeSet.add(chat);
          includeSet.delete(chat);
        }
        for (const chat of patch.removeExclude ?? []) excludeSet.delete(chat);
        const { id: _ignored, ...rest } = current;
        const validated = decodeFolder({
          ...rest,
          include: { ...current.include, chats: [...includeSet] },
          exclude: { ...current.exclude, chats: [...excludeSet] },
        });
        const folder = { id, ...validated };
        db.prepare("UPDATE folders SET data=? WHERE id=?").run(JSON.stringify(folder), id);
        return folder;
      });
    },
    settings,
    rawSettings,
    updateSettings(input) {
      return transaction(() => {
        const current = rawSettings();
        const decoded = decodeSettings(input);
        const next = { ...current, ...decoded };
        for (const key of ["notificationExceptions", "notificationSchedule", "aiTriage"]) {
          if (decoded[key] === null) delete next[key];
        }
        if (decoded.aiTriage && typeof decoded.aiTriage === "object") {
          const prevAi = current.aiTriage && typeof current.aiTriage === "object" ? current.aiTriage : {};
          const mergedAi = { ...prevAi, ...decoded.aiTriage };
          if (decoded.aiTriage.apiKey === "") delete mergedAi.apiKey;
          else if (decoded.aiTriage.apiKey === undefined && prevAi.apiKey) mergedAi.apiKey = prevAi.apiKey;
          next.aiTriage = mergedAi;
        }
        db.prepare(
          "INSERT INTO settings VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        ).run(JSON.stringify(next));
        return sanitizeSettings(next);
      });
    },
    cached(account, scope, page = "") {
      const row = db
        .prepare("SELECT data FROM provider_cache WHERE account=? AND scope=? AND page=?")
        .get(account, scope, page);
      return parse(row);
    },
    cache(account, scope, page, value) {
      transaction(() => {
        db.prepare("INSERT OR REPLACE INTO provider_cache VALUES(?,?,?,?)").run(
          account,
          scope,
          page,
          JSON.stringify(value),
        );
        if (scope !== "rooms")
          db.prepare(`DELETE FROM provider_cache WHERE rowid IN (
          SELECT rowid FROM provider_cache WHERE account=? AND scope=? ORDER BY rowid DESC LIMIT -1 OFFSET 32)`).run(
            account,
            scope,
          );
      });
    },
    dropCache(account, scope) {
      if (scope === undefined)
        db.prepare("DELETE FROM provider_cache WHERE account=?").run(account);
      else db.prepare("DELETE FROM provider_cache WHERE account=? AND scope=?").run(account, scope);
    },
    cachedAsset(account, key, now = Date.now(), { allowStale = false } = {}) {
      const row = db
        .prepare(
          "SELECT status, content_type, data, expires_at FROM asset_cache WHERE account=? AND key=?",
        )
        .get(account, key);
      if (!row) return undefined;
      const stale = row.expires_at <= now;
      if (stale && !(allowStale && row.status === 200 && row.data)) return undefined;
      return {
        status: row.status,
        contentType: row.content_type,
        data: row.data ? Buffer.from(row.data) : null,
        stale,
      };
    },
    cacheAsset(
      account,
      key,
      { status = 200, contentType = "", data = null, ttlMs = 86_400_000 },
      now = Date.now(),
    ) {
      transaction(() => {
        db.prepare(
          "INSERT OR REPLACE INTO asset_cache(account,key,status,content_type,data,expires_at,updated) VALUES(?,?,?,?,?,?,?)",
        ).run(account, key, status, contentType, data, now + ttlMs, now);
        db.prepare(
          "DELETE FROM asset_cache WHERE rowid IN (SELECT rowid FROM asset_cache WHERE account=? ORDER BY updated DESC LIMIT -1 OFFSET 2000)",
        ).run(account);
      });
    },
    cachedValue(account, scope, key, now = Date.now()) {
      const row = db
        .prepare(
          "SELECT data, expires_at FROM kv_cache WHERE account=? AND scope=? AND key=?",
        )
        .get(account, scope, key);
      if (!row || row.expires_at <= now) return undefined;
      return JSON.parse(row.data);
    },
    cacheValue(account, scope, key, value, ttlMs = 300_000, now = Date.now()) {
      transaction(() => {
        db.prepare(
          "INSERT OR REPLACE INTO kv_cache(account,scope,key,data,expires_at,updated) VALUES(?,?,?,?,?,?)",
        ).run(account, scope, key, JSON.stringify(value), now + ttlMs, now);
        db.prepare(
          "DELETE FROM kv_cache WHERE rowid IN (SELECT rowid FROM kv_cache WHERE account=? AND scope=? ORDER BY updated DESC LIMIT -1 OFFSET 500)",
        ).run(account, scope);
      });
    },
    dropCachedValues(account, scope) {
      if (scope === undefined) db.prepare("DELETE FROM kv_cache WHERE account=?").run(account);
      else db.prepare("DELETE FROM kv_cache WHERE account=? AND scope=?").run(account, scope);
    },
    reserveSend(chat, body) {
      const fingerprint = createHash("sha256").update(JSON.stringify([body.text, body.threadId ?? null, ...(body.mentions?.length ? [body.mentions] : [])])).digest("hex");
      const now = Date.now();
      const inserted = db.prepare(
        "INSERT INTO send_requests(account,chat,request,fingerprint,status,updated) VALUES(?,?,?,?,'pending',?) ON CONFLICT(chat,request) DO NOTHING",
      ).run(splitChatId(chat)[0], chat, body.id, fingerprint, now);
      if (inserted.changes) return { alreadyDelivered: false };
      const existing = db.prepare("SELECT fingerprint,status,message FROM send_requests WHERE chat=? AND request=?")
        .get(chat, body.id);
      if (existing.fingerprint !== fingerprint)
        throw new ApiError(409, "Retry ID already belongs to a different message");
      if (existing.status === "delivered") {
        return {
          alreadyDelivered: true,
          message: existing.message ? JSON.parse(existing.message) : undefined,
        };
      }
      return { alreadyDelivered: false };
    },
    uploadReceipt(chat, uploadId) {
      const row = db.prepare("SELECT message FROM send_requests WHERE chat=? AND request=? AND status='delivered'")
        .get(chat, "upload:" + uploadId);
      return row?.message ? JSON.parse(row.message) : null;
    },
    completeSend(chat, request, message) {
      const account = splitChatId(chat)[0];
      transaction(() => {
        db.prepare("UPDATE send_requests SET status='delivered', message=?, updated=? WHERE chat=? AND request=?")
          .run(JSON.stringify(message ?? null), Date.now(), chat, request);
        db.prepare(`DELETE FROM send_requests WHERE rowid IN (
          SELECT rowid FROM send_requests WHERE account=? AND status='delivered'
          ORDER BY updated DESC, rowid DESC LIMIT -1 OFFSET 2000)`).run(account);
      });
    },
    enqueue(chat, body) {
      const account = splitChatId(chat)[0];
      this.account(account);
      return transaction(() => {
        const reservation = this.reserveSend(chat, body);
        if (reservation.alreadyDelivered) {
          return {
            alreadyDelivered: true,
            message: reservation.message,
            account,
            chat,
            request: body.id,
            body,
            created: Date.now(),
          };
        }
        const data = JSON.stringify(body);
        const existing = db
          .prepare("SELECT * FROM outbox WHERE chat=? AND request=?")
          .get(chat, body.id);
        if (existing && existing.body !== data)
          throw new ApiError(409, "Retry ID already belongs to a different message");
        if (existing) return { ...existing, body };
        const row = db.prepare(
          "INSERT INTO outbox(account,chat,request,body,created) VALUES(?,?,?,?,?) RETURNING *",
        ).get(account, chat, body.id, data, Date.now());
        return { ...row, body };
      });
    },
    nextQueued(chat) {
      const row = db.prepare("SELECT * FROM outbox WHERE chat=? AND error IS NULL ORDER BY sequence LIMIT 1").get(chat);
      return row && { ...row, body: JSON.parse(row.body) };
    },
    queuedChats() {
      return db.prepare("SELECT DISTINCT chat FROM outbox WHERE error IS NULL").all().map(row => row.chat);
    },
    outbox(chat) {
      const rows = chat
        ? db.prepare("SELECT * FROM outbox WHERE chat=? ORDER BY sequence").all(chat)
        : db.prepare("SELECT * FROM outbox ORDER BY sequence").all();
      return rows.map((r) => ({ ...r, body: JSON.parse(r.body) }));
    },
    failQueued(row, error) {
      db.prepare("UPDATE outbox SET error=? WHERE sequence=? AND chat=? AND request=?")
        .run(error, row.sequence, row.chat, row.request);
    },
    retryQueued(chat, request) {
      return db
        .prepare("UPDATE outbox SET error=NULL WHERE chat=? AND request=?")
        .run(chat, request).changes;
    },
    retryAuthFailed(accountId) {
      const rows = db
        .prepare("SELECT DISTINCT chat FROM outbox WHERE account=? AND error=?")
        .all(accountId, "Sign in again");
      if (!rows.length) return [];
      db.prepare("UPDATE outbox SET error=NULL WHERE account=? AND error=?").run(
        accountId,
        "Sign in again",
      );
      return rows.map((row) => row.chat);
    },
    clearQueued(chat, request) {
      return db.prepare("DELETE FROM outbox WHERE chat=? AND request=?").run(chat, request).changes;
    },
    drafts(chat) {
      this.account(splitChatId(chat)[0]);
      return db
        .prepare("SELECT thread,editing,text,mentions FROM drafts WHERE chat=? ORDER BY rowid")
        .all(chat).map(({mentions, ...row})=>({...row,mentions:JSON.parse(mentions)}));
    },
    saveDraft(chat, input) {
      const account = splitChatId(chat)[0];
      this.account(account);
      const key = Schema.String.check(Schema.isMaxLength(1024)).pipe(Schema.withDecodingDefault(Effect.succeed("")));
      const draft = Schema.Struct({ thread: key, editing: key, text: Schema.String.check(Schema.isMaxLength(65536)), mentions }).check(validateMentionRanges);
      const { thread, editing, text, mentions:entities } = Schema.decodeUnknownSync(draft, strict)(input);
      if (!text)
        db.prepare("DELETE FROM drafts WHERE chat=? AND thread=? AND editing=?").run(
          chat,
          thread,
          editing,
        );
      else
        db.prepare(
          "INSERT INTO drafts(account,chat,thread,editing,text,mentions) VALUES(?,?,?,?,?,?) ON CONFLICT(chat,thread,editing) DO UPDATE SET text=excluded.text, mentions=excluded.mentions",
        ).run(account, chat, thread, editing, text, JSON.stringify(entities ?? []));
    },
    chatPrefsForAccount(account) {
      return new Map(db.prepare("SELECT id,data FROM chat_preferences WHERE account=?").all(account).map(row=>[row.id,parse(row)]));
    },
    chatPrefs(id) {
      return parse(find("chat_preferences", id)) ?? {};
    },
    updateChat(id, patch,clear=[]) {
      return transaction(() => {
        const [account] = splitChatId(id);
        this.account(account);
        const decoded = decodeChatPatch(patch);
        const next = { ...this.chatPrefs(id), ...decoded };
        for (const [key, value] of Object.entries(decoded)) {
          if (
            value === null &&
            [
              "notifications",
              "showPreviews",
              "muteUntil",
              "sound",
              "urgency",
              "notificationExceptions",
              "notificationSchedule",
              "aiTriage",
              "aiPrompt",
            ].includes(key)
          ) {
            delete next[key];
          }
        }
        for(const key of clear)delete next[key];
        db.prepare(
          "INSERT INTO chat_preferences VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
        ).run(id, account, JSON.stringify(next));
        return next;
      });
    },
    markThreadParticipated(account, chat, thread) {
      if (!account || !chat || !thread) return;
      this.markThreadsParticipated(account, chat, [thread]);
    },
    markThreadsParticipated(account, chat, threadIds) {
      if (!account || !chat || !threadIds) return;
      const unique = [];
      const seen = new Set();
      for (const thread of threadIds) {
        if (thread === undefined || thread === null || thread === "") continue;
        const normalized = String(thread);
        if (!normalized || seen.has(normalized)) continue;
        seen.add(normalized);
        unique.push(normalized);
      }
      if (!unique.length) return;
      transaction(() => {
        const now = Date.now();
        const insert = db.prepare(
          "INSERT INTO participated_threads(account,chat,thread,updated) VALUES(?,?,?,?) ON CONFLICT(chat,thread) DO UPDATE SET updated=excluded.updated",
        );
        for (const thread of unique) {
          insert.run(account, chat, thread, now);
        }
        db.prepare(
          "DELETE FROM participated_threads WHERE rowid IN (SELECT rowid FROM participated_threads WHERE account=? ORDER BY updated DESC LIMIT -1 OFFSET 5000)",
        ).run(account);
      });
    },
    isThreadParticipated(chat, thread) {
      if (!chat || !thread) return false;
      return Boolean(
        db
          .prepare("SELECT 1 FROM participated_threads WHERE chat=? AND thread=?")
          .get(chat, String(thread)),
      );
    },
    logNotification(entry) {
      transaction(() => {
        db.prepare(
          "INSERT INTO notification_log(ts,chat_id,message_id,chat_name,author,preview,action,reason,source,ai_reason) VALUES(?,?,?,?,?,?,?,?,?,?)",
        ).run(
          entry.ts ?? Date.now(),
          entry.chatId ?? "",
          entry.messageId ?? null,
          entry.chatName ?? null,
          entry.author ?? null,
          entry.preview ?? null,
          entry.action ?? "suppress",
          entry.reason ?? "",
          entry.source ?? null,
          entry.aiReason ?? null,
        );
        db.prepare(
          "DELETE FROM notification_log WHERE id NOT IN (SELECT id FROM notification_log ORDER BY id DESC LIMIT 250)",
        ).run();
      });
    },
    notificationLog({ limit = 50, chatId } = {}) {
      const capped = Math.max(1, Math.min(250, Number(limit) || 50));
      const rows = chatId
        ? db
            .prepare("SELECT * FROM notification_log WHERE chat_id=? ORDER BY id DESC LIMIT ?")
            .all(chatId, capped)
        : db.prepare("SELECT * FROM notification_log ORDER BY id DESC LIMIT ?").all(capped);
      return rows.map((r) => ({
        id: r.id,
        ts: r.ts,
        chatId: r.chat_id,
        ...(r.message_id ? { messageId: r.message_id } : {}),
        ...(r.chat_name ? { chatName: r.chat_name } : {}),
        ...(r.author ? { author: r.author } : {}),
        ...(r.preview ? { preview: r.preview } : {}),
        action: r.action,
        reason: r.reason,
        ...(r.source ? { source: r.source } : {}),
        ...(r.ai_reason ? { aiReason: r.ai_reason } : {}),
      }));
    },
    rememberMessages(account, chat, messages) {
      if (!account || !chat || !Array.isArray(messages) || !messages.length) return;
      const valid = [];
      for (const m of messages) {
        if (!m || !m.id || m.delivery || m.kind === "removed" || m.raw?.t === "rm") continue;
        valid.push(m);
      }
      if (!valid.length) return;
      transaction(() => {
        const now = Date.now();
        const stmt = db.prepare(
          `INSERT INTO seen_messages(account,chat,message_id,data,updated) VALUES(?,?,?,?,?)
           ON CONFLICT(chat,message_id) DO UPDATE SET data=excluded.data, updated=excluded.updated`,
        );
        for (const m of valid) {
          stmt.run(account, chat, String(m.id), JSON.stringify({ ...m, chatId: chat }), now);
        }
        const total = db
          .prepare("SELECT COUNT(*) AS n FROM seen_messages WHERE account=?")
          .get(account)?.n ?? 0;
        if (total > 5500) {
          db.prepare(
            "DELETE FROM seen_messages WHERE rowid IN (SELECT rowid FROM seen_messages WHERE account=? ORDER BY updated DESC LIMIT -1 OFFSET 5000)",
          ).run(account);
        }
      });
    },
    seenMessage(chat, messageId) {
      if (!chat || !messageId) return undefined;
      const row = db
        .prepare("SELECT data FROM seen_messages WHERE chat=? AND message_id=?")
        .get(chat, String(messageId));
      return row ? JSON.parse(row.data) : undefined;
    },
    seenMessagesByIds(account, messageIds) {
      if (!account || !Array.isArray(messageIds) || !messageIds.length) return [];
      const ids = [...new Set(messageIds.map((id) => String(id)).filter(Boolean))];
      if (!ids.length) return [];
      const rows = db
        .prepare(
          `SELECT chat, message_id, data FROM seen_messages WHERE account=? AND message_id IN (${ids.map(() => "?").join(",")})`,
        )
        .all(account, ...ids);
      return rows.map((row) => ({
        chat: row.chat,
        messageId: row.message_id,
        data: JSON.parse(row.data),
      }));
    },
    saveDeletedMessage(account, chat, original, deletedAt = Date.now()) {
      if (!account || !chat || !original?.id) return undefined;
      if (original.kind === "removed" || original.raw?.t === "rm") return undefined;
      const mid = String(original.id);
      const existing = db
        .prepare("SELECT * FROM deleted_messages WHERE chat=? AND message_id=?")
        .get(chat, mid);
      if (existing) {
        return {
          messageId: existing.message_id,
          parent: existing.parent ?? undefined,
          topicId: existing.topic_id ?? undefined,
          timestamp: existing.timestamp,
          deletedAt: existing.deleted_at,
          data: JSON.parse(existing.data),
        };
      }
      const clean = { ...original, chatId: chat };
      delete clean.deletedContent;
      delete clean.deletedAt;
      const parent = clean.parent ? String(clean.parent) : null;
      const topicId = clean.topicId ? String(clean.topicId) : null;
      const timestamp = Number(clean.timestamp) || deletedAt;
      transaction(() => {
        db.prepare(
          `INSERT OR IGNORE INTO deleted_messages(account,chat,message_id,parent,topic_id,timestamp,deleted_at,data)
           VALUES(?,?,?,?,?,?,?,?)`,
        ).run(account, chat, mid, parent, topicId, timestamp, deletedAt, JSON.stringify(clean));
        const total = db
          .prepare("SELECT COUNT(*) AS n FROM deleted_messages WHERE account=?")
          .get(account)?.n ?? 0;
        if (total > 2200) {
          db.prepare(
            "DELETE FROM deleted_messages WHERE rowid IN (SELECT rowid FROM deleted_messages WHERE account=? ORDER BY deleted_at DESC LIMIT -1 OFFSET 2000)",
          ).run(account);
        }
      });
      return {
        messageId: mid,
        ...(parent ? { parent } : {}),
        ...(topicId ? { topicId } : {}),
        timestamp,
        deletedAt,
        data: clean,
      };
    },
    deletedMessage(chat, messageId) {
      if (!chat || !messageId) return undefined;
      const row = db
        .prepare("SELECT * FROM deleted_messages WHERE chat=? AND message_id=?")
        .get(chat, String(messageId));
      if (!row) return undefined;
      return {
        messageId: row.message_id,
        ...(row.parent ? { parent: row.parent } : {}),
        ...(row.topic_id ? { topicId: row.topic_id } : {}),
        timestamp: row.timestamp,
        deletedAt: row.deleted_at,
        data: JSON.parse(row.data),
      };
    },
    deletedMessages(chat, { minTs, maxTs, parent, topicId, ids, limit = 100 } = {}) {
      if (!chat) return [];
      const clauses = ["chat=?"];
      const params = [chat];
      if (Array.isArray(ids) && ids.length) {
        clauses.push(`message_id IN (${ids.map(() => "?").join(",")})`);
        for (const id of ids) params.push(String(id));
      } else {
        if (parent !== undefined) {
          clauses.push("parent=?");
          params.push(String(parent));
        }
        if (topicId !== undefined) {
          clauses.push("topic_id=?");
          params.push(String(topicId));
        }
        if (typeof minTs === "number" && Number.isFinite(minTs)) {
          clauses.push("timestamp>=?");
          params.push(minTs);
        }
        if (typeof maxTs === "number" && Number.isFinite(maxTs)) {
          clauses.push("timestamp<=?");
          params.push(maxTs);
        }
      }
      const capped = Math.max(1, Math.min(500, Number(limit) || 100));
      params.push(capped);
      const rows = db
        .prepare(
          `SELECT * FROM deleted_messages WHERE ${clauses.join(" AND ")} ORDER BY timestamp DESC LIMIT ?`,
        )
        .all(...params);
      return rows
        .map((row) => ({
          messageId: row.message_id,
          ...(row.parent ? { parent: row.parent } : {}),
          ...(row.topic_id ? { topicId: row.topic_id } : {}),
          timestamp: row.timestamp,
          deletedAt: row.deleted_at,
          data: JSON.parse(row.data),
        }))
        .reverse();
    },
    getTranscription(chat, messageId) {
      if (!chat || !messageId) return null;
      const row = db
        .prepare(
          "SELECT text, language, model, created FROM voice_transcriptions WHERE chat=? AND message_id=?",
        )
        .get(chat, String(messageId));
      if (!row) return null;
      return {
        text: row.text,
        language: row.language || "",
        model: row.model || "",
        created: row.created,
      };
    },
    getTranscriptions(chat, messageIds) {
      const map = new Map();
      if (!chat || !Array.isArray(messageIds) || !messageIds.length) return map;
      const ids = [...new Set(messageIds.map((id) => String(id)).filter(Boolean))];
      if (!ids.length) return map;
      const rows = db
        .prepare(
          `SELECT message_id, text, language, model, created FROM voice_transcriptions WHERE chat=? AND message_id IN (${ids.map(() => "?").join(",")})`,
        )
        .all(chat, ...ids);
      for (const row of rows) {
        map.set(row.message_id, {
          text: row.text,
          language: row.language || "",
          model: row.model || "",
          created: row.created,
        });
      }
      return map;
    },
    saveTranscription(chat, messageId, { text, language = "", model = "" }) {
      const [account] = splitChatId(chat);
      const created = Date.now();
      db.prepare(
        `INSERT INTO voice_transcriptions(account, chat, message_id, text, language, model, created)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(chat, message_id) DO UPDATE SET
           text=excluded.text,
           language=excluded.language,
           model=excluded.model,
           created=excluded.created`,
      ).run(account, chat, String(messageId), String(text ?? ""), String(language ?? ""), String(model ?? ""), created);
      return {
        text: String(text ?? ""),
        language: String(language ?? ""),
        model: String(model ?? ""),
        created,
      };
    },
    deleteTranscription(chat, messageId) {
      if (!chat || !messageId) return;
      db.prepare("DELETE FROM voice_transcriptions WHERE chat=? AND message_id=?").run(
        chat,
        String(messageId),
      );
    },
    close: () => db.close(),
  };
}
