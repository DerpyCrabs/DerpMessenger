import { button } from "./ui/controls";
import type { TelegramUrlAuthResult, TelegramBotCommand } from "../telegram/src/telegram/types";
type Consent = Extract<TelegramUrlAuthResult, { kind: "request" }>;
export class BotDialogs {
  commands?: TelegramBotCommand[];
  consent?: Consent;
  pointer?: { messageId: number; row: number; column: number };
  poll = false;
  clear() {
    this.commands = undefined;
    this.consent = undefined;
    this.pointer = undefined;
    this.poll = false;
  }
  view(h: any) {
    if (!this.commands && !this.consent && !this.poll) return false;
    const consent = this.consent;
    const title = consent
      ? "Authorize " + consent.domain
      : this.poll
        ? "Create poll"
        : "Bot commands";
    const checks = (text: string, name: string) =>
      h.label.children(h.input.attr("type", "checkbox").attr("name", name), text);
    return h.dialog
      .class("pref-dialog action-dialog")
      .attr("aria-label", title)
      .children(
        h.form.attr("data-form", this.poll ? "create-poll" : "bot-consent").children(
          h.h2.children(title),
          ...(this.commands || []).map((c) =>
            button(h, "", "choose-command", c.command).children(
              h.strong.children("/" + c.command),
              h.span.children(c.description),
            ),
          ),
          this.commands && !this.commands.length && h.p.children("No commands"),
          consent && h.p.children("Sign in with Telegram through " + consent.botTitle),
          consent?.requestWriteAccess && checks("Allow this bot to message me", "writeAllowed"),
          consent?.requestPhoneNumber && checks("Share my phone number", "sharePhoneNumber"),
          consent?.matchCodes?.length &&
            h.label.children(
              "Verification code",
              h.select
                .attr("name", "matchCode")
                .attr("required", "")
                .children(
                  h.option.attr("value", "").children("Choose the matching code"),
                  ...consent.matchCodes.map((c) => h.option.attr("value", c).children(c)),
                ),
            ),
          this.poll &&
            h.label.children(
              "Question",
              h.input.attr("name", "question").attr("required", "").attr("maxlength", "255"),
            ),
          this.poll &&
            h.label.children(
              "Answers, one per line",
              h.textarea.attr("name", "answers").attr("rows", "4").attr("required", ""),
            ),
          this.poll && checks("Allow multiple answers", "multipleChoice"),
          this.poll && checks("Show who voted", "publicVoters"),
          this.poll &&
            h.label.children(
              "Correct answer number (quiz)",
              h.input
                .attr("name", "correct")
                .attr("type", "number")
                .attr("min", "1")
                .attr("max", "12"),
            ),
          h.footer.children(
            button(h, "Cancel", "bot-dialog-close"),
            (this.poll || consent) &&
              h.button.attr("type", "submit").children(this.poll ? "Create" : "Authorize"),
          ),
        ),
      );
  }
}
