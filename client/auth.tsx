import { keyedContent } from "./ui/component";
import { list } from "effectweb";
import { button, icon, tool } from "./ui/controls";
import type { Account } from "./types";
import { brand } from "./messages";
export type Login = "" | "rocket" | "telegram";
export function loginView(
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
  const label = (
    text: string,
    name: string,
    type = "text",
    complete: "off" | "username" | "current-password" | "tel" | "one-time-code" = "off",
  ) => (
    <label>
      {text}
      <input type={type} name={name} autocomplete={complete} required={true} />
    </label>
  );
  const providers = (
    <div class="accounts-add-section">
      {accounts.length > 0 && <div class="inspector-group-title">Add account</div>}
      <div class="login-options">
        {list(
          [
            ["rocket", "rocketchat", "Rocket.Chat"],
            ["telegram", "telegram", "Telegram"],
          ] as const,
          ([id]) => id,
          ([id, glyph, name]) => {
            const unavailable = id === "telegram" && !config.telegramConfigured;
            return (
              <button
                type="button"
                class="inspector-row"
                data-action="login-provider"
                data-value={id}
                disabled={unavailable}
                title={unavailable ? "Telegram is unavailable on this server" : undefined}
              >
                {icon(glyph)}
                {name}
              </button>
            );
          },
        )}
      </div>
    </div>
  );
  return (
    <div class="accounts-view">
      {!provider && accounts.length > 0 && (
        <div class="inspector-card accounts-list">
          {list(
            accounts,
            (a) => a.id,
            (a) => (
              <div class="account-entry">
                <span class="account-entry-icon" aria-hidden="true">
                  {icon(brand(a.source))}
                </span>
                <div>
                  <strong>{a.name}</strong>
                  <small>{a.url || a.source}</small>
                  {a.error && <small role="alert">{a.error}</small>}
                </div>
                {a.error === "Sign in again" && (
                  <button
                    type="button"
                    data-action="reconnect-account"
                    data-value={a.id}
                    class="account-reconnect"
                    aria-label={"Sign in to " + a.name}
                  >
                    Sign in
                  </button>
                )}
                {a.source === "Telegram" &&
                  a.error !== "Sign in again" &&
                  tool("settings-2", "Telegram account settings", "account-tools", a.id)}
                <button
                  type="button"
                  data-action="disconnect"
                  data-value={a.id}
                  class="account-disconnect"
                  aria-label={"Disconnect " + a.name}
                >
                  Disconnect
                </button>
              </div>
            ),
          )}
        </div>
      )}
      {!provider && providers}
      {provider === "rocket" && (
        <form data-form="rocket-login">
          {!accounts.length && <h1>Rocket.Chat</h1>}
          {config.rocketOAuth && (
            <a href="/api/login" class="oauth-login">
              Sign in through Rocket.Chat
            </a>
          )}
          <label>
            Server URL
            <input
              type="url"
              name="url"
              placeholder="https://chat.example.com"
              value={config.rocketUrl || ""}
            />
          </label>
          {label("Username", "username", "text", "username")}
          {label("Password", "password", "password", "current-password")}
          <footer>
            {!accounts.length && button("Back", "login-provider")}
            <button disabled={busy} type="submit">
              {busy ? "Connecting…" : "Sign in"}
            </button>
          </footer>
        </form>
      )}
      {provider === "telegram" &&
        config.telegramConfigured &&
        keyedContent(
          "telegram-" + config.state,
          <form data-form="telegram-login">
            {!accounts.length && <h1>Telegram</h1>}
            {(config.state === "phone" || config.state === "qr") && (
              <div class="auth-methods" role="group" aria-label="Sign-in method">
                <button
                  type="button"
                  data-action="login-provider"
                  data-value="telegram"
                  aria-pressed={String(config.state === "phone")}
                >
                  Phone
                </button>
                <button
                  type="button"
                  data-action="telegram-qr"
                  data-value=""
                  aria-pressed={String(config.state === "qr")}
                >
                  QR code
                </button>
              </div>
            )}
            {config.error && <p role="alert">{config.error}</p>}
            {config.state === "qr" ? (
              config.qrImage ? (
                <img
                  class="telegram-login-qr"
                  src={config.qrImage}
                  alt="Scan from Telegram Settings → Devices"
                />
              ) : (
                <div class="telegram-login-qr qr-loading" role="status">
                  {"Preparing QR code…"}
                </div>
              )
            ) : config.state === "sign-up-required" ? (
              <p>This phone number needs an existing Telegram account.</p>
            ) : config.state === "password" ? (
              label("Two-step verification password", "password", "password", "current-password")
            ) : config.state === "code" ? (
              label("Verification code", "code", "text", "one-time-code")
            ) : (
              label("Phone number", "phone", "tel", "tel")
            )}
            {(!accounts.length ||
              (config.state !== "qr" && config.state !== "sign-up-required")) && (
              <footer>
                {!accounts.length && button("Back", "login-provider")}
                {config.state !== "qr" && config.state !== "sign-up-required" && (
                  <button disabled={busy} type="submit">
                    {busy ? "Connecting…" : "Continue"}
                  </button>
                )}
              </footer>
            )}
          </form>,
        )}
    </div>
  );
}
