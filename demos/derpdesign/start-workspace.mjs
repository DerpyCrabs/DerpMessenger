// Mounted in the same document as the production entry. Set only the initial selection from pane conditions.
import { runScenario } from "/__design/harness.js";

runScenario(async ({ conditions, signal }) => {
  const waitFor = (selector) =>
    new Promise((resolve, reject) => {
      const check = () => {
        const el = document.querySelector(selector);
        if (el) {
          observer.disconnect();
          signal.removeEventListener("abort", cancel);
          resolve(el);
        }
      };
      const cancel = () => {
        observer.disconnect();
        reject(signal.reason);
      };
      const observer = new MutationObserver(check);
      observer.observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
      });
      signal.addEventListener("abort", cancel, { once: true });
      check();
    });

  const roomLabel = conditions?.room || "Mission notebook, Telegram";
  // Wait for both Telegram and Rocket.Chat rooms to hydrate in the workspace.
  await waitFor('button.room[aria-label="Mission notebook, Telegram"]');
  await waitFor('button.room[aria-label$=", Rocket.Chat"]');

  const targetRoom = await waitFor(`button.room[aria-label="${CSS.escape(roomLabel)}"]`);
  targetRoom.click();
  await waitFor(".timeline [data-message]");

  if (conditions?.panel === "details") {
    const detailsBtn = await waitFor('[data-action="panel"][data-value="details"]');
    if (detailsBtn.getAttribute("aria-expanded") !== "true") detailsBtn.click();
    await waitFor("#inspector-pane .details");
  }
});
