export class ApiRequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
export async function api<T>(
  path: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch("/api/" + path, {
    method,
    signal,
    credentials: "same-origin",
    cache: "no-store",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  const json = response.headers.get("content-type")?.includes("json");
  const data = text && json ? JSON.parse(text) : text;
  if (!response.ok)
    throw new ApiRequestError(response.status,
      typeof data?.error === "string"
        ? data.error
        : typeof data?.message === "string"
          ? data.message
          : typeof data === "string" && data.length < 400
            ? data
            : "Request failed (" + response.status + ")",
    );
  if (text && !json && method === "GET")
    throw new Error("The workspace server returned an unexpected response.");
  return data as T;
}
export function chatPath(id: string, suffix = "") {
  return "chats/" + encodeURIComponent(id) + suffix;
}
