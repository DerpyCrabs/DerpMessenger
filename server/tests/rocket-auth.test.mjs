import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createApplication } from "../application.mjs";

async function listen(t, handle) {
  const server = createServer(handle);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return "http://127.0.0.1:" + server.address().port;
}
async function workspace(t, rocketUrl, oauth = {}) {
  const directory = await mkdtemp(join(tmpdir(), "derp-legacy-"));
  let app;
  const origin = await listen(t, (req, res) => app.api(req, res, () => res.writeHead(404).end()));
  app = await createApplication({
    origin,
    rocketUrl,
    directory,
    socketPath: join(directory, "mcp.sock"),
    ...oauth,
  });
  t.after(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  return origin;
}
test("OAuth callback is browser-bound, single-use and exchanges its code server-side", async (t) => {
  let exchanges = 0;
  const upstream = await listen(t, async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/oauth/token") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const form = new URLSearchParams(body);
      assert.equal(form.get("code"), "fixture-code");
      assert.equal(form.get("client_secret"), "fixture-secret");
      exchanges++;
      return res.end(JSON.stringify({ access_token: "fixture-access" }));
    }
    if (req.headers.authorization !== "Bearer fixture-access") {
      res.writeHead(401);
      return res.end("{}");
    }
    const data = {
      "/api/v1/me": { _id: "user", username: "local" },
      "/api/v1/subscriptions.get": { update: [{ rid: "ab", name: "Room", t: "p" }] },
      "/api/v1/rooms.get": { update: [{ _id: "ab", name: "Room", t: "p" }] },
    };
    if (!data[req.url]) res.statusCode = 404;
    res.end(JSON.stringify({ ...data[req.url], success: !!data[req.url] }));
  });
  const origin = await workspace(t, upstream, {
    oauthClientId: "fixture-client",
    oauthClientSecret: "fixture-secret",
  });
  assert.deepEqual(await (await fetch(origin + "/api/auth-mode")).json(), { configured: true });
  const uiConfig = await (await fetch(origin + "/api/config")).json();
  assert.equal(uiConfig.rocketOAuth, true);
  assert.ok(!JSON.stringify(uiConfig).includes("fixture-secret"));
  const start = await fetch(origin + "/api/login", { redirect: "manual" });
  const location = new URL(start.headers.get("location"));
  assert.equal(location.origin, upstream);
  assert.equal(location.pathname, "/oauth/authorize");
  assert.equal(location.searchParams.get("redirect_uri"), origin + "/api/callback");
  const callback =
    origin + "/api/callback?code=fixture-code&state=" + location.searchParams.get("state");
  assert.equal((await fetch(callback)).status, 400);
  assert.equal(exchanges, 0);
  const headers = {
    Cookie: start.headers.getSetCookie()[0].split(";")[0],
    "Sec-Fetch-Site": "cross-site",
  };
  const landed = await fetch(callback, { redirect: "manual", headers });
  assert.equal(landed.status, 302);
  assert.equal(landed.headers.get("location"), "/");
  const cookie = landed.headers.getSetCookie().find((c) => c.includes("_session="));
  assert.ok(cookie.includes("HttpOnly"));
  assert.ok(!cookie.includes("fixture-access"));
  const chatResponse = await fetch(origin + "/api/chats", {
    headers: { Cookie: cookie.split(";")[0] },
  });
  assert.deepEqual(await chatResponse.json(), [{ id: "ab", name: "Room" }]);
  assert.equal((await fetch(callback, { headers })).status, 400);
  assert.equal(exchanges, 1);
});
test(
  "employee compatibility route logs a real local user in without OAuth",
  { skip: process.env.ROCKET_INTEGRATION !== "1" },
  async (t) => {
    const origin = await workspace(t, "http://127.0.0.1:4287");
    const env = await readFile(new URL("../../local-chat/.env", import.meta.url), "utf8");
    const password = env.match(/^DEMO_PASS=(.+)$/m)?.[1].trim();
    assert.ok(password);
    assert.deepEqual(await (await fetch(origin + "/api/auth-mode")).json(), { configured: false });
    assert.equal((await fetch(origin + "/api/login")).status, 409);
    const response = await fetch(origin + "/api/employee-login", {
      method: "POST",
      headers: { Origin: origin, "Content-Type": "application/json" },
      body: JSON.stringify({ user: "demo", password }),
    });
    assert.equal(response.status, 204);
    const cookie = response.headers.getSetCookie()[0].split(";")[0];
    const [account] = await (await fetch(origin + "/api/accounts")).json();
    try {
      const chats = await (
        await fetch(origin + "/api/chats", { headers: { Cookie: cookie } })
      ).json();
      assert.ok(chats.length > 0);
      assert.deepEqual(Object.keys(chats[0]).sort(), ["id", "name"]);
    } finally {
      const removed = await fetch(origin + "/api/accounts/" + encodeURIComponent(account.id), {
        method: "DELETE",
        headers: { Origin: origin },
      });
      assert.ok(removed.ok);
    }
  },
);
