// @vitest-environment happy-dom
import { expect, it } from "vitest";
import { createBrowserHostAdapter } from "./browser-host";

it("keeps the dialogs page and its filters across reloads while retaining the last desktop chat", () => {
  const host = createBrowserHostAdapter(document.body);
  const chat = {
    account: "",
    folder: "",
    archive: false,
    unreadOnly: false,
    chatId: "a",
    dialogs: false,
  };
  host.saveViewState(chat);
  const dialogs = { ...chat, chatId: "", dialogs: true, unreadOnly: true };
  host.saveViewState(dialogs);
  expect(location.search).toContain("dialogs=1");
  expect(location.search).not.toContain("chat=");
  expect(host.readSavedViewState()).toEqual(dialogs);
  expect(host.readSavedChatId()).toBe("a");

  history.replaceState(null, "", "/");
  expect(host.readSavedViewState()).toEqual(dialogs);
  history.replaceState(null, "", "/?chat=b");
  expect(host.readSavedViewState()).toEqual({ ...chat, chatId: "b" });

  host.saveViewState(chat);
  expect(location.search).toBe("?chat=a");
});
