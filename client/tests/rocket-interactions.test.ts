import { test } from "vitest";
import assert from "node:assert/strict";
import { RocketInteractions } from "../rocket-interactions";

const key = { appId: "fixture-app", blockId: "card", actionId: "approve" };
const element = {
  ...key,
  type: "static_select",
  options: [{ value: "yes", text: { type: "plain_text", text: "Approve" } }],
  confirm: { title: { text: "Confirm" } },
};
const blocks = [{ type: "actions", elements: [element] }];
test("message confirmation, cancellation and app response are scoped to the current chat", async () => {
  const calls: any[] = [];
  const ui = new RocketInteractions(
    () => ({ raw: { blocks } }),
    async (mid, input) => {
      calls.push([mid, input]);
      return {
        type: "modal.open",
        view: { title: { text: "Approved" }, url: "javascript:invalid" },
      };
    },
    () => {},
  );
  const pointer = JSON.stringify({ mid: "msg", ...key });
  await ui.activate(pointer, "yes");
  assert.ok(ui.pending);
  assert.equal(calls.length, 0);
  ui.clear();
  await ui.confirm();
  assert.equal(calls.length, 0);
  await ui.activate(pointer, "yes");
  await ui.confirm();
  assert.deepEqual(calls, [["msg", { ...key, value: "yes", confirmed: true }]]);
  assert.equal(ui.surface?.title.text, "Approved");
  assert.equal(ui.surface?.url, undefined);
});
test("modal inputs preserve their state and directory selection across an app validation error", async () => {
  const modal = {
    id: "v",
    title: { text: "Assign" },
    submit: { text: { text: "Save" } },
    blocks: [
      {
        type: "input",
        blockId: "fields",
        element: {
          actionId: "assignee",
          type: "users_select",
          placeholder: { text: "Choose person" },
        },
      },
      {
        type: "input",
        blockId: "fields",
        element: { actionId: "note", type: "plain_text_input", initialValue: "Original" },
      },
    ],
  };
  const calls: any[] = [];
  const model = new RocketInteractions(
    () => ({ raw: { blocks } }),
    async (mid, input: any, operation) => {
      calls.push({ mid, input, operation });
      if (operation === "options") return { options: [{ value: "vera", label: "Vera" }] };
      if (operation === "view") return { type: "errors", errors: [{ note: "Required" }] };
      return { type: "modal.open", view: modal, appId: key.appId };
    },
    () => {},
  );
  await model.activate(JSON.stringify({ mid: "m", ...key }), "yes", true);
  const pointer = JSON.stringify({
    mid: "m",
    viewId: "v",
    appId: key.appId,
    blockId: "fields",
    actionId: "assignee",
  });
  await model.openPicker(pointer);
  await model.filter("ver");
  assert.equal(model.picker?.options[0]?.value, "vera");
  await model.pick("vera");
  await model.finish("submit");
  const state = JSON.parse(JSON.stringify(calls.at(-1).input.state));
  assert.deepEqual(state, { fields: { assignee: "vera", note: "Original" } });
  assert.equal(model.surface?.id, "v");
});
