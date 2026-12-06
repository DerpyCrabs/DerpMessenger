import { button, icon, tool, type ViewHelper } from "./ui/controls";
import type { Account } from "./types";
import { brand } from "./messages";
export type Login = "" | "rocket" | "telegram";
export function loginView<Msg>(
  h: ViewHelper<Msg>,
  provider: Login,
  accounts: Account[],
  busy: boolean,
  config: {
    state: string;
    qrImage?: string;
    error: string;
    rocketUrl?: string;
    rocketOAuth?: boolean;
    telegramConfigured?: boolean;
  },
) {
  const label = (text: string, name: string, type = "text", complete = "off") =>
    h.label.children(
      text,
      h.input
        .attr("type", type)
        .attr("name", name)
        .attr("autocomplete", complete)
        .attr("required", ""),
    );
  const providers = h.div.class("accounts-add-section").children(
    accounts.length > 0 && h.div.class("inspector-group-title").children("Add account"),
    h.div.class("login-options").children(
      ...([["rocket", "rocketchat", "Rocket.Chat"], ["telegram", "telegram", "Telegram"]] as const)
        .map(([id, glyph, name]) => {
          const choice = button(h, "", "login-provider", id, "inspector-row");
          return (id === "telegram" && !config.telegramConfigured
            ? choice.attr("disabled", "").attr("title", "Telegram is unavailable on this server")
            : choice).children(icon(h, glyph), name);
        }),
    ),
  );
  return h.div.class("accounts-view").children(
    !provider &&
      accounts.length > 0 &&
      h.div.class("inspector-card accounts-list").children(
        ...accounts.map((a) =>
          h.div
            .class("account-entry")
            .key(a.id)
            .children(
              h.span.class("account-entry-icon").attr("aria-hidden", "true").children(icon(h, brand(a.source))),
              h.div.children(
                h.strong.children(a.name),
                h.small.children(a.url || a.source),
                a.error && h.small.attr("role", "alert").children(a.error),
              ),
              a.error === "Sign in again" &&
                button(h, "Sign in", "reconnect-account", a.id, "account-reconnect")
                  .attr("aria-label", "Sign in to " + a.name),
              a.source === "Telegram" &&
                a.error !== "Sign in again" &&
                tool(h, "settings-2", "Telegram account settings", "account-tools", a.id),
              button(h, "Disconnect", "disconnect", a.id, "account-disconnect")
                .attr("aria-label", "Disconnect " + a.name),
            ),
        ),
      ),
    !provider && providers,
    provider === "rocket" &&
      h.form
        .key("rocket-login")
        .attr("data-form", "rocket-login")
        .children(
          !accounts.length && h.h1.children("Rocket.Chat"),
          config.rocketOAuth && h.a.attr("href", "/api/login").class("oauth-login")
            .children("Sign in through Rocket.Chat"),
          h.label.children(
            "Server URL",
            h.input
              .attr("type", "url")
              .attr("name", "url")
              .attr("placeholder", "https://chat.example.com")
              .attr("value", config.rocketUrl || ""),
          ),
          label("Username", "username", "text", "username"),
          label("Password", "password", "password", "current-password"),
          h.footer.children(
            !accounts.length && button(h, "Back", "login-provider"),
            (busy ? h.button.attr("disabled", "") : h.button)
              .attr("type", "submit")
              .children(busy ? "Connecting…" : "Sign in"),
          ),
        ),
    provider === "telegram" && config.telegramConfigured &&
        h.form
            .key("telegram-" + config.state)
            .attr("data-form", "telegram-login")
            .children(
              !accounts.length && h.h1.children("Telegram"),
              (config.state === "phone" || config.state === "qr") &&
                h.div.class("auth-methods").attr("role", "group").attr("aria-label", "Sign-in method").children(
                  button(h, "Phone", "login-provider", "telegram").attr("aria-pressed", String(config.state === "phone")),
                  button(h, "QR code", "telegram-qr").attr("aria-pressed", String(config.state === "qr")),
                ),
              config.error && h.p.attr("role", "alert").children(config.error),
              config.state === "qr"
                ? config.qrImage
                  ? h.img
                      .class("telegram-login-qr")
                      .attr("src", config.qrImage)
                      .attr("alt", "Scan from Telegram Settings → Devices")
                  : h.div.class("telegram-login-qr qr-loading").attr("role", "status").children("Preparing QR code…")
                : config.state === "sign-up-required"
                  ? h.p.children("This phone number needs an existing Telegram account.")
                  : config.state === "password"
                    ? label(
                        "Two-step verification password",
                        "password",
                        "password",
                        "current-password",
                      )
                    : config.state === "code"
                      ? label("Verification code", "code", "text", "one-time-code")
                      : label("Phone number", "phone", "tel", "tel"),
              (!accounts.length || (config.state !== "qr" && config.state !== "sign-up-required")) && h.footer.children(
                !accounts.length && button(h, "Back", "login-provider"),
                config.state !== "qr" &&
                  config.state !== "sign-up-required" &&
                  (busy ? h.button.attr("disabled", "") : h.button)
                    .attr("type", "submit")
                    .children(busy ? "Connecting…" : "Continue"),
              ),
            ),
  );
}
