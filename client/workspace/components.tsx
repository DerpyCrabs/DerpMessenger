import { messages } from "effectweb/advanced";
import { view } from "effectweb";
import type { Actions } from "../ui/component";

import { Schema } from "effect";
import { icon } from "../ui/controls";

const PinSummarySchema = Schema.Struct({
  id: Schema.String,
  summary: Schema.String,
});

export const PinnedBarEvents = messages({
  Jump: { messageId: Schema.String },
  Select: { messageId: Schema.String },
});

const PinnedBarProps = Schema.Struct({
  pins: Schema.Array(PinSummarySchema),
  activeId: Schema.String,
});
export const PinnedBar = view<{
  data: typeof PinnedBarProps.Type;
  actions: Actions<typeof PinnedBarEvents.Type>;
}>(({ data, actions }) => {
  const { pins, activeId } = data;
  if (!pins.length) return <div hidden={true} />;
  const index = Math.max(
    0,
    pins.findIndex((p) => p.id === activeId),
  );
  const current = pins[index]!;
  const prev = pins[(index + pins.length - 1) % pins.length]!;
  const next = pins[(index + 1) % pins.length]!;
  const label =
    pins.length === 1 ? "Pinned message" : `Pinned message ${index + 1} of ${pins.length}`;
  return (
    <div class="pinned-bar">
      <button
        type="button"
        data-action="jump-quote"
        data-value={current.id}
        data-local-action="1"
        aria-label={label + ": " + current.summary}
        onClick={() => {
          actions.Jump({ messageId: current.id });
        }}
      >
        <span class="pinned-accent" aria-hidden="true" />
        <span class="pinned-copy">
          <strong>{label}</strong>
          <span class="truncate">{current.summary}</span>
        </span>
      </button>
      {pins.length > 1 && (
        <button
          type="button"
          class="tool "
          data-action="show-pin"
          data-value={prev.id}
          data-local-action="1"
          aria-label="Previous pinned message"
          title="Previous pinned message"
          onClick={() => {
            actions.Select({ messageId: prev.id });
          }}
        >
          {icon("chevron-left")}
        </button>
      )}
      {pins.length > 1 && (
        <button
          type="button"
          class="tool "
          data-action="show-pin"
          data-value={next.id}
          data-local-action="1"
          aria-label="Next pinned message"
          title="Next pinned message"
          onClick={() => {
            actions.Select({ messageId: next.id });
          }}
        >
          {icon("chevron-right")}
        </button>
      )}
    </div>
  );
});

export const ConfirmEvents = messages({
  Cancel: {},
  Confirm: { scope: Schema.Literals(["self", "everyone"]) },
});

const ConfirmDialogProps = Schema.Struct({
  mode: Schema.Literals(["delete", "disconnect"]),
  confirming: Schema.Boolean,
  error: Schema.String,
  hasScopedDeletion: Schema.Boolean,
  allowSelf: Schema.Boolean,
  allowEveryone: Schema.Boolean,
});
export const ConfirmDialog = view<{
  data: typeof ConfirmDialogProps.Type;
  actions: Actions<typeof ConfirmEvents.Type>;
}>(({ data, actions }) => {
  const { mode, confirming, error, hasScopedDeletion, allowSelf, allowEveryone } = data;
  const isDelete = mode === "delete";
  const showSelf = Boolean(isDelete && hasScopedDeletion && allowSelf);
  const showPrimary = Boolean(!hasScopedDeletion || allowEveryone);
  const stacked = showSelf && showPrimary;

  const cancelBtn = (
    <button
      disabled={confirming}
      type="button"
      class="confirm-btn confirm-btn-cancel"
      data-action="cancel-confirm"
      data-local-action="1"
      onClick={() => {
        actions.Cancel();
      }}
    >
      Cancel
    </button>
  );
  const selfBtn = showSelf && (
    <button
      disabled={confirming}
      type="button"
      class={"confirm-btn " + (showPrimary ? "confirm-btn-danger-soft" : "confirm-btn-danger")}
      data-action="confirm"
      data-value="self"
      data-local-action="1"
      onClick={() => {
        actions.Confirm({ scope: "self" });
      }}
    >
      {confirming && !showPrimary ? "Deleting…" : "Delete for me"}
    </button>
  );
  const primaryBtn = showPrimary && (
    <button
      disabled={confirming}
      type="button"
      class="confirm-btn confirm-btn-danger"
      data-action="confirm"
      data-local-action="1"
      onClick={() => {
        actions.Confirm({ scope: "everyone" });
      }}
    >
      {confirming
        ? isDelete
          ? "Deleting…"
          : "Disconnecting…"
        : isDelete
          ? hasScopedDeletion
            ? "Delete for everyone"
            : "Delete"
          : "Disconnect"}
    </button>
  );

  const subtitle = isDelete
    ? stacked
      ? "Choose whether to remove this message just for you or for everyone in this chat."
      : "This message will be permanently removed and cannot be undone."
    : "This account will be signed out and removed from your workspace.";

  return (
    <dialog
      class={"pref-dialog confirm-dialog" + (stacked ? " confirm-dialog-stacked" : "")}
      onCancel={(event) => {
        event.preventDefault();
        actions.Cancel();
      }}
    >
      <div class="confirm-dialog-head">
        <span class="confirm-dialog-icon" aria-hidden="true">
          {icon(isDelete ? "trash-2" : "shield")}
        </span>
        <div class="confirm-dialog-copy">
          <h2>{isDelete ? "Delete message?" : "Disconnect account?"}</h2>
          <p>{subtitle}</p>
        </div>
      </div>
      {error && (
        <p class="confirm-dialog-error" role="alert">
          {error}
        </p>
      )}
      <footer>
        {stacked ? [primaryBtn, selfBtn, cancelBtn] : [cancelBtn, selfBtn, primaryBtn]}
      </footer>
    </dialog>
  );
});

export const NoticeEvents = messages({ Dismiss: {} });

const NoticeBannerProps = Schema.Struct({
  role: Schema.Literals(["status", "alert"]),
  text: Schema.String,
  linkUrl: Schema.String,
  dismissAction: Schema.String,
  dismissLabel: Schema.String,
});
export const NoticeBanner = view<{
  data: typeof NoticeBannerProps.Type;
  actions: Actions<typeof NoticeEvents.Type>;
}>(({ data, actions }) => (
  <div class="workspace-notice" role={data.role}>
    <span>{data.text}</span>
    {data.linkUrl && (
      <a href={data.linkUrl} target="_blank" rel="noopener noreferrer">
        Open link
      </a>
    )}
    <button
      type="button"
      class="tool "
      data-action={data.dismissAction}
      data-local-action="1"
      aria-label={data.dismissLabel}
      title={data.dismissLabel}
      onClick={() => {
        actions.Dismiss();
      }}
    >
      {icon("x")}
    </button>
  </div>
));

const ConnectionBannerProps = Schema.Struct({
  live: Schema.Boolean,
  initialized: Schema.Boolean,
});
export const ConnectionBanner = view<{ data: typeof ConnectionBannerProps.Type }>(({ data }) =>
  !data.live && data.initialized ? (
    <p class="connection-status" role="status">
      {"Reconnecting…"}
    </p>
  ) : (
    <span hidden={true} />
  ),
);
