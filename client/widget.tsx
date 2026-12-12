/// <reference path="../telegram/src/widget-sandbox.d.ts" />
import { domBinding, view } from "effectweb";

import { Effect, Schema } from "effect";
import { api, chatPath } from "./api";
import { safeLink } from "./messages";

const props = Schema.Struct({
  chatId: Schema.String,
  messageId: Schema.String,
  html: Schema.String,
  canQuery: Schema.Boolean,
  isCopy: Schema.Boolean,
  backgroundQuery: Schema.Boolean,
  chatData: Schema.optional(Schema.String),
  publicData: Schema.optional(Schema.String),
  theme: Schema.String,
});

export function openWidgetMount(container: HTMLDivElement, read: () => typeof props.Type) {
  const initial = read();
  let onUpdate: (next: typeof props.Type) => void = () => {};
  const task = Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        let host: import("@telegram/widget-sandbox/host/widget-host").WidgetHost | undefined;
        let active = true;
        let pending = false;
        let latestData: { chatData?: string; publicData?: string } = {
          chatData: initial.chatData,
          publicData: initial.publicData,
        };
        const document = container.ownerDocument;
        const target = document.createElement("div");
        const status = document.createElement("p");
        const link = document.createElement("a");
        status.setAttribute("role", "status");
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        link.hidden = true;
        container.replaceChildren(target, status, link);

        const visible = () => host?.setVisible(!document.hidden);
        document.addEventListener("visibilitychange", visible);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            active = false;
            document.removeEventListener("visibilitychange", visible);
            host?.destroy();
            container.replaceChildren();
          }),
        );

        onUpdate = (next) => {
          latestData = { chatData: next.chatData, publicData: next.publicData };
          host?.setData(latestData);
        };
        if (!globalThis.crossOriginIsolated) {
          status.textContent = "This browser cannot start the isolated widget.";
          return yield* Effect.never;
        }
        yield* Effect.promise(async () => {
          try {
            const [{ WidgetHost }, { ShadowDomRenderer }] = await Promise.all([
              import("@telegram/widget-sandbox/host/widget-host"),
              import("@telegram/widget-sandbox/host/shadow-renderer"),
            ]);
            if (!active) return;
            host = new WidgetHost(target, initial.html, {
              theme: initial.theme === "light" ? "light" : "dark",
              locale: navigator.language,
              rendererFactory: ShadowDomRenderer.factory,
              context: {
                canQuery: initial.canQuery,
                isCopy: initial.isCopy,
                backgroundQuery: initial.backgroundQuery,
              },
              data: latestData,
              onRequest: async (r) => {
                if (
                  !active ||
                  pending ||
                  r.wallet ||
                  !initial.canQuery ||
                  typeof r.data !== "string" ||
                  new TextEncoder().encode(r.data).length > 64
                )
                  throw new Error("Widget request unavailable");
                pending = true;
                try {
                  const answer = await api<{ data?: string }>(
                    chatPath(initial.chatId, "/bot"),
                    "POST",
                    { action: "widget-query", messageId: Number(initial.messageId), data: r.data },
                  );
                  return { result: answer.data ?? null };
                } finally {
                  pending = false;
                }
              },
              onResize(height) {
                target.style.height = Math.max(80, Math.min(height, 2000)) + "px";
              },
              onAction(a) {
                if (a.kind === "openLink" || a.kind === "openTelegramLink") {
                  const url = safeLink(a.url);
                  if (url) {
                    link.href = url;
                    link.textContent = "Open " + new URL(url).hostname;
                    link.hidden = false;
                  }
                }
              },
              onDead() {
                if (active) status.textContent = "Widget stopped.";
              },
            });
            visible();
          } catch {
            if (active) status.textContent = "Could not start the widget.";
          }
        });
        return yield* Effect.never;
      }),
    ),
  );
  return { update: () => onUpdate(read()), dispose: () => task.interruptUnsafe() };
}
export const InteractiveWidget = view<{ data: typeof props.Type }>(({ data }) => (
  <div
    class="interactive-widget"
    use={domBinding(data, openWidgetMount, {
      identity: JSON.stringify([
        data.chatId,
        data.messageId,
        data.theme,
        data.canQuery,
        data.isCopy,
        data.backgroundQuery,
        data.html,
      ]),
    })}
  />
));
