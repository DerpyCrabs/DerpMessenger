import assert from "node:assert/strict";
import test from "node:test";
import { runWidget } from "@telegram/widget-sandbox/node";

test("the packaged QuickJS widget decodes entities and matches live checkbox state", async () => {
  const result = await runWidget("<p>A &amp; B &copy;</p>", {
    probes: [
      'document.querySelector("p").textContent',
      `(() => {
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = true;
        return box.matches(":checked") && !box.hasAttribute("checked");
      })()`,
    ],
  });
  assert.deepEqual(result.diags, []);
  assert.deepEqual(result.probes, ["A & B ©", "true"]);
});
