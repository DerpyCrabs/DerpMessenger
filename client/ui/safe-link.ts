export function safeLink(value: unknown): string | undefined {
  if (typeof value !== "string" || !value) return;
  try {
    const base = typeof location !== "undefined" ? location.origin : "http://localhost";
    const url = new URL(value, base);
    if (["http:", "https:"].includes(url.protocol) && !url.username && !url.password)
      return url.href;
  } catch {}
}
