import { icon, button, type ViewHelper } from "./controls";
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
    parts.push(
      (schedule.kind === "active_hours" ? "Active " : "Quiet ") + `${w.start}–${w.end}`,
    );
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

function toggleSwitch<Msg>(
  h: ViewHelper<Msg>,
  label: string,
  sub: string,
  checked: boolean,
  action: string,
  value: string,
) {
  return h.button
    .attr("type", "button")
    .class("inspector-row notif-check-row")
    .attr("role", "switch")
    .attr("aria-checked", String(checked))
    .attr("data-action", action)
    .attr("data-value", value)
    .children(
      h.span.class("notif-check-copy").children(
        h.span.class("row-label").children(label),
        sub && h.small.class("notif-check-sub").children(sub),
      ),
      h.span.class("switch-track"),
    );
}

export function renderNotificationEditor<Msg>(
  h: ViewHelper<Msg>,
  opts: PolicyEditorOptions,
) {
  const { scope, prefix } = opts;
  const ex = opts.exceptions ?? {};
  const sched = opts.schedule ?? null;
  const firstWindow = sched?.windows?.[0] ?? { days: [0, 1, 2, 3, 4, 5, 6], start: "22:00", end: "09:00" };
  const schedMode = !sched ? (scope === "global" ? "off" : "inherit") : sched.enabled ? sched.kind : "off";
  const aiMode = opts.aiTriageMode ?? (scope === "global" ? (opts.aiConfig?.enabled ? opts.aiConfig.mode || "on" : "off") : "inherit");
  const backend: AiTriageBackend = opts.aiConfig?.backend || "both";
  const act = (suffix: string) => `${prefix}-${suffix}`;

  const deliveryGroup =
    opts.showBaseControls &&
    h.div.class("inspector-group").children(
      h.div.class("inspector-group-title").children("Delivery"),
      h.div.class("inspector-card").children(
        h.div.class("notif-row").children(
          h.span.class("notif-label").children("Mode"),
          h.div.class("notif-segmented").attr("role", "group").children(
            ...(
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
                  ]) as ReadonlyArray<readonly [string, string]>
            ).map(([v, label]) =>
              h.button
                .attr("type", "button")
                .class((opts.mode ?? (scope === "global" ? "all" : "")) === v ? "notif-pill active" : "notif-pill")
                .attr("data-action", act("mode"))
                .attr("data-value", v)
                .children(label),
            ),
          ),
        ),
        scope !== "global" &&
          h.div.class("notif-row").children(
            h.span.class("notif-label").children("Mute"),
            h.div.class("notif-segmented").attr("role", "group").children(
              ...(
                [
                  ["inherit", "Inherit"],
                  ["unmute", "Unmute"],
                  ["1h", "1h"],
                  ["8h", "8h"],
                  ["always", "Always"],
                ] as const
              ).map(([v, label]) => {
                const isActive =
                  (v === "inherit" && opts.muted == null && !opts.muteUntil) ||
                  (v === "unmute" && opts.muted === false && !opts.muteUntil) ||
                  (v === "always" && opts.muted === true && !opts.muteUntil) ||
                  ((v === "1h" || v === "8h") && Boolean(opts.muteUntil && opts.muteUntil > Date.now()));
                return h.button
                  .attr("type", "button")
                  .class(isActive ? "notif-pill active" : "notif-pill")
                  .attr("data-action", act("mute"))
                  .attr("data-value", v)
                  .children(label);
              }),
            ),
          ),
        h.div.class("notif-row").children(
          h.span.class("notif-label").children("Sound"),
          h.div.class("notif-segmented").attr("role", "group").children(
            ...(
              (scope === "global"
                ? [
                    ["on", "On"],
                    ["off", "Off"],
                  ]
                : [
                    ["", "Inherit"],
                    ["on", "On"],
                    ["off", "Off"],
                  ]) as ReadonlyArray<readonly [string, string]>
            ).map(([v, label]) => {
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
              return h.button
                .attr("type", "button")
                .class(cur === v ? "notif-pill active" : "notif-pill")
                .attr("data-action", act("sound"))
                .attr("data-value", v)
                .children(label);
            }),
          ),
        ),
        h.div.class("notif-row").children(
          h.span.class("notif-label").children("Previews"),
          h.div.class("notif-segmented").attr("role", "group").children(
            ...(
              (scope === "global"
                ? [
                    ["on", "Show"],
                    ["off", "Hide"],
                  ]
                : [
                    ["", "Inherit"],
                    ["on", "Show"],
                    ["off", "Hide"],
                  ]) as ReadonlyArray<readonly [string, string]>
            ).map(([v, label]) => {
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
              return h.button
                .attr("type", "button")
                .class(cur === v ? "notif-pill active" : "notif-pill")
                .attr("data-action", act("previews"))
                .attr("data-value", v)
                .children(label);
            }),
          ),
        ),
      ),
    );

  const exceptionsGroup = h.div.class("inspector-group").children(
    h.div.class("inspector-group-title").children("Exceptions (even when muted)"),
    h.div.class("inspector-card").children(
      toggleSwitch(
        h,
        "Direct @mentions",
        "Personal mentions of you (excludes @all / @here)",
        Boolean(ex.directMentions),
        act("ex-toggle"),
        "directMentions",
      ),
      toggleSwitch(
        h,
        "My threads",
        "Replies in threads you started or participated in",
        Boolean(ex.threadRepliesParticipating),
        act("ex-toggle"),
        "threadRepliesParticipating",
      ),
      toggleSwitch(
        h,
        "Replies to me",
        "Direct replies to your messages",
        Boolean(ex.repliesToMe),
        act("ex-toggle"),
        "repliesToMe",
      ),
      toggleSwitch(
        h,
        "@all / @here mentions",
        "Allow channel-wide broadcast mentions",
        ex.broadcastMentions === true,
        act("ex-toggle"),
        "broadcastMentions",
      ),
      h.div.class("notif-field-row").children(
        h.label.class("notif-field-label").children("Keywords (comma-separated)"),
        h.input
          .attr("type", "text")
          .class("notif-input")
          .attr("name", act("keywords"))
          .attr("placeholder", "prod, incident, deploy")
          .attr("value", (ex.keywords ?? []).join(", ")),
      ),
    ),
  );

  const scheduleGroup = h.div.class("inspector-group").children(
    h.div.class("inspector-group-title").children("Schedule"),
    h.div.class("inspector-card").children(
      h.div.class("notif-row").children(
        h.span.class("notif-label").children("Mode"),
        h.div.class("notif-segmented").attr("role", "group").children(
          ...(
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
                ]) as ReadonlyArray<readonly [string, string]>
          ).map(([v, label]) =>
            h.button
              .attr("type", "button")
              .class(schedMode === v ? "notif-pill active" : "notif-pill")
              .attr("data-action", act("sched-mode"))
              .attr("data-value", v)
              .children(label),
          ),
        ),
      ),
      sched?.enabled &&
        h.div.class("notif-schedule-body").children(
          h.div.class("notif-presets").children(
            button(h, "Night 22–09", act("sched-preset"), "night", "notif-chip"),
            button(h, "Workdays 09–19", act("sched-preset"), "workdays", "notif-chip"),
            button(h, "Weekends quiet", act("sched-preset"), "weekends", "notif-chip"),
          ),
          h.div.class("notif-days").attr("role", "group").attr("aria-label", "Days of week").children(
            ...WEEKDAYS.map(([day, label]) =>
              h.button
                .attr("type", "button")
                .class(firstWindow.days.includes(day) ? "notif-day active" : "notif-day")
                .attr("aria-pressed", String(firstWindow.days.includes(day)))
                .attr("data-action", act("sched-day"))
                .attr("data-value", String(day))
                .children(label),
            ),
          ),
          h.div.class("notif-time-range").children(
            h.label.children(
              h.span.children("From"),
              h.input
                .attr("type", "time")
                .class("notif-time-input")
                .attr("name", act("sched-start"))
                .attr("value", firstWindow.start),
            ),
            h.label.children(
              h.span.children("To"),
              h.input
                .attr("type", "time")
                .class("notif-time-input")
                .attr("name", act("sched-end"))
                .attr("value", firstWindow.end),
            ),
          ),
          toggleSwitch(
            h,
            "Allow exceptions during quiet time",
            "Direct @mentions and my threads can still notify",
            Boolean(sched.allowExceptionsDuringQuiet),
            act("sched-allow-ex"),
            "1",
          ),
        ),
    ),
  );

  const aiGroup = h.div.class("inspector-group").children(
    h.div.class("inspector-group-title").children("AI notification triage"),
    h.div.class("inspector-card").children(
      h.div.class("notif-row").children(
        h.span.class("notif-label").children("AI gate"),
        h.div.class("notif-segmented").attr("role", "group").children(
          ...(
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
                ]) as ReadonlyArray<readonly [string, string]>
          ).map(([v, label]) =>
            h.button
              .attr("type", "button")
              .class(aiMode === v ? "notif-pill active" : "notif-pill")
              .attr("data-action", act("ai-mode"))
              .attr("data-value", v)
              .children(label),
          ),
        ),
      ),
      scope === "global" &&
        aiMode !== "off" &&
        h.div.class("notif-ai-fields").children(
          h.div.class("notif-row").children(
            h.span.class("notif-label").children("Backend"),
            h.div.class("notif-segmented").attr("role", "group").children(
              ...(
                [
                  ["both", "LLM + MCP"],
                  ["mcp", "MCP only"],
                  ["llm", "LLM only"],
                ] as const
              ).map(([v, label]) =>
                h.button
                  .attr("type", "button")
                  .class(backend === v ? "notif-pill active" : "notif-pill")
                  .attr("data-action", act("ai-backend"))
                  .attr("data-value", v)
                  .children(label),
              ),
            ),
          ),
          (backend === "llm" || backend === "both") &&
            h.div.class("notif-field-row").children(
              h.label.class("notif-field-label").children("LLM API URL (OpenAI-compatible / Ollama)"),
              h.input
                .attr("type", "url")
                .class("notif-input")
                .attr("name", act("ai-endpoint"))
                .attr("placeholder", "http://127.0.0.1:11434/v1")
                .attr("value", opts.aiConfig?.endpoint || ""),
            ),
          (backend === "llm" || backend === "both") &&
            h.div.class("notif-field-row").children(
              h.label.class("notif-field-label").children("Model"),
              h.input
                .attr("type", "text")
                .class("notif-input")
                .attr("name", act("ai-model"))
                .attr("placeholder", "gpt-4o-mini / qwen2.5:7b")
                .attr("value", opts.aiConfig?.model || ""),
            ),
          (backend === "llm" || backend === "both") &&
            h.div.class("notif-field-row").children(
              h.label.class("notif-field-label").children("API key (optional for Ollama)"),
              h.input
                .attr("type", "password")
                .class("notif-input")
                .attr("name", act("ai-key"))
                .attr("placeholder", opts.aiConfig?.apiKeySet ? "Saved (leave blank to keep)" : "sk-...")
                .attr("value", ""),
            ),
          h.div.class("notif-field-row").children(
            h.label.class("notif-field-label").children("Timeout (ms)"),
            h.input
              .attr("type", "number")
              .class("notif-input")
              .attr("name", act("ai-timeout"))
              .attr("min", "500")
              .attr("max", "30000")
              .attr("step", "500")
              .attr("value", String(opts.aiConfig?.timeoutMs ?? 5000)),
          ),
        ),
      aiMode !== "off" &&
        h.div.class("notif-field-row").children(
          h.label.class("notif-field-label").children(
            scope === "global"
              ? "AI triage prompt (instructions for deciding show/suppress)"
              : "AI prompt override for this " + scope,
          ),
          h.textarea
            .class("notif-textarea")
            .attr("rows", "3")
            .attr("name", act("ai-prompt"))
            .attr(
              "placeholder",
              "e.g. Notify me if production is down, someone invites me to a call, or asks me a direct question.",
            )
            .children(scope === "global" ? opts.aiConfig?.prompt || "" : opts.aiPrompt || ""),
        ),
    ),
  );

  const logGroup =
    scope === "global" &&
    h.div.class("inspector-group").children(
      h.div.class("inspector-group-title notif-log-head").children(
        h.span.children("Recent notification log"),
        h.div.class("notif-log-actions").children(
          button(h, "Test", act("test-send"), "", "notif-chip"),
          button(h, "Refresh", act("log-refresh"), "", "notif-chip"),
        ),
      ),
      h.div.class("inspector-card notif-log-list").children(
        !(opts.logEntries?.length)
          ? h.p.class("notif-log-empty").children("No notification decisions recorded yet.")
          : opts.logEntries.slice(0, 20).map((entry) =>
              h.div.key(String(entry.id)).class("notif-log-item").children(
                h.div.class("notif-log-top").children(
                  h.span
                    .class("notif-log-badge " + (entry.action === "show" ? "shown" : "suppressed"))
                    .children(entry.action === "show" ? "Shown" : "Muted"),
                  h.strong.class("notif-log-chat").children(entry.chatName || entry.chatId),
                  h.time.class("notif-log-time").children(
                    new Date(entry.ts).toLocaleTimeString(undefined, {
                      hour: "2-digit",
                      minute: "2-digit",
                    }),
                  ),
                ),
                (entry.author || entry.preview) &&
                  h.p.class("notif-log-preview").children(
                    [entry.author, entry.preview].filter(Boolean).join(": "),
                  ),
                h.small.class("notif-log-reason").children(
                  entry.aiReason ? `${entry.reason} — ${entry.aiReason}` : entry.reason,
                ),
              ),
            ),
      ),
    );

  const banner =
    opts.summaryText &&
    h.div.class("notif-effective-banner").children(
      icon(h, "info"),
      h.span.children(opts.summaryText),
    );

  if (opts.layout === "columns") {
    return h.div.class("notif-editor notif-editor-columns").children(
      banner,
      h.div.class("notif-columns-grid").children(
        h.div.class("notif-col").children(
          deliveryGroup,
          exceptionsGroup,
          scope === "global" && scheduleGroup,
        ),
        h.div.class("notif-col").children(
          scope !== "global" && scheduleGroup,
          aiGroup,
          logGroup,
        ),
      ),
    );
  }

  return h.div.class("notif-editor").children(
    banner,
    deliveryGroup,
    exceptionsGroup,
    scheduleGroup,
    aiGroup,
    logGroup,
  );
}
