import { effectweb } from "@effectweb/compiler/vite";
import tailwindcss from "@tailwindcss/vite";
import { widgetBundles } from "./vendor/widget-vite.mjs";
import { widgetHeaders } from "./server/isolation.mjs";
import { defineConfig } from "vite-plus";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { serverConfig } from "./server/config.mjs";

const config = serverConfig();
const derpUiDir = resolve(import.meta.dirname, "../DerpUI");
export default defineConfig({
  optimizeDeps: {
    entries: ["index.html"],
    exclude: ["@telegram/widget-sandbox-quickjs", "@derpycrabs/ui"],
  },
  worker: { format: "es", plugins: () => [widgetBundles()] },
  preview: { headers: widgetHeaders },
  resolve: {
    alias: [
      { find: /^@derpycrabs\/ui$/, replacement: resolve(derpUiDir, "src/index.ts") },
      {
        find: "@derpycrabs/ui/input-method",
        replacement: resolve(derpUiDir, "src/input-method.ts"),
      },
      { find: "@derpycrabs/ui/overflow", replacement: resolve(derpUiDir, "src/overflow.ts") },
      {
        find: "@derpycrabs/ui/overlay-motion",
        replacement: resolve(derpUiDir, "src/overlay-motion.ts"),
      },
      {
        find: "@derpycrabs/ui/overlay-position",
        replacement: resolve(derpUiDir, "src/overlay-position.ts"),
      },
      { find: "@derpycrabs/ui/styles.css", replacement: resolve(derpUiDir, "src/index.css") },
      { find: "@derpycrabs/ui/fonts", replacement: resolve(derpUiDir, "assets/fonts") },
      { find: "@derpycrabs/ui", replacement: resolve(derpUiDir, "src") },
    ],
  },
  server: {
    headers: widgetHeaders,
    host: "127.0.0.1",
    port: config.port,
    strictPort: true,
    cors: false,
    fs: {
      allow: [
        import.meta.dirname,
        derpUiDir,
        resolve(import.meta.dirname, "../EffectWeb/packages/runtime"),
      ],
    },
  },
  plugins: [
    effectweb(),
    tailwindcss(),
    widgetBundles(),
    {
      name: "derpmessenger-workspace",
      async configureServer(server) {
        // Native Node also loads the same application for the packaged server and the MCP socket.
        const entry = pathToFileURL(resolve(import.meta.dirname, "server/application.mjs")).href;
        const { createApplication } = await import(/* @vite-ignore */ entry);
        const app = await createApplication(config);
        server.middlewares.use(app.api);
        server.httpServer?.once("close", () => void app.close());
      },
    },
  ],
});
