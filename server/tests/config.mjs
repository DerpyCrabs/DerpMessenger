import { serverConfig } from "../config.mjs";

/** @param {{port?: number, rocketUrl?: string}} [options] */
export function testServerConfig(directory, options = {}) {
  if (!directory) throw new Error("A temporary test directory is required");
  return serverConfig({
    DERP_DATA_DIR: directory,
    DERP_PORT: String(options.port ?? 4286),
    ROCKET_URL: options.rocketUrl,
  });
}
