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

const inputMethod = watchInputMethod(document);
const root = document.querySelector<HTMLElement>("#root")!;
const controller = new AbortController();
const fiber = Effect.runFork(Effect.scoped(createWorkspace(root, controller.signal)));
if (import.meta.hot)
  import.meta.hot.dispose(() => {
    inputMethod.dispose();
    controller.abort();
    Effect.runFork(Fiber.interrupt(fiber));
  });
