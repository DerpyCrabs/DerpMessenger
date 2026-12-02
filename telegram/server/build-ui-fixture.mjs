import { rolldown } from '@voidzero-dev/vite-plus-core/rolldown';
import { fileURLToPath } from 'node:url';
const build = await rolldown({
  input: fileURLToPath(new URL('ui-fixture.ts', import.meta.url)),
  platform: 'node',
  external: [/^node:/, /^effect(?:\/|$)/, /^@effect\//, /^@noble\//, 'fflate'],
});
try {
  await build.write({
    file: fileURLToPath(new URL('../dist-server/ui-fixture.mjs', import.meta.url)),
    format: 'esm',
  });
} finally {
  await build.close();
}
