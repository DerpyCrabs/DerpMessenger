// All opt-in suites share one local Rocket.Chat instance. A server-issued 429 means
// the request was rejected before execution. Respect its reset time on this stand.
import { setTimeout as delay } from "node:timers/promises";
const originalFetch = globalThis.fetch;
globalThis.fetch = async function (input, init) {
  const request = new Request(input, init);
  if (new URL(request.url).origin !== "http://127.0.0.1:4287") return originalFetch(input, init);
  for (let attempt = 0; ; attempt++) {
    const signal =
      request.signal.aborted && request.signal.reason?.name === "TimeoutError"
        ? AbortSignal.timeout(15000)
        : request.signal;
    const response = await originalFetch(request.clone(), { signal });
    if (response.status !== 429 || attempt >= 2) return response;
    const after = response.headers.get("retry-after");
    const reset = Number(response.headers.get("x-ratelimit-reset"));
    const wait = after !== null && /^\d+$/.test(after) ? Number(after) * 1000 : reset - Date.now();
    if (!Number.isFinite(wait) || wait < 0 || wait > 65000) return response;
    await response.body?.cancel();
    await delay(wait + 100);
  }
};
