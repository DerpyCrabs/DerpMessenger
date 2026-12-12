import { list } from "effectweb";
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
  view() {
    if (!this.commands && !this.consent && !this.poll) return false;
    const consent = this.consent;
    const title = consent
      ? "Authorize " + consent.domain
      : this.poll
        ? "Create poll"
        : "Bot commands";
    const checks = (text: string, name: string) => (
      <label>
        <input type="checkbox" name={name} />
        {text}
      </label>
    );
    return (
      <dialog class="pref-dialog action-dialog" aria-label={title}>
        <form data-form={this.poll ? "create-poll" : "bot-consent"}>
          <h2>{title}</h2>
          {list(
            this.commands || [],
            (c) => c.command,
            (c) => (
              <button type="button" data-action="choose-command" data-value={c.command}>
                <strong>{"/" + c.command}</strong>
                <span>{c.description}</span>
              </button>
            ),
          )}
          {this.commands && !this.commands.length && <p>No commands</p>}
          {consent && <p>{"Sign in with Telegram through " + consent.botTitle}</p>}
          {consent?.requestWriteAccess && checks("Allow this bot to message me", "writeAllowed")}
          {consent?.requestPhoneNumber && checks("Share my phone number", "sharePhoneNumber")}
          {consent?.matchCodes?.length && (
            <label>
              Verification code
              <select name="matchCode" required={true}>
                <option value="">Choose the matching code</option>
                {list(consent.matchCodes, (c) => (
                  <option value={c}>{c}</option>
                ))}
              </select>
            </label>
          )}
          {this.poll && (
            <label>
              Question
              <input name="question" required={true} maxlength={255} />
            </label>
          )}
          {this.poll && (
            <label>
              Answers, one per line
              <textarea name="answers" rows={4} required={true} />
            </label>
          )}
          {this.poll && checks("Allow multiple answers", "multipleChoice")}
          {this.poll && checks("Show who voted", "publicVoters")}
          {this.poll && (
            <label>
              {"Correct answer number (quiz)"}
              <input name="correct" type="number" min="1" max="12" />
            </label>
          )}
          <footer>
            {button("Cancel", "bot-dialog-close")}
            {(this.poll || consent) && (
              <button type="submit">{this.poll ? "Create" : "Authorize"}</button>
            )}
          </footer>
        </form>
      </dialog>
    );
  }
}
