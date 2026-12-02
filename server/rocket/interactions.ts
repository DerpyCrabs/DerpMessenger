import { randomUUID } from "node:crypto";
import {
  visibleBlocks,
  controls,
  ref,
  validValue,
  dynamicKind,
  type KitBlock,
  type ActionRef,
} from "./blocks.ts";
import { RocketError, type RocketClient } from "./index.ts";

export async function interact(
  client: RocketClient,
  rid: string,
  mid: string,
  request: ActionRef & { value: string | string[]; confirmed?: boolean },
) {
  const message = await client.message(mid);
  if (message.rid !== rid)
    throw new RocketError(404, "message-not-found", "Message is not in this room");
  const matching = visibleBlocks(message.blocks)
    .flatMap(controls)
    .filter((el) => {
      const key = ref(el);
      return (
        key &&
        key.appId === request.appId &&
        key.blockId === request.blockId &&
        key.actionId === request.actionId
      );
    });
  const element = matching[0];
  if (
    matching.length !== 1 ||
    !allowed(client, rid, mid, "", element, request.value) ||
    (element.confirm && !request.confirmed)
  )
    throw new RocketError(400, "invalid-interaction", "Action is no longer available");
  return sendInteraction(client, request.appId, rid, mid, {
    type: "blockAction",
    actionId: request.actionId,
    payload: { blockId: request.blockId, value: request.value },
    container: { type: "message", id: mid },
    rid,
    mid,
  });
}
function authHeaders(client: RocketClient) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (client.session.oauth) headers.Authorization = "Bearer " + client.session.authToken;
  else {
    headers["X-User-Id"] = client.session.userId;
    headers["X-Auth-Token"] = client.session.authToken;
  }
  return headers;
}
async function sendInteraction(
  client: RocketClient,
  appId: string,
  rid: string,
  mid: string,
  payload: Record<string, unknown>,
) {
  const headers = authHeaders(client);
  const triggerId = randomUUID();
  const response = await fetch(
    client.baseUrl + "/api/apps/ui.interaction/" + encodeURIComponent(appId),
    {
      method: "POST",
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(15000),
      body: JSON.stringify({ ...payload, triggerId }),
    },
  );
  if (!response.ok)
    throw new RocketError(
      response.status >= 400 ? response.status : 502,
      "interaction-failed",
      "Rocket.Chat app could not complete this action",
    );
  const body = await response.json();
  if (!body || typeof body !== "object")
    throw new RocketError(502, "invalid-interaction", "Invalid app response");
  if ((body.appId && body.appId !== appId) || (body.triggerId && body.triggerId !== triggerId))
    throw new RocketError(502, "invalid-interaction", "Mismatched interaction response");
  if (
    ["modal.open", "modal.update", "contextual_bar.open", "contextual_bar.update"].includes(
      body.type,
    ) &&
    typeof body.view?.id === "string"
  ) {
    const key = viewKey(rid, mid, appId, body.view.id);
    cacheFor(client).views.set(key, {
      view: body.view,
      contextual: body.type.startsWith("contextual_bar"),
      until: Date.now() + 1800000,
    });
  }
  return body;
}

type Surface = { view: KitBlock; contextual: boolean; until: number };
type Memory = {
  views: Map<string, Surface>;
  options: Map<string, { values: Set<string>; until: number }>;
};
const memory = new WeakMap<RocketClient, Memory>();
const viewKey = (rid: string, mid: string, appId: string, viewId: string) =>
  JSON.stringify([rid, mid, appId, viewId]);
