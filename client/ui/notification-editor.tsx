import { list } from "effectweb";
import { icon, button } from "./controls";
import type {
  AiTriageBackend,
  AiTriageConfig,
  AiTriageMode,
  NotificationExceptions,
  NotificationLogEntry,
  NotificationMode,
  NotificationPolicy,
  NotificationSchedule,
} from "../types";

const WEEKDAYS: readonly [number, string][] = [
  [1, "Mo"],
  [2, "Tu"],
  [3, "We"],
  [4, "Th"],
  [5, "Fr"],
  [6, "Sa"],
  [0, "Su"],
];

export function summarizePolicy(policy?: NotificationPolicy | null): string {
  if (!policy) return "Inherit";
  const parts: string[] = [];
  if (policy.muteUntil && policy.muteUntil > Date.now()) {
    parts.push("Snoozed");
  } else if (policy.muted === true) {
    parts.push("Muted");
  } else if (policy.muted === false) {
    parts.push("Unmuted");
  }
  if (policy.mode) {
    parts.push(policy.mode === "all" ? "All" : policy.mode === "mentions" ? "Mentions" : "Off");
  }
  const ex = policy.exceptions;
  if (ex) {
    const allowed: string[] = [];
    if (ex.directMentions) allowed.push("@me");
    if (ex.threadRepliesParticipating) allowed.push("threads");
    if (ex.repliesToMe) allowed.push("replies");
    if (ex.broadcastMentions) allowed.push("@all");
    if (allowed.length) parts.push("+" + allowed.join("/"));
  }
  if (policy.schedule?.enabled) {
    parts.push(policy.schedule.kind === "active_hours" ? "Work hours" : "Quiet hours");
  }
  if (policy.aiTriage && policy.aiTriage !== "off") {
    parts.push("AI:" + policy.aiTriage);
  }
  return parts.length ? parts.join(" · ") : "Inherit";
}

export function summarizeGlobalRules(
  exceptions?: NotificationExceptions,
  schedule?: NotificationSchedule,
  aiTriage?: AiTriageConfig,
): string {
  const parts: string[] = [];
  if (schedule?.enabled && schedule.windows.length) {
    const w = schedule.windows[0]!;
    parts.push((schedule.kind === "active_hours" ? "Active " : "Quiet ") + `${w.start}–${w.end}`);
  }
  const ex: string[] = [];
  if (exceptions?.directMentions) ex.push("@me");
  if (exceptions?.threadRepliesParticipating) ex.push("threads");
  if (exceptions?.repliesToMe) ex.push("replies");
  if (ex.length) parts.push("+" + ex.join("/"));
  if (aiTriage?.enabled) {
    parts.push("AI " + (aiTriage.mode || "on"));
  }
  return parts.length ? parts.join(" · ") : "Default";
}

export function parseKeywordsList(raw: string): string[] {
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 32);
}

export function toggleExceptionField(
  current: NotificationExceptions | null | undefined,
  field: keyof NotificationExceptions,
): NotificationExceptions {
  const next: NotificationExceptions = { ...(current ?? {}) };
  if (field === "keywords") return next;
  next[field] = !next[field];
  return next;
}

export function applySchedulePreset(
  current: NotificationSchedule | null | undefined,
  preset: string,
): NotificationSchedule {
  const tz = current?.timezone;
  const allowEx = current?.allowExceptionsDuringQuiet ?? true;
  if (preset === "workdays") {
    return {
      enabled: true,
      kind: "active_hours",
      ...(tz ? { timezone: tz } : {}),
      windows: [{ days: [1, 2, 3, 4, 5], start: "09:00", end: "19:00" }],
      allowExceptionsDuringQuiet: allowEx,
    };
  }
  if (preset === "weekends") {
    return {
      enabled: true,
      kind: "quiet_hours",
      ...(tz ? { timezone: tz } : {}),
      windows: [{ days: [0, 6], start: "00:00", end: "00:00" }],
      allowExceptionsDuringQuiet: allowEx,
    };
  }
  return {
    enabled: true,
    kind: "quiet_hours",
    ...(tz ? { timezone: tz } : {}),
    windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: "22:00", end: "09:00" }],
    allowExceptionsDuringQuiet: allowEx,
  };
}

