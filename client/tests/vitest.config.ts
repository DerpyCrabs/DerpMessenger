import { effectweb } from "@effectweb/compiler/vite";
import { defineConfig } from "vitest/config";
export default defineConfig({
  plugins: [effectweb()],
  test: { include: ["client/**/*.test.{ts,tsx,js}"] },
});
