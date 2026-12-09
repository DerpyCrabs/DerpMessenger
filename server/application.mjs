import { createServer } from "node:http";
import { connect } from "node:net";
import { chmod, lstat, unlink } from "node:fs/promises";
import { createStore } from "./store.mjs";
import { createWorkspace } from "./workspace.mjs";
import { apiHandler } from "./http.mjs";
import { telegramAccounts } from "./telegram-accounts.mjs";
import { serverConfig } from "./config.mjs";
import { createLogger } from "./logger.mjs";
import { createVideoTranscoder } from "./video-transcode.mjs";
import { createVoiceTranscriber } from "./voice-transcribe.mjs";

export async function createApplication(config = serverConfig(), dependencies = {}) {
  const ownsLogger = !dependencies.logger;
  const logger =
    dependencies.logger ??
    createLogger({
      directory: config.logDir ?? `${config.directory}/logs`,
      level: config.logLevel ?? "debug",
      maxFileBytes: config.logMaxBytes,
      maxFiles: config.logMaxFiles,
      mirrorStdout: false,
    });
  const lifecycleLog = logger.child("lifecycle");
  const store = createStore(config.directory);
  const telegram =
    dependencies.telegram ??
    telegramAccounts(store, config.directory, (...args) => workspace.publish(...args),dependencies.openTelegram,{invalidate:id=>workspace.invalidateAccount(id)});
  const workspace = createWorkspace(store, { ...config, telegram, logger, ...dependencies });
  const videoTranscoder =
    dependencies.videoTranscoder ??
    createVideoTranscoder({ directory: config.directory, logger });
  const voiceTranscriber =
    dependencies.voiceTranscriber ??
    createVoiceTranscriber({ directory: config.directory, logger });
  const options = { ...config, telegram, logger, videoTranscoder, voiceTranscriber };
  const api = apiHandler(workspace, options);
  const local = apiHandler(workspace, { ...options, localSocket: true });
  const socket = createServer(
    (req, res) =>
      void local(req, res, () => {
        res.writeHead(404);
        res.end();
      }),
  );
  const listen = () =>
    new Promise((resolve, reject) => {
      const failed = (e) => {
        socket.off("listening", done);
        reject(e);
      };
      const done = () => {
        socket.off("error", failed);
        resolve();
      };
      socket.once("error", failed);
      socket.once("listening", done);
      socket.listen(config.socketPath);
    });
  try {
    try {
      await listen();
    } catch (error) {
      if (error.code !== "EADDRINUSE") throw error;
      const info = await lstat(config.socketPath);
      if (!info.isSocket()) throw error;
      const unavailable = await new Promise((resolve) => {
        const probe = connect(config.socketPath);
        probe.once("connect", () => {
          probe.end();
          resolve(false);
        });
        probe.once("error", (e) => resolve(e.code === "ECONNREFUSED"));
      });
      if (!unavailable)
        throw new Error("Another DerpMessenger process already serves this workspace");
      await unlink(config.socketPath);
      await listen();
    }
    await chmod(config.socketPath, 0o600);
    lifecycleLog.info("socket.listen", { socketPath: config.socketPath });
  } catch (error) {
    lifecycleLog.error("application.start_failed", { error });
    await telegram.close?.();
    await workspace.close();
    store.close();
    if (ownsLogger) logger.close();
    throw error;
  }
  let shutdown;
  return {
    config,
    workspace,
    api,
    logger,
    close: () =>
      (shutdown ??= (async () => {
        lifecycleLog.info("application.close");
        socket.closeAllConnections();
        await new Promise((resolve) => socket.close(resolve));
        await videoTranscoder.close?.();
        await voiceTranscriber.close?.();
        await telegram.close?.();
        await workspace.close();
        store.close();
        if (ownsLogger) logger.close();
      })()),
  };
}
