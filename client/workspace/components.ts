import { UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { Schema } from "effect";
import { icon } from "../ui/controls";

const PinSummarySchema = Schema.Struct({
  id: Schema.String,
  summary: Schema.String,
});

const PinnedBarMsg = UiSchema.TaggedEnum({
  Jump: { messageId: Schema.String },
  Select: { messageId: Schema.String },
});

export const PinnedBarEvents = UiSchema.TaggedEnum({
  Jump: { messageId: Schema.String },
  Select: { messageId: Schema.String },
});

export const PinnedBar = Html.component({
  name: "WorkspacePinnedBar",
  props: Schema.Struct({
    pins: Schema.Array(PinSummarySchema),
    activeId: Schema.String,
  }),
  model: Schema.Struct({}),
  message: PinnedBarMsg,
  events: PinnedBarEvents,
}).make({
  init: () => ({}),
  update: ($, msg) =>
    PinnedBarMsg.match(msg, {
      Jump: ({ messageId }) => $.emit(PinnedBarEvents.Jump({ messageId })),
      Select: ({ messageId }) => $.emit(PinnedBarEvents.Select({ messageId })),
    }),
  view: (h) => {
    const { pins, activeId } = h.props;
    if (!pins.length) return h.div.attr("hidden", "");
    const index = Math.max(
      0,
      pins.findIndex((p) => p.id === activeId),
    );
    const current = pins[index]!;
    const prev = pins[(index + pins.length - 1) % pins.length]!;
    const next = pins[(index + 1) % pins.length]!;
    const label =
      pins.length === 1 ? "Pinned message" : `Pinned message ${index + 1} of ${pins.length}`;
    return h.div.class("pinned-bar").children(
      h.button
        .attr("type", "button")
        .attr("data-action", "jump-quote")
        .attr("data-value", current.id)
        .attr("data-eui-action", "1")
        .attr("aria-label", label + ": " + current.summary)
        .on("click", PinnedBarMsg.Jump({ messageId: current.id }))
        .children(
          h.span.class("pinned-accent").attr("aria-hidden", "true"),
          h.span.class("pinned-copy").children(
            h.strong.children(label),
            h.span.class("truncate").children(current.summary),
          ),
        ),
      pins.length > 1 &&
        h.button
          .attr("type", "button")
          .class("tool ")
          .attr("data-action", "show-pin")
          .attr("data-value", prev.id)
          .attr("data-eui-action", "1")
          .attr("aria-label", "Previous pinned message")
          .attr("title", "Previous pinned message")
          .on("click", PinnedBarMsg.Select({ messageId: prev.id }))
          .children(icon(h, "chevron-left")),
      pins.length > 1 &&
        h.button
          .attr("type", "button")
          .class("tool ")
          .attr("data-action", "show-pin")
          .attr("data-value", next.id)
          .attr("data-eui-action", "1")
          .attr("aria-label", "Next pinned message")
          .attr("title", "Next pinned message")
          .on("click", PinnedBarMsg.Select({ messageId: next.id }))
          .children(icon(h, "chevron-right")),
    );
  },
});

const ConfirmMsg = UiSchema.TaggedEnum({
  Cancel: {},
  Confirm: { scope: Schema.Literals(["self", "everyone"]) },
});

export const ConfirmEvents = UiSchema.TaggedEnum({
  Cancel: {},
  Confirm: { scope: Schema.Literals(["self", "everyone"]) },
});

export const ConfirmDialog = Html.component({
  name: "WorkspaceConfirmDialog",
  props: Schema.Struct({
    mode: Schema.Literals(["delete", "disconnect"]),
    confirming: Schema.Boolean,
    error: Schema.String,
    hasScopedDeletion: Schema.Boolean,
    allowSelf: Schema.Boolean,
    allowEveryone: Schema.Boolean,
  }),
  model: Schema.Struct({}),
  message: ConfirmMsg,
  events: ConfirmEvents,
}).make({
  init: () => ({}),
  update: ($, msg) =>
    ConfirmMsg.match(msg, {
      Cancel: () => $.emit(ConfirmEvents.Cancel()),
      Confirm: ({ scope }) => $.emit(ConfirmEvents.Confirm({ scope })),
    }),
  view: (h) => {
    const { mode, confirming, error, hasScopedDeletion, allowSelf, allowEveryone } = h.props;
    const isDelete = mode === "delete";
    const showSelf = Boolean(isDelete && hasScopedDeletion && allowSelf);
    const showPrimary = Boolean(!hasScopedDeletion || allowEveryone);
    const stacked = showSelf && showPrimary;

    const cancelBtn = (confirming ? h.button.attr("disabled", "") : h.button)
      .attr("type", "button")
      .class("confirm-btn confirm-btn-cancel")
      .attr("data-action", "cancel-confirm")
      .attr("data-eui-action", "1")
      .on("click", ConfirmMsg.Cancel())
      .children("Cancel");
    const selfBtn =
      showSelf &&
      (confirming ? h.button.attr("disabled", "") : h.button)
        .attr("type", "button")
        .class("confirm-btn " + (showPrimary ? "confirm-btn-danger-soft" : "confirm-btn-danger"))
        .attr("data-action", "confirm")
        .attr("data-value", "self")
        .attr("data-eui-action", "1")
        .on("click", ConfirmMsg.Confirm({ scope: "self" }))
        .children(confirming && !showPrimary ? "Deleting…" : "Delete for me");
    const primaryBtn =
      showPrimary &&
      (confirming ? h.button.attr("disabled", "") : h.button)
        .attr("type", "button")
        .class("confirm-btn confirm-btn-danger")
        .attr("data-action", "confirm")
        .attr("data-eui-action", "1")
        .on("click", ConfirmMsg.Confirm({ scope: "everyone" }))
        .children(
          confirming
            ? isDelete
              ? "Deleting…"
              : "Disconnecting…"
            : isDelete
              ? hasScopedDeletion
                ? "Delete for everyone"
                : "Delete"
              : "Disconnect",
        );

    const subtitle = isDelete
      ? stacked
        ? "Choose whether to remove this message just for you or for everyone in this chat."
        : "This message will be permanently removed and cannot be undone."
      : "This account will be signed out and removed from your workspace.";

    return h.dialog
      .class("pref-dialog confirm-dialog" + (stacked ? " confirm-dialog-stacked" : ""))
      .on("cancel", ConfirmMsg.Cancel(), { preventDefault: true })
      .children(
        h.div.class("confirm-dialog-head").children(
          h.span
            .class("confirm-dialog-icon")
            .attr("aria-hidden", "true")
            .children(icon(h, isDelete ? "trash-2" : "shield")),
          h.div.class("confirm-dialog-copy").children(
            h.h2.children(isDelete ? "Delete message?" : "Disconnect account?"),
            h.p.children(subtitle),
          ),
        ),
        error && h.p.class("confirm-dialog-error").attr("role", "alert").children(error),
        h.footer.children(
          ...(stacked ? [primaryBtn, selfBtn, cancelBtn] : [cancelBtn, selfBtn, primaryBtn]),
        ),
      );
  },
});

const NoticeMsg = UiSchema.TaggedEnum({ Dismiss: {} });
export const NoticeEvents = UiSchema.TaggedEnum({ Dismiss: {} });

export const NoticeBanner = Html.component({
  name: "WorkspaceNoticeBanner",
  props: Schema.Struct({
    role: Schema.Literals(["status", "alert"]),
    text: Schema.String,
    linkUrl: Schema.String,
    dismissAction: Schema.String,
    dismissLabel: Schema.String,
  }),
  model: Schema.Struct({}),
  message: NoticeMsg,
  events: NoticeEvents,
}).make({
  init: () => ({}),
  update: ($) => $.emit(NoticeEvents.Dismiss()),
  view: (h) =>
    h.div
      .class("workspace-notice")
      .attr("role", h.props.role)
      .children(
        h.span.children(h.props.text),
        h.props.linkUrl &&
          h.a
            .attr("href", h.props.linkUrl)
            .attr("target", "_blank")
            .attr("rel", "noopener noreferrer")
            .children("Open link"),
        h.button
          .attr("type", "button")
          .class("tool ")
          .attr("data-action", h.props.dismissAction)
          .attr("data-eui-action", "1")
          .attr("aria-label", h.props.dismissLabel)
          .attr("title", h.props.dismissLabel)
          .on("click", NoticeMsg.Dismiss())
          .children(icon(h, "x")),
      ),
});

export const ConnectionBanner = Html.component({
  name: "WorkspaceConnectionBanner",
  props: Schema.Struct({
    live: Schema.Boolean,
    initialized: Schema.Boolean,
  }),
  model: Schema.Struct({}),
  message: UiSchema.TaggedEnum({}),
}).make({
  init: () => ({}),
  update: ($) => $.model,
  view: (h) =>
    !h.props.live && h.props.initialized
      ? h.p.class("connection-status").attr("role", "status").children("Reconnecting…")
      : h.span.attr("hidden", ""),
});
