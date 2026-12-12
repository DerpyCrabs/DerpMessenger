import { list } from "effectweb";
import { api } from "./api";
import { initials } from "./messages";
import { button, icon, tool } from "./ui/controls";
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
  view() {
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
    const option = (value: string, name: string, current: string) => (
      <option selected={(current === value ? "" : undefined) != null} value={value}>
        {name}
      </option>
    );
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
    return (
      <dialog class="pref-dialog action-dialog account-tools-dialog" aria-label={label}>
        <form data-form="account-tools">
          <header>
            {page !== "profile" &&
              tool("chevron-left", "Telegram account", "account-page", "profile")}
            <h2>{label}</h2>
            {tool("x", "Close", "account-tools-close")}
          </header>
          {this.error && <p role="alert">{this.error}</p>}
          {page === "profile" &&
            p &&
            (() => {
              const fullName = [p.firstName, p.lastName].filter(Boolean).join(" ") || "Telegram";
              const meta = [p.username && "@" + p.username, p.phone].filter(Boolean).join(" · ");
              return (
                <div class="account-profile-card">
                  <div class="account-profile-head">
                    <span class="account-profile-avatar" aria-hidden="true">
                      {initials(fullName) || "?"}
                    </span>
                    <div class="account-profile-meta">
                      <strong>{fullName}</strong>
                      {meta && <small>{meta}</small>}
                    </div>
                  </div>
                  {p.bio && <p class="account-profile-bio">{p.bio}</p>}
                </div>
              );
            })()}
          {page === "profile" && !this.busy && (
            <div class="inspector-card account-tools-nav">
              <button
                type="button"
                data-action="account-page"
                data-value="devices"
                class="inspector-row"
              >
                {icon("user-round")}
                <span class="row-label">Devices</span>
                {icon("chevron-right", "row-chevron")}
              </button>
              <button
                type="button"
                data-action="account-page"
                data-value="privacy"
                class="inspector-row"
              >
                {icon("sliders-horizontal")}
                <span class="row-label">Privacy</span>
                {icon("chevron-right", "row-chevron")}
              </button>
              <button
                type="button"
                data-action="folder-native"
                data-value={this.account}
                class="inspector-row"
              >
                {icon("folders")}
                <span class="row-label">Telegram folders</span>
                {icon("chevron-right", "row-chevron")}
              </button>
            </div>
          )}
          {page === "privacy" && (
            <label>
              Setting
              <select name="privacy-key">
                {list(privacyKeys, (k) => option(k, k.replaceAll("-", " "), this.privacyKey))}
              </select>
            </label>
          )}
          {page === "privacy" && this.privacy && (
            <label>
              Who can see or use this
              <select name="audience">
                {list(["everyone", "contacts", "nobody"], (k) =>
                  option(k, k[0].toUpperCase() + k.slice(1), audience),
                )}
              </select>
            </label>
          )}
          {page === "devices" && this.terminate && <p>Disconnect this device?</p>}
          {page === "devices" && !this.terminate && sessions && (
            <div class="device-list">
              {list(
                sessions.sessions,
                (s) => s.id,
                (s) => (
                  <div class="device-card">
                    <div class="device-meta">
                      <strong>{s.device}</strong>
                      <small>
                        {[s.appName, s.platform, s.current ? "This device" : s.region]
                          .filter(Boolean)
                          .join(" · ")}
                      </small>
                    </div>
                    {s.current ? (
                      <span class="device-current-badge">Current</span>
                    ) : (
                      button("Disconnect", "account-terminate", s.id, "device-disconnect")
                    )}
                  </div>
                ),
              )}
            </div>
          )}
          {page === "devices" && !this.terminate && sessions && (
            <label>
              {"Inactive session lifetime (days)"}
              <input type="number" name="days" min="1" max="366" value={sessions.ttlDays} />
            </label>
          )}
          {page !== "profile" && (
            <footer>
              <button disabled={this.busy} type="submit">
                {this.terminate ? "Disconnect" : "Save"}
              </button>
            </footer>
          )}
        </form>
      </dialog>
    );
  }
}