export function updateScheduleMode(
  current: NotificationSchedule | null | undefined,
  mode: string,
): NotificationSchedule | null {
  if (mode === "inherit") return null;
  const baseWindow = current?.windows?.[0] ?? {
    days: [0, 1, 2, 3, 4, 5, 6],
    start: mode === "active_hours" ? "09:00" : "22:00",
    end: mode === "active_hours" ? "19:00" : "09:00",
  };
  if (mode === "off") {
    return {
      enabled: false,
      kind: current?.kind ?? "quiet_hours",
      windows: [baseWindow],
      allowExceptionsDuringQuiet: current?.allowExceptionsDuringQuiet ?? true,
    };
  }
  return {
    enabled: true,
    kind: mode === "active_hours" ? "active_hours" : "quiet_hours",
    ...(current?.timezone ? { timezone: current.timezone } : {}),
    windows: [baseWindow],
    allowExceptionsDuringQuiet: current?.allowExceptionsDuringQuiet ?? true,
  };
}

export function toggleScheduleDay(
  current: NotificationSchedule | null | undefined,
  day: number,
): NotificationSchedule {
  const base = current ?? applySchedulePreset(null, "night");
  const win = base.windows?.[0] ?? { days: [0, 1, 2, 3, 4, 5, 6], start: "22:00", end: "09:00" };
  const has = win.days.includes(day);
  const nextDays = has ? win.days.filter((d) => d !== day) : [...win.days, day];
  return {
    ...base,
    enabled: true,
    windows: [{ ...win, days: nextDays.length ? nextDays : [day] }],
  };
}

export function updateScheduleTime(
  current: NotificationSchedule | null | undefined,
  edge: "start" | "end",
  value: string,
): NotificationSchedule | null {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) return null;
  const base = current ?? applySchedulePreset(null, "night");
  const win = base.windows?.[0] ?? { days: [0, 1, 2, 3, 4, 5, 6], start: "22:00", end: "09:00" };
  return {
    ...base,
    enabled: true,
    windows: [{ ...win, [edge]: value }],
  };
}

export interface PolicyEditorOptions {
  readonly scope: "global" | "folder" | "chat";
  readonly prefix: string;
  readonly layout?: "stack" | "columns";
  readonly summaryText?: string;
  readonly mode?: NotificationMode | null;
  readonly muted?: boolean | null;
  readonly muteUntil?: number | null;
  readonly sound?: boolean | null;
  readonly showPreviews?: boolean | null;
  readonly exceptions?: NotificationExceptions | null;
  readonly schedule?: NotificationSchedule | null;
  readonly aiTriageMode?: AiTriageMode | null;
  readonly aiPrompt?: string | null;
  readonly aiConfig?: AiTriageConfig | null;
  readonly showBaseControls?: boolean;
  readonly logEntries?: readonly NotificationLogEntry[];
}

function toggleSwitch(label: string, sub: string, checked: boolean, action: string, value: string) {
  return (
    <button
      type="button"
      class="inspector-row notif-check-row"
      role="switch"
      aria-checked={String(checked)}
      data-action={action}
      data-value={value}
    >
      <span class="notif-check-copy">
        <span class="row-label">{label}</span>
        {sub && <small class="notif-check-sub">{sub}</small>}
      </span>
      <span class="switch-track" />
    </button>
  );
}

