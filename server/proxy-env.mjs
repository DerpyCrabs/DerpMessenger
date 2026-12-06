/**
 * Normalize proxy bypass environment variables before any Node.js `fetch` or
 * `WebSocket` call initializes undici's `EnvHttpProxyAgent`.
 *
 * Node's `EnvHttpProxyAgent` reads lowercase `no_proxy` before uppercase
 * `NO_PROXY`. When a user session exports a lowercase `no_proxy` (for example
 * from desktop/VPN settings) while a service overrides `NO_PROXY`, the
 * uppercase `NO_PROXY` list is silently ignored and excluded hosts are routed
 * through the proxy. Merging both variables into `NO_PROXY` and `no_proxy`
 * guarantees consistent bypass behavior.
 */
export function normalizeProxyEnv(env = process.env) {
  const entries = [];
  const seen = new Set();
  for (const raw of [env.NO_PROXY, env.no_proxy]) {
    if (typeof raw !== "string") continue;
    for (const part of raw.split(",")) {
      const value = part.trim();
      if (!value || seen.has(value)) continue;
      seen.add(value);
      entries.push(value);
    }
  }
  if (entries.length > 0) {
    const merged = entries.join(",");
    env.NO_PROXY = merged;
    env.no_proxy = merged;
    return merged;
  }
  return "";
}

normalizeProxyEnv();