function cacheFor(client: RocketClient) {
  let cache = memory.get(client);
  if (!cache) {
    cache = { views: new Map(), options: new Map() };
    memory.set(client, cache);
  }
  const now = Date.now();
  for (const [k, v] of cache.views) if (v.until < now) cache.views.delete(k);
  for (const [k, v] of cache.options) if (v.until < now) cache.options.delete(k);
  while (cache.views.size > 200) cache.views.delete(cache.views.keys().next().value!);
  while (cache.options.size > 500) cache.options.delete(cache.options.keys().next().value!);
  return cache;
}
function optionKey(rid: string, mid: string, viewId: string, el: KitBlock) {
  return JSON.stringify([rid, mid, viewId, el.appId, el.blockId, el.actionId]);
}
function allowed(
  client: RocketClient,
  rid: string,
  mid: string,
  viewId: string,
  el: KitBlock,
  value: unknown,
) {
  if (!dynamicKind(el.type)) return validValue(el, value);
  const values = cacheFor(client).options.get(optionKey(rid, mid, viewId, el))?.values;
  const initial = Array.isArray(el.initialValue) ? el.initialValue : [el.initialValue];
  const items = el.type.startsWith("multi_") ? value : [value];
  return (
    Array.isArray(items) &&
    items.length <= (el.maxSelectItems ?? 256) &&
    new Set(items).size === items.length &&
    items.every((x) => typeof x === "string" && (values?.has(x) || initial.includes(x)))
  );
}
async function surfaceContext(
  client: RocketClient,
  rid: string,
  mid: string,
  appId: string,
  viewId: string,
) {
  const message = await client.message(mid);
  if (message.rid !== rid) throw new RocketError(404, "wrong-room", "Message is not in this room");
  if (!viewId) return { blocks: visibleBlocks(message.blocks), surface: undefined };
  const surface = cacheFor(client).views.get(viewKey(rid, mid, appId, viewId));
  if (!surface) throw new RocketError(409, "view-expired", "App view expired");
  return { surface, blocks: visibleBlocks(surface.view.blocks) };
}
function viewElements(blocks: KitBlock[], appId: string) {
  return blocks.flatMap((b) =>
    (b.type === "input" && b.element ? [b.element] : controls(b)).map((el) => ({
      appId,
      blockId: b.blockId ?? "default",
      ...el,
    })),
  );
}
export async function optionsFor(
  client: RocketClient,
  rid: string,
  mid: string,
  input: ActionRef & { viewId?: string; query: string },
) {
  const viewId = input.viewId ?? "";
  const { blocks } = await surfaceContext(client, rid, mid, input.appId, viewId);
  const el = viewElements(blocks, input.appId).find(
    (el) =>
      el.blockId === input.blockId && el.actionId === input.actionId && el.appId === input.appId,
  );
  const kind = el && dynamicKind(el.type);
  if (!el || !kind) throw new RocketError(400, "invalid-control", "Unknown directory control");
  let options: { value: string; label: string }[];
  if (kind === "conversations") {
    const rooms = await client.rooms();
    options = rooms
      .filter((r) => r.name.toLowerCase().includes(input.query.toLowerCase()))
      .slice(0, 100)
      .map((r) => ({ value: r.id, label: r.name }));
  } else {
    const users = kind === "users";
    const url = new URL(
      client.baseUrl +
        "/api/v1/" +
        (users ? "users.autocomplete" : "rooms.autocomplete.channelAndPrivate"),
    );
    url.searchParams.set(
      "selector",
      JSON.stringify(users ? { term: input.query } : { name: input.query }),
    );
    const response = await fetch(url, {
      headers: authHeaders(client),
      redirect: "error",
      signal: AbortSignal.timeout(12000),
    });
    if (!response.ok)
      throw new RocketError(
        response.status,
        "directory-unavailable",
        "Rocket.Chat directory request failed",
      );
    const data = await response.json();
    options = (data.items ?? [])
      .map((v: KitBlock) => ({
        value: users ? v.username : v._id,
        label: users ? v.name || v.username : v.name || v.fname,
      }))
      .filter((v: KitBlock) => typeof v.value === "string" && typeof v.label === "string");
  }
  const cache = cacheFor(client).options;
  const key = optionKey(rid, mid, viewId, el);
  const existing = cache.get(key)?.values ?? new Set();
  for (const o of options) existing.add(o.value);
  cache.set(key, { values: existing, until: Date.now() + 1800000 });
  return { options };
}
type ViewCommand = {
  viewId: string;
  appId: string;
  operation: "submit" | "close" | "action";
  state?: Record<string, Record<string, unknown>>;
  blockId?: string;
  actionId?: string;
  value?: unknown;
  confirmed?: boolean;
};
export async function viewInteraction(
  client: RocketClient,
  rid: string,
  mid: string,
  input: ViewCommand,
) {
  const { surface, blocks } = await surfaceContext(client, rid, mid, input.appId, input.viewId);
  if (!surface) throw new RocketError(409, "view-expired", "App view expired");
  const elements = viewElements(blocks, input.appId);
  const reject = () => {
    throw new RocketError(400, "invalid-view-state", "Invalid app form value");
  };
  const valid = (el: KitBlock, value: unknown) => {
    if (["checkbox", "toggle_switch"].includes(el.type) && Array.isArray(value))
      return value.every((v) => validValue(el, v));
    if (el.type === "plain_text_input")
      return (
        typeof value === "string" &&
        value.length <= (el.maxLength ?? 65536) &&
        (input.operation === "close" || value.length >= (el.minLength ?? 0))
      );
    return allowed(client, rid, mid, input.viewId, el, value);
  };
  const state = input.state ?? {};
  for (const [blockId, group] of Object.entries(state))
    for (const [key, v] of Object.entries(group)) {
      const el = elements.find((el) => el.actionId === key && el.blockId === blockId);
      if (!el || (!valid(el, v) && !(input.operation === "close" && (v === "" || v === null))))
        reject();
    }
  if (input.operation === "submit")
    for (const b of blocks) {
      if (b.type !== "input" || b.optional || !b.element) continue;
      const el = b.element,
        value = state[el.blockId ?? b.blockId ?? "default"]?.[el.actionId];
      if (value === undefined || value === "" || (Array.isArray(value) && value.length === 0))
        reject();
    }
  const config = surface.contextual ? { rid } : {};
  let payload: Record<string, unknown>;
  if (input.operation === "action") {
    const el = elements.find((e) => e.actionId === input.actionId && e.blockId === input.blockId);
    if (!el || !valid(el, input.value) || (el.confirm && !input.confirmed)) reject();
    payload = {
      ...config,
      type: "blockAction",
      actionId: input.actionId,
      container: { type: "view", id: input.viewId },
      payload: { blockId: input.blockId, value: input.value },
    };
  } else {
    const view = { ...surface.view, state };
    payload =
      input.operation === "submit"
        ? { ...config, type: "viewSubmit", viewId: input.viewId, payload: { view } }
        : {
            ...config,
            type: "viewClosed",
            payload: { viewId: input.viewId, view, isCleared: false },
          };
  }
  const response = await sendInteraction(client, input.appId, rid, mid, payload);
  if (
    input.operation !== "action" &&
    !["errors", "modal.update", "contextual_bar.update"].includes(response.type)
  )
    cacheFor(client).views.delete(viewKey(rid, mid, input.appId, input.viewId));
  return response;
}
