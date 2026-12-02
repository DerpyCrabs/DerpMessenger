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
import { ConversationHeader, renderTimeline } from "./conversation";
import { WorkspaceSearchPanel } from "./sidebar";
import { ChatNotificationsCard, SettingsDialog } from "./inspector";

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
      Locator.fire(root.get(Locator.attr("name", "kind")), "change", { value: "files" });
      Locator.fire(root.get(Locator.attr("data-action", "search-scope")), "click");
      Locator.fire(root.get(Locator.text("More results")), "click");
      Locator.fire(root.get(Locator.attr("data-action", "search-result")), "click");
      Locator.fire(root.get(Locator.attr("aria-label", "Back to chats")), "click");
      yield* TestHost.settle;
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer()), Effect.runPromise);

    expect(events).toEqual([
      "term:release",
      "filter:kind=files",
      "scope",
      "more",
      "hit:tg-1:c1:m42",
      "close",
    ]);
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
              chats: [
                { id: "rc-1:r1", name: "General" },
                { id: "rc-1:r2", name: "Random" },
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
      Locator.fire(root.get(Locator.attr("name", "target")), "change", { value: "rc-1:r2" });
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
    expect(displayReaction(":unknown_custom:")).toBe(":unknown_custom:");
    expect(rocketReaction("👌")).toBe(":ok_hand:");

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
          recordMenu: false,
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

  it("distinguishes passive Rocket.Chat channel activity from important DMs, mentions, and participating threads", async () => {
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
    // Passive Private room alert (unread: 0, unreadMark: true) is NOT important
    expect(isImportantUnread({ ...base, type: "Private room", unread: 0, unreadMark: true })).toBe(
      false,
    );
    // Direct message with unreadMark or unread IS important
    expect(isImportantUnread({ ...base, type: "Direct message", unread: 0, unreadMark: true })).toBe(
      true,
    );
    // Private room with mentions or participating unread threads IS important
    expect(
      isImportantUnread({ ...base, type: "Private room", unread: 0, unreadMark: true, unreadMentions: 1 }),
    ).toBe(true);
    expect(
      isImportantUnread({
        ...base,
        type: "Private room",
        unread: 0,
        unreadMark: true,
        unreadThreads: ["t1"],
      }),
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
          recordMenu: false,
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
});
