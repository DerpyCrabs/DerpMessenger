import { randomBytes } from "node:crypto";
import { serverUrl } from "./rocket/index.ts";
import { ApiError, splitChatId } from "./store.mjs";

export const hasRocketOAuth = ({ rocketUrl, oauthClientId, oauthClientSecret }) =>
  Boolean(rocketUrl && oauthClientId && oauthClientSecret);

export function rocketAuth(ws, { origin, rocketUrl, oauthClientId, oauthClientSecret }, readJson) {
  const grants = new Map(),
    sessions = new Map();
  const prefix = "derp_" + new URL(origin).port + "_";
  const token = () => randomBytes(32).toString("hex");
  function remember(map, key, value, seconds) {
    const now = Date.now();
    for (const [entryKey, entry] of map) if (entry.until <= now) map.delete(entryKey);
    while (map.size >= 1000) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
    map.set(key, { value, until: now + seconds * 1000 });
  }
  function read(map, key) {
    const entry = map.get(key);
    if (entry?.until > Date.now()) return entry.value;
    map.delete(key);
  }
  const configured = hasRocketOAuth({ rocketUrl, oauthClientId, oauthClientSecret });
  const oauthOrigin = configured ? serverUrl(rocketUrl) : undefined;
  function cookie(key, value, seconds) {
    return prefix + key + "=" + value + "; HttpOnly; SameSite=Lax; Path=/api; Max-Age=" + seconds;
  }
  function issue(account) {
    const key = token();
    remember(sessions, key, account, 3600);
    return cookie("session", key, 3600);
  }
  return async function (req, res, url) {
    const path = url.pathname,
      get = req.method === "GET";
    const cookies = new Map(
      String(req.headers.cookie || "")
        .split(";")
        .map((s) => s.trim().split("=")),
    );
    const json = (value) => {
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify(value));
    };
    if (get && path === "/api/chats" && cookies.has(prefix + "session")) {
      const account = read(sessions, cookies.get(prefix + "session"));
      if (!account) throw new ApiError(401, "Sign in again");
      if (!ws.store.accounts().some((a) => a.id === account.id))
        throw new ApiError(401, "Sign in again");
      json((await ws.rooms(account)).map((r) => ({ id: splitChatId(r.id)[1], name: r.name })));
      return true;
    }
    if (!["/api/employee-login", "/api/auth-mode", "/api/login", "/api/callback"].includes(path))
      return false;
    res.setHeader("Cache-Control", "no-store");
    if (get && path === "/api/auth-mode") {
      json({ configured });
      return true;
    }
    if (req.method === "POST" && path === "/api/employee-login") {
      const { user, password } = await readJson(req);
      const account = await ws.login({ username: user, password });
      res.writeHead(204, { "Set-Cookie": issue(account) });
      res.end();
      return true;
    }
    if (!get || path === "/api/employee-login") throw new ApiError(405, "Method not allowed");
    if (!configured) throw new ApiError(409, "OAuth is not configured");
    const redirectUri = origin + "/api/callback";
    if (path === "/api/login") {
      const state = token();
      remember(grants, state, true, 600);
      const authorize = new URL("/oauth/authorize", oauthOrigin);
      authorize.search = new URLSearchParams({
        client_id: oauthClientId,
        response_type: "code",
        redirect_uri: redirectUri,
        state,
      }).toString();
      res.writeHead(302, { Location: authorize.href, "Set-Cookie": cookie("state", state, 600) });
      res.end();
      return true;
    }
    const state = url.searchParams.get("state");
    if (!state || cookies.get(prefix + "state") !== state || !read(grants, state))
      throw new ApiError(400, "Invalid OAuth state");
    grants.delete(state);
    const code = url.searchParams.get("code");
    if (!code) throw new ApiError(400, "Authorization code missing");
    async function request(path, options) {
      const response = await fetch(new URL(path, oauthOrigin), {
        ...options,
        redirect: "error",
        signal: AbortSignal.timeout(12000),
      });
      if (!response.ok) throw new ApiError(401, "Rocket.Chat authorization failed");
      return response.json();
    }
    const result = await request("/oauth/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: oauthClientId,
        client_secret: oauthClientSecret,
        code,
        redirect_uri: redirectUri,
      }),
    });
    if (typeof result.access_token !== "string" || !result.access_token)
      throw new ApiError(401, "Invalid OAuth response");
    const profile = await request("/api/v1/me", {
      headers: { Authorization: "Bearer " + result.access_token },
    });
    if (typeof profile._id !== "string" || !profile._id)
      throw new ApiError(401, "Invalid Rocket.Chat profile");
    const account = ws.acceptRocketSession(profile.username || profile._id, {
      userId: profile._id,
      authToken: result.access_token,
      oauth: true,
    });
    res.writeHead(302, { Location: "/", "Set-Cookie": [cookie("state", "", 0), issue(account)] });
    res.end();
    return true;
  };
}
