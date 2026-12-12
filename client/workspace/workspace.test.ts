import { describe, expect, it } from "vitest";
import { Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Locator, TestHost } from "@effect/ui/testing";
import { Effect, Schema, Stream } from "effect";
import {
  initialWorkspaceModel,
  reduceWorkspaceModel,
  WorkspaceMessage,
  WorkspaceModelSchema,
} from "./model";
import { WorkspaceEventSource, workspaceEventsSubscription } from "./events";
import { ConfirmDialog, ConnectionBanner, NoticeBanner, PinnedBar } from "./components";
import { CreateRoomDialog, ForwardDialog, ReactionPickerDialog, RoomContextMenu } from "./modals";
import { ConversationHeader, renderComposer, renderTimeline } from "./conversation";
import {
  buildHighlightedSnippet,
  chatImportantUnreadCount,
  computeSplitIntervals,
  renderSidebar,
  snapSplitRatio,
  WorkspaceSearchPanel,
} from "./sidebar";
import { ChatNotificationsCard, chatShareLink, renderInspectorPanel, SettingsDialog } from "./inspector";
import { SendLifecycle } from "./send-lifecycle";
import { isRocketThreadOnly, reconcileChatWithTimelineHead } from "../messages";
import { renderMarkdown } from "../markdown";
import { formatted } from "../rich";
import { galleryItems } from "../telegram-media/albums";
import { SharedMediaExplorer, thumbUrl } from "../shared-media-modal";
import type { Chat, Folder, Message } from "../types";

