import { Effect, Fiber } from "effect";
import { watchInputMethod } from "@derpycrabs/ui/input-method";
import { createWorkspace } from "./client/workspace";
import "./client/tailwind.css";
import "./client/ui/theme.css";
import "./client/ui/style.css";
import "./client/ui/message-content.css";
import "./client/ui/inspector.css";
import "./client/ui/composer.css";
import "./client/ui/scrollbars.css";
import "./client/app.css";

if ("DerpAndroid" in window) {
  document.documentElement.dataset.androidShell = "1";
}
const inputMethod = watchInputMethod(document);
const root = document.querySelector<HTMLElement>("#root")!;
const controller = new AbortController();
const fiber = Effect.runFork(Effect.scoped(createWorkspace(root, controller.signal)));
if ("serviceWorker" in navigator && window.isSecureContext) {
  window.addEventListener("load", () => {
    void navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

if (import.meta.hot)
  import.meta.hot.dispose(() => {
    inputMethod.dispose();
    controller.abort();
    Effect.runFork(Fiber.interrupt(fiber));
  });