export function renderNotificationEditor(opts: PolicyEditorOptions) {
  const { scope, prefix } = opts;
  const ex = opts.exceptions ?? {};
  const sched = opts.schedule ?? null;
  const firstWindow = sched?.windows?.[0] ?? {
    days: [0, 1, 2, 3, 4, 5, 6],
    start: "22:00",
    end: "09:00",
  };
  const schedMode = !sched
    ? scope === "global"
      ? "off"
      : "inherit"
    : sched.enabled
      ? sched.kind
      : "off";
  const aiMode =
    opts.aiTriageMode ??
    (scope === "global"
      ? opts.aiConfig?.enabled
        ? opts.aiConfig.mode || "on"
        : "off"
      : "inherit");
  const backend: AiTriageBackend = opts.aiConfig?.backend || "both";
  const act = (suffix: string) => `${prefix}-${suffix}`;

  const deliveryGroup = opts.showBaseControls && (
    <div class="inspector-group">
      <div class="inspector-group-title">Delivery</div>
      <div class="inspector-card">
        <div class="notif-row">
          <span class="notif-label">Mode</span>
          <div class="notif-segmented" role="group">
            {list(
              (scope === "global"
                ? [
                    ["all", "All"],
                    ["mentions", "Mentions"],
                    ["none", "Off"],
                  ]
                : [
                    ["", "Inherit"],
                    ["all", "All"],
                    ["mentions", "Mentions"],
                    ["none", "Off"],
                  ]) as ReadonlyArray<readonly [string, string]>,
              ([id]) => String(id),
              ([v, label]) => (
                <button
                  type="button"
                  class={
                    (opts.mode ?? (scope === "global" ? "all" : "")) === v
                      ? "notif-pill active"
                      : "notif-pill"
                  }
                  data-action={act("mode")}
                  data-value={v}
                >
                  {label}
                </button>
              ),
            )}
          </div>
        </div>
        {scope !== "global" && (
          <div class="notif-row">
            <span class="notif-label">Mute</span>
            <div class="notif-segmented" role="group">
              {list(
                [
                  ["inherit", "Inherit"],
                  ["unmute", "Unmute"],
                  ["1h", "1h"],
                  ["8h", "8h"],
                  ["always", "Always"],
                ] as const,
                ([id]) => String(id),
                ([v, label]) => {
                  const isActive =
                    (v === "inherit" && opts.muted == null && !opts.muteUntil) ||
                    (v === "unmute" && opts.muted === false && !opts.muteUntil) ||
                    (v === "always" && opts.muted === true && !opts.muteUntil) ||
                    ((v === "1h" || v === "8h") &&
                      Boolean(opts.muteUntil && opts.muteUntil > Date.now()));
                  return (
                    <button
                      type="button"
                      class={isActive ? "notif-pill active" : "notif-pill"}
                      data-action={act("mute")}
                      data-value={v}
                    >
                      {label}
                    </button>
                  );
                },
              )}
            </div>
          </div>
        )}
        <div class="notif-row">
          <span class="notif-label">Sound</span>
          <div class="notif-segmented" role="group">
            {list(
              (scope === "global"
                ? [
                    ["on", "On"],
                    ["off", "Off"],
                  ]
                : [
                    ["", "Inherit"],
                    ["on", "On"],
                    ["off", "Off"],
                  ]) as ReadonlyArray<readonly [string, string]>,
              ([id]) => String(id),
              ([v, label]) => {
                const cur =
                  scope === "global"
                    ? opts.sound === false
                      ? "off"
                      : "on"
                    : opts.sound === true
                      ? "on"
                      : opts.sound === false
                        ? "off"
                        : "";
                return (
                  <button
                    type="button"
                    class={cur === v ? "notif-pill active" : "notif-pill"}
                    data-action={act("sound")}
                    data-value={v}
                  >
                    {label}
                  </button>
                );
              },
            )}
          </div>
        </div>
        <div class="notif-row">
          <span class="notif-label">Previews</span>
          <div class="notif-segmented" role="group">
            {list(
              (scope === "global"
                ? [
                    ["on", "Show"],
                    ["off", "Hide"],
                  ]
                : [
                    ["", "Inherit"],
                    ["on", "Show"],
                    ["off", "Hide"],
                  ]) as ReadonlyArray<readonly [string, string]>,
              ([id]) => String(id),
              ([v, label]) => {
                const cur =
                  scope === "global"
                    ? opts.showPreviews === false
                      ? "off"
                      : "on"
                    : opts.showPreviews === true
                      ? "on"
                      : opts.showPreviews === false
                        ? "off"
                        : "";
                return (
                  <button
                    type="button"
                    class={cur === v ? "notif-pill active" : "notif-pill"}
                    data-action={act("previews")}
                    data-value={v}
                  >
                    {label}
                  </button>
                );
              },
            )}
          </div>
        </div>
      </div>
    </div>
  );

  const exceptionsGroup = (
    <div class="inspector-group">
      <div class="inspector-group-title">{"Exceptions (even when muted)"}</div>
      <div class="inspector-card">
        {toggleSwitch(
          "Direct @mentions",
          "Personal mentions of you (excludes @all / @here)",
          Boolean(ex.directMentions),
          act("ex-toggle"),
          "directMentions",
        )}
        {toggleSwitch(
          "My threads",
          "Replies in threads you started or participated in",
          Boolean(ex.threadRepliesParticipating),
          act("ex-toggle"),
          "threadRepliesParticipating",
        )}
        {toggleSwitch(
          "Replies to me",
          "Direct replies to your messages",
          Boolean(ex.repliesToMe),
          act("ex-toggle"),
          "repliesToMe",
        )}
        {toggleSwitch(
          "@all / @here mentions",
          "Allow channel-wide broadcast mentions",
          ex.broadcastMentions === true,
          act("ex-toggle"),
          "broadcastMentions",
        )}
        <div class="notif-field-row">
          <label class="notif-field-label">{"Keywords (comma-separated)"}</label>
          <input
            type="text"
            class="notif-input"
            name={act("keywords")}
            placeholder="prod, incident, deploy"
            value={(ex.keywords ?? []).join(", ")}
          />
        </div>
      </div>
    </div>
  );

  const scheduleGroup = (
    <div class="inspector-group">
      <div class="inspector-group-title">Schedule</div>
      <div class="inspector-card">
        <div class="notif-row">
          <span class="notif-label">Mode</span>
          <div class="notif-segmented" role="group">
            {list(
              (scope === "global"
                ? [
                    ["off", "Always"],
                    ["quiet_hours", "Quiet hours"],
                    ["active_hours", "Work hours"],
                  ]
                : [
                    ["inherit", "Inherit"],
                    ["off", "Always"],
                    ["quiet_hours", "Quiet"],
                    ["active_hours", "Active"],
                  ]) as ReadonlyArray<readonly [string, string]>,
              ([id]) => String(id),
              ([v, label]) => (
                <button
                  type="button"
                  class={schedMode === v ? "notif-pill active" : "notif-pill"}
                  data-action={act("sched-mode")}
                  data-value={v}
                >
                  {label}
                </button>
              ),
            )}
          </div>
        </div>
        {sched?.enabled && (
          <div class="notif-schedule-body">
            <div class="notif-presets">
              {button("Night 22–09", act("sched-preset"), "night", "notif-chip")}
              {button("Workdays 09–19", act("sched-preset"), "workdays", "notif-chip")}
              {button("Weekends quiet", act("sched-preset"), "weekends", "notif-chip")}
            </div>
            <div class="notif-days" role="group" aria-label="Days of week">
              {list(
                WEEKDAYS,
                ([id]) => String(id),
                ([day, label]) => (
                  <button
                    type="button"
                    class={firstWindow.days.includes(day) ? "notif-day active" : "notif-day"}
                    aria-pressed={String(firstWindow.days.includes(day))}
                    data-action={act("sched-day")}
                    data-value={String(day)}
                  >
                    {label}
                  </button>
                ),
              )}
            </div>
            <div class="notif-time-range">
              <label>
                <span>From</span>
                <input
                  type="time"
                  class="notif-time-input"
                  name={act("sched-start")}
                  value={firstWindow.start}
                />
              </label>
              <label>
                <span>To</span>
                <input
                  type="time"
                  class="notif-time-input"
                  name={act("sched-end")}
                  value={firstWindow.end}
                />
              </label>
            </div>
            {toggleSwitch(
              "Allow exceptions during quiet time",
              "Direct @mentions and my threads can still notify",
              Boolean(sched.allowExceptionsDuringQuiet),
              act("sched-allow-ex"),
              "1",
            )}
          </div>
        )}
      </div>
    </div>
  );

  const aiGroup = (
    <div class="inspector-group">
      <div class="inspector-group-title">AI notification triage</div>
      <div class="inspector-card">
        <div class="notif-row">
          <span class="notif-label">AI gate</span>
          <div class="notif-segmented" role="group">
            {list(
              (scope === "global"
                ? [
                    ["off", "Off"],
                    ["on", "Filter"],
                    ["override", "Override"],
                  ]
                : [
                    ["inherit", "Inherit"],
                    ["off", "Off"],
                    ["on", "Filter"],
                    ["override", "Override"],
                  ]) as ReadonlyArray<readonly [string, string]>,
              ([id]) => String(id),
              ([v, label]) => (
                <button
                  type="button"
                  class={aiMode === v ? "notif-pill active" : "notif-pill"}
                  data-action={act("ai-mode")}
                  data-value={v}
                >
                  {label}
                </button>
              ),
            )}
          </div>
        </div>
        {scope === "global" && aiMode !== "off" && (
          <div class="notif-ai-fields">
            <div class="notif-row">
              <span class="notif-label">Backend</span>
              <div class="notif-segmented" role="group">
                {list(
                  [
                    ["both", "LLM + MCP"],
                    ["mcp", "MCP only"],
                    ["llm", "LLM only"],
                  ] as const,
                  ([id]) => String(id),
                  ([v, label]) => (
                    <button
                      type="button"
                      class={backend === v ? "notif-pill active" : "notif-pill"}
                      data-action={act("ai-backend")}
                      data-value={v}
                    >
                      {label}
                    </button>
                  ),
                )}
              </div>
            </div>
            {(backend === "llm" || backend === "both") && (
              <div class="notif-field-row">
                <label class="notif-field-label">
                  {"LLM API URL (OpenAI-compatible / Ollama)"}
                </label>
                <input
                  type="url"
                  class="notif-input"
                  name={act("ai-endpoint")}
                  placeholder="http://127.0.0.1:11434/v1"
                  value={opts.aiConfig?.endpoint || ""}
                />
              </div>
            )}
            {(backend === "llm" || backend === "both") && (
              <div class="notif-field-row">
                <label class="notif-field-label">Model</label>
                <input
                  type="text"
                  class="notif-input"
                  name={act("ai-model")}
                  placeholder="gpt-4o-mini / qwen2.5:7b"
                  value={opts.aiConfig?.model || ""}
                />
              </div>
            )}
            {(backend === "llm" || backend === "both") && (
              <div class="notif-field-row">
                <label class="notif-field-label">{"API key (optional for Ollama)"}</label>
                <input
                  type="password"
                  class="notif-input"
                  name={act("ai-key")}
                  placeholder={opts.aiConfig?.apiKeySet ? "Saved (leave blank to keep)" : "sk-..."}
                  value=""
                />
              </div>
            )}
            <div class="notif-field-row">
              <label class="notif-field-label">{"Timeout (ms)"}</label>
              <input
                type="number"
                class="notif-input"
                name={act("ai-timeout")}
                min="500"
                max="30000"
                step="500"
                value={String(opts.aiConfig?.timeoutMs ?? 5000)}
              />
            </div>
          </div>
        )}
        {aiMode !== "off" && (
          <div class="notif-field-row">
            <label class="notif-field-label">
              {scope === "global"
                ? "AI triage prompt (instructions for deciding show/suppress)"
                : "AI prompt override for this " + scope}
            </label>
            <textarea
              class="notif-textarea"
              rows={3}
              name={act("ai-prompt")}
              placeholder="e.g. Notify me if production is down, someone invites me to a call, or asks me a direct question."
            >
              {scope === "global" ? opts.aiConfig?.prompt || "" : opts.aiPrompt || ""}
            </textarea>
          </div>
        )}
      </div>
    </div>
  );

  const logGroup = scope === "global" && (
    <div class="inspector-group">
      <div class="inspector-group-title notif-log-head">
        <span>Recent notification log</span>
        <div class="notif-log-actions">
          {button("Test", act("test-send"), "", "notif-chip")}
          {button("Refresh", act("log-refresh"), "", "notif-chip")}
        </div>
      </div>
      <div class="inspector-card notif-log-list">
        {!opts.logEntries?.length ? (
          <p class="notif-log-empty">No notification decisions recorded yet.</p>
        ) : (
          list(
            opts.logEntries.slice(0, 20),
            (entry) => entry.id,
            (entry) => (
              <div class="notif-log-item">
                <div class="notif-log-top">
                  <span
                    class={"notif-log-badge " + (entry.action === "show" ? "shown" : "suppressed")}
                  >
                    {entry.action === "show" ? "Shown" : "Muted"}
                  </span>
                  <strong class="notif-log-chat">{entry.chatName || entry.chatId}</strong>
                  <time class="notif-log-time">
                    {new Date(entry.ts).toLocaleTimeString(undefined, {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </time>
                </div>
                {(entry.author || entry.preview) && (
                  <p class="notif-log-preview">
                    {[entry.author, entry.preview].filter(Boolean).join(": ")}
                  </p>
                )}
                <small class="notif-log-reason">
                  {entry.aiReason ? `${entry.reason} — ${entry.aiReason}` : entry.reason}
                </small>
              </div>
            ),
          )
        )}
      </div>
    </div>
  );

  const banner = opts.summaryText && (
    <div class="notif-effective-banner">
      {icon("info")}
      <span>{opts.summaryText}</span>
    </div>
  );

  if (opts.layout === "columns") {
    return (
      <div class="notif-editor notif-editor-columns">
        {banner}
        <div class="notif-columns-grid">
          <div class="notif-col">
            {deliveryGroup}
            {exceptionsGroup}
            {scope === "global" && scheduleGroup}
          </div>
          <div class="notif-col">
            {scope !== "global" && scheduleGroup}
            {aiGroup}
            {logGroup}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div class="notif-editor">
      {banner}
      {deliveryGroup}
      {exceptionsGroup}
      {scheduleGroup}
      {aiGroup}
      {logGroup}
    </div>
  );
}
