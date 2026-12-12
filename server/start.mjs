import "./proxy-env.mjs";
import {widgetHeaders} from "./isolation.mjs";
import { Effect } from "effect";
import { createServer } from "node:http";
import { open } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import { resolve, extname, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createApplication } from "./application.mjs";
import { serverConfig } from "./config.mjs";
import { createLogger } from "./logger.mjs";
import { createDesktopNotifier } from "./notifications.mjs";
const dist = process.env.DERP_DIST_DIR || fileURLToPath(new URL("../dist/", import.meta.url));
const types = {
  ".wasm":"application/wasm",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".apk": "application/vnd.android.package-archive",
  ".woff2": "font/woff2",
  ".png": "image/png",
  ".webp": "image/webp",
  ".webm": "video/webm",
};
async function staticFile(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405);
    res.end();
    return;
  }
  let handle;
  try {
    const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
    const path = resolve(dist, "." + (pathname === "/" ? "/index.html" : pathname));
    if (!path.startsWith(resolve(dist) + sep)) throw new Error();
    handle = await open(path, "r");
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error();
    res.writeHead(200, {
      ...widgetHeaders,
      "Content-Type": types[extname(path)] ?? "application/octet-stream",
      "Content-Length": stat.size,
      "Cache-Control":
        pathname === "/" ||
        pathname === "/index.html" ||
        pathname === "/sw.js" ||
        pathname === "/manifest.webmanifest" ||
        pathname === "/derpmessenger.apk"
          ? "no-cache"
          : "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    });
    if (req.method === "HEAD") {
      await handle.close();
      res.end();
    } else await pipeline(handle.createReadStream(), res);
  } catch {
    await handle?.close().catch(() => {});
    if (!res.headersSent) res.writeHead(404);
    res.end();
  }
}
const config = serverConfig();
const logger = createLogger({
  directory: config.logDir,
  level: config.logLevel,
  maxFileBytes: config.logMaxBytes,
  maxFiles: config.logMaxFiles,
  mirrorStdout: process.env.DERP_LOG_STDOUT !== "0",
});
const lifecycleLog = logger.child("lifecycle");

const program = Effect.scoped(
  Effect.gen(function* () {
    const app = yield* Effect.acquireRelease(
      Effect.promise(async () => {
        const notifier = createDesktopNotifier({
          enabled: process.env.DERP_DESKTOP_NOTIFICATIONS !== "0",
          appLogger: logger.child("notifications"),
        });
        const created = await createApplication(config, { notifier, logger });
        created.workspace.startSync();
        return created;
      }),
      (app) => Effect.promise(() => app.close()),
    );
    const server = createServer(
      (req, res) => void app.api(req, res, () => void staticFile(req, res)),
    );
    yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise((ok, fail) => {
            server.once("error", fail);
            server.listen(app.config.port, app.config.host || "127.0.0.1", () => {
              server.off("error", fail);
              ok(server);
            });
          }),
      ),
      (s) =>
        Effect.promise(
          () =>
            new Promise((ok) => {
              s.close(ok);
              s.closeAllConnections();
            }),
        ),
    );
    lifecycleLog.info("server.start", {
      origin: app.config.origin,
      host: app.config.host,
      allowedOrigins: app.config.allowedOrigins,
      port: app.config.port,
      sandbox: app.config.sandbox,
      directory: app.config.directory,
      socketPath: app.config.socketPath,
      logFile: logger.filePath,
      envProxy: process.env.NODE_USE_ENV_PROXY === "1",
      noProxy: process.env.no_proxy || process.env.NO_PROXY || "",
      logLevel: logger.level,
      maxFileBytes: logger.maxFileBytes,
      maxFiles: logger.maxFiles,
      desktopNotifications: process.env.DERP_DESKTOP_NOTIFICATIONS !== "0",
    });
    return yield* Effect.never;
  }),
);
const abort = new AbortController();
const shutdown = (signal) => {
  lifecycleLog.info("server.shutdown", { signal });
  abort.abort();
  setTimeout(() => {
    logger.close();
    process.exit(0);
  }, 4000).unref();
};
process.once("SIGTERM", () => shutdown("SIGTERM"));
process.once("SIGINT", () => shutdown("SIGINT"));
process.on("unhandledRejection", (reason) => {
  lifecycleLog.error("server.unhandled_rejection", { error: reason });
});
process.on("uncaughtException", (error) => {
  lifecycleLog.error("server.uncaught_exception", { error });
  logger.close();
  process.exit(1);
});
Effect.runPromise(program, { signal: abort.signal })
  .catch((e) => {
    if (!abort.signal.aborted) {
      lifecycleLog.error("server.fatal", { error: e });
      process.exitCode = 1;
    }
  })
  .finally(() => {
    logger.close();
  });
