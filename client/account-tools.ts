import { api } from "./api";
import { initials } from "./messages";
import { button, icon, tool, panelRow } from "./ui/controls";
import type {
  TelegramActiveSessions,
  TelegramUserDetails,
  TelegramPrivacySetting,
} from "../telegram/src/telegram/types";
type Page = "profile" | "devices" | "privacy";
export class AccountTools {
  account = "";
  page: Page = "profile";
  profile?: TelegramUserDetails;
  sessions?: TelegramActiveSessions;
  privacy?: TelegramPrivacySetting;
  privacyKey = "phone-number";
  error = "";
  terminate = "";
  busy = false;
  private revision = 0;
  constructor(private render: () => void) {}
  close() {
    this.revision++;
    this.account = "";
    this.terminate = "";
    this.error = "";
    this.busy = false;
  }
  private request<T>(value: object) {
    return api<T>("accounts/" + encodeURIComponent(this.account) + "/telegram", "POST", value);
  }
  async open(account: string, page: Page = "profile") {
    this.account = account;
    this.page = page;
    this.error = "";
    this.terminate = "";
    this.busy = true;
    this.profile = this.sessions = this.privacy = undefined;
    const version = ++this.revision;
    this.render();
    try {
      if (page === "devices") {
        const r = await this.request<TelegramActiveSessions>({ action: "sessions" });
        if (version === this.revision) this.sessions = r;
      }
      if (page === "profile") {
        const r = await this.request<TelegramUserDetails>({ action: "profile" });
        if (version === this.revision) this.profile = r;
      }
      if (page === "privacy") {
        const r = await this.request<TelegramPrivacySetting>({
          action: "privacy",
          key: this.privacyKey,
        });
        if (version === this.revision) this.privacy = r;
      }
    } catch (e) {
      if (version === this.revision) this.error = (e as Error).message;
    } finally {
      if (version === this.revision) {
        this.busy = false;
        this.render();
      }
    }
  }
  async submit(data: FormData) {
    const account = this.account,
      page = this.page;
    this.busy = true;
    this.error = "";
    this.render();
    try {
      if (this.terminate)
        await this.request({ action: "terminate-session", sessionId: this.terminate });
      else if (page === "devices")
        await this.request({ action: "session-ttl", days: Number(data.get("days")) });
      else if (page === "privacy")
        await this.request({
          action: "set-privacy",
          key: this.privacyKey,
          audience: String(data.get("audience")),
        });
      if (this.account === account) await this.open(account, page);
    } catch (e) {
      if (this.account === account) {
        this.busy = false;
        this.error = (e as Error).message;
        this.render();
      }
    }
  }
  view(h: any) {
    if (!this.account) return false;
    const page = this.page,
      p = this.profile,
      sessions = this.sessions;
    const label =
      page === "profile" ? "Telegram account" : page === "devices" ? "Devices" : "Privacy";
    const audience = this.privacy?.rules.some((r) => r.kind === "allow-all")
      ? "everyone"
      : this.privacy?.rules.some((r) => r.kind === "allow-contacts")
        ? "contacts"
        : "nobody";
    const option = (value: string, name: string, current: string) =>
      (current === value ? h.option.attr("selected", "") : h.option)
        .attr("value", value)
        .children(name);
    const privacyKeys = [
      "phone-number",
      "added-by-phone",
      "last-seen",
      "profile-photo",
      "about",
      "birthday",
      "forwards",
      "calls",
      "p2p",
      "invites",
      "voice-messages",
      "saved-music",
    ];
    return h.dialog
      .class("pref-dialog action-dialog account-tools-dialog")
      .attr("aria-label", label)
      .children(
        h.form
          .attr("data-form", "account-tools")
          .children(
            h.header.children(
              page !== "profile" &&
                tool(h, "chevron-left", "Telegram account", "account-page", "profile"),
              h.h2.children(label),
              tool(h, "x", "Close", "account-tools-close"),
            ),
            this.error && h.p.attr("role", "alert").children(this.error),
            page === "profile" &&
              p &&
              (() => {
                const fullName = [p.firstName, p.lastName].filter(Boolean).join(" ") || "Telegram";
                const meta = [p.username && "@" + p.username, p.phone].filter(Boolean).join(" · ");
                return h.div.class("account-profile-card").children(
                  h.div.class("account-profile-head").children(
                    h.span.class("account-profile-avatar").attr("aria-hidden", "true").children(initials(fullName) || "?"),
                    h.div.class("account-profile-meta").children(
                      h.strong.children(fullName),
                      meta && h.small.children(meta),
                    ),
                  ),
                  p.bio && h.p.class("account-profile-bio").children(p.bio),
                );
              })(),
            page === "profile" &&
              !this.busy &&
              h.div.class("inspector-card account-tools-nav").children(
                panelRow(h, "user-round", "Devices", "account-page", "devices").children(
                  icon(h, "chevron-right").class("icon row-chevron"),
                ),
                panelRow(h, "sliders-horizontal", "Privacy", "account-page", "privacy").children(
                  icon(h, "chevron-right").class("icon row-chevron"),
                ),
                panelRow(h, "folders", "Telegram folders", "folder-native", this.account).children(
                  icon(h, "chevron-right").class("icon row-chevron"),
                ),
              ),
            page === "privacy" &&
              h.label.children(
                "Setting",
                h.select
                  .attr("name", "privacy-key")
                  .children(
                    ...privacyKeys.map((k) => option(k, k.replaceAll("-", " "), this.privacyKey)),
                  ),
              ),
            page === "privacy" &&
              this.privacy &&
              h.label.children(
                "Who can see or use this",
                h.select
                  .attr("name", "audience")
                  .children(
                    ...["everyone", "contacts", "nobody"].map((k) =>
                      option(k, k[0].toUpperCase() + k.slice(1), audience),
                    ),
                  ),
              ),
            page === "devices" && this.terminate && h.p.children("Disconnect this device?"),
            page === "devices" &&
              !this.terminate &&
              sessions &&
              h.div
                .class("device-list")
                .children(
                  ...sessions.sessions.map((s) =>
                    h.div.class("device-card").children(
                      h.div.class("device-meta").children(
                        h.strong.children(s.device),
                        h.small.children(
                          [s.appName, s.platform, s.current ? "This device" : s.region]
                            .filter(Boolean)
                            .join(" · "),
                        ),
                      ),
                      s.current
                        ? h.span.class("device-current-badge").children("Current")
                        : button(h, "Disconnect", "account-terminate", s.id, "device-disconnect"),
                    ),
                  ),
                ),
            page === "devices" &&
              !this.terminate &&
              sessions &&
              h.label.children(
                "Inactive session lifetime (days)",
                h.input
                  .attr("type", "number")
                  .attr("name", "days")
                  .attr("min", "1")
                  .attr("max", "366")
                  .attr("value", sessions.ttlDays),
              ),
            page !== "profile" &&
              h.footer.children((this.busy ? h.button.attr("disabled", "") : h.button)
                .attr("type", "submit")
                .children(this.terminate ? "Disconnect" : "Save")),
          ),
      );
  }
}
