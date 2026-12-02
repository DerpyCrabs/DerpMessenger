// One isolated workspace for this DerpDesign host. Its Rocket provider is fixed to loopback.
import { mkdtemp } from "node:fs/promises";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "vite-plus";
const directory = await mkdtemp(join(tmpdir(), "derp-design-client-"));
// Only this launcher owns the temporary build. A supplied fixture dist may be a user's build.
process.once("exit", () => rmSync(directory, { recursive: true, force: true }));
process.env.DERP_DIST_DIR = directory;
process.env.DERP_TEST_QR = "1";
process.env.DERP_DESIGN_DEMO = "1";
await build({ build: { outDir: directory, emptyOutDir: true }, logLevel: "warn" });
await import("../../telegram/server/serve-fixture.mjs");
