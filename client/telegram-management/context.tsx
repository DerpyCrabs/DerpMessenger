import { keyedContent } from "../ui/component";
import { view } from "effectweb";
import type { EffectMessagingClient } from "./group-api";
import { Effect, Schema } from "effect";
import type { TelegramDialog, TelegramPeer } from "../../telegram/src/telegram/types";

export const panelClass = "telegram-management-panel";
export const panelHeaderClass = "telegram-management-header";
export const panelCloseButtonClass = "tool";
type Snapshot = { dialogs: TelegramDialog[]; online: boolean };
export const ClientProps = Schema.Struct({
  account: Schema.String,
  panel: Schema.String,
  peerId: Schema.String,
  snapshot: Schema.declare<Snapshot>(
    (s): s is Snapshot => typeof s === "object" && s !== null && "dialogs" in s,
  ),
});
export type ClientProps = typeof ClientProps.Type;
export type ClientContext = {
  api: EffectMessagingClient;
  selectPeer: (id: string) => void;
  openPanel: (page: string) => void;
};
export function openPanelCommand(ctx: ClientContext, page: string) {
  return {
    key: "management-panel",
    policy: "replace" as const,
    effect: Effect.sync(() => ctx.openPanel(page)),
  };
}

export function avatarKey(id: string, version: string | undefined, has: boolean, online: boolean) {
  return [id, version, has, online].join("/");
}
export const Avatar = view<{
  account: string;
  identity: string;
  data: {
    peer: TelegramPeer;
    avatarId?: string;
    hasAvatar: boolean;
    initials: string;
    color: string;
    size: string;
    online: boolean;
  };
}>(({ account, identity, data: p }) =>
  keyedContent(
    identity,
    <span class="telegram-management-avatar">
      {p.hasAvatar ? (
        <img
          alt=""
          src={
            "/api/accounts/" +
            encodeURIComponent(account) +
            "/telegram-media/" +
            encodeURIComponent("avatar:" + p.peer.id + "@" + (p.avatarId ?? ""))
          }
        />
      ) : (
        p.initials
      )}
    </span>,
  ),
);
