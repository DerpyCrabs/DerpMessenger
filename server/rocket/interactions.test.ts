import { apiHandler } from "../http.mjs";
import { connectRocket } from "../rocket-provider.mjs";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { RocketClient } from "./index.ts";
import { interact } from "./interactions.ts";
import { validValue, visibleBlocks } from "./blocks.ts";
import { RocketInteractions } from "../../client/rocket-interactions.ts";

const key = { appId: "fixture-app", blockId: "card", actionId: "approve" };
const element = {
  ...key,
  type: "static_select",
  options: [{ value: "yes", text: { type: "plain_text", text: "Approve" } }],
  confirm: { title: { text: "Confirm" } },
};
const blocks = [{ type: "actions", elements: [element] }];
test("authorized message actions match Rocket.Chat 8.9 wire format and reject stale or forged values", async (t) => {
  const posted: any[] = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.headers["x-auth-token"], "local-session");
    assert.equal(req.headers["x-user-id"], "user");
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/api/v1/chat.getMessage?msgId=msg")
      return res.end(
        JSON.stringify({ success: true, message: { _id: "msg", rid: "room", blocks } }),
      );
    assert.equal(req.method, "POST");
    assert.equal(req.url, "/api/apps/ui.interaction/fixture-app");
    let payload = "";
    for await (const chunk of req) payload += chunk;
    const data = JSON.parse(payload);
    posted.push(data);
    res.end(
      JSON.stringify({
        type: "modal.open",
        appId: key.appId,
        triggerId: data.triggerId,
        view: { title: { text: "Approval" }, blocks: [] },
      }),
    );
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const client = new RocketClient("http://127.0.0.1:" + addr.port, {
    userId: "user",
    authToken: "local-session",
  });
  const input = { ...key, value: "yes", confirmed: true };
  for (const [rid, change, status] of [
    ["wrong", {}, 404],
    ["room", { appId: "different" }, 400],
    ["room", { value: "not-listed" }, 400],
    ["room", { confirmed: false }, 400],
  ] as const) {
    await assert.rejects(
      interact(client, rid, "msg", { ...input, ...change }),
      (e: any) => e.status === status,
    );
  }
  assert.equal(posted.length, 0);
  const provider = await connectRocket({
    id: "account",
    url: client.baseUrl,
    session: client.session,
  });
  const gateway = createServer();
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  t.after(() => {
    gateway.closeAllConnections();
    gateway.close();
  });
  const endpoint = gateway.address();
  assert.ok(endpoint && typeof endpoint !== "string");
  const origin = "http://127.0.0.1:" + endpoint.port;
  const route = apiHandler(
    {
      chat: (id: string, op: string, mid: string, body: typeof input) => {
        assert.equal(id, "account:room");
        assert.equal(op, "blockAction");
        return provider.blockAction("room", mid, body);
      },
    },
    { origin, rocketUrl: client.baseUrl },
  );
  gateway.on("request", (req, res) => void route(req, res, () => res.writeHead(404).end()));
  const post = (body: object) =>
    fetch(origin + "/api/chats/account%3Aroom/messages/msg/block-action", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await post({ ...input, endpoint: "unexpected" })).status, 400);
  const reply = await post(input);
  assert.equal(reply.status, 200);
  const result = await reply.json();
  const { triggerId, ...payload } = posted[0];
  assert.ok(triggerId);
  assert.deepEqual(payload, {
    type: "blockAction",
    actionId: "approve",
    payload: { blockId: "card", value: "yes" },
    container: { type: "message", id: "msg" },
    rid: "room",
    mid: "msg",
  });
  assert.equal(result.type, "modal.open");
});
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
test("message surface conditions and finite element domains", () => {
  assert.deepEqual(
    visibleBlocks([
      { type: "conditional", when: { engine: ["livechat"] }, render: blocks },
      { type: "conditional", when: { engine: ["rocket.chat"] }, render: blocks },
    ]),
    blocks,
  );
  assert.equal(validValue({ type: "datepicker" }, "2026-02-31"), false);
  assert.equal(validValue({ type: "time_picker" }, "23:15"), true);
  const multi = { ...element, type: "multi_static_select" };
  assert.equal(validValue(multi, ["yes", "yes"]), false);
  assert.equal(validValue(multi, ["yes"]), true);
});

