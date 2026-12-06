import { homedir, hostname, networkInterfaces } from "node:os";
import { join, resolve } from "node:path";

function isPrivateIpv4(address) {
  if (/^127\./.test(address) || /^10\./.test(address) || /^192\.168\./.test(address)) return true;
  const m = /^172\.(\d+)\./.exec(address);
  return Boolean(m && Number(m[1]) >= 16 && Number(m[1]) <= 31);
}

export function localLanOrigins(port) {
  const origins = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  try {
    const ifaces = networkInterfaces();
    for (const list of Object.values(ifaces)) {
      for (const info of list ?? []) {
        if (info.family === "IPv4" && info.address && isPrivateIpv4(info.address)) {
          origins.add(`http://${info.address}:${port}`);
        }
      }
    }
  } catch {}
  try {
    const host = hostname()?.trim();
    if (host && /^[a-z0-9.-]+$/i.test(host)) {
      origins.add(`http://${host}:${port}`);
      if (!host.includes(".")) origins.add(`http://${host}.local:${port}`);
    }
  } catch {}
  return [...origins];
}

export function serverConfig(env = process.env) {
  const sandbox = env.DERP_SANDBOX === "1";
  const dataRoot = env.XDG_DATA_HOME || join(homedir(), ".local/share");
  const directory = resolve(
    env.DERP_DATA_DIR || join(dataRoot, "derpmessenger", sandbox ? "sandbox" : "workspace"),
  );
  const port = Number(env.DERP_PORT || (sandbox ? 4288 : 4286));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid DERP_PORT");
  const host = (env.DERP_HOST || "127.0.0.1").trim();
  const wildcard = host === "0.0.0.0" || host === "::";
  const allowed = new Set([`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  if (wildcard) {
    for (const o of localLanOrigins(port)) allowed.add(o);
  } else if (host && host !== "127.0.0.1") {
    allowed.add(`http://${host.includes(":") ? `[${host}]` : host}:${port}`);
  }
  for (const raw of String(env.DERP_ALLOWED_ORIGINS || "").split(",")) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      allowed.add(new URL(trimmed).origin);
    } catch {}
  }
  const rocketUrl = env.ROCKET_URL || undefined;
  const maxUploadBytes=Number(env.DERP_UPLOAD_BYTES ?? 64*1024*1024);
  if(!Number.isSafeInteger(maxUploadBytes)||maxUploadBytes<1)throw new Error("Invalid DERP_UPLOAD_BYTES");
  const logMaxBytes = Number(env.DERP_LOG_MAX_BYTES ?? 10 * 1024 * 1024);
  if (!Number.isSafeInteger(logMaxBytes) || logMaxBytes < 1024) throw new Error("Invalid DERP_LOG_MAX_BYTES");
  const logMaxFiles = Number(env.DERP_LOG_MAX_FILES ?? 10);
  if (!Number.isSafeInteger(logMaxFiles) || logMaxFiles < 0 || logMaxFiles > 100)
    throw new Error("Invalid DERP_LOG_MAX_FILES");
  const logDir = resolve(env.DERP_LOG_DIR || join(directory, "logs"));
  const logLevel = env.DERP_LOG_LEVEL || "debug";
  return {
    maxUploadBytes,
    directory,
    logDir,
    logLevel,
    logMaxBytes,
    logMaxFiles,
    host,
    port,
    oauthClientId: env.RC_CLIENT_ID,
    oauthClientSecret: env.RC_CLIENT_SECRET,
    origin: "http://127.0.0.1:" + port,
    allowedOrigins: [...allowed],
    allowLanOrigins: wildcard,
    rocketUrl,
    sandbox,
    socketPath: join(directory, "mcp.sock"),
  };
}
