import type {TelegramMessage,TelegramBotButton} from "../../../telegram/src/telegram/types";
import {tallyHtml} from "./tally";
export const peer = { id: "u:606", kind: "user" as const, accessHash: "6" };
export const title = "Studio Helper";
export const botUsername = "studio_helper_bot";
export const pendingStreams = new Map<string, ReturnType<typeof setTimeout>>();
export const commands = {
  help: "Show commands",
  status: "Check service status",
  actions: "Open inline actions",
  keyboard: "Choose a release track",
  reply: "Reply to a question",
  hide: "Dismiss the keyboard",
  stream: "Stream a status update",
  widget: "Open the tally widget",
  app: "Open the Mini App",
};
export function respond(message: TelegramMessage, origin: string) {
  if (message.peerId !== peer.id) return;
  const fixture = window.__televechaFixture;
  if (!fixture) return;
  const send = (text: string, fields: Partial<TelegramMessage> = {}) =>
    fixture.receiveMessage({
      peerId: peer.id,
      senderId: peer.id,
      senderName: title,
      date: Math.floor(Date.now() / 1000),
      outgoing: false,
      text,
      ...fields,
    });
  const inline = (text: string, rows: TelegramBotButton[][]) =>
    send(text, { botKeyboard: { kind: "inline", rows } });
  const command = message.text.trim().split(/[@\s]/)[0]?.replace(/^\//, "").toLowerCase();
  switch (command) {
    case "status":
      send("All services are online.");
      break;
    case "help":
      send(
        Object.entries(commands)
          .map(([name, description]) => "/" + name + " — " + description)
          .join("\n"),
      );
      break;
    case "app":
      inline("Launch the workspace app.", [
        [
          {
            kind: "web-app",
            text: "Open app",
            url: origin + "/test-mini-app.html",
            bot: peer,
          },
        ],
      ]);
      break;
    case "actions":
      inline("Release actions", [
        [
          { kind: "callback", text: "Acknowledge", data: [1] },
          { kind: "callback", text: "Show alert", data: [99] },
        ],
        [
          {
            kind: "switch-inline",
            text: "Use here",
            samePeer: true,
            query: "release",
            botUsername,
          },
          {
            kind: "switch-inline",
            text: "Choose chat",
            samePeer: false,
            query: "release",
            botUsername,
          },
        ],
        [
          { kind: "copy", text: "Copy release ID", copyText: "studio-042" },
          { kind: "url", text: "Release notes", url: origin + "/release-notes.html" },
        ],
        [{ kind: "url-auth", text: "Authorize", buttonId: 4, url: "https://example.com/auth" }],
        [
          { kind: "disabled", text: "Voting closed" },
          { kind: "unsupported", text: "Unsupported action" },
        ],
      ]);
      break;
    case "keyboard":
      send("Which release track?", {
        botKeyboard: {
          kind: "reply",
          singleUse: true,
          placeholder: "Select a track",
          rows: [
            [
              { kind: "text", text: "Stable" },
              { kind: "text", text: "Preview" },
            ],
          ],
        },
      });
      break;
    case "reply":
      send("What changed in this release?", {
        botKeyboard: { kind: "reply", forceReply: true, rows: [], placeholder: "Release summary" },
      });
      break;
    case "hide":
      send("Keyboard dismissed.", { botKeyboard: { kind: "reply", hidden: true, rows: [] } });
      break;
    case "stream": {
      const id = peer.id + ":0:" + message.id;
      fixture.emit({
        type: "live-draft",
        draft: { id, peerId: peer.id, text: "Checking services…", canStop: true },
      });
      const timer = setTimeout(() => {
        pendingStreams.delete(id);
        fixture.emit({ type: "live-draft-stopped", id });
        send("Status check finished.");
      }, 3200);
      pendingStreams.set(id, timer);
      break;
    }
    case "widget":
      send("Release tally", {
        widget: {
          width: 300,
          height: 140,
          isCopy: false,
          canQuery: true,
          backgroundQuery: false,
          html: tallyHtml,
        },
      });
      break;
    default:
      send("Received: " + message.text);
  }
}
