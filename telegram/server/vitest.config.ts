import { defineConfig } from 'vite-plus';
export default defineConfig({
  test: { include: ['server/**/*.test.{ts,mjs}'], environment: 'node' },
});
