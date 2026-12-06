export function safeLink(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return;
  try {
    const base = typeof location !== "undefined" ? location.origin : "http://localhost";
    const url = new URL(value, base);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
      return url.href;
  } catch {}
}

const compatVideoUrls = new Map<string, number>();
function stripCompatParams(url: string) {
  let normalized = url;
  try {
    const base = typeof location !== "undefined" ? location.origin : "http://localhost";
    const parsed = new URL(url, base);
    if (parsed.origin === base) {
      normalized = parsed.pathname + parsed.search;
    }
  } catch {}
  return normalized
    .replace(/([?&])compat=h264(&|$)/, (_, sep, trail) => (trail ? sep : ""))
    .replace(/([?&])dur=[^&]*(&|$)/, (_, sep, trail) => (trail ? sep : ""))
    .replace(/([?&])start=[^&]*(&|$)/, (_, sep, trail) => (trail ? sep : ""));
}
function formatCompatUrl(base: string, durationSeconds: number): string {
  const sep = base.includes("?") ? "&" : "?";
  const rounded =
    Number.isFinite(durationSeconds) && durationSeconds > 0 && durationSeconds < 86400
      ? Math.round(durationSeconds * 100) / 100
      : 0;
  return base + sep + "compat=h264" + (rounded > 0 ? `&dur=${rounded}` : "");
}
export function buildCompatVideoUrl(url: string, durationSeconds = 0): string {
  const base = stripCompatParams(url);
  if (!base) return "";
  return formatCompatUrl(base, durationSeconds);
}
export function markCompatVideoUrl(url: string, durationSeconds = 0): string {
  const base = stripCompatParams(url);
  if (!base) return "";
  if (compatVideoUrls.size >= 200) {
    const oldest = compatVideoUrls.keys().next().value;
    if (oldest) compatVideoUrls.delete(oldest);
  }
  const prev = compatVideoUrls.get(base) ?? 0;
  const dur =
    Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : prev;
  compatVideoUrls.set(base, dur);
  return formatCompatUrl(base, dur);
}
export function resolveVideoUrl(url: string | undefined): string | undefined {
  if (!url) return url;
  const base = stripCompatParams(url);
  if (!compatVideoUrls.has(base)) return url;
  return formatCompatUrl(base, compatVideoUrls.get(base) ?? 0);
}