import { optionsFor, viewInteraction } from "./interactions.ts";
test("issued app view validates directory selections, form state, submit, errors and close", async (t) => {
  const modal = {
    id: "v1",
    appId: key.appId,
    title: { text: "Assign" },
    submit: { text: { text: "Save" } },
    blocks: [
      {
        type: "input",
        blockId: "form",
        element: { type: "users_select", actionId: "who", placeholder: { text: "Assign" } },
      },
      {
        type: "input",
        blockId: "form",
        element: { type: "plain_text_input", actionId: "note", minLength: 2 },
      },
    ],
  };
  const sent: any[] = [];
  let error = true;
  const upstream = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url?.startsWith("/api/v1/chat.getMessage?"))
      return res.end(
        JSON.stringify({ success: true, message: { _id: "mid", rid: "rid", blocks } }),
      );
    if (req.url?.startsWith("/api/v1/users.autocomplete?")) {
      assert.deepEqual(
        JSON.parse(new URL(req.url, "http://localhost").searchParams.get("selector")!),
        { term: "ve" },
      );
      return res.end(JSON.stringify({ items: [{ username: "vera", name: "Vera" }] }));
    }
    let body = "";
    for await (const c of req) body += c;
    const data = JSON.parse(body);
    sent.push(data);
    const result =
      data.type === "blockAction"
        ? { type: "modal.open", view: modal }
        : data.type === "viewSubmit" && error
          ? { type: "errors", errors: [{ note: "Check note" }] }
          : {};
    res.end(JSON.stringify({ ...result, triggerId: data.triggerId, appId: key.appId }));
  });
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  t.after(() => {
    upstream.closeAllConnections();
    upstream.close();
  });
  const address = upstream.address();
  assert.ok(address && typeof address !== "string");
  const client = new RocketClient("http://127.0.0.1:" + address.port, {
    userId: "user",
    authToken: "local-session",
  });
  const form = {
    viewId: modal.id,
    appId: key.appId,
    operation: "submit" as const,
    state: { form: { who: "vera", note: "OK" } },
  };
  await assert.rejects(viewInteraction(client, "rid", "mid", form), /expired/);
  await interact(client, "rid", "mid", { ...key, value: "yes", confirmed: true });
  await assert.rejects(viewInteraction(client, "rid", "mid", form), /form value/);
  const options = await optionsFor(client, "rid", "mid", {
    appId: key.appId,
    blockId: "form",
    actionId: "who",
    viewId: "v1",
    query: "ve",
  });
  assert.deepEqual(options, { options: [{ value: "vera", label: "Vera" }] });
  await assert.rejects(viewInteraction(client, "other", "mid", form), /not in this room/);
  await assert.rejects(
    viewInteraction(client, "rid", "mid", { ...form, state: { form: { who: "unlisted" } } }),
    /form value/,
  );
  assert.equal((await viewInteraction(client, "rid", "mid", form)).type, "errors");
  const payload = sent.at(-1);
  assert.equal(payload.type, "viewSubmit");
  assert.equal(payload.viewId, "v1");
  assert.deepEqual(payload.payload.view, { ...modal, state: form.state });
  error = false;
  await viewInteraction(client, "rid", "mid", { ...form, operation: "close" });
  assert.deepEqual(sent.at(-1).payload, {
    viewId: "v1",
    view: { ...modal, state: form.state },
    isCleared: false,
  });
  await assert.rejects(viewInteraction(client, "rid", "mid", form), /expired/);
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
