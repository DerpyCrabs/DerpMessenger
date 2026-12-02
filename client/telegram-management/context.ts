import type { EffectMessagingClient } from "./group-api";
import { Schema } from "effect";
import type { TelegramDialog, TelegramPeer } from "../../telegram/src/telegram/types";

export const panelClass = "telegram-management-panel";
export const panelHeaderClass = "telegram-management-header";
export const panelCloseButtonClass = "tool";
type Snapshot = { dialogs: TelegramDialog[]; online: boolean };
export const ClientProps = Schema.Struct({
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
  account: () => string;
};
export function avatarKey(id: string, version: string | undefined, has: boolean, online: boolean) {
  return [id, version, has, online].join("/");
}
export function createAvatar(ctx: ClientContext) {
  return (
    h: any,
    {
      key,
      props: p,
    }: {
      key: string;
      props: {
        peer: TelegramPeer;
        avatarId?: string;
        hasAvatar: boolean;
        initials: string;
        color: string;
        size: string;
        online: boolean;
      };
    },
  ) =>
    h.span
      .key(key)
      .class("telegram-management-avatar")
      .children(
        p.hasAvatar
          ? h.img
              .attr("alt", "")
              .attr(
                "src",
                "/api/accounts/" +
                  encodeURIComponent(ctx.account()) +
                  "/telegram-media/" +
                  encodeURIComponent("avatar:" + p.peer.id + "@" + (p.avatarId ?? "")),
              )
          : p.initials,
      );
}