describe("@effect/ui Workspace architecture (headless TestHost)", () => {
  it("drives WorkspaceModel transitions via Subscription and pure reducer without DOM globals", async () => {
    const received: string[] = [];
    const Harness = Html.component({
      name: "WorkspaceSubscriptionHarness",
      model: WorkspaceModelSchema,
      message: WorkspaceMessage,
    })
      .make({
        init: () => initialWorkspaceModel(false),
        subscriptions: () => [workspaceEventsSubscription],
        update: ($, msg) => {
          received.push(msg._tag);
          return reduceWorkspaceModel($.model, msg);
        },
        view: (h, model) =>
          h.div.children(
            ConnectionBanner(h, {
              key: "conn",
              props: { live: model.live, initialized: true },
            }),
            h.span.attr("data-testid", "chat").children(model.selectedChatId || "none"),
          ),
      })
      .pipe(
        Component.provide(
          WorkspaceEventSource.fromStream(
            Stream.make(
              WorkspaceMessage.StreamDisconnected(),
              WorkspaceMessage.StreamChange({ change: { kind: "messages", chatId: "tg:1" } }),
              WorkspaceMessage.StreamReady(),
            ),
          ),
        ),
      );

    const result = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Harness, {});
      yield* TestHost.settle;
      root.send(WorkspaceMessage.SelectChat({ chatId: "tg:42" }));
      yield* TestHost.settle;
      return root.text();
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(received).toEqual(["StreamDisconnected", "StreamChange", "StreamReady", "SelectChat"]);
    expect(result).toContain("tg:42");
  });

  it("resets transient state cleanly when selecting another chat in WorkspaceModel", () => {
    let model = initialWorkspaceModel(false);
    model = reduceWorkspaceModel(model, WorkspaceMessage.SetPanel({ panel: "details" }));
    model = reduceWorkspaceModel(model, WorkspaceMessage.SetSearchOpen({ open: true }));
    model = reduceWorkspaceModel(model, WorkspaceMessage.SetReplying({ replying: "m1" }));
    model = reduceWorkspaceModel(model, WorkspaceMessage.SetSearchFilter({ key: "kind", value: "files" }));
    expect(model.searchFilters.kind).toBe("files");

    model = reduceWorkspaceModel(model, WorkspaceMessage.SelectChat({ chatId: "rc:general" }));
    expect(model.selectedChatId).toBe("rc:general");
    expect(model.panel).toBe("");
    expect(model.searchOpen).toBe(false);
    expect(model.replying).toBe("");
  });

  it("does not trigger redundant root model updates on StreamChange or unchanged stream status", () => {
    const base = initialWorkspaceModel(false);
    expect(
      reduceWorkspaceModel(
        base,
        WorkspaceMessage.StreamChange({ change: { kind: "messages", chatId: "tg:1" } }),
      ),
    ).toBe(base);
    expect(reduceWorkspaceModel(base, WorkspaceMessage.StreamMalformed())).toBe(base);
    expect(
      reduceWorkspaceModel(base, WorkspaceMessage.ClientUpdateAvailable({ buildId: "v2" })),
    ).toBe(base);
    expect(reduceWorkspaceModel(base, WorkspaceMessage.StreamReady())).toBe(base);

    const offline = reduceWorkspaceModel(base, WorkspaceMessage.StreamDisconnected());
    expect(offline).not.toBe(base);
    expect(offline.live).toBe(false);
    expect(reduceWorkspaceModel(offline, WorkspaceMessage.StreamDisconnected())).toBe(offline);

    const onlineAgain = reduceWorkspaceModel(offline, WorkspaceMessage.StreamReady());
    expect(onlineAgain).not.toBe(offline);
    expect(onlineAgain.live).toBe(true);
  });

  it("ConfirmDialog emits typed Cancel and scoped Confirm events", async () => {
    const events: string[] = [];
    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "ConfirmHost",
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        ConfirmDialog(h, {
          key: "confirm",
          props: {
            mode: "delete",
            confirming: false,
            error: "",
            hasScopedDeletion: true,
            allowSelf: true,
            allowEveryone: true,
          },
          onEmit: {
            Cancel: () => {
              events.push("cancel");
              return Msg.Done();
            },
            Confirm: ({ scope }) => {
              events.push("confirm:" + scope);
              return Msg.Done();
            },
          },
        }),
    });

    await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      Locator.fire(root.get(Locator.text("Delete for me")), "click");
      Locator.fire(root.get(Locator.text("Delete for everyone")), "click");
      Locator.fire(root.get(Locator.text("Cancel")), "click");
      yield* TestHost.settle;
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(events).toEqual(["confirm:self", "confirm:everyone", "cancel"]);
  });

  it("PinnedBar cycles pins and emits Jump / Select events", async () => {
    const events: string[] = [];
    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "PinnedHost",
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        PinnedBar(h, {
          key: "pins",
          props: {
            pins: [
              { id: "p1", summary: "First pin" },
              { id: "p2", summary: "Second pin" },
            ],
            activeId: "p1",
          },
          onEmit: {
            Jump: ({ messageId }) => {
              events.push("jump:" + messageId);
              return Msg.Done();
            },
            Select: ({ messageId }) => {
              events.push("select:" + messageId);
              return Msg.Done();
            },
          },
        }),
    });

    await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      expect(root.text()).toContain("Pinned message 1 of 2");
      Locator.fire(root.get(Locator.attr("data-action", "jump-quote")), "click");
      Locator.fire(root.get(Locator.attr("aria-label", "Next pinned message")), "click");
      yield* TestHost.settle;
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(events).toEqual(["jump:p1", "select:p2"]);
  });

  it("CreateRoomDialog manages controlled form state and emits parsed members on submit", async () => {
    const created: Array<{ accountId: string; name: string; type: string; members: readonly string[] }> = [];
    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "CreateRoomHost",
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        CreateRoomDialog(h, {
          key: "create",
          props: {
            accounts: [{ id: "rc-1", name: "Work", url: "https://rc.local" }],
            initialAccountId: "rc-1",
            busy: false,
            error: "",
          },
          onEmit: {
            Create: (payload) => {
              created.push(payload);
              return Msg.Done();
            },
            Cancel: () => Msg.Done(),
          },
        }),
    });

    await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const nameInput = root.get(Locator.attr("name", "roomName"));
      const membersInput = root.get(Locator.attr("name", "members"));
      const form = root.get(Locator.attr("data-form", "create-room"));
      Locator.fire(nameInput, "input", { value: "  design-ops  " });
      Locator.fire(membersInput, "input", { value: "alice, bob , " });
      yield* TestHost.settle;
      Locator.fire(form, "submit");
      yield* TestHost.settle;
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(created).toEqual([
      { _tag: "Create", accountId: "rc-1", name: "design-ops", type: "c", members: ["alice", "bob"] },
    ]);
  });

  it("ReactionPickerDialog, NoticeBanner, and RoomContextMenu emit typed events", async () => {
    const events: string[] = [];
    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "OverlaysHost",
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ReactionPickerDialog(h, {
            key: "react",
            props: { messageId: "m7", emojis: ["👍", "🔥"] },
            onEmit: {
              Select: ({ messageId, emoji }) => {
                events.push(`react:${messageId}:${emoji}`);
                return Msg.Done();
              },
              Close: () => {
                events.push("react:close");
                return Msg.Done();
              },
            },
          }),
          NoticeBanner(h, {
            key: "notice",
            props: {
              role: "alert",
              text: "Something failed",
              linkUrl: "",
              dismissAction: "clear-error",
              dismissLabel: "Dismiss error",
            },
            onEmit: {
              Dismiss: () => {
                events.push("notice:dismiss");
                return Msg.Done();
              },
            },
          }),
          RoomContextMenu(h, {
            key: "menu",
            props: {
              chatId: "tg:9",
              name: "Team",
              unread: true,
              canPin: true,
              pinned: false,
              muted: false,
              archived: false,
            },
            onEmit: {
              MarkRead: ({ chatId }) => {
                events.push("read:" + chatId);
                return Msg.Done();
              },
              MarkUnread: ({ chatId }) => {
                events.push("unread:" + chatId);
                return Msg.Done();
              },
              CopyLink: ({ chatId }) => {
                events.push("copy-link:" + chatId);
                return Msg.Done();
              },
              TogglePinned: ({ chatId }) => {
                events.push("pin:" + chatId);
                return Msg.Done();
              },
              ToggleMuted: ({ chatId }) => {
                events.push("mute:" + chatId);
                return Msg.Done();
              },
              ToggleArchived: ({ chatId }) => {
                events.push("archive:" + chatId);
                return Msg.Done();
              },
            },
          }),
        ),
    });

    await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      Locator.fire(root.get(Locator.text("🔥")), "click");
      Locator.fire(root.get(Locator.attr("aria-label", "Dismiss error")), "click");
      Locator.fire(root.get(Locator.text("Mark as read")), "click");
      Locator.fire(root.get(Locator.text("Pin chat")), "click");
      Locator.fire(root.get(Locator.text("Mute")), "click");
      yield* TestHost.settle;
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(events).toEqual([
      "react:m7:🔥",
      "notice:dismiss",
      "read:tg:9",
      "pin:tg:9",
      "mute:tg:9",
    ]);
  });

  it("ConversationHeader renders typing status, source tag, and emits header toolbar actions", async () => {
    const events: string[] = [];
    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "HeaderHost",
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        ConversationHeader(h, {
          key: "hdr",
          props: {
            hasChat: true,
            chatName: "Engineering",
            chatAvatar: "",
            source: "Telegram",
            subtitle: "Forum",
            typingStatus: "Alice is typing…",
            isForum: true,
            topicsEnabled: false,
            topicTitle: "",
            searchOpen: false,
            detailsOpen: false,
          },
          onEmit: {
            OpenList: () => { events.push("list"); return Msg.Done(); },
            OpenTopics: () => { events.push("topics"); return Msg.Done(); },
            OpenThreads: () => { events.push("threads"); return Msg.Done(); },
            ToggleSearch: () => { events.push("search"); return Msg.Done(); },
            OpenDetails: () => { events.push("details"); return Msg.Done(); },
          },
        }),
    });

    const text = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      Locator.fire(root.get(Locator.attr("aria-label", "Forum topics")), "click");
      Locator.fire(root.get(Locator.attr("aria-label", "Search messages")), "click");
      Locator.fire(root.get(Locator.attr("aria-label", "Chat details")), "click");
      yield* TestHost.settle;
      return root.text();
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(text).toContain("Engineering");
    expect(text).toContain("Telegram");
    expect(text).toContain("Alice is typing…");
    expect(events).toEqual(["topics", "search", "details"]);
  });

  it("WorkspaceSearchPanel emits term, filter, scope, pagination, and hit selection events", async () => {
    const events: string[] = [];
    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "SearchHost",
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        WorkspaceSearchPanel(h, {
          key: "search",
          props: {
            term: "deploy",
            global: false,
            filtersOpen: true,
            chatName: "Ops",
            isTelegram: true,
            accounts: [{ id: "tg-1", name: "Personal" }],
            senders: [{ id: "u:1", author: "Alice" }],
            filters: { accountId: "", kind: "", minDate: "", maxDate: "", fromPeerId: "" },
            busy: false,
            warnings: "",
            hasCursor: true,
            hits: [
              {
                chatId: "tg-1:c1",
                messageId: "m42",
                heading: "Alice",
                dateLabel: "Nov 30, 2026",
                text: "deploy succeeded",
              },
            ],
          },
          onEmit: {
            Close: () => { events.push("close"); return Msg.Done(); },
            ToggleFilters: () => { events.push("filters"); return Msg.Done(); },
            ToggleScope: () => { events.push("scope"); return Msg.Done(); },
            UpdateTerm: ({ term }) => { events.push("term:" + term); return Msg.Done(); },
            UpdateFilter: ({ key, value }) => { events.push(`filter:${key}=${value}`); return Msg.Done(); },
            Submit: () => { events.push("submit"); return Msg.Done(); },
            LoadMore: () => { events.push("more"); return Msg.Done(); },
            SelectResult: ({ chatId, messageId }) => { events.push(`hit:${chatId}:${messageId}`); return Msg.Done(); },
          },
        }),
    });

    await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      Locator.fire(root.get(Locator.attr("name", "term")), "input", { value: "release" });
      Locator.fire(root.get(Locator.attr("data-action", "search-clear")), "click");
      Locator.fire(root.get(Locator.attr("name", "kind")), "change", { value: "files" });
      Locator.fire(root.get(Locator.attr("data-action", "search-scope")), "click");
      Locator.fire(root.get(Locator.text("More results")), "click");
      Locator.fire(root.get(Locator.attr("data-action", "search-result")), "click");
      Locator.fire(root.get(Locator.attr("aria-label", "Back to chats")), "click");
      yield* TestHost.settle;
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(events).toEqual([
      "term:release",
      "term:",
      "filter:kind=files",
      "scope",
      "more",
      "hit:tg-1:c1:m42",
      "close",
    ]);

    // Verify long snippet centers around the matched word and highlights it cleanly
    const segments = buildHighlightedSnippet(
      "у нас не хватало всего 160 функций winAPI, а потом мы прогнали Geekbench 7 на CPU",
      "geekbench",
    );
    expect(segments.some((s) => s.match && s.text.toLowerCase() === "geekbench")).toBe(true);
    expect(segments[0]!.text.startsWith("…")).toBe(true);
  });

  it("SettingsDialog and ForwardDialog emit typed navigation, switch, and submit events", async () => {
    const events: string[] = [];
    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "SettingsForwardHost",
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          SettingsDialog(h, {
            key: "settings",
            props: {
              darkTheme: true,
              compactDensity: false,
              notifications: "all",
              sound: true,
              showPreviews: true,
              rocketRoomAccountId: "rc-1",
            },
            onEmit: {
              Close: () => { events.push("settings:close"); return Msg.Done(); },
              ToggleTheme: () => { events.push("settings:theme"); return Msg.Done(); },
              ToggleDensity: () => { events.push("settings:density"); return Msg.Done(); },
              SetNotifications: ({ mode }) => { events.push("settings:notif:" + mode); return Msg.Done(); },
              ToggleSound: () => { events.push("settings:sound"); return Msg.Done(); },
              ToggleShowPreviews: () => { events.push("settings:previews"); return Msg.Done(); },
              OpenAccounts: () => { events.push("settings:accounts"); return Msg.Done(); },
              CreateRoom: ({ accountId }) => { events.push("settings:room:" + accountId); return Msg.Done(); },
              OpenFolders: () => { events.push("settings:folders"); return Msg.Done(); },
            },
          }),
          ForwardDialog(h, {
            key: "forward",
            props: {
              mode: "forward",
              folderName: "Work",
              chats: [
                { id: "rc-1:r1", name: "General", source: "Rocket.Chat", type: "Channel", inFolder: true },
                { id: "rc-1:r2", name: "Random", source: "Rocket.Chat", type: "Private room", inFolder: false },
              ],
            },
            onEmit: {
              Submit: ({ targetChatId }) => { events.push("forward:" + targetChatId); return Msg.Done(); },
              Cancel: () => { events.push("forward:cancel"); return Msg.Done(); },
            },
          }),
        ),
    });

    await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      Locator.fire(root.get(Locator.text("Dark theme")), "click");
      Locator.fire(root.get(Locator.text("Compact density")), "click");
      Locator.fire(root.get(Locator.text("Mentions")), "click");
      Locator.fire(root.get(Locator.text("Message previews")), "click");
      Locator.fire(root.get(Locator.text("Notification sound")), "click");
      Locator.fire(root.get(Locator.text("Create room")), "click");
      Locator.fire(root.get(Locator.text("Chat folders")), "click");
      // Default scope shows current folder ("Work"), switching to "All chats" reveals Random
      expect(root.query(Locator.attr("data-forward-chat", "rc-1:r1"))).toBeDefined();
      expect(root.query(Locator.attr("data-forward-chat", "rc-1:r2"))).toBeUndefined();
      Locator.fire(root.get(Locator.text("All chats")), "click");
      yield* TestHost.settle;
      Locator.fire(root.get(Locator.attr("data-forward-chat", "rc-1:r2")), "click");
      yield* TestHost.settle;
      Locator.fire(root.get(Locator.attr("data-form", "forward")), "submit");
      yield* TestHost.settle;
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(events).toEqual([
      "settings:theme",
      "settings:density",
      "settings:notif:mentions",
      "settings:previews",
      "settings:sound",
      "settings:room:rc-1",
      "settings:folders",
      "forward:rc-1:r2",
    ]);
  });

  it("ChatNotificationsCard emits mode override, snooze duration, and preview override events", async () => {
    const events: string[] = [];
    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "ChatNotifHost",
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        ChatNotificationsCard(h, {
          key: "cn",
          props: { muted: false, muteUntil: null, mode: "", previews: "" },
          onEmit: {
            SetMode: ({ mode }) => { events.push("mode:" + mode); return Msg.Done(); },
            Snooze: ({ durationMs }) => { events.push("snooze:" + String(durationMs)); return Msg.Done(); },
            SetPreviews: ({ value }) => { events.push("previews:" + value); return Msg.Done(); },
          },
        }),
    });

    await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      Locator.fire(root.get(Locator.text("Mentions")), "click");
      Locator.fire(root.get(Locator.text("1h")), "click");
      Locator.fire(root.get(Locator.text("Hide")), "click");
      yield* TestHost.settle;
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(events).toEqual(["mode:mentions", "snooze:3600000", "previews:off"]);
  });

  it("pending outgoing messages render inline loader-circle instead of a bulky status row, while failed messages show Retry/Cancel", async () => {
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const Host = Html.component({
      name: "DeliveryHost",
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            allChats: [],
            activeMenuId: "",
            rows: [
              {
                id: "outbox:req-1",
                requestId: "req-1",
                chatId: "tg:1",
                author: "You",
                mine: true,
                kind: "text",
                text: "On its way",
                timestamp: 1_700_000_000_000,
                delivery: "sending",
              },
              {
                id: "outbox:req-2",
                requestId: "req-2",
                chatId: "tg:1",
                author: "You",
                mine: true,
                kind: "text",
                text: "Failed one",
                timestamp: 1_700_000_001_000,
                delivery: "failed",
                error: "Delivery failed (403)",
              },
            ],
          }),
        ),
    });

    const summary = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const spinner = root.get(Locator.attr("aria-label", "Sending"));
      const retry = root.get(Locator.attr("data-action", "retry-queued"));
      return {
        text: root.text(),
        hasSpinner: Boolean(spinner),
        hasRetry: Boolean(retry),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(summary.hasSpinner).toBe(true);
    expect(summary.hasRetry).toBe(true);
    expect(summary.text).toContain("On its way");
    expect(summary.text).not.toContain("Sending…");
    expect(summary.text).toContain("Delivery failed (403)");
  });

  it("renders single checkmark for unread outgoing Telegram messages and double checkmark once readOutboxMaxId passes them", async () => {
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const chat = {
      id: "tg:u:1",
      accountId: "tg",
      source: "Telegram" as const,
      name: "Peer",
      type: "Direct message",
      summary: "",
      unread: 0,
      readOutboxMaxId: 100,
      muted: false,
      archived: false,
    };
    const Host = Html.component({
      name: "ReceiptHost",
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat,
            allChats: [chat],
            activeMenuId: "",
            rows: [
              {
                id: "100",
                chatId: "tg:u:1",
                author: "You",
                mine: true,
                kind: "text",
                text: "Read message",
                timestamp: 1_700_000_000_000,
              },
              {
                id: "101",
                chatId: "tg:u:1",
                author: "You",
                mine: true,
                kind: "text",
                text: "Unread message",
                timestamp: 1_700_000_001_000,
              },
            ],
          }),
        ),
    });

    const receipts = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const readEl = root.get(Locator.attr("aria-label", "Read")) as { attrs?: Record<string, string> } | undefined;
      const sentEl = root.get(Locator.attr("aria-label", "Sent")) as { attrs?: Record<string, string> } | undefined;
      return {
        read: readEl?.attrs?.class ?? "",
        sent: sentEl?.attrs?.class ?? "",
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(receipts.read).toContain("read");
    expect(receipts.sent).toContain("sent");
  });

  it("groups optimistic outgoing bubbles seamlessly and resolves Rocket.Chat shortcodes & media bubbles", async () => {
    const { displayReaction, rocketReaction } = await import("../emoji-shortcodes");
    const { Conversation } = await import("../history");
    const { renderTimeline } = await import("./conversation");
    const { renderInspectorPanel } = await import("./inspector");

    expect(displayReaction(":ok_hand:")).toBe("👌");
    expect(displayReaction(":white_check_mark:")).toBe("✅");
    expect(displayReaction(":thumbsup_tone2:")).toBe("👍🏼");
    expect(displayReaction(":face_with_eye_bags:")).toBe("🫩");
    expect(displayReaction(":unknown_custom:")).toBe(":unknown_custom:");
    expect(rocketReaction("👌")).toBe(":ok_hand:");
    expect(rocketReaction("🫩")).toBe(":face_with_eye_bags:");
    expect(rocketReaction("🤯")).toBe(":exploding_head:");
    expect(rocketReaction("❤️‍🔥")).toBe(":heart_on_fire:");
    expect(rocketReaction(":tak:")).toBe(":tak:");

    const { rememberRocketCustomEmojis } = await import("../messages");
    rememberRocketCustomEmojis("rc-acc", [{ name: "tak", aliases: ["tak_alt"], extension: "png" }]);
    const rcChat: Chat = {
      id: "rc-acc:room1",
      accountId: "rc-acc",
      source: "Rocket.Chat",
      name: "Team",
      type: "Channel",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const CustomEmojiMsg = UiSchema.TaggedEnum({ Noop: {} });
    const CustomEmojiHost = Html.component({
      name: "RocketCustomEmojiHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: CustomEmojiMsg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat: rcChat,
            allChats: [rcChat],
            activeMenuId: "",
            rows: [
              {
                id: "m-rc-1",
                chatId: rcChat.id,
                author: "Alice",
                mine: false,
                kind: "text",
                text: "Nice",
                timestamp: 1_700_000_000_000,
                emojiCounts: {
                  ":tak:": 2,
                  ":tak_alt:": 1,
                  ":face_with_eye_bags:": 1,
                },
                raw: {
                  reactions: {
                    ":tak:": { usernames: ["alice", "bob"] },
                    ":tak_alt:": { usernames: ["carol"] },
                    ":face_with_eye_bags:": { usernames: ["dave"] },
                  },
                },
              },
            ],
          }),
        ),
    });
    const customEmojiCheck = await Effect.gen(function* () {
      const root = yield* TestHost.mount(CustomEmojiHost, {});
      yield* TestHost.settle;
      const pills = root
        .all(Locator.attr("data-action", "reaction"))
        .map((btn) => btn.attrs?.["aria-label"]);
      const imgs = root
        .all(Locator.tag("img"))
        .filter((img) => img.attrs?.["class"] === "reaction-custom-emoji")
        .map((img) => img.attrs?.["src"]);
      return { pills, imgs };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);
    expect(customEmojiCheck.pills).toEqual([":tak: 2", ":tak_alt: 1", "🫩 1"]);
    expect(customEmojiCheck.imgs).toEqual([
      "/api/accounts/rc-acc/rocket-emoji?name=tak",
      "/api/accounts/rc-acc/rocket-emoji?name=tak",
      "/api/accounts/rc-acc/rocket-emoji?name=tak",
      "/api/accounts/rc-acc/rocket-emoji?name=tak",
    ]);

    const conv = new Conversation(() => {});
    conv.id = "tg:u:1";
    conv.applyDelivered(
      "tg:u:1",
      {
        id: "500",
        chatId: "tg:u:1",
        author: "You",
        senderId: "u:1",
        mine: true,
        kind: "text",
        text: "Delivered smoothly",
        timestamp: 1_700_000_005_000,
      },
      "req-42",
    );
    expect(conv.renderKeyFor("500")).toBe("outbox:req-42");

    const chat = {
      id: "rc:a:room1",
      accountId: "rc:a",
      source: "Rocket.Chat" as const,
      name: "Engineering",
      type: "Channel",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
      unreadThreads: ["t1"],
    };

    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "PolishHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat,
            allChats: [chat],
            activeMenuId: "",
            rows: [
              {
                id: "1",
                chatId: chat.id,
                author: "Alex",
                senderId: "u:1",
                mine: true,
                kind: "text",
                text: "First outgoing",
                timestamp: 1_700_000_000_000,
              },
              {
                id: "outbox:req-1",
                requestId: "req-1",
                chatId: chat.id,
                author: "You",
                mine: true,
                delivery: "sending",
                kind: "text",
                text: "Optimistic second",
                timestamp: 1_700_000_002_000,
              },
              {
                id: "2",
                chatId: chat.id,
                author: "Bob",
                senderId: "u:2",
                avatar: "/api/accounts/rc%3Aa/rocket-avatar?u=bob",
                mine: false,
                kind: "photo",
                attachment: "https://example.com/photo.png",
                fileName: "photo.png",
                text: "",
                timestamp: 1_700_000_010_000,
              },
            ],
          }),
          renderInspectorPanel(h, {
            panel: "threads",
            chat,
            telegramDetailsTitle: "",
            telegramDetailsView: false,
            threadTypingStatus: "",
            historyMessages: [],
            memberNames: [],
            collection: [],
            loadingCollection: false,
            threadCursor: null,
            threadLoading: false,
            threadsList: [
              {
                id: "t1",
                chatId: chat.id,
                author: "Frolov",
                mine: false,
                kind: "text",
                text: "CDN discussion",
                timestamp: 1_700_000_000_000,
                threadParticipating: true,
                threadMentioned: true,
                threadUnread: true,
                raw: { tcount: 4 },
              },
            ],
            threadsFilter: "unread",
            threadsQuery: "",
            threadsLoading: false,
            threadsCursor: null,
            collectionTimeline: [],
            threadTimeline: [],
            threadComposer: false,
          }) as never,
        ),
    });

    const result = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const optRow = root.get(Locator.attr("data-message", "outbox:req-1")) as { attrs?: Record<string, string> } | undefined;
      const photoRow = root.get(Locator.attr("data-message", "2")) as { attrs?: Record<string, string> } | undefined;
      return {
        optClass: optRow?.attrs?.class ?? "",
        photoClass: photoRow?.attrs?.class ?? "",
        text: root.text(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(result.optClass).toContain("grouped");
    expect(result.photoClass).toContain("media-message");
    expect(result.photoClass).toContain("media-only");
    expect(result.text).toContain("CDN discussion");
    expect(result.text).toContain("4 replies");
    expect(result.text).toContain("Unread");
  });

  it("reserves exact fitted pixel boxes for photos/videos from media metadata and preserves live messages across reload races", async () => {
    const { fitMediaBox, rememberMediaDims } = await import("../messages");
    const { renderTimeline } = await import("./conversation");

    expect(fitMediaBox(1600, 900)).toEqual({ width: 400, height: 225 });
    expect(fitMediaBox(600, 1200)).toEqual({ width: 190, height: 380 });
    expect(fitMediaBox(120, 80)).toEqual({ width: 212, height: 141 });

    rememberMediaDims("https://example.com/cached.png", 800, 600);

    const chat = {
      id: "tg:u:9",
      accountId: "tg:u",
      source: "Telegram" as const,
      name: "Daria",
      type: "Direct message",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };

    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "MediaReservationHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat,
            allChats: [chat],
            activeMenuId: "",
            rows: [
              {
                id: "m1",
                chatId: chat.id,
                author: "Daria",
                mine: false,
                kind: "photo",
                attachment: "https://example.com/screen.png",
                fileName: "screen.png",
                text: "Look",
                media: { kind: "photo", width: 1600, height: 900 },
                timestamp: 1_700_000_000_000,
              },
              {
                id: "m2",
                chatId: chat.id,
                author: "Daria",
                mine: false,
                kind: "photo",
                attachment: "https://example.com/cached.png",
                fileName: "cached.png",
                text: "",
                timestamp: 1_700_000_001_000,
              },
            ],
          }),
        ),
    });

    const styles = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const b1 = root.get(Locator.attr("aria-label", "Open screen.png")) as { attrs?: Record<string, string> } | undefined;
      const b2 = root.get(Locator.attr("aria-label", "Open cached.png")) as { attrs?: Record<string, string> } | undefined;
      return { s1: b1?.attrs?.style ?? "", s2: b2?.attrs?.style ?? "" };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(styles.s1).toContain("width:400px");
    expect(styles.s1).toContain("aspect-ratio:1600/900");
    expect(styles.s2).toContain("width:400px");
    expect(styles.s2).toContain("aspect-ratio:800/600");
  });

  it("renders full chat Markdown: bold, inline code, ordered lists, quotes, mentions, links, and copyable code blocks", async () => {
    const { renderMarkdown } = await import("../markdown");

    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "MarkdownHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderMarkdown(
            h,
            "1. **Убрать `unwrap<T>`.** @nikulinama см. [доки](https://example.com/docs) и ~~старое~~\n\n2. Второй пункт\n\n> Важное примечание\n\n```ts\nconst x = 1;\n```",
          ),
        ),
    });

    const out = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const copyBtn = root.get(Locator.attr("data-action", "copy-code")) as { attrs?: Record<string, string> } | undefined;
      const link = root.get(Locator.attr("href", "https://example.com/docs")) as { attrs?: Record<string, string> } | undefined;
      return {
        text: root.text(),
        copyValue: copyBtn?.attrs?.["data-value"] ?? "",
        href: link?.attrs?.href ?? "",
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(out.text).toContain("Убрать unwrap<T>.");
    expect(out.text).toContain("@nikulinama");
    expect(out.text).toContain("Важное примечание");
    expect(out.copyValue).toBe("const x = 1;");
    expect(out.href).toBe("https://example.com/docs");
  });

  it("renders quick reply hover button beside message actions and preserves reply parent on partial updates", async () => {
    const { mergeMessages } = await import("../history");
    const { renderTimeline } = await import("./conversation");

    const merged = mergeMessages([
      {
        id: "500",
        chatId: "tg:u:9",
        author: "You",
        mine: true,
        kind: "text",
        text: "да я свое не успеваю сожрать =)",
        parent: "499",
        replyQuote: "Исходное",
        timestamp: 1_700_000_005_000,
      },
      {
        id: "500",
        chatId: "tg:u:9",
        author: "You",
        mine: true,
        kind: "text",
        text: "да я свое не успеваю сожрать =)",
        parent: undefined,
        timestamp: 1_700_000_005_000,
      },
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.parent).toBe("499");
    expect(merged[0]?.replyQuote).toBe("Исходное");

    const chat = {
      id: "tg:u:9",
      accountId: "tg:u",
      source: "Telegram" as const,
      name: "Фенька",
      type: "Direct message",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };

    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "QuickReplyHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat,
            allChats: [chat],
            activeMenuId: "",
            rows: [
              {
                id: "499",
                chatId: chat.id,
                author: "Фенька",
                mine: false,
                kind: "text",
                text: "привет",
                timestamp: 1_700_000_000_000,
              },
              {
                id: "500",
                chatId: chat.id,
                author: "You",
                mine: true,
                kind: "text",
                text: "ответ",
                parent: "499",
                timestamp: 1_700_000_005_000,
              },
            ],
          }),
        ),
    });

    const found = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const replyBtns = root.all(Locator.attr("data-action", "reply")) as readonly { attrs?: Record<string, string> }[];
      const menuBtns = root.all(Locator.attr("data-action", "message-menu")) as readonly { attrs?: Record<string, string> }[];
      const quoteBtn = root.get(Locator.attr("data-action", "jump-quote")) as { attrs?: Record<string, string> } | undefined;
      return {
        replyValues: replyBtns.map((b) => b.attrs?.["data-value"] ?? ""),
        menuValues: menuBtns.map((b) => b.attrs?.["data-value"] ?? ""),
        quoteValue: quoteBtn?.attrs?.["data-value"] ?? "",
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(found.replyValues).toEqual(["499", "500"]);
    expect(found.menuValues).toEqual(["499", "500"]);
    expect(found.quoteValue).toBe("499");
  });

  it("filters sidebar chats to unread-only (including unread threads) and shows unread count badge", async () => {
    const { renderSidebar, isChatUnread } = await import("./sidebar");
    const chats = [
      {
        id: "rc:1:read",
        accountId: "rc:1",
        source: "Rocket.Chat" as const,
        name: "Quiet Room",
        type: "Channel",
        summary: "old",
        unread: 0,
        muted: false,
        archived: false,
      },
      {
        id: "rc:1:unread",
        accountId: "rc:1",
        source: "Rocket.Chat" as const,
        name: "Active Alerts",
        type: "Channel",
        summary: "new msg",
        unread: 3,
        muted: false,
        archived: false,
      },
      {
        id: "rc:1:threads",
        accountId: "rc:1",
        source: "Rocket.Chat" as const,
        name: "Thread Room",
        type: "Private room",
        summary: "thread update",
        unread: 0,
        unreadThreads: ["t1"],
        muted: true,
        archived: false,
      },
    ];
    expect(chats.filter(isChatUnread).map((c) => c.id)).toEqual(["rc:1:unread", "rc:1:threads"]);

    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "UnreadSidebarHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        renderSidebar(h, {
          chats,
          accounts: [{ id: "rc:1", name: "work", source: "Rocket.Chat" }],
          availableFolders: [],
          activeChatId: "",
          accountFilter: "rc:1",
          folderFilter: "",
          archiveView: false,
          unreadOnly: true,
          query: "",
          initialized: true,
          pendingPreviews: new Map(),
          windowRange: { start: 0, end: 10, before: 0, after: 0 },
          topicsEnabled: false,
          topicsView: false,
          searchOpen: false,
          searchPanelView: false,
        }),
    });

    const out = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const rooms = root.all(Locator.attr("data-action", "room")) as readonly {
        attrs?: Record<string, string>;
      }[];
      const filterBtn = root.get(Locator.attr("data-action", "unread-filter")) as
        | { attrs?: Record<string, string> }
        | undefined;
      return {
        roomIds: rooms.map((r) => r.attrs?.["data-value"] ?? ""),
        pressed: filterBtn?.attrs?.["aria-pressed"] ?? "",
        text: root.text(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(out.roomIds).toEqual(["rc:1:unread", "rc:1:threads"]);
    expect(out.pressed).toBe("true");
    expect(out.text).toContain("Active Alerts");
    expect(out.text).toContain("Thread Room");
    expect(out.text).not.toContain("Quiet Room");
  });

  it("renders sent/read/pending outgoing receipt indicators in sidebar chat rows", async () => {
    const { renderSidebar } = await import("./sidebar");
    const chats = [
      {
        id: "tg:1:sent",
        accountId: "tg:1",
        source: "Telegram" as const,
        name: "Daria Belik",
        type: "Direct message",
        summary: "спокойной ночи =)",
        unread: 0,
        readOutboxMaxId: 99,
        lastMessage: { id: "100", mine: true },
        muted: false,
        archived: false,
      },
      {
        id: "tg:1:read",
        accountId: "tg:1",
        source: "Telegram" as const,
        name: "Read Peer",
        type: "Direct message",
        summary: "ок",
        unread: 0,
        readOutboxMaxId: 100,
        lastMessage: { id: "100", mine: true },
        muted: false,
        archived: false,
      },
    ];

    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "SidebarReceiptsHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        renderSidebar(h, {
          chats,
          accounts: [{ id: "tg:1", name: "me", source: "Telegram" }],
          availableFolders: [],
          activeChatId: "",
          accountFilter: "",
          folderFilter: "",
          archiveView: false,
          query: "",
          initialized: true,
          pendingPreviews: new Map(),
          windowRange: { start: 0, end: 10, before: 0, after: 0 },
          topicsEnabled: false,
          topicsView: false,
          searchOpen: false,
          searchPanelView: false,
        }),
    });

    const out = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const sent = root.get(Locator.attr("aria-label", "Sent")) as { attrs?: Record<string, string> } | undefined;
      const read = root.get(Locator.attr("aria-label", "Read")) as { attrs?: Record<string, string> } | undefined;
      return {
        sentClass: sent?.attrs?.class ?? "",
        readClass: read?.attrs?.class ?? "",
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(out.sentClass).toContain("room-receipt");
    expect(out.sentClass).toContain("sent");
    expect(out.readClass).toContain("room-receipt");
    expect(out.readClass).toContain("read");
  });

  it("renders Rocket.Chat video_conf block as an interactive Jitsi call card with Join button and link", async () => {
    const { renderTimeline } = await import("./conversation");
    const chat = {
      id: "rc:1:room1",
      accountId: "rc:1",
      source: "Rocket.Chat" as const,
      name: "Team",
      type: "Private room",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };

    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "VideoConfHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat,
            allChats: [chat],
            activeMenuId: "",
            rows: [
              {
                id: "vc1",
                chatId: chat.id,
                author: "Алина",
                mine: false,
                kind: "system",
                text: "Conference Call",
                timestamp: 1_700_000_000_000,
                raw: {
                  t: "videoconf",
                  blocks: [
                    {
                      type: "video_conf",
                      callId: "call-42",
                      appId: "videoconf-core",
                      info: {
                        callId: "call-42",
                        url: "https://jitsi.bcs.ru/TeamRoom42",
                        providerName: "jitsi",
                        title: "Daily Standup",
                        ended: false,
                        users: [{ id: "u1", name: "Алина" }],
                      },
                    },
                  ],
                },
              },
            ],
          }),
        ),
    });

    const out = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const joinBtn = root.get(Locator.attr("data-action", "rocket-videoconf-join")) as
        | { attrs?: Record<string, string> }
        | undefined;
      const link = root.get(Locator.attr("href", "https://jitsi.bcs.ru/TeamRoom42")) as
        | { attrs?: Record<string, string> }
        | undefined;
      return {
        callId: joinBtn?.attrs?.["data-value"] ?? "",
        href: link?.attrs?.href ?? "",
        text: root.text(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(out.callId).toBe("call-42");
    expect(out.href).toBe("https://jitsi.bcs.ru/TeamRoom42");
    expect(out.text).toContain("Daily Standup");
    expect(out.text).toContain("jitsi.bcs.ru");
    expect(out.text).toContain("Join call");
    expect(out.text).not.toContain("Conference Call");
  });

  it("suppresses redundant Rocket.Chat filename attachment blockquote below uploaded photos", async () => {
    const { renderTimeline } = await import("./conversation");
    const chat = {
      id: "rc:1:room1",
      accountId: "rc:1",
      source: "Rocket.Chat" as const,
      name: "Team",
      type: "Private room",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };

    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "RocketPhotoHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "thread",
            chat,
            allChats: [chat],
            activeMenuId: "",
            rows: [
              {
                id: "p1",
                chatId: chat.id,
                author: "Павел",
                mine: false,
                kind: "photo",
                text: "",
                fileName: "Clipboard - 1 декабря 2026 г. 9:24.png",
                attachment: "/api/chats/rc%3A1%3Aroom1/messages/p1/attachment?fileId=f1",
                timestamp: 1_700_000_000_000,
                raw: {
                  attachments: [
                    {
                      title: "Clipboard - 1 декабря 2026 г. 9:24.png",
                      title_link: "/api/chats/rc%3A1%3Aroom1/messages/p1/attachment?fileId=f1",
                    },
                  ],
                },
              },
            ],
          }),
        ),
    });

    const text = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      return root.text();
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(text).not.toContain("Clipboard - 1 декабря 2026 г. 9:24.png");
  });

  it("switches the microphone to Send and limits draft transcription to desktop", async () => {
    const Host = Html.component({
      name: "VoiceComposerHost",
      props: Schema.Struct({ text: Schema.String, recording: Schema.Boolean, desktop: Schema.Boolean }),
      model: Schema.Struct({}),
      message: UiSchema.TaggedEnum({ Done: {} }),
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: h => renderComposer(h, {
        draftKey: "chat", text: h.props.text, panel: "", historyMessages: [], hiddenKeyboard: "",
        replying: "", replyPreview: "", editing: "", emojiOpen: false, emojiView: false,
        stagedFiles: [], mentionsView: false, busy: false, canRecord: !h.props.recording,
        recordingActive: h.props.recording, recordingStarted: Date.now(), recordingKind: "voice",
        canDictate: h.props.desktop,
      }),
    });
    const check = (text: string, recording: boolean, desktop: boolean) => Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, { text, recording, desktop });
      yield* TestHost.settle;
      const label = (name: string) => root.all(Locator.attr("aria-label", name)).length;
      return [label("Record voice message"), label("Send"), label("Send voice message"),
        root.all(Locator.attr("data-value", "text")).length];
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);
    expect(await check("", false, true)).toEqual([1, 0, 0, 0]);
    expect(await check("Привет", false, true)).toEqual([0, 1, 0, 0]);
    expect(await check("", true, true)).toEqual([0, 0, 1, 1]);
    expect(await check("", true, false)).toEqual([0, 0, 1, 0]);
  });

  it("renders per-file upload progress inside attachment chips without adding an extra progress bar row", async () => {
    const { renderComposer } = await import("./conversation");
    const activeFile = new File(["hello"], "report.pdf", { type: "application/pdf" });
    const waitingFile = new File(["world"], "notes.txt", { type: "text/plain" });

    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "ComposerUploadHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        renderComposer(h, {
          draftKey: "k",
          text: "",
          panel: "",
          historyMessages: [],
          hiddenKeyboard: "",
          replying: "",
          replyPreview: "",
          editing: "",
          emojiOpen: false,
          emojiView: false,
          stagedFiles: [activeFile, waitingFile],
          uploadPercent: 64,
          uploadingFiles: new Set([activeFile]),
          recordingActive: false,
          mentionsView: false,
          busy: true,
          canRecord: false,
        }),
    });

    const out = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const bars = root.all(Locator.attr("role", "progressbar")) as readonly {
        attrs?: Record<string, string>;
      }[];
      return {
        bars: bars.map((b) => ({
          label: b.attrs?.["aria-label"] ?? "",
          now: b.attrs?.["aria-valuenow"] ?? "",
        })),
        text: root.text(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(out.bars).toEqual([
      { label: "Uploading report.pdf", now: "64" },
      { label: "Waiting to upload notes.txt", now: "0" },
    ]);
    expect(out.text).toContain("64%");
    expect(out.text).toContain("Waiting…");
  });

  it("renders hover people popovers for video conference participants and reaction reactors", async () => {
    const { renderTimeline } = await import("./conversation");
    const chat = {
      id: "rc:1:room1",
      accountId: "rc:1",
      source: "Rocket.Chat" as const,
      name: "Team",
      type: "Private room",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };

    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "HoverPeopleHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat,
            allChats: [chat],
            activeMenuId: "",
            rows: [
              {
                id: "m-author",
                chatId: chat.id,
                author: "Никулина Марина",
                avatar: "/api/accounts/rc%3A1/rocket-avatar?u=nikulinama",
                mine: false,
                kind: "text",
                text: "привет",
                timestamp: 1_700_000_000_000,
                emojiCounts: { ":thumbsup:": 1 },
                raw: {
                  reactions: { ":thumbsup:": { usernames: ["nikulinama"] } },
                },
              },
              {
                id: "m-vc",
                chatId: chat.id,
                author: "Даниил",
                mine: false,
                kind: "system",
                text: "Conference Call",
                timestamp: 1_700_000_005_000,
                raw: {
                  t: "videoconf",
                  blocks: [
                    {
                      type: "video_conf",
                      callId: "c1",
                      info: {
                        callId: "c1",
                        url: "https://jitsi.bcs.ru/rc1",
                        title: "Sync",
                        ended: false,
                        users: [
                          {
                            id: "u1",
                            name: "Алина",
                            username: "lapshinaav",
                            avatar: "/api/accounts/rc%3A1/rocket-avatar?u=lapshinaav",
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            ],
          }),
        ),
    });

    const text = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      return root.text();
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(text).toContain("Participants (1)");
    expect(text).toContain("Алина");
    expect(text).toContain("Никулина Марина");
  });

  it("renders Rocket.Chat @mentions as full employee names with status card and DM action", async () => {
    const { rememberRocketUserProfile } = await import("../messages");
    rememberRocketUserProfile("rc:1", {
      id: "u-osipov",
      username: "osipovdv",
      name: "Осипов Даниил Викторович",
      status: "online",
      statusText: "В отпуске до 15.12 :palm_tree:",
      utcOffset: 3,
      avatar: "/api/accounts/rc%3A1/rocket-avatar?u=osipovdv",
    });

    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const chat = {
      id: "rc:1:room2",
      accountId: "rc:1",
      source: "Rocket.Chat" as const,
      name: "Dev",
      type: "Private room",
      unread: 0,
      summary: "",
      muted: false,
      archived: false,
    };
    const Host = Html.component({
      name: "MentionCardHost",
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat,
            allChats: [chat],
            activeMenuId: "",
            rows: [
              {
                id: "m-mention",
                chatId: chat.id,
                author: "Лапшина Алина Владимировна",
                mine: false,
                kind: "text",
                text: "@osipovdv @sergeevnp @all",
                timestamp: 1_700_000_000_000,
                raw: {
                  mentions: [
                    { _id: "u-osipov", username: "osipovdv", name: "Осипов Даниил Викторович", type: "user" },
                    { _id: "u-sergeev", username: "sergeevnp", name: "Сергеев Никон Павлович", type: "user" },
                    { _id: "all", username: "all" },
                  ],
                },
              },
            ],
          }),
        ),
    });

    const text = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      expect(root.get(Locator.attr("data-rocket-user", "osipovdv"))).toBeTruthy();
      expect(root.get(Locator.attr("data-rocket-user", "sergeevnp"))).toBeTruthy();
      return root.text();
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(text).toContain("Осипов Даниил Викторович");
    expect(text).toContain("Сергеев Никон Павлович");
    expect(text).toContain("@all");
    expect(text).toContain("Online");
    expect(text).toContain("В отпуске до 15.12 🌴");
    expect(text).toContain("UTC+3");
    expect(text).toContain("Message");
  });

  it("renders file attachments as direct download cards without opening a new tab", async () => {
    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const chat = {
      id: "tg-1:c1",
      accountId: "tg-1",
      source: "Telegram" as const,
      name: "Work",
      type: "Group",
      unread: 0,
      summary: "",
      muted: false,
      archived: false,
    };
    const Host = Html.component({
      name: "FileCardHost",
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat,
            allChats: [chat],
            activeMenuId: "",
            rows: [
              {
                id: "m-zip",
                chatId: chat.id,
                author: "Олеся",
                mine: false,
                kind: "file",
                text: "update с корректировками для Гомы",
                fileName: "UKDEV-30796.zip",
                attachment: "/api/chats/tg-1%3Ac1/messages/m-zip/attachment",
                media: { kind: "document", mimeType: "application/zip", size: 145_408 },
                timestamp: 1_700_000_000_000,
              },
            ],
          }),
        ),
    });

    const text = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const link = root.get(Locator.attr("download", "UKDEV-30796.zip"));
      expect(link.attrs?.href).toContain("download=1");
      expect(link.attrs?.target).toBeUndefined();
      return root.text();
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(text).toContain("UKDEV-30796.zip");
    expect(text).toContain("ZIP · 142 KB");
  });

  it("renders NotificationPolicyEditor with exceptions, schedule presets, AI triage, and decision log", async () => {
    const { renderNotificationEditor } = await import("../ui/notification-editor");
    const Msg = UiSchema.TaggedEnum({ Done: {} });
    const Host = Html.component({
      name: "NotifEditorHost",
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        renderNotificationEditor(h, {
          scope: "global",
          prefix: "global-notif",
          summaryText: "Effective: Muted · allows @me, my threads",
          exceptions: {
            directMentions: true,
            broadcastMentions: false,
            threadRepliesParticipating: true,
            keywords: ["prod", "incident"],
          },
          schedule: {
            enabled: true,
            kind: "quiet_hours",
            windows: [{ days: [0, 1, 2, 3, 4, 5, 6], start: "22:00", end: "09:00" }],
            allowExceptionsDuringQuiet: true,
          },
          aiConfig: {
            enabled: true,
            mode: "override",
            backend: "both",
            endpoint: "http://127.0.0.1:11434/v1",
            model: "qwen2.5:7b",
            prompt: "Wake me on prod incidents",
          },
          logEntries: [
            {
              id: 1,
              ts: 1_700_000_000_000,
              chatId: "rc-1:ops",
              chatName: "Ops",
              author: "Bob",
              preview: "Prod DB down",
              action: "show",
              reason: "ai_mcp:show",
              aiReason: "Production incident",
            },
          ],
        }),
    });

    const text = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      return root.text();
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(text).toContain("Direct @mentions");
    expect(text).toContain("My threads");
    expect(text).toContain("@all / @here mentions");
    expect(text).toContain("Night 22–09");
    expect(text).toContain("LLM + MCP");
    expect(text).toContain("Ops");
    expect(text).toContain("ai_mcp:show");
  });

  it("distinguishes regular Rocket.Chat group/channel activity from important DMs and explicit mentions", async () => {
    const { isImportantUnread } = await import("./sidebar");
    const base = {
      id: "rc-1:r1",
      accountId: "rc-1",
      source: "Rocket.Chat" as const,
      name: "SP Dev+Ops",
      summary: "",
      muted: false,
      archived: false,
    };
    // Passive Private room alert and regular room unread are NOT important (gray subtle badge)
    expect(isImportantUnread({ ...base, type: "Private room", unread: 0, unreadMark: true })).toBe(
      false,
    );
    expect(isImportantUnread({ ...base, type: "Private room", unread: 4, unreadMark: true })).toBe(
      false,
    );
    // Participating unread threads in a Private room ARE important (blue badge)
    expect(
      isImportantUnread({
        ...base,
        type: "Private room",
        unread: 0,
        unreadMark: true,
        unreadThreads: ["t1"],
      }),
    ).toBe(true);
    // Muted group mentions are NOT important
    expect(
      isImportantUnread({
        ...base,
        type: "Channel",
        unread: 2,
        userMentions: 0,
        groupMentions: 2,
        unreadMentions: 2,
        muteGroupMentions: true,
      }),
    ).toBe(false);
    // Direct message with unreadMark or unread IS important
    expect(isImportantUnread({ ...base, type: "Direct message", unread: 0, unreadMark: true })).toBe(
      true,
    );
    // Private room with explicit mention IS important
    expect(
      isImportantUnread({ ...base, type: "Private room", unread: 0, unreadMark: true, unreadMentions: 1 }),
    ).toBe(true);
    // Muted room is never important
    expect(isImportantUnread({ ...base, type: "Direct message", unread: 2, muted: true })).toBe(
      false,
    );
  });

  it("renders attachment staging dock with Media/File toggle, order badges, and drag reorder math", async () => {
    const { renderComposer, reorderStagedFiles } = await import("./conversation");
    const f1 = new File(["img1"], "sunset.png", { type: "image/png" });
    const f2 = new File(["img2"], "chart.jpg", { type: "image/jpeg" });
    const f3 = new File(["pdf"], "report.pdf", { type: "application/pdf" });

    // Reorder math: move item 0 after item 2 -> [f2, f3, f1]; move item 2 before item 0 -> [f3, f1, f2]
    expect(reorderStagedFiles([f1, f2, f3], 0, 2, "after").map((f) => f.name)).toEqual([
      "chart.jpg",
      "report.pdf",
      "sunset.png",
    ]);
    expect(reorderStagedFiles([f1, f2, f3], 2, 0, "before").map((f) => f.name)).toEqual([
      "report.pdf",
      "sunset.png",
      "chart.jpg",
    ]);

    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const modes = new Map<File, "media" | "file">([
      [f1, "media"],
      [f2, "file"],
      [f3, "file"],
    ]);
    const Host = Html.component({
      name: "AttachmentDockHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        renderComposer(h, {
          draftKey: "tg:1",
          text: "",
          panel: "",
          historyMessages: [],
          hiddenKeyboard: "",
          replying: "",
          replyPreview: "",
          editing: "",
          emojiOpen: false,
          emojiView: false,
          stagedFiles: [f1, f2, f3],
          stagedFileModes: modes,
          supportsMediaToggle: true,
          recordingActive: false,
          mentionsView: false,
          busy: false,
          canRecord: false,
        }),
    });

    const summary = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      return {
        text: root.text(),
        hasMediaBtn: Boolean(root.get(Locator.attr("data-value", "media"))),
        hasFileBtn: Boolean(root.get(Locator.attr("data-value", "file"))),
        hasClear: Boolean(root.get(Locator.attr("data-action", "clear-files"))),
        toggleCount: root.all(Locator.attr("data-action", "toggle-file-mode")).length,
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(summary.hasMediaBtn).toBe(true);
    expect(summary.hasFileBtn).toBe(true);
    expect(summary.hasClear).toBe(true);
    expect(summary.toggleCount).toBe(2);
    expect(summary.text).toContain("3 attachments");
    expect(summary.text).toContain("Drag to reorder");
    expect(summary.text).toContain("chart.jpg");
    expect(summary.text).toContain("FILE");
    expect(summary.text).toContain("report.pdf");
  });

  it("keeps a Telegram blockquote with nested bold/inline formats inside a single blockquote element", async () => {
    const { renderTimeline } = await import("./conversation");
    const text = "Intro\n🟠 За день до смерти инженер заархивировал репозиторий с 43 тыс. звёзд.\nFooter";
    const quoteStart = text.indexOf("🟠");
    const quoteEnd = text.indexOf("\nFooter");
    const boldStart = text.indexOf("За день");
    const boldLen = "За день до смерти".length;

    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const Host = Html.component({
      name: "FormattedQuoteHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            allChats: [],
            activeMenuId: "",
            rows: [
              {
                id: "m-quote",
                chatId: "tg:1",
                author: "Channel",
                mine: false,
                kind: "text",
                text,
                timestamp: 1_700_000_000_000,
                formats: [
                  { kind: "expandableBlockquote", offset: quoteStart, length: quoteEnd - quoteStart },
                  { kind: "bold", offset: boldStart, length: boldLen },
                ],
              },
            ],
          }),
        ),
    });

    const result = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      return {
        quotes: root.all(Locator.tag("blockquote")).length,
        strongs: root.all(Locator.tag("strong")).length,
        text: root.text(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(result.quotes).toBe(1);
    expect(result.strongs).toBe(2); // author header + bold text inside the single blockquote
    expect(result.text).toContain("Intro");
    expect(result.text).toContain("За день до смерти");
    expect(result.text).toContain("43 тыс. звёзд.");
    expect(result.text).toContain("Footer");
  });

  it("shows media preview and thumbnail in Telegram reply quotes and exposes album message IDs", async () => {
    const { renderTimeline } = await import("./conversation");
    const { messagePreview } = await import("../messages");

    expect(
      messagePreview({
        id: "v1",
        chatId: "tg-1:10",
        author: "Alice",
        mine: false,
        kind: "voice",
        text: "",
        timestamp: 1_700_000_000_000,
        media: { kind: "voice", duration: 67 },
      }),
    ).toBe("Voice message · 1:07");

    expect(
      messagePreview({
        id: "f1",
        chatId: "tg-1:10",
        author: "Alice",
        mine: false,
        kind: "file",
        text: "",
        fileName: "spec.pdf",
        timestamp: 1_700_000_000_000,
      }),
    ).toBe("spec.pdf");

    const tgChat = {
      id: "tg-1:10",
      accountId: "tg-1",
      source: "Telegram" as const,
      name: "Friends",
      type: "group",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };

    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const Host = Html.component({
      name: "ReplyPreviewHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat: tgChat,
            allChats: [tgChat],
            activeMenuId: "",
            rows: [
              {
                id: "100",
                chatId: tgChat.id,
                author: "Vyacheslav Goma",
                mine: true,
                kind: "photo",
                groupedId: "grp-1",
                attachment: "/api/accounts/tg-1/telegram-media/10/100",
                text: "",
                timestamp: 1_700_000_000_000,
                media: { kind: "photo", width: 800, height: 600 },
              },
              {
                id: "101",
                chatId: tgChat.id,
                author: "Vyacheslav Goma",
                mine: true,
                kind: "photo",
                groupedId: "grp-1",
                attachment: "/api/accounts/tg-1/telegram-media/10/101",
                text: "",
                timestamp: 1_700_000_000_100,
                media: { kind: "photo", width: 800, height: 600 },
              },
              {
                id: "102",
                chatId: tgChat.id,
                author: "Daria Belik",
                mine: false,
                kind: "text",
                parent: "101",
                text: "Кек",
                timestamp: 1_700_000_005_000,
              },
            ],
          }),
        ),
    });

    const result = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const imgs = root.all(Locator.tag("img")) as ReadonlyArray<{ attrs?: Record<string, string> }>;
      const thumb = imgs.find((el) => el.attrs?.class?.includes("quote-thumb"));
      const albumRow = root.get(Locator.attr("data-message", "100")) as {
        attrs?: Record<string, string>;
      };
      return {
        text: root.text(),
        thumbSrc: thumb?.attrs?.src,
        albumIds: albumRow.attrs?.["data-album-ids"],
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(result.text).toContain("Vyacheslav Goma");
    expect(result.text).toContain("2 photos");
    expect(result.text).not.toContain("Replied message");
    expect(result.thumbSrc).toContain("/api/accounts/tg-1/telegram-media/10/100");
    expect(result.albumIds).toBe("100 101");
  });

  it("renders Telegram richMessage photo blocks as figures with images and separate captions", async () => {
    const { renderTimeline } = await import("./conversation");
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const Host = Html.component({
      name: "RichPhotoHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            allChats: [],
            activeMenuId: "",
            rows: [
              {
                id: "m-rich-photo",
                chatId: "tg-1:10",
                author: "NeuroMonkey",
                mine: false,
                kind: "rich",
                text: "",
                timestamp: 1_700_000_000_000,
                richMessage: {
                  blocks: [
                    {
                      kind: "media",
                      mediaKind: "photo",
                      id: "42",
                      attachment: {
                        kind: "photo",
                        name: "photo-42.jpg",
                        url: "/api/chats/tg-1%3A10/messages/m-rich-photo/attachment?fileId=rich-0",
                      } as any,
                      caption: {
                        text: { kind: "text", text: "Сделай картинку" },
                      },
                    },
                    { kind: "divider" },
                    {
                      kind: "text",
                      role: "paragraph",
                      text: { kind: "text", text: "GPT Image 2.5 Flare" },
                    },
                  ],
                },
              },
            ],
          }),
        ),
    });

    const result = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const imgs = root.all(Locator.tag("img")) as ReadonlyArray<{ attrs?: Record<string, string> }>;
      const richPhoto = imgs.find((el) => el.attrs?.class?.includes("rich-photo"));
      return {
        photoSrc: richPhoto?.attrs?.src,
        figcaptions: root.all(Locator.tag("figcaption")).length,
        text: root.text(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(result.photoSrc).toContain("fileId=rich-0");
    expect(result.figcaptions).toBe(1);
    expect(result.text).toContain("Сделай картинку");
    expect(result.text).not.toContain("photoСделай");
  });

  it("renders read-only composer banner and hides textarea when readOnly is true (unless editing)", async () => {
    const { renderComposer } = await import("./conversation");
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const baseParams = {
      draftKey: "tg:ch1",
      text: "",
      panel: "",
      historyMessages: [],
      hiddenKeyboard: "",
      replying: "",
      replyPreview: "",
      editing: "",
      emojiOpen: false,
      emojiView: false,
      stagedFiles: [],
      recordingActive: false,
      mentionsView: false,
      busy: false,
      canRecord: true,
    };
    const Host = Html.component({
      name: "ReadOnlyComposerHost",
      props: Schema.Struct({ readOnly: Schema.Boolean, editing: Schema.String }),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          renderComposer(h, {
            ...baseParams,
            readOnly: h.props.readOnly,
            editing: h.props.editing,
          }),
        ),
    });

    const ro = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, { readOnly: true, editing: "" });
      yield* TestHost.settle;
      return {
        text: root.text(),
        readonlyCount: root.all(Locator.attr("role", "status")).length,
        textareaCount: root.all(Locator.attr("name", "message")).length,
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(ro.readonlyCount).toBe(1);
    expect(ro.textareaCount).toBe(0);
    expect(ro.text).toContain("You cannot send messages in this chat");

    const editingState = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, { readOnly: true, editing: "m1" });
      yield* TestHost.settle;
      return {
        textareaCount: root.all(Locator.attr("name", "message")).length,
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(editingState.textareaCount).toBe(1);
  });

  it("omits Reply and Reply in thread from messageMenu when chat.permissions.canSendMessages is false", async () => {
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const readOnlyChat: Chat = {
      id: "tg:ch:1",
      accountId: "tg",
      source: "Telegram" as const,
      name: "Announcements",
      type: "Channel",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
      permissions: {
        canSendMessages: false,
        canSendMedia: false,
        canSendStickers: false,
        canSendGifs: false,
        canPinMessages: false,
        canEditMessages: false,
        canDeleteMessages: false,
        canDeleteForEveryone: false,
        canDeleteChat: false,
        canDeleteChannel: false,
        canLeave: true,
        canViewMembers: false,
      },
    };
    const writableChat: Chat = {
      ...readOnlyChat,
      id: "tg:ch:2",
      permissions: { ...readOnlyChat.permissions!, canSendMessages: true },
    };
    const msg = {
      id: "m1",
      chatId: readOnlyChat.id,
      author: "Admin",
      mine: false,
      kind: "text",
      text: "Release notes",
      timestamp: 1_700_000_000_000,
    };

    const mountMenu = (chat: typeof readOnlyChat) => {
      const Host = Html.component({
        name: "MenuPermHost",
        props: Schema.Struct({}),
        model: Schema.Struct({}),
        message: Msg,
      }).make({
        init: () => ({}),
        update: ($) => $.model,
        view: (h) =>
          h.div.children(
            ...renderTimeline(h, {
              scope: "chat",
              chat,
              allChats: [chat],
              activeMenuId: "m1",
              rows: [msg],
            }),
          ),
      });
      return Effect.gen(function* () {
        const root = yield* TestHost.mount(Host, {});
        yield* TestHost.settle;
        return {
          replyBtns: root.all(Locator.attr("data-action", "reply")).length,
          threadBtns: root.all(Locator.attr("data-action", "thread")).length,
        };
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);
    };

    const blocked = await mountMenu(readOnlyChat);
    expect(blocked.replyBtns).toBe(0);
    expect(blocked.threadBtns).toBe(0);

    const allowed = await mountMenu(writableChat);
    expect(allowed.replyBtns).toBeGreaterThan(0);
    expect(allowed.threadBtns).toBeGreaterThan(0);
  });

  it("renders inspector loading, error, and retry states for members, pinned/starred, and threads", async () => {
    const { renderInspectorPanel } = await import("./inspector");
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const chat = {
      id: "rc:a:r1",
      accountId: "rc:a",
      source: "Rocket.Chat" as const,
      name: "General",
      type: "Channel",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };

    const renderPanel = (overrides: Record<string, unknown>) => {
      const Host = Html.component({
        name: "InspectorStateHost",
        props: Schema.Struct({}),
        model: Schema.Struct({}),
        message: Msg,
      }).make({
        init: () => ({}),
        update: ($) => $.model,
        view: (h) =>
          h.div.children(
            renderInspectorPanel(h, {
              panel: "members",
              chat,
              telegramDetailsTitle: "",
              telegramDetailsView: false,
              threadTypingStatus: "",
              historyMessages: [],
              memberNames: [],
              collection: [],
              loadingCollection: false,
              threadCursor: null,
              threadLoading: false,
              collectionTimeline: [],
              threadTimeline: [],
              threadComposer: false,
              ...(overrides as any),
            }),
          ),
      });
      return Effect.gen(function* () {
        const root = yield* TestHost.mount(Host, {});
        yield* TestHost.settle;
        return {
          text: root.text(),
          retryCollection: root.all(Locator.attr("data-action", "retry-collection")).length,
          retryThreads: root.all(Locator.attr("data-action", "retry-threads")).length,
        };
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);
    };

    const membersLoading = await renderPanel({ panel: "members", loadingCollection: true });
    expect(membersLoading.text).toContain("Loading members…");
    expect(membersLoading.text).not.toContain("No members");

    const membersError = await renderPanel({
      panel: "members",
      loadingCollection: false,
      collectionError: "Failed to load members",
    });
    expect(membersError.text).toContain("Failed to load members");
    expect(membersError.text).not.toContain("No members");
    expect(membersError.retryCollection).toBe(1);

    const pinnedLoading = await renderPanel({ panel: "pinned", loadingCollection: true });
    expect(pinnedLoading.text).toContain("Loading messages…");
    expect(pinnedLoading.text).not.toContain("No messages");

    const starredError = await renderPanel({
      panel: "starred",
      loadingCollection: false,
      collectionError: "Network timeout",
    });
    expect(starredError.text).toContain("Network timeout");
    expect(starredError.text).not.toContain("No messages");
    expect(starredError.retryCollection).toBe(1);

    const threadsError = await renderPanel({
      panel: "threads",
      threadsLoading: false,
      threadsList: [],
      threadsError: "Could not fetch threads",
    });
    expect(threadsError.text).toContain("Could not fetch threads");
    expect(threadsError.text).not.toContain("No threads in this room");
    expect(threadsError.retryThreads).toBe(1);
  });

  it("revokes staged file preview object URLs individually and in bulk", async () => {
    const { renderComposer, revokeAllFilePreviewUrls, revokeFilePreviewUrl } = await import(
      "./conversation"
    );
    revokeAllFilePreviewUrls();
    const created: string[] = [];
    const revoked: string[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = (() => {
      const url = `blob:test-${created.length + 1}`;
      created.push(url);
      return url;
    }) as typeof URL.createObjectURL;
    URL.revokeObjectURL = ((url: string) => {
      revoked.push(url);
    }) as typeof URL.revokeObjectURL;

    try {
      const f1 = new File(["a"], "one.png", { type: "image/png" });
      const f2 = new File(["b"], "two.png", { type: "image/png" });
      const Msg = UiSchema.TaggedEnum({ Noop: {} });
      const Host = Html.component({
        name: "BlobRevokeHost",
        props: Schema.Struct({}),
        model: Schema.Struct({}),
        message: Msg,
      }).make({
        init: () => ({}),
        update: ($) => $.model,
        view: (h) =>
          h.div.children(
            renderComposer(h, {
              draftKey: "tg:1",
              text: "",
              panel: "",
              historyMessages: [],
              hiddenKeyboard: "",
              replying: "",
              replyPreview: "",
              editing: "",
              emojiOpen: false,
              emojiView: false,
              stagedFiles: [f1, f2],
              recordingActive: false,
              mentionsView: false,
              busy: false,
              canRecord: false,
            }),
          ),
      });

      await Effect.gen(function* () {
        yield* TestHost.mount(Host, {});
        yield* TestHost.settle;
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

      expect(created).toEqual(["blob:test-1", "blob:test-2"]);

      revokeFilePreviewUrl(f1);
      expect(revoked).toEqual(["blob:test-1"]);

      // Revoking same file again is a no-op
      revokeFilePreviewUrl(f1);
      expect(revoked).toEqual(["blob:test-1"]);

      // Bulk revoke cleans remaining tracked URLs
      revokeAllFilePreviewUrls();
      expect(revoked).toEqual(["blob:test-1", "blob:test-2"]);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
    }
  });

  it("caches formatShortDate per calendar day and renders accurate date dividers across multiple days", async () => {
    const { formatShortDate } = await import("./conversation");
    const day1Morning = new Date(2026, 4, 10, 9, 15).getTime();
    const day1Evening = new Date(2026, 4, 10, 21, 45).getTime();
    const day2Morning = new Date(2026, 4, 11, 8, 0).getTime();

    expect(formatShortDate(day1Morning)).toBe(formatShortDate(day1Evening));
    expect(formatShortDate(day1Morning)).not.toBe(formatShortDate(day2Morning));

    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const Host = Html.component({
      name: "DateDividerHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            allChats: [],
            activeMenuId: "",
            rows: [
              {
                id: "d1a",
                chatId: "tg:1",
                author: "Alice",
                mine: false,
                kind: "text",
                text: "Morning",
                timestamp: day1Morning,
              },
              {
                id: "d1b",
                chatId: "tg:1",
                author: "Alice",
                mine: false,
                kind: "text",
                text: "Evening",
                timestamp: day1Evening,
              },
              {
                id: "d2a",
                chatId: "tg:1",
                author: "Bob",
                mine: false,
                kind: "text",
                text: "Next day",
                timestamp: day2Morning,
              },
            ],
          }),
        ),
    });

    const dividers = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const divs = root.all(Locator.tag("div")) as ReadonlyArray<{
        attrs?: Record<string, string>;
      }>;
      return {
        dateCount: divs.filter((el) => el.attrs?.class === "date").length,
        text: root.text(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(dividers.dateCount).toBe(2);
    expect(dividers.text).toContain(formatShortDate(day1Morning));
    expect(dividers.text).toContain(formatShortDate(day2Morning));
  });

  it("renders GFM tables, task lists, h4 headings, Rocket.Chat ~strike~, angle links, and inline custom/unicode emojis", async () => {
    const { rememberRocketCustomEmojis } = await import("../messages");
    rememberRocketCustomEmojis("rc-md", [{ name: "tak", extension: "png" }]);
    const rcChat: Chat = {
      id: "rc-md:r1",
      accountId: "rc-md",
      source: "Rocket.Chat",
      name: "Dev",
      type: "Channel",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const mdText = [
      "#### Параметры",
      "| Куда отправляем | Параметр | `paramCode` |",
      "| --- | :--- | ---: |",
      "| Условия | Валюта номинала | `currencyDenomination` |",
      "| Ограничения | Инструмент | `instrument` |",
      "",
      "- [x] Готово :tak: :face_with_eye_bags:",
      "- [ ] ~устарело~ <https://example.com/docs|Документация> и `:tak:`",
    ].join("\n");

    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const Host = Html.component({
      name: "RocketMarkdownHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat: rcChat,
            allChats: [rcChat],
            activeMenuId: "",
            rows: [
              {
                id: "md1",
                chatId: rcChat.id,
                author: "Alex",
                mine: true,
                kind: "text",
                text: mdText,
                timestamp: 1_700_000_000_000,
              },
            ],
          }),
        ),
    });

    const parsed = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      return {
        tables: root.all(Locator.tag("table")).length,
        headers: root.all(Locator.tag("th")).length,
        cells: root.all(Locator.tag("td")).length,
        codes: root.all(Locator.tag("code")).length,
        dels: root.all(Locator.tag("del")).length,
        links: root.all(Locator.tag("a")).map((a) => a.attrs?.["href"]),
        customImgs: root
          .all(Locator.tag("img"))
          .filter((img) => img.attrs?.["class"] === "md-custom-emoji")
          .map((img) => img.attrs?.["src"]),
        text: root.text(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(parsed.tables).toBe(1);
    expect(parsed.headers).toBe(3);
    expect(parsed.cells).toBe(6);
    expect(parsed.codes).toBe(4); // paramCode, currencyDenomination, instrument, :tak:
    expect(parsed.dels).toBe(1);
    expect(parsed.links).toEqual(["https://example.com/docs"]);
    expect(parsed.customImgs).toEqual(["/api/accounts/rc-md/rocket-emoji?name=tak"]);
    expect(parsed.text).toContain("🫩");
    expect(parsed.text).toContain(":tak:"); // preserved inside inline code
  });

  it("strips Rocket.Chat phantom quote link prefix and renders quote avatar, author, time, and full text", async () => {
    const rcChat: Chat = {
      id: "rc-q:room1",
      accountId: "rc-q",
      source: "Rocket.Chat",
      name: "Ops",
      type: "Channel",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const Host = Html.component({
      name: "RocketQuoteHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat: rcChat,
            allChats: [rcChat],
            activeMenuId: "",
            rows: [
              {
                id: "q1",
                chatId: rcChat.id,
                author: "Соловьев Артем",
                mine: false,
                kind: "text",
                text: "[ ](https://chat.example.com/group/ops?msg=orig123) ",
                timestamp: 1_700_000_060_000,
                raw: {
                  attachments: [
                    {
                      author_name: "Могутов Евгений",
                      author_icon: "/avatar/mogutovev",
                      message_link: "https://chat.example.com/group/ops?msg=orig123",
                      ts: "2026-12-03T09:03:00.000Z",
                      text: "Первая строка\nВторая строка\nТретья строка",
                    },
                  ],
                },
              },
            ],
          }),
        ),
    });

    const res = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const allLinks = root.all(Locator.tag("a"));
      return {
        nonQuoteLinks: allLinks.filter((a) => !a.attrs?.class?.includes("rc-quote-link")).length,
        quoteLinks: allLinks
          .filter((a) => a.attrs?.class?.includes("rc-quote-link"))
          .map((a) => a.attrs?.href),
        quoteAvatars: root
          .all(Locator.tag("img"))
          .map((img) => img.attrs?.["src"])
          .filter((src) => src?.includes("mogutovev")),
        times: root.all(Locator.tag("time")).length,
        text: root.text(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(res.nonQuoteLinks).toBe(0);
    expect(res.quoteLinks).toEqual(["https://chat.example.com/group/ops?msg=orig123"]);
    expect(res.quoteAvatars).toEqual(["/api/accounts/rc-q/rocket-avatar?u=mogutovev"]);
    expect(res.times).toBeGreaterThanOrEqual(2); // hover time + quote time
    expect(res.text).toContain("Могутов Евгений");
    expect(res.text).toContain("Третья строка");
  });

  it("treats delivered Rocket.Chat messages without raw.unread as read (check-check) and raw.unread=true as sent (check)", async () => {
    const rcChat: Chat = {
      id: "rc-read:dm1",
      accountId: "rc-read",
      source: "Rocket.Chat",
      name: "Denis",
      type: "Direct message",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const Host = Html.component({
      name: "RocketReadReceiptHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat: rcChat,
            allChats: [rcChat],
            activeMenuId: "",
            rows: [
              {
                id: "m-read",
                chatId: rcChat.id,
                author: "You",
                mine: true,
                kind: "text",
                text: "Already read",
                timestamp: 1_700_000_000_000,
                raw: { _id: "m-read" },
              },
              {
                id: "m-unread",
                chatId: rcChat.id,
                author: "You",
                mine: true,
                kind: "text",
                text: "Not read yet",
                timestamp: 1_700_000_010_000,
                raw: { _id: "m-unread", unread: true },
              },
            ],
          }),
        ),
    });

    const receipts = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      return {
        readCount: root.all(Locator.attr("aria-label", "Read")).length,
        sentCount: root.all(Locator.attr("aria-label", "Sent")).length,
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(receipts.readCount).toBe(1);
    expect(receipts.sentCount).toBe(1);
  });

  it("exposes Reply (quote) in both chat and thread scopes for Rocket.Chat, plus Reply in thread in chat scope", async () => {
    const rcChat: Chat = {
      id: "rc-reply:g1",
      accountId: "rc-reply",
      source: "Rocket.Chat",
      name: "Ops",
      type: "Private room",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const msg = {
      id: "m1",
      chatId: rcChat.id,
      author: "Alice",
      mine: false,
      kind: "text",
      text: "Заполните пж",
      timestamp: 1_700_000_000_000,
    };
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const Host = Html.component({
      name: "RocketReplyActionsHost",
      props: Schema.Struct({ scope: Schema.Literals(["chat", "thread"]) }),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: h.props.scope,
            chat: rcChat,
            allChats: [rcChat],
            activeMenuId: "m1",
            rows: [msg],
          }),
        ),
    });

    const chatActions = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, { scope: "chat" });
      yield* TestHost.settle;
      return {
        replyButtons: root.all(Locator.attr("data-action", "reply")).length,
        threadButtons: root.all(Locator.attr("data-action", "thread")).length,
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    const threadActions = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, { scope: "thread" });
      yield* TestHost.settle;
      return {
        replyButtons: root.all(Locator.attr("data-action", "reply")).length,
        threadButtons: root.all(Locator.attr("data-action", "thread")).length,
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(chatActions.replyButtons).toBe(2); // hover button + menu item
    expect(chatActions.threadButtons).toBe(2); // hover button + menu item
    expect(threadActions.replyButtons).toBe(2); // hover button + menu item inside thread too!
    expect(threadActions.threadButtons).toBe(0);
  });

  it("keeps sidebar and timeline read receipts strictly in sync even when snapshot lastMessage lags behind timeline head or uploads", async () => {
    const {
      isNewerMessageRef,
      isOutgoingMessageRead,
      reconcileChatWithTimelineHead,
    } = await import("../messages");
    const { renderSidebar } = await import("./sidebar");

    // Stale snapshot chat: summary already updated to photo caption, but lastMessage.id still points
    // to previous already-read message 1330344 (<= readOutboxMaxId 1330344).
    const staleChat: Chat = {
      id: "tg-1:u:42",
      accountId: "tg-1",
      source: "Telegram",
      name: "Daria Belik",
      type: "Direct message",
      summary: "но выбранная архитектура помогает",
      unread: 0,
      readOutboxMaxId: 1330344,
      muted: false,
      archived: false,
      timestamp: 1796550074500,
      lastMessage: {
        id: "1330344",
        mine: true,
        timestamp: 1796549975000,
      },
    };
    const timelineHead = {
      id: "1330345",
      chatId: staleChat.id,
      author: "You",
      mine: true,
      kind: "image",
      text: "но выбранная архитектура помогает",
      timestamp: 1796550074000,
    };

    // Numeric Telegram ID comparison beats 1-second timestamp ties / millisecond drift
    expect(isNewerMessageRef(timelineHead, staleChat.lastMessage)).toBe(true);
    expect(isNewerMessageRef({ id: "1330345", timestamp: 1796550074000 }, { id: "1330344", timestamp: 1796550074000 })).toBe(true);
    // Pending synthetic IDs can NEVER show as Read
    expect(isOutgoingMessageRead({ id: "upload:123", delivery: "sending" }, staleChat)).toBe(false);
    expect(isOutgoingMessageRead({ id: "outbox:abc" }, staleChat)).toBe(false);

    const reconciled = reconcileChatWithTimelineHead(staleChat, timelineHead);
    expect(reconciled.lastMessage?.id).toBe("1330345");
    // Single source of truth: both sidebar and timeline evaluate Sent (false), NOT Read (true)
    expect(isOutgoingMessageRead(timelineHead, reconciled)).toBe(false);
    expect(isOutgoingMessageRead(reconciled.lastMessage!, reconciled)).toBe(false);

    // Mount both sidebar and timeline side-by-side and assert exact receipt parity
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const PairHost = Html.component({
      name: "ReadReceiptParityHost",
      props: Schema.Struct({ readOutboxMaxId: Schema.Number }),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) => {
        const chat = reconcileChatWithTimelineHead(
          { ...staleChat, readOutboxMaxId: h.props.readOutboxMaxId },
          timelineHead,
        );
        return h.div.children(
          renderSidebar(h, {
            chats: [chat],
            accounts: [],
            availableFolders: [],
            selectedChat: chat,
            activeChatId: chat.id,
            accountFilter: "",
            folderFilter: "",
            archiveView: false,
            query: "",
            initialized: true,
            pendingPreviews: new Map(),
            windowRange: { start: 0, end: 1, before: 0, after: 0 },
            topicsEnabled: false,
            topicsView: false,
            searchOpen: false,
            searchPanelView: false,
          }),
          h.div.class("timeline").children(
            ...renderTimeline(h, {
              scope: "chat",
              chat,
              allChats: [chat],
              activeMenuId: "",
              rows: [timelineHead],
            }),
          ),
        );
      },
    });

    const readReceipts = (root: { all: (loc: any) => readonly unknown[] }) => {
      const spans = root.all(Locator.tag("span")) as Array<{ attrs?: Record<string, string> }>;
      const sidebar = spans.find((s) => (s.attrs?.class || "").includes("room-receipt"));
      const timeline = spans.find((s) => (s.attrs?.class || "").includes("read-ticks"));
      return {
        sidebarReceipt: sidebar?.attrs?.["aria-label"],
        timelineReceipt: timeline?.attrs?.["aria-label"],
      };
    };

    const beforeRead = await Effect.gen(function* () {
      const root = yield* TestHost.mount(PairHost, { readOutboxMaxId: 1330344 });
      yield* TestHost.settle;
      return readReceipts(root);
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(beforeRead).toEqual({ sidebarReceipt: "Sent", timelineReceipt: "Sent" });

    const afterRead = await Effect.gen(function* () {
      const root = yield* TestHost.mount(PairHost, { readOutboxMaxId: 1330345 });
      yield* TestHost.settle;
      return readReceipts(root);
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(afterRead).toEqual({ sidebarReceipt: "Read", timelineReceipt: "Read" });
  });

  it("invariant: entering a chat never changes its sidebar preview for any Telegram or Rocket.Chat message type", async () => {
    const { formatMessagePreview } = await import("../../shared/message-preview.mjs");
    const { messagePreview, reconcileChatWithTimelineHead } = await import("../messages");
    const { rocketMessage } = await import("../../server/rocket-provider.mjs");

    const telegramSamples: Array<{ label: string; msg: any; expected: string }> = [
      {
        label: "photo with synthetic filename",
        msg: {
          id: "3347",
          chatId: "tg-1:c:3895509677",
          author: "Gray",
          text: "",
          kind: "photo",
          fileName: "photo-5235771382908526479.jpg",
          media: { kind: "photo", name: "photo-5235771382908526479.jpg", mimeType: "image/jpeg" },
          timestamp: 1_765_000_000_000,
          mine: false,
        },
        expected: "Photo",
      },
      {
        label: "video with duration and synthetic filename",
        msg: {
          id: "3346",
          chatId: "tg-1:c:3895509677",
          author: "Gray",
          text: "",
          kind: "video",
          fileName: "-1392131971045039866.mp4",
          media: { kind: "video", name: "-1392131971045039866.mp4", duration: 65 },
          timestamp: 1_765_000_000_000,
          mine: false,
        },
        expected: "Video · 1:05",
      },
      {
        label: "video with caption",
        msg: {
          id: "3348",
          chatId: "tg-1:c:3895509677",
          author: "Gray",
          text: "В мире близоруких всё — кошки",
          kind: "video",
          fileName: "-1392131971045039866.mp4",
          media: { kind: "video", name: "-1392131971045039866.mp4", duration: 65 },
          timestamp: 1_765_000_000_000,
          mine: false,
        },
        expected: "В мире близоруких всё — кошки",
      },
      {
        label: "round video message",
        msg: {
          id: "3349",
          chatId: "tg-1:c:3895509677",
          author: "Gray",
          text: "",
          kind: "round-video",
          fileName: "round.mp4",
          media: { kind: "round-video", duration: 12 },
          timestamp: 1_765_000_000_000,
          mine: false,
        },
        expected: "Video message · 0:12",
      },
      {
        label: "voice message",
        msg: {
          id: "3350",
          chatId: "tg-1:c:3895509677",
          author: "Gray",
          text: "",
          kind: "voice",
          fileName: "voice.ogg",
          media: { kind: "voice", duration: 9 },
          timestamp: 1_765_000_000_000,
          mine: false,
        },
        expected: "Voice message · 0:09",
      },
      {
        label: "animation GIF",
        msg: {
          id: "3351",
          chatId: "tg-1:c:3895509677",
          author: "Gray",
          text: "",
          kind: "animation",
          fileName: "anim.mp4",
          media: { kind: "animation", name: "anim.mp4" },
          timestamp: 1_765_000_000_000,
          mine: false,
        },
        expected: "GIF",
      },
      {
        label: "sticker",
        msg: {
          id: "3352",
          chatId: "tg-1:c:3895509677",
          author: "Gray",
          text: "",
          kind: "sticker",
          fileName: "sticker.webp",
          media: { kind: "sticker", name: "sticker.webp" },
          timestamp: 1_765_000_000_000,
          mine: false,
        },
        expected: "Sticker",
      },
      {
        label: "document file",
        msg: {
          id: "3353",
          chatId: "tg-1:c:3895509677",
          author: "Gray",
          text: "",
          kind: "file",
          fileName: "report.pdf",
          media: { kind: "file", name: "report.pdf" },
          timestamp: 1_765_000_000_000,
          mine: false,
        },
        expected: "report.pdf",
      },
      {
        label: "poll",
        msg: {
          id: "3354",
          chatId: "tg-1:c:3895509677",
          author: "Gray",
          text: "",
          kind: "poll",
          poll: { question: "Lunch?", quiz: false, options: [] },
          timestamp: 1_765_000_000_000,
          mine: false,
        },
        expected: "Poll: Lunch?",
      },
      {
        label: "story",
        msg: {
          id: "3355",
          chatId: "tg-1:c:3895509677",
          author: "Gray",
          text: "",
          kind: "story",
          story: { authorName: "Daria" },
          timestamp: 1_765_000_000_000,
          mine: false,
        },
        expected: "Story · Daria",
      },
    ];

    for (const { label, msg, expected } of telegramSamples) {
      const serverSummary = formatMessagePreview(msg);
      expect(serverSummary, label).toBe(expected);
      expect(messagePreview(msg), label).toBe(expected);

      const chatBeforeOpen: Chat = {
        id: msg.chatId,
        accountId: "tg-1",
        source: "Telegram",
        name: "Memes veterans",
        type: "Group",
        summary: serverSummary,
        unread: 0,
        muted: true,
        archived: false,
        timestamp: msg.timestamp,
        lastMessage: { id: msg.id, mine: msg.mine, timestamp: msg.timestamp },
      };
      const chatAfterOpen = reconcileChatWithTimelineHead(chatBeforeOpen, msg);
      expect(chatAfterOpen.summary, `entering chat changed summary for ${label}`).toBe(
        chatBeforeOpen.summary,
      );
    }

    // Rocket.Chat photo upload & quoted reply: server rocketMessage + formatMessagePreview must match timeline head!
    const rcPhotoRaw = {
      _id: "rc-p1",
      rid: "room-1",
      msg: "",
      ts: new Date(1_765_000_000_000).toISOString(),
      u: { _id: "u2", username: "alice", name: "Alice" },
      file: { _id: "f1", name: "screenshot-123.png", type: "image/png" },
      attachments: [
        { title: "screenshot-123.png", title_link: "/file-upload/f1/screenshot-123.png", image_url: "/file-upload/f1/screenshot-123.png" },
      ],
    };
    const rcPhotoMsg = { ...rocketMessage(rcPhotoRaw, "u1", "rc-1"), chatId: "rc-1:room-1" };
    const rcPhotoSummary = formatMessagePreview(rcPhotoMsg);
    expect(rcPhotoSummary).toBe("Photo");
    const rcChatBefore: Chat = {
      id: "rc-1:room-1",
      accountId: "rc-1",
      source: "Rocket.Chat",
      name: "general",
      type: "Channel",
      summary: rcPhotoSummary,
      unread: 0,
      muted: false,
      archived: false,
      timestamp: rcPhotoMsg.timestamp,
      lastMessage: { id: rcPhotoMsg.id, mine: false, timestamp: rcPhotoMsg.timestamp },
    };
    expect(reconcileChatWithTimelineHead(rcChatBefore, rcPhotoMsg as any).summary).toBe(
      rcChatBefore.summary,
    );
  });

  it("renderComposer shows clear Replace media controls when editing a Telegram media message", async () => {
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const replacement = new File([new Uint8Array([137, 80, 78, 71])], "fixed.png", {
      type: "image/png",
    });
    const mountComposer = (stagedFiles: File[], text: string, album = false) => {
      const Host = Html.component({
        name: "EditMediaComposerHost",
        props: Schema.Struct({}),
        model: Schema.Struct({}),
        message: Msg,
      }).make({
        init: () => ({}),
        update: ($) => $.model,
        view: (h) =>
          h.div.children(
            renderComposer(h, {
              draftKey: '["tg:u:1","","m-photo"]',
              text,
              panel: "",
              historyMessages: [],
              hiddenKeyboard: "",
              replying: "",
              replyPreview: "",
              editing: "m-photo",
              editingMedia: {
                kind: "photo",
                name: "old.jpg",
                thumbUrl: "/api/chats/tg%3Au%3A1/messages/m-photo/attachment?v=1",
                replaceable: true,
              },
              editAlbum: album ? ["first", "second"].map((id) => ({
                id, kind: "photo", thumbUrl: "/" + id, replaceable: true, selected: id === "second",
              })) : undefined,
              emojiOpen: false,
              emojiView: false,
              stagedFiles,
              stagedFileModes: new Map(stagedFiles.map((f) => [f, "media" as const])),
              supportsMediaToggle: true,
              recordingActive: false,
              mentionsView: false,
              busy: false,
              canRecord: false,
            }),
          ),
      });
      return Effect.gen(function* () {
        const root = yield* TestHost.mount(Host, {});
        yield* TestHost.settle;
        const thumb = root.all(Locator.tag("img")).find((n) => n.attrs?.class === "edit-media-thumb");
        const fileInput = root.all(Locator.attr("name", "attachment"))[0];
        const submitBtn = root.all(Locator.attr("type", "submit"))[0];
        return {
          text: root.text(),
          replaceBtns: root.all(Locator.attr("data-action", "replace-edit-media")).length,
          addBtns: root.all(Locator.attr("data-action", "attach")).length,
          thumbSrc: thumb?.attrs?.src,
          parts: root.all(Locator.attr("data-action", "select-edit-media"))
            .map((node) => [node.attrs?.["data-value"], node.attrs?.["aria-pressed"]]),
          fileInputMultiple: fileInput?.attrs?.multiple,
          submitDisabled: submitBtn?.attrs?.disabled,
          cropBtns: root.all(Locator.attr("data-action", "edit-image")).length,
        };
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);
    };

    const albumEdit = await mountComposer([], "Caption", true);
    expect(albumEdit.parts).toEqual([["first", "false"], ["second", "true"]]);
    expect(albumEdit.text).toContain("Edit album");
    expect(albumEdit.text).toContain("Replace photo 2");
    expect(albumEdit.text).toContain("Photo 2 of 2");
    expect(albumEdit.text).toContain("Save");
    expect(albumEdit.replaceBtns).toBe(1);

    const beforeStage = await mountComposer([], "");
    expect(beforeStage.text).toContain("Edit photo");
    expect(beforeStage.text).toContain("Replace media");
    expect(beforeStage.replaceBtns).toBe(1);
    expect(beforeStage.thumbSrc).toBe("/api/chats/tg%3Au%3A1/messages/m-photo/attachment?v=1");
    expect(beforeStage.fileInputMultiple).toBeUndefined();
    expect(beforeStage.submitDisabled).toBeUndefined(); // empty caption allowed on media edit

    const afterStage = await mountComposer([replacement], "");
    expect(afterStage.text).toContain("Replacing photo");
    expect(afterStage.text).toContain("Change media");
    expect(afterStage.addBtns).toBe(0); // + Add hidden during single-media edit
    expect(afterStage.cropBtns).toBeGreaterThan(0); // Image Editor available on replacement photo
    expect(afterStage.submitDisabled).toBeUndefined();
  });

  it("preserves cache-busting ?v= query param when deriving Telegram video poster URLs", async () => {
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const tgChat: Chat = {
      id: "tg:u:1",
      accountId: "tg",
      source: "Telegram",
      name: "Alice",
      type: "Direct message",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const editedVideo: Message = {
      id: "m-vid",
      chatId: tgChat.id,
      author: "You",
      mine: true,
      kind: "video",
      text: "updated clip",
      timestamp: 1_765_000_000_000,
      editedAt: 1_765_000_050_000,
      attachment: "/api/chats/tg%3Au%3A1/messages/m-vid/attachment?v=1765000050-clip2",
      media: { kind: "video", name: "clip2.mp4", mimeType: "video/mp4", width: 640, height: 360, duration: 12 },
    };
    const Host = Html.component({
      name: "EditedVideoTimelineHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Msg,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            scope: "chat",
            chat: tgChat,
            allChats: [tgChat],
            activeMenuId: "",
            rows: [editedVideo],
          }),
        ),
    });
    const res = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const vid = root.all(Locator.tag("video"))[0];
      return {
        src: vid?.attrs?.src,
        poster: vid?.attrs?.poster,
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(res.src).toContain("?v=1765000050-clip2");
    expect(res.poster).toContain("?v=1765000050-clip2&fileId=thumb");
    expect(res.poster).not.toContain("?fileId=thumb");
  });

  it("chatShareLink and Chat Details expose copyable user/bot links and keep Notifications in one cohesive card", async () => {
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const botChat: Chat = {
      id: "tg-1:u:8214003197",
      accountId: "tg-1",
      source: "Telegram",
      name: "ShadowNET VPN",
      type: "Bot",
      username: "ShadowNetVpnBot",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const dmNoUsername: Chat = {
      ...botChat,
      id: "tg-1:u:415663321",
      name: "Private User",
      type: "Direct message",
      username: undefined,
    };
    const privateGroup: Chat = {
      ...botChat,
      id: "tg-1:c:999",
      name: "Private Group",
      type: "Group",
      username: undefined,
    };

    expect(chatShareLink(botChat)).toEqual({
      url: "https://t.me/ShadowNetVpnBot",
      label: "@ShadowNetVpnBot",
      handle: "ShadowNetVpnBot",
    });
    expect(chatShareLink(dmNoUsername)).toEqual({
      url: "tg://user?id=415663321",
      label: "tg://user?id=415663321",
    });
    expect(chatShareLink(privateGroup)).toBeUndefined();

    const mountInspector = (copiedChatLinkId: string) => {
      const Host = Html.component({
        name: "InspectorDetailsHost",
        props: Schema.Struct({}),
        model: Schema.Struct({}),
        message: Msg,
      }).make({
        init: () => ({}),
        update: ($) => $.model,
        view: (h) =>
          h.div.children(
            renderInspectorPanel(h, {
              panel: "details",
              chat: botChat,
              copiedChatLinkId,
              chatNotificationsSummary: "Inherit",
              chatNotificationsView: ChatNotificationsCard(h, {
                key: "notif",
                props: {
                  muted: false,
                  muteUntil: null,
                  mode: "",
                  previews: "",
                  advancedChatId: botChat.id,
                  advancedSummary: "Inherit",
                },
              }),
              telegramDetailsTitle: "",
              telegramDetailsView: false,
              threadTypingStatus: "",
              historyMessages: [],
              memberNames: [],
              collection: [],
              loadingCollection: false,
              threadCursor: null,
              threadLoading: false,
              collectionTimeline: [],
              threadTimeline: [],
              threadComposer: false,
            }),
          ),
      });
      return Effect.gen(function* () {
        const root = yield* TestHost.mount(Host, {});
        yield* TestHost.settle;
        return {
          text: root.text(),
          copyBtns: root.all(Locator.attr("data-action", "copy-chat-link")).length,
          advancedBtns: root.all(Locator.attr("data-action", "open-chat-notifications")).length,
          legacyOverlapCards: root
            .all(Locator.tag("div"))
            .filter((n) => (n.attrs?.class ?? "").includes("notif-advanced-link-card")).length,
        };
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);
    };

    const idle = await mountInspector("");
    expect(idle.copyBtns).toBe(2); // header @username pill + Actions row
    expect(idle.text).toContain("@ShadowNetVpnBot");
    expect(idle.text).toContain("Copy link");
    expect(idle.text).toContain("Exceptions, schedule & AI");
    expect(idle.advancedBtns).toBe(1);
    expect(idle.legacyOverlapCards).toBe(0);

    const copied = await mountInspector(botChat.id);
    expect(copied.text).toContain("Link copied");
  });

  it("detects when open conversation timeline lags behind chat list head for both Telegram and Rocket.Chat", async () => {
    const { isTimelineBehindChatHead } = await import("../messages");

    const tgChat = {
      source: "Telegram" as const,
      lastMessage: { id: "1331039", mine: false, timestamp: 1796632300000 },
    };
    const staleTgTimeline = [
      { id: "1331037", timestamp: 1796632200000 },
      { id: "1331038", timestamp: 1796632245000 },
    ];
    expect(isTimelineBehindChatHead(tgChat, staleTgTimeline)).toBe(true);
    expect(
      isTimelineBehindChatHead(tgChat, [
        ...staleTgTimeline,
        { id: "1331039", timestamp: 1796632300000 },
      ]),
    ).toBe(false);
    // Timeline already ahead of sidebar must not report behind
    expect(
      isTimelineBehindChatHead(tgChat, [
        ...staleTgTimeline,
        { id: "1331040", timestamp: 1796632350000 },
      ]),
    ).toBe(false);
    // Pending/synthetic sidebar lastMessage must not trigger false reload
    expect(
      isTimelineBehindChatHead(
        { source: "Telegram", lastMessage: { id: "outbox:abc", delivery: "sending", timestamp: 1796632400000 } },
        staleTgTimeline,
      ),
    ).toBe(false);

    const rcChat = {
      source: "Rocket.Chat" as const,
      lastMessage: { id: "rc-msg-2", mine: false, timestamp: 1796632300000 },
    };
    expect(
      isTimelineBehindChatHead(rcChat, [{ id: "rc-msg-1", timestamp: 1796632200000 }]),
    ).toBe(true);
    expect(
      isTimelineBehindChatHead(rcChat, [{ id: "rc-msg-2", timestamp: 1796632300000 }]),
    ).toBe(false);
  });

  it("renders optimistic uploading image blob and pending file bubbles immediately", async () => {
    const chat: Chat = {
      id: "tg-1:u:1",
      accountId: "tg-1",
      source: "Telegram",
      name: "Alice",
      type: "Direct message",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const optimisticPhoto: Message = {
      id: "upload:req-img",
      requestId: "req-img",
      chatId: chat.id,
      author: "You",
      mine: true,
      timestamp: 1796632400000,
      kind: "image",
      text: "look at this",
      fileName: "screenshot.png",
      attachment: "blob:http://127.0.0.1:4288/test-preview",
      media: { kind: "image", name: "screenshot.png", mimeType: "image/png", size: 42000 },
      delivery: "sending",
    };
    const optimisticFile: Message = {
      id: "upload:req-doc",
      requestId: "req-doc",
      chatId: chat.id,
      author: "You",
      mine: true,
      timestamp: 1796632401000,
      kind: "file",
      text: "",
      fileName: "report.pdf",
      media: { kind: "file", name: "report.pdf", mimeType: "application/pdf", size: 102400 },
      delivery: "sending",
    };
    const Host = Html.component({
      name: "OptimisticUploadPreviewHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            rows: [
              optimisticPhoto, optimisticFile,
              ...[100, 25, undefined].map((uploadPercent, i) => ({
                ...optimisticPhoto, id: "upload:album:" + i, groupedId: "album",
                attachment: "blob:http://localhost/image-" + i, uploadPercent,
                text: i === 0 ? "Caption" : "",
              })),
            ],
            scope: "chat",
            chat,
            allChats: [chat],
            activeMenuId: "",
          }),
        ),
    });
    const result = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const imgs = root.all(Locator.tag("img")).map((n) => n.attrs?.src);
      const statuses = root.all(Locator.attr("role", "progressbar"))
        .map((node) => node.attrs?.["aria-valuetext"]);
      return { text: root.text(), imgs, statuses };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(result.statuses).toEqual(["Uploaded", "25%", "Waiting"]);
    expect(result.imgs.slice(-3)).toEqual([0, 1, 2].map((i) => "blob:http://localhost/image-" + i));
    expect(result.imgs).toContain("blob:http://127.0.0.1:4288/test-preview");
    expect(result.text).toContain("look at this");
    expect(result.text).toContain("report.pdf");
    expect(result.text).toContain("Uploading…");
  });

  it("builds, parses, and resolves Rocket.Chat room, thread, and reply links across channels, groups, DMs, and subpaths", async () => {
    const { buildRocketLink, findRocketChatForLink, parseRocketLink } = await import(
      "../rocket-links"
    );
    const accounts = [
      { id: "rc-1", source: "Rocket.Chat" as const, url: "https://chat.bcs.ru/" },
      { id: "rc-sub", source: "Rocket.Chat" as const, url: "https://corp.example.com/rocketchat/" },
      { id: "tg-1", source: "Telegram" as const },
    ];
    const channel: Chat = {
      id: "rc-1:rid-chan",
      accountId: "rc-1",
      source: "Rocket.Chat",
      name: "Общий канал",
      slug: "general",
      type: "Channel",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const privateRoom: Chat = {
      id: "rc-1:rid-priv",
      accountId: "rc-1",
      source: "Rocket.Chat",
      name: "Команда СП Продукт",
      slug: "team-sp-product",
      type: "Private room",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const dm: Chat = {
      id: "rc-1:rid-dm-123",
      accountId: "rc-1",
      source: "Rocket.Chat",
      name: "Иван Иванов",
      slug: "i.ivanov",
      avatar: "/api/accounts/rc-1/rocket-avatar?u=i.ivanov",
      type: "Direct message",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const subRoom: Chat = {
      id: "rc-sub:rid-sub",
      accountId: "rc-sub",
      source: "Rocket.Chat",
      name: "Ops",
      slug: "ops-team",
      type: "Private room",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const chats = [channel, privateRoom, dm, subRoom];

    const threadUrl = buildRocketLink(accounts[0]!.url, privateRoom, { threadId: "tRoot1" });
    expect(threadUrl).toBe("https://chat.bcs.ru/group/team-sp-product/thread/tRoot1");
    const parsedThread = parseRocketLink(threadUrl!, accounts);
    expect(parsedThread).toEqual({
      accountId: "rc-1",
      kind: "group",
      target: "team-sp-product",
      threadId: "tRoot1",
    });
    expect(findRocketChatForLink(parsedThread!, chats)?.id).toBe(privateRoom.id);

    const replyUrl = buildRocketLink(accounts[0]!.url, channel, {
      threadId: "tRoot2",
      messageId: "rep99",
    });
    expect(replyUrl).toBe("https://chat.bcs.ru/channel/general/thread/tRoot2/rep99");
    const parsedReply = parseRocketLink(replyUrl!, accounts);
    expect(parsedReply).toEqual({
      accountId: "rc-1",
      kind: "channel",
      target: "general",
      threadId: "tRoot2",
      messageId: "rep99",
    });
    expect(findRocketChatForLink(parsedReply!, chats)?.id).toBe(channel.id);

    const dmThreadUrl = buildRocketLink(accounts[0]!.url, dm, { threadId: "tDm1" });
    expect(dmThreadUrl).toBe("https://chat.bcs.ru/direct/rid-dm-123/thread/tDm1");
    expect(findRocketChatForLink(parseRocketLink(dmThreadUrl!, accounts)!, chats)?.id).toBe(dm.id);

    // Incoming DM link using peer username instead of rid also resolves cleanly
    const dmByUsername = parseRocketLink(
      "https://chat.bcs.ru/direct/i.ivanov/thread/tDm1?msg=rep2",
      accounts,
    );
    expect(dmByUsername).toEqual({
      accountId: "rc-1",
      kind: "direct",
      target: "i.ivanov",
      threadId: "tDm1",
      messageId: "rep2",
    });
    expect(findRocketChatForLink(dmByUsername!, chats)?.id).toBe(dm.id);

    // Subpath-hosted Rocket.Chat server
    const subUrl = buildRocketLink(accounts[1]!.url, subRoom, { messageId: "m42" });
    expect(subUrl).toBe("https://corp.example.com/rocketchat/group/ops-team?msg=m42");
    const parsedSub = parseRocketLink(subUrl!, accounts);
    expect(parsedSub).toEqual({
      accountId: "rc-sub",
      kind: "group",
      target: "ops-team",
      messageId: "m42",
    });
    expect(findRocketChatForLink(parsedSub!, chats)?.id).toBe(subRoom.id);

    // Unknown hosts & non-room routes are ignored
    expect(parseRocketLink("https://other.example.com/group/team-sp-product/thread/t1", accounts)).toBeUndefined();
    expect(parseRocketLink("https://chat.bcs.ru/admin/settings", accounts)).toBeUndefined();
    expect(parseRocketLink("https://chat.bcs.ru/group/team-sp-product/files/f1", accounts)).toBeUndefined();

    // chatShareLink works for Rocket.Chat when accountUrl is provided, and stays undefined without it
    expect(chatShareLink(privateRoom)).toBeUndefined();
    expect(chatShareLink(privateRoom, accounts[0]!.url)).toEqual({
      url: "https://chat.bcs.ru/group/team-sp-product",
      label: "chat.bcs.ru/group/team-sp-product",
    });
  });

  it("renders Copy thread link button in Thread header and Copy link actions in Rocket.Chat message menu", async () => {
    const Msg = UiSchema.TaggedEnum({ Noop: {} });
    const rcChat: Chat = {
      id: "rc-1:rid-priv",
      accountId: "rc-1",
      source: "Rocket.Chat",
      name: "Команда СП Продукт",
      slug: "team-sp-product",
      type: "Private room",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const mountThreadHeader = (threadShareUrl: string | undefined, threadLinkCopied: boolean) => {
      const Host = Html.component({
        name: "ThreadHeaderCopyHost",
        props: Schema.Struct({}),
        model: Schema.Struct({}),
        message: Msg,
      }).make({
        init: () => ({}),
        update: ($) => $.model,
        view: (h) =>
          h.div.children(
            renderInspectorPanel(h, {
              panel: "thread",
              chat: rcChat,
              accountUrl: "https://chat.bcs.ru",
              threadId: "tRoot1",
              threadShareUrl,
              threadLinkCopied,
              telegramDetailsTitle: "",
              telegramDetailsView: false,
              threadTypingStatus: "",
              historyMessages: [],
              memberNames: [],
              collection: [],
              loadingCollection: false,
              threadCursor: null,
              threadLoading: false,
              collectionTimeline: [],
              threadTimeline: [],
              threadComposer: false,
            }),
          ),
      });
      return Effect.gen(function* () {
        const root = yield* TestHost.mount(Host, {});
        yield* TestHost.settle;
        const btns = root.all(Locator.attr("data-action", "copy-thread-link"));
        const iconPaths = root
          .all(Locator.tag("svg"))
          .filter((svg) => (svg.attrs?.class ?? "").includes("icon"))
          .map((svg) => svg.children?.length ?? 0);
        return {
          count: btns.length,
          value: btns[0]?.attrs?.["data-value"],
          label: btns[0]?.attrs?.["aria-label"],
          cls: btns[0]?.attrs?.class ?? "",
          iconPaths,
        };
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);
    };

    const idle = await mountThreadHeader(
      "https://chat.bcs.ru/group/team-sp-product/thread/tRoot1",
      false,
    );
    expect(idle.count).toBe(1);
    expect(idle.value).toBe("tRoot1");
    expect(idle.label).toBe("Copy thread link");
    expect(idle.cls).not.toContain("copied");
    expect(idle.iconPaths.every((n) => n > 0)).toBe(true);

    const copied = await mountThreadHeader(
      "https://chat.bcs.ru/group/team-sp-product/thread/tRoot1",
      true,
    );
    expect(copied.count).toBe(1);
    expect(copied.label).toBe("Thread link copied");
    expect(copied.cls).toContain("copied");

    const hidden = await mountThreadHeader(undefined, false);
    expect(hidden.count).toBe(0);

    // Rocket.Chat message menu exposes Copy thread link on thread roots and Copy link on plain messages
    const rootMsg: Message = {
      id: "tRoot1",
      chatId: rcChat.id,
      author: "Alice",
      mine: false,
      timestamp: 1796632400000,
      kind: "text",
      text: "Thread root",
      raw: { tcount: 3 },
    };
    const MenuHost = Html.component({
      name: "RocketMenuCopyLinkHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            rows: [rootMsg],
            scope: "chat",
            chat: rcChat,
            allChats: [rcChat],
            activeMenuId: "tRoot1",
          }),
        ),
    });
    const menuRes = await Effect.gen(function* () {
      const root = yield* TestHost.mount(MenuHost, {});
      yield* TestHost.settle;
      const btn = root.all(Locator.attr("data-action", "copy-message-link"));
      return {
        count: btn.length,
        value: btn[0]?.attrs?.["data-value"],
        text: root.text(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(menuRes.count).toBe(1);
    expect(menuRes.value).toBe("tRoot1");
    expect(menuRes.text).toContain("Copy thread link");
  });

  it("renders Forwarded from as a clickable jump button when source peer/username is known and plain text when hidden", async () => {
    const tgChat: Chat = {
      id: "tg-1:c:555",
      accountId: "tg-1",
      source: "Telegram",
      name: "WoW veterans",
      type: "Group",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const channelForward: Message = {
      id: "100",
      chatId: tgChat.id,
      author: "Alice",
      mine: false,
      timestamp: 1796632400000,
      kind: "text",
      text: "RTX 5090",
      forwardedFrom: {
        name: "Абу",
        peerId: "c:9001",
        messageId: 4231,
        username: "abu_channel",
      },
    };
    const hiddenForward: Message = {
      id: "101",
      chatId: tgChat.id,
      author: "Alice",
      mine: false,
      timestamp: 1796632410000,
      kind: "text",
      text: "secret forward",
      forwardedFrom: {
        name: "Hidden Sender",
      },
    };
    const Host = Html.component({
      name: "ForwardedLabelHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            rows: [channelForward, hiddenForward],
            scope: "chat",
            chat: tgChat,
            allChats: [tgChat],
            activeMenuId: "",
          }),
        ),
    });
    const res = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const btns = root.all(Locator.attr("data-action", "jump-forwarded"));
      return {
        btnCount: btns.length,
        btnValue: btns[0]?.attrs?.["data-value"],
        text: root.text(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(res.btnCount).toBe(1);
    expect(res.btnValue).toBe("100");
    expect(res.text).toContain("Forwarded from Абу");
    expect(res.text).toContain("Forwarded from Hidden Sender");
  });

  it("renders nested screenshot images inside Rocket.Chat quote cards with lightbox trigger", async () => {
    const rcChat: Chat = {
      id: "rc-1:r1",
      accountId: "rc-1",
      source: "Rocket.Chat",
      name: "Team",
      type: "Private room",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const imgSrc = "/api/chats/rc-1%3Ar1/messages/m-quote/attachment?fileId=f-quoted-1";
    const quotedScreenshotMsg: Message = {
      id: "m-quote",
      chatId: rcChat.id,
      author: "Alice",
      mine: false,
      timestamp: 1796632400000,
      kind: "text",
      text: "",
      raw: {
        attachments: [
          {
            author_name: "Клинов Павел Геннадьевич",
            text: "Сейчас так",
            message_link: "https://rc.bcs.ru/group/team?msg=m-orig",
            attachments: [
              {
                title: "Clipboard - 7 декабря 2026 г. 16:23.png",
                title_link: imgSrc,
                image_url: imgSrc,
                image_dimensions: { width: 1200, height: 700 },
              },
            ],
          },
        ],
      },
    };
    const Host = Html.component({
      name: "RocketNestedQuoteImageHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            rows: [quotedScreenshotMsg],
            scope: "chat",
            chat: rcChat,
            allChats: [rcChat],
            activeMenuId: "",
          }),
        ),
    });
    const res = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const imgs = root.all(Locator.tag("img")).map((n) => n.attrs?.src);
      const btns = root.all(Locator.attr("data-action", "image-url"));
      return { imgs, btnCount: btns.length, text: root.text() };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(res.imgs.some((src) => src?.endsWith(imgSrc))).toBe(true);
    expect(res.btnCount).toBe(1);
    expect(res.text).toContain("Сейчас так");
  });

  it("keeps thread root message in composeTimeline and treats Rocket.Chat tshow:true replies as main-room messages", () => {
    const sends = new SendLifecycle();
    const rcChat: Chat = {
      id: "rc:r1",
      accountId: "rc",
      source: "Rocket.Chat",
      name: "Eng",
      type: "Private room",
      summary: "old",
      unread: 0,
      muted: false,
      archived: false,
    };
    const rootMsg: Message = {
      id: "root1",
      chatId: rcChat.id,
      author: "Alice",
      mine: false,
      timestamp: 1000,
      kind: "text",
      text: "Thread root",
    };
    const threadReply: Message = {
      id: "rep1",
      chatId: rcChat.id,
      author: "Bob",
      mine: false,
      timestamp: 2000,
      kind: "text",
      text: "Hidden thread reply",
      parent: "root1",
    };
    const broadcastReply: Message = {
      id: "rep2",
      chatId: rcChat.id,
      author: "Carol",
      mine: false,
      timestamp: 3000,
      kind: "text",
      text: "Broadcast reply",
      parent: "root1",
      raw: { tshow: true },
    };

    const threadComposed = sends.composeTimeline(
      rcChat.id,
      [rootMsg, threadReply, broadcastReply],
      (m) => m.parent === "root1" || m.id === "root1",
    );
    expect(threadComposed.map((m) => m.id)).toEqual(["root1", "rep1", "rep2"]);

    expect(isRocketThreadOnly(rcChat, threadReply)).toBe(true);
    expect(isRocketThreadOnly(rcChat, broadcastReply)).toBe(false);
    expect(reconcileChatWithTimelineHead(rcChat, threadReply).summary).toBe("old");
    expect(reconcileChatWithTimelineHead(rcChat, broadcastReply).summary).toBe("Broadcast reply");
  });

  it("unifies folder rail unread badges with importance rules and filters Archived chats row by accountFilter", async () => {
    const chats: Chat[] = [
      {
        id: "rc:room1",
        accountId: "rc",
        source: "Rocket.Chat",
        name: "General",
        type: "Channel",
        summary: "",
        unread: 7,
        userMentions: 1,
        groupMentions: 2,
        muteGroupMentions: true,
        unreadThreads: ["t1"],
        muted: false,
        archived: false,
      },
      {
        id: "rc:dm1",
        accountId: "rc",
        source: "Rocket.Chat",
        name: "DM",
        type: "Direct message",
        summary: "",
        unread: 0,
        unreadMark: true,
        muted: false,
        archived: false,
      },
      {
        id: "tg:u1",
        accountId: "tg",
        source: "Telegram",
        name: "TgUser",
        type: "Direct message",
        summary: "",
        unread: 0,
        unreadMark: true,
        muted: false,
        archived: false,
      },
      {
        id: "tg:arch1",
        accountId: "tg",
        source: "Telegram",
        name: "ArchivedTg",
        type: "Direct message",
        summary: "",
        unread: 0,
        muted: false,
        archived: true,
      },
    ];
    const folder: Folder = {
      id: "work",
      name: "Work",
      include: { types: [], chats: ["rc:room1", "rc:dm1", "tg:u1"] },
      exclude: { types: [], chats: [] },
    };

    expect(chatImportantUnreadCount(chats[0]!)).toBe(2); // 1 userMention + 1 unreadThread (groupMentions muted)
    expect(chatImportantUnreadCount(chats[1]!)).toBe(1); // DM unreadMark fallback
    expect(chatImportantUnreadCount(chats[2]!)).toBe(1); // Telegram unreadMark fallback

    const renderWithFilter = async (accountFilter: string) => {
      const Host = Html.component({
        name: "SidebarFilterHost",
        props: Schema.Struct({}),
        model: Schema.Struct({}),
        message: Schema.Never,
      }).make({
        init: () => ({}),
        update: ($) => $.model,
        view: (h) =>
          renderSidebar(h, {
            chats,
            accounts: [
              { id: "rc", source: "Rocket.Chat", name: "Work RC" },
              { id: "tg", source: "Telegram", name: "Personal TG" },
            ],
            availableFolders: [folder],
            activeChatId: "",
            accountFilter,
            folderFilter: "",
            archiveView: false,
            query: "hello",
            initialized: true,
            pendingPreviews: new Map(),
            windowRange: { start: 0, end: 20, before: 0, after: 0 },
            topicsEnabled: false,
            topicsView: false,
            searchOpen: false,
            searchPanelView: false,
          }),
      });
      return Effect.gen(function* () {
        const root = yield* TestHost.mount(Host, {});
        yield* TestHost.settle;
        const archiveBtn = root.all(Locator.attr("data-action", "archive-list"));
        const railBadges = root
          .all(Locator.tag("span"))
          .filter((n) => n.attrs?.class?.split(/\s+/).includes("rail-badge"))
          .map((n) => (n.children ?? []).map((c) => ("text" in c ? c.text : "")).join(""));
        const searchInputs = root.all(Locator.attr("name", "search"));
        return {
          hasArchiveRow: archiveBtn.length > 0,
          railBadges,
          searchPropValue: searchInputs[0]?.props?.value,
        };
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);
    };

    const rcFiltered = await renderWithFilter("rc");
    expect(rcFiltered.hasArchiveRow).toBe(false);
    expect(rcFiltered.railBadges).toEqual(["3", "3"]); // All + Work: 2 + 1
    expect(rcFiltered.searchPropValue).toBe("hello");

    const tgFiltered = await renderWithFilter("tg");
    expect(tgFiltered.hasArchiveRow).toBe(true);
    expect(tgFiltered.railBadges).toEqual(["1", "1"]);
  });

  it("shows reply quote banner inside Rocket.Chat Thread panel", async () => {
    const Host = Html.component({
      name: "ThreadReplyBannerHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        renderComposer(h, {
          draftKey: "rc:r1:t1",
          text: "",
          panel: "thread",
          historyMessages: [],
          hiddenKeyboard: "",
          replying: "m-reply-1",
          replyPreview: "Quoted thread reply",
          editing: "",
          emojiOpen: false,
          emojiView: false,
          stagedFiles: [],
          recordingActive: false,
          mentionsView: false,
          busy: false,
          canRecord: false,
        }),
    });
    const res = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      return {
        cancelBtns: root.all(Locator.attr("data-action", "cancel-reply")).length,
        text: root.text(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(res.cancelBtns).toBe(1);
    expect(res.text).toContain("Quoted thread reply");
  });

  it("renders Rocket.Chat quoted proxy files as download cards and does not hide nested same-filename attachments", async () => {
    const rcChat: Chat = {
      id: "rc:r1",
      accountId: "rc",
      source: "Rocket.Chat",
      name: "Team",
      type: "Private room",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const msg: Message = {
      id: "m1",
      chatId: rcChat.id,
      author: "Alice",
      mine: false,
      timestamp: 1700000000000,
      kind: "photo",
      text: "",
      attachment: "/api/chats/rc%3Ar1/messages/m1/attachment?fileId=top-img",
      fileName: "image.png",
      raw: {
        attachments: [
          {
            author_name: "Bob",
            message_link: "https://rc.example.com/group/team?msg=orig1",
            attachments: [
              {
                title: "image.png",
                image_url: "/api/chats/rc%3Ar1/messages/m1/attachment?fileId=nested-img",
              },
              {
                title: "report.pdf",
                title_link: "/api/chats/rc%3Ar1/messages/m1/attachment?fileId=quoted-pdf",
              },
            ],
          },
        ],
      },
    };

    const Host = Html.component({
      name: "RocketQuotedFileHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            rows: [msg],
            scope: "chat",
            chat: rcChat,
            allChats: [rcChat],
            activeMenuId: "",
          }),
        ),
    });

    const res = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const allAnchors = root.all(Locator.tag("a"));
      const quoteLinks = allAnchors
        .filter((n) => n.attrs?.class?.split(/\s+/).includes("rc-quote-link"))
        .map((n) => n.attrs?.href);
      const fileLinks = allAnchors
        .filter((n) => n.attrs?.class?.split(/\s+/).includes("file"))
        .map((n) => ({ href: n.attrs?.href, download: n.attrs?.download, target: n.attrs?.target }));
      const nestedImgs = root
        .all(Locator.tag("img"))
        .filter((n) => n.attrs?.class?.split(/\s+/).includes("rc-attachment-img"))
        .map((n) => n.attrs?.src);
      return { quoteLinks, fileLinks, nestedImgs };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(res.quoteLinks).toEqual(["https://rc.example.com/group/team?msg=orig1"]);
    expect(res.nestedImgs.some((s) => s?.includes("fileId=nested-img"))).toBe(true);
    expect(res.fileLinks).toHaveLength(1);
    expect(res.fileLinks[0]?.href).toContain("fileId=quoted-pdf&download=1");
    expect(res.fileLinks[0]?.download).toBe("report.pdf");
    expect(res.fileLinks[0]?.target).toBeUndefined();
  });

  it("renders Telegram m.links, tg:// links, mentionName, botCommand, story.forwardedFrom, and ignores u:2666000", async () => {
    const tgChat: Chat = {
      id: "tg:c1",
      accountId: "tg",
      source: "Telegram",
      name: "News",
      type: "Channel",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const linkedMsg: Message = {
      id: "201",
      chatId: tgChat.id,
      author: "Channel",
      mine: false,
      timestamp: 1700000000000,
      kind: "text",
      text: "Check example.com and /start with Alice",
      links: [{ offset: 6, length: 11, url: "https://example.com" }],
      formats: [
        { kind: "botCommand", offset: 22, length: 6 },
        { kind: "mentionName", offset: 34, length: 5, userId: "u:405" },
      ],
    };
    const storyMsg: Message = {
      id: "202",
      chatId: tgChat.id,
      author: "Bob",
      mine: false,
      timestamp: 1700000010000,
      kind: "story",
      text: "",
      story: {
        peerId: "u:10",
        id: 5,
        authorName: "Bob",
        forwardedFrom: { name: "Origin", peerId: "c:777", username: "origin_ch" },
      },
    };
    const anonForwardMsg: Message = {
      id: "203",
      chatId: tgChat.id,
      author: "Bob",
      mine: false,
      timestamp: 1700000020000,
      kind: "text",
      text: "Anonymous forward",
      forwardedFrom: { name: "Anonymous", peerId: "u:2666000" },
    };

    const Host = Html.component({
      name: "TelegramRichLinksHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderTimeline(h, {
            rows: [linkedMsg, storyMsg, anonForwardMsg],
            scope: "chat",
            chat: tgChat,
            allChats: [tgChat],
            activeMenuId: "",
          }),
          formatted(h, "Open tg link", [
            { kind: "textUrl", offset: 0, length: 12, url: "tg://resolve?domain=telegram" },
          ]) as never,
          ...renderMarkdown(h, "[Valid](tg://resolve?domain=telegram) [Bad](tg://evil/path)"),
        ),
    });

    const res = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const anchors = root.all(Locator.tag("a")).map((a) => ({
        href: a.attrs?.href,
        cls: a.attrs?.class,
      }));
      const cmdBtns = root.all(Locator.attr("data-action", "insert-command")).map((b) => ({
        val: b.attrs?.["data-value"],
        cls: b.attrs?.class,
      }));
      const fwdBtns = root.all(Locator.attr("data-action", "jump-forwarded")).map((b) => b.attrs?.["data-value"]);
      return { anchors, cmdBtns, fwdBtns };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(res.anchors.some((a) => a.href === "https://example.com/")).toBe(true);
    expect(res.anchors.some((a) => a.href === "tg://user?id=405" && a.cls?.includes("md-mention"))).toBe(true);
    expect(res.anchors.filter((a) => a.href === "tg://resolve?domain=telegram")).toHaveLength(2);
    expect(res.anchors.some((a) => a.href === "tg://evil/path")).toBe(false);
    expect(res.cmdBtns).toEqual([{ val: "/start", cls: "md-mention tg-command" }]);
    // Story forward is clickable (id 202), while u:2666000 (id 203) is NOT clickable
    expect(res.fwdBtns).toEqual(["202"]);
  });

  it("derives Telegram shared-media thumbnails without duplicate fileId params and supports standalone GIF stepping", () => {
    const baseMsg = (id: string, kind: string, attachment: string, extra: Partial<Message> = {}): Message => ({
      id,
      chatId: "tg:1",
      author: "A",
      mine: false,
      timestamp: Number(id) * 1000,
      kind,
      text: "",
      attachment,
      ...extra,
    });

    const plainPhoto = baseMsg("1", "photo", "/api/chats/tg%3A1/messages/1/attachment");
    const storyVid = baseMsg("2", "video", "/api/chats/tg%3A1/messages/2/attachment?fileId=story");
    const previewVid = baseMsg("3", "video", "/api/chats/tg%3A1/messages/3/attachment?fileId=preview", {
      linkPreview: { url: "https://example.com", hasPhoto: true },
    });
    const customFileIdVid = baseMsg("4", "video", "/api/chats/tg%3A1/messages/4/attachment?fileId=doc1");

    expect(thumbUrl(plainPhoto, "Telegram")).toContain("?fileId=thumb");
    expect(thumbUrl(storyVid, "Telegram")).toContain("?fileId=story-thumb");
    expect(thumbUrl(storyVid, "Telegram")).not.toContain("fileId=thumb");
    expect(thumbUrl(previewVid, "Telegram")).toContain("?fileId=poster");
    expect(thumbUrl(customFileIdVid, "Telegram")).toBeUndefined();

    // SharedMediaExplorer ignores ArrowLeft/ArrowRight when focused on HTMLVideoElement
    const explorer = new SharedMediaExplorer(() => {}, async () => {});
    explorer.chat = {
      id: "tg:1",
      accountId: "tg",
      source: "Telegram",
      name: "Chat",
      type: "Direct message",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    explorer.rows = [plainPhoto, baseMsg("5", "photo", "/api/chats/tg%3A1/messages/5/attachment")];
    explorer.previewId = "1";
    const fakeVideoCtor = class FakeVideo {};
    const prevVideo = globalThis.HTMLVideoElement;
    (globalThis as any).HTMLVideoElement = fakeVideoCtor;
    try {
      const handled = explorer.handleKeydown(
        { key: "ArrowRight", target: new fakeVideoCtor(), preventDefault() {} } as unknown as KeyboardEvent,
        {} as HTMLElement,
      );
      expect(handled).toBe(false);
      expect(explorer.previewId).toBe("1");
    } finally {
      (globalThis as any).HTMLVideoElement = prevVideo;
    }

    // Standalone GIF stepping is symmetric alongside photos and excludes regular inline videos
    const p1 = baseMsg("10", "photo", "/api/chats/tg%3A1/messages/10/attachment");
    const g1 = baseMsg("11", "animation", "/api/chats/tg%3A1/messages/11/attachment");
    const v1 = baseMsg("12", "video", "/api/chats/tg%3A1/messages/12/attachment");
    const p2 = baseMsg("13", "photo", "/api/chats/tg%3A1/messages/13/attachment");
    const source = [p1, g1, v1, p2];
    expect(galleryItems(g1, source).map((m) => m.id)).toEqual(["10", "11", "13"]);
    expect(galleryItems(p2, source).map((m) => m.id)).toEqual(["10", "11", "13"]);
  });

  it("renders stacked Telegram-over-Rocket.Chat sidebar with splitter, topbar Settings, zero-height collapse, and no bottom footer", async () => {
    const chats: Chat[] = [
      {
        id: "tg:1",
        accountId: "tg",
        source: "Telegram",
        name: "Mission notebook",
        type: "Group",
        summary: "Latest note",
        unread: 3,
        muted: false,
        archived: false,
      },
      {
        id: "tg:arch",
        accountId: "tg",
        source: "Telegram",
        name: "Old Telegram",
        type: "Direct message",
        summary: "Archived",
        unread: 0,
        muted: false,
        archived: true,
      },
      {
        id: "rc:1",
        accountId: "rc",
        source: "Rocket.Chat",
        name: "product-team",
        type: "Channel",
        summary: "Standup",
        unread: 5,
        unreadMentions: 1,
        muted: false,
        archived: false,
      },
    ];

    const renderStacked = (opts?: { splitRatio?: number; tgArchive?: boolean }) => {
      const Host = Html.component({
        name: "StackedSidebarHost",
        props: Schema.Struct({}),
        model: Schema.Struct({}),
        message: Schema.Never,
      }).make({
        init: () => ({}),
        update: ($) => $.model,
        view: (h) =>
          renderSidebar(h, {
            chats,
            accounts: [
              { id: "tg", source: "Telegram", name: "Personal TG" },
              { id: "rc", source: "Rocket.Chat", name: "Work RC" },
            ],
            availableFolders: [],
            activeChatId: "tg:1",
            accountFilter: "",
            folderFilter: "",
            archiveView: false,
            query: "",
            initialized: true,
            pendingPreviews: new Map(),
            windowRange: { start: 0, end: 20, before: 0, after: 0 },
            topicsEnabled: false,
            topicsView: false,
            searchOpen: false,
            searchPanelView: false,
            splitRatio: opts?.splitRatio ?? 0.5,
            tgArchive: opts?.tgArchive ?? false,
          }),
      });
      return Effect.gen(function* () {
        const root = yield* TestHost.mount(Host, {});
        yield* TestHost.settle;
        return {
          sections: root
            .all(Locator.tag("section"))
            .filter((n) => n.attrs?.class?.includes("stacked-section"))
            .map((n) => n.attrs?.class ?? ""),
          splitters: root.all(Locator.attr("data-action", "resize-split")).length,
          settingsBtns: root.all(Locator.attr("data-action", "panel")).length,
          footers: root.all(Locator.tag("footer")).length,
          sourceMarks: root
            .all(Locator.tag("span"))
            .filter((n) => n.attrs?.class?.includes("source-mark")).length,
          archiveTgBtns: root.all(Locator.attr("data-action", "archive-tg")).length,
          archiveRcBtns: root.all(Locator.attr("data-action", "archive-rc")).length,
          rooms: root
            .all(Locator.attr("data-action", "room"))
            .map((n) => n.attrs?.["data-value"] ?? ""),
        };
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);
    };

    const normal = await renderStacked({ splitRatio: 0.5 });
    expect(normal.sections.length).toBe(2);
    expect(normal.sections[0]).toContain("stacked-tg");
    expect(normal.sections[1]).toContain("stacked-rc");
    expect(normal.splitters).toBe(1);
    expect(normal.settingsBtns).toBe(1);
    expect(normal.footers).toBe(0);
    expect(normal.sourceMarks).toBe(0);
    expect(normal.archiveTgBtns).toBe(1);
    expect(normal.archiveRcBtns).toBe(0);
    expect(normal.rooms).toEqual(["tg:1", "rc:1"]);

    const tgZero = await renderStacked({ splitRatio: 0 });
    expect(tgZero.sections[0]).toContain("is-zero");
    expect(tgZero.sections[1]).not.toContain("is-zero");
    expect(tgZero.rooms).toEqual(["rc:1"]);

    const tgArchived = await renderStacked({ splitRatio: 0.5, tgArchive: true });
    expect(tgArchived.rooms).toEqual(["tg:arch", "rc:1"]);

    // Splitter intervals are always even (so 50/50 is reachable at EVERY window height)
    // and scale with dialog row height (~1 row per step on short windows, 10% max resolution).
    for (const h of [100, 180, 240, 320, 400, 480, 560, 640, 800, 1200]) {
      const intervals = computeSplitIntervals(h, 52);
      expect(intervals % 2).toBe(0);
      expect(snapSplitRatio(0.5, intervals)).toBe(0.5);
      expect(snapSplitRatio(0, intervals)).toBe(0);
      expect(snapSplitRatio(1, intervals)).toBe(1);
    }
    expect(computeSplitIntervals(560, 52)).toBe(10); // ~56px (~1 dialog) per detent
    expect(computeSplitIntervals(400, 52)).toBe(8);  // 50px (~1 dialog) per detent
    expect(computeSplitIntervals(300, 52)).toBe(6);  // 50px (~1 dialog) per detent
    expect(computeSplitIntervals(200, 52)).toBe(4);  // 50px (~1 dialog) per detent
  });

  it("renders removed messages with a View saved / Hide saved toggle when saved content exists", async () => {
    const chat: Chat = {
      id: "tg:1",
      accountId: "tg",
      source: "Telegram",
      name: "Alice",
      type: "Direct message",
      summary: "",
      unread: 0,
      muted: false,
      archived: false,
    };
    const rows: Message[] = [
      {
        id: "m-with-saved",
        chatId: "tg:1",
        author: "Alice",
        mine: false,
        text: "",
        kind: "removed",
        timestamp: 1000,
        deletedAt: 2000,
        deletedContent: {
          id: "m-with-saved",
          chatId: "tg:1",
          author: "Alice",
          mine: false,
          text: "Original saved message body",
          kind: "text",
          timestamp: 1000,
        },
      },
      {
        id: "m-without-saved",
        chatId: "tg:1",
        author: "Alice",
        mine: false,
        text: "",
        kind: "removed",
        timestamp: 1500,
      },
    ];

    const renderWithExpanded = (expanded: Set<string>) => {
      const Host = Html.component({
        name: "DeletedTimelineHost",
        props: Schema.Struct({}),
        model: Schema.Struct({}),
        message: Schema.Never,
      }).make({
        init: () => ({}),
        update: ($) => $.model,
        view: (h) =>
          h.div.class("timeline").children(
            ...renderTimeline(h, {
              rows,
              scope: "chat",
              chat,
              allChats: [chat],
              activeMenuId: "",
              expandedDeleted: expanded,
            }),
          ),
      });
      return Effect.gen(function* () {
        const root = yield* TestHost.mount(Host, {});
        yield* TestHost.settle;
        const toggles = root.all(Locator.attr("data-action", "toggle-deleted-content"));
        const savedBoxes = root
          .all(Locator.tag("div"))
          .filter((n) => n.attrs?.class?.includes("deleted-saved-box"));
        const text = root.text();
        return { toggleCount: toggles.length, savedBoxCount: savedBoxes.length, text };
      }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);
    };

    const collapsed = await renderWithExpanded(new Set());
    expect(collapsed.toggleCount).toBe(1); // Only m-with-saved gets a toggle button
    expect(collapsed.savedBoxCount).toBe(0);
    expect(collapsed.text).toContain("Message removed");
    expect(collapsed.text).toContain("View saved");
    expect(collapsed.text).not.toContain("Original saved message body");

    const expanded = await renderWithExpanded(new Set(["tg:1:m-with-saved"]));
    expect(expanded.toggleCount).toBe(1);
    expect(expanded.savedBoxCount).toBe(1);
    expect(expanded.text).toContain("Hide saved");
    expect(expanded.text).toContain("Original saved message body");
  });

  it("never regresses Rocket.Chat read receipts when entering a chat whose cached timeline still has raw.unread=true", async () => {
    const { isOutgoingMessageRead, reconcileChatWithTimelineHead } = await import("../messages");
    const readChat: Chat = {
      id: "rc:dm1",
      accountId: "rc",
      source: "Rocket.Chat",
      name: "Даниил",
      type: "Direct message",
      summary: "https://jira.example/1",
      timestamp: 2000,
      unread: 0,
      muted: false,
      archived: false,
      lastMessage: { id: "m-out", mine: true, timestamp: 2000 },
    };
    const staleCachedHead: Message = {
      id: "m-out",
      chatId: "rc:dm1",
      author: "Me",
      mine: true,
      timestamp: 2000,
      kind: "text",
      text: "https://jira.example/1",
      raw: { unread: true },
    };

    const reconciled = reconcileChatWithTimelineHead(readChat, staleCachedHead);
    expect(reconciled.lastMessage?.raw?.unread).toBeUndefined();
    expect(isOutgoingMessageRead(reconciled.lastMessage!, reconciled)).toBe(true);
    expect(isOutgoingMessageRead(staleCachedHead, readChat)).toBe(true);

    // Earlier outgoing message with stale raw.unread=true in a DM is also read once the peer replies
    const chatAfterReply: Chat = {
      ...readChat,
      timestamp: 3000,
      lastMessage: { id: "m-reply", mine: false, timestamp: 3000 },
    };
    expect(isOutgoingMessageRead(staleCachedHead, chatAfterReply)).toBe(true);
  });

  it("scales ordered list marker width for multi-digit lists and avoids false italic on spaced math symbols", async () => {
    const Host = Html.component({
      name: "MarkdownEdgeHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          ...renderMarkdown(
            h,
            "9. девятый\n10. десятый\n\n2 * 3 * 4 и *курсив* и a _ b _ c и _тоже_",
          ),
        ),
    });

    const out = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const ol = root.get(Locator.tag("ol")) as {
        attrs?: Record<string, string>;
        props?: Record<string, unknown>;
      } | undefined;
      const ems = root.all(Locator.tag("em")).map((n) => Locator.textOf(n));
      return {
        olStart: ol?.attrs?.start ?? "",
        olStyle: ol?.attrs?.style ?? "",
        ems,
        text: root.text(),
      };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(out.olStart).toBe("9");
    expect(out.olStyle).toContain("--ol-digits");
    expect(out.ems).toEqual(["курсив", "тоже"]);
    expect(out.text).toContain("2 * 3 * 4");
    expect(out.text).toContain("a _ b _ c");
  });

  it("renders independent main and thread composers and marks thread images eager", async () => {
    const { messageBody } = await import("../messages");
    const photoMsg: Message = {
      id: "m-photo",
      chatId: "rc:r1",
      author: "Alice",
      kind: "photo",
      text: "",
      timestamp: 1000,
      mine: false,
      attachment: "/api/chats/rc%3Ar1/messages/m-photo/attachment?fileId=f1",
      fileName: "shot.png",
      raw: {
        attachments: [
          {
            title: "Quoted shot",
            image_url: "/api/chats/rc%3Ar1/messages/m-photo/attachment?fileId=f2",
          },
        ],
      },
    };
    const Host = Html.component({
      name: "ThreadUxHost",
      props: Schema.Struct({}),
      model: Schema.Struct({}),
      message: Schema.Never,
    }).make({
      init: () => ({}),
      update: ($) => $.model,
      view: (h) =>
        h.div.children(
          renderComposer(h, {
            scope: "main",
            draftKey: '["rc:r1","",""]',
            text: "main draft",
            panel: "thread",
            historyMessages: [],
            hiddenKeyboard: "",
            replying: "",
            replyPreview: "",
            editing: "",
            emojiOpen: false,
            emojiView: false,
            stagedFiles: [],
            recordingActive: false,
            mentionsView: false,
            busy: false,
            canRecord: false,
          }),
          renderComposer(h, {
            scope: "thread",
            draftKey: '["rc:r1","t1",""]',
            text: "thread draft",
            panel: "thread",
            historyMessages: [],
            hiddenKeyboard: "",
            replying: "",
            replyPreview: "",
            editing: "",
            emojiOpen: false,
            emojiView: false,
            stagedFiles: [],
            recordingActive: false,
            mentionsView: false,
            busy: false,
            canRecord: false,
          }),
          h.div.class("chat-wrap").children(messageBody(h, photoMsg, undefined, "chat") as never),
          h.div.class("thread-wrap").children(messageBody(h, photoMsg, undefined, "thread") as never),
        ),
    });

    const out = await Effect.gen(function* () {
      const root = yield* TestHost.mount(Host, {});
      yield* TestHost.settle;
      const forms = root.all(Locator.tag("form")).map((f) => ({
        scope: f.attrs?.["data-composer-scope"] ?? "",
        placeholder: root
          .all(Locator.inside(Locator.attr("data-composer-scope", f.attrs?.["data-composer-scope"] ?? ""), Locator.tag("textarea")))[0]
          ?.attrs?.placeholder ?? "",
      }));
      const chatImgs = root
        .all(Locator.inside(Locator.attr("class", "chat-wrap"), Locator.tag("img")))
        .map((img) => img.attrs?.loading ?? "");
      const threadImgs = root
        .all(Locator.inside(Locator.attr("class", "thread-wrap"), Locator.tag("img")))
        .map((img) => img.attrs?.loading ?? "");
      return { forms, chatImgs, threadImgs };
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(out.forms).toEqual([
      { scope: "main", placeholder: "Message…" },
      { scope: "thread", placeholder: "Reply in thread…" },
    ]);
    expect(out.chatImgs).toEqual(["lazy", "lazy"]);
    expect(out.threadImgs).toEqual(["eager", "eager"]);
  });
});
