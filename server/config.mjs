import { homedir } from "node:os";
import { join, resolve } from "node:path";
export function serverConfig(env = process.env) {
  const sandbox = env.DERP_SANDBOX === "1";
  const dataRoot = env.XDG_DATA_HOME || join(homedir(), ".local/share");
  const directory = resolve(
    env.DERP_DATA_DIR || join(dataRoot, "derpmessenger", sandbox ? "sandbox" : "workspace"),
  );
  const port = Number(env.DERP_PORT || (sandbox ? 4288 : 4286));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid DERP_PORT");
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
    port,
    oauthClientId: env.RC_CLIENT_ID,
    oauthClientSecret: env.RC_CLIENT_SECRET,
    origin: "http://127.0.0.1:" + port,
    rocketUrl,
    sandbox,
    socketPath: join(directory, "mcp.sock"),
  };
}
