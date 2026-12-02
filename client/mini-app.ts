import { api, chatPath } from "./api";
import { tool, button, icon } from "./ui/controls";
import { parseWebAppEvent, validWebAppData } from "../telegram/src/domain/webApp";
import { miniAppTheme } from "../telegram/src/ui/bots/webAppBridge";
type Session = { url: string; id: string; chat: string; title: string; simple: boolean };
export class MiniApp {
  session?: Session;
  private timer = 0;
  private sent = false;
  private expanded = false;
  private back = false;
  private main = "";
  private external = "";
  private error = "";
  private popup?: { message: string; buttons: { id: string; text: string }[] };
  constructor(
    private root: HTMLElement,
    private draw: () => void,
    signal: AbortSignal,
  ) {
    window.addEventListener("message", (e) => void this.receive(e), { signal });
    window.addEventListener("resize", () => this.viewport(), { signal });
    signal.addEventListener("abort", () => this.close(), { once: true });
  }
  private frame() {
    return this.root.querySelector<HTMLIFrameElement>(".mini-app-frame");
  }
  private origin() {
    const s = this.session;
    if (!s) return "";
    const origin = new URL(s.url).origin;
    return origin === location.origin ? "null" : origin;
  }
  private send(eventType: string, eventData: unknown = {}) {
    const origin = this.origin();
    if (origin)
      this.frame()?.contentWindow?.postMessage(
        JSON.stringify({ eventType, eventData }),
        origin === "null" ? "*" : origin,
      );
  }
  private viewport() {
    const h = this.frame()?.clientHeight;
    if (h)
      this.send("viewport_changed", {
        height: h,
        is_state_stable: true,
        is_expanded: this.expanded,
      });
  }
  open(s: Session) {
    this.close();
    this.session = s;
    this.draw();
    if (!s.simple)
      this.timer = window.setInterval(
        () => void this.call("web-app-prolong").catch(() => {}),
        60000,
      );
  }
  private call<T>(action: string, fields: object = {}) {
    const s = this.session;
    if (!s) throw new Error("Mini App closed");
    return api<T>(chatPath(s.chat, "/bot"), "POST", { action, sessionId: s.id, ...fields });
  }
  close() {
    if (this.session) void this.call("web-app-close").catch(() => {});
    clearInterval(this.timer);
    this.session = undefined;
    this.popup = undefined;
    this.back = this.sent = this.expanded = false;
    this.main = this.external = this.error = "";
  }
  act(action: string, value: string) {
    if (action === "mini-close") this.close();
    if (action === "mini-back") this.send("back_button_pressed");
    if (action === "mini-main") this.send("main_button_pressed");
    if (action === "mini-popup") {
      this.popup = undefined;
      this.send("popup_closed", { button_id: value });
    }
    this.draw();
  }
  private async receive(e: MessageEvent) {
    const s = this.session;
    if (!s || e.source !== this.frame()?.contentWindow || e.origin !== this.origin()) return;
    const incoming = parseWebAppEvent(e.data);
    if (!incoming) return;
    const { eventType: t, eventData: d } = incoming;
    try {
      if (t === "web_app_ready" || t === "web_app_request_theme")
        this.send("theme_changed", { theme_params: miniAppTheme() });
      if (t === "web_app_ready" || t === "web_app_request_viewport") this.viewport();
      if (t === "web_app_close") {
        this.close();
        this.draw();
        return;
      }
      if (t === "web_app_expand") {
        this.expanded = true;
        this.draw();
        this.viewport();
      }
      if (t === "web_app_setup_back_button") {
        this.back = !!d.is_visible;
        this.draw();
      }
      if (t === "web_app_setup_main_button") {
        this.main = d.is_visible && typeof d.text === "string" ? d.text.slice(0, 64) : "";
        this.draw();
      }
      if (t === "web_app_open_link" && typeof d.url === "string") {
        const u = new URL(d.url);
        if (u.protocol === "https:" && !u.username && !u.password) {
          this.external = u.href;
          this.draw();
        }
      }
      if (t === "web_app_open_popup" && !this.popup && typeof d.message === "string") {
        const buttons = Array.isArray(d.buttons)
          ? d.buttons
              .slice(0, 3)
              .map((v) => ({
                id: String(v?.id || "").slice(0, 64),
                text: String(v?.text || v?.type || "OK").slice(0, 64),
              }))
          : [];
        this.popup = {
          message: d.message.slice(0, 256),
          buttons: buttons.length ? buttons : [{ id: "", text: "OK" }],
        };
        this.draw();
      }
      if (
        t === "web_app_data_send" &&
        s.simple &&
        !this.sent &&
        typeof d.data === "string" &&
        validWebAppData(d.data)
      ) {
        this.sent = true;
        await this.call("web-app-send-data", { data: d.data });
        if (this.session === s) {
          this.close();
          this.draw();
        }
      }
      if (
        t === "web_app_invoke_custom_method" &&
        typeof d.req_id === "string" &&
        typeof d.method === "string" &&
        d.params &&
        typeof d.params === "object" &&
        !Array.isArray(d.params)
      ) {
        try {
          const result = await this.call<{ result: unknown }>("web-app-invoke", {
            method: d.method,
            params: d.params,
          });
          if (this.session === s)
            this.send("custom_method_invoked", { req_id: d.req_id, result: result.result });
        } catch {
          if (this.session === s)
            this.send("custom_method_invoked", { req_id: d.req_id, error: "REQUEST_FAILED" });
        }
      }
    } catch (error) {
      if (this.session === s) {
        this.error = (error as Error).message;
        this.draw();
      }
    }
  }
  view(h: any) {
    const s = this.session;
    if (!s) return false;
    const same = new URL(s.url).origin === location.origin;
    return h.dialog
      .class("pref-dialog mini-app-dialog" + (this.expanded ? " expanded" : ""))
      .attr("aria-label", s.title)
      .children(
        h.header.children(
          this.back && tool(h, "chevron-left", "Back", "mini-back"),
          h.h2.children(s.title),
          h.a
            .class("tool")
            .attr("aria-label", "Open in browser")
            .attr("href", s.url)
            .attr("target", "_blank")
            .attr("rel", "noopener noreferrer")
            .children(icon(h, "forward")),
          tool(h, "x", "Close Mini App", "mini-close"),
        ),
        h.iframe
          .key(s.id)
          .class("mini-app-frame")
          .attr("title", s.title)
          .attr("sandbox", "allow-scripts allow-forms" + (same ? "" : " allow-same-origin"))
          .attr("referrerpolicy", "no-referrer")
          .attr("credentialless", "")
          .attr("src", s.url),
        this.error && h.p.attr("role", "alert").children(this.error),
        this.external &&
          h.a
            .attr("href", this.external)
            .attr("target", "_blank")
            .attr("rel", "noopener noreferrer")
            .children("Open " + new URL(this.external).hostname),
        this.popup &&
          h.section
            .class("mini-popup")
            .children(
              h.p.children(this.popup.message),
              h.footer.children(...this.popup.buttons.map((b) => button(h, b.text, "mini-popup", b.id))),
            ),
        this.main && h.footer.children(button(h, this.main, "mini-main")),
      );
  }
}
